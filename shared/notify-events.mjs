// The catalog of every notification the kit sends. Each event has one id, and `emitNotify` (notify.mjs) is the only way
// to send one. Keep the table in workflow/spec/notify.md equal to this list: a test compares them.
const event = (id, category, severity, needsYou) => Object.freeze({ id, category, severity, needsYou, channel: "push" });

export const NOTIFY_EVENTS = Object.freeze([
  event("report.needs-you", "report", "high", true),
  event("report.status", "report", "info", false),
  event("engine.stalled", "engine", "high", true),
  event("permission.waiting", "permission", "normal", true),
  event("permission.still-waiting", "permission", "high", true),
  event("supervisor.escalate", "supervisor", "high", true),
  event("supervisor.reauth-needed", "supervisor", "high", true),
]);

export const NOTIFY_EVENT_IDS = NOTIFY_EVENTS.map((e) => e.id);

export const notifyEvent = (id) => NOTIFY_EVENTS.find((e) => e.id === id) ?? null;
