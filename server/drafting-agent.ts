// Which agent drafts a New request: suggested over every provider of the host (never the profile), the light model with
// low thinking. The listing of providers and models and the pure helpers live here; intake-agent.ts holds the rest of the Paseo calls.
import type { PaseoApi } from "@getpaseo/client";
import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";

type Api = Pick<PaseoApi, "providers">;
const PLANNING = "planning";
const SAFE = "safe";

// Highest used percent per provider id from Paseo's usage report; a provider with no measured window is absent (unknown).
export async function usedPercents(providers: PaseoApi["providers"]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const report = (await providers.listUsage()) as { providers?: { providerId?: string; status?: string; windows?: { usedPct?: number; remainingPct?: number }[] }[] };
    for (const p of report.providers ?? []) {
      if (!p.providerId || p.status === "error" || p.status === "unavailable") continue;
      const used = (p.windows ?? []).map((w) => (typeof w.usedPct === "number" ? w.usedPct : typeof w.remainingPct === "number" ? 100 - w.remainingPct : null)).filter((x): x is number => x !== null);
      if (used.length) out.set(p.providerId, Math.max(...used));
    }
  } catch (e) {
    ignore("usage is advice only: unknown counts as available", e);
  }
  return out;
}

// Ids best first: most headroom (unknown = 50), ties keep the host's order, a provider at 90% or more last as a fallback.
export function rankProviders(usable: { id: string; usedPct: number | null }[]): string[] {
  const rank = (o: { usedPct: number | null }) => (o.usedPct !== null && o.usedPct >= 90 ? -1 : 100 - (o.usedPct ?? 50));
  return usable.map((o, i) => ({ o, i })).sort((a, b) => rank(b.o) - rank(a.o) || a.i - b.i).map((x) => x.o.id);
}

// Each provider's configured light model and thinking (from `apm-flow model --light`), else the provider's default with
// low thinking when the model offers it.
export type LightSpec = { model: string; thinking: string | null };
type Thinking = { id: string; label: string };
type Model = { id: string; label: string; aliases?: string[]; isDefault?: boolean; legacy?: boolean; thinkingOptions?: Thinking[] };
export function lightChoice<M extends Model>(listed: M[], configured?: LightSpec | null): { model: M | undefined; thinking: string | null } {
  const current = listed.filter((m) => !m.legacy);
  const pool = current.length ? current : listed;
  const match = configured?.model
    ? listed.find((m) => m.id === configured.model || m.aliases?.includes(configured.model))
    : undefined;
  const model = match ?? pool.find((m) => m.isDefault) ?? pool[0];
  const options = model?.thinkingOptions ?? [];
  const want = configured ? configured.thinking : "low";
  const thinking = !want ? null
    : options.length ? (options.find((t) => sameName(t.id, want) || sameName(t.label, want))?.id ?? null)
    : (configured ? configured.thinking : null);
  return { model, thinking };
}

// The most restricted mode (decision 5: providers with neither mode are not offered).
async function modeOf(api: Api, provider: string): Promise<string | null> {
  try {
    const modes = (await api.providers.listModes(provider)).modes ?? [];
    const tier = (t: string) => modes.find((m) => m.colorTier === t)?.id;
    // Without colorTier, Claude's and OpenCode's `plan` is their planning mode.
    return tier(PLANNING) ?? tier(SAFE) ?? modes.find((m) => !m.colorTier && m.id === "plan")?.id ?? null;
  } catch (e) {
    ignore("a provider that cannot list modes has no safe mode", e);
    return null;
  }
}

// Every provider the host lists, not the profile's: the drafting agent is not a role. Usable ones come first, ranked by
// headroom (unknown = 50, ties keep the host's order); a provider at 90% or more goes last as a fallback.
export async function providers(api: Api, chosen?: string) {
  const available = (await api.providers.listAvailable()).providers ?? [];
  const [modes, used] = await Promise.all([
    Promise.all(available.map((p) => (p.available ? modeOf(api, p.provider) : Promise.resolve(null)))),
    usedPercents(api.providers),
  ]);
  const options = available.map((p, i) => ({
    id: p.provider, label: p.provider.charAt(0).toUpperCase() + p.provider.slice(1), available: p.available,
    mode: modes[i], usedPct: used.get(p.provider) ?? null,
  }));
  const usable = options.filter((o) => o.available && o.mode);
  const ranked = rankProviders(usable);
  const current = chosen && ranked.includes(chosen) ? chosen : ranked[0] ?? null;
  return { options: options.map((o) => ({ ...o, suggested: o.id === ranked[0] })), current, ranked };
}

export async function models(api: Api, provider: string) {
  try {
    return ((await api.providers.listModels(provider)).models ?? []).filter((m) => m.isSelectable !== false);
  } catch (e) {
    ignore("a provider that cannot list models offers none", e);
    return [];
  }
}

