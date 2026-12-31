// A PR outside APM (its branch is outside branchPrefix) that a maintainer handed back to APM (PendingReview on the PR or
// on the one open issue it closes, or approved) and that cannot go on: it conflicts with the default branch, its
// checks are red, or the verifier failed its head. Nobody is bound to such a branch and the engine never pushes to it, so without this step it sits
// silent. The engine opens one maintainer-only ask card per (PR, head, cause) (spec: workflow/spec/merge.md).
import { shortSha } from "../../../shared/helpers.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { hasManualLabel } from "../protocol.mjs";
import { verdictInfoFor } from "../verdict.mjs";
import { allDecisions, dismissDecisions, openDecisions, requestDecision } from "./decisions.mjs";
import { prLink } from "./link.mjs";
import { approvalOf, issueNumberOf } from "./merge.mjs";
import { runtimeGates } from "./admit.mjs";
import { ciState } from "./snapshot.mjs";
import { engineState } from "./state/index.mjs";

const short = (sha) => shortSha(sha, 12);
export const OUTSIDE_ROLE = "outside-pr";
export const outsideKey = (pr, cause) => `ask:outside:pr-${pr.number}@${short(pr.headRefOid)}:${cause}`;
const isOutsideCard = (d) => d.kind === "ask" && d.context?.role === OUTSIDE_ROLE;

// "conflict", "ci-red" or "verifier-fail" (in that order: GitHub runs no CI on a conflicting PR, and red checks block
// the PR before the verdict does) when the PR is an open, non-draft, non-Manual outside-APM PR in PendingReview or
// approved and blocked that way; else null. The open issue the PR closes
// (link.mjs) counts for PendingReview and Manual. held: the runtime holds (admit.mjs), which silence the PR.
export function outsideBlock(pr, snap, config, held = [], partialKeeps = false) {
  if (!pr || pr.isDraft || !pr.headRefOid || issueNumberOf(pr, config)) return null;
  const link = prLink(pr, snap, config);
  const linked = link?.via === "closes" ? (snap?.issues || []).find((i) => i.number === link.issue) ?? null : null;
  if (hasManualLabel(pr) || (linked && hasManualLabel(linked))) return null;
  if (held.some((h) => (h.pr && h.pr === pr.number) || (linked && h.issue === linked.number))) return null;
  if (!labelNames(pr).includes("PendingReview") && !labelNames(linked).includes("PendingReview") && !approvalOf(pr, config)) return null;
  return causeOf(pr, config, partialKeeps);
}

// partialKeeps: the snapshot cut this PR's comments and none of them judges the head. The PR may still carry the fail
// that the cut hid, so the cause stays "verifier-fail" to keep an open card; the step opens no new card for it.
const causeOf = (pr, config, partialKeeps) => {
  if (pr.mergeable === "CONFLICTING") return "conflict";
  if (ciState(pr) === "red") return "ci-red";
  if (verifierFail(pr, config)) return "verifier-fail";
  const unjudged = pr.complete === false && !verdictInfoFor(pr.comments ?? [], pr.headRefOid, config);
  return partialKeeps && unjudged ? "verifier-fail" : null;
};

// The question of a card, as text and as catalog message: { question, questionMsg, run }.
function questionOf(cause, pr, link, config) {
  const title = pr.title ? `PR #${pr.number} "${pr.title}"` : `PR #${pr.number}`;
  const head = shortSha(pr.headRefOid);
  const outsideApm = "It is outside APM, so nobody updates it for you.";
  if (cause === "conflict") {
    return { question: `${title} (branch ${pr.headRefName}) has a merge conflict with its base branch. ${outsideApm}`, questionMsg: { key: "kit.decision.outside.conflict.question", vars: { title, branch: pr.headRefName } } };
  }
  if (cause === "ci-red") {
    return { question: `${title} (branch ${pr.headRefName}) has failing checks on head ${head}. ${outsideApm}`, questionMsg: { key: "kit.decision.outside.ciRed.question", vars: { title, branch: pr.headRefName, head } } };
  }
  const fail = verifierFail(pr, config);
  const issue = link?.via === "closes" ? link.issue : null;
  const vars = { title, branch: pr.headRefName, base: pr.baseRefName ?? "the default branch", head, run: fail?.run ?? "unknown", summary: fail?.summary ?? "no summary", ...(issue ? { issue } : {}) };
  const closes = issue ? ` It closes #${issue}.` : "";
  return {
    question: `${title} (branch ${vars.branch}, base ${vars.base}) failed verification on head ${head} (verifier run ${vars.run}: ${vars.summary}).${closes} It is outside APM, so nobody fixes it for you.`,
    questionMsg: { key: issue ? "kit.decision.outside.verifierFailLinked.question" : "kit.decision.outside.verifierFail.question", vars },
    run: fail?.run ?? null,
  };
}

// The verifier's report that failed exactly the current head (null for any other verdict or head).
const verifierFail = (pr, config) => {
  const info = verdictInfoFor(pr.comments ?? [], pr.headRefOid, config);
  return info?.status === "fail" ? info : null;
};

// The step: opens the missing cards, dismisses the open ones whose block is gone (a head that moved or a closed PR is
// dismissAsks' job). Returns the ids opened.
export function outsideBlockedStep(engine, snap, now = engine.now()) {
  if (engine.dryRun || !snap) return [];
  const st = engineState(engine);
  const held = engine.store ? runtimeGates(engine.store).held : [];
  const blocked = (snap.prs || []).map((pr) => ({ pr, cause: outsideBlock(pr, snap, engine.config, held, true) })).filter((x) => x.cause);
  const live = new Set(blocked.map(({ pr, cause }) => outsideKey(pr, cause)));
  dismissDecisions(st, (d) => isOutsideCard(d) && !live.has(d.key), "the PR is no longer blocked outside APM", now);
  const all = allDecisions(st);
  const opened = [];
  for (const { pr, cause } of blocked) {
    const key = outsideKey(pr, cause);
    if (cause === "verifier-fail" && !verifierFail(pr, engine.config)) continue; // kept only, never opened (partial comments)
    // An answered card (even `ack`) is not asked again for the same head and cause; a dismissed or superseded one is,
    // when the block comes back on that head (a flapping `mergeable`, a re-run of the checks, a lifted hold).
    if (all.some((d) => d.key === key && ["answered", "applied"].includes(d.status) && !(d.status === "applied" && d.answer?.applied?.what === "rejected-unauthorized"))) continue;
    // A refused merge or a verifier's question already asks about this PR; a new card would supersede it.
    if (openDecisions(st).some((d) => d.kind === "ask" && d.target === `pr-${pr.number}` && !isOutsideCard(d))) continue;
    const link = prLink(pr, snap, engine.config);
    const { question, questionMsg, run } = questionOf(cause, pr, link, engine.config);
    const { decision, created } = requestDecision(st, {
      kind: "ask", key, target: `pr-${pr.number}`, ref: { issue: link?.via === "closes" ? link.issue : null, pr: pr.number }, maintainerOnly: true,
      title: pr.title ?? null,
      question, questionMsg,
      options: [
        {
          id: "ack", label: "I'll update the branch", labelMsg: { key: "kit.decision.outside.ack.label" },
          effect: `nothing changes on GitHub; APM stops asking about this head`,
          effectMsg: { key: "kit.decision.outside.ack.effect" },
        },
        {
          id: "drop", label: "Close the PR", labelMsg: { key: "kit.decision.outside.drop.label" },
          effect: `closes PR #${pr.number} and keeps its branch${link?.via === "closes" ? `; #${link.issue} is left as it is` : ""}`,
          effectMsg: link?.via === "closes"
            ? { key: "kit.decision.outside.dropLinked.effect", vars: { pr: pr.number, issue: link.issue } }
            : { key: "kit.decision.outside.drop.effect", vars: { pr: pr.number } },
        },
      ],
      context: { role: OUTSIDE_ROLE, pr: pr.number, issue: null, head: pr.headRefOid, cause, ...(run ? { run } : {}) },
    }, now);
    if (created) opened.push(decision.id);
  }
  return opened;
}
