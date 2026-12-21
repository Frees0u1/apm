// The recommendation mark of a decision card (docs/design.md 9.3.1): pure helpers, no react-native, so `node --test` runs them.
export type Rec = { option: string; why: string; by: string | null; at: string };

// Who recommends: the overseer or supervisor is "Supervisor"; any other role is named; nobody named gives "Recommended".
export function recAttribution(by: string | null): string {
  if (!by) return "Recommended";
  const who = by.startsWith("overseer") || by.startsWith("supervisor") ? "Supervisor" : by[0].toUpperCase() + by.slice(1);
  return `${who} recommends`;
}

// The label a decision choice shows beside its own control: the identifier plus the label for a report option
// (an A to F id or a number id, the same identifier the report and `apm-flow decide` use), else the plain label.
export function displayOptionLabel(id: string, label: string): string {
  return /^[A-F]$/.test(id) || /^\d+$/.test(id) ? `${id}. ${label}` : label;
}

const WORKFLOW_OPTION_IDS = new Set(["reply", "block", "park", "hold", "wait", "drop", "mine"]);

// How the decision card groups its options: the comparable choices stay open, the workflow controls (Reply, Park,
// Give up, Use my session) sit apart under the actions disclosure, and Close issue as not planned stands alone with
// its confirmation. The primary choice is the recommended choice when the recommendation names one, else the first
// choice; workflow controls and the close option are never primary.
export function groupDecisionOptions<T extends { id: string }>(
  options: readonly T[],
  recommendedOption?: string | null,
): { choices: T[]; workflow: T[]; closeOption: T | null; primary: T | null } {
  const closeOption = options.find((o) => o.id === "close") ?? null;
  const rest = closeOption ? options.filter((o) => o !== closeOption) : [...options];
  const workflow = rest.filter((o) => WORKFLOW_OPTION_IDS.has(o.id));
  const choices = rest.filter((o) => !WORKFLOW_OPTION_IDS.has(o.id));
  const recommended = recommendedOption ? (choices.find((o) => o.id === recommendedOption) ?? null) : null;
  return { choices, workflow, closeOption, primary: recommended ?? choices[0] ?? null };
}
