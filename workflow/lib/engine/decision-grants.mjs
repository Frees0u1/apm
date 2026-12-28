// Decision grants (workflow/spec/permissions.md, "Decision grants"): a maintainer's answer to a planner's or implementer's
// card may allow one command line for the run that the answer starts. The asking run has ended by then, so the grant
// cannot sit on it. launch() calls bindDecisionGrants for each run it starts: the run's start names the decision that
// woke it (a planner's job cause, or the keys of an implementer's turn events: `decision:<id>`), and the decision binds
// that one run (decisions.mjs, bindGrant). The broker then reads the run's `decisionGrants` (activeDecisionGrants).
import { ALLOWS_PATTERN_MAX, ALLOWS_RUN, validAllows } from "../report.mjs";
import { authorizedMaintainer, bindGrant, readDecision, recommend, requestDecision } from "./decisions.mjs";
import { isTerminal, readRun, updateRun } from "./runs.mjs";
import { engineState } from "./state/index.mjs";

const DECISION_KEY = /^decision:(d-\d+)$/;

// The decisions that woke this job: its cause, and the keys of the events of the turn it carries.
export function decisionIdsOf(job) {
  const keys = [job?.cause, ...(job?.turn?.events ?? []).map((e) => e.key)];
  return [...new Set(keys.map((k) => DECISION_KEY.exec(String(k ?? ""))?.[1]).filter(Boolean))];
}

// Binds the grants of the decisions that woke `job` to `run`, and records them on the run. Returns the run record.
export function bindDecisionGrants(engine, run, job, now = engine.now()) {
  const grants = decisionIdsOf(job).flatMap((id) => bindGrant(engineState(engine), id, run, { authorized: (answer) => authorizedMaintainer(engine, answer), now }) ?? []);
  return grants.length ? updateRun(engineState(engine), run.run, (cur) => ({ decisionGrants: [...(cur.decisionGrants ?? []), ...grants] }), now) : run;
}

// A supervisor's proposal: one maintainer-only card on its own target (`run-<run>`, so it replaces no question on the
// issue) that allows one command for one active run that exists now. Only the maintainer's answer binds it
// (applyProposedGrant). The supervisor gives its reasons as the recommendation. Returns { decision, created }.
export function proposeGrant(st, { run, pattern, reason, by = null }, now = Date.now()) {
  const rec = readRun(st, run);
  if (!rec) throw new Error(`no run ${run}`);
  if (isTerminal(rec)) throw new Error(`run ${run} is ${rec.state}: a grant needs a run that is still active`);
  if (!validAllows({ pattern, run: ALLOWS_RUN })) throw new Error(`the pattern is one command line of printable ASCII, at most ${ALLOWS_PATTERN_MAX} characters, with a first word that has no glob syntax`);
  if (!String(reason ?? "").trim()) throw new Error("a proposal needs --reason: why this command, for this run");
  const issue = rec.ref?.issue ?? null;
  const pr = rec.ref?.pr ?? null;
  const { decision, created } = requestDecision(st, {
    kind: "ask", key: `grant:${run}:${pattern}`, target: `run-${run}`, ref: { issue, pr }, maintainerOnly: true, notifySupervisor: false,
    question: `Allow run ${run} to run \`${pattern}\`?`, questionMsg: { key: "kit.decision.grant.question", vars: { run, pattern } },
    options: [
      {
        id: "allow", label: "Allow this command for this run", labelMsg: { key: "kit.decision.option.grantAllow.label" },
        effect: `the run may run \`${pattern}\` without asking again; the grant ends with the run or in 24 hours`, effectMsg: { key: "kit.decision.option.grantAllow.effect", vars: { pattern } },
        allows: { pattern, run },
      },
      {
        id: "decline", label: "Decline", labelMsg: { key: "kit.decision.option.grantDecline.label" },
        effect: "no grant; the run keeps waiting for its own permission answer", effectMsg: { key: "kit.decision.option.grantDecline.effect" },
      },
    ],
    context: { role: "grant", grant: { run, pattern }, issue, pr, proposedBy: by },
  }, now);
  if (created) recommend(st, decision.id, "allow", { why: String(reason).trim(), by: by ?? "supervisor", now });
  return { decision: readDecision(st, decision.id), created };
}

// Whether a decision is a supervisor's grant proposal (its card lives while the run does, not by the issue).
export const isGrantCard = (d) => d?.kind === "ask" && d.context?.role === "grant" && Boolean(d.context.grant?.run);

// Carries out the maintainer's answer on a proposal. Allow binds the named run, once; a run that ended or a late answer
// binds nothing. A retry after a crash between the binding and the run's record repairs the record, and adds nothing twice.
export function applyProposedGrant(engine, d, now = engine.now()) {
  const st = engineState(engine);
  const run = readRun(st, d.context.grant.run);
  if (!run || isTerminal(run) || !d.options.find((o) => o.id === d.answer?.option)?.allows) return null;
  bindGrant(st, d.id, run, { authorized: (answer) => authorizedMaintainer(engine, answer), now });
  const bound = readDecision(st, d.id)?.grant;
  if (!bound || bound.run !== run.run) return null;
  const grant = { decision: d.id, pattern: bound.pattern, until: bound.until };
  updateRun(st, run.run, (cur) => ((cur.decisionGrants ?? []).some((g) => g.decision === d.id) ? null : { decisionGrants: [...(cur.decisionGrants ?? []), grant] }), now);
  return grant;
}

// The grants of a run that are in force now: the run is not over and the grant has not expired.
export const activeDecisionGrants = (run, now = Date.now()) => (isTerminal(run) ? [] : (run?.decisionGrants ?? []).filter((g) => typeof g.until === "number" && now < g.until));
