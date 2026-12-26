// The list of catalogs. Data only: a new language is its catalog file plus one entry here.
// Shared `kit.*` messages for each tag are merged into the client catalog of that tag.
import en, { type Message } from "./en.ts";
import zhCN from "./zh-CN.ts";
import type { Catalog } from "../index.ts";
import type { KitMessageKey } from "../../../shared/i18n/catalogs/en.mjs";
import sharedZhCN from "../../../shared/i18n/catalogs/zh-CN.mjs";
import { SHARED_CATALOGS } from "../../../shared/i18n/render.mjs";

// Typecheck guard: every key declared in a non-English shared catalog must exist in KitMessageKey.
export function checkSharedCatalog<
  T extends { readonly meta: { readonly tag: string; readonly name: string }; readonly messages: Record<string, Message> },
>(
  catalog: T & (Exclude<keyof T["messages"], KitMessageKey> extends never ? unknown : { readonly __extraKey: Exclude<keyof T["messages"], KitMessageKey> }),
): T {
  return catalog;
}

checkSharedCatalog(sharedZhCN);

export function mergeSharedCatalogs(
  clientCatalogs: readonly Catalog[],
  sharedCatalogs: readonly { readonly meta: { readonly tag: string; readonly name: string }; readonly messages: Partial<Record<KitMessageKey, Message>> }[],
): Catalog[] {
  const byTag = new Map(sharedCatalogs.map((c) => [c.meta.tag.toLowerCase(), c.messages]));
  return clientCatalogs.map((c) => {
    const shared = byTag.get(c.meta.tag.toLowerCase());
    return shared ? { meta: c.meta, messages: { ...c.messages, ...shared } } : c;
  });
}

export const CATALOGS: readonly Catalog[] = mergeSharedCatalogs([en, zhCN], SHARED_CATALOGS);
