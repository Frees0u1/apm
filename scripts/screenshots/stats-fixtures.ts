// The Stats view's fixture data: a week of runs and the manual permission review figures, and the answer to one `apm.stats` request
// (docs/design.md 13.7: loading, empty, error and stale reach the Stats view as well as the board).
const TOKENS = { input: 4_000_000, output: 900_000, cacheRead: 90_000_000, cacheWrite: 3_000_000, cacheWrite1h: 0 };
const row = (key: string, runs: number, costUsd: number) => ({ key, runs, activeMs: runs * 1_500_000, messages: runs * 40, tokens: TOKENS, costUsd, unpriced: false });
const rate = (requests: number, manual: number, runs: number, manualRuns: number) => ({
  requests, rule: requests - manual - 1, denied: 1, pending: manual - 1, unattended: 1, manual,
  manualRate: requests ? manual / requests : null, runs, manualRuns, runRate: runs ? manualRuns / runs : null,
});
const gap = { merged: 0, cycleMedianMs: null, firstPassRate: null, findingsPerPr: null };

export function statsFixture(scenario: string) {
  const stale = scenario === "pr-agents-stale";
  const roles = [row("supervisor", 6, 20), row("implementer", 14, 89.9), row("verifier", 9, 31.5)];
  return {
    status: "ok", checkout: "/work/widgets", computedAt: new Date(Date.now() - (stale ? 3 * 60_000 : 0)).toISOString(), since: "2026-12-04T00:00:00Z",
    ...(stale ? { stale: true } : {}),
    totals: row("total", 29, 141.4), byRole: roles,
    byIssue: {
      rows: [
        { ...row("#203", 5, 27.1), issue: 203, title: "Board: show merge queue rows" },
        { ...row("#214", 4, 22.4), issue: 214, title: "Board: notifications page with history" },
        { ...row("#198", 3, 18.9), issue: 198, title: "Which provider should take the retry?" },
        { ...row("#207", 2, 12.6), issue: 207, title: "Settings: one place for the Live updates flow" },
        { ...row("#225", 1, 6.2), issue: 225, title: null },
        { ...row("-", 3, 9.4), issue: null, title: null },
      ],
      total: 23,
    },
    unpriced: false,
    delivery: (() => {
      const win = { since: "2026-12-04T00:00:00.000Z", until: "2026-12-11T00:00:00.000Z" };
      const prev = { since: "2026-11-27T00:00:00.000Z", until: "2026-12-04T00:00:00.000Z" };
      return {
        window: win, previous: { ...prev, merged: 6, cycleMedianMs: 5_400_000, cycleN: 6, firstPassRate: 0.5, findingsPerPr: 2 },
        merged: 9, cycleMedianMs: 3_600_000, cycleN: 9, firstPassRate: 0.667, findingsPerPr: 1.1,
        change: { merged: 3, cycleMedianMs: -1_800_000, firstPassRate: 0.167, findingsPerPr: -0.9 },
        series: [
          { day: "2026-12-04", merged: 2, cycleMedianMs: 4_200_000, firstPassRate: 0.5, findingsPerPr: 1.5 },
          { day: "2026-12-05", ...gap },
          { day: "2026-12-06", merged: 3, cycleMedianMs: 3_000_000, firstPassRate: 1, findingsPerPr: 1 },
          { day: "2026-12-07", merged: 1, cycleMedianMs: 5_100_000, firstPassRate: 1, findingsPerPr: 0 },
          { day: "2026-12-08", merged: 2, cycleMedianMs: 2_400_000, firstPassRate: 0.5, findingsPerPr: 2 },
          { day: "2026-12-09", ...gap },
          { day: "2026-12-10", merged: 1, cycleMedianMs: 2_700_000, firstPassRate: 1, findingsPerPr: 0.5 },
        ],
        // The zone days of the window: the first and the last day are partial, so a week has 8 rows.
        days: {
          timeZone: "Asia/Tokyo",
          rows: [
            { day: "2026-12-04", merged: 1, cycleMedianMs: 4_800_000, firstPassRate: 0, findingsPerPr: 2 },
            { day: "2026-12-05", merged: 1, cycleMedianMs: 3_600_000, firstPassRate: 1, findingsPerPr: 1 },
            { day: "2026-12-06", ...gap },
            { day: "2026-12-07", merged: 3, cycleMedianMs: 3_000_000, firstPassRate: 1, findingsPerPr: 1 },
            { day: "2026-12-08", merged: 1, cycleMedianMs: 5_100_000, firstPassRate: 1, findingsPerPr: 0 },
            { day: "2026-12-09", merged: 2, cycleMedianMs: 2_400_000, firstPassRate: 0.5, findingsPerPr: 2 },
            { day: "2026-12-10", ...gap },
            { day: "2026-12-11", merged: 1, cycleMedianMs: 2_700_000, firstPassRate: 1, findingsPerPr: 0.5 },
          ],
        },
        byAgent: [
          { agent: "claude-only", prs: 7, merged: 7, reviseRounds: 2, medianMs: 3_600_000, costUsd: 98.4, tokens: 612_000_000, unpriced: false },
          { agent: "codex", prs: 2, merged: 2, reviseRounds: 0, medianMs: 2_700_000, costUsd: 31.2, tokens: 188_000_000, unpriced: true },
          { agent: "agy", prs: 1, merged: 0, reviseRounds: 1, medianMs: null, costUsd: null, tokens: null, unpriced: null },
        ],
      };
    })(),
    permissions: {
      from: "2026-12-04T00:00:00Z", total: rate(120, 18, 29, 9),
      // 101 whitelist + 1 blacklist + 18 escalated; every end node of the chart has requests.
      flow: {
        requests: 120, whitelist: 101, blacklist: 1, escalated: 18, autopilot: 4,
        human: { once: 5, always: 2, denied: 1, answered: 1, advance: 1 }, later: { allowed: 1, denied: 0 }, unrecorded: { closed: 2, open: 1 },
      },
      byDay: [{ day: "2026-12-10", ...rate(70, 8, 15, 4) }, { day: "2026-12-11", ...rate(50, 10, 14, 5) }],
      byRole: [{ role: "implementer", ...rate(80, 12, 14, 6) }, { role: "verifier", ...rate(40, 6, 9, 3) }],
      top: [{ command: "git push", count: 6, example: "git push origin agent/issue-203" }, { command: "gh api", count: 4, example: "gh api repos/acme/widgets/pulls" }],
    },
  };
}

type StatsInput = { bounds?: unknown; issues?: { offset: number; limit: number } } | undefined;

// The Stats read follows the request: it echoes the bounds and answers the page of By issue that was asked for. The scenarios
// loading (never answers), empty (no runs, no merges), error (the CLI fails) and stale (a saved read while a fresh one is read)
// reach the Stats view as well as the board.
export function statsAnswer(scenario: string, base: ReturnType<typeof statsFixture>, input: StatsInput): unknown {
  if (scenario === "loading") return new Promise(() => {});
  if (scenario === "error") throw new Error("apm-flow stats exited 1");
  const bounds = input?.bounds ? { bounds: input.bounds } : null;
  if (scenario === "empty") {
    const totals = { ...base.totals, runs: 0, activeMs: 0, messages: 0, costUsd: 0 };
    const delivery = {
      ...base.delivery, merged: 0, cycleMedianMs: null, cycleN: 0, firstPassRate: null, findingsPerPr: null, byAgent: [],
      previous: { ...base.delivery.previous, merged: 0 }, change: { ...gap }, days: { timeZone: "Asia/Tokyo", rows: [] },
    };
    return { ...base, ...bounds, totals, byRole: [], byIssue: { rows: [], total: 0 }, permissions: null, delivery };
  }
  // Show more asks for the page after the first five: two more issues, and the "No issue" row again.
  const next = [{ ...base.byRole[1], key: "#190", issue: 190, title: "Stats: keep the kept read when the window changes" }, { ...base.byRole[2], key: "#188", issue: 188, title: "Verifier: pass a PR with no checks" }];
  const byIssue = input?.issues && input.issues.offset > 0 ? { rows: [...next, base.byIssue.rows.at(-1)!], total: base.byIssue.total } : base.byIssue;
  const saved = scenario === "stale" ? { stale: true, computedAt: new Date(Date.now() - 3 * 60_000).toISOString() } : null;
  return { ...base, ...bounds, byIssue, ...saved };
}
