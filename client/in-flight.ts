// For you › In flight as the client shows it (docs/design.md 2.3). The server orders and stages the rows
// (shared/for-you.mjs); these helpers decide no group. They only lay the user's own just-sent acts over the rows.
import { IN_FLIGHT_STAGES } from "../shared/for-you.mjs";
import { MERGE_ATTEMPTS, type InFlightMerge, type InFlightRow } from "../shared/panel.ts";
import type { PrActKind } from "./applied.ts";
import { whenText } from "./follow-ups.ts";
import type { Translate } from "./i18n/index.ts";
import { prKey, type NeedsYouModel } from "./needs-you.ts";

export type InFlightStage = InFlightRow["stage"];
type IssueRow = import("../shared/panel.ts").InFlightIssueRow;
export type InFlightItem = { repo: string; row: InFlightRow | (IssueRow & { pr?: never }) };
// A PR card that Needs you left out because the user just acted on it (client/RepoEngines.tsx), with the act's kind.
export type InFlightActed = { pr: number; title: string | null; issues: number[]; updatedAt: string | null; act: PrActKind };

// The stage a PR act puts a PR in until the server places it: an approval waits for the engine, an accepted design
// is worked on, and a revise request goes back to its agent.
const ACT_STAGE: Record<PrActKind, InFlightStage> = { approve: "approved", own: "approved", accept: "coding", revise: "changes-requested" };
const rank = (s: InFlightStage) => (IN_FLIGHT_STAGES as readonly string[]).indexOf(s);

// The rows of every source, in the server order. A row whose PR Needs you shows is left out, so no PR shows two times.
// A PR card the user just acted on leaves Needs you at once (`acted`), before the next push places the PR. Until then
// it shows here, at the place of its act's stage, so it never shows in neither group. The stand-in comes from the dropped
// card itself, not from the PR list, so it holds also while the list read fails.
export function inFlightShown(
  sources: readonly { repo: string; inFlight: readonly InFlightRow[] | null; inFlightIssues?: readonly IssueRow[]; recentlyMerged?: readonly { pr: number }[]; acted?: readonly InFlightActed[] }[],
  needs: ReadonlySet<string>,
): InFlightItem[] {
  // A merged PR shows in Recently merged only, also when it is a stand-in below.
  const merged = (s: { repo: string; recentlyMerged?: readonly { pr: number }[] }, pr: number) => (s.recentlyMerged ?? []).some((m) => m.pr === pr);
  const out = sources.flatMap((s) => (s.inFlight ?? []).filter((r) => !needs.has(prKey(s.repo, r.pr)) && !merged(s, r.pr)).map((row) => ({ repo: s.repo, row })));
  const shown = new Set(out.map((x) => prKey(x.repo, x.row.pr)));
  for (const s of sources) {
    for (const a of s.acted ?? []) {
      const key = prKey(s.repo, a.pr);
      if (shown.has(key) || needs.has(key) || merged(s, a.pr)) continue;
      shown.add(key);
      const stage = ACT_STAGE[a.act];
      const row: InFlightRow = { pr: a.pr, title: a.title, stage, reason: "", position: 0, merge: null, wait: null, issues: a.issues, updatedAt: a.updatedAt };
      const at = out.findIndex((x) => rank(x.row.stage) > rank(stage));
      out.splice(at < 0 ? out.length : at, 0, { repo: s.repo, row });
    }
  }
  const linked = new Set(out.flatMap(({ repo, row }) => row.issues.map(issue => prKey(repo, issue))));
  const issues = sources.flatMap(({ repo, inFlightIssues }) => (inFlightIssues ?? [])
    .filter(row => !linked.has(prKey(repo, row.issue))).map(row => ({ repo, row })));
  return [...out, ...issues];
}

// The PR cards of a Needs you model that a live PR act leaves out, as In flight stand-ins: the same cards `dropNeeds`
// drops in client/RepoEngines.tsx, so every card that leaves Needs you this way has a stand-in.
export function actedCards(model: NeedsYouModel | null, acted: ReadonlyMap<number, PrActKind>): InFlightActed[] {
  return (model?.items ?? []).flatMap((it) => {
    const act = it.kind === "pr" ? acted.get(it.pr) : undefined;
    return it.kind === "pr" && act ? [{ pr: it.pr, title: it.title, issues: it.issues, updatedAt: it.updatedAt, act }] : [];
  });
}

// One typed fact of an In flight row (docs/design.md 2.3). Each fact names its class, its full text (`label`), the
// engine text when it says more (`detail`) and its short term for the tag line (`term`; null for a fact with no tag,
// such as `clears`). The builder reads each fact from its wire field and parses no English text to find the class.
type InFlightFactClass =
  | "step" | "retry" | "position" | "waitKind" | "queuePosition" | "reviewers" | "inbox"
  | "capacity" | "quota" | "paused" | "probe" | "reason" | "clears" | "attempt" | "queuePause";
// `coded` marks a reason whose term comes from the hold code (`merge.code`), so it can be the primary tag.
export type InFlightFact = { class: InFlightFactClass; label: string; detail?: string | null; term: string | null; coded?: boolean };
// The five tag groups (docs/design.md 2.3, Tag groups). Each fact class is in exactly one group.
export type InFlightGroup = "blocker" | "merge" | "review" | "agent" | "limits";
export const IN_FLIGHT_GROUP: Record<InFlightFactClass, InFlightGroup> = {
  reason: "blocker", clears: "blocker",
  step: "merge", retry: "merge", attempt: "merge", position: "merge",
  reviewers: "review",
  waitKind: "agent", queuePosition: "agent", inbox: "agent",
  capacity: "limits", quota: "limits", paused: "limits", probe: "limits", queuePause: "limits",
};
// The tag line shows the groups in this order; the details list them Blocker first.
const TAG_ORDER: readonly InFlightGroup[] = ["merge", "review", "agent", "limits", "blocker"];
const DETAIL_ORDER: readonly InFlightGroup[] = ["blocker", "merge", "review", "agent", "limits"];

// The term of each hold code (`HOLDS` in workflow/lib/engine/merge-queue.mjs). A code whose term would repeat the stage
// word has no entry: the stage chip already says it. `checks-pending` repeats only the CI running stage.
const BLOCKER_KEY = {
  "no-head": "inFlight.blocker.noHead",
  draft: "inFlight.blocker.draft",
  fork: "inFlight.blocker.fork",
  base: "inFlight.blocker.base",
  working: "inFlight.blocker.working",
  "no-approval": "inFlight.blocker.noApproval",
  reviewers: "inFlight.blocker.reviewers",
  "no-verdict": "inFlight.blocker.noVerdict",
  "later-words": "inFlight.blocker.laterWords",
  "verifier-mismatch": "inFlight.blocker.verifierMismatch",
  "verifier-needs-user": "inFlight.blocker.verifierNeedsUser",
  "checks-pending": "inFlight.blocker.checksPending",
  "no-checks": "inFlight.blocker.noChecks",
  "runtime-hold": "inFlight.blocker.runtimeHold",
  paused: "inFlight.blocker.paused",
  "implementer-turn": "inFlight.blocker.implementerTurn",
  "implementer-inbox": "inFlight.blocker.implementerInbox",
  "implementer-needs-user": "inFlight.blocker.implementerNeedsUser",
  "implementer-waiting": "inFlight.blocker.implementerWaiting",
  "implementer-paused": "inFlight.blocker.implementerPaused",
  refused: "inFlight.blocker.refused",
  "freshness-unknown": "inFlight.blocker.freshnessUnknown",
} as const;
const STAGE_CODES: ReadonlySet<string> = new Set(["blocked", "conflicting", "verifier-fail", "checks-red", "verifier-running", "backoff", "syncing"]);
// The short term of a reason: the term of its hold code, no term for a code that repeats the stage word, else `reason`
// (no code: an older engine, or a code this client does not know).
export function blockerTerm(code: string | null | undefined, stage: InFlightStage, t: Translate): string | null {
  if (!code) return t("inFlight.term.reason");
  if (STAGE_CODES.has(code) || (code === "checks-pending" && stage === "pending-ci")) return null;
  return Object.hasOwn(BLOCKER_KEY, code) ? t(BLOCKER_KEY[code as keyof typeof BLOCKER_KEY]) : t("inFlight.term.reason");
}
type AdmissionFact = {
  kind?: string | null; role?: string | null; busy?: number | null; cap?: number | null;
  provider?: string | null; window?: string | null; percent?: number | null;
  threshold?: number | null; resetsAt?: string | null; by?: string | null;
  probe?: { provider: string; run: string; issue: number | null; role: string | null; awaiting: "permission" | null; usage: "below" | "unknown" } | null;
} | null | undefined;

// The merge facts of a merge-queue row, as short parts of one line: the step (or when a back-off retries),
// the reason of a hold or a wait and what clears it, the attempt count, and the queue's pause. A part that repeats
// another is left out. A moving stage (merging, syncing, next) shows its step, not a reason.
// The step never repeats the stage word: the stage chip already says it.
const MOVING_STAGES: readonly InFlightStage[] = ["merging", "syncing", "next"];
const WAIT_KIND_KEY = {
  "ci-fix": "inFlight.fact.wait.ciFix",
  sync: "inFlight.fact.wait.sync",
  review: "inFlight.fact.wait.review",
  "review-fix": "inFlight.fact.wait.reviewFix",
  fix: "inFlight.fact.wait.fix",
} as const;
type InFlightWait = { kind: keyof typeof WAIT_KIND_KEY; position: number | null; why: string | null; fact?: AdmissionFact };
function legacyWaitFacts(wait: InFlightWait | null | undefined, t: Translate): string[] {
  if (!wait) return [];
  const out: string[] = [t(WAIT_KIND_KEY[wait.kind])];
  out.push(wait.position != null ? t("inFlight.fact.wait.position", { n: wait.position }) : t("inFlight.fact.wait.inbox"));
  if (wait.why) out.push(wait.why);
  return out;
}
function stepFact(n: number, of: number, t: Translate): string {
  if (n === 2) return t("inFlight.fact.step2", { n, of });
  if (n >= of) return t("inFlight.fact.step3", { n, of });
  return t("inFlight.fact.step1", { n, of });
}
const retryMinutes = (until: string, now: number): number => Math.max(1, Math.ceil((Date.parse(until) - now) / 60_000));
function stepOrRetry(stage: InFlightStage, merge: InFlightMerge | null, now: number, t: Translate): string | null {
  if (merge?.step) return stepFact(merge.step.n, merge.step.of, t);
  if (stage === "backing-off" && merge?.until) return t("inFlight.fact.retryIn", { minutes: retryMinutes(merge.until, now) });
  return null;
}
function legacyHoldFacts(stage: InFlightStage, merge: InFlightMerge | null, out: string[], t: Translate): void {
  if (MOVING_STAGES.includes(stage)) return;
  if (merge?.why && !out.includes(merge.why)) out.push(merge.why);
  const clears = merge?.clears ? t("inFlight.fact.clearsWhen", { clears: merge.clears }) : null;
  if (clears && !out.includes(clears)) out.push(clears);
  else if (stage === "conflict" && !merge?.clears) out.push(t("inFlight.fact.conflictClears"));
}
function legacyTailFacts(merge: InFlightMerge | null, out: string[], t: Translate): void {
  if (merge?.attempts) out.push(t("inFlight.fact.attempt", { n: merge.attempts, max: MERGE_ATTEMPTS }));
  if (merge?.paused && !out.includes(merge.paused)) out.push(t("inFlight.fact.paused", { reason: merge.paused }));
}
// The current joined line of a card, for the accessibility label and for a feed without structured facts.
export function inFlightFullText(stage: InFlightStage, merge: InFlightMerge | null, now: number, t: Translate, wait?: InFlightWait | null): string[] {
  const out: string[] = [];
  const head = stepOrRetry(stage, merge, now, t);
  if (head) out.push(head);
  if (stage === "queued") out.push(...legacyWaitFacts(wait ?? null, t));
  legacyHoldFacts(stage, merge, out, t);
  legacyTailFacts(merge, out, t);
  return out;
}

const factOf = (admission: { fact?: AdmissionFact } | null | undefined): AdmissionFact =>
  (admission?.fact ?? null) as AdmissionFact;
const inboxRefusalOf = (merge: InFlightMerge | null): AdmissionFact =>
  ((merge as { inbox?: { refusal?: AdmissionFact } | null } | null)?.inbox?.refusal ?? null) as AdmissionFact;
function capacityFactOf(wait: InFlightWait | null | undefined, merge: InFlightMerge | null): AdmissionFact {
  const w = factOf(wait);
  if (w?.kind === "capacity") return w;
  const r = inboxRefusalOf(merge);
  return r?.kind === "capacity" ? r : null;
}
function pausedFactOf(wait: InFlightWait | null | undefined, merge: InFlightMerge | null): AdmissionFact {
  const w = factOf(wait);
  if (w?.kind === "paused") return w;
  const r = inboxRefusalOf(merge);
  return r?.kind === "paused" ? r : null;
}
function quotaFactOf(wait: InFlightWait | null | undefined, merge: InFlightMerge | null): AdmissionFact {
  const w = factOf(wait);
  if (w?.kind === "quota") return w;
  const r = inboxRefusalOf(merge);
  return r?.kind === "quota" ? r : null;
}
function probeFactOf(wait: InFlightWait | null | undefined, merge: InFlightMerge | null): AdmissionFact {
  const w = factOf(wait);
  if (w?.kind === "probe") return w;
  const r = inboxRefusalOf(merge);
  return r?.kind === "probe" ? r : null;
}
const textOf = (v: unknown): string => (typeof v === "string" ? v : "");

// The typed facts of a card (docs/design.md 2.3.0). The builder reads the structured wire facts first and drops the
// repeats named in the inventory: capacity shows once (the wait fact wins over the inbox refusal), quota and a pause
// for one provider merge into one tag, and the nested quota text inside a pause string adds no second tag. A reviewer
// wait shows as one tag and the approval hint stays in the full text only. A row with no structured fact (an older
// engine) gets the same classes from its plain wire fields.
export type InFlightFactsInput = {
  stage: InFlightStage; merge: InFlightMerge | null; now: number; t: Translate;
  wait?: InFlightWait | null; timeZone?: string; locale?: string;
};
type FactCtx = InFlightFactsInput & {
  reviewers: { open: number; planned: number; statuses: string[] } | null;
  inbox: { count: number; kinds: string[] } | null;
  capacity: AdmissionFact; paused: AdmissionFact; quota: AdmissionFact; probe: AdmissionFact;
  out: InFlightFact[]; seen: Set<string>;
};
const ctxEmit = (ctx: FactCtx, key: string, fact: InFlightFact): void => {
  if (ctx.seen.has(key)) return;
  ctx.seen.add(key);
  ctx.out.push(fact);
};
function emitHead(ctx: FactCtx): void {
  const { stage, merge, now, t } = ctx;
  const head = stepOrRetry(stage, merge, now, t);
  if (!head) return;
  if (merge?.step) {
    const term = merge.step.n === 2 ? t("inFlight.term.step2", { n: merge.step.n, of: merge.step.of }) : head;
    ctxEmit(ctx, `step:${head}`, { class: "step", label: head, term });
  } else ctxEmit(ctx, `step:${head}`, { class: "retry", label: head, term: t("inFlight.term.retry", { minutes: retryMinutes(merge?.until ?? "", now) }) });
}
// The queue position of a Next row: `#2` on the tag line, `position 2` in the details.
function emitPosition(ctx: FactCtx): void {
  const { stage, merge, t } = ctx;
  if (stage !== "next" || !merge?.position) return;
  ctxEmit(ctx, "position", { class: "position", label: t("inFlight.row.position", { n: merge.position }), term: t("inFlight.term.position", { n: merge.position }) });
}
function emitQueue(ctx: FactCtx): void {
  const { stage, wait, t } = ctx;
  if (stage !== "queued" || !wait) return;
  const kind = t(WAIT_KIND_KEY[wait.kind]);
  ctxEmit(ctx, `waitKind:${wait.kind}`, { class: "waitKind", label: kind, term: wait.kind === "sync" ? t("inFlight.term.wait.sync") : kind });
  const place = wait.position != null ? t("inFlight.fact.wait.position", { n: wait.position }) : t("inFlight.fact.wait.inbox");
  ctxEmit(ctx, `queuePosition:${wait.position ?? "inbox"}`, {
    class: "queuePosition", label: place, term: wait.position != null ? place : t("inFlight.term.wait.inbox"),
  });
}
function emitReviewers(ctx: FactCtx): void {
  const { reviewers, merge, t } = ctx;
  if (!reviewers) return;
  ctxEmit(ctx, `reviewers:${reviewers.open}/${reviewers.planned}`, {
    class: "reviewers",
    label: t("inFlight.fact.tag.reviewers", { open: reviewers.open, planned: reviewers.planned, statuses: reviewers.statuses.join(", ") }),
    detail: merge?.why ?? null,
    term: t("inFlight.term.reviewers", { open: reviewers.open, planned: reviewers.planned }),
  });
}
function emitInbox(ctx: FactCtx): void {
  const { inbox, merge, t } = ctx;
  if (!inbox) return;
  ctxEmit(ctx, `inbox:${inbox.count}`, {
    class: "inbox",
    label: t("inFlight.fact.tag.inbox", { count: inbox.count, kinds: inbox.kinds.join(", ") }),
    detail: merge?.why && /event\(s\) waiting/.test(merge.why) ? merge.why : null,
    term: t("inFlight.term.inbox", { count: inbox.count }),
  });
}
function emitCapacity(ctx: FactCtx): void {
  const { capacity, wait, merge, t } = ctx;
  if (!capacity) return;
  const role = textOf(capacity.role);
  const busy = capacity.busy ?? 0;
  const cap = capacity.cap ?? 0;
  ctxEmit(ctx, `capacity:${role}`, {
    class: "capacity",
    label: t("inFlight.fact.tag.capacity", { busy, cap, role }),
    detail: (wait?.why && /^capacity:/.test(wait.why) ? wait.why : null) ?? (merge?.why && /^capacity:/.test(merge.why) ? merge.why : null),
    term: t("inFlight.term.capacity", { busy, cap }),
  });
}
const sameFactProvider = (paused: AdmissionFact, quota: AdmissionFact): boolean =>
  !paused || !quota || !paused.provider || !quota.provider || paused.provider === quota.provider;
type TagCtx = Pick<FactCtx, "t" | "timeZone" | "locale">;
const displayQuotaPercent = (quota: NonNullable<AdmissionFact>) => Math.round(quota.percent ?? 0);

// The quota tag in the board language. A quota without a reset time shows no time segment.
function quotaTagLabel(ctx: TagCtx, quota: NonNullable<AdmissionFact>): string {
  const provider = quota.provider ?? "";
  const window = quota.window ?? "";
  const percent = displayQuotaPercent(quota);
  if (!quota.resetsAt) return ctx.t("inFlight.fact.tag.quotaNoTime", { provider, window, percent });
  const time = whenText(quota.resetsAt, ctx.timeZone, ctx.locale);
  return ctx.t("inFlight.fact.tag.quota", { provider, window, percent, time });
}
// The pause tag in the board language. A pause without an actor shows no actor segment.
function pausedTagLabel(ctx: TagCtx, paused: NonNullable<AdmissionFact>): string {
  const provider = paused.provider ?? "";
  if (!paused.by) return ctx.t("inFlight.fact.tag.pausedNoBy", { provider });
  return ctx.t("inFlight.fact.tag.paused", { provider, by: paused.by });
}
// The merged pause-quota tag in the board language. A missing time or actor segment stays out of the tag, but the
// paused indicator always stays: without it the tag would read as an unpaused quota tag.
function mergedTagLabel(ctx: TagCtx, paused: NonNullable<AdmissionFact>, quota: NonNullable<AdmissionFact>): string {
  const provider = quota.provider ?? paused.provider ?? "";
  const window = quota.window ?? "";
  const percent = displayQuotaPercent(quota);
  const time = quota.resetsAt ? whenText(quota.resetsAt, ctx.timeZone, ctx.locale) : null;
  const by = paused.by;
  if (time && by) return ctx.t("inFlight.fact.tag.pausedQuota", { provider, window, percent, time, by });
  if (by) return ctx.t("inFlight.fact.tag.pausedQuotaNoTime", { provider, window, percent, by });
  if (time) return ctx.t("inFlight.fact.tag.pausedQuotaNoBy", { provider, window, percent, time });
  return ctx.t("inFlight.fact.tag.pausedQuotaNoTimeNoBy", { provider, window, percent });
}
function emitMergedPausedQuota(ctx: FactCtx, detail: string | null): boolean {
  const { paused, quota } = ctx;
  if (!paused || !quota || !sameFactProvider(paused, quota)) return false;
  const provider = quota.provider ?? paused.provider ?? "";
  ctxEmit(ctx, `pausedQuota:${provider}`, {
    class: "paused",
    label: mergedTagLabel(ctx, paused, quota),
    detail,
    term: ctx.t("inFlight.term.pausedQuota", { provider, percent: displayQuotaPercent(quota) }),
  });
  return true;
}
function emitPausedOnly(ctx: FactCtx, detail: string | null): void {
  const { paused, wait, merge } = ctx;
  if (!paused) return;
  ctxEmit(ctx, `paused:${paused.provider ?? ""}`, {
    class: "paused",
    label: pausedTagLabel(ctx, paused),
    detail: detail ?? wait?.why ?? merge?.why ?? null,
    term: ctx.t("inFlight.term.paused", { provider: paused.provider ?? "" }),
  });
}
function emitQuotaOnly(ctx: FactCtx, detail: string | null): void {
  const { quota } = ctx;
  if (!quota) return;
  ctxEmit(ctx, `quota:${quota.provider ?? ""}`, {
    class: "quota",
    label: quotaTagLabel(ctx, quota),
    detail,
    term: ctx.t("inFlight.term.quota", { provider: quota.provider ?? "", percent: displayQuotaPercent(quota) }),
  });
}
function emitPausedQuota(ctx: FactCtx): void {
  const { paused, quota, wait, merge } = ctx;
  if (!paused && !quota) return;
  const detail = [wait?.why, merge?.why].filter(Boolean).join(" · ") || null;
  if (emitMergedPausedQuota(ctx, detail)) return;
  emitPausedOnly(ctx, detail);
  if (!sameFactProvider(paused, quota) || !paused) emitQuotaOnly(ctx, detail);
}
// The recovery probe tag: the provider, the probe issue and a permission wait. The probe's own text is the English reason, so the tag replaces it.
function emitProbe(ctx: FactCtx): void {
  const { probe, wait, merge, t } = ctx;
  if (!probe) return;
  const fact = probe.probe;
  const provider = fact?.provider ?? probe.provider ?? "";
  const label = fact?.issue != null ? t("inFlight.fact.tag.probeIssue", { provider, issue: fact.issue }) : t("inFlight.fact.tag.probe", { provider });
  const permission = fact?.awaiting === "permission" ? t("inFlight.fact.tag.probePermission") : null;
  ctxEmit(ctx, `probe:${provider}`, {
    class: "probe",
    label: permission ? `${label} · ${permission}` : label,
    detail: wait?.why ?? merge?.why ?? null,
    term: permission ? t("inFlight.term.probePermission", { provider }) : t("inFlight.term.probe", { provider }),
  });
}
const isCovered = (ctx: Pick<FactCtx, "capacity" | "paused" | "quota" | "probe" | "reviewers" | "inbox">, s: string): boolean => {
  if (ctx.probe && /^quota:/.test(s) && s.includes("quota recovery probe")) return true;
  if (ctx.capacity && /^capacity:/.test(s)) return true;
  if ((ctx.paused || ctx.quota) && (/^paused:/.test(s) || /^quota:/.test(s) || s.includes("quota:"))) return true;
  if (ctx.reviewers && /waiting for \d+ of \d+ reviewer/.test(s)) return true;
  if (ctx.inbox && /event\(s\) waiting/.test(s)) return true;
  return false;
};
function emitReasons(ctx: FactCtx): void {
  const { stage, wait, merge, t } = ctx;
  // A queued job's reason has no hold code, so its term is `reason`.
  if (stage === "queued" && wait?.why && !isCovered(ctx, wait.why)) {
    ctxEmit(ctx, `reason:${wait.why}`, { class: "reason", label: wait.why, term: t("inFlight.term.reason") });
  }
  if (!MOVING_STAGES.includes(stage) && merge?.why && !isCovered(ctx, merge.why) && merge.why !== merge.paused) {
    ctxEmit(ctx, `reason:${merge.why}`, { class: "reason", label: merge.why, term: blockerTerm(merge.code, stage, t), coded: Boolean(merge.code && Object.hasOwn(BLOCKER_KEY, merge.code)) });
  }
}
function emitClearsTail(ctx: FactCtx): void {
  const { stage, merge, t } = ctx;
  // A moving stage shows no clears, but it keeps the attempt count and the queue pause like the full text does.
  if (!MOVING_STAGES.includes(stage)) {
    if (merge?.clears) {
      ctxEmit(ctx, `clears:${merge.clears}`, { class: "clears", label: t("inFlight.fact.clearsWhen", { clears: merge.clears }), term: null });
    } else if (stage === "conflict") {
      const label = t("inFlight.fact.conflictClears");
      ctxEmit(ctx, `clears:${label}`, { class: "clears", label, term: null });
    }
  }
  if (merge?.attempts) {
    const label = t("inFlight.fact.attempt", { n: merge.attempts, max: MERGE_ATTEMPTS });
    ctxEmit(ctx, `attempt:${label}`, { class: "attempt", label, term: t("inFlight.term.attempt", { n: merge.attempts, max: MERGE_ATTEMPTS }) });
  }
  if (merge?.paused) ctxEmit(ctx, `queuePause:${merge.paused}`, { class: "queuePause", label: t("inFlight.fact.paused", { reason: merge.paused }), term: t("inFlight.term.queuePause") });
}

// The primary tag of a row (docs/design.md 2.3, Primary and secondary): the index of the fact that the row waits on
// now, or -1. The first match wins: the moving step (or Next position, or back-off retry), a pause, a probe or quota,
// capacity, the term of the hold code, then the queue place of a Queued row. A reason without a code is never primary.
const MOVING_PRIMARY: Partial<Record<InFlightStage, InFlightFactClass>> = { merging: "step", syncing: "step", next: "position", "backing-off": "retry" };
export function primaryOf(stage: InFlightStage, facts: readonly InFlightFact[], code?: string | null): number {
  const at = (c: InFlightFactClass) => facts.findIndex((f) => f.class === c && f.term);
  const movingClass = MOVING_PRIMARY[stage];
  const moving = movingClass ? at(movingClass) : -1;
  if (moving >= 0) return moving;
  for (const c of ["paused", "queuePause", "probe", "quota", "capacity"] as const) {
    if (at(c) >= 0) return at(c);
  }
  if (code === "reviewers" && at("reviewers") >= 0) return at("reviewers");
  if (code === "implementer-inbox" && at("inbox") >= 0) return at("inbox");
  const coded = facts.findIndex((f) => f.class === "reason" && f.coded && f.term);
  if (coded >= 0) return coded;
  return stage === "queued" ? at("queuePosition") : -1;
}

// The tag line of a row: the primary fact (it joins the stage chip) and the secondary facts with a term, in group order.
export function inFlightTags(stage: InFlightStage, facts: readonly InFlightFact[], code?: string | null): { primary: InFlightFact | null; secondary: InFlightFact[] } {
  const p = primaryOf(stage, facts, code);
  const secondary = facts.filter((f, i) => i !== p && f.term)
    .sort((a, b) => TAG_ORDER.indexOf(IN_FLIGHT_GROUP[a.class]) - TAG_ORDER.indexOf(IN_FLIGHT_GROUP[b.class]));
  return { primary: p >= 0 ? facts[p] : null, secondary };
}

// Whether the details of a row add text that the collapsed row does not show (docs/design.md 2.3, The expand control).
// They do when a fact has no term (`clears`), when a fact's full text (`detail ?? label`) is not its term, or when the
// tag line hides facts behind `+N` (`hidden` > 0). Else the row has no expand control.
export function inFlightHasMore(facts: readonly InFlightFact[], hidden: number): boolean {
  return hidden > 0 || facts.some((f) => !f.term || (f.detail ?? f.label) !== f.term);
}

// Whether the tag line may report its hidden count to the row. Only a measured fit counts: while the hidden copies
// measure again, the row keeps the last count. A row with no secondary fact has nothing to measure, so it reports at once.
export const isReportable = (facts: number, measured: boolean, line: number): boolean => facts === 0 || (measured && line > 0);

// Whether the secondary fact at `index` has the ` · ` joiner before it. Both the visible line and its hidden copies use
// this one rule, so a measured width is the drawn width: the first fact has no joiner when no primary term precedes it.
export const hasDot = (index: number, hasPrimary: boolean): boolean => hasPrimary || index > 0;

// The details of an open row: one line for each group that has a fact, Blocker first. Each line holds the full texts of
// its group, joined by ` · `. The Blocker line keeps the clears text apart, for its own muted line.
type InFlightDetail ={ group: InFlightGroup; text: string; clears: string | null };
export function inFlightDetails(facts: readonly InFlightFact[]): InFlightDetail[] {
  return DETAIL_ORDER.flatMap((group) => {
    const mine = facts.filter((f) => IN_FLIGHT_GROUP[f.class] === group);
    if (!mine.length) return [];
    const texts = [...new Set(mine.filter((f) => f.class !== "clears").map((f) => f.detail ?? f.label))];
    const clears = mine.filter((f) => f.class === "clears").map((f) => f.label).join(" · ") || null;
    return [{ group, text: texts.join(" · "), clears }];
  });
}

// How many secondary tags fit on the one-line tag line, and the width of the stage chip (docs/design.md 2.3, Overflow).
// All widths are px, measured on hidden copies, so the result never feeds back into what it measures. `more` is the
// width of the `+N` count tag and `floor` the narrowest chip that keeps 48 px of its primary term. `line` is 0 until the
// line is measured: every tag then shows, and the line clips the rest.
type TagWidths ={ line: number; chip: number; floor?: number; tags: readonly number[]; more: number; gap: number };
export function fitTags({ line, chip, floor = 0, tags, more, gap }: TagWidths): { shown: number; chip: number } {
  if (line <= 0 || tags.reduce((s, w) => s + gap + w, chip) <= line) return { shown: tags.length, chip };
  if (!tags.length) return { shown: 0, chip: Math.max(floor, line) };
  let used = chip;
  let k = 0;
  while (k < tags.length && used + gap + tags[k] + gap + more <= line) {
    used += gap + tags[k];
    k++;
  }
  return { shown: k, chip: Math.max(floor, Math.min(chip, line - gap - more)) };
}

export function inFlightFacts(input: InFlightFactsInput): InFlightFact[] {
  const { stage, merge, now, t, wait, timeZone, locale } = input;
  const reviewers = (merge as { reviewers?: FactCtx["reviewers"] } | null)?.reviewers ?? null;
  const inbox = (merge as { inbox?: FactCtx["inbox"] } | null)?.inbox ?? null;
  const ctx: FactCtx = {
    stage, merge, now, t, wait: wait ?? null, timeZone, locale,
    reviewers, inbox,
    capacity: capacityFactOf(wait ?? null, merge),
    paused: pausedFactOf(wait ?? null, merge),
    quota: quotaFactOf(wait ?? null, merge),
    probe: probeFactOf(wait ?? null, merge),
    out: [], seen: new Set<string>(),
  };
  // A row of an older engine has no structured fact: each part still comes from its own wire field.
  emitHead(ctx);
  emitPosition(ctx);
  emitQueue(ctx);
  emitReviewers(ctx);
  emitInbox(ctx);
  emitCapacity(ctx);
  emitPausedQuota(ctx);
  emitProbe(ctx);
  emitReasons(ctx);
  emitClearsTail(ctx);
  return ctx.out;
}
