import type { KitMessageKey, Message } from "./catalogs/en.mjs";

export type Values = Record<string, string | number>;

export type CatalogLike<K extends string = string> = {
  readonly meta: { readonly tag: string; readonly name: string };
  readonly messages: Partial<Record<K, Message>>;
};

export type EngineMessage = {
  readonly key: KitMessageKey | (string & {});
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

export function renderMessage(tag: string, msg: EngineMessage | null | undefined, fallback: string): string;
