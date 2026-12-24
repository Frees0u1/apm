// Shared heartbeat contract for board subscriptions (docs/board.md).
// The server emits a heartbeat every HEARTBEAT_MS so the client can tell a quiet feed from a dead connection.
import { z, type ZodType } from "zod";

export const HEARTBEAT_MS = 15_000;

export const heartbeatSchema = z.object({ __heartbeat: z.literal(true) });
export type HeartbeatEvent = z.infer<typeof heartbeatSchema>;

export function heartbeatEvent(): HeartbeatEvent {
  return { __heartbeat: true };
}

export function isHeartbeat(event: unknown): event is HeartbeatEvent {
  return typeof event === "object" && event !== null && (event as Record<string, unknown>).__heartbeat === true;
}

export function withHeartbeat<S extends ZodType>(schema: S) {
  return z.union([schema, heartbeatSchema]);
}
