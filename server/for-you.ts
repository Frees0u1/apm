// The For you model of one repository (docs/design.md section 9, `apm.for-you`): the board's PR list joined with the
// engine's live inbox and runs parts and its implementer and review records, classified by the shared classifier
// (shared/for-you.mjs) that `apm-flow status` also uses. Pure: server/apm.ts reads the sources and keeps the PR list.
import { classifyForYou, type ForYouBindingLike, type ForYouInput, type ForYouPrInput, type ForYouReviewLike } from "../shared/for-you.mjs";
import { forYouSchema, type ForYou, type Panel } from "../shared/panel.ts";
import type { Pr } from "../shared/contracts.ts";

// The engine records the classifier reads per PR: the implementer bindings by issue, the review records by PR.
export type ForYouRecords = {
  bindings: ReadonlyMap<number, ForYouBindingLike>;
  reviews: ReadonlyMap<number, ForYouReviewLike>;
};
type InboxPart = Partial<Pick<Panel, "followUps" | "decisions" | "permissions" | "noVerdict" | "mergeQueue" | "supervisorMode" | "supervisorInbox">> | null;
type RunsPart = Partial<Pick<Panel, "runs" | "queued">> | null;

// The placement input of one board PR. The approval is the PR's own fact (`approved`), not its column: live engine work
// moves an approved PR out of the merge column, and the PR must go back there when that work ends. `managed` and the
// state follow the client's live reconciliation (client/format.ts reconcileReviews).
export function forYouPr(p: Pr): ForYouPrInput {
  const states = p.state ? [p.state] : [];
  return {
    repo: p.repo,
    pr: p.number,
    title: p.title,
    headSha: p.headSha,
    isDraft: p.draft,
    states,
    blocked: p.blocked,
    manual: p.manual,
    managed: !p.manual && (states.length > 0 || p.issues.length > 0 || p.verdict !== null),
    checks: p.checks,
    conflicting: p.conflicting,
    verdict: p.verdict,
    approved: p.approved,
    changesRequested: p.changes,
    issues: p.issues,
    updatedAt: p.updatedAt,
    mine: p.mine,
  };
}

export function forYouInput(prs: readonly Pr[], inbox: InboxPart, runs: RunsPart, records: ForYouRecords): ForYouInput {
  return {
    prs: prs.map(forYouPr),
    decisions: inbox?.decisions ?? [],
    permissions: inbox?.permissions ?? [],
    noVerdict: inbox?.noVerdict ?? [],
    mergeQueue: inbox?.mergeQueue ?? null,
    runs: runs?.runs ?? [],
    queued: runs?.queued ?? [],
    bindings: records.bindings,
    reviews: records.reviews,
    supervisorMode: inbox?.supervisorMode ?? null,
    supervisorInbox: inbox?.supervisorInbox ?? null,
    followUps: inbox?.followUps ?? [],
  };
}

// The model, checked against the shared schema before any push.
export function forYouOf(prs: readonly Pr[], inbox: InboxPart, runs: RunsPart, records: ForYouRecords): ForYou {
  // The follow-up rows ride along for the list; the classifier reads them for the Needs you cards.
  return forYouSchema.parse({ ...classifyForYou(forYouInput(prs, inbox, runs, records)), followUps: inbox?.followUps ?? [] });
}
