// Which agent drafts a New request: suggested over every provider of the host (never the profile), the light model with
// low thinking. Pure helpers; intake.ts holds the Paseo calls.
import type { PaseoApi } from "@getpaseo/client";
import { ignore } from "../shared/ignore.mjs";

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
    : options.length ? (options.find((t) => t.id.toLowerCase() === want.toLowerCase() || t.label.toLowerCase() === want.toLowerCase())?.id ?? null)
    : (configured ? configured.thinking : null);
  return { model, thinking };
}
