// The engine's permission hook (spec: workflow/spec/permissions.md). Every tick's reconcile calls
// brokerRequests() for each live run with the pending requests its agent lists (`agent.permission.before` only nudges
// the board's engine host to tick early; hook events are hints). onPermission() decides each new request; an
// approve or deny is answered on the backend (respondToPermission). A pending request is left for the maintainer: the
// run is marked `waiting` and a `permission` signal is queued, so the board and the supervisor see it; once the
// maintainer answers in Paseo the agent lists no request and reconcile moves the run back to `running`. The maintainer's "Always allow" calls
// alwaysAllow(), which writes a grant into permissions.yml (applied under every profile).
import { engineState, stateOf } from "./state/index.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { decide, isNativeQuestion, normalize, patternFor, reportQuestion } from "../broker.mjs";
import { normalizeDenialShape, sanitizeDenialText } from "../denial-shape.mjs";
import { parseCommand, simples } from "../parse-cmd.mjs";
import { draftFacts, draftNoEdit, kitRepo, readPackage, writeIntakeDraft } from "../request.mjs";
import { repoSlug } from "../state.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitMsOf } from "./asktimeout.mjs";
import { rolePolicy } from "../policy.mjs";
import { configuredSkills } from "../skill-names.mjs";
import { globalNpmRoot, kitReadPaths, PACKAGE_ROOT, readableDirs } from "../skills.mjs";
import { npmScriptsContext } from "./npm-scripts.mjs";
import { BYPASS_MODES, providerFor } from "../providers/index.mjs";
import { listRuns, readRun, transition, updateRun } from "./runs.mjs";
import { hasFreeRoleSlot } from "./non-blocking.mjs";
import { editBinding, listBindings, readBinding } from "./implementers.mjs";
import { stateFromAgent } from "./backend.mjs";
import { enqueue, permissionKey } from "./signals.mjs";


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
// The paths an absolute glob pattern names, as the shell expands it: a segment with `*`, `?` or `[` lists the entries of
// the directory so far (through symlinks, as the shell does) and keeps the names it matches; a leading `.` needs a
// literal `.`. Returns null when there are more than the broker will check. A name need not exist: the caller checks each.
const GLOB_LIMIT = 1000;
const segmentRegExp = (seg) => new RegExp(`^${seg.replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, "[^]*").replace(/\?/g, "[^]").replace(/\[!/g, "[^")}$`);
export const globOrNull = (pattern) => {
  let found = [path.sep];
  for (const seg of pattern.split("/")) {
    if (seg === "") continue;
    if (!/[*?[]/.test(seg)) {
      found = found.map((d) => path.join(d, seg));
      continue;
    }
    let re;
    try {
      re = segmentRegExp(seg);
    } catch (e) {
      ignore("a bracket expression that is no regular expression has no matches: the literal word is checked", e);
      return [];
    }
    const next = [];
    for (const d of found) {
      let names = [];
      try {
        names = fs.readdirSync(d);
      } catch (e) {
        ignore("a directory that cannot be listed has no matches", e);
      }
      for (const n of names) if (re.test(n) && (!n.startsWith(".") || seg.startsWith("."))) next.push(path.join(d, n));
    }
    if (next.length > GLOB_LIMIT) return null;
    found = next;
  }
  return found;
};
// Whether a name exists on disk, a symlink counted even when it dangles.
const lexistsOf = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch (e) {
    ignore("a missing name does not exist", e);
    return false;
  }
};
// Whether a path is a directory the shell can `cd` into (a directory with search permission).
const isDirOf = (p) => {
  try {
    if (!fs.statSync(p).isDirectory()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (e) {
    ignore("a missing or closed path is not a directory to enter", e);
    return false;
  }
};
export const hostContext = (repo) => {
  const npmRoot = globalNpmRoot();
  return { home: os.homedir(), defaultBranch: defaultBranchOf(repo), binExists: (p) => fs.existsSync(p), readOnly: npmRoot ? [npmRoot] : [], realpath: realpathOrNull, glob: globOrNull,lexists: lexistsOf, isDir: isDirOf, uid: process.getuid?.() ?? null, tmp: [...new Set([os.tmpdir(), "/tmp"])] };
};

const withNpmScripts = (ctx, request) => ({ ...ctx, npmScripts: npmScriptsContext({ worktree: ctx.worktree, repo: ctx.repo, defaultBranch: ctx.defaultBranch, state: ctx.state, command: request?.input?.command }) });

// The distinct worktrees of the repository's run records (the supervisor may read them), never the primary checkout.
const runWorktrees = (state, root) => [...new Set(listRuns(state).map((r) => r.cwd).filter((c) => c && c !== root))];

// The context a run of `role` is judged in, for a worktree at `cwd`: the one builder the engine's supervisor broker and
// `permissions explain` share. The supervisor has no worktree; it reads the state directory and the recorded run worktrees.
// `request` (optional) is the request to be judged: with an `npm run` command the context carries the npm scripts.
export function brokerContext(config, { role, provider, cwd, state, request = null }) {
  const supervisor = role === "supervisor";
  const ctx = { ...hostContext(config.root), commands: config.commands, checks: config.checks, verification: config.verification, skills: configuredSkills(config), rules: config.permissions?.rules?.[role], state, kit: provider ? kitReadPaths(config, provider) : [], readable: readableDirs(config), repo: config.root, worktree: supervisor ? null : cwd, ...(supervisor ? { worktrees: runWorktrees(state, config.root) } : {}) };
  // Only the supervisor on Claude edits its auto-memory without a question (rule `memory-write`).
  const memoryDir = supervisor ? providerFor(provider)?.memoryDir?.(config.root, ctx.home) : null;
  if (memoryDir) ctx.memoryDir = memoryDir;
  return request ? withNpmScripts(ctx, request) : ctx;
}

// The run a request belongs to: by run id, else by the agent id of its backend handle.
function runFor(dir, { run = null, agentId = null } = {}) {
  if (run) return readRun(stateOf(dir), run);
  if (agentId) return listRuns(stateOf(dir)).find((r) => r.backend?.agentId === agentId) ?? null;
  return null;
}

// Whether an active unattended-allow runtime entry covers the run (by run id or by role).
export const unattendedFor = (engine, r) => (engine.store?.runtime?.({ kind: "unattended-allow" }) ?? []).some((e) => (e.run ? e.run === r.run : e.role === r.role));

export const label = (r) => (r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr} ${r.role}` : r.ref?.issue ? `#${r.ref.issue} ${r.role}` : r.role);

function extractQuestion(request) {
  const input = request?.input && typeof request.input === "object" && !Array.isArray(request.input) ? request.input : {};
  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  const questions = rawQuestions.length
    ? rawQuestions.map((q) => ({
      question: String(q?.question ?? "").trim() || String(q?.header ?? "Question"),
      header: typeof q?.header === "string" && q.header.trim() ? q.header.trim() : null,
      options: Array.isArray(q?.options)
        ? q.options
          .filter((o) => o && typeof o.label === "string" && o.label.trim())
          .map((o) => ({
            label: o.label.trim(),
            description: typeof o.description === "string" && o.description.trim() ? o.description.trim() : null,
          }))
        : [],
      multiSelect: Boolean(q?.multiSelect),
      allowFreeText: q?.allowFreeText !== false,
    }))
    : [{
      question: String(request?.question ?? request?.title ?? request?.description ?? request?.name ?? "Question").trim(),
      header: null,
      options: [],
      multiSelect: false,
      allowFreeText: true,
    }];
  return { questions, input };
}

export function isQuestionAsk(ask) {
  return ask?.kind === "question" || ask?.rule === "question" || Boolean(ask?.question);
}

// The text a maintainer Deny sends the agent. A request no rule matched (`needs:<capability>`) also names the capability
// and the grant pattern, and tells the agent to report it instead of sending a similar request.
// `supervisor` (a reason) names the Autopilot supervisor and its reason instead of the maintainer.
// A declined filing (`apm-flow request file`) is not a failure: the message gives the maintainer's note and tells the
// agent to go on with its work. `note`: what the maintainer wrote with the decline.
export function denialMessage(by, ask, tail, { supervisor = false, reason = null, note = null } = {}) {
  if (ask?.held === "intake-file") {
    const who = supervisor ? `The Autopilot supervisor (${by})` : `The maintainer (${by})`;
    return `${who} declined filing this issue.${note ? ` Note: ${note}` : ""} Continue your work and do not run \`apm-flow request file\` again for this draft.`;
  }
  const base = supervisor ? `The Autopilot supervisor (${by}) denied this. Reason: ${reason}. ${tail}` : `The maintainer (${by}) denied this. ${tail}`;
  const m = /^needs:([\w./+-]{1,120})$/.exec(String(ask?.rule ?? ""));
  if (!m) return base;
  // A request of kind `other` (needs:tool) has no grant: the broker never matches one, so no pattern is offered.
  const grantable = !/^tool(\/|$)/.test(m[1]);
  const pattern = grantable && typeof ask?.pattern === "string" && ask.pattern ?` A grant for it would use the pattern \`${ask.pattern}\`.` : "";
  return `${base} It needed the capability \`${m[1]}\`.${pattern} Name this capability in your report and do not send a similar request.`;
}

// The draft a held `apm-flow request file` would file, for the card: read from the draft file the command names, in the
// run's working directory. `root`: the repository the engine runs for (this repository unless --upstream).
// Also `file` (the draft file the line names) and `noEdit` (why the maintainer cannot edit it, or null).
// The `request file` unit of a line, and whether a `cd`, `pushd` or `popd` comes before it: then `--file` names a file in
// another directory than the one the engine reads.
const NO_CWD_REASON = "the run has no working directory, so its draft cannot be edited";
function intakeLine(command) {
  const units = simples(parseCommand(command));
  const at = units.findIndex((s) => s.words.includes("request") && s.words.includes("file"));
  if (at < 0) return { words: command.split(/\s+/), moved: false };
  return { words: units[at].words, moved: units.slice(0, at).some((s) => ["cd", "pushd", "popd"].includes(s.words[0])) };
}
const intakeWords = (command) => intakeLine(command).words;

function intakeDraft(q, provider, where = {}) {
  return intakeFacts(normalize(q, provider).command ?? "", where);
}

// `cwd`: the run's own working directory; `root`: the repository, a fallback to read from only, never to write in.
function intakeFacts(command, { cwd = null, root = null }) {
  const { words, moved } = intakeLine(command);
  let kitRepoName = null;
  try {
    kitRepoName = kitRepo(readPackage(PACKAGE_ROOT));
  } catch (e) {
    ignore("the kit's repository is unknown: an --upstream draft shows no repository", e);
  }
  const repo = root ? repoSlug(root) : null;
  const at = words.indexOf("--file");
  const file = at >= 0 && at + 1 < words.length ? words[at + 1] : null;
  if (moved) {
    const error = "the command changes directory before it files, so its --file is not the file the engine can read";
    return { repo: words.includes("--upstream") ? kitRepoName : repo, error, file, noEdit: error };
  }
  const read = cwd ?? root;
  return { ...draftFacts(words, { cwd: read, repo, kitRepoName }), file, noEdit: cwd ? draftNoEdit(words, { cwd }) : NO_CWD_REASON };
}

// How two draft facts are compared: the fields the card shows, in a fixed order.
const canonDraft = (d) => JSON.stringify(["repo", "title", "type", "labels", "body", "error", "file", "noEdit"].map((k) => d?.[k] ?? null));

// The answer of a held filing: an edit is written into the draft file first, and the card must still show what the
// file holds now. Throws DRAFT_CHANGED (the card is stale) or INVALID_ANSWER, before anything is sent to the agent.
// `where`: { cwd, root } of the run. `shown`: the draft the maintainer saw (the board sends it); the ask's own copy
// stands in for it (the CLI), but the ask's copy moves on after a refusal, so only `shown` pins what the maintainer read.
// `refresh(facts)` stores the draft the file holds now on the ask.
function applyIntakeAnswer(ask, answer, draft, shown, where, refresh) {
  const intake = ask?.held === "intake-file";
  if (draft != null && (!intake || answer !== "once")) {
    throw Object.assign(new Error("an edited draft goes only with once, on a held filing"), { code: "INVALID_ANSWER" });
  }
  if (!intake || answer === "deny") return;
  const command = String(ask.subject ?? "");
  const fresh = intakeFacts(command, where);
  if (canonDraft(fresh) !== canonDraft(shown ?? ask.draft)) {
    refresh(fresh);
    throw Object.assign(new Error("the draft changed since the card was drawn; review it again"), { code: "DRAFT_CHANGED" });
  }
  if (draft != null) {
    // Without the run's own working directory the draft would be read from the repository checkout: never write there.
    if (fresh.noEdit) throw Object.assign(new Error(fresh.noEdit), { code: "NO_EDIT" });
    writeIntakeDraft(intakeWords(command), { cwd: where.cwd }, draft);
    // The card shows the file as it is now, so a retry after a failed delivery is not taken for a change by the agent.
    refresh(intakeFacts(command, where));
  }
}

// `where`: { cwd, root } of the run, to read the draft of a held `request file` (see intakeDraft).
export function buildAskRecord(q, d, provider, now, existing = null, where = {}) {
  const at = existing?.at ?? new Date(now).toISOString();
  const intake = d.held === "intake-file";
  const base = {
    subject: d.subject,
    rule: d.rule,
    // A filing is answered once: "Always allow" writes no grant (no pattern).
    pattern: isNativeQuestion(q) || intake ? null : patternFor(q, provider),
    at,
    ...(intake ? { held: d.held, draft: intakeDraft(q, provider, where) } : {}),
    ...(existing?.deliveryError ? { deliveryError: existing.deliveryError } : {}),
  };
  if (isNativeQuestion(q)) {
    return { ...base, kind: "question", question: extractQuestion(q) };
  }
  return base;
}

export function permissionSignalText(who, q, d) {
  if (isNativeQuestion(q)) {
    const first = extractQuestion(q).questions[0]?.question ?? d.subject ?? "a question";
    return `${who} asks a question (${first}); answer in APM`;
  }
  return `${who} asks to run \`${d.subject}\` (${d.rule}); approve once or always`;
}

export function validateQuestionAnswers(ask, answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    throw Object.assign(new Error("native questions require a structured answers object"), { code: "INVALID_ANSWER" });
  }
  const cleaned = {};
  for (const [k, v] of Object.entries(answers)) {
    if (typeof k !== "string" || !k.trim()) continue;
    if (typeof v !== "string" || !v.trim()) continue;
    cleaned[k] = v.trim();
  }
  if (!Object.keys(cleaned).length) {
    throw Object.assign(new Error("native questions require at least one non-empty answer"), { code: "INVALID_ANSWER" });
  }
  const questions = ask?.question?.questions ?? [];
  for (const q of questions) {
    if (!cleaned[q.question]) {
      throw Object.assign(new Error(`missing answer for question: ${q.question}`), { code: "INVALID_ANSWER" });
    }
  }
  return cleaned;
}

export function parseAnswersOption(answer, raw) {
  if (answer !== "answer") return null;
  if (!raw) throw Object.assign(new Error("engine permission <run|supervisor> <request> answer requires --answers '<json>'"), { code: "INVALID_ANSWER" });
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`invalid --answers JSON: ${String(e?.message || e).split("\n")[0]}`), { code: "INVALID_ANSWER" });
  }
}

// `--draft '<json>'` (the edited draft of a held filing) and `--shown '<json>'` (the draft the board showed), or null.
export function parseDraftOption(raw, name = "--draft") {
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`invalid ${name} JSON: ${String(e?.message || e).split("\n")[0]}`), { code: "INVALID_DRAFT" });
  }
}

export function formatPermissionAnswer(res, target) {
  if (res.answer === "answer") return `answered question ${res.request} of ${target}`;
  const grantRole = res.grant ? (res.grant.role ?? "supervisor") : null;
  return `${res.answer === "deny" ? "denied" : "allowed"} request ${res.request} of ${target}${res.grant ? `; grant ${res.grant.id} (${grantRole}: ${res.grant.pattern}) applies under every profile` : ""}`;
}

export function buildQuestionResponse(ask, answers) {
  const originalInput = ask?.question?.input && typeof ask.question.input === "object" && !Array.isArray(ask.question.input)
    ? ask.question.input
    : {};
  return { behavior: "allow", updatedInput: { ...originalInput, answers } };
}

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
  const full = { ...hostContext(ctx.repo), unattended: unattendedFor(engine, r), commands: engine.config?.commands, checks: engine.config?.checks, verification: engine.config?.verification, skills: configuredSkills(engine.config), rules: engine.config?.permissions?.rules?.[r.role], state: engine.dir, kit: r.provider ? kitReadPaths(engine.config, r.provider) : [], readable: readableDirs(engine.config), ...ctx };
  return decide({ run: { role: r.role, provider: r.provider }, policy: rolePolicy(engine.config, r.role), grants: engine.store ? engine.store.grants() : [], request, ctx: withNpmScripts(full, request) });
};

const MAX_RUN_DENIALS = 20;
const deniedSubject = (request, provider, d) => normalizeDenialShape(normalize(request, provider), d);
const eventSubject = (request, provider, d) => (d.decision === "deny" ? deniedSubject(request, provider, d) : d.subject);
const mergeDenial = (existing, shape, rule) => {
  const list = Array.isArray(existing) ? existing : [];
  const safeRule = sanitizeDenialText(String(rule ?? "unknown"), "unknown");
  if (list.some((x) => x?.shape === shape && x?.rule === safeRule)) return list;
  return [...list, { shape, rule: safeRule }].slice(-MAX_RUN_DENIALS);
};

export function onPermission(engine, target, request, ctx = {}) {
  const now = engine.now ? engine.now() : Date.now();
  const r = runFor(engine.dir, target);
  if (!r) return { decision: "pending", rule: "no-run", subject: normalize(request, null).subject, response: null };
  const d = decideFor(engine, r, request, ctx);
  const subject = eventSubject(request, r.provider, d);
  engineState(engine).events.append({ kind: "permission", run: r.run, role: r.role, provider: r.provider ?? null, request: request.id ?? null, decision: d.decision, rule: d.rule, tier: d.tier ?? null, subject }, now);
  if (d.decision === "deny") {
    updateRun(engineState(engine), r.run, (cur) => ({ denials: mergeDenial(cur.denials, subject, d.rule) }), now);
  }
  if (d.decision === "pending") {
    if (r.state === "running" || (r.state === "waiting" && r.waitReason !== "permission")) {
      transition(engineState(engine), r.run, "waiting", { note: `permission: ${d.subject}`, waitReason: "permission" }, now);
    }
    enqueue(engineState(engine), { key: permissionKey(r.run, request.id), kind: "permission", text: permissionSignalText(label(r), request, d), ref: r.ref }, now);
  }
  return d;
}

// "Always allow": a grant for the run's role and the request's pattern (`npm view *`), recorded with who and why.
export function alwaysAllow(engine, target, request, { by, reason = null, pattern = null } = {}) {
  if (isNativeQuestion(request)) throw Object.assign(new Error("cannot create a grant for a native question"), { code: "INVALID_ANSWER" });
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
  const backfill = {};
  const staleApprovals = new Set();
  let left = 0;
  for (const q of requests) {
    const curRun = readRun(engineState(engine), r.run) ?? r;
    const prior = curRun.permissions?.[q.id];
    // A queued pendingResume is waiting for a free role slot: never let brokerRequests re-decide or deliver it
    // (even if an `always` grant was just written).
    if (prior === "queued" || curRun.userWaitSuspended?.pendingResume?.requestId === q.id) {
      left++;
      continue;
    }
    // Older brokers sent a bare allow for a question. Paseo can still list it on the next turn.
    if (prior === "approve" && reportQuestion(r, q)) staleApprovals.add(q.id);
    if (prior === "pending" || staleApprovals.has(q.id)) {
      // Decided again every tick: a grant added since, or a newer broker, may settle it without the maintainer.
      const again = decideFor(engine, r, q, { worktree: r.cwd ?? null, repo: engine.config?.root ?? null });
      if (again.response) {
        if (curRun.userWaitSuspended && !hasFreeRoleSlot(listRuns(engineState(engine)), r.role, engine.config)) {
          updateRun(engineState(engine), r.run, (cur) => {
            const { [q.id]: _a, ...asks } = cur.asks || {};
            return {
              permissions: { ...(cur.permissions || {}), [q.id]: "queued" },
              asks,
              userWaitSuspended: {
                ...(cur.userWaitSuspended || {}),
                pendingResume: {
                  requestId: q.id,
                  answer: again.decision === "deny" ? "deny" : "once",
                  decision: again.decision,
                  response: again.response,
                  by: "broker",
                  at: new Date(engine.now()).toISOString(),
                },
              },
            };
          }, engine.now());
          left++;
          continue;
        }
        try {
          await backend.respondToPermission(r.backend, q.id, again.response);
          decided[q.id] = again.decision;
          const againSubject = eventSubject(q, r.provider, again);
          engineState(engine).events.append({ kind: "permission", run: r.run, role: r.role, provider: r.provider ?? null, request: q.id, decision: again.decision, rule: again.rule, tier: again.tier ?? null, subject: againSubject, again: true, waitMs: waitMsOf(r.asks?.[q.id], engine.now()), resolution: "broker" }, engine.now());
          if (again.decision === "deny") {
            updateRun(engineState(engine), r.run, (cur) => ({ denials: mergeDenial(cur.denials, againSubject, again.rule) }), engine.now());
          }
          continue;
        } catch (e) {
          ignore("the repeated answer could not be sent: the request stays open for the maintainer", e);
        }
      }
      left++;
      if (staleApprovals.has(q.id)) continue; // retry transport next tick, never offer an allow button for this question
      const existingAsk = curRun.asks?.[q.id] ?? null;
      if (isNativeQuestion(q) && (!existingAsk?.question || existingAsk.kind !== "question")) {
        backfill[q.id] = buildAskRecord(q, again, r.provider, engine.now(), existingAsk);
      }
      // Dedupe keeps an existing signal; one the expiry dropped meanwhile comes back.
      enqueue(engineState(engine), { key: permissionKey(r.run, q.id), kind: "permission", text: permissionSignalText(label(r), q, again), ref: r.ref }, engine.now());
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
      asked[q.id] = buildAskRecord(q, d, r.provider, engine.now(), null, { cwd: r.cwd, root: engine.config?.root });
      left++;
    }
  }
  // Without a request list (a backend that only counts them) nothing is known to be gone.
  const gone = (perms) => (listed ? Object.keys(perms || {}).filter((id) => (perms[id] === "pending" || perms[id] === "queued") && !ids.has(id)) : []);
  // A pending request the agent no longer lists was answered in Paseo itself (or its turn was cancelled).
  for (const id of gone(r.permissions)) engineState(engine).events.append({ kind: "permission.resolved", run: r.run, request: id, subject: r.asks?.[id]?.subject ?? null, waitMs: waitMsOf(r.asks?.[id], engine.now()), resolution: "paseo" }, engine.now());
  if (Object.keys(decided).length || Object.keys(backfill).length || gone(r.permissions).length) {
    updateRun(engineState(engine), r.run, (cur) => {
      const permissions = { ...(cur.permissions || {}) };
      const asks = { ...(cur.asks || {}) };
      for (const [id, v] of Object.entries(decided)) {
        const repaired = staleApprovals.has(id) && permissions[id] === "approve" && v === "deny";
        if (permissions[id] && permissions[id] !== "pending" && !repaired) continue; // answered meanwhile (answerPermission)
        permissions[id] = v;
        if (asked[id]) asks[id] = { ...asked[id], ...(asks[id]?.deliveryError ? { deliveryError: asks[id].deliveryError } : {}), ...(asks[id]?.supervisor ? { supervisor: asks[id].supervisor } : {}) };
        else if (v !== "pending") delete asks[id]; // a pending request settled on a later tick
      }
      for (const [id, bf] of Object.entries(backfill)) {
        if (permissions[id] !== "pending") continue;
        asks[id] = { ...(asks[id] || {}), ...bf, at: asks[id]?.at ?? bf.at, ...(asks[id]?.deliveryError ? { deliveryError: asks[id].deliveryError } : {}) };
      }
      let clearSuspension = false;
      for (const id of gone(permissions)) {
        if (cur.userWaitSuspended?.pendingResume?.requestId === id) clearSuspension = true;
        delete permissions[id];
        delete asks[id];
      }
      const patch = { permissions, asks };
      if (clearSuspension || (cur.userWaitSuspended && !Object.values(permissions).some((v) => v === "pending" || v === "queued"))) {
        patch.userWaitSuspended = null;
      }
      return patch;
    }, engine.now());
  }
  return listed?.length ? left : agent?.pendingPermissions ?? 0;
}

const PERMISSION_ANSWERS = ["deny", "once", "always"];

// Synthetic run id used when surfacing/answering a pending permission on a bound implementer whose run record is missing
// or non-live: prefers the binding's recorded run id so CLI/board targets match real run ids when present.
export const bindingRunId = (b) => b?.turn?.run ?? b?.agent?.run ?? `binding:${b.issue}`;

export const bindingHandle = (b) => (b?.agent?.agentId
  ? { kind: b.agent.kind, agentId: b.agent.agentId, ...(b.agent.workspaceId ? { workspaceId: b.agent.workspaceId } : {}), ...(b.worktree ? { cwd: b.worktree } : {}) }
  : null);

// Resolves a binding for `engine permission <target> <request> <answer>` when no live run holds the pending request.
export function findBindingForPermission(state, target, requestId = null) {
  if (!target) return null;
  if (typeof target === "string" && target.startsWith("binding:")) {
    const issue = Number(target.slice("binding:".length));
    return Number.isInteger(issue) && issue > 0 ? readBinding(state, issue) : null;
  }
  const matches = listBindings(state).filter((b) => b.agent?.agentId && (b.turn?.run === target || b.agent?.run === target || b.agent?.agentId === target));
  if (!matches.length) return null;
  return (requestId ? matches.find((b) => b.permissions?.[requestId] === "pending") : null) ?? matches[0];
}

// Brokers pending permission requests on a bound, unarchived implementer session that has no LIVE run record.
// Uses the implementer's role policy and the binding's worktree, preserving Tier 0 invariants and human-only gates.
// The synthetic implementer run a binding is brokered as.
export const bindingRun = (b) => ({
  run: bindingRunId(b),
  role: "implementer",
  provider: b.provider ?? b.agent?.provider ?? null,
  model: b.model ?? b.agent?.model ?? null,
  ref: { issue: b.issue, pr: b.pr ?? null },
  cwd: b.worktree ?? null,
  backend: bindingHandle(b),
});

// The broker's decision for a request now, with no side effects: `r` is a run record or a bindingRun().
export const freshDecision = (engine, r, request) => decideFor(engine, r, request, { worktree: r.cwd ?? null, repo: engine.config?.root ?? null });

async function brokerBindingRequests(engine, b, agent, backend) {
  const handle = bindingHandle(b);
  if (!handle) return 0;
  const r = bindingRun(b);
  const listed = Array.isArray(agent?.requests) ? agent.requests.filter((q) => q?.id) : null;
  const requests = listed ?? [];
  const ids = new Set(requests.map((q) => q.id));
  const decided = {};
  const asked = {};
  const backfill = {};
  const staleApprovals = new Set();
  let left = 0;
  for (const q of requests) {
    if (agent?.status === "idle" && reportQuestion(r, q)) continue;
    const curBinding = readBinding(engineState(engine), b.issue) ?? b;
    const prior = curBinding.permissions?.[q.id];
    if (prior === "approve" && reportQuestion(r, q)) staleApprovals.add(q.id);
    if (prior === "pending" || staleApprovals.has(q.id)) {
      const again = decideFor(engine, r, q, { worktree: r.cwd, repo: engine.config?.root ?? null });
      if (again.response) {
        try {
          await backend.respondToPermission(handle, q.id, again.response);
          decided[q.id] = again.decision;
          engineState(engine).events.append({ kind: "permission", run: r.run, issue: b.issue, role: r.role, provider: r.provider, request: q.id, decision: again.decision, rule: again.rule, tier: again.tier ?? null, subject: eventSubject(q, r.provider, again), again: true, waitMs: waitMsOf(b.asks?.[q.id], engine.now()), resolution: "broker" }, engine.now());
          continue;
        } catch (e) {
          ignore("the repeated answer could not be sent: the request stays open for the maintainer", e);
        }
      }
      left++;
      if (staleApprovals.has(q.id)) continue;
      const existingAsk = curBinding.asks?.[q.id] ?? null;
      if (isNativeQuestion(q) && (!existingAsk?.question || existingAsk.kind !== "question")) {
        backfill[q.id] = buildAskRecord(q, again, r.provider, engine.now(), existingAsk);
      }
      enqueue(engineState(engine), { key: permissionKey(r.run, q.id), kind: "permission", text: permissionSignalText(label(r), q, again), ref: r.ref }, engine.now());
      continue;
    }
    if (prior) continue;
    const d = decideFor(engine, r, q, { worktree: r.cwd, repo: engine.config?.root ?? null });
    engineState(engine).events.append({ kind: "permission", run: r.run, issue: b.issue, role: r.role, provider: r.provider, request: q.id, decision: d.decision, rule: d.rule, tier: d.tier ?? null, subject: eventSubject(q, r.provider, d) }, engine.now());
    if (d.response) {
      try {
        await backend.respondToPermission(handle, q.id, d.response);
        decided[q.id] = d.decision;
      } catch {
        left++;
      }
    } else {
      decided[q.id] = "pending";
      asked[q.id] = buildAskRecord(q, d, r.provider, engine.now(), null, { cwd: r.cwd, root: engine.config?.root });
      enqueue(engineState(engine), { key: permissionKey(r.run, q.id), kind: "permission", text: permissionSignalText(label(r), q, d), ref: r.ref }, engine.now());
      left++;
    }
  }
  // An id the backend no longer lists is gone for good, decided or pending (it does not list an answered request again).
  // Only an id that still holds the value this pass started from: another pass may have decided it after this list was read.
  const gone = (perms) => (listed ? Object.keys(perms || {}).filter((id) => !ids.has(id) && perms[id] === b.permissions?.[id]) : []);
  for (const id of gone(b.permissions).filter((x) => b.permissions[x] === "pending")) {
    engineState(engine).events.append({ kind: "permission.resolved", run: r.run, issue: b.issue, request: id, subject: b.asks?.[id]?.subject ?? null, waitMs: waitMsOf(b.asks?.[id], engine.now()), resolution: "paseo" }, engine.now());
  }
  if (Object.keys(decided).length || Object.keys(backfill).length || gone(b.permissions).length) {
    editBinding(engineState(engine), b.issue, (cur, raw) => {
      if (!raw) return null;
      const permissions = { ...(cur.permissions || {}) };
      const asks = { ...(cur.asks || {}) };
      for (const [id, v] of Object.entries(decided)) {
        const repaired = staleApprovals.has(id) && permissions[id] === "approve" && v === "deny";
        if (permissions[id] && permissions[id] !== "pending" && !repaired) continue;
        permissions[id] = v;
        if (asked[id]) asks[id] = { ...asked[id], ...(asks[id]?.deliveryError ? { deliveryError: asks[id].deliveryError } : {}), ...(asks[id]?.supervisor ? { supervisor: asks[id].supervisor } : {}) };
        else if (v !== "pending") delete asks[id];
      }
      for (const [id, bf] of Object.entries(backfill)) {
        if (permissions[id] !== "pending") continue;
        asks[id] = { ...(asks[id] || {}), ...bf, at: asks[id]?.at ?? bf.at, ...(asks[id]?.deliveryError ? { deliveryError: asks[id].deliveryError } : {}) };
      }
      for (const id of gone(permissions)) {
        delete permissions[id];
        delete asks[id];
      }
      cur.permissions = permissions;
      cur.asks = asks;
      return cur;
    }, engine.now());
  }
  return listed?.length ? left : agent?.pendingPermissions ?? 0;
}

// Clears stale pending permissions and orphaned-live state on a binding when its backend session vanishes or is archived.
function clearBindingPermissions(engine, issue, reason = "vanished", now = engine.now()) {
  const resolved = [];
  editBinding(engineState(engine), issue, (cur, raw) => {
    if (!raw) return null;
    const hasPerms = cur.permissions && Object.keys(cur.permissions).length > 0;
    const hasAsks = cur.asks && Object.keys(cur.asks).length > 0;
    if (!hasPerms && !hasAsks && !cur.orphanLive) return null;
    for (const [id, v] of Object.entries(cur.permissions || {})) {
      if (v === "pending") resolved.push({ run: bindingRunId(cur), request: id, ask: cur.asks?.[id] ?? null });
    }
    delete cur.permissions;
    delete cur.asks;
    delete cur.orphanLive;
    return cur;
  }, now);
  for (const item of resolved) {
    engineState(engine).events.append({ kind: "permission.resolved", run: item.run, issue, request: item.request, subject: item.ask?.subject ?? null, waitMs: waitMsOf(item.ask, now), resolution: reason }, now);
  }
}

// Resolves a target (run or bound implementer) for `engine permission`: returns { backend } or null.
export function resolvePermissionTarget(dir, id, request) {
  const r = readRun(dir, id);
  if (r && r.permissions?.[request] === "pending") return { backend: r.backend };
  const bound = findBindingForPermission(stateOf(dir), id, request);
  if (bound) return { backend: bindingHandle(bound) };
  return r ? { backend: r.backend } : null;
}

// A provider mode that stops the provider asking Paseo, so no APM rule is consulted (full-access in Paseo's UI): the
// registry's bypass modes (providers/index.mjs).
// Records (once per change) that a live run's agent was switched to a bypass mode by hand: the run carries `bypass`, the
// board warns, and the event tells replay why nothing was brokered.
export function noteBypass(engine, r, agent) {
  const mode = BYPASS_MODES.has(agent?.modeId) ? agent.modeId : null;
  if ((r.bypass ?? null) === mode) return;
  updateRun(engineState(engine), r.run, { bypass: mode }, engine.now());
  engineState(engine).events.append({ kind: mode ? "permission.bypass_detected" : "permission.bypass_cleared", run: r.run, mode }, engine.now());
}

// Reconciles bound, unarchived implementer sessions not covered by a LIVE run via direct backend.status() point lookups:
// brokers live pending permissions under the implementer role policy, records orphaned-live sessions, and clears stale
// permission/orphan state when the session is archived, vanished, or covered by a live run again.
export async function reconcileBoundSessions(engine, kind, backend, coveredAgents, { agent = null, coveredIssues = new Set(), now = engine.now() } = {}) {
  const out = { runs: 0, pending: 0 };
  for (const b of listBindings(engineState(engine))) {
    if (b.agent?.kind !== kind || !b.agent?.agentId) continue;
    if (coveredAgents.has(b.agent.agentId) || coveredIssues.has(b.issue)) {
      clearBindingPermissions(engine, b.issue, "covered", now);
      continue;
    }
    if (agent && b.agent.agentId !== agent) continue;
    const handle = bindingHandle(b);
    if (!handle) continue;
    let a;
    try {
      a = await backend.status(handle);
    } catch (e) {
      ignore("transient backend status failure leaves binding state intact", e);
      continue;
    }
    if (!a || a.archived) {
      clearBindingPermissions(engine, b.issue, !a ? "vanished" : "archived", now);
      continue;
    }
    const left = await brokerBindingRequests(engine, b, a, backend);
    const st = stateFromAgent(a);
    const orphan = st === "running" || st === "waiting" || left > 0;
    if (orphan) {
      editBinding(engineState(engine), b.issue, (cur, raw) => {
        if (!raw) return null;
        cur.orphanLive = { at: cur.orphanLive?.at ?? new Date(now).toISOString(), status: a.status ?? st, agentId: b.agent.agentId, run: b.turn?.run ?? b.agent.run ?? null, pendingPermissions: left };
        return cur;
      }, now);
      out.runs++;
      out.pending += left;
    } else if (b.orphanLive) {
      editBinding(engineState(engine), b.issue, (cur, raw) => {
        if (!raw || !cur.orphanLive) return null;
        delete cur.orphanLive;
        return cur;
      }, now);
    }
  }
  return out;
}

// The maintainer's answer to a request the broker left pending (the board's Deny / Allow once / Always allow):
// "always" first writes a grant for the run's role (alwaysAllow, applied under every profile), then the request is
// answered on the backend, recorded on the run (or bound implementer) and logged with who answered. Throws when the
// request is not pending.
// `resolutionBy` is "maintainer" or "supervisor" (the Autopilot supervisor, with a `reason`): it never writes a grant,
// so only deny and once are accepted from it.
// The supervisor could not decide: keep the request pending and record a note for the maintainer on its ask (the card
// shows it). Resolves nothing and sends nothing to the backend. A later `ask` replaces the note; any answer removes it
// with the ask. Written inside the record's mutex, so a broker tick or an answer in between never loses or revives it.
export function notePermission(engine, run, requestId, { by, note }) {
  const at = new Date(engine.now()).toISOString();
  const supervisor = { note, by, at };
  const st = engineState(engine);
  let issue = null;
  let done = false;
  const r = readRun(st, run);
  if (r && r.permissions?.[requestId] === "pending") {
    updateRun(st, run, (cur) => {
      if (cur.permissions?.[requestId] !== "pending" || !cur.asks?.[requestId]) return {};
      done = true;
      return { asks: { ...cur.asks, [requestId]: { ...cur.asks[requestId], supervisor } } };
    }, engine.now());
  } else {
    const b = findBindingForPermission(st, run, requestId);
    if (b && b.permissions?.[requestId] === "pending") {
      issue = b.issue;
      editBinding(st, b.issue, (cur, raw) => {
        if (!raw || cur.permissions?.[requestId] !== "pending" || !cur.asks?.[requestId]) return null;
        done = true;
        cur.asks = { ...cur.asks, [requestId]: { ...cur.asks[requestId], supervisor } };
        return cur;
      }, engine.now());
    }
  }
  if (!done) throw Object.assign(new Error(`run ${run} has no pending request ${requestId}`), { code: "NOT_PENDING" });
  const subject = (readRun(st, run)?.asks?.[requestId] ?? findBindingForPermission(st, run, requestId)?.asks?.[requestId])?.subject ?? null;
  st.events.append({ kind: "permission.note", run, ...(issue ? { issue } : {}), request: requestId, by, note, subject }, engine.now());
  return { run, request: requestId, note, issue };
}

// `shown`: the draft facts the board showed for a held filing; the answer is refused with DRAFT_CHANGED when the file no longer holds them.
// `draft`: the maintainer's edit of a held filing ({ title, type, labels, body }); written into the run's draft file
// before the allow goes out (see applyIntakeAnswer).
export async function answerPermission(engine, run, requestId, answer, { by, backend, answers = null, reason = null, note = null, draft = null, shown = null, resolutionBy = "maintainer" }) {
  if (!PERMISSION_ANSWERS.includes(answer) && answer !== "answer") throw new Error(`answer is one of ${PERMISSION_ANSWERS.join(", ")}, answer`);
  if (resolutionBy === "supervisor" && answer !== "deny" && answer !== "once") {
    throw Object.assign(new Error("the supervisor may only answer deny or once, never always or a question"), { code: "INVALID_ANSWER" });
  }
  const r = readRun(engineState(engine), run);
  if (r && r.permissions?.[requestId] === "pending") {
    const ask = r.asks?.[requestId] ?? null;
    if (isQuestionAsk(ask)) {
      if (answer !== "answer") {
        throw Object.assign(new Error("native questions require structured answers, not deny, once, or always"), { code: "INVALID_ANSWER" });
      }
      const cleaned = validateQuestionAnswers(ask, answers);
      const response = buildQuestionResponse(ask, cleaned);
      const suspended = Boolean(r.userWaitSuspended);
      if (suspended && !hasFreeRoleSlot(listRuns(engineState(engine)), r.role, engine.config)) {
        updateRun(engineState(engine), run, (cur) => {
          const { [requestId]: _answered, ...asks } = cur.asks || {};
          return {
            permissions: { ...(cur.permissions || {}), [requestId]: "queued" },
            asks,
            userWaitSuspended: {
              ...(cur.userWaitSuspended || {}),
              pendingResume: {
                requestId,
                answer: "answer",
                decision: "approve",
                response,
                answers: cleaned,
                by,
                at: new Date(engine.now()).toISOString(),
              },
            },
          };
        }, engine.now());
        engineState(engine).events.append({ kind: "permission.answer", run, request: requestId, answer: "answer", answers: cleaned, by, subject: ask?.subject ?? null, waitMs: waitMsOf(ask, engine.now()), resolution: "maintainer:answer", queued: true }, engine.now());
        return { run, request: requestId, answer: "answer", answers: cleaned, grant: null, queued: true };
      }
      try {
        await backend.respondToPermission(r.backend, requestId, response);
      } catch (e) {
        const message = String(e?.message || e).split("\n")[0];
        updateRun(engineState(engine), run, (cur) => {
          if (cur.permissions?.[requestId] !== "pending" || !cur.asks?.[requestId]) return {};
          return { asks: { ...cur.asks, [requestId]: { ...cur.asks[requestId], deliveryError: { message, at: new Date(engine.now()).toISOString() } } } };
        }, engine.now());
        throw e;
      }
      updateRun(engineState(engine), run, (cur) => {
        const { [requestId]: _answered, ...asks } = cur.asks || {};
        return { permissions: { ...(cur.permissions || {}), [requestId]: "approve" }, asks, ...(cur.userWaitSuspended ? { userWaitSuspended: null } : {}) };
      }, engine.now());
      engineState(engine).events.append({ kind: "permission.answer", run, request: requestId, answer: "answer", answers: cleaned, by, subject: ask?.subject ?? null, waitMs: waitMsOf(ask, engine.now()), resolution: "maintainer:answer" }, engine.now());
      return { run, request: requestId, answer: "answer", answers: cleaned, grant: null };
    }
    if (answer === "answer") {
      throw Object.assign(new Error("ordinary permission requests only accept deny, once, or always"), { code: "INVALID_ANSWER" });
    }
    applyIntakeAnswer(ask, answer, draft, shown, { cwd: r.cwd ?? null, root: engine.config?.root ?? null }, (fresh) => {
      updateRun(engineState(engine), run, (cur) => (cur.permissions?.[requestId] === "pending" && cur.asks?.[requestId] ? { asks: { ...cur.asks, [requestId]: { ...cur.asks[requestId], draft: fresh } } } : {}), engine.now());
    });
    // A script-like command has no pattern (patternFor returns null): "always" is answered once and no grant is written.
    const grant = answer === "always" && ask?.pattern !== null ? alwaysAllow(engine, { run }, { id: requestId }, { by, pattern: ask?.pattern ?? null }) : null;
    const response = answer === "deny" ? { behavior: "deny", message: denialMessage(by, ask, "Say so in your report instead of working around it.", { supervisor: resolutionBy === "supervisor", reason, note }) } : { behavior: "allow" };
    const decision = answer === "deny" ? "deny" : "approve";
    const suspended = Boolean(r.userWaitSuspended);
    if (suspended && !hasFreeRoleSlot(listRuns(engineState(engine)), r.role, engine.config)) {
      updateRun(engineState(engine), run, (cur) => {
        const { [requestId]: _answered, ...asks } = cur.asks || {};
        return {
          permissions: { ...(cur.permissions || {}), [requestId]: "queued" },
          asks,
          userWaitSuspended: {
            ...(cur.userWaitSuspended || {}),
            pendingResume: {
              requestId,
              answer,
              decision,
              response,
              by,
              at: new Date(engine.now()).toISOString(),
              ...(reason ? { reason } : {}),
              ...(grant ? { grant: grant.id } : {}),
            },
          },
        };
      }, engine.now());
      engineState(engine).events.append({ kind: "permission.answer", run, request: requestId, answer, by, subject: ask?.subject ?? null, waitMs: waitMsOf(ask, engine.now()), resolution: `${resolutionBy}:${answer}`, queued: true, ...(reason ? { reason } : {}), ...(grant ? { grant: grant.id } : {}) }, engine.now());
      return { run, request: requestId, answer, grant, queued: true };
    }
    await backend.respondToPermission(r.backend, requestId, response);
    // Merged inside the run's mutex: a broker tick writing other requests meanwhile keeps them, and this answer.
    updateRun(engineState(engine), run, (cur) => {
      const { [requestId]: _answered, ...asks } = cur.asks || {};
      return { permissions: { ...(cur.permissions || {}), [requestId]: decision }, asks, ...(cur.userWaitSuspended ? { userWaitSuspended: null } : {}) };
    }, engine.now());
    engineState(engine).events.append({ kind: "permission.answer", run, request: requestId, answer, by, subject: ask?.subject ?? null, waitMs: waitMsOf(ask, engine.now()), resolution: `${resolutionBy}:${answer}`, ...(reason ? { reason } : {}), ...(grant ? { grant: grant.id } : {}) }, engine.now());
    return { run, request: requestId, answer, grant };
  }
  const b = findBindingForPermission(engineState(engine), run, requestId);
  if (b && b.permissions?.[requestId] === "pending") {
    const handle = bindingHandle(b);
    if (!handle) throw Object.assign(new Error(`bound issue #${b.issue} has no backend agent`), { code: "NO_RUN" });
    const ask = b.asks?.[requestId] ?? null;
    if (isQuestionAsk(ask)) {
      if (answer !== "answer") {
        throw Object.assign(new Error("native questions require structured answers, not deny, once, or always"), { code: "INVALID_ANSWER" });
      }
      const cleaned = validateQuestionAnswers(ask, answers);
      const response = buildQuestionResponse(ask, cleaned);
      try {
        await backend.respondToPermission(handle, requestId, response);
      } catch (e) {
        const message = String(e?.message || e).split("\n")[0];
        editBinding(engineState(engine), b.issue, (cur, raw) => {
          if (!raw || cur.permissions?.[requestId] !== "pending" || !cur.asks?.[requestId]) return null;
          cur.asks = { ...cur.asks, [requestId]: { ...cur.asks[requestId], deliveryError: { message, at: new Date(engine.now()).toISOString() } } };
          return cur;
        }, engine.now());
        throw e;
      }
      editBinding(engineState(engine), b.issue, (cur, raw) => {
        if (!raw) return null;
        const { [requestId]: _answered, ...asks } = cur.asks || {};
        cur.permissions = { ...(cur.permissions || {}), [requestId]: "approve" };
        cur.asks = asks;
        return cur;
      }, engine.now());
      engineState(engine).events.append({ kind: "permission.answer", run, issue: b.issue, request: requestId, answer: "answer", answers: cleaned, by, subject: ask?.subject ?? null, waitMs: waitMsOf(ask, engine.now()), resolution: "maintainer:answer" }, engine.now());
      return { run, request: requestId, answer: "answer", answers: cleaned, grant: null, issue: b.issue };
    }
    if (answer === "answer") {
      throw Object.assign(new Error("ordinary permission requests only accept deny, once, or always"), { code: "INVALID_ANSWER" });
    }
    applyIntakeAnswer(ask, answer, draft, shown, { cwd: b.worktree ?? null, root: engine.config?.root ?? null }, (fresh) => {
      editBinding(engineState(engine), b.issue, (cur, raw) => {
        if (!raw || cur.permissions?.[requestId] !== "pending" || !cur.asks?.[requestId]) return null;
        cur.asks = { ...cur.asks, [requestId]: { ...cur.asks[requestId], draft: fresh } };
        return cur;
      }, engine.now());
    });
    let grant = null;
    if (answer === "always" && ask?.pattern !== null) {
      if (!engine.store) throw new Error("no config store to write the grant to");
      const pattern = ask?.pattern || patternFor({ id: requestId }, b.provider ?? b.agent?.provider ?? null);
      grant = engine.store.addGrant({ role: "implementer", pattern, by, reason: `always allowed from bound issue #${b.issue}` });
    }
    const response = answer === "deny" ? { behavior: "deny", message: denialMessage(by, ask, "Say so in your report instead of working around it.", { supervisor: resolutionBy === "supervisor", reason, note }) } : { behavior: "allow" };
    await backend.respondToPermission(handle, requestId, response);
    editBinding(engineState(engine), b.issue, (cur, raw) => {
      if (!raw) return null;
      const { [requestId]: _answered, ...asks } = cur.asks || {};
      cur.permissions = { ...(cur.permissions || {}), [requestId]: answer === "deny" ? "deny" : "approve" };
      cur.asks = asks;
      return cur;
    }, engine.now());
    engineState(engine).events.append({ kind: "permission.answer", run, issue: b.issue, request: requestId, answer, by, subject: ask?.subject ?? null, waitMs: waitMsOf(ask, engine.now()), resolution: `${resolutionBy}:${answer}`, ...(reason ? { reason } : {}), ...(grant ? { grant: grant.id } : {}) }, engine.now());
    return { run, request: requestId, answer, grant, issue: b.issue };
  }
  if (!r && !b) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  throw Object.assign(new Error(`run ${run} has no pending request ${requestId}`), { code: "NOT_PENDING" });
}
