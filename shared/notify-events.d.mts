import type { EngineMessage } from "./i18n/render.mjs";

export type NotifyPart = string | EngineMessage;

export interface NotifyEvent {
  readonly id: string;
  readonly category: string;
  readonly severity: "high" | "normal" | "info";
  readonly needsYou: boolean;
  readonly channel: "push" | "inbox" | "off";
  readonly template: (vars: Record<string, unknown>) => { title: NotifyPart; message: NotifyPart };
}
export const NOTIFY_EVENTS: readonly NotifyEvent[];
export const NOTIFY_EVENT_IDS: string[];
export function notifyEvent(id: string): NotifyEvent | null;
export function renderNotify(eventId: string, vars: Record<string, unknown>, tag?: string): { title: string; message: string };
