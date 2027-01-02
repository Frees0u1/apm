// The provider cards of the Machine page: the pause that each provider shows, and one tile for each base provider or
// pool, with its own windows, runs and quota thresholds. shared/panel.ts re-exports both.
import { poolName } from "./burn-rate.ts";
import type { ProviderBlock, RuntimeEntry } from "./panel.ts";
import { isQuotaPause, pauseOutranks } from "./provider-pause.ts";

export function providerPauses(
  providers: readonly (ProviderBlock & { pauses?: readonly RuntimeEntry[] })[],
  runtime: readonly RuntimeEntry[] | null,
) {
  const pauses = new Map<string, RuntimeEntry>();
  const entries = runtime ?? providers.flatMap(({ pause, pauses: list }) => [
    ...(list ?? []),
    ...(pause ? [pause] : []),
  ]);
  for (const entry of entries) {
    if (entry.kind !== "pause" || entry.expired || !entry.provider) continue;
    const held = pauses.get(entry.provider);
    if (!held || pauseOutranks(entry, held)) pauses.set(entry.provider, entry);
  }
  return pauses;
}

export function providerTiles(
  providers: ProviderBlock[],
  pauses: ReadonlyMap<string, RuntimeEntry>,
  pauseFor = (key: string) => pauses.get(key) ?? null,
) {
  return providers.flatMap((provider) => {
    const targets = provider.targets;
    const quota = provider.quota;
    const prefix = `${provider.name}:`;
    const pools = new Set(targets?.length
      ? targets.map((target) => target === provider.name ? "" : target.slice(prefix.length))
      : quota?.windows.map((w) => w.pool ?? ""));
    // A bare base tile is redundant next to the same base's pool tiles (the engine normalizes its own `targets`
    // the same way, but an older engine can still send the mix): the pools already track the base separately.
    // A bare-only profile keeps its single tile, and a pool tile inherits a base-wide pause below.
    if (targets?.length && pools.has("") && [...pools].some((p) => p !== "")) pools.delete("");
    if (!pools.size) pools.add("");
    if (targets?.length) {
      // Keep an exact Resume control for pools dropped by the profile.
      for (const key of pauses.keys()) {
        if (key.startsWith(prefix) && pauseFor(key)) pools.add(key.slice(prefix.length));
      }
    }
    return [...pools].map((pool) => {
      const key = poolName(provider.name, pool);
      let pause = pauseFor(key) ?? (pool ? pauseFor(provider.name) : null);
      // A person's pause on the base stops its pools too, also when a pool holds only the engine's quota pause.
      if (pool && pause && isQuotaPause(pause)) {
        const base = pauseFor(provider.name);
        if (base && !isQuotaPause(base)) pause = base;
      }
      // Older engines can report a pool pause without reporting the pool's quota.
      if (!targets?.length && !pause && !pool && pools.size === 1) {
        for (const candidate of pauses.keys()) {
          if (!candidate.startsWith(prefix)) continue;
          pause = pauseFor(candidate);
          if (pause) break;
        }
      }
      let tileQuota = quota;
      if (quota && (targets?.length || pool || pools.size > 1)) {
        let windows = quota.poolWindows?.[key];
        if (!windows) {
          windows = quota.windows.filter((w) => (w.pool ?? "") === pool);
          if (!windows.length && pool && targets?.includes(key)) windows = quota.windows.filter((w) => !w.pool);
        }
        tileQuota = { ...quota, windows };
      }
      // Each tile shows its own pool's runs: an exact target match, plus runs with no recorded provider (older
      // engines) and bare-base runs, which bill the shared account behind every pool of the base.
      const ownRun = (r: { provider?: string | null }) => r.provider == null || r.provider === key || r.provider === provider.name;
      const runs = provider.running.filter(ownRun);
      const waiting = provider.waiting?.filter(ownRun);
      return {
        key,
        block: { ...provider, pause, quota: tileQuota, running: runs, ...(waiting ? { waiting } : {}) },
        // null: an older engine, or no entry for this key (the card shows no threshold row).
        thresholds: provider.thresholds?.[key] ?? null,
      };
    });
  });
}
