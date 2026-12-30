// The notifications page (docs/board.md): which channel each catalog event has now.
import { joinKey } from "../shared/config-schema.mjs";
import { NOTIFY_EVENTS } from "../shared/notify-events.mjs";
import type { MessageKey } from "./i18n/index.ts";

type NotifyChannel = "push" | "inbox" | "off";

const EVENT_LABEL_KEYS: Record<string, MessageKey> = {
  "report.needs-you": "settings.notifications.event.report.needs-you",
  "report.status": "settings.notifications.event.report.status",
  "follow-up.report": "settings.notifications.event.follow-up.report",
  "follow-up.needs-you": "settings.notifications.event.follow-up.needs-you",
  "engine.stalled": "settings.notifications.event.engine.stalled",
  "engine.host-overloaded": "settings.notifications.event.engine.host-overloaded",
  "permission.waiting": "settings.notifications.event.permission.waiting",
  "permission.still-waiting": "settings.notifications.event.permission.still-waiting",
  "supervisor.escalate": "settings.notifications.event.supervisor.escalate",
  "supervisor.reauth-needed": "settings.notifications.event.supervisor.reauth-needed",
  "pr.ready": "settings.notifications.event.pr.ready",
  "pr.merged": "settings.notifications.event.pr.merged",
  "issue.blocked": "settings.notifications.event.issue.blocked",
};

const MODE_LABEL_KEYS: Record<string, MessageKey> = {
  idle: "engine.supervisorMode.idle",
  copilot: "engine.supervisorMode.copilot",
  autopilot: "engine.supervisorMode.autopilot",
};

const CHANNEL_LABEL_KEYS: Record<NotifyChannel, MessageKey> = {
  push: "shell.channel.push",
  inbox: "shell.channel.inbox",
  off: "shell.channel.off",
};

export const NOTIFY_ROWS = NOTIFY_EVENTS.map((e) => ({ id: e.id, category: e.category, labelKey: EVENT_LABEL_KEYS[e.id] }));

// Events about the machine, not one repository's work: their log row opens the Machine page.
const MACHINE_EVENTS: ReadonlySet<string> = new Set(["engine.host-overloaded"]);
export const isMachineEvent = (id: string): boolean => MACHINE_EVENTS.has(id);

export const eventLabel = (id: string, t: (key: MessageKey) => string): string => {
  const key = EVENT_LABEL_KEYS[id];
  return key ? t(key) : id;
};

type EventConfig = { channel?: NotifyChannel; modes?: Record<string, unknown> };
const eventsOf = (config: Record<string, unknown>): Record<string, EventConfig | undefined> =>
  ((config.notifications as { events?: Record<string, EventConfig | undefined> } | undefined)?.events) ?? {};

// The base channel of one event in the effective config; an event with no entry sends a push (the catalog default).
export const channelOf = (config: Record<string, unknown>, id: string): NotifyChannel => eventsOf(config)[id]?.channel ?? "push";

export const CHANNELS: { value: NotifyChannel; labelKey: MessageKey }[] = [
  { value: "push", labelKey: "shell.channel.push" }, { value: "inbox", labelKey: "shell.channel.inbox" }, { value: "off", labelKey: "shell.channel.off" },
];
export type { NotifyChannel };

// The profile key of one event's channel. joinKey writes a dotted id in the bracket form: notifications.events["pr.ready"].channel.
export const channelKey = (id: string): string => joinKey(["notifications", "events", id, "channel"]);

// The `changes` of one profile save: only the channel of one event; a per-mode rule of the event stays as it is.
export const channelChange = (id: string, channel: NotifyChannel): Record<string, NotifyChannel> => ({ [channelKey(id)]: channel });

// The write state of one event row. `pending`: the channel being written. `saved`: written, but the settings read after it failed.
// `error` and `retry`: the write was refused, and the channel Retry sends again.
export type RowState = { pending?: NotifyChannel; saved?: NotifyChannel; error?: string; retry?: NotifyChannel };
export type RowEvent = { type: "start"; channel: NotifyChannel } | { type: "refused"; error: string } | { type: "unread" } | { type: "done" };

// The next state of a row. Each end of a write (refused, unread, done) clears `pending`, so a refused write shows the read channel again.
export function rowStep(s: RowState, e: RowEvent): RowState {
  switch (e.type) {
    case "start": return { pending: e.channel };
    case "refused": return { error: e.error, retry: s.pending };
    case "unread": return { saved: s.pending };
    case "done": return {};
  }
}

// The channel a row shows: the one being written, else the one saved but not yet read back, else the one read.
export const shownChannel = (read: NotifyChannel, s: RowState | undefined): NotifyChannel => s?.pending ?? s?.saved ?? read;

// The `changes` to save for a pick, or null when nothing must be sent: no active profile, a write already running, or the channel the row already shows.
export const writeRequest = (profile: string | null | undefined, id: string, read: NotifyChannel, s: RowState | undefined, channel: NotifyChannel): Record<string, NotifyChannel> | null =>
  !profile || s?.pending || channel === shownChannel(read, s) ? null : channelChange(id, channel);

// What the History group draws. The read error replaces the list only when no entries were read: a failed background
// refetch keeps the entries that are already on screen (the query holds the old data beside the error).
export const historyPane = (q: { isLoading: boolean; error: unknown; entries: number | undefined }): "loading" | "error" | "empty" | "list" =>
  q.isLoading ? "loading" : q.error && q.entries === undefined ? "error" : q.entries ? "list" : "empty";

const isChannel = (v: unknown): v is NotifyChannel => v === "push" || v === "inbox" || v === "off";
type ModeRule = { mode: string; channel: NotifyChannel };

// Per-mode channel overrides for one event. Reads both the `{ channel }` schema object and string shorthand used in fixtures.
export function modeRulesOf(config: Record<string, unknown>, id: string): ModeRule[] {
  const modes = eventsOf(config)[id]?.modes;
  if (!modes || typeof modes !== "object") return [];
  const out: ModeRule[] = [];
  for (const [mode, entry] of Object.entries(modes)) {
    const ch = typeof entry === "string" ? entry : (entry as { channel?: unknown } | null)?.channel;
    if (isChannel(ch)) out.push({ mode, channel: ch });
  }
  return out;
}

export const formatModeRules = (rules: ModeRule[], t: (key: MessageKey) => string): string =>
  rules.map((r) => `${MODE_LABEL_KEYS[r.mode] ? t(MODE_LABEL_KEYS[r.mode]) : r.mode}: ${t(CHANNEL_LABEL_KEYS[r.channel])}`).join(", ");

// True when the event has a per-mode rule: it can win over the base channel.
export const hasModeRule = (config: Record<string, unknown>, id: string): boolean => modeRulesOf(config, id).length > 0;
