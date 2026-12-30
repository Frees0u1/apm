export type ReviewColumn = "review" | "revise" | "working" | "merge";
export type ReviewSectionKey = "waits" | "revising" | "merging";

export type MergeQueueEntryLike = {
  pr: number;
  head?: string | null;
  stage: string;
  code?: string | null;
  why?: string | null;
  needsYou?: boolean;
};

export type RunLike = {
  title?: string | null;
  agentId?: string | null;
  role?: string | null;
  state: string;
  ref?: { issue?: number | null; pr?: number | null } | null;
};

export type QueuedJobLike = {
  role?: string | null;
  phase?: string | null;
  issue?: number | null;
  pr?: number | null;
  attempt?: number | null;
  at?: string | null;
  reasons?: readonly string[] | null;
  reasonFacts?: readonly unknown[] | null;
  selfClearing?: boolean | null;
  job?: {
    role?: string | null;
    phase?: string | null;
    issue?: number | null;
    pr?: number | null;
    attempt?: number | null;
    at?: string | null;
    reasons?: readonly string[] | null;
    reasonFacts?: readonly unknown[] | null;
    selfClearing?: boolean | null;
  } | null;
};

export type PrPlacementEngine = {
  mergeQueue?: {
    prs?: readonly MergeQueueEntryLike[];
    holds?: readonly MergeQueueEntryLike[];
  } | null;
  runs?: readonly RunLike[];
  queued?: readonly QueuedJobLike[];
  binding?: {
    turn?: { kind?: string | null } | null;
    inbox?: readonly { kind?: string | null }[];
    refusal?: { reasons?: readonly string[] | null; reasonFacts?: readonly unknown[] | null } | null;
  } | null;
  review?: {
    planned?: number | null;
    sent?: boolean | null;
    slots?: readonly { status: string }[];
  } | null;
  noVerdict?: readonly { pr: number }[];
  issues?: readonly number[];
};

export type PrPlacementInput = {
  repo?: string | null;
  pr: number;
  headSha?: string | null;
  isDraft?: boolean;
  states?: readonly string[];
  blocked?: boolean;
  manual?: boolean;
  managed?: boolean;
  checks?: "pass" | "fail" | "pending" | "none" | "green" | "red" | null;
  conflicting?: boolean;
  verdict?: "pass" | "fail" | "none" | "needs-user" | null;
  approved?: boolean;
  changesRequested?: boolean;
  phase?: string | null;
  engine?: PrPlacementEngine | null;
};

export type PrPlacementCode =
  | "merging"
  | "syncing"
  | "next"
  | "backing-off"
  | "held"
  | "approved"
  | "verifying"
  | "verification-queued"
  | "awaiting-verification"
  | "pending-ci"
  | "fix-queued"
  | "ci-fix-queued"
  | "sync-queued"
  | "review-queued"
  | "review-fix-queued"
  | "reviewing"
  | "review-gate"
  | "agent-revising"
  | "agent-working"
  | "in-progress"
  | "conflict"
  | "ci-failed"
  | "verify-failed"
  | "changes-requested"
  | "designing"
  | "blocked"
  | "design-review"
  | "awaiting-review"
  | "awaiting-approval"
  | "stale-approval"
  | "verifier-question";

/** A catalog message of the board: `key` is a `kit.*` key and `vars` fills its `{name}` marks. */
export type ReasonMessage = { key: string; vars?: Record<string, string | number> };

export type PrPlacementResult = {
  column: ReviewColumn;
  section: ReviewSectionKey;
  code: PrPlacementCode;
  reason: string;
  /** `reason` as a catalog message (`kit.forYou.reason.*`); its English render equals `reason`. */
  reasonMsg: ReasonMessage;
  readyForReview: boolean;
  inMergeQueue: boolean;
  verifying: boolean;
};

export declare const REVIEW_STATE: "PendingReview";
export declare const BLOCKED_STATE: "Blocked";
export declare const DESIGN_STATE: "PendingDesign";
export declare const WORKING_STATE: "Working";

export declare function boardPrManaged(
  pr: { manual?: boolean; managed?: boolean; states: readonly string[]; issues: readonly number[] },
  stateLabels?: readonly string[],
): boolean;
export declare function placePrReview(input: PrPlacementInput): PrPlacementResult;
