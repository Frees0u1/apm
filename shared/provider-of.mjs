import { KNOWN_PROVIDERS } from "./config-schema.mjs";

// The avatar family of a pool name (`agy:gemini` is agy); a provider the kit does not know is "other".
export function providerOf(p) {
  const base = String(p ?? "").split(":")[0].trim().toLowerCase();
  return KNOWN_PROVIDERS.includes(base) ? base : "other";
}
