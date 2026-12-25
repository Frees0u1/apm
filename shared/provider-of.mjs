import { KNOWN_PROVIDERS } from "./config-schema.mjs";

// Paseo's own provider ids that differ from the kit's. Kept in step with the adapters' `paseoId`
// by test/providers-registry.test.mjs (shared/ cannot import workflow/).
export const PROVIDER_ALIASES = Object.freeze({ antigravity: "agy", "codebuddy-code": "codebuddy" });

// The avatar family of a provider name: a kit name, a pool name (`agy:gemini`) or a Paseo provider id
// (`antigravity`) all give the kit provider; a name the kit does not know is "other".
export function providerOf(p) {
  const base = String(p ?? "").split(":")[0].trim().toLowerCase();
  const kit = Object.hasOwn(PROVIDER_ALIASES, base) ? PROVIDER_ALIASES[base] : base;
  return KNOWN_PROVIDERS.includes(kit) ? kit : "other";
}
