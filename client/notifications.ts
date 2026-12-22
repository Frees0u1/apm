// The notifications page (docs/board.md): which channel each catalog event has now.
import { NOTIFY_EVENTS } from "../shared/notify-events.mjs";

type NotifyChannel = "push" | "inbox" | "off";
export const NOTIFY_ROWS = NOTIFY_EVENTS.map((e) => ({ id: e.id, category: e.category }));

type EventConfig = { channel?: NotifyChannel; modes?: Record<string, unknown> };
const eventsOf = (config: Record<string, unknown>): Record<string, EventConfig | undefined> =>
  ((config.notifications as { events?: Record<string, EventConfig | undefined> } | undefined)?.events) ?? {};

// The base channel of one event in the effective config; an event with no entry sends a push (the catalog default).
export const channelOf = (config: Record<string, unknown>, id: string): NotifyChannel => eventsOf(config)[id]?.channel ?? "push";

// What the History group draws. The read error replaces the list only when no entries were read: a failed background
// refetch keeps the entries that are already on screen (the query holds the old data beside the error).
export const historyPane = (q: { isLoading: boolean; error: unknown; entries: number | undefined }): "loading" | "error" | "empty" | "list" =>
  q.isLoading ? "loading" : q.error && q.entries === undefined ? "error" : q.entries ? "list" : "empty";

// True when the event has a per-mode rule: it can win over the base channel.
export const hasModeRule = (config: Record<string, unknown>, id: string): boolean => Object.keys(eventsOf(config)[id]?.modes ?? {}).length > 0;
