import type { Ask, Decision, MergeEntry, MergeQueue, SupervisorCardStatus, SupervisorHandled, SupervisorInbox, SupervisorMode } from "./panel.ts";
import type { PrPlacementCode, PrPlacementInput, QueuedJobLike, ReasonMessage, RunLike } from "./review-placement.mjs";

export type ForYouCategory = "question" | "approval" | "run" | "pr" | "followUp";

/** The part of a follow-up record that the classifier reads (the `followUps` rows of the inbox part). */
export type ForYouFollowUpInput = {
  id: string;
  title: string;
  subject?: number | null;
  seenAt?: string | null;
  reports?: readonly { at: string; status: string; summary: string; changes: string[]; action: string | null; run?: string | null; error?: string }[];
};

export type InFlightStage =
  | "merging"
  | "syncing"
  | "next"
  | "backing-off"
  | "held"
  | "approved"
  | "verifying"
  | "pending-ci"
  | "queued"
  | "reviewing"
  | "coding"
  | "conflict"
  | "ci-failed"
  | "verify-failed"
  | "changes-requested"
  | "designing"
  | "blocked";

export type ForYouPrInput = PrPlacementInput & {
  title?: string | null;
  issues?: readonly number[];
  updatedAt?: string | null;
  mine?: boolean;
};

export type ForYouAdmissionFactLike = {
  kind: "capacity" | "quota" | "paused";
  role: string | null;
  busy: number | null;
  cap: number | null;
  provider: string | null;
  window: string | null;
  percent: number | null;
  threshold: number | null;
  resetsAt: string | null;
  by: string | null;
};

export type ForYouBindingLike = {
  issue?: number | null;
  pr?: number | null;
  turn?: { kind?: string | null } | null;
  inbox?: readonly { kind?: string | null }[];
  refusal?: { reasons?: readonly string[] | null; reasonFacts?: readonly (ForYouAdmissionFactLike | null)[] | null } | null;
};

export type ForYouReviewLike = {
  pr?: number | null;
  planned?: number | null;
  sent?: boolean | null;
  slots?: readonly { status: string }[];
};

export type ForYouInput = {
  prs?: readonly ForYouPrInput[];
  decisions?: readonly Decision[];
  permissions?: readonly Ask[];
  mergeQueue?: Pick<MergeQueue, "prs" | "holds" | "paused"> | null;
  runs?: readonly RunLike[];
  queued?: readonly QueuedJobLike[];
  noVerdict?: readonly { pr: number }[];
  bindings?:
    | readonly ForYouBindingLike[]
    | ReadonlyMap<number, ForYouBindingLike>
    | ((pr: number, issues: readonly number[]) => ForYouBindingLike | null | undefined)
    | null;
  reviews?:
    | readonly ForYouReviewLike[]
    | ReadonlyMap<number, ForYouReviewLike>
    | ((pr: number) => ForYouReviewLike | null | undefined)
    | null;
  supervisorMode?: SupervisorMode | null;
  supervisorInbox?: SupervisorInbox | null;
  followUps?: readonly ForYouFollowUpInput[];
  // Leave out the machine decisions (shared/machine.mjs isMachineDecision): the board shows them on the Machine page only.
  excludeMachineDecisions?: boolean;
};

export type ForYouCounts = Record<ForYouCategory, number>;

/**
 * The card of a follow-up report that the maintainer has not seen. It is in `needsYou.items` at run time when the
 * input has `followUps`. `ForYouItem` leaves it out until the board feed and the card carry it.
 */
export type ForYouFollowUpItem = {
  key: string;
  category: "followUp";
  kind: "followUp";
  followUp: { id: string; title: string; subject: number | null };
  report: NonNullable<ForYouFollowUpInput["reports"]>[number];
  supervisorStatus?: SupervisorCardStatus;
};

export type ForYouItem =
  | { key: string; category: "question" | "approval"; kind: "permission"; ask: Ask; supervisorStatus?: SupervisorCardStatus }
  | { key: string; category: "question" | "run"; kind: "decision"; decision: Decision; supervisorStatus?: SupervisorCardStatus }
  | {
      key: string;
      category: "pr";
      kind: "pr";
      pr: number;
      title: string | null;
      reason: string;
      reasonMsg?: ReasonMessage;
      code: PrPlacementCode;
      draft: boolean;
      issues: number[];
      updatedAt: string | null;
      hold: MergeEntry | null;
      approval?: ApprovalFact;
      supervisorStatus?: SupervisorCardStatus;
    }
  | {
      key: string;
      category: "pr";
      kind: "mergeHold";
      pr: number;
      title: string | null;
      reason: string;
      /** Absent when `reason` is the free engine text of the hold. */
      reasonMsg?: ReasonMessage;
      entry: MergeEntry;
      supervisorStatus?: SupervisorCardStatus;
    };

export type InFlightMergeFacts = {
  why: string | null;
  /** What clears the hold, in short words, or null when the record names none. */
  clears?: string | null;
  code?: string | null;
  until: string | null;
  step: { n: number; of: number; doing: string } | null;
  attempts: number | null;
  /** 1-based FIFO queue position for queued PRs (e.g. `next`), or null when not in the merge queue. */
  position: number | null;
  paused: string | null;
  reviewers?: { open: number; planned: number; statuses: string[] } | null;
  inbox?: { count: number; kinds: string[]; refusal: ForYouAdmissionFactLike | null } | null;
};

export type InFlightWait = {
  kind: "ci-fix" | "sync" | "review" | "review-fix" | "fix";
  position: number | null;
  why: string | null;
  fact?: ForYouAdmissionFactLike | null;
};

export type InFlightRow = {
  pr: number;
  title: string | null;
  stage: InFlightStage;
  reason: string;
  reasonMsg?: ReasonMessage;
  /** 0-based sort index by distance to merge. */
  position: number;
  merge: InFlightMergeFacts | null;
  wait: InFlightWait | null;
  issues: number[];
  updatedAt: string | null;
  /** The Approved stamp fact: set only while the approval holds at the current head. */
  approval?: ApprovalFact;
};

/** Who approved: `by` is the login and `via` the kind of approver; null while the merge record lacks them. */
export type ApprovalFact = { by: string | null; via: "maintainer" | "supervisor" | null; head?: string | null };

/**
 * Result of `classifyForYou`.
 *
 * One-group invariant: every open PR in `input.prs` appears in exactly one PR group — either as a
 * `pr` item in `needsYou.items` or as a row in `inFlight`, never both and never neither.
 * Note that a `question`, `approval`, or `run` card may still reference a PR that is also in `inFlight`:
 * that card is the agent's question or run problem, not the PR row itself.
 * One exception: a PR that the record lists as merged (`recentlyMerged`) is left out of `inFlight`.
 */
export type ForYouModel = {
  needsYou: {
    items: (ForYouItem | ForYouFollowUpItem)[];
    handled?: SupervisorHandled[];
    counts: ForYouCounts;
    total: number;
  };
  inFlight: InFlightRow[];
  inFlightIssues: import("./panel.ts").InFlightIssueRow[];
  /** The 2 newest merges of `mergeQueue.merged`, newest first; `at` is an ISO time. A PR in this list is not in `inFlight`. */
  recentlyMerged: { pr: number; title: string | null; sha: string | null; at: string; commits?: number; additions?: number; deletions?: number; priority?: string; epic?: boolean; rework?: number }[];
};

export declare const FOR_YOU_CATEGORIES: readonly ForYouCategory[];

/** The counts and the total of Needs you items. A card with a supervisor state `pending` or `handled` adds nothing. */
export declare function countNeedsYou(items: readonly { category: ForYouCategory; supervisorStatus?: { state: string } }[]): { counts: ForYouCounts; total: number };
export declare const IN_FLIGHT_STAGES: readonly InFlightStage[];

export declare function queueCompare(
  a: Pick<MergeEntry, "pr" | "position" | "enqueuedAt">,
  b: Pick<MergeEntry, "pr" | "position" | "enqueuedAt">,
): number;

export declare function classifyForYou(input?: ForYouInput): ForYouModel;
