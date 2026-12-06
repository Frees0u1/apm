// The pure half of `apm-flow stats`: grouping runs into rows and the number formats. No Node imports, so the board
// (server/stats.ts, client/Stats.tsx) loads it as well and both read the same figures in the same formats.

export const ROLES = ["overseer", "implementer", "verifier", "lander", "deployer", "reviewer", "planner", "other"];
export const GROUP_BY = ["role", "issue", "provider", "model", "run"];
export const TOKEN_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"];
export const zeroTokens = () => Object.fromEntries(TOKEN_KEYS.map((k) => [k, 0]));
export const addTokens = (a, b) => TOKEN_KEYS.forEach((k) => (a[k] += b[k] || 0));

// One agent can make several runs (an implementer called back to land), so the role and issue are part of the key.
const runKey = (r) => `${r.provider}:${r.id.slice(0, 12)} ${r.role}${r.phase ? `/${r.phase}` : ""}${r.issue ? ` #${r.issue}` : ""}`;

// Totals per group. by: role, issue, provider, model (a run that used several models counts in each) or run.
export function group(runs, by = "role") {
  const rows = new Map();
  const add = (key, run, tokens, cost, unpriced) => {
    const row = rows.get(key) || { key, runs: 0, activeMs: 0, messages: 0, tokens: zeroTokens(), costUsd: 0, unpriced: false };
    row.runs++;
    row.activeMs += run.activeMs;
    row.messages += run.messages;
    addTokens(row.tokens, tokens);
    row.costUsd += cost || 0;
    row.unpriced ||= unpriced;
    rows.set(key, row);
  };
  for (const r of runs) {
    if (by === "model") for (const [m, x] of Object.entries(r.models)) add(m, r, x.tokens, x.costUsd, x.costUsd === null);
    else {
      const key = by === "issue" ? (r.issue ? `#${r.issue}` : "-") : by === "run" ? runKey(r) : r[by] || "-";
      add(key, r, r.tokens, r.costUsd, r.unpriced.length > 0);
    }
  }
  const order = (k) => (by === "role" ? ROLES.indexOf(k) : 0);
  return [...rows.values()].sort((a, b) => order(a.key) - order(b.key) || b.costUsd - a.costUsd || String(a.key).localeCompare(String(b.key)));
}

// Tokens: 678, 135.3k, 1.2M, 1.1B.
export const human = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

// Active time: 32m, 5h33m.
export const minutes = (ms) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};

// Cost: $3.87, and <$0.01 for a cost above zero that rounds to nothing. unpriced appends the * of a partly priced row.
export const money = (usd, unpriced = false) => `${usd > 0 && usd < 0.005 ? "<$0.01" : `$${usd.toFixed(2)}`}${unpriced ? "*" : ""}`;
