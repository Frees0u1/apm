// The engine's permission hook (spec: workflow/spec/permissions.md). Every tick's reconcile calls
// brokerRequests() for each live run with the pending requests its agent lists (`agent.permission.before` only nudges
// the board's engine host to tick early; hook events are hints). onPermission() decides each new request; an
// approve or deny is answered on the backend (respondToPermission). A pending request is left for the maintainer: the
// run is marked `waiting` and a `permission` signal is queued, so the board and the supervisor see it; once the
// maintainer answers in Paseo the agent lists no request and reconcile moves the run back to `running`. The maintainer's "Always allow" calls
// alwaysAllow(), which writes a grant into permissions.yml (applied under every profile).
import { engineState, stateOf } from "./state/index.mjs";
import { firstLine } from "../../../shared/helpers.mjs";
import { reservedLoopbackPorts } from "../../../shared/config-schema.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { actionFor, decide, isNativeQuestion, normalize, patternFor, reportQuestion } from "../broker.mjs";
import { normalizeDenialShape, sanitizeDenialText } from "../denial-shape.mjs";
import { expandsInWords, parseCommand, simples } from "../parse-cmd.mjs";
import { draftFacts, draftOf, fileFlags, kitRepo, readPackage } from "../request.mjs";
import { repoSlug } from "../state.mjs";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { waitMsOf } from "./asktimeout.mjs";
import { rolePolicy } from "../policy.mjs";
import { roleRules } from "../config/permission-entries.mjs";
import { configuredSkills } from "../skill-names.mjs";
import { globalNpmRoot, kitReadPaths, PACKAGE_ROOT, readableDirs } from "../skills.mjs";
import { npmScriptsContext } from "./npm-scripts.mjs";
import { registryConfigContext } from "./registry-config.mjs";
import { BYPASS_MODES, providerFor } from "../providers/index.mjs";
import { isTerminal, listRuns, readRun, transition, updateRun } from "./runs.mjs";
import { activeDecisionGrants } from "./decision-grants.mjs";
import { hasFreeRoleSlot } from "./non-blocking.mjs";
import { editBinding, listBindings, readBinding, refusalOf } from "./implementers.mjs";
import { stateFromAgent } from "./backend.mjs";
import { enqueue, permissionKey } from "./signals.mjs";
import { brokerTarget } from "./broker-target.mjs";
import { answerTarget, checkAnswer, endedError } from "./answer-target.mjs";
import { answerFiling, heldResponse, holdFiling, privateResponse, readFiling, unreadableResponse } from "./filings.mjs";
import { assertPublicText } from "../../../server/github-privacy.mjs";

export { denialMessage, isQuestionAsk } from "./answer-target.mjs";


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

const withNpmScripts = (ctx, request) => {
  const args = { worktree: ctx.worktree, repo: ctx.repo, defaultBranch: ctx.defaultBranch, state: ctx.state, command: request?.input?.command };
  return { ...ctx, npmScripts: npmScriptsContext(args), registryConfig: registryConfigContext(args) };
};

// The distinct worktrees of the repository's run records (the supervisor may read them), never the primary checkout.
const runWorktrees = (state, root) => [...new Set(listRuns(state).map((r) => r.cwd).filter((c) => c && c !== root))];

// The context a run of `role` is judged in, for a worktree at `cwd`: the one builder the engine's supervisor broker and
// `permissions explain` share. The supervisor has no worktree; it reads the state directory and the recorded run worktrees.
// `request` (optional) is the request to be judged: with an `npm run` command the context carries the npm scripts.
export function brokerContext(config, { role, provider, cwd, state, request = null }) {
  const supervisor = role === "supervisor";
  const ctx = { ...hostContext(config.root), commands: config.commands, checks: config.checks, verification: config.verification, skills: configuredSkills(config), rules: roleRules(config, role), state, kit: provider ? kitReadPaths(config, provider) : [], readable: readableDirs(config), trustedDomains: config.permissions?.trustedDomains, loopbackPorts: config.permissions?.loopbackPorts, reservedPorts: reservedLoopbackPorts(), repo: config.root, worktree: supervisor ? null : cwd, ...(supervisor ? { worktrees: runWorktrees(state, config.root) } : {}) };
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

// The local layer of the broker: the user's grants and entries in force (store.localPermissions); a store with only grants() still works.
export const localLayer = (engine) => engine.store?.localPermissions?.() ?? engine.store?.grants?.() ?? [];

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

// The draft a held `apm-flow request file` would file, for the card: read from the draft file the command names, in the
// run's working directory. `root`: the repository the engine runs for (this repository unless --upstream).
// Also `file` (the draft file the line names).
// The `request file` unit of a line, and whether a `cd`, `pushd` or `popd` comes before it: then `--file` names a file in
// another directory than the one the engine reads.
const NO_CWD_REASON = "the run has no working directory to read its draft from";
export function intakeLine(command) {
  const units = simples(parseCommand(command));
  const named = units.flatMap((s, i) => (s.words.includes("request") && s.words.includes("file") ? [i] : []));
  const at = named[0] ?? -1;
  // A line that does not parse has no `expansion`: the draft check then falls back to any `$` or backtick in a word.
  if (at < 0) return { words: command.split(/\s+/), moved: false, expansion: undefined };
  // Two units that name `request file` (`echo request file && apm-flow request file ...`): the engine cannot tell which one
  // files, so the card refuses the draft and shows the raw command.
  const expansion = named.length > 1 || expandsInWords(units[at]);
  return { words: units[at].words, moved: units.slice(0, at).some((s) => ["cd", "pushd", "popd"].includes(s.words[0])), expansion };
}

function intakeDraft(q, provider, where = {}) {
  return intakeFacts(normalize(q, provider).command ?? "", where);
}

const kitRepoNameOrNull = () => {
  try {
    return kitRepo(readPackage(PACKAGE_ROOT));
  } catch (e) {
    ignore("the kit's repository is unknown: an --upstream draft shows no repository", e);
    return null;
  }
};
const MOVED = "the command changes directory before it files, so its --file is not the file the engine can read";

// `cwd`: the run's own working directory; `root`: the repository, a fallback to read from.
function intakeFacts(command, { cwd = null, root = null }) {
  const { words, moved, expansion } = intakeLine(command);
  const kitRepoName = kitRepoNameOrNull();
  const repo = root ? repoSlug(root) : null;
  if (moved) return { repo: words.includes("--upstream") ? kitRepoName : repo, error: MOVED };
  return draftFacts(words, { cwd: cwd ?? root, repo, kitRepoName, expansion });
}

// The repository a `request file` of this run files into: the kit's with --upstream, else the engine's own.
function filingRepo(flags, root) {
  if (flags.upstream) return kitRepoNameOrNull();
  return root ? repoSlug(root) : null;
}

// { draft } of a `request file` line read in the run's working directory, or { error } with the reason it cannot be.
export function readIntake({ words, moved, expansion }, cwd, repo) {
  if (moved) return { error: MOVED };
  if (!cwd) return { error: NO_CWD_REASON };
  if (!repo) return { error: "the repository to file into is unknown" };
  try {
    return { draft: draftOf(words, { cwd, expansion }) };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

// A `request file` the broker holds for the maintainer, on a worker run or a bound implementer: the engine keeps a copy of
// the draft (filings.mjs), and answers the agent at once, so the run neither waits nor loses its verdict to a timeout.
// A draft the engine cannot read is denied at once with the reason, and nothing is held. Returns the decision to send.
// The supervisor has no run: `r` is then a synthetic target (run "supervisor", cwd the checkout; see supervisor-agent.mjs).
// The response carries the provider's own action id (`actionFor`), so an ACP provider such as agy accepts the deny.
export function holdIntake(engine, r, q, d, now) {
  const line = intakeLine(normalize(q, r.provider).command ?? "");
  const flags = fileFlags(line.words);
  const repo = filingRepo(flags, engine.config?.root ?? null);
  const { draft, error } = readIntake(line, r.cwd, repo);
  if (error) return { ...d, decision: "deny", rule: "filing-unreadable", filing: "unreadable", response: { ...unreadableResponse(error), ...actionFor(q, "deny") } };
  // The check that the approval runs again (fileHeld): the agent can still correct a draft that it refuses.
  // The whole draft is checked, with the text of an epic's items too; assertPublicText decodes JSON strings.
  let kinds = [];
  try {
    assertPublicText(JSON.stringify(draft));
  } catch (e) {
    if (e.code !== "PRIVATE_CONTENT") throw e;
    kinds = e.kinds;
  }
  if (kinds.length) return { ...d, subject: "apm-flow request file (private content)", decision: "deny", rule: "filing-private", filing: "private", response: { ...privateResponse(kinds), ...actionFor(q, "deny") } };
  const st = engineState(engine);
  // A request held before (the send of the answer failed, and the next pass decides it again) keeps its record: the
  // maintainer may have answered it meanwhile, and a new record would open it again.
  if (!readFiling(st, r.run, q.id)) {
    holdFiling(st, { run: r.run, request: q.id, role: r.role, provider: r.provider ?? null, model: r.model ?? null, ref: r.ref ?? null, subject: d.subject, rule: d.rule, repo, upstream: flags.upstream, noEnv: flags.noEnv, requestId: flags.requestId ?? randomUUID(), since: flags.since ?? null, draft }, now);
    enqueue(st, { key: permissionKey(r.run, q.id), kind: "permission", text: permissionSignalText(r.role === "supervisor" ? "the supervisor" : label(r), q, d), ref: r.ref ?? null }, now);
  }
  return { ...d, decision: "deny", rule: "filing-held", filing: "held", response: { ...heldResponse, ...actionFor(q, "deny") } };
}
export const holdsFiling = (d) => d.decision === "pending" && d.held === "intake-file";

// `where`: { cwd, root } of the run, to read the draft of a held `request file` (see intakeDraft).
export function buildAskRecord(q, d, provider, now, existing = null, where = {}) {
  const at = existing?.at ?? new Date(now).toISOString();
  const intake = d.held === "intake-file";
  const base = {
    subject: d.subject,
    rule: d.rule,
    tier: d.tier ?? null,
    provider: provider ?? null,
    // A filing or admin-ask command is answered once: "Always allow" writes no grant (no pattern).
    pattern: isNativeQuestion(q) || intake || d.held === "admin-ask" ? null : patternFor(q, provider),
    at,
    ...(intake ? { held: d.held, draft: intakeDraft(q, provider, where) } : {}),
    // A user's own ask: "Always allow" answers once (answer-target.mjs).
    ...(!intake && d.held ? { held: d.held, ...(d.heldWhy ? { heldWhy: d.heldWhy } : {}) } : {}),
    ...(d.userAsk ? { userAsk: true } : {}),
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
  if (d.held === "admin-ask") {
    return `${who} asks to run \`${d.subject}\` (${d.rule}); held (admin-ask): only the maintainer can answer`;
  }
  if (d.held && d.held !== "intake-file") {
    return `${who} asks to run \`${d.subject}\` (${d.rule}); held (${d.held}${d.heldWhy ? `: ${d.heldWhy}` : ""}): only the maintainer can allow; deny with a fix or leave it`;
  }
  return `${who} asks to run \`${d.subject}\` (${d.rule}); approve once or always`;
}

export function parseAnswersOption(answer, raw) {
  if (answer !== "answer") return null;
  if (!raw) throw Object.assign(new Error("engine permission <run|supervisor> <request> answer requires --answers '<json>'"), { code: "INVALID_ANSWER" });
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`invalid --answers JSON: ${firstLine(e)}`), { code: "INVALID_ANSWER" });
  }
}

// `--draft '<json>'` (the edited draft of a held filing), or null. The CLI still accepts `--shown` from the board and ignores it.
export function parseDraftOption(raw, name = "--draft") {
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`invalid ${name} JSON: ${firstLine(e)}`), { code: "INVALID_DRAFT" });
  }
}

export function formatPermissionAnswer(res, target) {
  // A notice (an answer held by the user's own ask, so no entry was written) ends the line: the board shows the last line.
  return res.notice ? `${formatAnswerLine(res, target)} ${res.notice}` : formatAnswerLine(res, target);
}

function formatAnswerLine(res, target) {
  if (res.filing) return res.answer === "deny" ? `declined the filing ${res.request} of ${target}` : `filed #${res.number}${res.again ? " (it was already filed)" : ""} for request ${res.request} of ${target}`;
  if (res.answer === "answer") return `answered question ${res.request} of ${target}`;
  const grantRole = res.grant ? (res.grant.role ?? "supervisor") : null;
  if (res.grant?.match) {
    const { decision, id, match } = res.grant;
    return `${decision === "deny" ? "denied" : "allowed"} request ${res.request} of ${target} with entry ${id} (${grantRole}: ${decision} ${match})`;
  }
  return `${res.answer === "deny" ? "denied" : "allowed"} request ${res.request} of ${target}${res.grant ? `; grant ${res.grant.id} (${grantRole}: ${res.grant.pattern}) applies under every profile` : ""}`;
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
    return { decision: "pending", rule: `broker-error: ${firstLine(e)}`, subject, cap: null, grant: null, tier: 3, response: null };
  }
};
const decideOnce = (engine, r, request, ctx) => {
  // The decision grants of this run only, read from its record now (a run that ended has none in force).
  const decisionGrants = activeDecisionGrants(readRun(engineState(engine), r.run) ?? r, engine.now?.() ?? Date.now());
  const full = { ...hostContext(ctx.repo), decisionGrants, unattended: unattendedFor(engine, r), commands: engine.config?.commands, checks: engine.config?.checks, verification: engine.config?.verification, skills: configuredSkills(engine.config), rules: roleRules(engine.config, r.role, engine.now?.()), now: engine.now?.(), state: engine.dir, kit: r.provider ? kitReadPaths(engine.config, r.provider) : [], readable: readableDirs(engine.config), trustedDomains: engine.config?.permissions?.trustedDomains, loopbackPorts: engine.config?.permissions?.loopbackPorts, reservedPorts: reservedLoopbackPorts(), ...ctx };
  return decide({ run: { role: r.role, provider: r.provider }, policy: rolePolicy(engine.config, r.role), grants: localLayer(engine), request, ctx: withNpmScripts(full, request) });
};

const MAX_RUN_DENIALS = 20;
const deniedSubject = (request, provider, d) => normalizeDenialShape(normalize(request, provider), d);
const eventSubject = (request, provider, d) => (d.decision === "deny" && !d.filing ? deniedSubject(request, provider, d) : d.subject);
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
  const decided = decideFor(engine, r, request, ctx);
  // A held filing is answered at once; the run does not wait (see holdIntake).
  const d = holdsFiling(decided) ? holdIntake(engine, r, request, decided, now) : decided;
  const subject = eventSubject(request, r.provider, d);
  engineState(engine).events.append({ kind: "permission", run: r.run, role: r.role, provider: r.provider ?? null, request: request.id ?? null, decision: d.decision, rule: d.rule, tier: d.tier ?? null, subject, ...(d.held ? { held: d.held } : {}) }, now);
  if (d.decision === "deny" && !d.filing) {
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

// The run patch that queues an answer on a user-wait-suspended run: the request is `queued`, its ask removed, and the
// answer kept as the run's `pendingResume` until a role slot is free.
function queuedPatch(cur, requestId, pendingResume) {
  const { [requestId]: _queued, ...asks } = cur.asks || {};
  return { permissions: { ...(cur.permissions || {}), [requestId]: "queued" }, asks, userWaitSuspended: { ...(cur.userWaitSuspended || {}), pendingResume } };
}

// Whether an answer to run record `rec` must wait: the run is suspended on a user wait and no `role` slot is free.
const mustQueue = (engine, rec, role) => Boolean(rec.userWaitSuspended) && !hasFreeRoleSlot(listRuns(engineState(engine)), role, engine.config, engineState(engine));

// Queues a broker re-decision on a user-wait-suspended run when no role slot is free.
function queueSuspendedResume(engine, r, q, again) {
  const pendingResume = { requestId: q.id, answer: again.decision === "deny" ? "deny" : "once", decision: again.decision, response: again.response, by: "broker", at: new Date(engine.now()).toISOString() };
  updateRun(engineState(engine), r.run, (cur) => (isTerminal(cur) ? null : queuedPatch(cur, q.id, pendingResume)), engine.now());
}

// The requests an agent lists for run `r` (backend list()/status() shape: `requests`, Paseo AgentPermissionRequest
// objects), each decided once: approve and deny are answered on the backend, pending stays for the maintainer. The
// decisions are kept on the run (`permissions`: request id -> decision) so a request is never decided twice. A pending
// request the agent no longer lists (answered in Paseo itself, or its turn cancelled) is dropped with its ask, so the
// board's "Waits on you" does not keep it. The run is merged inside its mutex, changing only the ids decided or dropped
// here, so an answerPermission() landing during the tick is kept. Returns how many of the agent's requests are still
// pending (the run is `waiting` while any is).
export async function brokerRequests(engine, r, agent, backend) {
  const ctx = { worktree: r.cwd ?? null, repo: engine.config?.root ?? null };
  return brokerTarget(engine, {
    handle: r.backend,
    askWhere: { cwd: r.cwd, root: engine.config?.root },
    initial: { permissions: r.permissions, asks: r.asks },
    goneStates: ["pending", "queued"],
    enqueueOnFirstPending: false,
    signal: {
      key: (id) => permissionKey(r.run, id),
      text: (q, d) => permissionSignalText(label(r), q, d),
      ref: r.ref,
    },
    read: () => {
      const cur = readRun(engineState(engine), r.run) ?? r;
      return { permissions: cur.permissions, asks: cur.asks, raw: cur };
    },
    skip: (q, cur, prior) => (prior === "queued" || cur.raw.userWaitSuspended?.pendingResume?.requestId === q.id ? "left" : null),
    staleApprovals: (q) => reportQuestion(r, q),
    decide: (q) => decideFor(engine, r, q, ctx),
    decideFirst: (q) => onPermission(engine, { run: r.run }, q, ctx),
    buildAsk: (q, d, existing, where, at) => buildAskRecord(q, d, r.provider, at, existing, where),
    onAgainDecided: (q, again, cur) => {
      if (!mustQueue(engine, cur.raw, r.role)) return false;
      queueSuspendedResume(engine, r, q, again);
      return true;
    },
    onAgainSent: (q, again, at) => {
      const againSubject = eventSubject(q, r.provider, again);
      engineState(engine).events.append({ kind: "permission", run: r.run, role: r.role, provider: r.provider ?? null, request: q.id, decision: again.decision, rule: again.rule, tier: again.tier ?? null, subject: againSubject, again: true, waitMs: waitMsOf(r.asks?.[q.id], at), resolution: "broker" }, at);
      if (again.decision === "deny") {
        updateRun(engineState(engine), r.run, (cur) => ({ denials: mergeDenial(cur.denials, againSubject, again.rule) }), engine.now());
      }
    },
    onGone: (goneIds) => {
      for (const id of goneIds) {
        engineState(engine).events.append({ kind: "permission.resolved", run: r.run, request: id, subject: r.asks?.[id]?.subject ?? null, waitMs: waitMsOf(r.asks?.[id], engine.now()), resolution: "paseo" }, engine.now());
      }
    },
    merge: (apply) => {
      updateRun(engineState(engine), r.run, (cur) => {
        const { permissions, asks, goneIds } = apply(cur.permissions, cur.asks);
        const clearSuspension = goneIds.some((id) => cur.userWaitSuspended?.pendingResume?.requestId === id);
        const patch = { permissions, asks };
        if (clearSuspension || (cur.userWaitSuspended && !Object.values(permissions).some((v) => v === "pending" || v === "queued"))) {
          patch.userWaitSuspended = null;
        }
        return patch;
      }, engine.now());
    },
  }, agent, backend);
}

// Synthetic run id used when surfacing/answering a pending permission on a bound implementer whose run record is missing
// or non-live: prefers the binding's recorded run id so CLI/board targets match real run ids when present.
const bindingRunId = (b) => b?.turn?.run ?? b?.agent?.run ?? `binding:${b.issue}`;

const pendingIds = (permissions) => Object.entries(permissions || {}).filter(([, v]) => v === "pending").map(([id]) => id);

// The pending requests of `runs` (the caller passes the active runs), then those of the bound implementer sessions
// `bindings` that no run shows: [{ r, run, request, ask }] for a run, [{ b, run, request, ask }] for a binding (`run` is
// bindingRunId). A binding's request is left out when a run or an earlier binding has the same agent and request; with
// `byRun`, also when one has the same run id and request. A binding without an agent has no requests here.
export function pendingAsks(runs, bindings = [], { byRun = false } = {}) {
  const out = [];
  const seen = new Set();
  const keysOf = (agentId, run, request) => [...(agentId ? [`agent:${agentId}:${request}`] : []), ...(byRun ? [`run:${run}:${request}`] : [])];
  for (const r of runs) {
    for (const request of pendingIds(r.permissions)) {
      for (const k of keysOf(r.backend?.agentId, r.run, request)) seen.add(k);
      out.push({ r, run: r.run, request, ask: r.asks?.[request] ?? null });
    }
  }
  for (const b of bindings || []) {
    if (!b?.agent?.agentId) continue;
    const run = bindingRunId(b);
    for (const request of pendingIds(b.permissions)) {
      const keys = keysOf(b.agent.agentId, run, request);
      if (keys.some((k) => seen.has(k))) continue;
      for (const k of keys) seen.add(k);
      out.push({ b, run, request, ask: b.asks?.[request] ?? null });
    }
  }
  return out;
}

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
  const ctx = { worktree: r.cwd, repo: engine.config?.root ?? null };
  return brokerTarget(engine, {
    handle,
    askWhere: { cwd: r.cwd, root: engine.config?.root },
    initial: { permissions: b.permissions, asks: b.asks },
    signal: {
      key: (id) => permissionKey(r.run, id),
      text: (q, d) => permissionSignalText(label(r), q, d),
      ref: r.ref,
    },
    read: () => {
      const cur = readBinding(engineState(engine), b.issue) ?? b;
      return { permissions: cur.permissions, asks: cur.asks };
    },
    skip: (q) => (agent?.status === "idle" && reportQuestion(r, q) ? "skip" : null),
    staleApprovals: (q) => reportQuestion(r, q),
    decide: (q) => decideFor(engine, r, q, ctx),
    decideFirst: (q, at) => {
      const decided = decideFor(engine, r, q, ctx);
      const d = holdsFiling(decided) ? holdIntake(engine, r, q, decided, at) : decided;
      engineState(engine).events.append({ kind: "permission", run: r.run, issue: b.issue, role: r.role, provider: r.provider, request: q.id, decision: d.decision, rule: d.rule, tier: d.tier ?? null, subject: eventSubject(q, r.provider, d), ...(d.held ? { held: d.held } : {}) }, at);
      return d;
    },
    buildAsk: (q, d, existing, where, at) => buildAskRecord(q, d, r.provider, at, existing, where),
    onAgainSent: (q, again, at) => {
      engineState(engine).events.append({ kind: "permission", run: r.run, issue: b.issue, role: r.role, provider: r.provider, request: q.id, decision: again.decision, rule: again.rule, tier: again.tier ?? null, subject: eventSubject(q, r.provider, again), again: true, waitMs: waitMsOf(b.asks?.[q.id], at), resolution: "broker" }, at);
    },
    // An id the backend no longer lists is gone for good, decided or pending (it does not list an answered request again).
    goneHeld: true,
    onGone: (goneIds) => {
      for (const id of goneIds.filter((x) => b.permissions[x] === "pending")) {
        engineState(engine).events.append({ kind: "permission.resolved", run: r.run, issue: b.issue, request: id, subject: b.asks?.[id]?.subject ?? null, waitMs: waitMsOf(b.asks?.[id], engine.now()), resolution: "paseo" }, engine.now());
      }
    },
    merge: (apply) => {
      editBinding(engineState(engine), b.issue, (cur, raw) => {
        if (!raw) return null;
        const { permissions, asks } = apply(cur.permissions, cur.asks);
        cur.permissions = permissions;
        cur.asks = asks;
        return cur;
      }, engine.now());
    },
  }, agent, backend);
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

// How long a bound session may run in the backend with no engine run and no queued turn before the engine cancels it.
export const ORPHAN_STOP_MS = 10 * 60 * 1000;

// Cancels the running turn of an orphaned bound session (never archives it) once it has been orphaned for
// ORPHAN_STOP_MS, has no turn that dispatchTurns would send to claim it (an event in the inbox of a stalled, paused or
// waiting binding, or one that admission refuses, claims nothing) and waits on no permission request. A failed cancel
// leaves the state as it is, so the next tick tries again. A dry run writes and cancels nothing.
async function stopStaleOrphan(engine, b, handle, backend, { left, now }) {
  const since = Date.parse(readBinding(engineState(engine), b.issue)?.orphanLive?.at ?? "");
  const claims = b.inbox?.length && !b.stall && !b.paused && !b.wait && !refusalOf(b);
  if (engine.dryRun || left > 0 || claims || !(now - since >= ORPHAN_STOP_MS) || typeof backend.cancel !== "function") return;
  try {
    await backend.cancel(handle);
  } catch (e) {
    ignore("cancelling an orphaned session failed; the next tick tries again", e);
    return;
  }
  editBinding(engineState(engine), b.issue, (cur, raw) => {
    if (!raw || !cur.orphanLive) return null;
    delete cur.orphanLive;
    return cur;
  }, now);
  engineState(engine).events.append({ kind: "implementer.orphan-stopped", issue: b.issue, agent: b.agent.agentId, orphanedSince: new Date(since).toISOString() }, now);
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
      await stopStaleOrphan(engine, b, handle, backend, { left, now });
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
  if (r && !isTerminal(r) && r.permissions?.[requestId] === "pending") {
    updateRun(st, run, (cur) => {
      if (isTerminal(cur) || cur.permissions?.[requestId] !== "pending" || !cur.asks?.[requestId]) return {};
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
  if (!done && r && isTerminal(r)) throw endedError(r, requestId);
  if (!done) throw Object.assign(new Error(`run ${run} has no pending request ${requestId}`), { code: "NOT_PENDING" });
  const subject = (readRun(st, run)?.asks?.[requestId] ?? findBindingForPermission(st, run, requestId)?.asks?.[requestId])?.subject ?? null;
  st.events.append({ kind: "permission.note", run, ...(issue ? { issue } : {}), request: requestId, by, note, subject }, engine.now());
  return { run, request: requestId, note, issue };
}

// `draft`: the maintainer's edit of a held filing ({ title, type, labels, body }), put over the engine's copy of the draft.
// A held filing (filings.mjs) is answered by the engine alone, whether or not its run is still live.
export async function answerPermission(engine, run, requestId, answer, opts) {
  checkAnswer(answer, opts.resolutionBy);
  const st = engineState(engine);
  const filing = readFiling(st, run, requestId);
  if (filing) return answerHeldRequest(engine, filing, answer, opts);
  if (opts.draft != null) throw Object.assign(new Error("an edited draft goes only with once, on a held filing"), { code: "INVALID_ANSWER" });
  const r = readRun(st, run);
  if (r && !isTerminal(r) && r.permissions?.[requestId] === "pending") return answerTarget(engine, runAnswerTarget(engine, r, requestId), requestId, answer, opts);
  const b = findBindingForPermission(st, run, requestId);
  if (b && b.permissions?.[requestId] === "pending") {
    const handle = bindingHandle(b);
    if (!handle) throw Object.assign(new Error(`bound issue #${b.issue} has no backend agent`), { code: "NO_RUN" });
    return answerTarget(engine, bindingAnswerTarget(engine, b, run, handle, requestId), requestId, answer, opts);
  }
  if (r && isTerminal(r)) throw endedError(r, requestId);
  if (!r && !b) throw Object.assign(new Error(`no run ${run}`), { code: "NO_RUN" });
  throw Object.assign(new Error(`run ${run} has no pending request ${requestId}`), { code: "NOT_PENDING" });
}

const REPORT_TAIL = "Say so in your report instead of working around it.";
function answerHeldRequest(engine, filing, answer, opts) {
  if (opts.entry) throw Object.assign(new Error("filings do not accept entries"), { code: "INVALID_ANSWER" });
  if (opts.resolutionBy === "supervisor") throw Object.assign(new Error("a filing waits for the maintainer; the supervisor cannot answer it"), { code: "INVALID_ANSWER" });
  return answerFiling(engine, filing, answer, { by: opts.by, note: opts.note ?? null, draft: opts.draft ?? null });
}
// The answerTarget() adapter of a live run: "always" writes a grant for the run's role before the send (alwaysAllow); an
// answer to a user-wait-suspended run with no free role slot is queued; settling also ends the user-wait suspension.
function runAnswerTarget(engine, r, requestId) {
  const st = engineState(engine);
  const ask = r.asks?.[requestId] ?? null;
  // The run record when the run ended while the answer was on its way: the writes below then leave it as it is, because
  // the end closed every ask of the run (transition()). answerTarget() reads it through `ended()`.
  let endedRec = null;
  const live = (cur, patch) => {
    if (!isTerminal(cur)) return patch();
    endedRec = cur;
    return null;
  };
  return {
    ask,
    handle: r.backend,
    run: r,
    event: { run: r.run, role: r.role, provider: r.provider ?? null },
    result: { run: r.run },
    denyTail: REPORT_TAIL,
    grant: (a, by) => alwaysAllow(engine, { run: r.run }, { id: requestId }, { by, pattern: a?.pattern ?? null }),
    queue: {
      due: () => mustQueue(engine, r, r.role),
      write: (resume) => updateRun(st, r.run, (cur) => live(cur, () => queuedPatch(cur, requestId, resume)), engine.now()),
    },
    // A null patch reaches updateRun as is, so it writes nothing (an empty patch would still bump times.updated).
    merge: (fn) => updateRun(st, r.run, (cur) => live(cur, () => fn({ permissions: cur.permissions, asks: cur.asks, raw: cur })), engine.now()),
    ended: () => endedRec,
    settleExtra: (cur) => (cur.userWaitSuspended ? { userWaitSuspended: null } : {}),
  };
}

// The answerTarget() adapter of a bound implementer with no live run: `run` is the id the answer named; "always" writes
// an implementer grant before the send.
function bindingAnswerTarget(engine, b, run, handle, requestId) {
  const st = engineState(engine);
  const ask = b.asks?.[requestId] ?? null;
  return {
    ask,
    handle,
    event: { run, issue: b.issue, role: "implementer", provider: b.provider ?? b.agent?.provider ?? null },
    run: { role: "implementer", provider: b.provider ?? b.agent?.provider },
    result: { run, issue: b.issue },
    denyTail: REPORT_TAIL,
    grant: (a, by) => {
      if (!engine.store) throw new Error("no config store to write the grant to");
      const pattern = a?.pattern || patternFor({ id: requestId }, b.provider ?? b.agent?.provider ?? null);
      return engine.store.addGrant({ role: "implementer", pattern, by, reason: `always allowed from bound issue #${b.issue}` });
    },
    merge: (fn) => editBinding(st, b.issue, (cur, raw) => {
      const patch = raw ? fn({ permissions: cur.permissions, asks: cur.asks, raw: cur }) : null;
      return patch ? Object.assign(cur, patch) : null;
    }, engine.now()),
  };
}
