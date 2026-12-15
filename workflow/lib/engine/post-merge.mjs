// Live GitHub confirmation for obsolete post-merge sync-main turns, late failure reports, and implementer stalls.
import { routeOf } from "../report.mjs";
import { readIssue, readPr } from "./cleanup.mjs";
import { dropStale, readBinding, unstallBinding } from "./implementers.mjs";
import { retireBinding } from "./merge.mjs";
import { readRun } from "./runs.mjs";
import { clearStall, readStalls } from "./stalls.mjs";
import { engineState } from "./state/index.mjs";

// Whether GitHub itself says issue or PR `n` is closed, read once for a target the snapshot shows gone: true (closed,
// stop now), false (open: the snapshot lagged), null (no number, no gh client or the read failed: keep the grace).
export async function targetClosed(engine, n) {
  const got = await readIssue(engine, n);
  return got ? got.state === "closed" : null;
}

// Before dispatching a queued sync-main turn from a potentially stale snapshot, confirm live GitHub state and discard
// the obsolete turn (retiring the binding or dropping its events) when the PR merged and the issue closed.
export async function discardClosedSyncMainTurn(engine, b, plan, prObj, head, now) {
  const prNum = prObj?.number ?? b.pr ?? plan.events.find((e) => e.pr)?.pr ?? null;
  if (!plan.events.some((e) => e.kind === "sync-main") || !prNum || !(await confirmedMergedAndClosed(engine, b.issue, prNum))) return null;
  const reason = `PR #${prNum} merged and #${b.issue} closed`;
  const job = { role: "implementer", issue: b.issue, pr: prNum, phase: plan.kind, cause: plan.events[0].key, turn: { kind: plan.kind, head, events: plan.events } };
  if (!engine.dryRun) {
    const { retired } = await retireBinding(engine, b.issue, prNum, reason);
    if (!retired) dropStale(engine.state, b.issue, plan.events.map((e) => e.key), now);
  }
  return { job, reason };
}

export const isSyncMainRun = (r) => Boolean(r && (r.phase === "sync-main" || r.turn?.kind === "sync-main" || r.turn?.events?.some((e) => e.kind === "sync-main")));

// Live GitHub confirmation that PR `pr` merged and issue `issue` closed (not a PR). Unconfirmed/unavailable returns false.
export async function confirmedMergedAndClosed(engine, issue, pr) {
  if (!issue || !pr || typeof engine.gh?.json !== "function") return false;
  const [prState, issueState] = await Promise.all([readPr(engine, pr), readIssue(engine, issue)]);
  return Boolean(prState?.merged && issueState?.state === "closed" && !issueState.isPr);
}

// Before route() stalls an implementer on a sync-main run's late `failed` report or `no_report`, confirm whether its PR
// already merged and its issue closed. Returns a Map<runId, reason> for runs to settle without stalling.
export async function closedSyncMainRuns(engine, runs) {
  const closed = new Map();
  if (typeof engine.gh?.json !== "function") return closed;
  const routable = engine.publisher ? ["published"] : ["reported", "published"];
  for (const r of runs) {
    if (r.routed || r.role !== "implementer" || !isSyncMainRun(r)) continue;
    const isFailedReport = routable.includes(r.state) && r.result && routeOf(r.result)?.next === "retry";
    if (!isFailedReport && r.state !== "no_report") continue;
    const issue = r.ref?.issue ?? r.result?.issue ?? null;
    const b = issue ? readBinding(engine.state, issue) : null;
    const pr = r.ref?.pr ?? r.result?.pr ?? b?.pr ?? null;
    if (!issue || !pr) continue;
    if (!(await confirmedMergedAndClosed(engine, issue, pr))) continue;
    const reason = `PR #${pr} merged and #${issue} closed`;
    if (!engine.dryRun && b) await retireBinding(engine, issue, pr, reason);
    closed.set(r.run, reason);
  }
  return closed;
}

// Before openStallDecisions(), clear any obsolete sync-main implementer stall whose PR is confirmed merged and issue
// closed even if the tick's snapshot is still stale, so dismissDecisions() dismisses its open decision through the normal path.
export async function reconcileClosedSyncMainStalls(engine) {
  if (engine.dryRun || typeof engine.gh?.json !== "function") return;
  const now = engine.now();
  for (const s of readStalls(engine.state)) {
    if (s.kind !== "implementer" || !s.issue) continue;
    const r = s.run ? readRun(engineState(engine), s.run) : null;
    const b = readBinding(engine.state, s.issue);
    const syncMain = isSyncMainRun(r)
      || /sync-main|merge sync/i.test(s.reason ?? "")
      || [...(b?.inbox ?? []), ...(b?.turn?.events ?? [])].some((e) => e.kind === "sync-main");
    if (!syncMain) continue;
    const pr = s.pr ?? r?.ref?.pr ?? r?.result?.pr ?? b?.pr ?? null;
    if (!pr || !(await confirmedMergedAndClosed(engine, s.issue, pr))) continue;
    const reason = `PR #${pr} merged and #${s.issue} closed`;
    if (b) {
      const { retired } = await retireBinding(engine, s.issue, pr, reason);
      if (!retired && b.stall) unstallBinding(engine.state, s.issue, "engine", now, { keepCounts: true });
    }
    clearStall(engine.state, s.key, now, reason);
  }
}
