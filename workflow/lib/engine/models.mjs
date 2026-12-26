// APM provider, model and effort words -> Paseo provider, model and thinking ids.
// People keep APM's words (tiers, efforts); the run record stores both. `apm-flow doctor` checking this table against
// `paseo provider models --json` is not done yet.
import { discoverableProviders, parseTarget, resolveProvider, roleProviders } from "../providers.mjs";
import { providerFor } from "../providers/index.mjs";
import { DISPATCH_ROLES, MODEL_ROLES, modelListForRole, resolveTier } from "../protocol.mjs";

export const usageProviderId = (base) => providerFor(base)?.paseoId ?? base;
// { provider, model, thinking, notes[] } in Paseo terms. model "" means the provider's default; thinking null means
// the model's default.
export function toPaseo(target, model = "", effort = "", opts = {}) {
  const base = parseTarget(target).provider;
  const provider = usageProviderId(base);
  const asked = { model: String(model || ""), thinking: effort || null, notes: [] };
  const { model: m, thinking, notes } = providerFor(base)?.paseoModel?.(asked.model, asked.thinking, opts) ?? asked;
  return { provider, model: m, thinking, notes };
}

// Built-in light tier of every provider with one (never reads a repo profile), as Paseo ids.
export function lightModels() {
  const out = [];
  for (const apm of discoverableProviders()) {
    const lp = resolveProvider({ providers: {} }, apm);
    if (!lp.tiers?.light) continue;
    out.push({ apm, ...toPaseo(apm, resolveTier("light", lp.tiers), lp.efforts?.light || "low") });
  }
  return out;
}

export function formatModelSummary(p, name, config) {
  const fmtModel = (v) => (Array.isArray(v) ? v.map((x) => resolveTier(x, p.tiers)).join(" | ") : resolveTier(v, p.tiers) || "default");
  return [
    `provider ${p.target || name}`,
    `permissionMode: ${config.dispatch.permissionMode}`,
    `tiers: ${Object.entries(p.tiers).map(([t, m]) => `${t}=${m}`).join(", ") || "none"}`,
    `labels: ${Object.entries(p.models).map(([l, v]) => `${l}=${l === "default" && typeof v === "string" && v !== "default" && p.models[v] !== undefined ? `${v} (${fmtModel(p.models[v])})` : fmtModel(v)}`).join(", ") || "none"}`,
    `roles: ${MODEL_ROLES.map((r) => `${r}=${modelListForRole(p, r).join(" | ") || "default"}`).join(", ")}`,
    `efforts: ${Object.entries(p.efforts || {}).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
    `roleProviders: ${DISPATCH_ROLES.map((r) => `${r}=${roleProviders(config, r).join(">")}`).join(", ")}`,
  ];
}
