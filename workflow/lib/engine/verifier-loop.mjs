// The verifier fail loop (spec: workflow/spec/engine.md "Bounded loops"). A verifier fail on a PR sends a revise turn to
// the issue's implementer. When the verifier has failed the same PR on more than `verifier.failsTolerated` heads in a row
// (default 2), route() sends no revise turn: it opens one `ask` card for the maintainer (context.role "verifier-loop").
//   failStreak               the fails in a row on one PR, newest first. A pass ends the count. A fail on a head counts once.
//                            Runs reported before the newest Rework answer are not counted.
//   verifierFailJob          route() calls it for a verifier fail: the revise job, or null after it opened the card
//   applyVerifierLoopAnswer  askStep calls it for an answered card:
//                              rework   the held revise event goes to the implementer; the count starts again
//                              approve  the maintainer's override is recorded (maintainer only); mergeGate reads it
//                              hold     the issue is paused (the same as `block`)
//   verifierOverrideOf       the override for one PR head, or null
import { shortSha } from "../../../shared/helpers.mjs";
import { marker } from "../protocol.mjs";
import { verifierLoopApproval } from "./approvals.mjs";
import { engineState } from "./state/index.mjs";
import { allDecisions, dismissDecisions, markApplied, markStep, openDecisions, requestDecision } from "./decisions.mjs";
import { eventFromJob, postEvent } from "./implementers.mjs";
import { listRuns } from "./runs.mjs";
import { requestWork } from "./work.mjs";

export const VERIFIER_LOOP_ROLE = "verifier-loop";
export const DEFAULT_FAILS_TOLERATED = 2;
const REWORK = "rework";
const APPROVE = "approve";
const HOLD = "hold";
const MAX_REPORT_CHARS = 1500;

export const isVerifierLoopCard = (d) => d?.kind === "ask" && d.context?.role === VERIFIER_LOOP_ROLE;
const isLoopOn = (d, pr) => isVerifierLoopCard(d) && d.ref?.pr === pr;
const timeOf = (r) => String(r.times?.reported ?? r.times?.admitted ?? "");
const short = (sha) => shortSha(sha, 12);

// The time of the newest Rework answer on this PR, or null. Fails reported before it do not count.
function reworkedAt(st, pr) {
  const times = allDecisions(st)
    .filter((d) => isLoopOn(d, pr) && d.answer?.option === REWORK && d.answer.at)
    .map((d) => d.answer.at);
  return times.sort().at(-1) ?? null;
}

// Whether an open card waits on this issue's PR: the implementer's turns wait with it (a conflict or red CI would push a
// new head, which dismisses the unanswered card and costs a verifier run on the same findings).
export const loopCardOpen = (st, issue) => openDecisions(st).some((d) => isVerifierLoopCard(d) && d.ref?.issue === issue);

// A verifier `pass` on the head the card asked about settles it: a Rework would revise a head that passed.
export function settleLoopCards(engine, run, res, now = engine.now()) {
  if (run.role !== "verifier" || res.status !== "pass" || !res.head) return;
  const pr = run.ref?.pr ?? res.pr;
  dismissDecisions(engineState(engine), (d) => isLoopOn(d, pr) && d.context.head === res.head, "the verifier passed the head", now);
}

// The fails in a row on a PR: [{ head, run, summary, text }], newest first. A pass ends the count. Two fails on one head
// (a check of the same head again) count once. `since`: an ISO time; runs reported at or before it are not counted.
export function failStreak(runs, pr, since = null) {
  const verdicts = runs
    .filter((r) => r.role === "verifier" && r.ref?.pr === pr && ["pass", "fail"].includes(r.result?.status) && (!since || timeOf(r) > since))
    .sort((a, b) => timeOf(b).localeCompare(timeOf(a)));
  const out = [];
  for (const r of verdicts) {
    if (r.result.status === "pass") break;
    if (out.some((f) => f.head === r.result.head)) continue;
    out.push({ head: r.result.head ?? null, run: r.run, summary: r.result.summary ?? "", text: r.delivery?.text ?? "" });
  }
  return out;
}

// The report's own words: the details above the apm-report block, cut to a length a card can show.
const detailsOf = (text) => {
  const body = String(text ?? "").split(/```apm-report/)[0].trim();
  return body.length > MAX_REPORT_CHARS ? `${body.slice(0, MAX_REPORT_CHARS - 1)}…` : body;
};

const questionOf = (pr, fails) => {
  const heads = fails.map((f) => `head ${short(f.head)} (run ${f.run}): ${f.summary || "no summary"}`).reverse().join("; ");
  const open = detailsOf(fails[0].text);
  const newestHead = short(fails[0].head);
  const newestRun = String(fails[0].run ?? "");
  const question = [
    `The verifier failed PR #${pr} on ${fails.length} heads in a row, so the engine sends no more revise turns until you choose.`,
    `Fails, oldest first: ${heads}.`,
    open ? `Open findings, from the newest report (head ${newestHead}):\n${open}` : `The newest report (run ${newestRun}) is on the PR.`,
  ].join("\n\n");
  const questionMsg = open
    ? { key: "kit.decision.verifierLoop.questionFindings", vars: { pr, count: fails.length, heads, head: newestHead, findings: open } }
    : { key: "kit.decision.verifierLoop.question", vars: { pr, count: fails.length, heads, run: newestRun } };
  return { question, questionMsg };
};

// What a verifier fail does (route() calls it): the revise job for the issue's implementer, about the head the verifier
// checked, or null after it opened the decision card (the fails in a row passed `verifier.failsTolerated`). The card
// keeps the job, so Rework sends exactly that event.
export function verifierFailJob(engine, run, res, now = engine.now()) {
  const pr = run.ref?.pr ?? res.pr;
  const issue = run.ref?.issue ?? res.issue;
  const job = {
    role: "implementer", phase: "revise", issue, pr, cause: run.run, head: res.head ?? null, source: "verifier",
    text: `The verifier failed head ${shortSha(res.head, 12) || "(unknown)"}: ${res.summary}. Fix every blocking item and nit in its report on the PR.`,
  };
  // Run records from before `findingOutcomes` have none: the text stays as it was.
  const ids = Array.isArray(run.findingOutcomes) ? run.findingOutcomes.map((o) => o.id).filter(Boolean) : [];
  if (ids.length) job.text += ` Blocking item IDs, in the order of the report: ${ids.join(", ")}.`;
  const tolerated = engine.config?.verifier?.failsTolerated ?? DEFAULT_FAILS_TOLERATED;
  const fails = failStreak(listRuns(engineState(engine), { role: "verifier", uncached: true }), pr, reworkedAt(engineState(engine), pr));
  if (fails.length <= tolerated) return job;
  openCard(engine, run, fails, res, job, now);
  return null;
}

function openCard(engine, run, fails, res, job, now) {
  const { pr, issue } = job;
  const head = res.head ?? fails[0].head;
  const { question, questionMsg } = questionOf(pr, fails);
  requestDecision(engineState(engine), {
    kind: "ask", key: `ask:verifier-loop:pr-${pr}@${head}`, target: `pr-${pr}`, ref: { issue, pr }, run: run.run,
    question,
    questionMsg,
    options: [
      { id: REWORK, label: "Rework", labelMsg: { key: "kit.decision.verifierLoop.rework.label" }, effect: "the implementer gets the newest verifier report and revises the PR once more; the count of fails starts again", effectMsg: { key: "kit.decision.verifierLoop.rework.effect" } },
      { id: APPROVE, label: "Approve anyway", labelMsg: { key: "kit.decision.verifierLoop.approve.label" }, maintainerOnly: true, effect: `you accept head ${short(head)} although the verifier failed it: the engine records the override and merges this head when the checks are green`, effectMsg: { key: "kit.decision.verifierLoop.approve.effect", vars: { head: short(head) } } },
      { id: HOLD, label: "Hold", labelMsg: { key: "kit.decision.verifierLoop.hold.label" }, effect: "the issue is parked and its runs stop until you resume it", effectMsg: { key: "kit.decision.verifierLoop.hold.effect" } },
    ],
    context: { role: VERIFIER_LOOP_ROLE, issue, pr, head, run: run.run, fails: fails.map(({ head: h, run: r, summary }) => ({ head: h, run: r, summary })), job },
  }, now);
}

// Carries out an answered card (askStep calls it after the authorization check for `approve`). Every sub-step is recorded
// (markStep), so a retry repeats none.
export async function applyVerifierLoopAnswer(engine, gh, d, o, now) {
  const st = engineState(engine);
  const done = new Set(d.answer.steps ?? []);
  const ctx = d.context;
  const by = d.answer.by || "the maintainer";
  if (!done.has("comment")) {
    const text = o.id === APPROVE
      ? `${marker("decision")}\nMaintainer decision ${d.id} (by ${by}): ${o.label}. The verifier failed head ${short(ctx.head)} and the maintainer overrode it. The engine merges this head when the other checks pass.${d.answer.note ? `\n\n> ${String(d.answer.note).trim().replace(/\n/g, "\n> ")}` : ""}\n`
      : `${marker("decision")}\nMaintainer decision ${d.id} (by ${by}): ${o.label} — ${o.effect}.${d.answer.note ? `\n\n> ${String(d.answer.note).trim().replace(/\n/g, "\n> ")}` : ""}\n`;
    // A comment posted before a crash is found again, never posted twice.
    const posted = gh.issueItems(ctx.pr).some((c) => (c.body || "").includes(`Maintainer decision ${d.id} `) && /^\s*<!--\s*apm:decision\s*-->/.test(c.body || ""));
    if (!posted) gh.comment(ctx.pr, text);
    markStep(st, d.id, "comment", now);
  }
  if (o.id === REWORK && !done.has("wake")) {
    // postEvent creates a missing binding, as the revise of a fail did before the card.
    postEvent(engine.state, ctx.issue, { ...eventFromJob(ctx.job), ...(d.answer.note ? { text: `${ctx.job.text} The maintainer chose Rework and wrote: ${d.answer.note}` } : {}) }, now);
    const approval = verifierLoopApproval({ ...d, answer: { ...d.answer, applied: { what: REWORK, at: new Date(now).toISOString() } } }, REWORK);
    if (approval && !st.events.read({ kind: "approval" }).some((e) => e.id === approval.id)) st.events.append({ kind: "approval", ...approval }, now);
    markStep(st, d.id, "wake", now);
  } else if (o.id === APPROVE && !done.has("override")) {
    st.events.append({ kind: "verifier.override", pr: ctx.pr, issue: ctx.issue, head: ctx.head, by, decision: d.id }, now);
    const approval = verifierLoopApproval({ ...d, answer: { ...d.answer, applied: { what: APPROVE, at: new Date(now).toISOString() } } }, APPROVE);
    if (approval && !st.events.read({ kind: "approval" }).some((e) => e.id === approval.id)) st.events.append({ kind: "approval", ...approval }, now);
    markStep(st, d.id, "override", now);
  } else if (o.id === HOLD && !done.has("block")) {
    requestWork(engine.dir, { action: "pause", issue: ctx.issue, by, reason: d.answer.note || "the verifier keeps failing this PR" }, now);
    markStep(st, d.id, "block", now);
  }
  markApplied(st, d.id, o.id, now);
}

// The maintainer's override of the verifier's fail on `head` of the PR: { head, by, at, decision } or null. Only an applied
// Approve anyway answer on the card for exactly this head counts (askStep reopens an answer from anyone else).
export function verifierOverrideOf(st, pr, head) {
  if (!st || !pr || !head) return null;
  const d = allDecisions(st)
    .filter((x) => isLoopOn(x, pr) && x.context.head === head && x.answer?.option === APPROVE && x.answer.applied?.what === APPROVE)
    .sort((a, b) => String(a.answer.at).localeCompare(String(b.answer.at)))
    .at(-1);
  return d ? { head, by: d.answer.by ?? null, at: d.answer.at, decision: d.id } : null;
}
