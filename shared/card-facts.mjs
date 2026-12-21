// Shared card-facts constants (spec: workflow/spec/engine.md): one place so the
// engine writer (workflow/lib/engine/card-facts.mjs) and the board reader
// (server/agents.ts) cannot drift.
export const CARD_FACTS_VERSION = 1;
export const CARD_FACTS_FILE = "card-facts.json";
// Agent rows cover the same window as the board's old bounded scan: the last two UTC days.
export const CARD_FACTS_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
