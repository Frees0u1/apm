// Which provider pause shows when one provider holds several, and which mode a pause means on the Machine page.
// Auto: the engine decides by quota (a quota pause or none). Off: a person's pause holds, with or without an expiry.
import type { RuntimeEntry } from "./panel.ts";

// The engine's automatic quota pause.
export const isQuotaPause = (e: RuntimeEntry | null | undefined) => !!e && e.by === "engine" && (e.reason ?? "").startsWith("quota:");

// A person's pause with no expiry (0), then a person's timed pause (1), then the engine's quota pause (2). Keep in step with
// `pauseRank` in machine.mjs.
export function pauseRank(e: RuntimeEntry): number {
  if (isQuotaPause(e)) return 2;
  return typeof e.until === "string" && e.until ? 1 : 0;
}

const untilMs = (e: RuntimeEntry) => (typeof e.until === "string" ? Date.parse(e.until) : NaN);

// Whether `a` replaces the held pause `b`: a lower rank wins, and of two timed pauses of a person the later expiry wins,
// because the provider stays Off until then. The first seen wins any other tie.
export function pauseOutranks(a: RuntimeEntry, b: RuntimeEntry): boolean {
  const [ra, rb] = [pauseRank(a), pauseRank(b)];
  return ra < rb || (ra === 1 && rb === 1 && untilMs(a) > untilMs(b));
}

export const providerMode = (pause: RuntimeEntry | null | undefined): "auto" | "off" => (pause && !isQuotaPause(pause) ? "off" : "auto");
