// Pure view-model helpers for the Machine page Host section (client/MachineHostPanel.tsx).
// No React and no RPC: the panel draws from these, and unit tests cover them.
import type { MachineFeed } from "../shared/contracts.ts";
import type { Translate } from "./engine-text.ts";

export type HostVersions = MachineFeed["versions"];
export type HostEngines = MachineFeed["engines"];
export type HostHealth = MachineFeed["health"];
export type HostHealthItem = HostHealth["items"][number];

// The plugin line: "0.7.5" normally, "Running 0.7.4, on disk 0.7.5" when drifted.
export function pluginText(versions: HostVersions, t: Translate): string {
  if (versions.pluginDrift) {
    return t("shell.machine.host.pluginDrift", { running: versions.pluginRunning ?? "?", disk: versions.pluginOnDisk ?? "?" });
  }
  return versions.pluginRunning ?? versions.pluginOnDisk ?? t("shell.machine.host.unknown");
}

// The CLI line, or null when no version is known.
export function cliText(versions: HostVersions): string | null {
  return versions.cli ?? null;
}

// The engine tick summary: "3/3 running" with stale, error, and no-checkout counts.
export function engineSummaryText(engines: HostEngines, t: Translate): string {
  const s = engines.summary;
  return t("shell.machine.host.engineSummary", { running: s.running, total: s.total, stale: s.stale, error: s.error, noCheckout: s.noCheckout });
}

// One per-repository tick row for the Host section.
export function repoTickRows(engines: HostEngines): { repo: string; running: boolean; stale: boolean; error: string | null; lastTick: number | null }[] {
  return engines.repos.map((r) => ({ repo: r.repo, running: r.running, stale: r.stale, error: r.error, lastTick: r.lastTick }));
}

// The health warnings to show: the feed already deduplicates them once per machine.
export function hostWarnings(health: HostHealth): HostHealthItem[] {
  return health.items;
}
