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

// One typed fact of an In flight card (docs/design.md 2.3). A tag shows a repeated fact class with one term per fact
// (step, retry, wait kind, queue position, reviewers, inbox, capacity, quota, paused). A field shows a short fact that
// only one card carries (reason, clears, attempt, queue pause). Legacy facts carry the current joined line of a feed
// without structured facts. Each fact names its class, its short label and its full detail text when the detail differs.
export type InFlightFactClass =
  | "step" | "retry" | "waitKind" | "queuePosition" | "reviewers" | "inbox"
  | "capacity" | "quota" | "paused" | "probe" | "reason" | "clears" | "attempt" | "queuePause" | "legacy";
export type InFlightFact = { class: InFlightFactClass; label: string; detail?: string | null };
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
function stepOrRetry(stage: InFlightStage, merge: InFlightMerge | null, now: number, t: Translate): string | null {
  if (merge?.step) return stepFact(merge.step.n, merge.step.of, t);
  if (stage === "backing-off" && merge?.until) return t("inFlight.fact.retryIn", { minutes: Math.max(1, Math.ceil((Date.parse(merge.until) - now) / 60_000)) });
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
// wait shows as one tag and the approval hint stays in the full text only. A row with no structured fact returns the
// legacy text facts, which render as the current joined line.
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
  const head = stepOrRetry(ctx.stage, ctx.merge, ctx.now, ctx.t);
  if (head) ctxEmit(ctx, `step:${head}`, { class: ctx.merge?.step ? "step" : "retry", label: head });
}
function emitQueue(ctx: FactCtx): void {
  const { stage, wait, t } = ctx;
  if (stage !== "queued" || !wait) return;
  ctxEmit(ctx, `waitKind:${wait.kind}`, { class: "waitKind", label: t(WAIT_KIND_KEY[wait.kind]) });
  ctxEmit(ctx, `queuePosition:${wait.position ?? "inbox"}`, {
    class: "queuePosition",
    label: wait.position != null ? t("inFlight.fact.wait.position", { n: wait.position }) : t("inFlight.fact.wait.inbox"),
  });
}
function emitReviewers(ctx: FactCtx): void {
  const { reviewers, merge, t } = ctx;
  if (!reviewers) return;
  ctxEmit(ctx, `reviewers:${reviewers.open}/${reviewers.planned}`, {
    class: "reviewers",
    label: t("inFlight.fact.tag.reviewers", { open: reviewers.open, planned: reviewers.planned, statuses: reviewers.statuses.join(", ") }),
    detail: merge?.why ?? null,
  });
}
function emitInbox(ctx: FactCtx): void {
  const { inbox, merge, t } = ctx;
  if (!inbox) return;
  ctxEmit(ctx, `inbox:${inbox.count}`, {
    class: "inbox",
    label: t("inFlight.fact.tag.inbox", { count: inbox.count, kinds: inbox.kinds.join(", ") }),
    detail: merge?.why && /event\(s\) waiting/.test(merge.why) ? merge.why : null,
  });
}
function emitCapacity(ctx: FactCtx): void {
  const { capacity, wait, merge, t } = ctx;
  if (!capacity) return;
  const role = textOf(capacity.role);
  ctxEmit(ctx, `capacity:${role}`, {
    class: "capacity",
    label: t("inFlight.fact.tag.capacity", { busy: capacity.busy ?? 0, cap: capacity.cap ?? 0, role }),
    detail: (wait?.why && /^capacity:/.test(wait.why) ? wait.why : null) ?? (merge?.why && /^capacity:/.test(merge.why) ? merge.why : null),
  });
}
const sameFactProvider = (paused: AdmissionFact, quota: AdmissionFact): boolean =>
  !paused || !quota || !paused.provider || !quota.provider || paused.provider === quota.provider;
type TagCtx = Pick<FactCtx, "t" | "timeZone" | "locale">;
// The quota tag in the board language. A quota without a reset time shows no time segment.
function quotaTagLabel(ctx: TagCtx, quota: NonNullable<AdmissionFact>): string {
  const provider = quota.provider ?? "";
  const window = quota.window ?? "";
  const percent = quota.percent ?? 0;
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
  const percent = quota.percent ?? 0;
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
  ctxEmit(ctx, `pausedQuota:${quota.provider ?? paused.provider ?? ""}`, {
    class: "paused",
    label: mergedTagLabel(ctx, paused, quota),
    detail,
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
  });
}
function emitQuotaOnly(ctx: FactCtx, detail: string | null): void {
  const { quota } = ctx;
  if (!quota) return;
  ctxEmit(ctx, `quota:${quota.provider ?? ""}`, {
    class: "quota",
    label: quotaTagLabel(ctx, quota),
    detail,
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
  const { stage, wait, merge } = ctx;
  if (stage === "queued" && wait?.why && !isCovered(ctx, wait.why)) {
    ctxEmit(ctx, `reason:${wait.why}`, { class: "reason", label: wait.why });
  }
  if (!MOVING_STAGES.includes(stage) && merge?.why && !isCovered(ctx, merge.why) && merge.why !== merge.paused) {
    ctxEmit(ctx, `reason:${merge.why}`, { class: "reason", label: merge.why });
  }
}
function emitClearsTail(ctx: FactCtx): void {
  const { stage, merge, t } = ctx;
  // A moving stage shows no clears, but it keeps the attempt count and the queue pause like the full text does.
  if (!MOVING_STAGES.includes(stage)) {
    if (merge?.clears) {
      ctxEmit(ctx, `clears:${merge.clears}`, { class: "clears", label: t("inFlight.fact.clearsWhen", { clears: merge.clears }) });
    } else if (stage === "conflict") {
      const label = t("inFlight.fact.conflictClears");
      ctxEmit(ctx, `clears:${label}`, { class: "clears", label });
    }
  }
  if (merge?.attempts) {
    const label = t("inFlight.fact.attempt", { n: merge.attempts, max: MERGE_ATTEMPTS });
    ctxEmit(ctx, `attempt:${label}`, { class: "attempt", label });
  }
  if (merge?.paused) ctxEmit(ctx, `queuePause:${merge.paused}`, { class: "queuePause", label: t("inFlight.fact.paused", { reason: merge.paused }) });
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
  const structured = Boolean(reviewers || inbox || ctx.capacity || ctx.paused || ctx.quota || ctx.probe);
  if (!structured) return inFlightFullText(stage, merge, now, t, wait).map((label) => ({ class: "legacy", label }));
  emitHead(ctx);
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
