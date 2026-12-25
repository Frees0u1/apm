import type { Plural } from "./en.mjs";

type Messages = {
  readonly "kit.sample.title": string;
  readonly "kit.sample.greeting": string;
  readonly "kit.sample.items": Plural;
  readonly "kit.notify.report.needs-you.title": string;
  readonly "kit.notify.report.status.title": string;
  readonly "kit.notify.engine.host-overloaded.title": string;
  readonly "kit.notify.engine.host-overloaded.message": string;
  readonly "kit.notify.permission.waiting.title": string;
  readonly "kit.notify.permission.waiting.message": string;
  readonly "kit.notify.permission.still-waiting.title": string;
  readonly "kit.notify.permission.still-waiting.message": string;
  readonly "kit.notify.supervisor.escalate.title": string;
  readonly "kit.notify.supervisor.escalate.message": string;
  readonly "kit.notify.supervisor.reauth-needed.title": string;
  readonly "kit.notify.supervisor.reauth-needed.message": string;
  readonly "kit.notify.pr.ready.title": string;
  readonly "kit.notify.pr.merged.title": string;
  readonly "kit.notify.issue.blocked.title": string;
  readonly "kit.server.tick": string;
  readonly "kit.server.supervisor.autopilot-waiting": string;
  readonly "kit.server.supervisor.nudged-waiting": string;
  readonly "kit.server.supervisor.next-tick": string;
  readonly "kit.server.already-running": string;
  readonly "kit.server.already-running-run": string;
  readonly "kit.server.no-checkout": string;
  readonly "kit.server.engine-refused": string;
  readonly "kit.server.close-reason": string;
  readonly "kit.server.nothing-to-save": string;
  readonly "kit.server.override-value": string;
  readonly "kit.server.specify-enabled": string;
  readonly "kit.server.before-not-time": string;
};

declare const catalog: {
  readonly meta: { readonly tag: "zh-CN"; readonly name: "简体中文" };
  readonly messages: Messages;
};

export default catalog;
