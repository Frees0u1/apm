import type { KitMessageKey, Message } from "./catalogs/en.mjs";

export type Values = Record<string, string | number>;

export type CatalogLike<K extends string = string> = {
  readonly meta: { readonly tag: string; readonly name: string };
  readonly messages: Partial<Record<K, Message>>;
};

export type EngineMessage = {
  readonly key: KitMessageKey;
  readonly vars?: Values;
};

export type WireMessage = {
  readonly key: string;
  readonly vars?: Values;
};

export const SHARED_CATALOGS: readonly CatalogLike<KitMessageKey>[];

export function createLookup(
  catalogs: readonly CatalogLike[],
  fallbackCatalog?: CatalogLike,
): {
  resolveTag: (tag: string) => string;
  lookup: (tag: string, key: string, values?: Values) => string | undefined;
};

export function renderFrom(
  lookup: (tag: string, key: string, values?: Values) => string | undefined,
  tag: string,
  msg: WireMessage | null | undefined,
  fallback: string,
): string;

export function renderMessage(tag: string, msg: WireMessage | null | undefined, fallback: string): string;

export type Translate = { message(msg: EngineMessage, fallback: string): string };

export const ENGLISH: Translate;
