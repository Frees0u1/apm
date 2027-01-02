// A worker's question to the maintainer as a decision card (kind ask), and what the engine does with the answer.
//   openAsk          route() calls it for a routed needs-user report of an implementer or planner: one maintainer-only
//                    card per run, with the report's options (else Reply / Give up). The state the issue had before the
//                    engine set Blocked (publisher.mjs) is kept on the card.
//                    A verifier's needs-user opens its card on the PR (`pr-<n>`); merge.mjs opens one for a refused merge
//                    of a PR outside APM (context.role "merge"). A PR card lives while the PR is open at its head.
//                    A report with `sameAs` (the id of an open worker card on the same PR or issue) opens no card: linkAsk
//                    records the run on that card's context.linked, and one answer settles both (askStep answerLinked).
//   (verifier-loop.mjs opens a card on a PR the verifier failed too often in a row; its answers go to applyVerifierLoopAnswer)
//   (blocked.mjs    opens a card, context.unexplained, for a Blocked issue the engine has no record for: its Unblock and
//                    Reply answers lift that Blocked although the engine did not set it)
//   askStep          a tick step, after the drop step. For every answered card: post the `<!-- apm:decision -->`
//                    comment, give the work up on `drop`, else lift the Blocked label the engine set (back to the prior
//                    state) and wake the worker once; an option with a `subscribe` registers that wait instead (on the
//                    implementer's binding, or on the asking planner's or verifier's run; waitStep resumes it). Each sub-step is recorded on the decision (markStep) when done,
//                    so a retry after a failure repeats none. A plain maintainer reply (after the asking turn started: the
//                    same reference as the reply wake-up in stall-lift.mjs), a closed issue, or a newer report of a
//                    worker on the issue (settleAsks) dismisses an open card.
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { engineState } from "./state/index.mjs";
import { isSignalItem, marker, STATES } from "../protocol.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { signalOpts } from "../status.mjs";
import { allDecisions, authorizedMaintainer, dismissDecisions, linkAsk, markApplied, markLifted, markStep, openDecisions, recommend, reopenDecision, requestDecision } from "./decisions.mjs";
import { requestDrop } from "./drop.mjs";
import { requestWork } from "./work.mjs";
import { enqueueJobs } from "./queue.mjs";
import { approvalOf, editMerge, issueNumberOf, mergerOf } from "./merge.mjs";
import { postEvent, readBinding, setWait } from "./implementers.mjs";
import { subscriptionText } from "./subscription.mjs";
import { isTerminal, readRun, updateRun } from "./runs.mjs";
import { applyProposedGrant, isGrantCard } from "./decision-grants.mjs";
import { OUTSIDE_ROLE } from "./outside-blocked.mjs";
import { applyStageAnswer, isStageCard } from "./stage-accept.mjs";
import { applyVerifierLoopAnswer, isVerifierLoopCard } from "./verifier-loop.mjs";
import { applyHandbackAnswer, dismissHandbackCards, isHandbackCard } from "./handback.mjs";
import { isDuplicateCard, recordDuplicateWaiver } from "./duplicate-work.mjs";
import { EPIC_EXIT_ANSWERED, finishTracker, readableIsClosed } from "./trackers.mjs";

// The card of an epic whose items are all closed and whose body has exit criteria (trackers.mjs, epicExitCheck).
const isEpicExitCard = (d) => d.kind === "ask" && d.context?.epicExit === true;
export { stageAcceptStep } from "./stage-accept.mjs";
export { handbackHold, handedBack, isHandbackCard, postQueuedEvent } from "./handback.mjs";


const REPLY = "reply";
const BLOCK = "block";
const DROP = "drop";
const CLOSE = "close";
const ASKERS = ["implementer", "planner", "verifier"];
const RETRY = "retry";
const ENGINE_BLOCKED = /<!--\s*apm:engine-blocked\s*-->/;
const MANUAL_BLOCKED = /<!--\s*apm:blocked\s*-->/;
const isAsk = (d) => d.kind === "ask";

export { authorizedMaintainer };

// Whether a worker's option means "close or drop this issue". Such an option has no effect of its own (only the built-in
// `close` option runs `work close`), so openAsk() leaves it off the card. A wait option (`subscribe`), a negated or
// keep-open phrase, and a "close" whose object is a PR, another issue or another noun is never one.
const CLOSE_DISPOSITION = "not planned|not reproducible|won'?t fix|duplicate|stale|obsolete|invalid|already fixed|no longer needed|cannot reproduce|can'?t reproduce";
export function isCloseIssueOption(option, issue) {
  if (!option || option.subscribe) return false;
  const closesIssue = (text) => {
    const t = String(text ?? "").trim();
    if (!/\bclos(?:e|es|ing)\b/i.test(t)) return false;
    if (/\b(?:do not|don'?t|never|not)\s+clos(?:e|ing)\b|\b(?:keep|leave|stay)s?\b[^.;]*\bopen\b/i.test(t)) return false;
    // Judge the words right after each "close": its object (this issue, #<issue>, nothing, "it") and then a disposition.
    // A PR, another issue or any other noun right after "close" is not this issue.
    return [...t.matchAll(/\bclos(?:e|es|ing)\b/gi)].some((m) => {
      if (/\b(?:do not|don'?t|never|not)\s*$/i.test(t.slice(0, m.index))) return false;
      const after = t.slice(m.index + m[0].length).trimStart();
      const object = after.match(/^(?:(?:(?:this|the|current)\s+)?(?:issue|ticket|bug|task)\s+#(\d+)|#(\d+)|(?:(?:this|the|current)\s+)?(?:issue|ticket|bug|task)(?=\s*(?:$|[.,;:!)]|\s(?:as|without|and)\b)))/i);
      if (object) return !(object[1] ?? object[2]) || Number(object[1] ?? object[2]) === Number(issue);
      return new RegExp(`^(?:it\\s*)?(?:$|[.,;:!]|(?:as\\s+)?(?:${CLOSE_DISPOSITION})|without\\s+(?:changes?|action|fixing)\\b)`, "i").test(after);
    });
  };
  // A label that names its own close target decides alone: a label that closes a PR does not become this issue through a `does` of "Close it".
  return /\bclos(?:e|es|ing)\b/i.test(String(option.label ?? "")) ? closesIssue(option.label) : closesIssue(option.does);
}

// The card a needs-user report opens (null for another role or status). `priorState` is what the publisher recorded.
export function openAsk(engine, run, res, now = engine.now()) {
  if (res.status !== "needs-user" || !ASKERS.includes(res.role)) return null;
  const issue = run.ref?.issue ?? res.issue ?? null;
  const pr = run.ref?.pr ?? res.pr ?? null;
  // A verifier's card is on its PR (an outside-APM PR has no issue); the others' is on the issue.
  const target = res.role === "verifier" ? (pr ? `pr-${pr}` : null) : issue ? `issue-${issue}` : null;
  if (!target) return null;
  // The same question as an open card: this run joins it, and no second card opens. A replay finds the link again. A
  // card that is closed, of another kind, or on another PR or issue is no target: the run's own card opens as usual.
  const joined = allDecisions(engineState(engine)).find((d) => isAsk(d) && d.context?.linked?.some((l) => l.run === run.run));
  if (joined) return joined;
  if (res.sameAs && ["implementer", "verifier"].includes(res.role)) {
    const published = run.delivery?.published ?? {};
    const linked = linkAsk(engineState(engine), res.sameAs, { role: res.role, run: run.run, issue, pr, head: res.head ?? null, priorState: published.priorState ?? null, engineBlocked: published.engineBlocked === true }, now);
    if (linked) return linked;
    engineState(engine).events.append({ kind: "decision.link-refused", run: run.run, sameAs: res.sameAs }, now);
  }
  const onIssue = !target.startsWith("pr-");
  const blockOption = {
    id: BLOCK, label: "Block (park)", labelMsg: { key: "kit.decision.option.block.label" },
    effect: "the issue is parked in Blocked and its runs stop until you resume it", effectMsg: { key: "kit.decision.option.block.effect" },
  };
  const closeOption = onIssue ? {
    id: CLOSE, label: "Close issue as not planned", labelMsg: { key: "kit.decision.option.close.label" },
    effect: `the engine stops all work on #${issue}, closes its open PR with a closed note, deletes its branch and worktree, and closes the issue as not planned`,
    effectMsg: { key: "kit.decision.option.close.effect", vars: { issue } },
  } : null;
  const replyEffect = res.role === "verifier" ? "your answer (the note) is posted on the PR and the verifier runs again" : "your answer (the note) is posted on the issue and the worker goes on with it";
  const replyEffectMsg = { key: res.role === "verifier" ? "kit.decision.option.replyVerifier.effect" : "kit.decision.option.replyWorker.effect" };
  const replyOption = { id: REPLY, label: "None of these — Reply", labelMsg: { key: "kit.decision.option.replyNone.label" }, needsNote: true, effect: replyEffect, effectMsg: replyEffectMsg };
  // On an issue card the built-in `close` is the only close: a worker's own close option would only post a comment.
  const workerOptions = (res.options ?? []).filter((o) => !(onIssue && isCloseIssueOption(o, issue)));
  const removed = new Set((res.options ?? []).filter((o) => !workerOptions.includes(o)).map((o) => o.id));
  const options = workerOptions.length
    ? [
      ...workerOptions.map((o) => ({ id: o.id, label: o.label, effect: o.does, ...(o.pros?.length ? { pros: o.pros } : {}), ...(o.cons?.length ? { cons: o.cons } : {}), ...(o.subscribe ? { subscribe: { signal: o.subscribe.signal, target: o.subscribe.target ?? null } } : {}), ...(o.allows && res.role !== "verifier" ? { allows: { pattern: o.allows.pattern, run: o.allows.run } } : {}) })),
      replyOption,
      ...(onIssue && !workerOptions.some((o) => o.id === BLOCK) ? [blockOption] : []),
      ...(closeOption ? [closeOption] : []),
    ]
    : [
      { id: REPLY, label: "Reply", labelMsg: { key: "kit.decision.option.reply.label" }, needsNote: true, effect: replyEffect, effectMsg: replyEffectMsg },
      ...(closeOption ? [blockOption, closeOption] : []),
      {
        id: DROP, label: "Give up", labelMsg: { key: "kit.decision.option.giveUp.label" },
        effect: res.role === "verifier" ? "the PR is given up: its runs stop and it closes" : "the work is given up: its runs stop, its PR closes and the issue goes back to Triage",
        effectMsg: { key: res.role === "verifier" ? "kit.decision.option.giveUpVerifier.effect" : "kit.decision.option.giveUpWorker.effect" },
      },
    ];
  // What the publisher recorded when it set Blocked for this report. When Blocked was already there (an earlier,
  // unanswered card is open for the issue), this card carries on that card's record: it supersedes it.
  const published = run.delivery?.published ?? {};
  const earlier = openDecisions(engineState(engine)).find((d) => isAsk(d) && d.target === target)?.context ?? {};
  const priorState = published.priorState ?? earlier.priorState ?? null;
  const engineBlocked = published.engineBlocked === true || earlier.engineBlocked === true;
  const { decision, created } = requestDecision(engineState(engine), {
    kind: "ask", key: `ask:${run.run}`, target, ref: { issue, pr }, run: run.run, maintainerOnly: true,
    question: res.needs, options, context: { role: res.role, run: run.run, issue, pr, priorState, engineBlocked, head: res.head ?? null },
  }, now);
  // A recommendation of a removed close option moves to the built-in close; one of an option the card lacks is skipped.
  const recommended = removed.has(res.recommend) ? CLOSE : res.recommend;
  if (created && recommended && options.some((o) => o.id === recommended)) recommend(engineState(engine), decision.id, recommended, { why: res.recommendWhy?.trim() || `the ${res.role} recommends it`, by: res.role, now });
  return decision;
}

// route() calls it for every routed report of an implementer or planner: a needs-user opens its card; any other
// report on the issue means the worker went on, so the open cards of its earlier runs are dismissed (answering one
// later would wake a second turn on a question that is settled).
export function settleAsks(engine, run, res, now = engine.now()) {
  if (res.status === "needs-user") return openAsk(engine, run, res, now);
  const issue = run.ref?.issue ?? res.issue ?? null;
  const pr = run.ref?.pr ?? res.pr ?? null;
  if (!ASKERS.includes(res.role)) return null;
  // A verifier's new verdict settles the card on its PR (and only that: a verdict says nothing about an implementer's question).
  const target = res.role === "verifier" ? (pr ? `pr-${pr}` : null) : issue ? `issue-${issue}` : null;
  if (!target) return null;
  // Only a pass or fail replaces a verifier's hold (a `failed` report is no verdict), and only its own cards (not a merge card).
  if (res.role === "verifier" && !["pass", "fail"].includes(res.status)) return null;
  dismissDecisions(engineState(engine), (d) => isAsk(d) && d.target === target && d.run !== run.run && (res.role !== "verifier" || d.context?.role === "verifier"), "a newer report came on the issue", now);
  return null;
}

// When the asking turn started: the reference of the reply wake-up (stall-lift.mjs). A reply after it has already
// woken the worker, even when it is older than the card (the card opens when the engine routes the report).
const askedAt = (engine, d) => {
  const b = d.ref?.issue ? readBinding(engine.state, d.ref.issue) : null;
  const turn = [...(b?.history ?? [])].reverse().find((h) => h.what === "turn" && h.run === d.run);
  return turn?.at ?? (d.run ? readRun(engineState(engine), d.run)?.times?.started : null) ?? d.at;
};

// Dismisses the open cards whose issue is closed, or on which a maintainer has spoken since the asking turn started
// (the plain reply is the answer: it wakes the worker itself, so the card must not be answered a second time).
export function dismissAsks(engine, snap, now = engine.now()) {
  if (!snap) return [];
  const opts = signalOpts(engine.config);
  const replied = (d) => {
    const issue = snap.issues.find((i) => i.number === d.ref?.issue);
    const pr = d.ref?.pr ? snap.prs.find((p) => p.number === d.ref.pr) : null;
    const items = [...(issue?.items || []), ...(pr?.comments || []), ...(pr?.reviewItems || [])];
    const since = Date.parse(askedAt(engine, d));
    return items.some((i) => isSignalItem(i, opts) && Date.parse(i.at) > since);
  };
  const onPr = (d) => String(d.target).startsWith("pr-");
  // A grant proposal lives while its run does: a plain reply or a closed issue says nothing about it.
  const runOver = dismissDecisions(engineState(engine), (d) => {
    if (!isGrantCard(d)) return false;
    const run = readRun(engineState(engine), d.context.grant.run);
    return !run || isTerminal(run);
  }, "the run ended", now);
  const closed = dismissDecisions(engineState(engine), (d) => isAsk(d) && !isGrantCard(d) && !onPr(d) && !snap.issues.some((i) => i.number === d.ref?.issue), "the issue closed", now);
  // A card on a PR lives while the PR is open at the head it asked about. A plain comment does not answer it:
  // nothing else would run the verifier again or retry the merge.
  const prGone = dismissDecisions(engineState(engine), (d) => {
    if (!isAsk(d) || !onPr(d)) return false;
    const pr = snap.prs.find((p) => p.number === d.ref?.pr);
    return !pr || Boolean(d.context?.head && pr.headRefOid && pr.headRefOid !== d.context.head);
  }, "the PR closed or its head moved", now);
  const spoke = dismissDecisions(engineState(engine), (d) => isAsk(d) && !onPr(d) && !isStageCard(d) && !isHandbackCard(d) && !isEpicExitCard(d) && !isGrantCard(d) && !isDuplicateCard(d) && replied(d), "the maintainer replied on GitHub", now);
  return [...runOver, ...closed, ...prGone, ...spoke, ...dismissHandbackCards(engine, snap, now)];
}

const wording = (d, o) => {
  const by = d.answer.by || "the maintainer";
  const note = d.answer.note ? `\n\n> ${String(d.answer.note).trim().replace(/\n/g, "\n> ")}` : "";
  const waits = o.subscribe ? ` The work waits on ${subscriptionText(o.subscribe)}.` : "";
  return `${marker("decision")}\nMaintainer decision ${d.id} (by ${by}): ${o.label}${o.effect ? ` — ${o.effect}` : ""}.${waits}${note}\n`;
};

const answerText = (d, o) => `The maintainer answered your question (decision ${d.id}): ${o.label}${d.answer.note ? `. Their note: ${d.answer.note}` : ""}. Read the decision comment on GitHub and continue from there.`;

// Whether the Blocked on this issue is still the one the engine set for the card: the publisher recorded it (the
// comment may have failed), and no blocker note a person wrote came after the card opened.
const engineBlocked = (d, items) =>
  d.context?.engineBlocked === true &&
  !items.some((c) => MANUAL_BLOCKED.test(c.body || "") && !ENGINE_BLOCKED.test(c.body || "") && Date.parse(c.at) > Date.parse(d.at));

// A stand-alone PR the engine refused at head H and set Blocked, which a maintainer then updated and approved at another
// head: the card was dismissed because the head moved, so nobody lifts the label. The engine lifts its own Blocked only
// with its marker on the card, no person's blocker note since, and the approval on a head other than H. A Blocked a
// person set stays. Idempotent (it acts only while the label stands); a failure waits for the next tick.
async function liftStaleBlocked(engine, snap) {
  if (!snap) return;
  // Only the newest merge card of each PR counts: an open one (a refusal of the new head) or one already lifted ends it.
  const newest = new Map();
  for (const x of allDecisions(engineState(engine)).filter((y) => isAsk(y) && String(y.target).startsWith("pr-") && y.context?.role === "merge" && y.context?.engineBlocked === true)) {
    const cur = newest.get(x.ref?.pr);
    if (!cur || String(x.at) > String(cur.at)) newest.set(x.ref?.pr, x);
  }
  for (const d of newest.values()) {
    if (d.status !== "dismissed" || d.context.lifted === true) continue;
    const pr = snap.prs.find((p) => p.number === d.ref?.pr);
    if (!pr || !d.context.head || !pr.headRefOid || pr.headRefOid === d.context.head) continue;
    if (!(pr.labels || []).some((l) => (l.name ?? l) === "Blocked")) continue;
    if (issueNumberOf(pr, engine.config) || approvalOf(pr, engine.config)?.sha !== pr.headRefOid) continue;
    try {
      const gh = await mergerOf(engine);
      if (!engineBlocked(d, gh.issueItems(pr.number))) continue;
      gh.setState(pr.number, STATES, "PendingReview"); // lifecycle: ask-restore
      markLifted(engineState(engine), d.id);
    } catch (e) {
      ignore("a label lift that failed is tried again by the next tick", e);
    }
  }
}

// Whether the answer to card `d` wakes a bound implementer: the card's own (an implementer card) or a linked one. A
// verifier that shares the card waits for that implementer's handover instead of running now.
const implementerWoken = (d, engine) => {
  const ctx = d.context ?? {};
  const issue = ctx.issue ?? d.ref?.issue ?? null;
  if (ctx.role === "implementer" && issue && readBinding(engine.state, issue)) return true;
  return (ctx.linked ?? []).some((l) => l.role === "implementer" && l.issue && readBinding(engine.state, l.issue));
};

// The runs linked to an answered card (a worker that asked the same question with `sameAs`) get the one answer too: the
// card's comment is theirs. Per linked run, two recorded steps: `unblock:<run>` lifts the Blocked the engine set for a
// linked implementer's report, `wake:<run>` wakes a bound implementer or queues a verifier that no implementer precedes.
function unblockLinked(engine, gh, l) {
  const i = l.issue ? gh.json("api", `repos/{owner}/{repo}/issues/${l.issue}`) : null;
  const blocked = (i?.labels || []).some((x) => (x.name ?? x) === "Blocked");
  const paused = pausedWork(engine.store ?? null).some((p) => p.issue === l.issue);
  if (i?.state !== "open" || !blocked || paused || !engineBlocked({ context: l, at: l.at }, gh.issueItems(l.issue))) return;
  const prior = STATES.includes(l.priorState) && l.priorState !== "Blocked" ? l.priorState : null;
  gh.setState(l.issue, STATES, prior ?? engine.config?.board?.unblockTo ?? "Ready"); // lifecycle: ask-restore
}

// The issue of an implementer linked to a PR card: giving up the card gives up its work too, since no card of its own is open.
const linkedIssue = (ctx) => (ctx.linked ?? []).find((l) => l.role === "implementer" && l.issue)?.issue ?? null;

const waitWhy =(d, o) => `decision ${d.id}: ${o.label}${d.answer.note ? `; note: ${d.answer.note}` : ""}`;

// An option with `subscribe` puts the same wait on each linked run, as it does on the card's own run: a linked
// implementer's binding, a linked verifier's run. So no linked run goes on while the wait holds. Once per decision.
function waitLinked(engine, d, o, l, now) {
  const wait = { signal: o.subscribe.signal, target: o.subscribe.target ?? null };
  if (l.role === "implementer") {
    if (l.issue && readBinding(engine.state, l.issue) && !readBinding(engine.state, l.issue).history?.some((h) => h.what === "wait" && h.decision === d.id)) setWait(engine.state, l.issue, { ...wait, by: "maintainer", decision: d.id, why: waitWhy(d, o) }, now);
    return;
  }
  if (!readRun(engineState(engine), l.run)) return;
  updateRun(engineState(engine), l.run, (cur) => (cur.waitDecisions?.includes(d.id) ? null : {
    wait: { ...wait, since: new Date(now).toISOString(), by: "maintainer", decision: d.id, head: cur.targetHead ?? null, why: waitWhy(d, o) },
    waitDecisions: [...(cur.waitDecisions ?? []), d.id],
  }), now);
}

function wakeLinked(engine, d, l, { o, text }, now) {
  if (o.subscribe) return waitLinked(engine, d, o, l, now);
  if (l.role === "implementer") {
    if (l.issue && readBinding(engine.state, l.issue)) postEvent(engine.state, l.issue, { key: `decision:${d.id}`, kind: l.pr ? "revise" : "implement", source: "maintainer", pr: l.pr, text }, now);
    return;
  }
  if (d.context?.role !== "verifier") queueVerifier(engine, d, { issue: l.issue, pr: l.pr }, now);
}

function answerLinked(engine, gh, d, done, answer) {
  const now = engine.now();
  for (const l of d.context?.linked ?? []) {
    if (l.role === "implementer" && !done.has(`unblock:${l.run}`)) {
      unblockLinked(engine, gh, l);
      markStep(engineState(engine), d.id, `unblock:${l.run}`, now);
    }
    if (done.has(`wake:${l.run}`)) continue;
    wakeLinked(engine, d, l, answer, now);
    markStep(engineState(engine), d.id, `wake:${l.run}`, now);
  }
}

// One verifier job for the answer, unless the answer wakes an implementer: that handover starts the verifier.
function queueVerifier(engine, d, { issue, pr }, now) {
  if (implementerWoken(d, engine)) return;
  enqueueJobs(engine.dir, [{ role: "verifier", issue, pr, cause: `decision:${d.id}` }], now);
}

function applyDuplicateReply(engine, d, done, issue, now) {
  const st = engineState(engine);
  if (!done.has("waive")) {
    const matchId = d.context?.match?.id ?? d.context?.match ?? null;
    if (issue && matchId) recordDuplicateWaiver(st, issue, matchId, { by: d.answer.by || "maintainer", decision: d.id, now });
    markStep(st, d.id, "waive", now);
  }
  markApplied(st, d.id, REPLY, now);
}

// Carries out the answers. Returns the jobs to start (a planner woken by an answer).
export async function askStep(engine, snap) {
  if (engine.dryRun) return [];
  const jobs = [];
  dismissAsks(engine, snap);
  await liftStaleBlocked(engine, snap);
  for (const d of allDecisions(engineState(engine)).filter((x) => isAsk(x) && x.status === "answered")) {
    const now = engine.now();
    // Checked here too, not only by applyDecision in route(): a tick whose route step failed still runs this step.
    // On a verifier-loop card only Approve anyway is the maintainer's: the supervisor may answer Rework and Hold.
    if (!authorizedMaintainer(engine, d.answer) && !(isVerifierLoopCard(d) && d.answer.option !== "approve")) {
      reopenDecision(engineState(engine), d.id, "rejected-unauthorized", now);
      continue;
    }
    const o = d.options.find((x) => x.id === d.answer.option);
    if (!o) {
      markApplied(engineState(engine), d.id, "ignored", now);
      continue;
    }
    const done = new Set(d.answer.steps ?? []);
    const ctx = d.context ?? {};
    const issue = ctx.issue ?? d.ref?.issue ?? null;
    const pr = ctx.pr ?? d.ref?.pr ?? null;
    const onPr = String(d.target).startsWith("pr-");
    const where = onPr ? pr : issue;
    try {
      if (isGrantCard(d)) {
        // The supervisor's proposal of a command for one run: no GitHub comment and no worker wakes; the answer binds the grant.
        applyProposedGrant(engine, d, now);
        markApplied(engineState(engine), d.id, o.id, now);
        continue;
      }
      const gh = await mergerOf(engine);
      if (ctx.stage) {
        await applyStageAnswer(engine, snap, gh, d, o, now);
        continue;
      }
      if (isVerifierLoopCard(d)) {
        await applyVerifierLoopAnswer(engine, gh, d, o, now);
        continue;
      }
      if (isHandbackCard(d)) {
        await applyHandbackAnswer(engine, gh, d, o, now);
        continue;
      }
      if (isEpicExitCard(d)) {
        // Close: the tracker close path (completed, state cleared); an issue already closed is skipped, so a retry is safe.
        // Keep: nothing changes. Neither lifts Blocked or wakes a worker.
        if (o.id === "close-epic") {
          finishTracker(gh, issue, { force: true, isClosed: readableIsClosed(gh) });
          // An item reopened or added since the card opened, or an unreadable item: nothing closed, so ask again.
          if (gh.json("api", `repos/{owner}/{repo}/issues/${issue}`)?.state === "open") {
            reopenDecision(engineState(engine), d.id, "the epic did not close: an item is not closed", now);
            continue;
          }
        } else if (!gh.issueItems(issue).some((c) => (c.body || "").includes(EPIC_EXIT_ANSWERED))) {
          gh.comment(issue, `${EPIC_EXIT_ANSWERED}\nThe maintainer kept this epic open. The engine opens no new card for it.`);
        }
        markApplied(engineState(engine), d.id, o.id, now);
        continue;
      }
      if (!done.has("comment")) {
        // A comment posted before a crash is found again, never posted twice.
        const posted = gh.issueItems(where).some((c) => (c.body || "").includes(`Maintainer decision ${d.id} `) && /^\s*<!--\s*apm:decision\s*-->/.test(c.body || ""));
        if (!posted) gh.comment(where, wording(d, o));
        markStep(engineState(engine), d.id, "comment", now);
      }
      if (o.id === DROP) {
        if (!done.has("drop")) {
          requestDrop(engine.state, { issue: ctx.role === "verifier" || ctx.role === OUTSIDE_ROLE ? linkedIssue(ctx) : issue, pr, by: d.answer.by || "maintainer", decision: d.id, reason: d.answer.note || d.question }, now);
          markStep(engine.dir, d.id, "drop", now);
        }
        markApplied(engineState(engine), d.id, DROP, now);
        continue;
      }
      if (ctx.role === OUTSIDE_ROLE) {
        // The maintainer takes the branch: the comment is the record; no label changes and no worker wakes.
        markApplied(engineState(engine), d.id, o.id, now);
        continue;
      }
      if (o.id === CLOSE && !onPr && issue) {
        // The engine's own close path (work.mjs close): stops runs and queued jobs, closes the PR and the issue as not
        // planned. Nothing is lifted and no worker wakes.
        if (!done.has("close")) {
          requestWork(engine.dir, { action: "close", issue, by: d.answer.by || "maintainer", reason: d.answer.note || d.question }, now);
          markStep(engineState(engine), d.id, "close", now);
        }
        markApplied(engineState(engine), d.id, CLOSE, now);
        continue;
      }
      if (o.id === BLOCK) {
        if (!done.has("block")) {
          requestWork(engine.dir, { action: "pause", issue, by: d.answer.by || "maintainer", reason: d.answer.note || d.question }, now);
          markStep(engineState(engine), d.id, "block", now);
        }
        markApplied(engineState(engine), d.id, BLOCK, now);
        continue;
      }
      if (isDuplicateCard(d) && o.id === REPLY) {
        applyDuplicateReply(engine, d, done, issue, now);
        continue;
      }
      if ((o.id === RETRY || o.id === REPLY) && ctx.role === "merge" && !done.has("retry")) {
        // The refused record of this head goes: the next tick tries the merge again (a head that moved already cleared it).
        editMerge(engine.state, pr, (r) => (r?.state === "refused" && r.head === ctx.head ? null : r));
        markStep(engine.dir, d.id, "retry", now);
      }
      if (!done.has("unblock")) {
        const i = gh.json("api", `repos/{owner}/{repo}/issues/${where}`);
        const blocked = (i?.labels || []).some((l) => (l.name ?? l) === "Blocked");
        const paused = pausedWork(engine.store ?? null).some((p) => p.issue === issue);
        // A card for a Blocked nobody recorded (blocked.mjs) lifts it on any answer: the maintainer chose to.
        if (i?.state === "open" && blocked && !paused && (ctx.unexplained === true || engineBlocked(d, gh.issueItems(where)))) {
          const prior = STATES.includes(ctx.priorState) && ctx.priorState !== "Blocked" ? ctx.priorState : null;
          gh.setState(where, STATES, prior ?? (onPr ? "PendingReview" : engine.config?.board?.unblockTo ?? "Ready")); // lifecycle: ask-restore
        }
        markStep(engineState(engine), d.id, "unblock", now);
      }
      if (o.subscribe && (ctx.role === "planner" || ctx.role === "verifier") && d.run && readRun(engineState(engine), d.run)) {
        // A planner's or verifier's option names a wait: it goes on the asking run (waits.mjs starts the role again when the
        // signal holds), and no planner or verifier is started now. The run remembers the decision, so a retry registers
        // nothing twice, even after the wait fired.
        if (!done.has("subscribe")) {
          updateRun(engineState(engine), d.run, (cur) => (cur.waitDecisions?.includes(d.id) ? null : {
            wait: { signal: o.subscribe.signal, target: o.subscribe.target ?? null, since: new Date(now).toISOString(), by: "maintainer", decision: d.id, head: cur.targetHead ?? null, why: `decision ${d.id}: ${o.label}${d.answer.note ? `; note: ${d.answer.note}` : ""}` },
            waitDecisions: [...(cur.waitDecisions ?? []), d.id],
          }), now);
          markStep(engineState(engine), d.id, "subscribe", now);
          markStep(engineState(engine), d.id, "wake", now);
        }
      } else if (o.subscribe && ctx.role === "implementer" && readBinding(engine.state, issue)) {
        // The option names a wait: register it instead of waking the implementer (a maintainer event would clear it at
        // once). waitStep resumes the implementer when the signal holds. The wait's history entry names the decision, so
        // a retry after a crash between setWait and the mark does not register it again (the first may even have
        // resumed already); the wake step is marked with it, so the implementer is never woken on top of the wait.
        if (!done.has("subscribe")) {
          if (!readBinding(engine.state, issue)?.history?.some((h) => h.what === "wait" && h.decision === d.id)) {
            setWait(engine.state, issue, { signal: o.subscribe.signal, target: o.subscribe.target, by: "maintainer", decision: d.id, why: `decision ${d.id}: ${o.label}${d.answer.note ? `; note: ${d.answer.note}` : ""}` }, now);
          }
          markStep(engineState(engine), d.id, "subscribe", now);
          markStep(engineState(engine), d.id, "wake", now);
        }
      } else if (!done.has("wake")) {
        // Queued here, not returned: the job is on disk before the step is marked done (the queue keys it, so fill adds none twice).
        // A verifier waits for the implementer when the answer wakes one (its own or a linked one): the handover starts it.
        if (ctx.role === "verifier") queueVerifier(engine, d, { issue, pr }, now);
        else if (ctx.role === "merge") { /* the answer is on the PR; nothing is woken */ } else if (readBinding(engine.state, issue)) {
          postEvent(engine.state, issue, { key: `decision:${d.id}`, kind: pr ? "revise" : "implement", source: "maintainer", pr, text: answerText(d, o) }, now);
        } else if (ctx.role === "planner") jobs.push({ role: "planner", issue, phase: "plan", cause: `decision:${d.id}` });
        markStep(engineState(engine), d.id, "wake", now);
      }
      // The runs linked to this card (a worker that asked the same question, sameAs) get the one answer too: the same
      // comment is theirs. A subscribe option waits for the card's own role only.
      answerLinked(engine, gh, d, done, { o, text: answerText(d, o) });
      markApplied(engineState(engine), d.id, o.id, now);
    } catch (e) {
      // The steps done stay recorded; the rest is tried again next tick.
      engineState(engine).events.append({ kind: "decision.apply-error", id: d.id, error: firstLine(e) }, now);
      // A privacy refusal never passes on a retry: the card goes back to open with the category, so the maintainer writes the note again.
      if (e.code === "PRIVATE_CONTENT") reopenDecision(engineState(engine), d.id, `privacy check refused the note (${(e.kinds ?? []).join(", ")}); answer again with a changed note`, now);
    }
  }
  return jobs;
}
