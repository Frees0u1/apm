// Kept data (docs/board.md "Kept data"): the last good value of each listed feed and read, kept per repository and contract
// so a tab can show it at once while the live answer is on its way. Only board contracts on a fixed list are kept, a value
// that looks like a secret is never written, and every limit (entry size, total size, age) is a named constant. The store
// is free of React and takes its storage and clock as arguments, so Node tests run it with a fake of each.
import type { ZodType } from "zod";
import { hasCredential } from "../shared/credential.mjs";
import { ignore } from "../shared/ignore.mjs";
import {
  agentStats, attentionPage, boardIssuePreview, boardIssues, boardPrPreview, boardPrs, docsList, engineStatus, forYouFeed, inbox,
  lineAt, runsFeed, runsPage, runtimeFeed, supervisorSummary, whoami,
} from "../shared/contracts.ts";

export const KEPT_PREFIX = "apm.kept.v1:";
const KEPT_ENTRY_MAX_BYTES = 256 * 1024;
const KEPT_TOTAL_MAX_BYTES = 2 * 1024 * 1024;
const KEPT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// The contracts the store keeps, by the name a key carries. The names come from the contract objects of shared/contracts.ts, so
// a renamed contract is a type error here and cannot drift from this list.
export const KEPT_CONTRACTS = {
  engineStatus, inbox, runsFeed, runtimeFeed, forYouFeed,
  boardIssues, boardPrs, boardIssuePreview, boardPrPreview, lineAt, attentionPage, runsPage, docsList, agentStats, supervisorSummary, whoami,
} as const;
const isKeptName = (name: string): name is keyof typeof KEPT_CONTRACTS => Object.hasOwn(KEPT_CONTRACTS, name);

// A value whose text holds a credential (shared/credential.mjs: a token prefix with a token body) is not written: a token that
// reached a board answer must not reach device storage. Text that only names a prefix, such as "ghp_", is kept.

export type KeptStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): string[];
};
export type KeptLimits = { entryBytes: number; totalBytes: number; maxAgeMs: number };
type Stored = { savedAt: number; value: unknown };

export function memoryStorage(): KeptStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
    keys: () => [...map.keys()],
  };
}

// The browser storage when it exists and works, else memory (the data is then lost on a reload).
export function browserStorage(): KeptStorage {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return memoryStorage();
    const probe = `${KEPT_PREFIX}probe`;
    ls.setItem(probe, "1");
    ls.removeItem(probe);
    return {
      getItem: (k) => ls.getItem(k),
      setItem: (k, v) => ls.setItem(k, v),
      removeItem: (k) => ls.removeItem(k),
      keys: () => Array.from({ length: ls.length }, (_, i) => ls.key(i)).filter((k): k is string => k !== null),
    };
  } catch {
    return memoryStorage();
  }
}

export function createKeptData(deps: { storage?: KeptStorage; now?(): number; limits?: Partial<KeptLimits> } = {}) {
  const storage = deps.storage ?? browserStorage();
  const now = deps.now ?? (() => Date.now());
  const limits: KeptLimits = { entryBytes: KEPT_ENTRY_MAX_BYTES, totalBytes: KEPT_TOTAL_MAX_BYTES, maxAgeMs: KEPT_MAX_AGE_MS, ...deps.limits };

  const keyOf = (repo: string, name: string) => `${KEPT_PREFIX}${repo}:${name}`;
  // Every storage call is guarded: a storage that throws (private mode, a revoked permission) behaves as an empty one.
  const safe = <T>(run: () => T, fallback: T): T => { try { return run(); } catch { return fallback; } };
  // The size and the save time of each kept entry, built once on the first put and kept up to date by this store's own puts and
  // removes, so a put reads no entry and parses none to find out whether the total cap is reached. Another tab's write is not
  // in it until this store next touches that key.
  let index: Map<string, { at: number; size: number }> | null = null;
  const remove = (key: string) => { index?.delete(key); safe(() => storage.removeItem(key), undefined); };
  const raw = (key: string) => safe(() => storage.getItem(key), null);
  function ensureIndex() {
    if (index) return index;
    const built = new Map<string, { at: number; size: number }>();
    for (const k of safe(() => storage.keys(), [] as string[])) {
      if (!k.startsWith(KEPT_PREFIX)) continue;
      const text = raw(k);
      if (text === null) continue;
      let at = 0;
      try { at = Number((JSON.parse(text) as Partial<Stored> | null)?.savedAt) || 0; } catch (e) { ignore("an entry that is not JSON counts as the oldest and goes first", e); }
      built.set(k, { at, size: text.length });
    }
    index = built;
    return built;
  }

  function parse(key: string): Stored | null {
    const text = raw(key);
    if (text === null) return null;
    try {
      const data = JSON.parse(text) as Partial<Stored> | null;
      if (data && typeof data.savedAt === "number" && "value" in data) return { savedAt: data.savedAt, value: data.value };
    } catch (e) { ignore("a kept entry that is not JSON is a miss and is deleted below", e); }
    remove(key);
    return null;
  }

  // The entry when it is fresh and valid, else null; a stale or invalid entry is deleted.
  function load(repo: string, name: string, schema?: ZodType): Stored | null {
    if (!isKeptName(name)) return null;
    const key = keyOf(repo, name);
    const entry = parse(key);
    if (!entry) return null;
    const age = now() - entry.savedAt;
    if (age > limits.maxAgeMs || age < 0) { remove(key); return null; }
    if (schema) {
      const checked = schema.safeParse(entry.value);
      if (!checked.success) { remove(key); return null; }
      return { savedAt: entry.savedAt, value: checked.data };
    }
    return entry;
  }

  // Frees room for `need` more bytes: the oldest entries go first. It returns at once when the new entry fits.
  function makeRoom(need: number, keep: string) {
    const rows = [...ensureIndex()].filter(([k]) => k !== keep);
    let total = rows.reduce((n, [, r]) => n + r.size, 0) + need;
    if (total <= limits.totalBytes) return;
    for (const [k, r] of rows.sort((a, b) => a[1].at - b[1].at)) {
      if (total <= limits.totalBytes) break;
      remove(k);
      total -= r.size;
    }
  }

  return {
    keptGet<T>(repo: string, name: string, schema: ZodType<T>): { value: T; savedAt: number } | null {
      const entry = load(repo, name, schema);
      return entry ? { value: entry.value as T, savedAt: entry.savedAt } : null;
    },
    // True when the value is stored. A name off the list, a value that looks like a secret, a value that does not serialize
    // and a value over the entry cap are refused; a refused value also deletes an older entry under its key.
    keptPut(repo: string, name: string, value: unknown): boolean {
      if (!isKeptName(name)) return false;
      const key = keyOf(repo, name);
      const at = now();
      let text: string | undefined;
      try { text = JSON.stringify({ savedAt: at, value } satisfies Stored); } catch { text = undefined; }
      if (text === undefined || hasCredential(text) || text.length > limits.entryBytes || text.length > limits.totalBytes) {
        remove(key);
        return false;
      }
      makeRoom(text.length, key);
      try { storage.setItem(key, text); } catch { return false; }
      ensureIndex().set(key, { at, size: text.length });
      return true;
    },
    keptAge(repo: string, name: string): number | null {
      const entry = load(repo, name);
      return entry ? Math.max(0, now() - entry.savedAt) : null;
    },
  };
}

export const { keptGet, keptPut, keptAge } = createKeptData();
