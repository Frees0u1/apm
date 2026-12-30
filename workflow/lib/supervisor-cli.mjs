// CLI handler for `apm-flow supervisor ...` (and its legacy alias `apm-flow supervisor ...`).
import { execFileSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import { shortSha } from "../../shared/helpers.mjs";
import { humanGhEnv, isAgentSession } from "./identity.mjs";
import { repoSlug } from "./state.mjs";
import { liveApprovedOnHead } from "./supervisor-approval.mjs";
import * as sessionLock from "./supervisor-session.mjs";
import * as supervisorMode from "./supervisor-mode.mjs";
import { allowWorkerGated, answerArgs, answerPermissionGated, approvePrGated } from "./supervisor-gates.mjs";
import { checkpoint, supervisorStart } from "./engine/session.mjs";
import { ackSupervisorEvents, needsSkipApproval } from "./engine/supervisor.mjs";
import { proposeGrant } from "./engine/decision-grants.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { readSupervisorSummary } from "./stats.mjs";
import { withBackend } from "./engine/backends/factory.mjs";
import { readNarrative, readWatch, writeNarrative } from "./engine/watch.mjs";

const USAGE = "supervisor start [--force] | mode [idle|copilot|autopilot] [--authorize] | approve <pr> --head <sha> [--reason <t>] | allow --role <worker> [--for <dur>] [--reason <t>] | answer <run> <request> allow|deny|ask --reason <t> | grant <run> --pattern <command> --reason <t> | checkpoint | claim [--id <yours>] [--force] | release <id> | status | ack <id...> [--reason <t>] | say --now <t> --stuck <t> --needs <t> | defect <issue> --title <t> | summary [--json] [--since <iso>] | dead-letters [--json] | watch [--json]";

function readConfigSafe(ctx) {
  try {
    return ctx().config;
  } catch (e) {
    ignore("no config: the mode reads from the runtime switch, else copilot", e);
    return null;
  }
}

// A refused claim: the exit code 1 to return, or the busy refusal through fail().
function refused({ fail, errPrint }, r) {
  if (r.busy) fail("another supervisor is claiming right now; run apm-flow supervisor status");
  errPrint(`another supervisor is online: ${sessionLock.describe(r.other)}. Stop, or take over with --force if the maintainer says so.`);
  return 1;
}

// The wanted mode is the first argument that is neither a flag nor the value of --by; none means a read.
function wantedMode(rest) {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--by") i++;
    else if (!rest[i].startsWith("--")) return rest[i];
  }
  return null;
}

// Changes the mode, or binds the claiming chat: { bound } with the bind result or null, or { failed } with what
// fail() returned for a refusal.
function changeMode({ dir, flag, option, fail }, { want, bindClaim }) {
  try {
    const by = option("--by", process.env.USER || null);
    if (bindClaim) {
      const r = supervisorMode.bindClaimedAgent(dir, { by });
      if (!r.ok) return { failed: fail(r.error) };
      return { bound: r };
    }
    if (want) supervisorMode.setMode(dir, want, { by, authorize: flag("--authorize") });
    return { bound: null };
  } catch (e) {
    return { failed: fail(e.message) };
  }
}

function printMode({ dir, flag, ctx, print }, { want, bound }) {
  const config = readConfigSafe(ctx);
  const record = supervisorMode.readMode(dir);
  const mode = supervisorMode.supervisorModeOf(config, dir);
  if (flag("--json")) return print(JSON.stringify({ mode, source: record ? "runtime" : "config", ...(record ? { by: record.by, at: record.at, authorizedAgentId: record.authorizedAgentId ?? null } : {}) }));
  if (bound) return print(`supervisor mode: ${mode}; bound to the claiming chat ${bound.agentId}${bound.unchanged ? " (already bound)" : ""}`);
  return print(want ? `supervisor mode: ${mode}; in force now` : `supervisor mode: ${mode} (${record ? `set by ${record.by ?? "unknown"} at ${record.at}` : "from the configuration"})`);
}

function mode(c) {
  const { rest, paseoAgentId, env, flag, fail } = c;
  const want = wantedMode(rest);
  if (want && (paseoAgentId || isAgentSession(env))) return fail("an agent session cannot change supervisor mode; only the maintainer can");
  const bindClaim = flag("--bind-claim");
  if (bindClaim && want !== "autopilot") return fail("--bind-claim works only with the mode autopilot");
  if (bindClaim && flag("--authorize")) return fail("--bind-claim and --authorize exclude each other");
  const changed = changeMode(c, { want, bindClaim });
  if ("failed" in changed) return changed.failed;
  return printMode(c, { want, bound: changed.bound });
}

function approve({ dir, root, rest, paseoAgentId, option, fail, ctx, print }) {
  try {
    const res = approvePrGated({ dir, root, pr: rest[0], head: option("--head", ""), maintainers: ctx().config.maintainers, reason: option("--reason", ""), paseoAgentId });
    return print(`approved PR #${res.pr} at ${shortSha(res.head)} as ${res.by} (verifier run ${res.run})`);
  } catch (e) {
    return fail(e.message);
  }
}

function allow({ dir, root, paseoAgentId, option, fail, configStore, print }) {
  try {
    const res = allowWorkerGated({ dir, store: configStore(root), role: option("--role", ""), forDuration: option("--for", "6h"), reason: option("--reason", ""), paseoAgentId });
    return print(res.out);
  } catch (e) {
    return fail(e.message);
  }
}

// Async: the answer goes to the agent through the backend factory, which disposes and closes afterwards.
async function answer({ dir, root, rest, paseoAgentId, option, fail, ctx, configStore, print, withBackend: openBackend = withBackend }) {
  const [run, request, reply] = answerArgs(rest);
  try {
    return await openBackend({}, async (backend) => {
      const res = await answerPermissionGated({ dir, config: ctx().config, store: configStore(root), run, request, answer: reply, reason: option("--reason", ""), paseoAgentId, backend });
      if (res.answer === "ask") return print(`noted request ${res.request} of ${run} for the maintainer`);
      return print(`${res.answer === "deny" ? "denied" : "allowed once"} request ${res.request} of ${run}`);
    });
  } catch (e) {
    return fail(e.message);
  }
}

// `grant <run> --pattern <command> --reason <t>`: a proposal to the maintainer to let one active run run one command
// without asking again. It opens a maintainer-only card; the supervisor's own answer never binds it. Idle: refused.
function grant({ dir, rest, paseoAgentId, option, fail, print }) {
  const run = rest.find((a, i) => !a.startsWith("--") && !["--pattern", "--reason"].includes(rest[i - 1]));
  if (!run) return fail("supervisor grant <run> --pattern <command> --reason <text>");
  if (supervisorMode.supervisorModeOf(null, dir) === "idle") return fail("the supervisor is idle: it proposes nothing");
  try {
    const by = paseoAgentId ? `supervisor:${paseoAgentId}` : (process.env.USER || null);
    const { decision, created } = proposeGrant(stateOf(dir), { run, pattern: option("--pattern", ""), reason: option("--reason", ""), by });
    return print(`${created ? "proposed" : "already proposed"} decision ${decision.id} for run ${run}; only the maintainer can answer it`);
  } catch (e) {
    return fail(e.message);
  }
}

function start(c) {
  const { root, dir, paseoAgentId, flag, ctx, configStore, runPreflight, defaultProbe, print } = c;
  const { config, gh } = ctx();
  const r = sessionLock.claimSession(dir, { force: flag("--force"), paseoAgentId, authorizedAgentId: supervisorMode.readMode(dir)?.authorizedAgentId ?? null });
  if (!r.ok) return refused(c, r);
  let pre = null;
  try {
    pre = runPreflight({ config, root, dir, probe: defaultProbe(root) });
  } catch (e) {
    ignore("preflight could not run: the supervisor starts without a preflight section", e);
  }
  return print(supervisorStart({ config, dir, store: configStore(root), claim: r, gh, preflight: pre }));
}

function checkpointSub({ dir, print }) {
  const c = checkpoint(dir);
  print(c.out);
  return c.ok ? 0 : 1;
}

function claim(c) {
  const { dir, paseoAgentId, flag, option, print } = c;
  const r = sessionLock.claimSession(dir, { force: flag("--force"), mine: option("--id", null), paseoAgentId, authorizedAgentId: supervisorMode.readMode(dir)?.authorizedAgentId ?? null });
  if (!r.ok) return refused(c, r);
  if (r.resumed) return print(`supervisor ${r.lock.id} online (claim refreshed)`);
  if (r.other) print(`took over from ${sessionLock.describe(r.other)}`);
  return print(`supervisor ${r.lock.id} online; release it with: apm-flow supervisor release ${r.lock.id}`);
}

function release({ dir, rest, fail, print }) {
  if (!rest[0]) fail("supervisor release <id>");
  const err = sessionLock.releaseSession(dir, rest[0]);
  if (err) fail(err);
  return print(`supervisor ${rest[0]} offline`);
}

function status({ dir, paseoAgentId, print }) {
  const lock = sessionLock.activeSession(dir);
  const agent = sessionLock.readSession(dir)?.agent;
  const record = supervisorMode.readMode(dir);
  const current = record?.mode ?? supervisorMode.supervisorModeOf(null);
  const quiet = current === "idle" ? null : stateOf(dir).doc("supervisor").get()?.quiet;
  const quietNote = quiet ? `; quiet period (${quiet.reason}) until ${quiet.until ?? "unknown"}` : "";
  const binding = record?.authorizePending ? "pending" : record?.authorizedAgentId || "absent";
  const holder = lock ? lock.paseoAgentId || "unknown" : "none";
  const summary = `${lock ? sessionLock.describe(lock) : "no supervisor session online"}${agent ? `; the engine's supervisor agent is ${agent.agentId}` : ""}; mode: ${current}${quietNote}`;
  return print(`${summary}; caller: ${paseoAgentId || "unknown"}; holder: ${holder}; seen: ${lock?.seen ?? "none"}; binding: ${binding}`);
}

function say({ dir, paseoAgentId, option, fail, print }) {
  try {
    const n = writeNarrative(dir, { now: option("--now", ""), stuck: option("--stuck", ""), needs: option("--needs", ""), by: paseoAgentId ? `supervisor:${paseoAgentId}` : (process.env.USER || null) });
    return print(`status recorded at ${n.at}`);
  } catch (e) {
    return fail(e.message);
  }
}

// `defect <issue> --title <t>`: record a process-defect issue.
function defect({ dir, rest, paseoAgentId, option, fail, print }) {
  const issue = Number(rest[0]);
  const title = option("--title", "").trim();
  if (!Number.isInteger(issue) || issue < 1 || !title) return fail("supervisor defect <issue> --title <text>");
  // Every call appends; `supervisorDay` counts each issue once in any window, so a repeat never adds to a count.
  stateOf(dir).events.append({ kind: "supervisor.defect", issue, title, by: paseoAgentId ? `supervisor:${paseoAgentId}` : (process.env.USER || null) }, Date.now());
  return print(`defect #${issue} recorded`);
}

function summary({ dir, flag, option, fail, print }) {
  let s;
  try {
    s = readSupervisorSummary(dir, option("--since", "1d"));
  } catch (e) {
    return fail(e.message);
  }
  if (flag("--json")) return print(JSON.stringify(s, null, 2));
  return print([
    `since ${s.since ?? "the start"}`,
    `swaps: ${s.swaps}`,
    `permissions: ${s.permissions.approved} approved, ${s.permissions.escalated} escalated`,
    `code: ${s.code.approved} approved, ${s.code.escalated} escalated`,
    `defects: ${s.defects.length ? s.defects.map((d) => `#${d.issue} ${d.title}`).join("; ") : "none"}`,
  ].join("\n"));
}

const ACK_FULL_SHA = /^[a-f0-9]{40}$/;

function defaultAckGhExec(root, args) {
  return execFileSync("gh", args, { cwd: root, env: humanGhEnv(process.env), encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }).trim();
}

// Reads live GitHub reviews once for each distinct PR and head pair in the batch, before the locked ledger write.
// A read error, unknown maintainers, a bad PR number or a bad SHA means no confirmation (fail closed).
function buildConfirmedLookup({ dir, root, maintainers, ids, ghExec }) {
  let ledger = {};
  try {
    ledger = stateOf(dir).doc("supervisor").get()?.ledger ?? {};
  } catch {
    ledger = {};
  }
  const pairs = new Map();
  for (const id of new Set(ids)) {
    const item = ledger[id];
    if (!needsSkipApproval(item)) continue;
    const pr = Number(item.subject?.pr);
    const head = item.subject?.head;
    if (!Number.isSafeInteger(pr) || pr <= 0 || typeof head !== "string" || !ACK_FULL_SHA.test(head)) continue;
    const key = `${pr}:${head}`;
    if (!pairs.has(key)) pairs.set(key, { pr, head });
  }
  if (!pairs.size || !Array.isArray(maintainers) || !maintainers.length) return () => false;
  let slug = null;
  try {
    slug = repoSlug(root);
  } catch {
    return () => false;
  }
  const confirmed = new Map();
  for (const [key, { pr, head }] of pairs) {
    try {
      confirmed.set(key, liveApprovedOnHead(pr, slug, head, maintainers, ghExec) === true);
    } catch {
      confirmed.set(key, false);
    }
  }
  return (pr, head) => confirmed.get(`${Number(pr)}:${String(head)}`) === true;
}

// `ack <id...> [--reason <t>]`: an event that was handled is never briefed again. Always exits 0: an id that is acked
// already, or that the ledger does not know, is no error.
// An id that is a verified review with no maintainer approval on its head is refused (exit 1, nothing acked) unless
// the live GitHub reviews confirm a maintainer approval on the same PR and full head, or `--skip-approval <reason>`
// is given.
function ack({ dir, root, rest, paseoAgentId, option, fail, print, ctx, ghExec: injectedGhExec }) {
  const ids = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--reason" && rest[i - 1] !== "--skip-approval");
  if (!ids.length) return fail("supervisor ack <id...> [--reason <t>] [--skip-approval <reason>]");
  const by = paseoAgentId ? `supervisor:${paseoAgentId}` : (process.env.USER || "maintainer");
  let maintainers = null;
  try {
    maintainers = ctx?.()?.config?.maintainers ?? null;
  } catch {
    maintainers = null;
  }
  const ghExec = injectedGhExec ?? ((args) => defaultAckGhExec(root, args));
  const isApprovedOnHead = buildConfirmedLookup({ dir, root, maintainers, ids, ghExec });
  let res;
  try {
    res = ackSupervisorEvents(stateOf(dir), ids, { by, reason: option("--reason", ""), skipApproval: option("--skip-approval", ""), enforceApproval: true, isApprovedOnHead });
  } catch (e) {
    if (e?.code === "SKIP_APPROVAL_REQUIRED") return fail(e.message);
    throw e;
  }
  // An id with no live entry may be mistyped: it is kept 10 minutes in case its event comes, and named apart.
  return print(`acked: ${res.acked.join(" ") || "none"}; already acked: ${res.already.join(" ") || "none"}${res.unknown.length ? `; no such event now (kept 10 min): ${res.unknown.join(" ")}` : ""}`);
}

function subjectText(s) {
  if (typeof s === "string") return s;
  return s == null ? "" : JSON.stringify(s);
}

// Events the supervisor never acked within the delivery window, and briefs that failed too often, newest first.
function deadLetters({ dir, flag, print }) {
  const list = stateOf(dir).deadLetters.list().reverse();
  if (flag("--json")) return print(JSON.stringify(list, null, 2));
  return print(list.length ? list.map((d) => `${d.deadAt}  ${d.kind}  ${d.id}  ${subjectText(d.subject)}  (${d.deliveries?.length ?? 0} deliveries)${d.lastError ? `  ${d.lastError}` : ""}`).join("\n") : "no dead letters");
}

function watch({ dir, flag, print }) {
  const w = readWatch(dir);
  if (flag("--json")) return print(JSON.stringify({ ...w, narrative: readNarrative(dir) }, null, 2));
  return print(w.facts.length ? w.facts.map((f) => `- ${f.text}`).join("\n") : `nothing stuck${w.at ? ` (as of ${w.at})` : " (the engine has not ticked yet)"}`);
}

// Each sub-command and its handler. A handler returns its result unchanged: a number is the exit code, and only
// `answer` returns a promise. An empty sub-command is `status`.
const SUB_COMMANDS = {
  mode,
  approve,
  allow,
  answer,
  grant,
  start,
  checkpoint: checkpointSub,
  claim,
  release,
  status,
  say,
  defect,
  summary,
  ack,
  "dead-letters": deadLetters,
  watch,
};

export function runSupervisorCli({ sub, rest, root, dir, paseoAgentId, env = process.env, flag, option, fail, ctx, configStore, runPreflight, defaultProbe, print, errPrint, withBackend: openBackend, ghExec = null }) {
  const handler = Object.hasOwn(SUB_COMMANDS, sub || "status") ? SUB_COMMANDS[sub || "status"] : null;
  if (!handler) return fail(USAGE);
  return handler({ sub, rest, root, dir, paseoAgentId, env, flag, option, fail, ctx, configStore, runPreflight, defaultProbe, print, errPrint, withBackend: openBackend, ghExec });
}
