import { type RepoEngineSnapshot } from "../shared/cards.ts";
import type { Pr, PrSummary } from "../shared/contracts";
import type { PrActKind } from "./applied.ts";
import type { MessageKey, Translate } from "./i18n/index.ts";
import { boardPrManaged, placePrReview } from "../shared/review-placement.mjs";
import { shortSha } from "../shared/helpers.mjs";

// Compact relative age for card metadata: 12m, 5h, 6d, 2w.
// The Retry of a failed review action in the sheet: not for a stale head, and not once the PR has left the full list
// (a failed list read), where no action may be sent.
export const canRetryAct = (stale: boolean, listed: boolean): boolean => !stale && listed;

export function age(iso: string, now = Date.now(), t?: Translate): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (m < 60) return t ? t("common.age.m", { n: m }) : `${m}m`;
  if (m < 1440) { const n = Math.floor(m / 60); return t ? t("common.age.h", { n }) : `${n}h`; }
  if (m < 14 * 1440) { const n = Math.floor(m / 1440); return t ? t("common.age.d", { n }) : `${n}d`; }
  const n = Math.floor(m / 10080);
  return t ? t("common.age.w", { n }) : `${n}w`;
}

// Strip a trailing CJK full stop when a banner appends ` · detail`, avoiding `。 · `.
export function bannerLead(text: string, detail?: string): string {
  return detail ? text.replace(/。\s*$/, "") : text;
}

const CHECK_STATE_KEYS: Record<string, MessageKey> = {
  success: "review.sheet.checkState.success",
  pass: "review.sheet.checkState.pass",
  failure: "review.sheet.checkState.failure",
  error: "review.sheet.checkState.error",
  timed_out: "review.sheet.checkState.timed_out",
  cancelled: "review.sheet.checkState.cancelled",
  action_required: "review.sheet.checkState.action_required",
  startup_failure: "review.sheet.checkState.startup_failure",
  neutral: "review.sheet.checkState.neutral",
  skipped: "review.sheet.checkState.skipped",
  stale: "review.sheet.checkState.stale",
  pending: "review.sheet.checkState.pending",
  in_progress: "review.sheet.checkState.in_progress",
  queued: "review.sheet.checkState.queued",
  waiting: "review.sheet.checkState.waiting",
  requested: "review.sheet.checkState.requested",
  expected: "review.sheet.checkState.expected",
  completed: "review.sheet.checkState.completed",
};

// Render PR diff counts in the active language while keeping English byte-identical to `+A −D · N file(s)`.
export function formatSummaryStats(stats: PrSummary["stats"], t: Translate): string {
  return t("review.sheet.stats", { additions: stats.additions, deletions: stats.deletions, count: stats.changedFiles });
}

// Render one PR check line with its name unchanged and known GitHub result words translated; unknown words stay visible.
export function formatSummaryCheck(check: PrSummary["checks"][number], t: Translate): string {
  const key = CHECK_STATE_KEYS[check.state.toLowerCase()];
  const state = key ? t(key) : check.state;
  return t("review.sheet.checkLine", { name: check.name, state });
}

// Picker search: every space-separated term must appear in owner/name, case-insensitive.
export function matchesRepo(name: string, query: string): boolean {
  const n = name.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((t) => n.includes(t));
}

// Enter in the repo picker: the single listed match wins; typed owner/name only when nothing in the list matches.
export function enterChoice(matches: string[], typed: string, typedValid: boolean): string | null {
  if (matches.length === 1) return matches[0];
  return matches.length === 0 && typedValid ? typed : null;
}

// Card preview of a blocker comment: its "Needed" section when it has one, as plain text on one line.
const plain = (lines: string[]) => lines.join(" ").replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
const isHeading = (l: string) => /^\s*(#+\s|\*\*[^*]+\*\*\s*$)/.test(l);
export function neededPreview(body: string): string {
  const lines = body.split("\n");
  const at = lines.findIndex((l) => /^[\s#*_>]*needed[\s*_:]*$/i.test(l));
  if (at < 0) return plain(lines);
  const rest = lines.slice(at + 1);
  const end = rest.findIndex(isHeading);
  return plain(end < 0 ? rest : rest.slice(0, end)) || plain(lines);
}

// The first non-empty line of Markdown as plain text: what an issue is about, at a glance.
export function firstLine(md: string): string {
  const line = md.split("\n").find((l) => l.replace(/[*_`#>\s-]/g, "") !== "") ?? "";
  return line.replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
}

// RPC errors arrive wrapped by the transport ("Request failed: <reason> requestType=… code=…"); keep the reason.
export function errorText(message: string): string {
  return message
    .replace(/^\s*Request failed:\s*/i, "")
    .replace(/\s*\(?\s*requestType=\S+(\s+code=\S+)?\s*\)?\s*$/i, "")
    .replace(/^gh:\s*/, "")
    .trim() || message;
}

// The stage chip: what the PR waits on (To review) or what is being done (Working). Pending merge needs none: the
// engine merges an approved head (the progress line says where it stands).
// In Working the chip says what an agent is doing, so only for a PR in the workflow, and an unlabeled PR is only
// marked when it is a draft. A blocked PR waits on the maintainer, not on an agent.
export const stageOf = (pr: Pick<Pr, "column" | "draft" | "state" | "blocked"> & { verifying?: boolean }, t: Translate): string | null =>
  pr.column === "review" ? t(pr.draft ? "review.stage.designReview" : "review.stage.codeReview")
  : pr.column !== "working" ? null
  : pr.blocked ? t("review.stage.waiting")
  : pr.verifying ? t("review.stage.verification")
  : !pr.state ? (pr.draft ? t("review.stage.draft") : null)
  : t(pr.draft ? "review.stage.designing" : "review.stage.coding");

// Reconcile the server's PR list with live engine feeds (mergeQueue, runs, queued, noVerdict) via the shared
// placement module, and keep the optimistic-approval overlay. It is a view helper for the review sheet (its stage chip
// and its actions) and for the PR a user just acted on; it assigns no For you group (the server's For you model does).
// Live engine work or red CI can move a review or merge column row to revise or working, while missing client-side
// binding/review facts never promote an already-revising row back into review or the merge column.
export function reconcileReviews<T extends Pick<Pr, "repo" | "number" | "column" | "draft" | "verdict" | "manual"> & Partial<Pick<Pr, "headSha" | "checks" | "blocked" | "state" | "changes" | "issues" | "conflicting" | "managed">> & { optimistic?: PrActKind }>(
  prs: readonly T[], engines: ReadonlyMap<string, Pick<RepoEngineSnapshot, "inbox" | "runs" | "queued">>,
): (T & { verifying?: boolean; reason?: string })[] {
  return prs.map((pr) => {
    const engine = engines.get(pr.repo.toLowerCase());
    const states = pr.state ? [pr.state] : [];
    const managed = boardPrManaged({ ...pr, states, issues: pr.issues ?? [] });
    const placed = placePrReview({
      repo: pr.repo,
      pr: pr.number,
      headSha: pr.headSha ?? null,
      isDraft: pr.draft,
      states,
      blocked: pr.blocked,
      manual: pr.manual,
      managed,
      checks: pr.checks ?? "none",
      conflicting: pr.conflicting,
      verdict: pr.verdict,
      approved: pr.column === "merge",
      changesRequested: pr.changes,
      engine: engine ? {
        mergeQueue: engine.inbox?.mergeQueue ?? null,
        runs: engine.runs ?? [],
        queued: engine.queued ?? [],
        noVerdict: engine.inbox?.noVerdict ?? [],
        issues: pr.issues ?? [],
      } : null,
    });
    // An approved PR whose engine hold still says awaiting-approval / stale-approval stays in the merge column: the shared
    // placement decides that (approved wins over a lagging approval hold), so the server For you model agrees. An
    // approval just clicked also stays there while the placement still asks for review; real failures or rework
    // (revise / working) still demote it.
    const keepMerge = pr.column === "merge" && (pr.optimistic === "approve" || pr.optimistic === "own") && placed.column === "review";
    const demoted = (pr.column === "review" && (placed.column === "revise" || placed.column === "working"))
      || (pr.column === "merge" && placed.column !== "merge" && !keepMerge);
    const column = demoted ? placed.column : pr.column;
    const verifying = placed.verifying || undefined;
    const reason = keepMerge ? undefined : placed.reason;
    if (column === pr.column && !verifying && !reason) return pr;
    return { ...pr, column, ...(verifying ? { verifying } : {}), reason };
  });
}
export const reviewsWhileVerifying = reconcileReviews;

export type ApprovalConfirm = {
  warning: boolean;
  notice: string | null;
  sha7: string;
  comment: string | null;
  confirmKind: "warning" | "accent";
  confirmLabel: string;
  confirmA11y: string;
  actionKind: "accept" | "own" | "approve";
};

// Two-step confirmation on a To review PR card: warn when a code PR has no verifier verdict
// (in a repository with verdicts enabled), while keeping the standard accent confirmation for
// Verification passed, repositories with verdicts off (verdict === null), and draft design Accept.
// When headSha differs from pr.headSha (e.g. Summary fetched a newer commit), pr.verdict is for the
// older commit so the current head has no verdict yet.
export function approvalConfirmation(
  pr: Pick<Pr, "number" | "draft" | "mine" | "selfApprove" | "verdict" | "headSha">,
  headSha: string,
  t: Translate,
): ApprovalConfirm {
  const sha7 = shortSha(headSha);
  const design = pr.draft;
  const own = pr.mine;
  const comment = !design && own ? (pr.selfApprove || null) : null;
  const actionKind = design ? "accept" : own ? "own" : "approve";
  const verdict = pr.verdict !== null && headSha !== pr.headSha ? "none" : pr.verdict;
  if (!design && verdict === "none") {
    return {
      warning: true,
      notice: t("review.approval.noVerdict"),
      sha7,
      comment,
      confirmKind: "warning",
      confirmLabel: t("review.approval.anyway"),
      confirmA11y: comment
        ? t("review.approval.anywayCommentA11y", { comment, n: pr.number, sha: sha7 })
        : t("review.approval.anywayA11y", { n: pr.number, sha: sha7 }),
      actionKind,
    };
  }
  return {
    warning: false,
    notice: null,
    sha7,
    comment,
    confirmKind: "accent",
    confirmLabel: comment ? t("review.approval.comment", { comment }) : t(design ? "review.approval.accept" : "review.approval.approve", { sha: sha7 }),
    confirmA11y: design
      ? t("review.approval.acceptA11y", { n: pr.number, sha: sha7 })
      : comment
        ? t("review.approval.commentA11y", { comment, n: pr.number, sha: sha7 })
        : t("review.approval.approveA11y", { n: pr.number, sha: sha7 }),
    actionKind,
  };
}
