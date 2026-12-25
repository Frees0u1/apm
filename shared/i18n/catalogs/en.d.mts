export type Plural = { zero?: string; one?: string; two?: string; few?: string; many?: string; other: string };
export type Message = string | Plural;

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
};

export type KitMessageKey = keyof Messages;

declare const catalog: {
  readonly meta: { readonly tag: "en"; readonly name: "English" };
  readonly messages: Messages;
};

export default catalog;
