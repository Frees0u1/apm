// How a stalled implementer binding goes on: the maintainer's reply lifts the stall, and a stall raised because the bound
// session could not take a turn lifts itself once it can.
import { ignore } from "../../../shared/ignore.mjs";
import { isSignalItem, issueFromBranch } from "../protocol.mjs";
import { signalOpts } from "../status.mjs";
import { listBindings, needsUserEnd, postEvent, unstallBinding } from "./implementers.mjs";
import { liveSession } from "./recovery.mjs";
import { readStalls } from "./stalls.mjs";
import { appendEvent } from "./store.mjs";

// A stalled binding waits for the maintainer: their first comment after the stall, on the issue or its PR (whatever the
// labels say), is the maintainer's event for the binding, which lifts the stall and starts the budgets over
// (implementers.mjs postEvent). The bound session takes it as its next turn.
export function stallReplies(engine, snap) {
  if (!snap || engine.dryRun) return [];
  const prefix = engine.config?.branchPrefix || "";
  const opts = signalOpts(engine.config);
  const out = [];
  for (const b of listBindings(engine.dir)) {
    // A stalled binding, or one that waits after a needs-user report (no turn, empty inbox): its worker asked the
    // maintainer a question. The stalled path takes the newest reply; the waiting one the first after the turn ended.
    const waitEnd = b.stall ? null : needsUserEnd(b);
    if (!b.stall && !waitEnd) continue;
    const since = Date.parse(b.stall ? b.stall.at : waitEnd.at);
    const issue = snap.issues.find((i) => i.number === b.issue);
    const pr = snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
    const items = [...(issue?.items || []), ...(pr?.comments || []), ...(pr?.reviewItems || [])];
    const later = items.filter((i) => isSignalItem(i, opts) && Date.parse(i.at) > since).sort((x, y) => String(x.at).localeCompare(String(y.at)));
    const reply = b.stall ? later.at(-1) : later[0];
    if (!reply) continue;
    const where = pr ? `PR #${pr.number}` : `issue #${b.issue}`;
    const { added } = postEvent(engine.dir, b.issue, {
      key: `reply:${b.issue}@${reply.at}`, kind: pr ? "revise" : "implement", source: "maintainer", pr: pr?.number ?? null,
      text: b.stall
        ? `The maintainer replied on ${where} after the issue stalled (${b.stall.reason}): read the reply and continue from it.`
        : `The maintainer replied on ${where} to your needs-user question: read the reply and continue from it.`,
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
export async function stallRecheck(engine) {
  if (engine.dryRun) return [];
  const gone = new Set(readStalls(engine.dir).filter((s) => s.sessionGone && s.kind === "implementer" && !NOT_LIVE_SESSION.test(s.reason)).map((s) => s.issue));
  const out = [];
  for (const b of listBindings(engine.dir)) {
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
    unstallBinding(engine.dir, b.issue, "engine", engine.now(), { keepCounts: true });
    appendEvent(engine.dir, { kind: "stall.resolved", issue: b.issue, reason, why: "the session can take turns again" }, engine.now());
    out.push({ issue: b.issue, reason });
  }
  return out;
}
