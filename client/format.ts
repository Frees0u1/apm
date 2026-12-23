import { type RepoEngineSnapshot } from "../shared/cards.ts";
import type { Pr } from "../shared/contracts";
import type { PrActKind } from "./applied.ts";
import { inboxItems, MERGE_STAGES, type Inbox } from "../shared/panel.ts";
import { placePrReview } from "../shared/review-placement.mjs";
import { shortSha } from "../shared/helpers.mjs";

// Compact relative age for card metadata: 12m, 5h, 6d, 2w.
// The Retry of a failed review action in the sheet: not for a stale head, and not once the PR has left the full list
// (a failed list read), where no action may be sent.
export const canRetryAct = (stale: boolean, listed: boolean): boolean => !stale && listed;

export function age(iso: string, now = Date.now()): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  if (m < 14 * 1440) return `${Math.floor(m / 1440)}d`;
  return `${Math.floor(m / 10080)}w`;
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
export const stageOf = (pr: Pick<Pr, "column" | "draft" | "state" | "blocked"> & { verifying?: boolean }): string | null =>
  pr.column === "review" ? (pr.draft ? "Design review" : "Code review")
  : pr.column !== "working" ? null
  : pr.blocked ? "Waiting on maintainer"
  : pr.verifying ? "Verification"
  : !pr.state ? (pr.draft ? "Draft" : null)
  : pr.draft ? "Designing" : "Coding";

// The For you list: sections in reading order, each holding the PR columns it shows (docs/design.md 2.3). A PR in the
// merge column with no head-matched `mergeQueue.prs` entry sits in the transitional section until the engine queues it
// or records its merge; a queued PR shows only in the Merge queue panel. Empty sections are left out, and PRs keep
// their column order within a section, then their input order.
export const REVIEW_SECTIONS = [
  { key: "waits", title: "To review", columns: ["review"] },
  { key: "approving", title: "Approved · Waiting for engine", columns: ["merge"] },
  { key: "revising", title: "Agents revising", columns: ["revise", "working"] },
] as const satisfies readonly { key: string; title: string; columns: readonly Pr["column"][] }[];

export type QueueRef = {
  prs?: readonly { pr: number; head?: string | null; stage?: string | null }[] | null;
  merged?: readonly { pr: number; sha?: string | null }[] | null;
};
type EnginesRef = ReadonlyMap<string, { inbox?: { mergeQueue?: QueueRef | null } | null }>;
// The Merge queue panel's own read (`apm.merge-queue.get`), by lowercase repository, when it has answered. While it
// answers, it decides the handoff: the panel and the list read the same record, so a PR is never in both or in neither.
export type PanelQueuesRef = ReadonlyMap<string, QueueRef | null>;

const headMatch = (entryHead: string | null | undefined, headSha: string | null | undefined): boolean =>
  !headSha || !entryHead || entryHead === headSha;

// A merge-column PR the engine already queues for its head belongs to the Merge queue panel, not to the list. Only the
// queue's own stages count (`queueOrder` in shared/panel.ts): a hold-stage entry in `prs` is not queued. A PR the record
// lists under `merged` is already in Recently merged. The panel's own read wins when it has answered; otherwise the
// engine-panel inbox snapshot decides.
export function isMergeQueued(
  pr: Pick<Pr, "repo" | "number"> & Partial<Pick<Pr, "headSha">>,
  engines?: EnginesRef | null,
  panelQueues?: PanelQueuesRef | null,
): boolean {
  const key = pr.repo.toLowerCase();
  const queue: QueueRef | null = panelQueues?.has(key) ? (panelQueues.get(key) ?? null) : (engines?.get(key)?.inbox?.mergeQueue ?? null);
  if (!queue) return false;
  const head = pr.headSha ?? null;
  if ((queue.prs ?? []).some((e) => e.pr === pr.number
    && (!!e.stage && (MERGE_STAGES as readonly string[]).includes(e.stage))
    && headMatch(e.head, head))) return true;
  return (queue.merged ?? []).some((m) => m.pr === pr.number && headMatch(m.sha, head));
}

export function reviewSections<T extends Pick<Pr, "column" | "repo" | "number"> & Partial<Pick<Pr, "headSha">>>(
  prs: readonly T[], engines?: EnginesRef | null, panelQueues?: PanelQueuesRef | null,
): { key: string; title: string; items: T[] }[] {
  return REVIEW_SECTIONS
    .map((s) => ({
      key: s.key,
      title: s.title,
      items: s.columns.flatMap((col) => prs.filter((p) => {
        if (p.column !== col) return false;
        if (col === "merge" && isMergeQueued(p, engines, panelQueues)) return false;
        return true;
      })),
    }))
    .filter((s) => s.items.length > 0);
}

// The For you empty state: true only when both the inbox and PR list loaded with no error, and neither Needs you nor
// To review has an item. Agents revising and Merge queue rows do not suppress All clear.
export function forYouClear(input: {
  inboxLoaded: boolean;
  inboxError: boolean;
  inboxCount: number;
  prsLoaded: boolean;
  prsError: boolean;
  reviewCount: number;
}): boolean {
  return input.inboxLoaded
    && !input.inboxError
    && input.prsLoaded
    && !input.prsError
    && input.inboxCount === 0
    && input.reviewCount === 0;
}

// What a transitional row says: Approving while the GitHub request runs, then who merges next. Managed PRs wait on the
// engine; a Manual or unmanaged PR waits on a person to merge it on GitHub.
export function approvalTransitionStatus(
  pr: Pick<Pr, "manual"> & Partial<Pick<Pr, "state" | "issues" | "verdict">>,
  pending: boolean,
): string {
  if (pending) return "Approving…";
  if (pr.manual) return "Approved · You merge on GitHub";
  const states = pr.state ? [pr.state] : [];
  const managed = states.length > 0 || (pr.issues?.length ?? 0) > 0 || (pr.verdict ?? null) !== null;
  if (!managed) return "Approved · Maintainer merges on GitHub";
  return "Approved · Waiting for engine";
}

export function reviewBadge(inboxes: readonly (Inbox | null | undefined)[]): number {
  return inboxes.reduce((count, inbox) => count + (inbox ? inboxItems(inbox).length : 0), 0);
}

// Reconcile the server's PR list with live engine feeds (mergeQueue, runs, queued, noVerdict) via the shared
// placement module. Live engine work or red CI can move a To review / merge column row into Agents revising, while
// missing client-side binding/review facts never promote an already-revising row back into To review or the merge column.
export function reconcileReviews<T extends Pick<Pr, "repo" | "number" | "column" | "draft" | "verdict" | "manual"> & Partial<Pick<Pr, "headSha" | "checks" | "blocked" | "state" | "changes" | "issues" | "conflicting">> & { optimistic?: PrActKind }>(
  prs: readonly T[], engines: ReadonlyMap<string, Pick<RepoEngineSnapshot, "inbox" | "runs" | "queued">>,
): (T & { verifying?: boolean; reason?: string })[] {
  return prs.map((pr) => {
    const engine = engines.get(pr.repo.toLowerCase());
    const states = pr.state ? [pr.state] : [];
    const managed = !pr.manual && (states.length > 0 || (pr.issues?.length ?? 0) > 0 || pr.verdict !== null);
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
    // An approval just clicked is still behind in the engine's holds (awaiting-approval / stale-approval): keep the card
    // in the merge column until the engine catches up; real failures or rework (revise / working) still demote it.
    // The server's merge column already reflects the GitHub approval, while the engine snapshot can lag a tick
    // behind, so a head-matched approval hold (or no hold/queue record yet) keeps the row even after the optimistic
    // overlay settled.
    const optimisticApproval = pr.column === "merge" && (pr.optimistic === "approve" || pr.optimistic === "own") && placed.column === "review";
    const holds = engine?.inbox?.mergeQueue?.holds ?? [];
    const laggingApprovalHold = pr.column === "merge" && placed.column === "review" && holds.some((h) =>
      h.pr === pr.number && (h.stage === "awaiting-approval" || h.stage === "stale-approval")
      && (!pr.headSha || !h.head || h.head === pr.headSha));
    const keepMerge = optimisticApproval || laggingApprovalHold;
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
      notice: "No verifier verdict for this commit",
      sha7,
      comment,
      confirmKind: "warning",
      confirmLabel: "Approve anyway",
      confirmA11y: comment
        ? `Approve anyway: comment ${comment} on your PR #${pr.number} at commit ${sha7} (no verifier verdict)`
        : `Approve anyway: PR #${pr.number} at commit ${sha7} (no verifier verdict)`,
      actionKind,
    };
  }
  const verb = design ? "Accept" : "Approve";
  return {
    warning: false,
    notice: null,
    sha7,
    comment,
    confirmKind: "accent",
    confirmLabel: comment ? `Comment ${comment}` : `${verb} ${sha7}`,
    confirmA11y: design
      ? `Accept design PR #${pr.number} at commit ${sha7}`
      : comment
        ? `Comment ${comment} on your PR #${pr.number} at commit ${sha7}`
        : `Approve PR #${pr.number} at commit ${sha7}`,
    actionKind,
  };
}
