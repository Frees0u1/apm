// Planning (docs/architecture-v3 section 4, spec: workflow/spec/engine.md "Planning"). Every tick the engine looks at
// the PendingPick and Backlog issues no implementer is bound to: one without a trusted, valid, current plan
// (plan.mjs planState) gets a planner job, which admit() then gates like any job (planner capacity, pauses, holds).
// A plan goes stale when the maintainer comments on the issue or edits its body after it, until an implementer is
// bound to the issue: from then on the plan is frozen and the engine stops looking at it. An issue with a valid plan but
// no Size label gets the plan's size.
//
// PendingPick issues come first (in pick order), then Backlog issues in Backlog rank order, only those that a
// maintainer or the trusted bot opened (an untrusted one is planned once it is promoted). At most as many planner
// jobs as there are free planner slots are added per tick, so the queue never fills with the whole Backlog. A planner
// run admitted after the issue's last relevant change covers it: its report (or its failure, which routing turns into
// a decision) is awaited instead of starting another planner.
import { engineState } from "./state/index.mjs";
import { conditionMet } from "../config/runtime.mjs";
import { backlogCandidates, hasManualLabel, issueFromBranch, pickIssue, STATES, typeOf } from "../protocol.mjs";
import { issueSize, planState, sizeLabel, sizesOf } from "../plan.mjs";
import { capacityFor, dependenciesOf, runtimeGates } from "./admit.mjs";
import { listBindings } from "./implementers.mjs";
import { activeByRole, listRuns } from "./runs.mjs";
import { allDecisions } from "./decisions.mjs";

const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

// When a maintainer last answered a decision about the issue (the engine's own record): from then on the issue asks
// for a plan again, so the planner run that asked (admitted before the answer) no longer covers it. -Infinity when none.
export const answeredAt = (engine, issue) => allDecisions(engineState(engine))
  .filter((d) => d.ref?.issue === issue && d.answer?.at && d.status !== "superseded")
  .reduce((m, d) => Math.max(m, Date.parse(d.answer.at) || -Infinity), -Infinity);

// A Ready list (readyFromSnapshot) split into work that can start and work that cannot, each skipped issue with its
// reason: held, deferred, or waiting for a plan whose planner already asked (it needs the maintainer, not a slot).
// held/deferred: Sets of issue numbers. Returns { actionable: [issue], skipped: [{ issue, reason }] }.
export function readySplit(ready, config, runsList = [], { held = new Set(), deferred = new Set(), answered = () => -Infinity } = {}) {
  const actionable = [];
  const skipped = [];
  for (const i of ready) {
    const st = planState(i, config);
    const since = Math.max(st.since ? Date.parse(st.since) : -Infinity, answered(i.number));
    const asked = !st.ok && runsList.some((r) => r.role === "planner" && r.ref?.issue === i.number && Date.parse(r.times?.admitted) >= since);
    const reason = held.has(i.number) ? "held" : deferred.has(i.number) ? "deferred" : asked ? "planner asked, waiting for the maintainer" : null;
    if (reason) skipped.push({ issue: i.number, reason });
    else actionable.push(i);
  }
  return { actionable, skipped };
}

// The tick result's list of Ready issues that cannot start, [{ issue, reason }].
export const readySkipped = (engine, ready) => {
  const held = new Set(runtimeGates(engine.store ?? null).held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  return readySplit(ready, engine.config, listRuns(engineState(engine)), { held, answered: (n) => answeredAt(engine, n) }).skipped;
};

// The planner jobs for this tick: [{ role: "planner", issue, phase: "plan", cause }].
export function planJobs(engine, snap, runsList = listRuns(engineState(engine)), queued = []) {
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
      if (!(iss && conditionMet(e.until, names(iss)))) deferred.add(e.issue);
    }
  }
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
  const bound = new Set(listBindings(engine.state).map((b) => b.issue));
  const waiting = new Set(queued.filter((j) => j.role === "planner").map((j) => j.issue));
  let room = capacityFor(config, "planner") - (activeByRole(runsList).planner || 0) - waiting.size;
  if (room <= 0) return [];
  const skip = (i) => hasManualLabel(i) || held.has(i.number) || deferred.has(i.number) || bound.has(i.number) || linked.has(i.number) || waiting.has(i.number) ||
    dependenciesOf(i, config.dependsPattern, i.number).some((n) => open.has(n));

  let rest = snap.issues.filter((i) => names(i).includes("PendingPick") && !skip(i));
  const order = [];
  for (let next; (next = pickIssue(rest, open, config.dependsPattern, config.labels || [])); rest = rest.filter((i) => i !== next)) order.push(next);
  order.push(...backlogCandidates(snap.issues, {
    open, skip: new Set(snap.issues.filter(skip).map((i) => i.number)), linked, dependsPattern: config.dependsPattern, catalog: config.labels || [],
    issueTypes: config.issueTypes, exclude: config.dispatch?.backlog?.exclude ?? [], trust: config, labeler: () => null,
  }).map((c) => c.issue));

  const jobs = [];
  for (const i of order) {
    if (room <= 0) break;
    const st = planState(i, config);
    if (st.ok) continue;
    const since = Math.max(st.since ? Date.parse(st.since) : -Infinity, answeredAt(engine, i.number));
    if (runsList.some((r) => r.role === "planner" && r.ref?.issue === i.number && ((r.wait && !(Date.parse(r.wait.since) < since)) || !(Date.parse(r.times?.admitted) < since)))) continue;
    jobs.push({ role: "planner", issue: i.number, phase: "plan", issueType: typeOf(i), cause: `plan:${st.state}@${st.since ?? "-"}` });
    room--;
  }
  return jobs;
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
    if (issueSize(i, engine.config) || hasManualLabel(i) || !names(i).some((n) => STATES.includes(n))) continue;
    const st = planState(i, engine.config);
    const label = st.ok ? sizeLabel(st.plan.size, sizes) : null;
    if (!label) continue;
    writer.setState(i.number, sizes, label);
    out.push({ issue: i.number, label });
  }
  return out;
}
