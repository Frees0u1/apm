// The engine's permission hook (spec: workflow/spec/permissions.md). Every tick's reconcile calls
// brokerRequests() for each live run with the pending requests its agent lists (`agent.permission.before` only nudges
// the board's engine host to tick early; hook events are hints). onPermission() decides each new request; an
// approve or deny is answered on the backend (respondToPermission). A pending request is left for the maintainer: the
// run is marked `waiting` and a `permission` signal is queued, so the board and the overseer see it; once the
// maintainer answers in Paseo the agent lists no request and reconcile moves the run back to `running`. The maintainer's "Always allow" calls
// alwaysAllow(), which writes a grant into permissions.yml (applied under every profile).
import { ignore } from "../../../shared/ignore.mjs";
import { decide, normalize, patternFor, reportQuestion } from "../broker.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { waitMsOf } from "./asktimeout.mjs";
import { rolePolicy } from "../policy.mjs";
import { globalNpmRoot, kitReadPaths, readableDirs } from "../skills.mjs";
import { listRuns, readRun, transition, updateRun } from "./runs.mjs";
import { enqueue, permissionKey } from "./signals.mjs";
import { appendEvent } from "./store.mjs";

const defaultBranches = new Map();
// The repository's default branch (origin/HEAD), read once per checkout; null when it cannot be told.
function defaultBranchOf(repo) {
  if (!repo) return null;
  if (!defaultBranches.has(repo)) {
    const r = spawnSync("git", ["-C", repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf8" });
    defaultBranches.set(repo, r.status === 0 ? r.stdout.trim().replace(/^origin\//, "") || null : null);
  }
  return defaultBranches.get(repo);
}

// The host facts the broker and the policy compiler need but never read themselves (they do no IO): the home
// directory, the repository's default branch and a disk check for a worktree's installed bins. Spread it into the
// ctx of every decide() call, before the run's own values.
// Also: the read-only directories (the global npm root) and the realpath check the broker applies to a path in them.
const realpathOrNull = (p) => {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    ignore("a missing path has no real path: not readable", e);
    return null;
  }
};
export const hostContext = (repo) => {
  const npmRoot = globalNpmRoot();
  return { home: os.homedir(), defaultBranch: defaultBranchOf(repo), binExists: (p) => fs.existsSync(p), readOnly: npmRoot ? [npmRoot] : [], realpath: realpathOrNull };
};

const scriptsOf = (text) => {
  const s = JSON.parse(text)?.scripts;
  if (!s || typeof s !== "object" || Array.isArray(s)) return {};
  return Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === "string"));
};
// What the broker needs to allow `npm run <script>` the branch did not change (ctx.npmScripts): the worktree's package.json
// scripts, the default branch's (`refs/remotes/origin/<default>` of the primary checkout, which the broker keeps agents
// from rewriting) and whether `.npmrc` is the same. Read only when the command runs an npm script; null when anything
// cannot be read, so the command keeps the decision it had.
export function npmScriptsContext({ worktree, repo, defaultBranch, command }) {
  if (!worktree || !repo || !defaultBranch || !/\bnpm run\b/.test(command ?? "")) return null;
  const ref = `refs/remotes/origin/${defaultBranch}`;
  const show = (file) => {
    const r = spawnSync("git", ["-C", repo, "show", `${ref}:${file}`], { encoding: "utf8" });
    return r.status === 0 ? r.stdout : null;
  };
  try {
    const base = show("package.json");
    if (base === null) return null;
    const baseRc = show(".npmrc");
    let treeRc = null;
    try {
      treeRc = fs.readFileSync(`${worktree}/.npmrc`, "utf8");
    } catch (e) {
      ignore("a worktree without .npmrc has none to compare", e);
    }
    return { tree: scriptsOf(fs.readFileSync(`${worktree}/package.json`, "utf8")), base: scriptsOf(base), npmrcSame: treeRc === baseRc };
  } catch (e) {
    ignore("an unreadable or invalid package.json: no npm script is known to be unchanged", e);
    return null;
  }
}
const withNpmScripts = (ctx, request) => ({ ...ctx, npmScripts: npmScriptsContext({ worktree: ctx.worktree, repo: ctx.repo, defaultBranch: ctx.defaultBranch, command: request?.input?.command }) });

// The distinct worktrees of the repository's run records (the overseer may read them), never the primary checkout.
const runWorktrees = (state, root) => [...new Set(listRuns(state).map((r) => r.cwd).filter((c) => c && c !== root))];

// The context a run of `role` is judged in, for a worktree at `cwd`: the one builder the engine's overseer broker and
// `permissions explain` share. The overseer has no worktree; it reads the state directory and the recorded run worktrees.
// `request` (optional) is the request to be judged: with an `npm run` command the context carries the npm scripts.
export function brokerContext(config, { role, provider, cwd, state, request = null }) {
  const overseer = role === "overseer";
  const ctx = { ...hostContext(config.root), commands: config.commands, checks: config.checks, verification: config.verification, rules: config.permissions?.rules?.[role], state, kit: provider ? kitReadPaths(config, provider) : [], readable: readableDirs(config), repo: config.root, worktree: overseer ? null : cwd, ...(overseer ? { worktrees: runWorktrees(state, config.root) } : {}) };
  return request ? withNpmScripts(ctx, request) : ctx;
}

// The run a request belongs to: by run id, else by the agent id of its backend handle.
export function runFor(dir, { run = null, agentId = null } = {}) {
  if (run) return readRun(dir, run);
  if (agentId) return listRuns(dir).find((r) => r.backend?.agentId === agentId) ?? null;
  return null;
}

// Whether an active unattended-allow runtime entry covers the run (by run id or by role).
export const unattendedFor = (engine, r) => (engine.store?.runtime?.({ kind: "unattended-allow" }) ?? []).some((e) => (e.run ? e.run === r.run : e.role === r.role));

const label = (r) => `${r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr}` : r.ref?.issue ? `#${r.ref.issue}` : r.role} ${r.role}`;

// engine: { dir, config, store?, now() }; target: { run } or { agentId }; request: the Paseo AgentPermissionRequest;
// ctx: { worktree, repo } of the run (the broker needs them to tell a worktree edit from a primary-checkout edit, and
// which paths a read may name; the state directory, engine.dir, and the kit an agent follows (its provider's skills and
// agents directories, the apm-flow package: kitReadPaths) are readable too).
// Returns the broker's decision ({ decision, rule, response, ... }); an unknown run is pending ("not an APM run").
// The broker's decision for run r, with no side effects.
// A request the broker cannot judge (an exception) waits for the maintainer with the error as its rule: one bad request
// never stops the broker pass for the others.
const decideFor = (engine, r, request, ctx) => {
  try {
    return decideOnce(engine, r, request, ctx);
  } catch (e) {
    const subject = request?.input?.command ?? request?.input?.file_path ?? request?.name ?? "";
    return { decision: "pending", rule: `broker-error: ${String(e?.message || e).split("\n")[0]}`, subject, cap: null, grant: null, tier: 3, response: null };
  }
};
const decideOnce = (engine, r, request, ctx) => {
  const full = { ...hostContext(ctx.repo), unattended: unattendedFor(engine, r), commands: engine.config?.commands, checks: engine.config?.checks, verification: engine.config?.verification, rules: engine.config?.permissions?.rules?.[r.role], state: engine.dir, kit: r.provider ? kitReadPaths(engine.config, r.provider) : [], readable: readableDirs(engine.config), ...ctx };
  return decide({ run: { role: r.role, provider: r.provider }, policy: rolePolicy(engine.config, r.role), grants: engine.store ? engine.store.grants() : [], request, ctx: withNpmScripts(full, request) });
};

export function onPermission(engine, target, request, ctx = {}) {
  const now = engine.now ? engine.now() : Date.now();
  const r = runFor(engine.dir, target);
  if (!r) return { decision: "pending", rule: "no-run", subject: normalize(request, null).subject, response: null };
  const d = decideFor(engine, r, request, ctx);
  appendEvent(engine.dir, { kind: "permission", run: r.run, role: r.role, provider: r.provider ?? null, request: request.id ?? null, decision: d.decision, rule: d.rule, subject: d.subject }, now);
  if (d.decision === "pending") {
    if (r.state === "running") transition(engine.dir, r.run, "waiting", { note: `permission: ${d.subject}` }, now);
    enqueue(engine.dir, { key: permissionKey(r.run, request.id), kind: "permission", text: `${label(r)} asks to run \`${d.subject}\` (${d.rule}); approve once or always`, ref: r.ref }, now);
  }
  return d;
}

// "Always allow": a grant for the run's role and the request's pattern (`npm view *`), recorded with who and why.
export function alwaysAllow(engine, target, request, { by, reason = null, pattern = null } = {}) {
  const r = runFor(engine.dir, target);
  if (!r) throw new Error("not an APM run");
  if (!engine.store) throw new Error("no config store to write the grant to");
  return engine.store.addGrant({ role: r.role, pattern: pattern || patternFor(request, r.provider), by, reason: reason || `always allowed from run ${r.run}` });
}

// The requests an agent lists for run `r` (backend list()/status() shape: `requests`, Paseo AgentPermissionRequest
// objects), each decided once: approve and deny are answered on the backend, pending stays for the maintainer. The
// decisions are kept on the run (`permissions`: request id -> decision) so a request is never decided twice. A pending
// request the agent no longer lists (answered in Paseo itself, or its turn cancelled) is dropped with its ask, so the
// board's "Waits on you" does not keep it. The run is merged inside its mutex, changing only the ids decided or dropped
// here, so an answerPermission() landing during the tick is kept. Returns how many of the agent's requests are still
// pending (the run is `waiting` while any is).
export async function brokerRequests(engine, r, agent, backend) {
  const listed = Array.isArray(agent?.requests) ? agent.requests.filter((q) => q?.id) : null;
  const requests = listed ?? [];
  const ids = new Set(requests.map((q) => q.id));
  const decided = {};
  const asked = {};
  const staleApprovals = new Set();
  let left = 0;
  for (const q of requests) {
    const prior = (readRun(engine.dir, r.run) ?? r).permissions?.[q.id];
    // Older brokers sent a bare allow for a question. Paseo can still list it on the next turn.
    if (prior === "approve" && reportQuestion(r, q)) staleApprovals.add(q.id);
    if (prior === "pending" || staleApprovals.has(q.id)) {
      // Decided again every tick: a grant added since, or a newer broker, may settle it without the maintainer.
      const again = decideFor(engine, r, q, { worktree: r.cwd ?? null, repo: engine.config?.root ?? null });
      if (again.response) {
        try {
          await backend.respondToPermission(r.backend, q.id, again.response);
          decided[q.id] = again.decision;
          appendEvent(engine.dir, { kind: "permission", run: r.run, role: r.role, provider: r.provider ?? null, request: q.id, decision: again.decision, rule: again.rule, subject: again.subject, again: true, waitMs: waitMsOf(r.asks?.[q.id], engine.now()), resolution: "broker" }, engine.now());
          continue;
        } catch (e) {
          ignore("the repeated answer could not be sent: the request stays open for the maintainer", e);
        }
      }
      left++;
      if (staleApprovals.has(q.id)) continue; // retry transport next tick, never offer an allow button for this question
      // Dedupe keeps an existing signal; one the expiry dropped meanwhile comes back.
      enqueue(engine.dir, { key: permissionKey(r.run, q.id), kind: "permission", text: `${label(r)} asks to run \`${again.subject}\` (${again.rule}); approve once or always`, ref: r.ref }, engine.now());
      continue;
    }
    if (prior) continue; // answered on an earlier tick; the agent has not dropped it yet
    const d = onPermission(engine, { run: r.run }, q, { worktree: r.cwd ?? null, repo: engine.config?.root ?? null });
    if (d.response) {
      try {
        await backend.respondToPermission(r.backend, q.id, d.response);
        decided[q.id] = d.decision;
      } catch {
        left++; // tried again next tick
      }
    } else {
      decided[q.id] = "pending";
      // What the maintainer is asked (the board's "Waits on you"), and the grant "Always allow" would write.
      asked[q.id] = { subject: d.subject, rule: d.rule, pattern: patternFor(q, r.provider), at: new Date(engine.now()).toISOString() };
      left++;
    }
  }
  // Without a request list (a backend that only counts them) nothing is known to be gone.
  const gone = (perms) => (listed ? Object.keys(perms || {}).filter((id) => perms[id] === "pending" && !ids.has(id)) : []);
  // A pending request the agent no longer lists was answered in Paseo itself (or its turn was cancelled).
  for (const id of gone(r.permissions)) appendEvent(engine.dir, { kind: "permission.resolved", run: r.run, request: id, subject: r.asks?.[id]?.subject ?? null, waitMs: waitMsOf(r.asks?.[id], engine.now()), resolution: "paseo" }, engine.now());
  if (Object.keys(decided).length || gone(r.permissions).length) {
    updateRun(engine.dir, r.run, (cur) => {
      const permissions = { ...(cur.permissions || {}) };
      const asks = { ...(cur.asks || {}) };
      for (const [id, v] of Object.entries(decided)) {
        const repaired = staleApprovals.has(id) && permissions[id] === "approve" && v === "deny";
        if (permissions[id] && permissions[id] !== "pending" && !repaired) continue; // answered meanwhile (answerPermission)
        permissions[id] = v;
        if (asked[id]) asks[id] = asked[id];
        else if (v !== "pending") delete asks[id]; // a pending request settled on a later tick
      }
      for (const id of gone(permissions)) {
        delete permissions[id];
        delete asks[id];
      }
      return { permissions, asks };
    }, engine.now());
  }
  return listed?.length ? left : agent?.pendingPermissions ?? 0;
}

export const PERMISSION_ANSWERS = ["deny", "once", "always"];

// The maintainer's answer to a request the broker left pending (the board's Deny / Allow once / Always allow):
// "always" first writes a grant for the run's role (alwaysAllow, applied under every profile), then the request is
// answered on the backend, recorded on the run and logged with who answered. Throws when the request is not pending.
export async function answerPermission(engine, run, requestId, answer, { by, backend }) {
  if (!PERMISSION_ANSWERS.includes(answer)) throw new Error(`answer is one of ${PERMISSION_ANSWERS.join(", ")}`);
  const r = readRun(engine.dir, run);
  if (!r) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  if (r.permissions?.[requestId] !== "pending") throw Object.assign(new Error(`run ${run} has no pending request ${requestId}`), { code: "NOT_PENDING" });
  const ask = r.asks?.[requestId] ?? null;
  // A script-like command has no pattern (patternFor returns null): "always" is answered once and no grant is written.
  const grant = answer === "always" && ask?.pattern !== null ? alwaysAllow(engine, { run }, { id: requestId }, { by, pattern: ask?.pattern ?? null }) : null;
  const response = answer === "deny" ? { behavior: "deny", message: `The maintainer (${by}) denied this. Say so in your report instead of working around it.` } : { behavior: "allow" };
  await backend.respondToPermission(r.backend, requestId, response);
  // Merged inside the run's mutex: a broker tick writing other requests meanwhile keeps them, and this answer.
  updateRun(engine.dir, run, (cur) => {
    const { [requestId]: _answered, ...asks } = cur.asks || {};
    return { permissions: { ...(cur.permissions || {}), [requestId]: answer === "deny" ? "deny" : "approve" }, asks };
  }, engine.now());
  appendEvent(engine.dir, { kind: "permission.answer", run, request: requestId, answer, by, subject: ask?.subject ?? null, waitMs: waitMsOf(ask, engine.now()), resolution: `maintainer:${answer}`, ...(grant ? { grant: grant.id } : {}) }, engine.now());
  return { run, request: requestId, answer, grant };
}
