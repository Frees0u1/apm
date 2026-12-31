// The machine feed of a screenshot (Toolbar › Machine): one machine decision and one actionable health item, so the badge shows 2.
// Checked against the real feed schema, so the data cannot drift from what the server sends.
import { machineFeedSchema } from "../../shared/contracts.ts";

const minute = 60_000;

// The machine decision of the fixtures: it is in the inbox of the repository (as the engine writes it), where the board hides it,
// and once in the machine feed (Machine page › Decision card), where the board shows it.
export const machineDecision = (at: string) => ({
  id: "d-901", kind: "quota", target: "provider:codex", question: "codex used its quota. Pause it?", ref: null, run: null, at, maintainerOnly: false, facts: null,
  options: [
    { id: "pause", label: "Pause codex", effect: "pauses codex in every repository on this machine until its quota returns" },
    { id: "keep", label: "Keep running", effect: "leaves codex running, so new runs may stop when the quota is used up" },
  ],
  recommendation: { option: "pause", why: "the quota is used up, so new runs would stop", by: "supervisor", at },
});

export function machineFixture(repo: string, profile: string) {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const samples = (used: number[]) => used.map((usedPercent, i) => ({ at: Date.now() - (used.length - 1 - i) * 5 * minute, usedPercent }));
  return machineFeedSchema.parse({
    at: ago(0), hostname: "build-host",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5", pluginDrift: false },
    profile: { default: profile, profiles: [profile, "fast"], legacy: false, byRepo: [{ repo, profile, overrides: 0 }] },
    engines: {
      repos: [{ repo, checkout: "/src/widgets", running: true, lastTick: Date.now() - 12_000, error: null, stale: false, alerts: [] }],
      summary: { total: 1, running: 1, healthy: 1, stale: 0, error: 0, noCheckout: 0 },
    },
    health: {
      hostThrottle: null, hostFseventsd: null, staleRepos: [], preflight: [],
      rateLimit: { remaining: 40, limit: 50 },
      rateLimitBackoff: null,
      items: [{ id: "host-fseventsd", kind: "host-fseventsd", severity: "warn", actionable: true, title: "File events are slow", detail: "fseventsd uses 2 GB of memory", fix: "Restart fseventsd", command: "sudo killall fseventsd", repos: [repo] }],
    },
    providers: [
      {
        name: "claude", allowed: true, running: [{ run: "r1", role: "implementer", ref: { issue: 98, pr: null }, provider: "claude" }],
        pause: null, repos: [repo], pausedRepos: [], allPaused: false,
        quota: {
          error: null, plan: "Team 5x", windows: [
            { id: "five_hour", name: "Session", usedPercent: 41, resetsAt: ago(-2 * 60 * minute), pool: null, blocked: false, history: samples([36, 37.5, 39, 41]) },
            { id: "seven_day", name: "Weekly", usedPercent: 38, resetsAt: ago(-3 * 24 * 60 * minute), pool: null, blocked: false, history: samples([38]) },
          ],
        },
        status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null },
        thresholds: { claude: { enabled: true, pausePercent: 98, weeklyAskPercent: 98, source: { pausePercent: { kind: "own" }, weeklyAskPercent: { kind: "global" } } } },
      },
      {
        name: "codex", allowed: true, running: [], repos: [repo], pausedRepos: [repo], allPaused: true,
        thresholds: { codex: { enabled: true, pausePercent: 90, weeklyAskPercent: 30, source: { pausePercent: { kind: "global" }, weeklyAskPercent: { kind: "own" } } } },
        pause: { id: "quota-codex", kind: "pause", provider: "codex", at: ago(minute), by: "engine", reason: "quota: session limit", until: ago(-26 * 60 * minute) },
        quota: {
          error: null, plan: "plus", windows: [
            { id: "five_hour", name: "Session", usedPercent: 13, resetsAt: ago(-180 * minute), pool: null, blocked: false, history: samples([13]) },
            { id: "seven_day", name: "Weekly", usedPercent: 98, resetsAt: ago(-26 * 60 * minute), pool: null, blocked: false },
          ],
        },
        status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null },
      },
      {
        // Off: a person's pause with no expiry
        name: "muse", allowed: true, running: [], repos: [repo], pausedRepos: [repo], allPaused: true,
        thresholds: { muse: { enabled: false, pausePercent: 90, weeklyAskPercent: 98, source: { pausePercent: { kind: "kit" }, weeklyAskPercent: { kind: "kit" } } } },
        pause: { id: "off-muse", kind: "pause", provider: "muse", at: ago(40 * minute), by: "ann", reason: "paused muse" },
        quota: {
          error: null, plan: null, windows: [
            { id: "five_hour", name: "Session", usedPercent: 22, resetsAt: ago(-120 * minute), pool: null, blocked: false, history: samples([22]) },
          ],
        },
        status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null },
      },
    ],
    decisions: [{ key: "provider:codex", decision: machineDecision(ago(5 * minute)), repos: [{ repo, id: "d-901" }], at: ago(5 * minute) }],
    badgeCount: 2,
  });
}
