// The Checks and Verifier chips of a PR on the Reviews tab (docs/design.md 2.3).
import type { Pr } from "../shared/contracts";
import { Chip, useUi } from "./kit";

// The verifier's verdict on the head (its Verdict:* label), shown on code reviews: an icon and a word in the status
// color, so it never reads from color alone. None in a repository without verdict labels.
const VERDICTS = {
  pass: { icon: "ShieldCheck", color: "statusSuccess", text: "Pass", label: "Verification passed" },
  fail: { icon: "ShieldX", color: "statusDanger", text: "Fail", label: "Verification failed" },
  none: { icon: "Shield", color: "foregroundMuted", text: "None", label: "No verdict" },
} as const;
// Code reviews only: a design review (a draft, or an accepted design still labeled PendingDesign) has no verdict.
export const verdictShown = (pr: Pr) => !pr.draft && pr.state !== "PendingDesign" && (pr.column === "review" || pr.column === "revise");

export const CHECKS: Record<Pr["checks"], { icon: string; color: "statusSuccess" | "statusDanger" | "statusWarning"; text: string } | null> = {
  pass: { icon: "CircleCheck", color: "statusSuccess", text: "Checks passed" },
  fail: { icon: "CircleX", color: "statusDanger", text: "Checks failed" },
  pending: { icon: "CircleDashed", color: "statusWarning", text: "Checks running" },
  none: null,
};
const CHECK_WORD = { pass: "Passed", fail: "Failed", pending: "Running" } as const;

// `hidePending`: the row's waiting chip already says the checks are running.
export function ChecksChip({ pr, hidePending = false }: { pr: Pr; hidePending?: boolean }) {
  const { c } = useUi();
  const check = CHECKS[pr.checks];
  if (!check || (hidePending && pr.checks === "pending")) return null;
  return <Chip icon={check.icon} tone={c[check.color]} label={CHECK_WORD[pr.checks as keyof typeof CHECK_WORD]} />;
}

export function VerdictChip({ pr }: { pr: Pr }) {
  const { c } = useUi();
  const v = pr.verdict && verdictShown(pr) ? VERDICTS[pr.verdict] : null;
  if (!v) return null;
  return <Chip icon={v.icon} tone={c[v.color]} label={v.text} />;
}
