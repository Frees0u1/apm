// `apm-flow stats --tabs`: the board's tab open log (shared/tab-opens.mjs) as p50 and p90 per tab. It reads the state's tabOpens
// accessor only: no GitHub data, no write.
import { summarizeTabOpens } from "../../shared/tab-opens.mjs";

export const NO_TAB_OPENS = "No tab opens are recorded.";

// `state`: an engine state (files or memory). `since`: ms, or 0 for all.
export function tabsReport(state, { since = 0, json = false } = {}) {
  const records = state.tabOpens.list({ since });
  const summary = summarizeTabOpens(records);
  if (json) return JSON.stringify({ since: since ? new Date(since).toISOString() : null, ...summary }, null, 2);
  if (!summary.count) return NO_TAB_OPENS;
  const server = (v) => (v === null ? "unknown" : String(v));
  const rows = [["tab", "opens", "p50 ms", "p90 ms", "server p50", "server p90", "cold", "warm", "kept", "live"],
    ...summary.tabs.map((t) => [t.tab, t.count, t.p50Ms, t.p90Ms, server(t.serverP50Ms), server(t.serverP90Ms), t.cold, t.warm, t.kept, t.live].map(String))];
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => (i === 0 ? c.padEnd(width[i]) : c.padStart(width[i]))).join("  ").trimEnd();
  return [`Tab opens, ${summary.count} recorded (total time to the first drawn content; server = the board server's time for its slowest RPC of an open):`, ...rows.map(line)].join("\n");
}
