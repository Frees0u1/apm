// APM provider, model and effort words -> Paseo provider, model and thinking ids.
// People keep APM's words (tiers, efforts); the run record stores both. `apm-flow doctor` checking this table against
// `paseo provider models --json` is not done yet.
import { parseTarget } from "../providers.mjs";
import { providerFor } from "../providers/index.mjs";

export const paseoProviderId = (base) => providerFor(base)?.paseoId ?? base;
// { provider, model, thinking, notes[] } in Paseo terms. model "" means the provider's default; thinking null means
// the model's default.
export function toPaseo(target, model = "", effort = "", opts = {}) {
  const base = parseTarget(target).provider;
  const provider = paseoProviderId(base);
  const asked = { model: String(model || ""), thinking: effort || null, notes: [] };
  const { model: m, thinking, notes } = providerFor(base)?.paseoModel?.(asked.model, asked.thinking, opts) ?? asked;
  return { provider, model: m, thinking, notes };
}
