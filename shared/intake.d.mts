export const INTAKE_STATES: readonly ["Triage", "Backlog"];
export const DUPLICATE_TITLE_MODES: readonly ["warn", "error", "off"];
export const LANGUAGE_TAG: RegExp;
export const LABEL_GROUPS: readonly ["state", "priority", "size", "mode", "source", "verdict", "area", "custom"];
export const SUGGESTED_GROUPS: string[];
export const SINGLE_VALUE_GROUPS: string[];

export type IntakeLabel = { name: string; group: string; description?: string };
export type LabelConflict = { group: string; labels: string[] };
export type LabelCheck = { labels: string[]; stale: string[]; conflicts: LabelConflict[] };
export type DraftRecheck = { type: string | null; state: string; labels: string[]; text: string };
export type TypeDiscrepancy = { requested: string; observed: string | null };

export type DuplicateTitleMode = (typeof DUPLICATE_TITLE_MODES)[number];

export type OpenIssueCandidate = {
  number: number;
  title?: string | null;
  state?: string | null;
  githubState?: string | null;
  pull_request?: unknown;
  html_url?: string | null;
  url?: string | null;
  body?: string | null;
};

export type IntakeConfig = {
  labels?: readonly IntakeLabel[];
  issueTypes?: readonly string[];
  intake?: { state?: string; duplicateTitle?: DuplicateTitleMode };
  dependsPattern?: string;
};

export type IntakeDraftInput = {
  title?: string | null;
  body?: string | null;
  type?: string | null;
  state?: string | null;
  labels?: readonly string[] | null;
  mode?: string | null;
};

export type IntakeDraftValidation = {
  ok: boolean;
  errors: string[];
  normalized: {
    title: string;
    body: string;
    type: string | null;
    state: string;
    labels: string[];
    mode: string | null;
    createLabels: string[];
  };
};

export type RequestedIssueMeta = {
  type?: string | null;
  state?: string | null;
  priority?: string | null;
  labels?: readonly string[] | null;
  parent?: number | null;
  milestone?: string | number | null;
  projects?: readonly string[] | null;
  dependencies?: readonly number[] | null;
};

export type ObservedIssueMeta = {
  number?: number;
  url?: string | null;
  title?: string | null;
  githubState?: "open" | "closed" | null;
  type?: string | null;
  labels?: readonly string[] | null;
  state?: string | null;
  priority?: string | null;
  parent?: number | null;
  milestone?: string | number | null;
  projects?: readonly string[] | null;
  dependencies?: readonly number[] | null;
};

export type VerifyDifference = {
  field: string;
  requested: unknown;
  observed: unknown;
  message: string;
};

export type VerifyIntakeResult = {
  ok: boolean;
  observed: {
    type: string | null;
    state: string | null;
    priority: string | null;
    priorities: string[];
    parent: number | null;
    milestone: string | number | null;
    projects: string[];
    dependencies: number[];
  };
  differences: VerifyDifference[];
};

export const REQUEST_ID: RegExp;
export function appendRequestMarker(body: string, id: string): string;
export function requestMarker(id: string): string;
export function stripMarkers(s: string): string;
export function markerOf(body: string | null | undefined): string | null;
export const LEADING_AGENT_PREFIX: RegExp;
export function normalizeTitle(title: string | null | undefined): string;
export function findDuplicateOpenIssues<T extends OpenIssueCandidate>(
  title: string | null | undefined,
  openIssues: readonly T[] | null | undefined,
): T[];
export function checkLabels(labels: string[], catalog: IntakeLabel[]): LabelCheck;
export function labelConflictText(conflicts: LabelConflict[]): string;
export function labelConflictProblem(labels: string[], catalog: IntakeLabel[]): string | null;
export function labelRecheck(labels: string[], catalog: IntakeLabel[]): { labels: string[]; text: string } | null;
export function draftRecheck(
  prev: { type?: string | null; state?: string },
  next: { type: string | null; state: string },
  labels: string[],
  catalog: IntakeLabel[],
): DraftRecheck | null;
export function createLabels(state: string, suggested: string[]): string[];
export function patchLabels(current: string[], states: string[], allowed: string[], answer: string[]): string[];
export function issueTypeOf(issueTypes: string[], answer: string | null, formType: string | null): string | null;
export function typeDiscrepancyOf(
  issueTypes: readonly string[],
  requested: string | null,
  observed: string | null,
): TypeDiscrepancy | null;
export function reconcileTypeDiscrepancy(
  discrepancy: TypeDiscrepancy | null | undefined,
  observed: string | null,
  githubState: "open" | "closed" | null,
): TypeDiscrepancy | null;
export function validateIntakeDraft(draft: IntakeDraftInput, config: IntakeConfig): IntakeDraftValidation;
export function verifyIntakeIssue(
  requested: RequestedIssueMeta,
  observed: ObservedIssueMeta,
  config: IntakeConfig,
): VerifyIntakeResult;
