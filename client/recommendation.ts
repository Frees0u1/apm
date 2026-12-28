// The recommendation mark of a decision card (docs/design.md 9.3.1): pure helpers, no react-native, so `node --test` runs them.
import type { WireMessage } from "../shared/i18n/render.mjs";
import type { Translate } from "./i18n/index.ts";
export type Rec = { option: string; why: string; by: string | null; at: string };
type MessageRenderer = (msg: WireMessage | null | undefined, fallback: string) => string;

// The question of a decision card: strips the panel's trailing refusal line (rendered on its own line) and renders the
// engine message when present, else the English text.
export function decisionQuestion(
  d: { question: string; questionMsg?: WireMessage | null; refused?: string | null },
  render: MessageRenderer,
): string {
  const raw = d.refused ? d.question.replace(/\nLast answer refused: [\s\S]*$/, "") : d.question;
  return render(d.questionMsg, raw);
}

// The title of a decision card: renders titleMsg when present, else the English title (or null when neither is set).
export function decisionTitleText(
  d: { title?: string | null; titleMsg?: WireMessage | null },
  render: MessageRenderer,
): string | null {
  if (!d.title && !d.titleMsg) return null;
  return render(d.titleMsg, d.title ?? "") || null;
}

// The command an option lets a run repeat, and for which run (workflow/spec/permissions.md, "Decision grants"): the full
// pattern, never cut, so the maintainer reads exactly what the answer allows. A worker's option applies to the run that the
// answer starts (`resume`); a supervisor's proposal names its run. Null for an option with no `allows`.
export function allowsText(allows: { pattern: string; run: string } | null | undefined, t: Translate): string | null {
  if (!allows) return null;
  const scope = allows.run === "resume" ? t("needsYou.decision.allowsResume") : t("needsYou.decision.allowsRun", { run: allows.run });
  return t("needsYou.decision.allows", { pattern: allows.pattern, scope });
}

// Who recommends: the overseer or supervisor is "Supervisor"; any other role is named; nobody named gives "Recommended".
export function recAttribution(by: string | null, t: Translate): string {
  if (!by) return t("review.rec.recommended");
  const who = by.startsWith("overseer") || by.startsWith("supervisor") ? t("review.rec.supervisor") : by[0].toUpperCase() + by.slice(1);
  return t("review.rec.recommends", { who });
}

// The label a decision choice shows beside its own control: the identifier plus the label for a report option
// (an A to F id or a number id, the same identifier the report and `apm-flow decide` use), else the plain label.
export function displayOptionLabel(id: string, label: string): string {
  return /^[A-F]$/.test(id) || /^\d+$/.test(id) ? `${id}. ${label}` : label;
}

export type OptionPart = "divider" | "heading" | "mark" | "body" | "control";

// The parts of each decision option, in render order. On compact widths an option starts with a divider (all but the
// first), then its heading, then its own recommendation mark, then the effect with pros and cons, then its control.
// On wide widths the order stays as it was: body, control, mark, with no divider and no heading (the body has the label).
export function decisionOptionParts(
  options: readonly { id: string }[],
  markedOption: string | null,
  compact: boolean,
): { id: string; parts: OptionPart[] }[] {
  return options.map((o, i) => {
    const marked = o.id === markedOption;
    if (!compact) return { id: o.id, parts: marked ? ["body", "control", "mark"] : ["body", "control"] };
    const parts: OptionPart[] = [];
    if (i > 0) parts.push("divider");
    parts.push("heading");
    if (marked) parts.push("mark");
    parts.push("body", "control");
    return { id: o.id, parts };
  });
}

const WORKFLOW_OPTION_IDS = new Set(["reply", "block", "park", "hold", "wait", "drop", "mine"]);

// Whether a card shows its worker choices as lettered bubbles with one row of letter buttons: an ask of a worker that
// has at least one comparable choice. A card of the engine keeps its own layout.
export function usesChoiceBubbles(d: { kind: string }, choices: readonly unknown[]): boolean {
  return d.kind === "ask" && choices.length > 0;
}

// The letter each choice shows on its bubble and its button. A record whose ids are all unique A to F ids keeps them, so the
// letter is the identifier the report and `apm-flow decide` use. Any other record (number ids, named ids, more than six
// choices) gets letters in display order, then a number after Z, so every label is unique. The letter is a display
// label only: a button answers with the original id.
export function choiceLetters(choices: readonly { id: string }[]): Map<string, string> {
  const ids = choices.map((o) => o.id);
  if (ids.every((id) => /^[A-F]$/.test(id)) && new Set(ids).size === ids.length) return new Map(ids.map((id) => [id, id]));
  return new Map(choices.map((o, i) => [o.id, i < 26 ? String.fromCharCode(65 + i) : String(i + 1)]));
}

// The fields that a tap on a choice sends with `apm.decide`: the original option id, and the trimmed note when the shared
// note field is open as a note field (`noteOpen`) and has text. The field of a reply or another required answer is that
// answer itself, so the caller passes `noteOpen` false for it.
export function choiceDecideInput(optionId: string, note: string, noteOpen: boolean): { option: string; note?: string } {
  const typed = noteOpen ? note.trim() : "";
  return typed ? { option: optionId, note: typed } : { option: optionId };
}

// Whether a finished answer clears the shared note: only a sent answer (`sent` true) that took the note from the field.
// A refused answer keeps the text, so the maintainer can send it again.
export function clearsNote(sent: boolean, noteOnly: boolean): boolean {
  return sent && noteOnly;
}

// The pattern a rule-gap card shows in its field: the draft the user typed for the same proposed pattern, else the proposal.
// A draft typed for an older proposal is dropped when the engine proposes a new pattern.
export function ruleGapDraft(d: { context?: { pattern?: string | null } | null }, kept: { base: string; text: string } | undefined): string {
  const proposed = d.context?.pattern ?? "";
  return kept && kept.base === proposed ? kept.text : proposed;
}

// The fields a card sends with `apm.decide` besides the id: the option, and for Allow on a rule-gap card the trimmed
// pattern from the field. Returns null when Allow has a blank pattern (the card keeps Allow off). Ignore and every
// other card send no pattern.
// An unedited Allow sends no pattern, so the engine applies the pattern of the card as before (it refuses a pattern
// that it would not propose itself, for example one for `npx`).
export function ruleGapDecideInput(d: { kind: string; context?: { pattern?: string | null } | null }, optionId: string, draft: string): { option: string; pattern?: string } | null {
  if (d.kind !== "rule-gap" || optionId !== "allow") return { option: optionId };
  const pattern = draft.trim();
  if (!pattern) return null;
  return pattern === (d.context?.pattern ?? "").trim() ? { option: optionId } : { option: optionId, pattern };
}

// A value of the facts that reads the same in every language: a model id (`provider` or `provider/model`).
const MODEL_ID = /^[^\s/]+(\/[^\s/]+)?$/;
const MODEL_JOIN = " or ";
const neutralValue = (v: string): boolean => v.split(MODEL_JOIN).every((part) => MODEL_ID.test(part));

// The fact lines of the details of a decision card (original, proposed, quota). No line shows when the proposal is
// absent or equals the original. A value shows when it is language-neutral (a model id, or a list of model ids that
// the engine joined with " or ", which shows with the localized joiner) or when the board language is English. Engine
// prose has no translation, so on another language its line is left out.
export function decisionFactLines(
  facts: { original?: string | null; proposed?: string | null; quota?: string | null } | null | undefined,
  lang: string,
  t: Translate,
): string[] {
  if (!facts || !facts.proposed || facts.proposed === facts.original) return [];
  const english = lang.split("-")[0].toLowerCase() === "en";
  const line = (key: "needsYou.decision.original" | "needsYou.decision.proposed" | "needsYou.decision.quota", value: string | null | undefined): string[] => {
    if (!value) return [];
    if (neutralValue(value)) return [t(key, { value: value.split(MODEL_JOIN).join(t("needsYou.decision.listOr")) })];
    return english ? [t(key, { value })] : [];
  };
  return [...line("needsYou.decision.original", facts.original), ...line("needsYou.decision.proposed", facts.proposed), ...line("needsYou.decision.quota", facts.quota)];
}

// How the decision card groups its options: the comparable choices stay open, the workflow controls (Reply, Park,
// Give up, Use my session) sit in one row of quiet buttons, and Close issue as not planned joins that row with its
// confirmation. The primary choice is the recommended choice when the recommendation names one, else the first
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
