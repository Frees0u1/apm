export type Plural = { zero?: string; one?: string; two?: string; few?: string; many?: string; other: string };
export type Message = string | Plural;

type Messages = {
  readonly "kit.sample.title": string;
  readonly "kit.sample.greeting": string;
  readonly "kit.sample.items": Plural;
};

export type KitMessageKey = keyof Messages;

declare const catalog: {
  readonly meta: { readonly tag: "en"; readonly name: "English" };
  readonly messages: Messages;
};

export default catalog;
