// Non-blocking mode shared schemas and 1m..5h wait-threshold parsing/formatting.
// Pure module (no Node or workflow/ imports) so both client and server share identical validation.
import { z } from "zod";

export const NON_BLOCKING_MIN_MINUTES = 1;
export const NON_BLOCKING_MAX_MINUTES = 300;
export const NON_BLOCKING_DEFAULT_MINUTES = 15;

// Parses a wait threshold as integer minutes (e.g. "15", 15, "15m", "1h", "1.5h").
// Accepts 1..300 minutes (1m..5h), matching workflow/lib/engine/non-blocking.mjs.
export function parseNonBlockingWait(raw: string | number | null | undefined): { ok: true; minutes: number } | { ok: false; error: string } {
  if (raw == null || raw === "") {
    return { ok: false, error: `Wait must be between ${NON_BLOCKING_MIN_MINUTES}m and ${NON_BLOCKING_MAX_MINUTES}m (5h).` };
  }
  let minutes: number;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      return { ok: false, error: `Wait must be a whole number of minutes (${NON_BLOCKING_MIN_MINUTES}..${NON_BLOCKING_MAX_MINUTES}).` };
    }
    minutes = raw;
  } else {
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) {
      minutes = Number(s);
    } else {
      const m = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.exec(s);
      if (!m) {
        return { ok: false, error: `Invalid wait "${s}"; use minutes or hours like 15, 15m, 1h, 5h (${NON_BLOCKING_MIN_MINUTES}m..5h).` };
      }
      const n = Number(m[1]);
      const unit = m[2].toLowerCase();
      const rawMinutes = unit.startsWith("h") ? n * 60 : n;
      if (!Number.isFinite(rawMinutes) || !Number.isInteger(rawMinutes)) {
        return { ok: false, error: `Wait "${s}" must resolve to a whole number of minutes (${NON_BLOCKING_MIN_MINUTES}..${NON_BLOCKING_MAX_MINUTES}).` };
      }
      minutes = rawMinutes;
    }
  }
  if (minutes < NON_BLOCKING_MIN_MINUTES || minutes > NON_BLOCKING_MAX_MINUTES) {
    return { ok: false, error: `Wait ${minutes}m is out of range; allowed range is ${NON_BLOCKING_MIN_MINUTES}m..${NON_BLOCKING_MAX_MINUTES}m (1m..5h).` };
  }
  return { ok: true, minutes };
}

export function formatNonBlockingWait(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export const nonBlockingSchema = z.object({
  enabled: z.boolean(),
  waitMinutes: z.number().int().min(NON_BLOCKING_MIN_MINUTES).max(NON_BLOCKING_MAX_MINUTES),
  updatedAt: z.string().nullable().optional(),
  updatedBy: z.string().nullable().optional(),
  source: z.enum(["config", "runtime"]).optional(),
});
export type NonBlockingState = z.infer<typeof nonBlockingSchema>;

export const userWaitSuspendedSchema = z.object({
  at: z.string(),
  since: z.string(),
  reason: z.string(),
  thresholdMinutes: z.number(),
  decisionId: z.string().nullable().optional(),
  pendingResume: z.object({
    requestId: z.string(),
    answer: z.string(),
    at: z.string().optional(),
  }).passthrough().nullable().optional(),
});
export type UserWaitSuspended = z.infer<typeof userWaitSuspendedSchema>;
