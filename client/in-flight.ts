// For you › In flight as the client shows it (docs/design.md 2.3). The server orders and stages the rows
// (shared/for-you.mjs); these helpers decide no group. They only lay the user's own just-sent acts over the rows.
import { IN_FLIGHT_STAGES } from "../shared/for-you.mjs";
import { MERGE_ATTEMPTS, type InFlightMerge, type InFlightRow } from "../shared/panel.ts";
import type { PrActKind } from "./applied.ts";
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
type InFlightWait = { kind: keyof typeof WAIT_KIND_KEY; position: number | null; why: string | null };
function inFlightWaitFacts(wait: InFlightWait | null | undefined, t: Translate): string[] {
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
function holdFacts(stage: InFlightStage, merge: InFlightMerge | null, out: string[], t: Translate): void {
  if (MOVING_STAGES.includes(stage)) return;
  if (merge?.why && !out.includes(merge.why)) out.push(merge.why);
  const clears = merge?.clears ? t("inFlight.fact.clearsWhen", { clears: merge.clears }) : null;
  if (clears && !out.includes(clears)) out.push(clears);
  else if (stage === "conflict" && !merge?.clears) out.push(t("inFlight.fact.conflictClears"));
}
function tailFacts(merge: InFlightMerge | null, out: string[], t: Translate): void {
  if (merge?.attempts) out.push(t("inFlight.fact.attempt", { n: merge.attempts, max: MERGE_ATTEMPTS }));
  if (merge?.paused && !out.includes(merge.paused)) out.push(t("inFlight.fact.paused", { reason: merge.paused }));
}
export function inFlightFacts(stage: InFlightStage, merge: InFlightMerge | null, now: number, t: Translate, wait?: InFlightWait | null): string[] {
  const out: string[] = [];
  const head = stepOrRetry(stage, merge, now, t);
  if (head) out.push(head);
  if (stage === "queued") out.push(...inFlightWaitFacts(wait ?? null, t));
  holdFacts(stage, merge, out, t);
  tailFacts(merge, out, t);
  return out;
}
