// The 12-hour history windows of one provider (`apm.quota.history`): its own windows, then the windows of each pool,
// with each window once (by id, name and pool).
import type { QuotaWindow, UsageSample } from "../shared/burn-rate.ts";

type Windows = { id: string | null; name: string; pool: string | null; history: UsageSample[] }[];
type ProviderQuota = { quota?: { windows: QuotaWindow[]; poolWindows?: Record<string, QuotaWindow[]> } | null };

export function quotaWindowsOf(prov: ProviderQuota | undefined): Windows {
  if (!prov?.quota) return [];
  const seen = new Set<string>();
  const windows: Windows = [];
  const add = (w: QuotaWindow) => {
    const id = w.id ?? null;
    const pool = w.pool ?? null;
    const key = `${id ?? ""}\0${w.name}\0${pool ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    windows.push({ id, name: w.name, pool, history: w.history ?? [] });
  };
  for (const w of prov.quota.windows) add(w);
  for (const ws of Object.values(prov.quota.poolWindows ?? {})) {
    for (const w of ws) add(w);
  }
  return windows;
}
