// A PR outside APM (its branch is outside branchPrefix) that a maintainer handed back to APM (PendingReview on the PR or
// on the one open issue it closes, or approved) and that cannot go on: it conflicts with the default branch, or its
// checks are red. Nobody is bound to such a branch and the engine never pushes to it, so without this step it sits
// silent. The engine opens one maintainer-only ask card per (PR, head, cause) (spec: workflow/spec/merge.md).
import { shortSha } from "../../../shared/helpers.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { hasManualLabel } from "../protocol.mjs";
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

// "conflict" or "ci-red" (a conflict wins: GitHub runs no CI on a conflicting PR) when the PR is an open, non-draft,
// non-Manual outside-APM PR in PendingReview or approved and blocked that way; else null. The open issue the PR closes
// (link.mjs) counts for PendingReview and Manual. held: the runtime holds (admit.mjs), which silence the PR.
export function outsideBlock(pr, snap, config, held = []) {
  if (!pr || pr.isDraft || !pr.headRefOid || issueNumberOf(pr, config)) return null;
  const link = prLink(pr, snap, config);
  const linked = link?.via === "closes" ? (snap?.issues || []).find((i) => i.number === link.issue) ?? null : null;
  if (hasManualLabel(pr) || (linked && hasManualLabel(linked))) return null;
  if (held.some((h) => (h.pr && h.pr === pr.number) || (linked && h.issue === linked.number))) return null;
  if (!labelNames(pr).includes("PendingReview") && !labelNames(linked).includes("PendingReview") && !approvalOf(pr, config)) return null;
  if (pr.mergeable === "CONFLICTING") return "conflict";
  return ciState(pr) === "red" ? "ci-red" : null;
}

// The step: opens the missing cards, dismisses the open ones whose block is gone (a head that moved or a closed PR is
// dismissAsks' job). Returns the ids opened.
export function outsideBlockedStep(engine, snap, now = engine.now()) {
  if (engine.dryRun || !snap) return [];
  const st = engineState(engine);
  const held = engine.store ? runtimeGates(engine.store).held : [];
  const blocked = (snap.prs || []).map((pr) => ({ pr, cause: outsideBlock(pr, snap, engine.config, held) })).filter((x) => x.cause);
  const live = new Set(blocked.map(({ pr, cause }) => outsideKey(pr, cause)));
  dismissDecisions(st, (d) => isOutsideCard(d) && !live.has(d.key), "the PR is no longer blocked outside APM", now);
  const all = allDecisions(st);
  const opened = [];
  for (const { pr, cause } of blocked) {
    const key = outsideKey(pr, cause);
    // An answered card (even `ack`) is not asked again for the same head and cause; a dismissed or superseded one is,
    // when the block comes back on that head (a flapping `mergeable`, a re-run of the checks, a lifted hold).
    if (all.some((d) => d.key === key && ["answered", "applied"].includes(d.status) && !(d.status === "applied" && d.answer?.applied?.what === "rejected-unauthorized"))) continue;
    // A refused merge or a verifier's question already asks about this PR; a new card would supersede it.
    if (openDecisions(st).some((d) => d.kind === "ask" && d.target === `pr-${pr.number}` && !isOutsideCard(d))) continue;
    const link = prLink(pr, snap, engine.config);
    const head = shortSha(pr.headRefOid);
    const what = cause === "conflict" ? "has a merge conflict with its base branch" : `has failing checks on head ${head}`;
    const title = pr.title ? `PR #${pr.number} "${pr.title}"` : `PR #${pr.number}`;
    const { decision, created } = requestDecision(st, {
      kind: "ask", key, target: `pr-${pr.number}`, ref: { issue: link?.via === "closes" ? link.issue : null, pr: pr.number }, maintainerOnly: true,
      title: pr.title ?? null,
      question: `${title} (branch ${pr.headRefName}) ${what}. It is outside APM, so nobody updates it for you.`,
      questionMsg: cause === "conflict"
        ? { key: "kit.decision.outside.conflict.question", vars: { title, branch: pr.headRefName } }
        : { key: "kit.decision.outside.ciRed.question", vars: { title, branch: pr.headRefName, head } },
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
      context: { role: OUTSIDE_ROLE, pr: pr.number, issue: null, head: pr.headRefOid, cause },
    }, now);
    if (created) opened.push(decision.id);
  }
  return opened;
}
