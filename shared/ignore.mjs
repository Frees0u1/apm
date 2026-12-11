// Deliberately ignore an error. An empty `catch {}` is a lint error (#424): when
// swallowing a failure really is right, say why with `ignore("why", e)`.
// Pure and bundle-safe: shared/ loads in the client, so `process` is read through
// globalThis and no Node module is imported. Silent unless APM_DEBUG is set, then
// the reason and the error go to stderr.
export function ignore(reason, err) {
  if (typeof reason !== "string" || reason.trim() === "") {
    throw new TypeError("ignore(reason, err): reason must be a non-empty string");
  }
  if (globalThis.process?.env?.APM_DEBUG) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[apm ignored] ${reason}: ${message}`);
  }
}
