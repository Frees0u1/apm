// The catalog of every notification the kit sends. Each event has one id and one template, and `emitNotify` (notify.mjs) is
// the only way to send one. Keep the table in workflow/spec/notify.md equal to this list: a test compares them.

// `{ kind: "issue" | "pr", number }` as the text a person reads: `#7` or `PR #7`.
const refText = (ref) => (ref ? (ref.kind === "pr" ? `PR #${ref.number}` : `#${ref.number}`) : null);

// What a permission request or a stuck item is about: the ref when there is one, else the run id, then the role.
const whatOf = ({ ref, run, role }) => [refText(ref) ?? run, role].filter(Boolean).join(" ");

const event = (id, category, severity, needsYou, template) => Object.freeze({ id, category, severity, needsYou, channel: "push", template });

const report = (title) => ({ summary }) => ({ title, message: summary });
const waiting = ({ waitMin, subject, ...rest }) => `${whatOf(rest)} has waited ${waitMin}m for permission to run: ${subject}`;

export const NOTIFY_EVENTS = Object.freeze([
  event("report.needs-you", "report", "high", true, report("APM needs you")),
  event("report.status", "report", "info", false, report("APM status")),
  // The stall push also carries the summary: its title follows whether a decision waits on the maintainer (`needs`).
  event("engine.stalled", "engine", "high", true, (v) => report(v.needs ? "APM needs you" : "APM status")(v)),
  event("engine.host-overloaded", "engine", "high", true, ({ repo, minutes, reason }) => ({ title: `${repo}: no new work for ${minutes}m, the host is overloaded`, message: `${reason}. Work in progress goes on. Look at what loads the host, or change engine.hostLoad (apm-flow runtime ls shows the pause).` })),
  event("permission.waiting", "permission", "normal", true, (v) => ({ title: `${v.repo}: ${whatOf(v)} is waiting`, message: waiting(v) })),
  event("permission.still-waiting", "permission", "high", true, (v) => ({ title: `${v.repo}: ${whatOf(v)} is still waiting`, message: `${waiting(v)}. It keeps waiting until you answer.` })),
  event("supervisor.escalate", "supervisor", "high", true, ({ repo, what, ref, msg, why }) => ({ title: `${repo}: supervisor could not finish ${what}`, message: `${refText(ref) ?? msg} ${why}; check Paseo.` })),
  event("supervisor.reauth-needed", "supervisor", "high", true, ({ repo }) => ({ title: `${repo}: Autopilot supervisor has no autopilot rights`, message: "The Autopilot supervisor has no agent you authorized. Open the APM board and click Create new supervisor." })),
  // The board's notices (server/notices.ts). `subject` is the PR or issue title, `needed` the first line of what a blocked issue needs.
  event("pr.ready", "board", "high", true, ({ ref, subject }) => ({ title: "Ready for approval", message: [refText(ref), subject].filter(Boolean).join(" ") })),
  event("pr.merged", "board", "info", false, ({ ref, subject }) => ({ title: "Merged", message: [refText(ref), subject].filter(Boolean).join(" ") })),
  event("issue.blocked", "board", "high", true, ({ ref, subject, needed }) => ({ title: "Blocked", message: [refText(ref), needed || subject].filter(Boolean).join(" ") })),
]);

export const NOTIFY_EVENT_IDS = NOTIFY_EVENTS.map((e) => e.id);

export const notifyEvent = (id) => NOTIFY_EVENTS.find((e) => e.id === id) ?? null;
