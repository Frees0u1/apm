// Tasks card primary action button: maps each kit-workflow state to its one-click v2 action,
// computes Start now refusal reasons from the repository's engine panel data, and resolves linked PRs / runs.
// No Node imports: loaded by both client and tests.
import type { Issue, Pr } from "./contracts.ts";
import { sameName } from "./helpers.mjs";
import { quotaText, type EngineStatus, type Inbox, type QueuedJob, type RunRow, type RuntimeEntry } from "./panel.ts";

// The kit's seven workflow states (kept in sync with DEFAULT_STATES in contracts.ts).
const KIT_STATES = ["Backlog", "Triage", "Ready", "Working", "PendingDesign", "PendingReview", "Blocked"] as const;
export const LIVE_RUN_STATES = ["queued", "starting", "running", "waiting"] as const;

// Left-to-right order of the right-hand controls on a Tasks card's action row.
export const ISSUE_CARD_ACTIONS_ORDER = ["agents", "move", "primary"] as const;

export type PrimaryAction =
  | { kind: "ready"; label: "Ready"; to: "Ready" }
  | { kind: "start"; label: "Start now"; disabledReason: string | null }
  | { kind: "open-agent"; label: "Open agent" }
  | { kind: "resume"; label: "Resume" }
  | { kind: "review-design"; label: "Review design" }
  | { kind: "review"; label: "Review" }
  | { kind: "answer"; label: "Answer"; target: "blocked" | "apm" };

// The loading state of one board subscription (client/feed-gate.ts): "data" once it delivered, "failed" when it has
// no data and errored, closed or stalled (no first event in STALL_MS), else "loading". `retry` opens a new subscription.
export type FeedGateState = { state: "data" | "loading" | "failed"; error: string | null; retry(): void };

export type RepoEngineSnapshot = {
  status: EngineStatus | null;
  inbox: Inbox | null;
  // Why the inbox subscription failed (or stalled) before its first event; null while it is loading or once it has data.
  inboxError?: string | null;
  runs: RunRow[] | null;
  // Jobs waiting in the engine's queue.json, with admission's refusal reasons.
  queued?: QueuedJob[] | null;
  runtime: RuntimeEntry[] | null;
  runtimeError?: string | null;
  // The loading state of each feed behind the snapshot, so a view can show an error with Retry in place of a skeleton.
  feeds?: { status?: FeedGateState; inbox?: FeedGateState; runs?: FeedGateState; runtime?: FeedGateState };
};

// The queued engine jobs of one card: a PR row matches by `pr`, an issue card by `issue`.
export function queuedJobsFor(queued: readonly QueuedJob[] | null | undefined, ref: { issue?: number | null; pr?: number | null }): QueuedJob[] {
  return (queued ?? []).filter((j) => (ref.pr != null && j.pr === ref.pr) || (ref.issue != null && j.issue === ref.issue));
}

// A repository uses the kit's workflow when it has all seven kit state labels.
export const isKitWorkflow = (states: readonly string[]) => KIT_STATES.every((s) => states.includes(s));

// Whether something in the engine's inbox (an open decision or a pending permission request) waits on this issue.
export function hasIssueEngineWait(inbox: Inbox | null | undefined, issueNumber: number): boolean {
  if (!inbox) return false;
  return (
    inbox.decisions.some((d) => d.ref?.issue === issueNumber) ||
    inbox.permissions.some((p) => p.ref?.issue === issueNumber)
  );
}

// Why the engine would refuse `apm-flow start implementer <n>` right now, matching workflow/lib/engine/admit.mjs:
// no checkout, dispatch-wide pause, already running implementer, capacity full, hold/deferral, or all allowed
// providers paused/out of quota. null when allowed (or before status loads, in which case the server checks admit).
export function startWorkRefusal(
  repo: string,
  issueNumber: number,
  data: Pick<RepoEngineSnapshot, "status" | "runs" | "runtime"> | null | undefined,
): string | null {
  const s = data?.status;
  if (!s) return null;
  if (!s.host?.checkout && !s.panel?.health) return s.error ?? `No checkout of ${repo} on this host.`;
  const reasons: string[] = [];

  const allPause = s.pauses.find((e) => !e.provider && !e.expired);
  if (allPause) reasons.push(`paused: ${allPause.reason || "dispatch paused"}`);

  const dup = (data.runs ?? []).find((r) => r.role === "implementer" && r.ref?.issue === issueNumber && (LIVE_RUN_STATES as readonly string[]).includes(r.state));
  if (dup) reasons.push(`already running: #${issueNumber} implementer (run ${dup.run})`);

  const cap = s.panel?.capacity.find((c) => c.role === "implementer");
  if (cap && cap.active >= cap.max) reasons.push(`capacity: ${cap.active} of ${cap.max} implementer slots busy`);

  for (const e of (data.runtime ?? []).filter((x) => !x.expired)) {
    if (e.kind === "hold" && (e.issue === issueNumber || e.pr === issueNumber)) {
      reasons.push(`held: #${issueNumber} (${e.reason || "no reason"})`);
    } else if (e.kind === "defer" && e.issue === issueNumber) {
      reasons.push(`deferred: #${issueNumber}${e.reason ? ` (${e.reason})` : ""}`);
    }
  }

  const allowed = s.panel?.providers.filter((p) => p.allowed) ?? [];
  if (allowed.length > 0 && allowed.every((p) => p.pause || p.status?.available === false)) {
    const details = allowed.map((p) => (p.pause ? `${p.name} paused (${p.pause.reason || "paused"})` : quotaText(p)));
    reasons.push(`no implementer provider available (${details.join("; ")})`);
  }

  return reasons.length ? reasons.join("; ") : null;
}

// Active (live) implementer run for an issue, if any.
export function activeImplementerRun(runs: readonly RunRow[] | null | undefined, issueNumber: number): RunRow | null {
  return (runs ?? []).find((r) => r.role === "implementer" && r.ref?.issue === issueNumber && ((LIVE_RUN_STATES as readonly string[]).includes(r.state) || r.state === "suspended")) ?? null;
}

const heldFor = (runtime: readonly RuntimeEntry[] | null | undefined, issueNumber: number, closing: boolean) =>
  (runtime ?? []).find((e) => e.kind === "hold" && e.paused && !e.expired && e.issue === issueNumber && Boolean(e.closing) === closing) ?? null;
// The paused hold entry of an issue (who paused it, when and why), or null. A pause is a hold the engine marked `paused`;
// the hold a close puts up is marked `closing` and is no pause: resuming it would drop the pending close.
export const pausedWorkFor = (runtime: readonly RuntimeEntry[] | null | undefined, issueNumber: number) => heldFor(runtime, issueNumber, false);
// The hold of a close the engine has not finished (it retries at every tick), or null.
export const closingWorkFor = (runtime: readonly RuntimeEntry[] | null | undefined, issueNumber: number) => heldFor(runtime, issueNumber, true);
const inFlightRun = (state: string) => (LIVE_RUN_STATES as readonly string[]).includes(state) || state === "suspended";

export type WorkControls = { pause: boolean; resume: boolean; close: boolean };

// Which of Pause, Resume and Close a card or run sheet shows for an open issue of the kit's workflow. Resume when the work is
// paused; Pause when it is in flight (a live run, a PR, or Working, PendingReview, PendingDesign); Close for any open issue.
export function workControls(
  issue: Pick<Issue, "number" | "state">,
  states: readonly string[],
  engine?: Pick<RepoEngineSnapshot, "runs" | "runtime"> | null,
  hasPr = false,
): WorkControls {
  if (!isKitWorkflow(states)) return { pause: false, resume: false, close: false };
  if (closingWorkFor(engine?.runtime, issue.number)) return { pause: false, resume: false, close: false };
  if (pausedWorkFor(engine?.runtime, issue.number)) return { pause: false, resume: true, close: true };
  const inFlight = (engine?.runs ?? []).some((r) => r.ref?.issue === issue.number && inFlightRun(r.state));
  const pause = inFlight || hasPr || issue.state === "Working" || issue.state === "PendingReview" || issue.state === "PendingDesign";
  return { pause, resume: false, close: true };
}

export type SheetAction = { kind: "pause" | "resume" | "close" | "manual" | "hand-back"; label: string };

// The action rows of a task card's Move sheet, in order: Pause or Resume, Close work, then Take over manually or Hand back to APM.
// Each shows only when `workControls` (or `manual`) says it applies.
export function issueSheetActions(controls: WorkControls, manual: boolean): SheetAction[] {
  const rows: SheetAction[] = [];
  if (controls.pause) rows.push({ kind: "pause", label: "Pause" });
  if (controls.resume) rows.push({ kind: "resume", label: "Resume" });
  if (controls.close) rows.push({ kind: "close", label: "Close work" });
  rows.push(manual ? { kind: "hand-back", label: "Hand back to APM" } : { kind: "manual", label: "Take over manually" });
  return rows;
}

// The run sheet's controls for the run's issue: the same as the card's, but only while the run is in flight or its work is
// paused, so a finished run of a closed or merged issue offers none.
export function runWorkControls(runtime: readonly RuntimeEntry[] | null | undefined, issueNumber: number, runState: string): WorkControls {
  if (closingWorkFor(runtime, issueNumber)) return { pause: false, resume: false, close: false };
  if (pausedWorkFor(runtime, issueNumber)) return { pause: false, resume: true, close: true };
  const live = inFlightRun(runState);
  return { pause: live, resume: false, close: live };
}

// "Paused by <who> <age> ago: <reason>" for a paused card (plus resume condition when waiting on dependencies); "Closing" for one whose close is still being carried out.
export const pausedLine = (e: Pick<RuntimeEntry, "by" | "reason" | "closing" | "waitFor">, age: string) => {
  const wait = !e.closing && e.waitFor?.length ? ` · resumes when ${e.waitFor.map((n) => `#${n}`).join(", ")} ${e.waitFor.length === 1 ? "completes" : "complete"}` : "";
  return `${e.closing ? "Closing, asked by" : "Paused by"} ${e.by} ${age} ago${e.reason ? `: ${e.reason}` : ""}${wait}`;
};

// The primary button for an issue card, or null when the repository or the card's state is outside the kit's workflow.
export function issuePrimaryAction(
  issue: Pick<Issue, "repo" | "number" | "state" | "blocker"> & { breakdown?: Issue["breakdown"]; epic?: Issue["epic"] },
  states: readonly string[],
  engine?: RepoEngineSnapshot | null,
): PrimaryAction | null {
  if (issue.epic) return null; // an epic only tracks its items: the engine never promotes it
  if (!isKitWorkflow(states)) return null;
  if (issue.state !== null && !(KIT_STATES as readonly string[]).includes(issue.state)) return null;
  if (closingWorkFor(engine?.runtime, issue.number)) return null;
  if (pausedWorkFor(engine?.runtime, issue.number)) return { kind: "resume", label: "Resume" };
  const key = issue.state ?? "";
  return Object.hasOwn(PRIMARY_ACTIONS, key) ? PRIMARY_ACTIONS[key]!(issue, engine) : null;
}

type PrimaryIssue = Parameters<typeof issuePrimaryAction>[0];
type PrimaryRow = (issue: PrimaryIssue, engine?: RepoEngineSnapshot | null) => PrimaryAction | null;
const readyAction: PrimaryRow = () => ({ kind: "ready", label: "Ready", to: "Ready" });
const openAgentAction: PrimaryRow = () => ({ kind: "open-agent", label: "Open agent" });
// The button of an issue by its state (the empty key is no state). A state that is not here has none.
const PRIMARY_ACTIONS: Record<string, PrimaryRow> = {
  "": readyAction,
  Triage: readyAction,
  Backlog: readyAction,
  Ready: (issue, engine) => (activeImplementerRun(engine?.runs, issue.number)
    ? { kind: "open-agent", label: "Open agent" }
    : { kind: "start", label: "Start now", disabledReason: startWorkRefusal(issue.repo, issue.number, engine) }),
  Working: openAgentAction,
  PendingDesign: () => ({ kind: "review-design", label: "Review design" }),
  PendingReview: () => ({ kind: "review", label: "Review" }),
  Blocked: (issue, engine) => {
    if (issue.breakdown) return null; // a split parent: its children carry the work
    const hasBlocker = Boolean(issue.blocker);
    if (hasBlocker || hasIssueEngineWait(engine?.inbox, issue.number)) {
      return { kind: "answer", label: "Answer", target: hasBlocker ? "blocked" : "apm" };
    }
    return readyAction(issue, engine);
  },
};

// The PR linked to an issue on the Reviews board, preferring a draft for PendingDesign and a review-column PR for PendingReview.
export function linkedPrForIssue(prs: readonly Pr[], repo: string, issueNumber: number, preferDraft = false): Pr | null {
  const matches = prs.filter((p) => sameName(p.repo, repo) && p.issues.includes(issueNumber));
  if (!matches.length) return null;
  if (preferDraft) return matches.find((p) => p.draft) ?? matches[0];
  return matches.find((p) => p.column === "review" && !p.draft) ?? matches.find((p) => p.column === "review") ?? matches[0];
}

// The most relevant engine run for an issue: a live implementer run first, then any live run, else the most recent run.
export function workingRunForIssue(runs: readonly RunRow[], issueNumber: number): RunRow | null {
  const matches = runs.filter((r) => r.ref?.issue === issueNumber);
  if (!matches.length) return null;
  return (
    matches.find((r) => r.role === "implementer" && (LIVE_RUN_STATES as readonly string[]).includes(r.state)) ??
    matches.find((r) => (LIVE_RUN_STATES as readonly string[]).includes(r.state)) ??
    matches[0]
  );
}
