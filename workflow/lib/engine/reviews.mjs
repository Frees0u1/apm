// Reviewers (docs/architecture-v3 section 6; spec: workflow/spec/engine.md "Reviewers"). The planner's plan names the
// optional reviewers of an issue (plan.mjs: review.reviewers, each { focus, paths }). The engine starts them, read-only,
// once per PR: on the first head it sees for the PR (H0). No later head ever starts a reviewer. A reviewer gives
// findings only; once every planned reviewer has reported, the engine sends all findings in one review-fix turn to the
// issue's bound implementer, which addresses every one.
//
// The reviewer gate: until every planned reviewer has reported (or been skipped), and while their findings wait in the
// implementer's inbox or turn, no verifier starts on the PR. A reviewer that fails to start or report is missing at
// once, a stall: the engine starts no new agent by itself (another attempt is the maintainer's `retry`). The one exception
// is a run lost at quota resume because its agent is gone: its slot gets one more attempt per head, with no stall
// (`quotaRetry`). The maintainer's approval of the PR's current
// head releases the gate: missing and running reviewers are recorded as skipped by that maintainer.
//
// State: reviews/pr-<n>.json
//   { v: 1, pr, issue, h0, at, planned, why, sent, released: { by, at } | null,
//     slots: [{ i, focus, paths, status: pending|queued|running|returned|missing|skipped, attempts, budget?, providers: [], run, findings, summary, by }] }
import { shortSha } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { extractPlan, latestPlanItem, planOptions } from "../plan.mjs";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { roleProviders } from "../providers.mjs";
import { balancing } from "./balancer.mjs";
import { postEvent, readBinding } from "./implementers.mjs";
import { approvalOf } from "./merge.mjs";
import { hasHandle, listRuns, QUOTA_RESUME_GONE, transition } from "./runs.mjs";
import { evidenceText } from "./evidence.mjs";
import { runtimeGates } from "./admit.mjs";
import { allDecisions } from "./decisions.mjs";
import { readDrops } from "./drop.mjs";
import { clearStall, readStalls, recordStall } from "./stalls.mjs";
import { stallCauseOf } from "./host-health.mjs";
import { engineState } from "./state/index.mjs";
import { queuedRefusal } from "./store.mjs";
import { stopAgent } from "./stop.mjs";

// One attempt: a reviewer that fails is missing at once (a stall); another attempt is the maintainer's `retry`. A run lost
// at quota resume because its agent is gone gets one more attempt per head first (the slot follow loop).
export const REVIEWER_ATTEMPTS = 1;
const LIVE = ["queued", "starting", "running", "waiting", "ended", "suspended"];
const GONE = ["failed", "lost", "no_report", "cancelled"];
const DONE_SLOT = ["returned", "skipped"];

export const readReview = (state, pr) => (pr ? state.reviews.get(pr) : null);
function writeReview(state, rec) {
  state.reviews.set(rec.pr, rec);
  return rec;
}
export const stallKeyOf = (pr) => `reviewer:pr-${pr}`;

// A `retry` answer to a reviewer stall (stalled.mjs): every missing reviewer starts again, with REVIEWER_ATTEMPTS more
// attempts (its attempt count goes on, so each new run has a cause of its own).
export function retryReviewers(state, pr, by, now = Date.now()) {
  const rec = readReview(state, pr);
  if (!rec) return 0;
  const missing = rec.slots.filter((s) => s.status === "missing");
  for (const slot of missing) Object.assign(slot, { status: "pending", budget: slot.attempts + REVIEWER_ATTEMPTS, run: null });
  if (missing.length) writeReview(state, rec);
  clearStall(state, stallKeyOf(pr), now, `retry by ${by}`);
  return missing.length;
}
// A maintainer's manual retry or hand-off of planned reviewer run `r` (control.mjs): its slot goes back to `queued` on a
// cause of its own, so the new run is followed, reports into the slot and sends its findings to the implementer. Returns
// the fields the new job needs ({ cause, attempt, review }), or null when `r` is no open slot's run (an ad-hoc reviewer).
export function relinkReviewer(state, r, now = Date.now()) {
  const pr = reviewerPrOf(r);
  const rec = readReview(state, pr);
  const slot = rec?.slots.find((s) => s.i === reviewerSlotOf(r));
  if (!slot || DONE_SLOT.includes(slot.status)) return null;
  // A run the slot has moved past (retargeted to a new head, rewound or retried since) is not the slot's: a retry of it
  // would start a second run on the slot.
  const cause = causeOf(pr, slot) === r.startedBy?.cause;
  if (slot.run !== r.run && !cause) throw Object.assign(new Error(`run ${r.run} is no longer reviewer slot ${slot.i} of PR #${pr}'s run; the slot has moved on`), { code: "SUPERSEDED" });
  // The run the slot named is the one being replaced: a new cause, so the follow loop does not read the old run again.
  if (cause) slot.attempts += 1;
  const head = slot.head ?? r.review?.head ?? rec.h0;
  Object.assign(slot, { status: "queued", budget: slot.attempts + REVIEWER_ATTEMPTS, run: null, head, failedHead: null });
  writeReview(state, rec);
  if (!rec.slots.some((s) => s.status === "missing")) clearStall(state, stallKeyOf(pr), now, `reviewer run ${r.run} started again by hand`);
  return { cause: causeOf(pr, slot), attempt: slot.attempts + 1, review: { focus: r.review?.focus ?? slot.focus, paths: r.review?.paths ?? slot.paths, head, slot: slot.i } };
}

// The slot of PR `pr` that waits on reviewer run `run`'s subscription: { slot, state } where state is `waiting`, `parking`
// (its run reported the subscription and reviewStep has not parked the slot yet) or `gone` (approved, returned, missing or
// resumed since), or null when no slot names that run.
export function waitingSlot(state, pr, run) {
  const slot = readReview(state, pr)?.slots.find((s) => s.run === run);
  if (!slot) return null;
  return { slot, state: slot.status === "waiting" ? "waiting" : ["queued", "running"].includes(slot.status) ? "parking" : "gone" };
}

// The subscription held: the waiting slot of reviewer run `run` goes back to pending, to review `head` with `note`.
export function resumeSlot(state, pr, run, { head, note }) {
  const rec = readReview(state, pr);
  const slot = rec?.slots.find((s) => s.run === run && s.status === "waiting");
  if (!slot) return false;
  Object.assign(slot, { status: "pending", wait: null, head: head ?? null, note });
  writeReview(state, rec);
  return true;
}
const causeOf = (pr, slot) => `review:pr-${pr}:${slot.i}:${slot.attempts}`;
const REVIEW_CAUSE = /^review:pr-(\d+):(\d+):(\d+)$/;

// Parses a reviewer run's startedBy.cause (`review:pr-<pr>:<slot>:<attempts>`), or null.
export function parseReviewCause(cause) {
  const m = typeof cause === "string" ? REVIEW_CAUSE.exec(cause) : null;
  return m ? { pr: Number(m[1]), slot: Number(m[2]), attempts: Number(m[3]) } : null;
}

// A reviewer run's PR, slot and head, reading its review record first and falling back to startedBy.cause so a run in
// `starting` whose `review` field is not yet written still identifies its slot.
export const reviewerPrOf = (r) => r?.ref?.pr ?? r?.pr ?? parseReviewCause(r?.startedBy?.cause ?? r?.cause)?.pr ?? null;
export const reviewerSlotOf = (r) => r?.review?.slot ?? r?.slot ?? parseReviewCause(r?.startedBy?.cause ?? r?.cause)?.slot ?? null;
export const reviewerHeadOf = (r) => r?.review?.head ?? r?.startIntent?.job?.review?.head ?? r?.targetHead ?? r?.head ?? null;

// A live reviewer run already covering the same PR, head and slot (or exact cause), or null.
export function liveReviewerRun(runs, { pr, head = null, slot = null, cause = null }) {
  return (runs || []).find((r) => {
    if (r?.role !== "reviewer" || !LIVE.includes(r.state)) return false;
    if (cause && r.startedBy?.cause === cause) return true;
    if (reviewerPrOf(r) !== pr) return false;
    const runSlot = reviewerSlotOf(r);
    if (slot != null && runSlot !== slot) return false;
    const runHead = reviewerHeadOf(r);
    return !head || !runHead || runHead === head;
  }) ?? null;
}

export function jobKey(j) {
  if (j.role === "reviewer") {
    const parsed = parseReviewCause(j.cause);
    const pr = reviewerPrOf(j) ?? "-";
    const head = reviewerHeadOf(j) ?? "-";
    const slot = reviewerSlotOf(j) ?? "-";
    const attempt = j.attempt ?? (parsed ? parsed.attempts + 1 : 1);
    return `reviewer:pr-${pr}:head-${head}:slot-${slot}:${attempt}`;
  }
  return `${j.role}:${j.issue ?? "-"}:${j.pr ?? "-"}:${j.phase ?? "-"}:${j.attempt ?? 1}${j.review ? `:slot-${j.review.slot}` : ""}${j.followUp ? `:follow-up-${j.followUp}` : ""}`;
}

// A reviewer job dropped from the queue before it started (a pause): its slot was already `running` and reviewStep waits
// for the job's run, so the slot goes back to pending and the job is made again once the work resumes.
export function rewindQueuedReviewer(state, pr, cause) {
  const rec = readReview(state, pr);
  const slot = rec?.slots.find((s) => s.status === "running" && causeOf(pr, s) === cause);
  if (!slot) return false;
  Object.assign(slot, { status: "pending", run: null });
  writeReview(state, rec);
  return true;
}

// A reviewer run the maintainer stopped (a pause, work.mjs) did not fail: its slot goes back to pending on a new attempt
// (a new cause, and the budget grows with it), so the stop is neither a missing reviewer nor a stall.
export function rewindReviewer(state, pr, run) {
  const rec = readReview(state, pr);
  const slot = rec?.slots.find((s) => s.status === "running" && causeOf(pr, s) === run.startedBy?.cause);
  if (!slot) return false;
  slot.attempts += 1;
  Object.assign(slot, { status: "pending", budget: slot.attempts + REVIEWER_ATTEMPTS, run: null });
  writeReview(state, rec);
  return true;
}

// A quota-suspended or waiting reviewer run whose PR head moved or could not be verified is superseded: its slot goes
// back to pending on a new attempt targeting `head`, so reviewStep() schedules or retains one eligible run for the
// current head without marking the slot missing or stalling.
export function retargetReviewer(state, pr, run, head, note = null) {
  const rec = readReview(state, pr);
  const slot = rec?.slots.find((s) => ["queued", "running"].includes(s.status) && (s.run === run.run || causeOf(pr, s) === run.startedBy?.cause));
  if (!slot) return false;
  slot.attempts += 1;
  Object.assign(slot, {
    status: "pending",
    budget: slot.attempts + REVIEWER_ATTEMPTS,
    run: null,
    head: head ?? null,
    ...(note ? { note } : {}),
  });
  writeReview(state, rec);
  return true;
}

// The plan's reviewers for the issue: the newest trusted plan, valid by its own rules. A plan made stale by a later
// comment still names them: once the implementer is bound the plan is frozen.
export function plannedReviewers(issue, config) {
  const item = latestPlanItem(issue?.items || [], config);
  if (!item) return null;
  const { plan } = extractPlan(item.body, planOptions(config));
  return plan ? { reviewers: plan.review.reviewers, why: plan.review.why } : null;
}

// Counts for the board and status: { planned, returned, skipped, missing, waiting, released }.
export function reviewSummary(rec) {
  if (!rec) return null;
  const n = (s) => rec.slots.filter((x) => x.status === s).length;
  return { planned: rec.planned, returned: n("returned"), skipped: n("skipped"), missing: n("missing"), waiting: rec.slots.filter((x) => !DONE_SLOT.includes(x.status) && x.status !== "missing").length, released: rec.released ?? null, head: rec.h0 };
}

// Structured reviewer wait facts for the In flight wire: { open, planned, statuses }.
// open counts slots that are not returned or skipped. statuses lists the open slot statuses in slot order.
export function reviewersFacts(rec) {
  if (!rec || !rec.planned) return null;
  const open = (rec.slots ?? []).filter((s) => !DONE_SLOT.includes(s.status));
  if (!open.length) return null;
  return { open: open.length, planned: rec.planned, statuses: open.map((s) => s.status) };
}

const SKIP_HINT = "a maintainer approval of the current head skips them";

// What holds the verifier on PR `pr` at the reviewer gate: { why, selfClearing } or null. Work in progress (reviewers
// running, findings not sent or not addressed yet) clears by itself: no card for the maintainer. A queued reviewer that admit()
// refused says so, with admit's own reason; while every open slot waits only on a refusal that clears by itself (a quota
// pause, a pause with an end time) the text says so and leaves out the approval hint, and selfClearing is true.
// A bound issue's PR with no review record yet holds too (reviewStep writes the record on the first tick that shows a
// non-draft PR, so the hold clears by itself): a missing record is not "no reviewer planned". A draft PR gets no record.
export function reviewHold(state, pr, issue = null, draft = false) {
  const unrecorded = !draft && issue && !readReview(state, pr) && readBinding(state, issue);
  return unrecorded ? { why: `the reviewers of PR #${pr} are not recorded yet`, selfClearing: true } : recordedHold(state, pr, issue);
}

function recordedHold(state, pr, issue) {
  const rec = readReview(state, pr);
  if (rec && rec.planned) {
    const open = rec.slots.filter((s) => !DONE_SLOT.includes(s.status));
    if (open.length) {
      const refused = open.map((s) => (s.status === "queued" ? queuedRefusal(state, { role: "reviewer", pr, slot: s.i }) : null));
      const held = refused.filter(Boolean);
      const selfClearing = held.length === open.length && held.every((r) => r.selfClearing);
      // A missing reviewer never clears by itself: it waits on a retry, a new head or the maintainer's approval.
      if (!held.length) return { why: `waiting for ${open.length} of ${rec.planned} reviewer${rec.planned === 1 ? "" : "s"} (${open.map((s) => s.status).join(", ")}); ${SKIP_HINT}`, selfClearing: !open.some((s) => s.status === "missing") };
      const reasons = [...new Set(held.map((r) => r.reasons.join("; ")))].join("; ");
      return { why: `reviewer not started: ${reasons}${held.every((r) => r.selfClearing) ? "; resumes by itself" : ""}${selfClearing ? "" : `; ${SKIP_HINT}`}`, selfClearing };
    }
    if (!rec.sent) return { why: "the reviewers' findings are not sent to the implementer yet", selfClearing: true };
  }
  const b = issue ? readBinding(state, issue) : null;
  if (b && (b.inbox.some((e) => e.kind === "review-fix") || b.turn?.kind === "review-fix" || b.turn?.events?.some((e) => e.kind === "review-fix"))) return { why: "the implementer has not addressed the reviewers' findings yet", selfClearing: true };
  return null;
}

// True while PR `pr`'s started reviewers are certain to produce one review-fix turn: the findings are not sent yet and
// every open slot is `running` and its run has really started (or none is open). A slot that is pending, queued, missing or
// waiting is not out, and neither is a `running` slot whose run is still queued, starting or suspended: startHold
// (delivery.mjs) holds such a reviewer while the PR conflicts, so holding the sync-main for it would deadlock.
// conflictEvents holds its sync-main while this is true, so the sync joins the review-fix turn.
export function reviewersOut(state, pr, runs) {
  const rec = readReview(state, pr);
  if (!rec?.planned || rec.sent) return false;
  return rec.slots.filter((s) => !DONE_SLOT.includes(s.status)).every((s) => s.status === "running" && ["running", "ended"].includes(runs.find((r) => r.run === s.run)?.state));
}

// Why the reviewer gate holds a verifier on PR `pr`, or null.
export const reviewGate = (state, pr, issue = null, draft = false) => reviewHold(state, pr, issue, draft)?.why ?? null;

// A provider for a reviewer slot: round-robin by slot over the reviewer providers, preferring one other than the
// implementer's and, on a retry, one not tried yet.
export function pickProvider(config, slot, implementerProvider = null) {
  const all = roleProviders(config, "reviewer");
  const fresh = all.filter((p) => !(slot.providers || []).includes(p));
  const pool = (fresh.length ? fresh : all);
  const other = pool.filter((p) => p !== implementerProvider);
  const list = other.length ? other : pool;
  return list[slot.i % list.length] ?? null;
}

function findings(rec) {
  const rows = rec.slots.filter((s) => s.status === "returned").flatMap((s) => (s.findings || []).map((f, i) => ({ ...f, id: f.id ?? (s.run ? `${s.run}:f${i + 1}` : null), focus: s.focus })));
  return rows;
}

export function findingsText(rec) {
  const rows = findings(rec);
  const skipped = rec.slots.filter((s) => s.status === "skipped");
  return [
    `The reviewers of PR #${rec.pr} reported on head ${[...new Set(rec.slots.filter((s) => s.status === "returned").map((s) => s.reviewed || rec.h0))].map((h) => shortSha(h, 12)).join(", ") || shortSha(rec.h0, 12)} (${rec.slots.filter((s) => s.status === "returned").length} of ${rec.planned}${skipped.length ? `; ${skipped.length} skipped by ${skipped[0].by}` : ""}). Address every finding: fix it, or, only when its scenario is factually wrong, say why with evidence in the PR body. Their full reports are on the PR.`,
    ...rows.map((f, k) => `${k + 1}. ${f.id ? `(${f.id}) ` : ""}[${f.focus}] ${f.file}${f.line ? `:${f.line}` : ""}: ${f.scenario} Suggestion: ${f.suggestion}`),
  ].join("\n");
}

async function cancelRun(engine, run, why) {
  const backend = engine.backends?.[run.backend?.kind];
  if (backend && hasHandle(run.backend)) {
    try {
      await stopAgent(backend, run.backend, run);
    } catch (e) {
      ignore("a reviewer that cannot be archived is still marked cancelled below", e);
    }
  }
  try {
    transition(engineState(engine), run.run, "cancelled", { note: `stopped by the engine: ${why}`, routed: { at: new Date(engine.now()).toISOString(), next: "none", by: "engine" } }, engine.now());
  } catch {
    return; // already ended meanwhile
  }
  engine.state.events.append({ kind: "run.cancel", run: run.run, by: "engine", reason: why }, engine.now());
}

// A runtime hold, or a Manual label, on the PR or its issue: the engine starts and records nothing for it.
// Also held: a drop of it is pending or was just carried out (its binding is retired), so nothing is recorded again.
function isHeld(engine, pr, issue, snap, binding) {
  if (!binding || hasManualLabel(pr) || hasManualLabel(snap.issues.find((i) => i.number === issue))) return true;
  if (readDrops(engine.state).some((d) => (d.pr && d.pr === pr.number) || (d.issue && d.issue === issue))) return true;
  const held = engine.store ? runtimeGates(engine.store).held : [];
  return held.some((h) => (h.pr && h.pr === pr.number) || (h.issue && h.issue === issue));
}

// True when PR `pr`'s reviewer stall must be recorded again: there is none, or its card is closed. A stall whose card is
// not opened yet, or is open or answered, stays as it is (one card per stall).
function stallNeeded(state, pr) {
  const stall = readStalls(state).find((s) => s.key === stallKeyOf(pr));
  if (!stall) return true;
  const cards = allDecisions(state).filter((d) => d.key === `stall:${stall.key}@${stall.at}`);
  return cards.length > 0 && !cards.some((d) => ["open", "answered"].includes(d.status));
}

// One pass over the open agent PRs: start the planned reviewers on a new PR, follow their runs, retry or give up on a
// failed one, release the gate on a maintainer approval, and send the findings once all are in. Returns
// { jobs, sent: [pr], stalled: [pr], released: [pr] }.
export async function reviewStep(engine, snap, runs = listRuns(engineState(engine))) {
  const out = { jobs: [], sent: [], stalled: [], released: [] };
  if (!snap || engine.dryRun) return out;
  const { config, state } = engine;
  const now = engine.now();
  for (const pr of snap.prs || []) {
    const issue = issueFromBranch(config.branchPrefix, pr.headRefName);
    if (!issue || !pr.headRefOid || pr.isDraft) continue;
    const binding = readBinding(state, issue);
    let rec = readReview(state, pr.number);
    if (!rec) {
      if (!binding) continue; // not an agent PR the engine follows
      const found = plannedReviewers(snap.issues.find((i) => i.number === issue), config);
      const planned = found ?? { reviewers: [], why: "no plan" };
      rec = writeReview(state, {
        v: 1, pr: pr.number, issue, h0: pr.headRefOid, at: new Date(now).toISOString(), planned: planned.reviewers.length, why: planned.why, sent: planned.reviewers.length === 0, released: null,
        slots: planned.reviewers.map((r, i) => ({ i, focus: r.focus, paths: r.paths, status: "pending", attempts: 0, providers: [], run: null, findings: [], summary: null, by: null })),
      });
      // A valid plan that names no reviewer skips the review: the reason travels on the event, so the line can show
      // the skip without reading the review record. A missing plan stays unknown (no reason).
      state.events.append({ kind: "review.planned", pr: pr.number, issue, head: rec.h0, reviewers: rec.planned, ...(found && found.reviewers.length === 0 && found.why ? { reason: found.why } : {}) }, now);
    }
    if (!rec.planned) continue;
    let changed = false;
    // A missing slot of an unheld PR never wedges the gate: a new head gives it one more attempt (once per head), and a
    // missing slot on the same head whose stall is gone or whose card is closed gets a fresh stall (and card).
    const missing = rec.slots.filter((s) => s.status === "missing");
    if (missing.length && !rec.released && !isHeld(engine, pr, issue, snap, binding)) {
      const fresh = missing.filter((s) => (s.failedHead ?? rec.h0) !== pr.headRefOid);
      for (const slot of fresh) Object.assign(slot, { status: "pending", budget: slot.attempts + REVIEWER_ATTEMPTS, run: null, head: pr.headRefOid, failedHead: null });
      if (fresh.length) {
        if (fresh.length === missing.length) clearStall(state, stallKeyOf(rec.pr), now, `a new head ${shortSha(pr.headRefOid, 12)}: the reviewer starts again`);
        changed = true;
      } else if (stallNeeded(state, rec.pr)) {
        const slot = missing[0];
        const last = runs.find((r) => r.run === slot.run);
        recordStall(state, { key: stallKeyOf(rec.pr), kind: "reviewer", issue: rec.issue, pr: rec.pr, run: slot.run ?? null, provider: slot.providers.at(-1) ?? null, model: last?.model ?? null, reason: `reviewer "${slot.focus}" is still missing on head ${shortSha(pr.headRefOid, 12)}; approve the current head to skip it` }, now);
        out.stalled.push(rec.pr);
      }
    }
    // Follow each slot's run.
    for (const slot of rec.slots) {
      if (DONE_SLOT.includes(slot.status) || slot.status === "missing" || slot.status === "waiting") continue;
      if (slot.status === "queued" || slot.status === "running") {
        const run = runs.filter((r) => r.role === "reviewer" && r.startedBy?.cause === causeOf(rec.pr, slot)).at(-1) ?? (slot.run ? runs.find((r) => r.run === slot.run) : null);
        if (!run) {
          // Still queued: a record written before `queued` existed says running with no run.
          if (slot.status !== "queued") {
            slot.status = "queued";
            changed = true;
          }
          continue;
        }
        slot.run = run.run;
        const res = run.result;
        if (res && ["reported", "published", "recorded"].includes(run.state) && res.status === "reviewed") {
          Object.assign(slot, { status: "returned", findings: (res.findings || []).map((f, i) => ({ ...f, id: run.findingOutcomes?.[i]?.id ?? `${run.run}:f${i + 1}` })), summary: res.summary, reviewed: res.head ?? null, head: null, note: null });
          changed = true;
        } else if ((res && res.status === "failed" && ["reported", "published", "recorded"].includes(run.state)) || GONE.includes(run.state)) {
          slot.attempts += 1;
          slot.status = slot.attempts >= (slot.budget ?? REVIEWER_ATTEMPTS) ? "missing" : "pending";
          changed = true;
          // A run lost at quota resume because its agent is gone gets one more attempt per review head, with no stall.
          const head = slot.head ?? rec.h0;
          if (slot.status === "missing" && run.state === "lost" && run.lostCause === QUOTA_RESUME_GONE && slot.quotaRetry?.head !== head) {
            Object.assign(slot, { status: "pending", budget: slot.attempts + REVIEWER_ATTEMPTS, quotaRetry: { run: run.run, head } });
            state.events.append({ kind: "run.quota-retry", run: run.run, role: "reviewer", issue: rec.issue, pr: rec.pr, reason: run.note ?? null, cause: causeOf(rec.pr, slot) }, now);
          }
          if (res?.status === "failed" && res.subscribe) {
            // The reviewer subscribed: no stall and no missing slot. waitStep (waits.mjs) puts it back to pending when the
            // signal holds; until then the reviewer gate stays closed (a waiting slot is not done).
            Object.assign(slot, { status: "waiting", run: run.run, budget: slot.attempts + REVIEWER_ATTEMPTS, wait: { signal: res.subscribe.signal, target: res.subscribe.target ?? null } });
          } else if (slot.status === "missing") {
            Object.assign(slot, { head: null, note: null, failedHead: pr.headRefOid });
            recordStall(state, { key: stallKeyOf(rec.pr), kind: "reviewer", issue: rec.issue, pr: rec.pr, run: run.run, provider: slot.providers.at(-1) ?? null, model: run.model ?? null, reason: `reviewer "${slot.focus}" did not report (run ${run.run} ${run.state}${res?.status === "failed" ? `: ${res.summary || "failed"}` : ""} on ${slot.providers.join(", ")})${evidenceText(run)}; approve the current head to skip it`, cause: stallCauseOf(run) }, now);
            out.stalled.push(rec.pr);
          }
        } else if (!LIVE.includes(run.state) && !res) continue;
        else if (slot.status === "queued") {
          slot.status = "running"; // its run exists
          changed = true;
        }
      }
      if (slot.status === "pending") {
        const live = liveReviewerRun(runs, { pr: rec.pr, head: slot.head ?? rec.h0, slot: slot.i, cause: causeOf(rec.pr, slot) });
        if (live) {
          slot.run = live.run;
          slot.status = "running";
          changed = true;
          continue;
        }
        const provider = pickProvider(config, slot, binding?.provider ?? null);
        slot.providers = [...new Set([...(slot.providers || []), ...(provider ? [provider] : [])])];
        slot.status = "queued"; // running once its run exists
        slot.run = null;
        // A slot resumed from a wait reviews the PR's head as it was then (slot.head) and tells the reviewer why it runs again.
        out.jobs.push({ role: "reviewer", issue: rec.issue, pr: rec.pr, cause: causeOf(rec.pr, slot), attempt: slot.attempts + 1, review: { focus: slot.focus, paths: slot.paths, head: slot.head ?? rec.h0, slot: slot.i }, ...(slot.note ? { note: slot.note } : {}), ...(binding?.provider ? { avoid: binding.provider } : {}), ...(!balancing(config, "reviewer") && provider ? { prefer: provider } : {}) });
        changed = true;
      }
    }
    // The maintainer's approval of the current head skips every reviewer still open.
    const open = rec.slots.filter((s) => !DONE_SLOT.includes(s.status));
    const approval = open.length ? approvalOf(pr, config) : null;
    if (approval) {
      for (const slot of open) {
        const run = runs.find((r) => r.run === slot.run && LIVE.includes(r.state));
        if (run) await cancelRun(engine, run, `the maintainer ${approval.by} approved the head, skipping the reviewer`);
        Object.assign(slot, { status: "skipped", by: approval.by, wait: null, head: null, note: null });
      }
      out.jobs = out.jobs.filter((j) => j.pr !== rec.pr);
      rec.released = { by: approval.by, at: approval.at, head: approval.sha };
      clearStall(state, stallKeyOf(rec.pr), now, `skipped by ${approval.by}`);
      state.events.append({ kind: "review.released", pr: rec.pr, by: approval.by, skipped: open.length }, now);
      out.released.push(rec.pr);
      changed = true;
    }
    // All in: one review-fix turn with every finding (none: nothing to send).
    if (!rec.sent && rec.slots.every((s) => DONE_SLOT.includes(s.status))) {
      if (findings(rec).length) postEvent(state, rec.issue, { key: `review:pr-${rec.pr}`, kind: "review-fix", head: null, source: "reviewer", pr: rec.pr, text: findingsText(rec) }, now);
      rec.sent = true;
      changed = true;
      state.events.append({ kind: "review.sent", pr: rec.pr, findings: findings(rec).length }, now);
      out.sent.push(rec.pr);
    }
    if (changed) writeReview(state, rec);
  }
  return out;
}
