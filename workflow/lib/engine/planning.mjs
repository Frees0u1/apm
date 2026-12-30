// Planning (docs/architecture-v3 section 4, spec: workflow/spec/engine.md "Planning"). Every tick the engine looks at
// the Ready and Backlog issues no implementer is bound to: one without a trusted, valid, current plan
// (plan.mjs planState) gets a planner job, which admit() then gates like any job (planner capacity, pauses, holds).
// A plan goes stale when the maintainer comments on the issue or edits its body after it, until an implementer is
// bound to the issue: from then on the plan is frozen and the engine stops looking at it. An issue with a valid plan but
// no Size label gets the plan's size.
//
// Ready issues come first (in pick order), then Backlog issues in Backlog rank order, only those that a
// maintainer or the trusted bot opened (an untrusted one is planned once it is promoted). At most as many planner
// jobs as there are free planner slots are added per tick, so the queue never fills with the whole Backlog. A planner
// run admitted after the issue's last relevant change covers it: its report (or its failure, which routing turns into
// a decision) is awaited instead of starting another planner.
import { labelNames } from "../../../shared/queue-order.mjs";
import { engineState } from "./state/index.mjs";
import { conditionMet } from "../config/runtime.mjs";
import { backlogCandidates, hasManualLabel, isEpic, issueFromBranch, queueOrder, STATES, typeOf } from "../protocol.mjs";
import { isSplit, issueSize, planState, sizeLabel, sizesOf } from "../plan.mjs";
import { capacityFor, dependenciesOf, runtimeGates } from "./admit.mjs";
import { bindingWaits, listBindings } from "./implementers.mjs";
import { activeByRole, isActive, listRuns } from "./runs.mjs";
import { allDecisions, openDecisions } from "./decisions.mjs";
import { readWorks } from "./work.mjs";
import { parkedReason, parkedWork } from "../parked.mjs";
import { makeDuplicateChecker, openDuplicateAsk } from "./duplicate-work.mjs";


// When a maintainer last answered a planner's question about the issue (the engine's own record: an `ask` decision of
// a planner run): from then on the issue asks for a plan again, so the planner run that asked (admitted before the
// answer) no longer covers it. -Infinity when none. Other decisions (stalls, merges, model changes) do not count.
export const answeredAt = (engine, issue) => allDecisions(engineState(engine))
  .filter((d) => d.kind === "ask" && d.context?.role === "planner" && d.ref?.issue === issue && d.answer?.at && d.status !== "superseded" && !["block", "drop", "close"].includes(d.answer.option))
  .reduce((m, d) => Math.max(m, Date.parse(d.answer.at) || -Infinity), -Infinity);

// Issues that are waiting on the maintainer or a pending work pause: open issue-targeted ask/stalled decision,
// waiting implementer binding, or pending work pause request.
export function waitingIssues(engine, runsList = listRuns(engineState(engine))) {
  const out = new Map();
  for (const w of readWorks(engineState(engine))) {
    if ((w.action === "pause" || w.action === "close") && w.issue) out.set(w.issue, `${w.action} pending`);
  }
  for (const d of openDecisions(engineState(engine))) {
    if (["ask", "stalled"].includes(d.kind) && !String(d.target).startsWith("pr-") && d.ref?.issue) {
      if (!out.has(d.ref.issue)) out.set(d.ref.issue, d.kind === "stalled" ? "stalled, waiting for the maintainer" : "waiting for the maintainer");
    }
  }
  const runStates = new Map(runsList.map((r) => [r.run, r.state]));
  const runSuspended = new Map(runsList.map((r) => [r.run, Boolean(r.userWaitSuspended)]));
  for (const b of listBindings(engineState(engine))) {
    if (bindingWaits(b, (run) => runStates.get(run) ?? null, (run) => runSuspended.get(run) ?? false) && !out.has(b.issue)) {
      out.set(b.issue, b.stall ? "implementer stalled" : b.userWaitSuspended ? "implementer suspended (user wait)" : "implementer waiting");
    }
  }
  return out;
}

// The planner run that covers the issue (planJobs starts none while there is one, readySplit says why nothing can
// start): a live run, a run waiting on a signal set at or after `since`, or a run admitted at or after `since`.
// A cancelled run does not cover (the engine cancels it when the issue closes, so a reopened issue must get a planner;
// the other cancel paths are held back by a queued job or an open decision), unless its agent could not be archived
// (`archiveFailed`): that agent may still run, so a second planner must not start beside it.
export const coveringPlanner = (runsList, issue, since) => runsList.find((r) => r.role === "planner" && r.ref?.issue === issue && (r.state !== "cancelled" || r.archiveFailed) &&
  (isActive(r) || (r.wait && !(Date.parse(r.wait.since) < since)) || !(Date.parse(r.times?.admitted) < since))) ?? null;

const sinceOf = (st, answered) => Math.max(st.since ? Date.parse(st.since) : -Infinity, answered);
const whyCovered = (r) => (isActive(r) ? "planner running" : r.wait ? `planner waiting on ${r.wait.signal}` : ["failed", "lost", "no_report"].includes(r.state) ? "planner run failed, stalled" : "planner asked, waiting for the maintainer");

// Ready implementer work from the snapshot: Ready issues without a PR, in pick order (scan()'s rule). An issue
// with an implementer run admitted since the issue last changed is not ready again: that run (or its retry, which
// routing owns) is its work, even while the snapshot still shows the old label. A tracker (a valid plan of the largest
// size) is never ready: its child issues are the work. An issue still waiting for its plan stays in the list (it is
// work the Backlog promotion waits for); fill starts no implementer on it (the plan gate).
// Parked work (parked.mjs) takes no rank, except the issues in `bound`: an implementer already holds those, and its
// turns go on.
export function readyFromSnapshot(snap, config, runsList = [], { waiting = new Set(), bound = new Set() } = {}) {
  if (!snap) return [];
  const taken = (i) => runsList.some((r) => r.role === "implementer" && r.ref?.issue === i.number && !(Date.parse(i.updated_at) > Date.parse(r.times?.admitted)));
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => (p.headRefName?.startsWith(config.branchPrefix) ? Number(p.headRefName.slice(config.branchPrefix.length)) : null)).filter(Boolean));
  const tracker = (i) => {
    const st = planState(i, config);
    return st.ok && isSplit(st.plan, config);
  };
  const parked = parkedWork(snap.issues);
  const pending = snap.issues.filter((i) => labelNames(i).includes("Ready") && !hasManualLabel(i) && !isEpic(i) && (!parked.has(i.number) || bound.has(i.number)) && !linked.has(i.number) && !taken(i) && !tracker(i) && !waiting.has(i.number));
  return queueOrder(pending, { open, dependsPattern: config.dependsPattern, catalog: config.labels || [] }).ready.map((r) => r.issue);
}

// A Ready list (readyFromSnapshot) split into work that can start and work that cannot, each skipped issue with its
// reason: held, deferred, a planner queued, or a planner that covers a plan-less issue (its state says which).
// held/deferred/queued: Sets of issue numbers. Returns { actionable: [issue], skipped: [{ issue, reason }] }.
export function readySplit(ready, config, runsList = [], { held = new Set(), deferred = new Set(), queued = new Set(), waiting = new Map(), answered = () => -Infinity } = {}) {
  const actionable = [];
  const skipped = [];
  for (const i of ready) {
    const st = planState(i, config);
    const run = st.ok ? null : coveringPlanner(runsList, i.number, sinceOf(st, answered(i.number)));
    const waitReason = waiting instanceof Map ? waiting.get(i.number) : waiting?.has(i.number) ? "waiting for the maintainer" : null;
    const reason = held.has(i.number) ? "held" : deferred.has(i.number) ? "deferred" : waitReason ? waitReason : queued.has(i.number) ? "planner queued" : run ? whyCovered(run) : null;
    if (reason) skipped.push({ issue: i.number, reason });
    else actionable.push(i);
  }
  return { actionable, skipped };
}

// The tick result's list of Ready issues that cannot start, [{ issue, reason }]: the Ready ones (readySplit) and
// those Ready leaves out (Manual, a PR already open, a split tracker, an open dependency).
export const readySkipped = (engine, snap, ready, queuedJobs = []) => {
  if (!snap) return [];
  const runs = listRuns(engineState(engine));
  const held = new Set(runtimeGates(engine.store ?? null).held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  const queued = new Set(queuedJobs.filter((j) => j.role === "planner").map((j) => j.issue));
  const waiting = waitingIssues(engine, runs);
  const out = readySplit(ready, engine.config, runs, { held, queued, waiting, answered: (n) => answeredAt(engine, n) }).skipped;
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => issueFromBranch(engine.config.branchPrefix, p.headRefName)).filter(Boolean));
  const inReady = new Set(ready.map((i) => i.number));
  const parked = parkedWork(snap.issues);
  for (const i of snap.issues.filter((x) => labelNames(x).includes("Ready") && !inReady.has(x.number))) {
    const st = planState(i, engine.config);
    const dep = dependenciesOf(i, engine.config.dependsPattern, i.number).find((n) => open.has(n));
    // The park shows beside any other reason: the epic is named for every affected Ready issue.
    const reasons = [
      hasManualLabel(i) && "Manual",
      isEpic(i) && "epic",
      linked.has(i.number) && "a PR is open",
      st.ok && isSplit(st.plan, engine.config) && "split tracker",
      dep && `waiting on #${dep}`,
    ].filter(Boolean);
    const reason = [reasons[0], parkedReason(parked, i.number)].filter(Boolean).join("; ");
    if (reason) out.push({ issue: i.number, reason });
  }
  return out;
};

// The planner jobs for this tick: [{ role: "planner", issue, phase: "plan", cause }].
export function planJobs(engine, snap, runsList = listRuns(engineState(engine)), queued = [], { duplicateCheck = null } = {}) {
  if (!snap || engine.dryRun) return [];
  const config = engine.config;
  const gates = runtimeGates(engine.store ?? null);
  if (gates.paused.all || gates.paused.noNew) return [];
  const held = new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  const deferred = new Set();
  if (engine.store) {
    const byNumber = new Map(snap.issues.map((i) => [i.number, i]));
    for (const e of engine.store.runtime({ kind: "defer" })) {
      const iss = byNumber.get(e.issue);
      if (!(iss && conditionMet(e.until, labelNames(iss)))) deferred.add(e.issue);
    }
  }
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
  const bound = new Set(listBindings(engine.state).map((b) => b.issue));
  const parkedEpic = parkedWork(snap.issues);
  // A queued planner for parked work will not start (admission refuses it), so it takes no planner slot.
  const waiting = new Set(queued.filter((j) => j.role === "planner" && !parkedEpic.has(j.issue)).map((j) => j.issue));
  const parked = waitingIssues(engine, runsList);
  let room = capacityFor(config, "planner") - (activeByRole(runsList).planner || 0) - waiting.size;
  if (room <= 0) return [];
  const skip = (i) => hasManualLabel(i) || isEpic(i) || parkedEpic.has(i.number) || held.has(i.number) || deferred.has(i.number) || bound.has(i.number) || linked.has(i.number) || waiting.has(i.number) || parked.has(i.number) ||
    dependenciesOf(i, config.dependsPattern, i.number).some((n) => open.has(n));

  const order = queueOrder(snap.issues.filter((i) => labelNames(i).includes("Ready") && !skip(i)), { open, dependsPattern: config.dependsPattern, catalog: config.labels || [] }).ready.map((r) => r.issue);
  order.push(...backlogCandidates(snap.issues, {
    open, skip: new Set(snap.issues.filter(skip).map((i) => i.number)), linked, dependsPattern: config.dependsPattern, catalog: config.labels || [],
    issueTypes: config.issueTypes, exclude: config.dispatch?.backlog?.exclude ?? [], trust: config, labeler: () => null,
  }).map((c) => c.issue));

  const checkDuplicate = duplicateCheck ?? makeDuplicateChecker({ state: engineState(engine), gh: engine.gh ?? null, defaultBranch: snap?.defaultBranch ?? null, now: engine.now() });
  const jobs = [];
  for (const i of order) {
    if (room <= 0) break;
    const st = planState(i, config);
    if (st.ok) continue;
    if (coveringPlanner(runsList, i.number, sinceOf(st, answeredAt(engine, i.number)))) continue;
    const dup = checkDuplicate(i);
    if (dup) {
      openDuplicateAsk(engine, i, dup, engine.now());
      continue;
    }
    jobs.push({ role: "planner", issue: i.number, phase: "plan", issueType: typeOf(i), cause: `plan:${st.state}@${st.since ?? "-"}` });
    room--;
  }
  return jobs;
}

// The fields a planner run records when it launches, or null for none: its issue type, and `sizeAtStart` (the issue's
// Size label now, null when it has none; unset when the snapshot lacks the issue), so the publisher can tell a stale
// label from one a maintainer changed during planning.
export function plannerStartFields(snap, issue, issueType, config) {
  const found = snap?.issues.find((i) => i.number === issue);
  const patch = { ...(issueType ? { issueType } : {}), ...(found ? { sizeAtStart: issueSize(found, config) } : {}) };
  return Object.keys(patch).length ? patch : null;
}

// An open issue with a valid plan and no Size label gets the plan's size (the publisher sets it when it posts the
// plan; this repairs a failed write or a label removed by hand). writer: the gh layer (setState). Returns [{ issue, label }].
export async function sizeFromPlans(engine, snap) {
  if (!snap || engine.dryRun) return [];
  const writer = typeof engine.promoteGh === "function" ? await engine.promoteGh() : engine.promoteGh;
  if (!writer) return [];
  const sizes = sizesOf(engine.config);
  if (!(engine.config.labels || []).some((l) => l.group === "size")) return [];
  const out = [];
  for (const i of snap.issues) {
    if (issueSize(i, engine.config) || hasManualLabel(i) || isEpic(i) || !labelNames(i).some((n) => STATES.includes(n))) continue;
    const st = planState(i, engine.config);
    const label = st.ok ? sizeLabel(st.plan.size, sizes) : null;
    if (!label) continue;
    writer.setState(i.number, sizes, label);
    out.push({ issue: i.number, label });
  }
  return out;
}
