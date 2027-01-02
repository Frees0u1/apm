// The For you model of one repository (docs/design.md section 9, `apm.for-you`): the board's PR list joined with the
// engine's live inbox and runs parts and its implementer and review records, classified by the shared classifier
// (shared/for-you.mjs) that `apm-flow status` also uses. Pure: server/apm.ts reads the sources and keeps the PR list.
import { classifyForYou, type ForYouBindingLike, type ForYouInput, type ForYouPrInput, type ForYouReviewLike } from "../shared/for-you.mjs";
import { forYouSchema, type ForYou, type FollowUpRow, type ForYouItem, type InFlightMerge, type Panel } from "../shared/panel.ts";
import type { Pr } from "../shared/contracts.ts";
import { boardPrManaged } from "../shared/review-placement.mjs";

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
    managed: boardPrManaged({ ...p, states }),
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
    excludeMachineDecisions: true,
  };
}

type Obj = Record<string, unknown>;
const without = (o: object, keys: readonly string[]): Obj => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

// The merge facts of an In flight row without the null ones; a moving stage shows its step, so it sends no reason or clearing.
const MOVING = new Set(["merging", "syncing", "next"]);
function compactMerge(stage: string, m: InFlightMerge | null): InFlightMerge | null {
  if (!m) return null;
  const moving = MOVING.has(stage);
  const out = Object.fromEntries(Object.entries(m).filter(([k, v]) => v !== null && v !== undefined && !(moving && (k === "why" || k === "clears"))));
  return Object.keys(out).length ? (out as InFlightMerge) : null;
}

// A follow-up row without its null fields and without the report fields no view reads (`run`, `error`, `v`, each empty list
// and a null action). Only the newest report stays, chosen by `at` and not by position, with all its v2 parts: the list and
// Needs you read the latest report, and the report view loads the history with `apm.follow-up.reports`.
function compactFollowUp(f: FollowUpRow): Obj {
  const { reports, ...rest } = f;
  const row = Object.fromEntries(Object.entries(rest).filter(([k, v]) => v !== null && !(k === "scheduleOn" && v === false)));
  const newest = reports.reduce<FollowUpRow["reports"][number] | null>((best, r) => (best === null || Date.parse(r.at) > Date.parse(best.at) ? r : best), null);
  return {
    ...row,
    reports: (newest ? [newest] : []).map((r) => ({
      at: r.at, status: r.status, summary: r.summary, ...(r.v ? { v: r.v } : {}),
      ...(r.needsYou.length ? { needsYou: r.needsYou } : {}), ...(r.items.length ? { items: r.items } : {}), ...(r.metrics.length ? { metrics: r.metrics } : {}),
      ...(r.changes.length ? { changes: r.changes } : {}), ...(r.action !== null ? { action: r.action } : {}),
      ...(r.details ? { hasDetails: true } : {}),
    })),
  };
}

function compactItem(it: ForYouItem): Obj {
  switch (it.kind) {
    case "permission": return { ...it, ask: { ...it.ask, ...(it.ask.question ? { question: without(it.ask.question, ["input"]) } : {}) } };
    case "decision": return { ...it, decision: without(it.decision, ["notifySupervisor", "notifyOverseer"]) };
    case "pr": return without(it, ["hold", "code", "draft", "updatedAt"]);
    case "mergeHold": {
      const { pr, issue, head, approvedHead, stage, why, needsYou } = it.entry;
      return { ...it, entry: { pr, ...(issue == null ? {} : { issue }), head, ...(approvedHead == null ? {} : { approvedHead }), stage, why, needsYou } };
    }
    case "followUp": return { ...it, report: { at: it.report.at, status: it.report.status, ...(it.report.action !== null ? { action: it.report.action } : {}) } };
  }
}

// The model of a compact `apm.for-you` event: what the views read (client/NeedsYou.tsx, client/InFlight.tsx, the Recently
// merged and follow-up lists), with each empty list and null fact left out. The schema in shared/panel.ts defaults every field
// this leaves out.
export function compactForYou(m: ForYou): Obj {
  const { needsYou, inFlight, followUps, recentlyMerged } = m;
  const inFlightIssues = m.inFlightIssues?.map(({ issue, stage, title, agentId }) => ({
    issue, stage, ...(title != null ? { title } : {}), ...(agentId != null ? { agentId } : {}),
  }));
  const handled = (needsYou.handled ?? []).map((h) => without(h, ["ref", "pr", "head"]));
  return {
    needsYou: { items: needsYou.items.map(compactItem), ...(handled.length ? { handled } : {}), counts: needsYou.counts, total: needsYou.total },
    ...(inFlight.length ? { inFlight: inFlight.map((r) => ({ pr: r.pr, title: r.title, stage: r.stage, ...(compactMerge(r.stage, r.merge) ? { merge: compactMerge(r.stage, r.merge) } : {}), ...(r.wait ? { wait: r.wait } : {}), ...(r.approval ? { approval: r.approval } : {}), issues: r.issues })) } : {}),
    ...(inFlightIssues?.length ? { inFlightIssues } : {}),
    ...(followUps?.length ? { followUps: followUps.map(compactFollowUp) } : {}),
    ...(recentlyMerged.length ? { recentlyMerged } : {}),
  };
}

// The model, checked against the shared schema before any push.
export function forYouOf(prs: readonly Pr[], inbox: InboxPart, runs: RunsPart, records: ForYouRecords): ForYou {
  // The follow-up rows ride along for the list; the classifier reads them for the Needs you cards.
  return forYouSchema.parse({ ...classifyForYou(forYouInput(prs, inbox, runs, records)), followUps: inbox?.followUps ?? [] });
}
