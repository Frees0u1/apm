// Pure view-model helpers for the Machine page Host section (client/MachineHostPanel.tsx).
// No React and no RPC: the panel draws from these, and unit tests cover them.
import type { MachineFeed } from "../shared/contracts.ts";
import type { Translate } from "./engine-text.ts";
import type { Translator } from "./i18n/index.ts";

type HostVersions = MachineFeed["versions"];
type HostEngines = MachineFeed["engines"];
type HostHealth = MachineFeed["health"];
type HostHealthItem = HostHealth["items"][number];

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

// The card frame for a warning: errors use the danger color and icon, notes use warning.
export function warningStyle(severity: HostHealthItem["severity"]): { color: "statusDanger" | "statusWarning"; icon: "AlertCircle" | "TriangleAlert" } {
  return severity === "error" ? { color: "statusDanger", icon: "AlertCircle" } : { color: "statusWarning", icon: "TriangleAlert" };
}

// The card title and detail in the board language. Machine-level signals render from
// translated keys with the feed's own numbers. A preflight or engine error keeps the
// server text, which names the exact failing check. A slow tick resolves its wire
// message when the feed carries one, and falls back to the server text.
export function warningText(item: HostHealthItem, feed: MachineFeed, t: Translator): { title: string; detail: string } {
  switch (item.kind) {
    case "plugin-drift":
      return { title: t("shell.machine.host.warn.pluginDrift"), detail: pluginText(feed.versions, t) };
    case "host-fseventsd": {
      const raw = feed.health.hostFseventsd;
      return {
        title: t("shell.machine.host.warn.fseventsd"),
        detail: raw ? t("shell.machine.host.warn.fseventsdDetail", { rss: raw.rssMB, limit: raw.limitMB }) : item.detail,
      };
    }
    case "host-throttle": {
      const raw = feed.health.hostThrottle;
      return {
        title: t("shell.machine.host.warn.throttle"),
        detail: raw ? t("shell.machine.host.warn.throttleDetail", { percent: raw.cpuPercent, limit: raw.limit }) : item.detail,
      };
    }
    case "stale-ticks":
      return { title: t("shell.machine.host.warn.stale"), detail: t("shell.machine.host.warn.staleDetail", { count: item.repos.length }) };
    case "slow-tick":
      return { title: t("shell.machine.host.warn.slow"), detail: t.message(item.msg, item.detail) };
    case "engine-error":
      return { title: t("shell.machine.host.warn.engineError"), detail: item.detail };
    case "preflight":
    default:
      return { title: item.title, detail: item.detail };
  }
}
