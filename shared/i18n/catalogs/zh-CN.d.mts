import type { Plural } from "./en.mjs";

type Messages = {
  readonly "kit.sample.title": string;
  readonly "kit.sample.greeting": string;
  readonly "kit.sample.items": Plural;
};

declare const catalog: {
  readonly meta: { readonly tag: "zh-CN"; readonly name: "简体中文" };
  readonly messages: Messages;
};

export default catalog;
