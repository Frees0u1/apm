// The board's one i18n module: `t(key, values)` and `useT()` read the catalog of the active language.
// Fallback order for a key: the exact tag (zh-CN), the base language (zh), then English; a key no catalog has gives the key.
import { useMemo, useSyncExternalStore } from "react";
import { createLookup, renderFrom, type Values, type WireMessage } from "../../shared/i18n/render.mjs";
import { CATALOGS } from "./catalogs/index.ts";
import en, { type Message, type MessageKey } from "./catalogs/en.ts";

export type { MessageKey };
export type Catalog = { meta: { tag: string; name: string }; messages: Partial<Record<MessageKey, Message>> };
// The type of `t` and of the function `useT()` returns: a pure helper takes one as a parameter.
export type Translate = (key: MessageKey, values?: Values) => string;
export type Translator = Translate & {
  message: (msg: WireMessage | null | undefined, fallback: string) => string;
};

const DEFAULT_TAG = en.meta.tag;

export function createI18n(catalogs: readonly Catalog[]) {
  const { resolveTag, lookup } = createLookup(catalogs, en);
  const listeners = new Set<() => void>();
  let active = DEFAULT_TAG;

  const getLanguage = () => active;
  const setLanguage = (tag: string) => {
    const next = resolveTag(tag);
    if (next === active) return;
    active = next;
    listeners.forEach((l) => l());
  };
  const availableLanguages = () => catalogs.map((c) => ({ tag: c.meta.tag, name: c.meta.name }));
  const translate = (tag: string, key: string, values?: Values): string => lookup(tag, key, values) ?? key;
  const makeTranslator = (getTag: () => string): Translator =>
    Object.assign(
      (key: MessageKey, values?: Values) => translate(getTag(), key, values),
      { message: (msg: WireMessage | null | undefined, fallback: string) => renderFrom(lookup, getTag(), msg, fallback) },
    );

  const t = makeTranslator(getLanguage);
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  // Renders again when the language changes. The returned function reads the language of that render.
  const useT = (): Translator => {
    const tag = useSyncExternalStore(subscribe, getLanguage, getLanguage);
    // Same function until the language changes, so a view can list it in a dependency array.
    return useMemo(() => makeTranslator(() => tag), [tag]);
  };

  return { t, useT, subscribe, getLanguage, setLanguage, availableLanguages };
}

export const { t, useT, getLanguage, setLanguage, availableLanguages } = createI18n(CATALOGS);
