// Which agent drafts a New request: suggested over every provider of the host (never the profile), the light model with
// low thinking. The listing of providers and models and the pure helpers live here; intake-agent.ts holds the rest of the Paseo calls.
import type { PaseoAgentCreateOptions, PaseoAgentHandle, PaseoApi, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client";
import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";

type Api = Pick<PaseoApi, "providers">;
type AgentApi = Pick<PaseoApi, "agents" | "providers"> & Partial<Pick<PaseoApi, "workspaces">>;
type LightAgentCreateParams =
  | Omit<PaseoAgentCreateOptions, "config">
  | ({ workspaceId: string } & Omit<PaseoWorkspaceAgentCreateOptions, "config">);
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

function startAgent(api: AgentApi, params: LightAgentCreateParams, config: Parameters<PaseoApi["agents"]["create"]>[0]["config"]): Promise<PaseoAgentHandle> {
  if ("workspaceId" in params) {
    if (!api.workspaces) throw new Error("Paseo workspaces API is unavailable");
    const { workspaceId, ...wsParams } = params;
    return api.workspaces.ref(workspaceId).agents.create({ ...wsParams, config });
  }
  return api.agents.create({ ...params, config });
}

// Picks a usable safe/planning provider (pinned or ranked by headroom), selects its pinned or light model + thinking,
// and calls `api.agents.create` (or `api.workspaces.ref(workspaceId).agents.create` when `workspaceId` is set).
// Caller-provided `create` may be a lazy factory so missing providers fail early.
export async function createLightAgent(opts: {
  api: AgentApi;
  pinnedProvider?: string;
  pinnedModel?: { provider?: string; model?: string };
  lightModels?: () => Promise<Map<string, LightSpec>>;
  noProviderError: string;
  startFailedError: string;
  create: LightAgentCreateParams | (() => LightAgentCreateParams | Promise<LightAgentCreateParams>);
}): Promise<PaseoAgentHandle> {
  const { api, pinnedProvider, pinnedModel, lightModels, noProviderError, startFailedError } = opts;
  const { options, current, ranked } = await providers(api, pinnedProvider);
  if (!current) throw new Error(noProviderError);
  // A provider the user chose is tried alone; otherwise every usable one in ranked order, so one out of quota does not stop creation.
  const tries = pinnedProvider && current === pinnedProvider ? [current] : ranked;
  const createParams = typeof opts.create === "function" ? await opts.create() : opts.create;
  const lights = (await lightModels?.()) ?? new Map<string, LightSpec>();
  let lastError: unknown = null;
  for (const target of tries) {
    const mode = options.find((o) => o.id === target)?.mode;
    const listed = await models(api, target);
    const light = lightChoice(listed, lights.get(target));
    // The SDK takes one "provider/model" string, so a model is always named: a model pinned in Settings, else the light one.
    const model = (pinnedModel?.provider === target && pinnedModel.model) || light.model?.id;
    if (!mode || !model) { lastError = new Error(`${target} lists no models on this host`); continue; }
    const thinking = model === light.model?.id ? light.thinking : null;
    const config = { provider: `${target}/${model}`, modeId: mode, ...(thinking ? { thinkingOptionId: thinking } : {}) };
    try {
      return await startAgent(api, createParams, config);
    } catch (e) { lastError = e; }
  }
  throw lastError instanceof Error ? lastError : new Error(startFailedError);
}

