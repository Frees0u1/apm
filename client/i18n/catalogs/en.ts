// The English catalog: the source of `MessageKey` and the text every other language falls back to.
// A value is a string or a plural object ({ one, other, ... }); `{name}` marks a value from `t(key, values)`.
import sharedEn, { type KitMessageKey, type Message } from "../../../shared/i18n/catalogs/en.mjs";

export type { Message };

const clientMessages = {
  "i18n.sample.title": "Board",
  "i18n.sample.greeting": "Hello, {name}",
  "i18n.sample.items": { one: "{count} item", other: "{count} items" },
  "settings.language.title": "Language",
  "settings.language.row": "Board language",
  "settings.language.choose": "Choose the board language",
  "settings.language.saved": "Language saved",
  "settings.language.failed": "Couldn't save the language: {error}",
  "about.tabOpens.title": "Tab opens",
  "about.tabOpens.row": "Opens",
  "about.tabOpens.none": "None yet",
} satisfies Record<string, Message>;

export type MessageKey = keyof typeof clientMessages | KitMessageKey;

const messages: Record<MessageKey, Message> = { ...clientMessages, ...sharedEn.messages };

export default { meta: { tag: "en", name: "English" }, messages };
