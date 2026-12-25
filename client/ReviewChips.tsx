// The Checks and Verifier chips of a PR on the For you tab (docs/design.md 2.3).
import type { Pr } from "../shared/contracts";
import { useT, type MessageKey } from "./i18n";
import { Chip, useUi } from "./kit";

// The verifier's verdict on the head (its Verdict:* label), shown on code reviews: an icon and a word in the status
// color, so it never reads from color alone. None in a repository without verdict labels.
const VERDICTS = {
  pass: { icon: "ShieldCheck", color: "statusSuccess", textKey: "review.verdict.pass" },
  fail: { icon: "ShieldX", color: "statusDanger", textKey: "review.verdict.fail" },
  none: { icon: "Shield", color: "foregroundMuted", textKey: "review.verdict.none" },
} as const satisfies Record<string, { icon: string; color: string; textKey: MessageKey }>;
// Code reviews only: a design review (a draft, or an accepted design still labeled PendingDesign) has no verdict.
export const verdictShown = (pr: Pr) => !pr.draft && pr.state !== "PendingDesign" && (pr.column === "review" || pr.column === "revise");

export const CHECKS: Record<Pr["checks"], { icon: string; color: "statusSuccess" | "statusDanger" | "statusWarning"; textKey: MessageKey } | null> = {
  pass: { icon: "CircleCheck", color: "statusSuccess", textKey: "review.checks.passed" },
  fail: { icon: "CircleX", color: "statusDanger", textKey: "review.checks.failed" },
  pending: { icon: "CircleDashed", color: "statusWarning", textKey: "review.checks.running" },
  none: null,
};
const CHECK_WORD = { pass: "review.checks.wordPassed", fail: "review.checks.wordFailed", pending: "review.checks.wordRunning" } as const satisfies Record<string, MessageKey>;

// `hidePending`: the row's waiting chip already says the checks are running.
export function ChecksChip({ pr, hidePending = false }: { pr: Pr; hidePending?: boolean }) {
  const { c } = useUi();
  const t = useT();
  const check = CHECKS[pr.checks];
  if (!check || (hidePending && pr.checks === "pending")) return null;
  return <Chip icon={check.icon} tone={c[check.color]} label={t(CHECK_WORD[pr.checks as keyof typeof CHECK_WORD])} />;
}

export function VerdictChip({ pr }: { pr: Pr }) {
  const { c } = useUi();
  const t = useT();
  const v = pr.verdict && verdictShown(pr) ? VERDICTS[pr.verdict] : null;
  if (!v) return null;
  return <Chip icon={v.icon} tone={c[v.color]} label={t(v.textKey)} />;
}
