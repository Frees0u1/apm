export interface NotifyEvent {
  readonly id: string;
  readonly category: string;
  readonly severity: "high" | "normal" | "info";
  readonly needsYou: boolean;
  readonly channel: "push" | "inbox" | "off";
}
export const NOTIFY_EVENTS: readonly NotifyEvent[];
export const NOTIFY_EVENT_IDS: string[];
export function notifyEvent(id: string): NotifyEvent | null;
