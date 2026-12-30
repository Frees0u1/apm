// How a waiting implementer binding goes on: the maintainer's reply lifts a stall or answers a needs-user turn, and a stall raised because the bound
// session could not take a turn lifts itself once it can.
import { ignore } from "../../../shared/ignore.mjs";
import { isSignalItem, issueFromBranch } from "../protocol.mjs";
import { signalOpts } from "../status.mjs";
import { resolveProvider } from "../providers.mjs";
import { isPinStall, providerEnabled, runtimeGates } from "./admit.mjs";
import { listBindings, postEvent, unstallBinding } from "./implementers.mjs";
import { liveSession } from "./recovery.mjs";
import { UNKNOWN_MODEL_KEY, readStalls } from "./stalls.mjs";

// The tick rechecks what keeps a binding from its turn: a stall whose cause is gone, and a wait that holds (waits.mjs).
export { holdReleaseStep, waitPatch, waitStep } from "./waits.mjs";

// Two bindings wait for the maintainer, and their first comment after the wait, on the issue or its PR (whatever the
// labels say), is the maintainer's event for the binding (implementers.mjs postEvent); the bound session takes it as its
// next turn:
// - a stalled one (the comment is after the stall): the event lifts the stall and starts the budgets over.
// - one whose last turn ended needs-user (no stall, not paused, no turn, empty inbox): the comment must be after that
//   turn's start. A paused binding stays paused; bot and agent comments, and earlier ones, wake nothing.
function waitingSince(b) {
  if (b.stall) return { at: b.stall.at, why: `the issue stalled (${b.stall.reason})` };
  if (b.paused || b.turn || b.inbox?.length) return null;
  const last = [...(b.history || [])].reverse().find((h) => h.what === "turn.end");
  if (last?.outcome !== "needs-user") return null;
  // The turn's start, not its end: the end is stamped when the engine routes the run, after the session stopped, so a
  // reply in between (or during the turn) would be dated before it. A reply that started the turn is older than it.
  const started = [...b.history].reverse().find((h) => h.what === "turn" && h.run === last.run);
  // A wait set by the answer (asks.mjs) is the answer: only a comment after it ends the wait.
  return { at: b.wait?.since ?? started?.at ?? last.at, why: "the implementer asked for it" };
}

export function stallReplies(engine, snap) {
  if (!snap || engine.dryRun) return [];
  const prefix = engine.config?.branchPrefix || "";
  const opts = signalOpts(engine.config);
  const out = [];
  for (const b of listBindings(engine.state)) {
    const wait = waitingSince(b);
    if (!wait) continue;
    const issue = snap.issues.find((i) => i.number === b.issue);
    const pr = snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
    const items = [...(issue?.items || []), ...(pr?.comments || []), ...(pr?.reviewItems || [])];
    const reply = items.filter((i) => isSignalItem(i, opts) && Date.parse(i.at) > Date.parse(wait.at)).sort((x, y) => String(x.at).localeCompare(String(y.at))).at(-1);
    if (!reply) continue;
    const where = pr ? `PR #${pr.number}` : `issue #${b.issue}`;
    const { added } = postEvent(engine.state, b.issue, {
      key: `reply:${b.issue}@${reply.at}`, kind: pr ? "revise" : "implement", source: "maintainer", pr: pr?.number ?? null,
      text: `The maintainer replied on ${where} after ${wait.why}: read the reply and continue from it.`,
    }, engine.now());
    if (added) out.push({ issue: b.issue, pr: pr?.number ?? null, at: reply.at });
  }
  return out;
}

// Causes sendToBound finds after liveSession said yes (the mode, the create options, a silent session): liveSession
// cannot see them go away, so lifting such a stall would only stall it again on the next turn, every tick.
const NOT_LIVE_SESSION = /permission mode|create options|did not answer/;

// A stall raised because the bound session could not take a turn lifts itself once it can (a worktree put back on its
// branch, an agent that is back): the waiting turn then goes to the same session. A status the backend cannot give, or
// a session still unusable, leaves the stall in place.
// A pin stall (pinnedStallReason wrote it: the config or the active profile dropped the pinned provider) lifts itself
// once the provider is usable again, so the waiting turn runs: a profile switch back, a drain entry, or the config
// defining it again. Anything else, and a provider still dropped, leaves the stall in place.
export function pinStallRecovery(engine) {
  if (engine.dryRun) return [];
  const ctx = { draining: runtimeGates(engine.store ?? null).draining };
  const out = [];
  for (const b of listBindings(engine.state)) {
    if (!b.stall || !isPinStall(b.stall.reason) || !b.provider) continue;
    let resolves = true;
    try {
      resolveProvider(engine.config, b.provider);
    } catch {
      resolves = false;
    }
    if (!resolves || !providerEnabled(engine.config, ctx, b.provider)) continue;
    const reason = b.stall.reason;
    unstallBinding(engine.state, b.issue, "engine", engine.now(), { keepCounts: true });
    engine.state.events.append({ kind: "stall.resolved", issue: b.issue, reason, why: "the pinned provider is usable again" }, engine.now());
    out.push({ issue: b.issue, reason });
  }
  return out;
}

export async function stallRecheck(engine) {
  if (engine.dryRun) return [];
  const out = pinStallRecovery(engine);
  const gone = new Set(readStalls(engine.state).filter((s) => s.cause !== UNKNOWN_MODEL_KEY && s.sessionGone && s.kind === "implementer" && !NOT_LIVE_SESSION.test(s.reason)).map((s) => s.issue));
  for (const b of listBindings(engine.state)) {
    if (!b.stall || !gone.has(b.issue) || b.replaceApproved || b.freshSession || !b.agent?.kind) continue;
    const backend = engine.backends?.[b.agent.kind];
    if (!backend) continue;
    let live;
    try {
      live = await liveSession(engine, b, backend);
    } catch (e) {
      ignore("the session's status is unknown: its stall stays", e);
      continue;
    }
    if (!live.agent) continue;
    const reason = b.stall.reason;
    unstallBinding(engine.state, b.issue, "engine", engine.now(), { keepCounts: true });
    engine.state.events.append({ kind: "stall.resolved", issue: b.issue, reason, why: "the session can take turns again" }, engine.now());
    out.push({ issue: b.issue, reason });
  }
  return out;
}
