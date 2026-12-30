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
  return machineFeedSchema.parse({
    at: ago(0), hostname: "build-host",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5", pluginDrift: false },
    profile: { default: profile, profiles: [profile], legacy: false, byRepo: [{ repo, profile, overrides: 0 }] },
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
    providers: [],
    decisions: [{ key: "provider:codex", decision: machineDecision(ago(5 * minute)), repos: [{ repo, id: "d-901" }], at: ago(5 * minute) }],
    badgeCount: 2,
  });
}
