// Pure helpers for scripts/screenshots/run.mjs: --lang validation, old-ref i18n stub plugin,
// localized Playwright selector resolution with partial-catalog fallback, and template regexes.
import { ignore } from "../../shared/ignore.mjs";

const TAB_KEYS = {
  tasks: "shell.tab.tasks",
  reviews: "shell.tab.reviews",
  apm: "shell.tab.apm",
  stats: "shell.tab.stats",
  docs: "shell.tab.docs",
  Tasks: "shell.tab.tasks",
  "For you": "shell.tab.reviews",
  APM: "shell.tab.apm",
  Stats: "shell.tab.stats",
  Docs: "shell.tab.docs",
};

export function tabKeyFor(name) {
  return TAB_KEYS[name] ?? null;
}

export function parseLangArg(args) {
  if (!("lang" in args)) return { ok: true, lang: null };
  let canonical = null;
  try {
    canonical = args.lang ? Intl.getCanonicalLocales(args.lang)[0] ?? null : null;
  } catch (e) {
    ignore("invalid BCP 47 tag rejected below", e);
  }
  if (!canonical || canonical !== args.lang) {
    return { ok: false, error: `--lang takes a canonical BCP 47 tag (for example en or zh-CN), not "${args.lang ?? ""}".` };
  }
  return { ok: true, lang: canonical };
}

// When an older --ref predates client/i18n/index.ts, resolve that import to a no-op stub.
// esbuild rejects relative paths in `alias`, so this uses an onResolve plugin instead.
export function i18nStubPlugin(hasI18n, stubPath) {
  if (hasI18n) return [];
  return [{
    name: "i18n-stub",
    setup(build) {
      build.onResolve({ filter: /client[\\/]i18n[\\/]index\.ts$/ }, () => ({ path: stubPath }));
    },
  }];
}

// Resolve a catalog key in the page. Returns `fallback` when __t is missing (old ref without i18n)
// or when __t returns the key itself (partial catalog during the i18n migration window).
export function trPage(page, key, fallback, vars) {
  return page.evaluate(([k, fb, v]) => {
    const fn = globalThis.__t;
    if (typeof fn !== "function") return fb;
    const out = fn(k, v);
    return typeof out === "string" && out !== k ? out : fb;
  }, [key, fallback, vars]);
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Build a RegExp from a translated template rendered with placeholder tokens (for example __NUM__ -> \\d+).
export function patternFromTemplate(rendered, slots = {}, anchored = true) {
  let pattern = escapeRegExp(rendered);
  for (const [token, expr] of Object.entries(slots)) {
    pattern = pattern.replaceAll(escapeRegExp(token), expr);
  }
  return new RegExp(anchored ? `^${pattern}$` : pattern);
}
