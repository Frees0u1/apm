// The machine feed of a screenshot (Toolbar › Machine): one machine decision and one actionable health item, so the badge shows 2.
// Checked against the real feed schema, so the data cannot drift from what the server sends.
import { machineFeedSchema } from "../../shared/contracts.ts";
import { PROBE_WAIT_DETAIL } from "../../shared/probe-view.ts";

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
  const quota = (session: number, weekly: number) => ({
    error: null, plan: null, windows: [
      { id: "five_hour", name: "Session", usedPercent: session, resetsAt: ago(-70 * minute), pool: null, blocked: session >= 100, history: samples([session - 4, session]) },
      { id: "seven_day", name: "Weekly", usedPercent: weekly, resetsAt: ago(-4 * 24 * 60 * minute), pool: null, blocked: false },
    ],
  });
  const block = (name: string, over: Record<string, unknown>) => ({
    name, allowed: true, running: [], pause: null, repos: [repo], pausedRepos: [], allPaused: false,
    status: { available: true, kind: null, detail: null, pausePercent: 90, resetsAt: null }, ...over,
  });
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
      // The other states of the provider card's state indicator (docs/design.md 15.2).
      // Auto, quota OK, no run: a green dot.
      block("kimi", { quota: quota(20, 30) }),
      // Auto, the session threshold pause: yellow, one run waits for quota.
      block("qwen", {
        quota: quota(91, 40), waiting: [{ run: "r7", provider: "qwen" }],
        thresholds: { qwen: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, source: { pausePercent: { kind: "global" }, weeklyAskPercent: { kind: "kit" } } } },
        pause: { id: "quota-qwen", kind: "pause", provider: "qwen", at: ago(minute), by: "engine", reason: "quota: 5h 91%", until: ago(-70 * minute) },
      }),
      // Auto, the provider refused work (a quota wall): red, two runs wait for quota.
      block("grok", {
        quota: quota(100, 60), waiting: [{ run: "r8", provider: "grok" }, { run: "queue:#104", provider: "grok" }],
        status: { available: false, kind: "threshold", detail: "5h 100% >= 90%", pausePercent: 90, resetsAt: ago(-70 * minute) },
      }),
      // Auto, a recovery probe holds the provider: yellow.
      block("droid", {
        quota: quota(99, 50),
        status: { available: false, kind: "probe", detail: PROBE_WAIT_DETAIL, pausePercent: null, resetsAt: null, probe: { provider: "droid", run: "r9", issue: 2841, role: "implementer", awaiting: "permission", usage: "below" } },
      }),
      // Off until a time, with one run that still finishes.
      block("cursor", {
        quota: quota(10, 20), running: [{ run: "r10", role: "reviewer", ref: { issue: 99, pr: 120 }, provider: "cursor" }],
        pause: { id: "off-cursor", kind: "pause", provider: "cursor", at: ago(5 * minute), by: "ann", until: ago(-3 * 60 * minute) },
      }),
      // Two pool tiles that inherit the Off of their base: grey, and the tooltip names the base.
      block("agy", {
        targets: ["agy:gemini", "agy:claude"],
        pause: { id: "off-agy", kind: "pause", provider: "agy", at: ago(5 * minute), by: "ann" },
        quota: { error: null, plan: null, windows: [
          { id: "five_hour", name: "Session", usedPercent: 30, resetsAt: ago(-100 * minute), pool: "gemini", blocked: false },
          { id: "five_hour", name: "Session", usedPercent: 55, resetsAt: ago(-100 * minute), pool: "claude", blocked: false },
        ] },
      }),
      // The usage is unknown, and the quota read failed: a hollow dot in the colour of the state.
      block("amp", { quota: null }),
      block("crush", { quota: { error: "usage read timed out", plan: null, windows: [] } }),
      // Not in the active profile: grey.
      block("pi", { allowed: false, quota: quota(5, 10) }),
    ],
    decisions: [{ key: "provider:codex", decision: machineDecision(ago(5 * minute)), repos: [{ repo, id: "d-901" }], at: ago(5 * minute) }],
    badgeCount: 2,
  });
}
