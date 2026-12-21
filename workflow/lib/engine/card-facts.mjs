// The card facts the board reads without scanning run history (spec: workflow/spec/engine.md).
// Written every tick that has a snapshot (never a dry run), from the tick's per-tick run cache,
// so the step adds no read. The board merges these rows with the live index (runs/active.json).
import { issueFromBranch } from "../protocol.mjs";
import { listRuns } from "./runs.mjs";
import { engineState } from "./state/index.mjs";
import { CARD_FACTS_FILE, CARD_FACTS_VERSION, CARD_FACTS_WINDOW_MS } from "../../../shared/card-facts.mjs";

export { CARD_FACTS_FILE, CARD_FACTS_VERSION, CARD_FACTS_WINDOW_MS };
// The only fields a card-facts row keeps. pendingReviewJobs, runsLedger, runWaits,
// placePr and designMayWait read no other run field.
export const CARD_FACTS_FIELDS = [
  "v",
  "run",
  "role",
  "phase",
  "ref",
  "state",
  "provider",
  "attempt",
  "times",
  "backend",
  "targetHead",
  "result",
  "wait",
  "routed",
  "reconciliation",
  "suspension",
  "userWaitSuspended",
  "note",
];

const pickTimes = (times) => ({
  admitted: times?.admitted ?? null,
  starting: times?.starting ?? null,
  started: times?.started ?? null,
  updated: times?.updated ?? null,
});

export function compactRun(run) {
  return {
    v: run.v ?? 2,
    run: run.run,
    role: run.role,
    phase: run.phase ?? null,
    ref: run.ref ?? null,
    state: run.state,
    provider: run.provider ?? null,
    attempt: run.attempt ?? 1,
    times: pickTimes(run.times),
    backend: run.backend?.agentId ? { agentId: run.backend.agentId } : null,
    targetHead: run.targetHead ?? null,
    result: run.result ? { status: run.result.status ?? null, head: run.result.head ?? null } : null,
    wait: run.wait ?? null,
    routed: run.routed ? { next: run.routed.next ?? null } : null,
    reconciliation: run.reconciliation ? { status: run.reconciliation.status ?? null } : null,
    suspension: run.suspension ?? null,
    userWaitSuspended: run.userWaitSuspended ?? null,
    note: run.note ?? null,
  };
}

// { v: 1, at, runs } for the snapshot's open work: agent runs admitted in the
// last two UTC days (backend.agentId set) and every verifier run of an open PR.
// A run counts as open when its ref names an open issue or PR; an issue number
// taken from an open PR's branch counts as open too.
export function cardFacts(engine, snap) {
  const at = snap?.at ?? new Date(engine.now()).toISOString();
  if (!snap) return { v: CARD_FACTS_VERSION, at, runs: [] };
  const openIssues = new Set((snap.issues ?? []).map((i) => i.number));
  const openPrs = new Set((snap.prs ?? []).map((p) => p.number));
  const prefix = engine.config?.branchPrefix ?? "";
  if (prefix) {
    for (const p of snap.prs ?? []) {
      const n = issueFromBranch(prefix, p.headRefName ?? "");
      if (n) openIssues.add(n);
    }
  }
  const cutoff = Date.parse(at) - CARD_FACTS_WINDOW_MS;
  const out = [];
  for (const r of listRuns(engineState(engine))) {
    if (!r || r.v !== 2 || !r.run) continue;
    const issue = r.ref?.issue ?? null;
    const pr = r.ref?.pr ?? null;
    if (!((issue && openIssues.has(issue)) || (pr && openPrs.has(pr)))) continue;
    const admitted = Date.parse(r.times?.admitted ?? "");
    const agentRow = Boolean(r.backend?.agentId) && Number.isFinite(admitted) && admitted >= cutoff;
    const verifierRow = r.role === "verifier" && pr !== null && openPrs.has(pr);
    if (!agentRow && !verifierRow) continue;
    out.push(compactRun(r));
  }
  return { v: CARD_FACTS_VERSION, at, runs: out };
}

// The tick step: the record the board reads. A dry run writes none.
export function recordCardFacts(engine, snap) {
  if (!snap || engine.dryRun) return null;
  const facts = cardFacts(engine, snap);
  engineState(engine).doc("card-facts").set(facts);
  return facts;
}
