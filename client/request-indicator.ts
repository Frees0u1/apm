// The one status of the Requests indicator (client/Requests.tsx): the words, the accessible label and the count all
// read this result. Pure and node-importable (no react-native), so test/request-indicator.test.ts runs it.
//
// Priority: failed, then preview, then filing, then drafting, then idle. `count` is the number of rows in that status.
export type IndicatorKind = "failed" | "preview" | "filing" | "drafting" | "idle";
export type IndicatorStatus = { kind: IndicatorKind; count: number };

const ORDER = ["failed", "preview", "filing", "drafting"] as const;

export function indicatorStatus(rows: readonly { status: string }[]): IndicatorStatus {
  for (const kind of ORDER) {
    const count = rows.filter((r) => r.status === kind).length;
    if (count) return { kind, count };
  }
  return { kind: "idle", count: 0 };
}

// Message keys of the words and of the accessible label for each status. A preview request reads "to review".
export const INDICATOR_WORDS = {
  failed: "requests.indicator.failed",
  preview: "requests.indicator.review",
  filing: "requests.indicator.filing",
  drafting: "requests.indicator.drafting",
  idle: "requests.indicator.idle",
} as const;

export const INDICATOR_A11Y = {
  failed: "requests.indicator.failedA11y",
  preview: "requests.indicator.reviewA11y",
  filing: "requests.indicator.filingA11y",
  drafting: "requests.indicator.draftingA11y",
  idle: "requests.indicator.idle",
} as const;
