export interface NotifyEvent {
  readonly id: string;
  readonly category: string;
  readonly severity: "high" | "normal" | "info";
  readonly needsYou: boolean;
  readonly channel: "push" | "inbox" | "off";
  readonly template: (vars: Record<string, unknown>) => { title: string; message: string };
}
export const NOTIFY_EVENTS: readonly NotifyEvent[];
export const NOTIFY_EVENT_IDS: string[];
export function notifyEvent(id: string): NotifyEvent | null;
