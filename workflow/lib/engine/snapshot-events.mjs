// Implementer events the engine derives from the snapshot of a bound issue's PR: a red CI (ci-fix) and a conflict with
// the default branch (sync-main). Both go through postEvent, whose keys keep each from being sent twice.
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { postEvent, listBindings, stallBinding, setWait, clearWait } from "./implementers.mjs";
import { ciState, failedChecks, redChecks } from "./snapshot.mjs";
import { reviewersOut } from "./reviews.mjs";
import { listRuns } from "./runs.mjs";
import { openDecisions } from "./decisions.mjs";
import { engineState } from "./state/index.mjs";
import { subscriptionOf } from "./subscription.mjs";
import { loopCardOpen } from "./verifier-loop.mjs";

// One failure of a check: a CheckRun by its id (a re-run is a new one), a commit status by its name and time.
const failureId = (c) => String(c.databaseId ?? `${c.name ?? c.context ?? "check"}@${c.completedAt ?? c.createdAt ?? ""}`);

const prOfBinding = (engine, snap, b) => {
  const prefix = engine.config?.branchPrefix || "";
  return snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
};

// For every bound issue whose PR head has failed checks, one ci-fix event about that head per set of failures: the event
// key names the head and the failed check runs, so a check that fails again on the same head after a re-run raises a
// new event, and the CI fix budget per head applies. The implementer reads the logs and fixes; a head that moved on
// drops the event.
const stillRedAfterTurn = (b, snap) => {
  const end = [...(b.history || [])].reverse().find((h) => h.what === "turn.end");
  return Boolean(end) && end.outcome !== "needs-user" && Date.parse(snap.at) > Date.parse(end.at);
};

export function ciRedEvents(engine, snap) {
  if (!snap || engine.dryRun) return [];
  const out = [];
  for (const b of listBindings(engine.state)) {
    const pr = prOfBinding(engine, snap, b);
    if (!pr?.headRefOid || ciState(pr) !== "red") continue;
    // GitHub's rollup may say FAILURE while no listed check is red (a failing check beyond the snapshot's page): the
    // ci-fix still goes out, naming no check.
    const listed = failedChecks(pr);
    const failed = listed.length ? listed : ["a check GitHub reports failed (see gh pr checks)"];
    // Red only on checks main also fails (matched by name): a ci-fix could not fix it. Park the binding on main-green
    // (no card, no stall); the waits step resumes it once main is green. A binding already parked stays so, even in
    // the tick main turns green (the waits step then sends its one resume).
    const inherited = snap.main?.ci === "red" && listed.length > 0 && listed.every((n) => (snap.main.failed || []).includes(n));
    const sub = subscriptionOf(b.wait);
    if (sub?.signal === "main-green" && sub.by === "engine") {
      // While main stays red the PR may have failed on its own since: that ends the park, and its ci-fix goes out.
      if (snap.main?.ci !== "red" || inherited) continue;
      clearWait(engine.state, b.issue, "engine", engine.now());
    } else if (sub?.signal === "main-green") continue;
    // A resume (wait:<issue>:…) still queued or in the running turn already tells the implementer to merge main and
    // fix what is red: a ci-fix beside it would spend the CI-fix budget on the same failure.
    const resumeKey = `wait:${b.issue}:`;
    if ([...(b.inbox || []), ...(b.turn?.events || [])].some((e) => String(e.key).startsWith(resumeKey))) continue;
    if (inherited && !b.turn && !b.stall && !b.paused && !b.wait && !b.inbox.length) {
      setWait(engine.state, b.issue, { on: "main-green", by: "engine", why: `CI is red only on checks main also fails (${listed.join(", ")})` }, engine.now());
      out.push({ issue: b.issue, pr: pr.number, head: pr.headRefOid, failed, parked: true });
      continue;
    }
    const key = `ci-fix:${pr.headRefOid}:${listed.length ? redChecks(pr).map(failureId).sort().join(",") : `rollup-${String(pr.checkState ?? "red").toLowerCase()}`}`;
    const { added } = postEvent(engine.state, b.issue, {
      key, kind: "ci-fix", head: pr.headRefOid, source: "ci", pr: pr.number,
      text: `CI failed on head ${pr.headRefOid.slice(0, 12)} (${failed.join(", ")}): read the failing logs (gh pr checks ${pr.number}, gh run view <id> --log-failed) and fix them; a cancelled or stale check is re-run (gh run rerun <id>).`,
    }, engine.now());
    if (added) out.push({ issue: b.issue, pr: pr.number, head: pr.headRefOid, failed });
    // The same failures were already sent in a ci-fix turn that ended without a push or a re-run (seen in a snapshot
    // taken after the turn ended): the head stays red with nobody on it, a stall (unless the session asked the
    // maintainer something, or a turn is already waiting, such as the maintainer's reply that lifted this stall).
    else if (!b.turn && !b.stall && !b.paused && !b.wait && !b.inbox.length && (b.seen || []).includes(key) && stillRedAfterTurn(b, snap)) {
      stallBinding(engine.state, b.issue, `CI is still red on head ${pr.headRefOid.slice(0, 12)} (${failed.join(", ")}) after a ci-fix turn`, engine.now());
      out.push({ issue: b.issue, pr: pr.number, head: pr.headRefOid, failed, stalled: true });
    }
  }
  return out;
}

// For every bound issue whose open PR conflicts with the default branch, one sync-main event per (PR head, default
// branch head): GitHub runs no CI on a conflicting PR, so nothing else would ever move it. The key names both heads, so
// a repeat needs a new commit on one side (postEvent drops a key already waiting, in a turn or seen); the sync-main
// budget still applies. Not while the implementer is in a turn or stalled, and only for a PR GitHub says CONFLICTING.
export function conflictEvents(engine, snap) {
  if (!snap || engine.dryRun) return [];
  const base = snap.defaultBranch || "the default branch";
  const out = [];
  const openAsks = new Set(openDecisions(engineState(engine)).filter((d) => d.kind === "ask").map((d) => d.target));
  for (const b of listBindings(engine.state)) {
    if (b.turn || b.stall || b.paused || b.wait || openAsks.has(`issue-${b.issue}`) || loopCardOpen(engineState(engine), b.issue)) continue;
    const pr = prOfBinding(engine, snap, b);
    if (!pr?.headRefOid || pr.isDraft || pr.mergeable !== "CONFLICTING" || hasManualLabel(pr)) continue;
    // The PR's started reviewers are still out: their review-fix turn is certain, and the sync joins it (reviews.mjs reviewersOut).
    if (reviewersOut(engine.state, pr.number, listRuns(engine.dir))) continue;
    // The snapshot predates the end of the last turn (the implementer may have synced since), or the refused merge
    // already sent this head's sync-main: nothing new to say.
    const end = [...(b.history || [])].reverse().find((h) => h.what === "turn.end");
    if ((end && Date.parse(end.at) >= Date.parse(snap.at)) || (b.seen || []).includes(`sync-main:${pr.headRefOid}`)) continue;
    const { added } = postEvent(engine.state, b.issue, {
      key: `sync-main:conflict:${pr.headRefOid}:${snap.defaultBranchOid ?? ""}`, kind: "sync-main", head: pr.headRefOid, source: "engine", pr: pr.number,
      text: `PR #${pr.number} conflicts with ${base} at head ${pr.headRefOid.slice(0, 12)}, so GitHub runs no CI on it. Bring the branch up to date with ${base} (merge it in and resolve the conflicts; never rebase or force-push), run the tests, push, and hand back awaiting-approval: the new head is verified and approved anew.`,
    }, engine.now());
    if (added) out.push({ issue: b.issue, pr: pr.number, head: pr.headRefOid });
  }
  return out;
}
