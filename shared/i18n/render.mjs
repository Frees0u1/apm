// Shared i18n lookup core and Node render helper (`renderMessage`) for `kit.*` engine text.
// Fallback order for a key: exact tag, base language, first regional catalog of that base, then English.
import en from "./catalogs/en.mjs";
import zhCN from "./catalogs/zh-CN.mjs";

const DEFAULT_TAG = en.meta.tag;

export const SHARED_CATALOGS = [en, zhCN];

function pluralCategory(tag, count) {
  // Some React Native runtimes have no Intl.PluralRules.
  if (typeof Intl === "undefined" || typeof Intl.PluralRules !== "function") return count === 1 ? "one" : "other";
  return new Intl.PluralRules(tag).select(count);
}

function fill(text, values) {
  if (!values) return text;
  return text.replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(values, name) ? String(values[name]) : whole));
}

export function createLookup(catalogs, fallbackCatalog = en) {
  const byTag = new Map(catalogs.map((c) => [c.meta.tag.toLowerCase(), c]));
  const english = byTag.get(DEFAULT_TAG) ?? fallbackCatalog;
  // The catalogs to try for a tag, best first, with no repeat.
  const chain = (tag) => {
    const lower = typeof tag === "string" ? tag.toLowerCase() : "";
    const base = lower.split("-")[0];
    // Exact tag, base language, then the first regional catalog of that base (zh-TW gives zh-CN when only zh-CN exists).
    const regional = base ? catalogs.find((c) => c.meta.tag.toLowerCase().split("-")[0] === base) : undefined;
    const found = [byTag.get(lower), byTag.get(base), regional].filter(Boolean);
    return [...new Set([...found, english])];
  };

  const resolveTag = (tag) => chain(tag)[0].meta.tag;

  const lookup = (tag, key, values) => {
    for (const catalog of chain(tag)) {
      if (!Object.hasOwn(catalog.messages, key)) continue;
      const message = catalog.messages[key];
      if (message === undefined) continue;
      if (typeof message === "string") return fill(message, values);
      const count = values?.count == null ? NaN : Number(values.count);
      const text = Number.isFinite(count) ? (message[pluralCategory(catalog.meta.tag, count)] ?? message.other) : message.other;
      return fill(text, values);
    }
    return undefined;
  };

  return { resolveTag, lookup };
}

const sharedLookup = createLookup(SHARED_CATALOGS, en);

export function renderFrom(lookup, tag, msg, fallback) {
  if (!msg || typeof msg !== "object" || typeof msg.key !== "string" || !msg.key) return fallback;
  const vars = msg.vars && typeof msg.vars === "object" ? msg.vars : undefined;
  return lookup(typeof tag === "string" ? tag : "", msg.key, vars) ?? fallback;
}

export function renderMessage(tag, msg, fallback) {
  return renderFrom(sharedLookup.lookup, tag, msg, fallback);
}

// A shared helper that builds board text takes one of these as an optional last parameter. The client passes its `t`
// from `useT()`, which has the same `message` method. ENGLISH returns the English fallback the helper built.
export const ENGLISH = { message: (_msg, fallback) => fallback };
