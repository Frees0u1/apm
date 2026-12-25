// The English shared catalog for engine and board-server text (`kit.*` keys).
// A value is a string or a plural object ({ zero?, one?, two?, few?, many?, other }); `{name}` marks a value from `vars`.
export default {
  meta: { tag: "en", name: "English" },
  messages: {
    "kit.sample.title": "Engine",
    "kit.sample.greeting": "Hello, {name}",
    "kit.sample.items": { one: "{count} task", other: "{count} tasks" },
    "kit.notify.report.needs-you.title": "APM needs you",
    "kit.notify.report.status.title": "APM status",
    "kit.notify.engine.host-overloaded.title": "{repo}: no new work for {minutes}m, the host is overloaded",
    "kit.notify.engine.host-overloaded.message": "{reason}. Work in progress goes on. Look at what loads the host, or change engine.hostLoad (apm-flow runtime ls shows the pause).",
    "kit.notify.permission.waiting.title": "{repo}: {what} is waiting",
    "kit.notify.permission.waiting.message": "{what} has waited {waitMin}m for permission to run: {subject}",
    "kit.notify.permission.still-waiting.title": "{repo}: {what} is still waiting",
    "kit.notify.permission.still-waiting.message": "{what} has waited {waitMin}m for permission to run: {subject}. It keeps waiting until you answer.",
    "kit.notify.supervisor.escalate.title": "{repo}: supervisor could not finish {what}",
    "kit.notify.supervisor.escalate.message": "{item} {why}; check Paseo.",
    "kit.notify.supervisor.reauth-needed.title": "{repo}: Autopilot supervisor has no autopilot rights",
    "kit.notify.supervisor.reauth-needed.message": "The Autopilot supervisor has no agent you authorized. Open the APM board and click Create new supervisor.",
    "kit.notify.pr.ready.title": "Ready for approval",
    "kit.notify.pr.merged.title": "Merged",
    "kit.notify.issue.blocked.title": "Blocked",
  },
};
