export const START: "[*]";
export type Edge = [string, string];
export interface Move {
  from?: string[];
  to?: string[];
  pr?: boolean;
  note: string;
}
export interface CodeEdge {
  from: string;
  to: string;
  by: string[];
}
export const ENGINE_MOVES: Record<string, Move>;
export function parseSpecDiagram(md: string): Edge[];
export function boardExceptions(md: string): Edge[];
export function codeTransitions(board: Record<string, string[]>, engine?: Record<string, Move>): CodeEdge[];
export function compare(spec: Edge[], code: CodeEdge[], exceptions?: Edge[]): { missingInSpec: CodeEdge[]; missingInCode: { from: string; to: string }[] };
export function chart(spec: Edge[], code: CodeEdge[], exceptions?: Edge[]): string;
export function scanCallSites(root: string): { tags: { id: string; file: string; line: number }[]; untagged: { file: string; line: number }[] };
