// Types for stats-view.mjs, so the board's TypeScript can import it. The shapes are the `apm-flow stats --json` contract.
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number };
export type StatsRun = {
  provider: string; id: string; role: string; phase: string | null; issue: number | null; pr: number | null; label: string;
  start: string | null; end: string | null; activeMs: number; messages: number; tokens: Tokens;
  models: Record<string, { tokens: Tokens; costUsd: number | null }>; costUsd: number | null; unpriced: string[];
};
export type StatsRow = { key: string; runs: number; activeMs: number; messages: number; tokens: Tokens; costUsd: number; unpriced: boolean };
export declare const ROLES: string[];
export declare const GROUP_BY: string[];
export declare const TOKEN_KEYS: (keyof Tokens)[];
export declare const zeroTokens: () => Tokens;
export declare const addTokens: (a: Tokens, b: Partial<Tokens>) => void;
export declare function group(runs: StatsRun[], by?: string): StatsRow[];
export declare const human: (n: number) => string;
export declare const minutes: (ms: number) => string;
export declare const money: (usd: number, unpriced?: boolean) => string;
