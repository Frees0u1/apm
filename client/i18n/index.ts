// The board's one i18n module: `t(key, values)` and `useT()` read the catalog of the active language.
// Fallback order for a key: the exact tag (zh-CN), the base language (zh), then English; a key no catalog has gives the key.
import { useMemo, useSyncExternalStore } from "react";
import { CATALOGS } from "./catalogs/index.ts";
import en, { type Message, type MessageKey, type Plural } from "./catalogs/en.ts";

export type { MessageKey };
export type Catalog = { meta: { tag: string; name: string }; messages: Partial<Record<MessageKey, Message>> };
type Values =Record<string, string | number>;
// The type of `t` and of the function `useT()` returns: a pure helper takes one as a parameter.
export type Translate = (key: MessageKey, values?: Values) => string;

const DEFAULT_TAG = en.meta.tag;

function pluralCategory(tag: string, count: number): keyof Plural {
  // Some React Native runtimes have no Intl.PluralRules.
  if (typeof Intl === "undefined" || typeof Intl.PluralRules !== "function") return count === 1 ? "one" : "other";
  return new Intl.PluralRules(tag).select(count) as keyof Plural;
}

function fill(text: string, values?: Values): string {
  if (!values) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : whole));
}

export function createI18n(catalogs: readonly Catalog[]) {
  const byTag = new Map(catalogs.map((c) => [c.meta.tag.toLowerCase(), c]));
  const english = byTag.get(DEFAULT_TAG) ?? (en as Catalog);
  // The catalogs to try for a tag, best first, with no repeat.
  const chain = (tag: string): Catalog[] => {
    const lower = tag.toLowerCase();
    const base = lower.split("-")[0];
    // Exact tag, base language, then the first regional catalog of that base (zh-TW gives zh-CN when only zh-CN exists).
    const regional = catalogs.find((c) => c.meta.tag.toLowerCase().split("-")[0] === base);
    const found = [byTag.get(lower), byTag.get(base), regional].filter((c): c is Catalog => !!c);
    return [...new Set([...found, english])];
  };
  const listeners = new Set<() => void>();
  let active = DEFAULT_TAG;

  const getLanguage = () => active;
  const setLanguage = (tag: string) => {
    const next = chain(tag)[0].meta.tag;
    if (next === active) return;
    active = next;
    listeners.forEach((l) => l());
  };
  const availableLanguages = () => catalogs.map((c) => ({ tag: c.meta.tag, name: c.meta.name }));

  const translate = (tag: string, key: string, values?: Values): string => {
    for (const catalog of chain(tag)) {
      const message = (catalog.messages as Record<string, Message | undefined>)[key];
      if (message === undefined) continue;
      if (typeof message === "string") return fill(message, values);
      const count = Number(values?.count);
      const text = Number.isFinite(count) ? (message[pluralCategory(catalog.meta.tag, count)] ?? message.other) : message.other;
      return fill(text, values);
    }
    return key;
  };

  const t = (key: MessageKey, values?: Values) => translate(active, key, values);
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  // Renders again when the language changes. The returned function reads the language of that render.
  const useT = () => {
    const tag = useSyncExternalStore(subscribe, getLanguage, getLanguage);
    // Same function until the language changes, so a view can list it in a dependency array.
    return useMemo(() => (key: MessageKey, values?: Values) => translate(tag, key, values), [tag]);
  };

  return { t, useT, subscribe, getLanguage, setLanguage, availableLanguages };
}

export const { t, useT, getLanguage, setLanguage, availableLanguages } = createI18n(CATALOGS);
