// What the review sheet summary shows once (docs/design.md 2.3.3). Pure functions, so the rules are testable.
// The facts box already says "Checks passed" and the verifier verdict; the summary adds a check list or a verdict only
// when it holds a fact the box does not.
import type { Pr, PrSummary } from "../shared/contracts";
import { hasMarker, reportBlockOf } from "../shared/markers.mjs";
import type { MessageKey } from "./i18n";

type SummaryCheck = PrSummary["checks"][number];

const FAILING = new Set(["failure", "error", "timed_out", "cancelled", "action_required", "startup_failure"]);
const PASSING = new Set(["success", "pass", "neutral", "skipped"]);

export type CheckClass = "failing" | "passing" | "running";

// The same split as `checksOf` in server/logic.ts: any state that is not a failure or a pass counts as running.
export function classifyCheck(state: string): CheckClass {
  const s = state.toLowerCase();
  if (FAILING.has(s)) return "failing";
  return PASSING.has(s) ? "passing" : "running";
}

// True when the per-check list adds a fact: a failed or running check, in the list or in the PR's own rollup.
export function hasAttentionCheck(checks: SummaryCheck[], prChecks: Pr["checks"]): boolean {
  return prChecks === "fail" || prChecks === "pending" || checks.some((c) => classifyCheck(c.state) !== "passing");
}

const ORDER: Record<CheckClass, number> = { failing: 0, running: 1, passing: 2 };

// Failing first, then running, then passing. The sort is stable, so the order of GitHub holds inside a group.
export function orderSummaryChecks(checks: SummaryCheck[]): SummaryCheck[] {
  return [...checks].sort((a, b) => ORDER[classifyCheck(a.state)] - ORDER[classifyCheck(b.state)]);
}

export type VerdictDisplay =
  | { kind: "markdown"; text: string }
  | { kind: "status"; key: MessageKey }
  | null;

const STATUS_KEYS: Record<string, MessageKey> = {
  pass: "review.verdict.pass",
  fail: "review.verdict.fail",
  none: "review.verdict.none",
};

// The top-level list items under a heading of a report, without `none` items.
function sectionItems(text: string, heading: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => new RegExp(`^#{1,6}\\s*${heading}\\b`, "i").test(l));
  if (at < 0) return [];
  const items: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,6}\s/.test(l) || /^```/.test(l)) break;
    const m = /^\s*(?:[-*]|\d+[.)])\s+(.*\S)/.exec(l);
    if (m) items.push(m[1]);
  }
  return items.filter((i) => !/^none\b/i.test(i));
}

// The report block is machine text: the board shows the prose around it.
const withoutReportBlock = (text: string) => text.replace(/```apm-report[ \t]*\r?\n[\s\S]*?\r?\n?```/g, "").trim();

// `verdictText` is the latest verdict comment of the summary. `verifierChipShown`: the facts box has a Verifier chip,
// which already says pass or fail in `report.language`. Returns the comment as Markdown when it adds findings, a
// localized status word when the box has no chip and the comment says nothing more, or null.
export function verdictSummaryDisplay(verdictText: string | null | undefined, verifierChipShown: boolean): VerdictDisplay {
  const text = (verdictText ?? "").trim();
  if (!text) return null;
  const status = (word: string): VerdictDisplay => (verifierChipShown ? null : { kind: "status", key: STATUS_KEYS[word] });
  if (hasMarker(text, "report")) {
    const report = reportBlockOf(text);
    const word = report?.status;
    if (word === "pass") {
      const findings = sectionItems(text, "Blocking").length + sectionItems(text, "Nits").length;
      return findings ? { kind: "markdown", text: withoutReportBlock(text) } : status("pass");
    }
    // A failing or needs-user report, or one the board cannot read, holds the reason: show it.
    return { kind: "markdown", text: withoutReportBlock(text) || text };
  }
  const bare = /^[`*_\s]*(pass|fail|none)[`*_\s.]*$/i.exec(text);
  if (bare) return status(bare[1].toLowerCase());
  return { kind: "markdown", text };
}
