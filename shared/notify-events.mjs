// The catalog of every notification the kit sends. Each event has one id and one template, and `emitNotify` (notify.mjs) is
// the only way to send one. Keep the table in workflow/spec/notify.md equal to this list: a test compares them.
import { renderMessage } from "./i18n/render.mjs";

// `{ kind: "issue" | "pr", number }` as the text a person reads: `#7` or `PR #7`.
const refText = (ref) => (ref ? (ref.kind === "pr" ? `PR #${ref.number}` : `#${ref.number}`) : null);

// What a permission request or a stuck item is about: the ref when there is one, else the run id, then the role.
const whatOf = ({ ref, run, role }) => [refText(ref) ?? run, role].filter(Boolean).join(" ");

const event = (id, category, severity, needsYou, template) => Object.freeze({ id, category, severity, needsYou, channel: "push", template });

const report = (key) => ({ summary }) => ({ title: { key }, message: summary });
const followUp = (key) => ({ summary, title }) => ({ title: { key }, message: [title, summary].filter(Boolean).join(": ") });
const waiting = (key) => ({ waitMin, subject, ...rest }) => ({ key, vars: { what: whatOf(rest), waitMin, subject } });

export const NOTIFY_EVENTS = Object.freeze([
  event("report.needs-you", "report", "high", true, report("kit.notify.report.needs-you.title")),
  event("report.status", "report", "info", false, report("kit.notify.report.status.title")),
  // The stall push also carries the summary: its title follows whether a decision waits on the maintainer (`needs`).
  // A follow-up run's report (workflow/spec/engine.md, Follow-ups): `summary` is the agent's, `title` the follow-up's.
  event("follow-up.report", "follow-up", "info", false, followUp("kit.notify.follow-up.report.title")),
  event("follow-up.needs-you", "follow-up", "high", true, followUp("kit.notify.follow-up.needs-you.title")),
  event("engine.stalled", "engine", "high", true, (v) => report(v.needs ? "kit.notify.report.needs-you.title" : "kit.notify.report.status.title")(v)),
  event("engine.host-overloaded", "engine", "high", true, ({ repo, minutes, reason }) => ({
    title: { key: "kit.notify.engine.host-overloaded.title", vars: { repo, minutes } },
    message: { key: "kit.notify.engine.host-overloaded.message", vars: { reason } },
  })),
  event("permission.waiting", "permission", "normal", true, (v) => ({
    title: { key: "kit.notify.permission.waiting.title", vars: { repo: v.repo, what: whatOf(v) } },
    message: waiting("kit.notify.permission.waiting.message")(v),
  })),
  event("permission.still-waiting", "permission", "high", true, (v) => ({
    title: { key: "kit.notify.permission.still-waiting.title", vars: { repo: v.repo, what: whatOf(v) } },
    message: waiting("kit.notify.permission.still-waiting.message")(v),
  })),
  event("supervisor.escalate", "supervisor", "high", true, ({ repo, what, ref, msg, why }) => ({
    title: { key: "kit.notify.supervisor.escalate.title", vars: { repo, what } },
    message: { key: "kit.notify.supervisor.escalate.message", vars: { item: refText(ref) ?? msg, why } },
  })),
  event("supervisor.reauth-needed", "supervisor", "high", true, ({ repo }) => ({
    title: { key: "kit.notify.supervisor.reauth-needed.title", vars: { repo } },
    message: { key: "kit.notify.supervisor.reauth-needed.message" },
  })),
  // The board's notices (server/notices.ts). `subject` is the PR or issue title, `needed` the first line of what a blocked issue needs.
  event("pr.ready", "board", "high", true, ({ ref, subject }) => ({
    title: { key: "kit.notify.pr.ready.title" },
    message: [refText(ref), subject].filter(Boolean).join(" "),
  })),
  event("pr.merged", "board", "info", false, ({ ref, subject }) => ({
    title: { key: "kit.notify.pr.merged.title" },
    message: [refText(ref), subject].filter(Boolean).join(" "),
  })),
  event("issue.blocked", "board", "high", true, ({ ref, subject, needed }) => ({
    title: { key: "kit.notify.issue.blocked.title" },
    message: [refText(ref), needed || subject].filter(Boolean).join(" "),
  })),
]);

export const NOTIFY_EVENT_IDS = NOTIFY_EVENTS.map((e) => e.id);

export const notifyEvent = (id) => NOTIFY_EVENTS.find((e) => e.id === id) ?? null;

const renderPart = (tag, part) => {
  if (typeof part === "string") return part;
  if (part == null) return "";
  return renderMessage(tag, part, renderMessage("en", part, part.key ?? ""));
};

// One emoji per event id, the same in every language. Both stall titles share the stall emoji.
export const NOTIFY_EMOJI = Object.freeze({
  "report.needs-you": "🔔",
  "report.status": "📊",
  "follow-up.report": "📋",
  "follow-up.needs-you": "🔔",
  "engine.stalled": "⏳",
  "engine.host-overloaded": "🔥",
  "permission.waiting": "🔑",
  "permission.still-waiting": "⏰",
  "supervisor.escalate": "🚨",
  "supervisor.reauth-needed": "🔐",
  "pr.ready": "✅",
  "pr.merged": "🎉",
  "issue.blocked": "⛔",
});

// These catalog titles already start with `APM `. The key tells them from a title that starts with a repository name.
const BUILT_IN_PREFIX = new Set(["kit.notify.report.needs-you.title", "kit.notify.report.status.title"]);

// `APM <emoji> <title>`, with exactly one `APM`.
const brandTitle = (eventId, title, text) => {
  const rest = typeof title === "object" && BUILT_IN_PREFIX.has(title.key) ? text.replace(/^APM\s+/, "") : text;
  return `APM ${NOTIFY_EMOJI[eventId]} ${rest}`;
};

export function renderNotify(eventId, vars, tag = "en") {
  const ev = notifyEvent(eventId);
  if (!ev) throw new Error(`unknown notify event: ${eventId}`);
  const { title, message } = ev.template(vars ?? {});
  return { title: brandTitle(eventId, title, renderPart(tag, title)), message: renderPart(tag, message) };
}
