// For you › In flight as the client shows it (docs/design.md 2.3). The server orders and stages the rows
// (shared/for-you.mjs); these helpers decide no group. They only lay the user's own just-sent acts over the rows.
import { IN_FLIGHT_STAGES } from "../shared/for-you.mjs";
import { sameName } from "../shared/helpers.mjs";
import { MERGE_ATTEMPTS, type InFlightMerge, type InFlightRow } from "../shared/panel.ts";
import type { PrActKind } from "./applied.ts";
import { prKey } from "./needs-you.ts";

export type InFlightStage = InFlightRow["stage"];
export type InFlightItem = { repo: string; row: InFlightRow };

// The stage a PR act puts a PR in until the server places it: an approval waits for the engine, an accepted design
// is worked on, and a revise request goes back to its agent.
const ACT_STAGE: Record<PrActKind, InFlightStage> = { approve: "approved", own: "approved", accept: "coding", revise: "changes-requested" };
const rank = (s: InFlightStage) => (IN_FLIGHT_STAGES as readonly string[]).indexOf(s);

// The rows of every source, in the server order. A row whose PR Needs you shows is left out, so no PR shows two times.
// A PR the user just acted on (client/applied.ts) leaves Needs you at once, before the next push places it. Until then
// it shows here, at the place of its act's stage, so it never shows in neither group.
export function inFlightShown(
  sources: readonly { repo: string; inFlight: readonly InFlightRow[] | null }[],
  needs: ReadonlySet<string>,
  acted: readonly { repo: string; number: number; title: string; issues?: number[]; updatedAt?: string; optimistic?: PrActKind }[],
): InFlightItem[] {
  const out: InFlightItem[] = sources.flatMap((s) => (s.inFlight ?? []).filter((r) => !needs.has(prKey(s.repo, r.pr))).map((row) => ({ repo: s.repo, row })));
  const shown = new Set(out.map((x) => prKey(x.repo, x.row.pr)));
  for (const pr of acted) {
    const key = prKey(pr.repo, pr.number);
    if (!pr.optimistic || shown.has(key) || needs.has(key)) continue;
    // Only a repository the feed answered for: a PR of another repository has no In flight group here.
    if (!sources.some((s) => s.inFlight && sameName(s.repo, pr.repo))) continue;
    shown.add(key);
    const stage = ACT_STAGE[pr.optimistic];
    const row: InFlightRow = { pr: pr.number, title: pr.title, stage, reason: "", position: 0, merge: null, issues: pr.issues ?? [], updatedAt: pr.updatedAt ?? null };
    const at = out.findIndex((x) => rank(x.row.stage) > rank(stage));
    out.splice(at < 0 ? out.length : at, 0, { repo: pr.repo, row });
  }
  return out;
}

// The merge facts of a merge-queue row, as short parts of one line: the engine's step (or when a back-off retries),
// the reason of a hold or a back-off, the attempt count, and the queue's pause. A part that repeats another is left out.
export function inFlightFacts(stage: InFlightStage, merge: InFlightMerge | null, now: number): string[] {
  if (!merge) return [];
  const out: string[] = [];
  if (merge.step) out.push(`${merge.step.n}/${merge.step.of} ${merge.step.doing}`);
  else if (stage === "backing-off" && merge.until) out.push(`retry in ${Math.max(1, Math.ceil((Date.parse(merge.until) - now) / 60_000))} m`);
  if ((stage === "held" || stage === "backing-off") && merge.why) out.push(merge.why);
  if (merge.attempts) out.push(`attempt ${merge.attempts} of ${MERGE_ATTEMPTS}`);
  if (merge.paused && !out.includes(merge.paused)) out.push(`paused: ${merge.paused}`);
  return out;
}
