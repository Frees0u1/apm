// Kept data (client/kept-data.ts): keys, the two storage adapters, the limits, the fixed list and the secret guard. Every test
// injects a storage and a clock, so nothing touches real browser storage.
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  browserStorage, createKeptData, keptAge, keptGet, keptPut, KEPT_CONTRACTS, KEPT_PREFIX, memoryStorage, type KeptLimits, type KeptStorage,
} from "../client/kept-data.ts";
import { whoami } from "../shared/contracts.ts";

const schema = whoami.output;
const value = { user: "me", error: null };

function clock() {
  let t = 1_000_000;
  return { now: () => t, add: (n: number) => { t += n; } };
}
// The kept entries of a storage: the login marker of each repository is not one.
const entryKeys = (s: KeptStorage) => s.keys().filter((k) => k.startsWith(KEPT_PREFIX));
function make(limits?: Partial<KeptLimits>) {
  const k = clock();
  const storage = memoryStorage();
  return { k, storage, kept: createKeptData({ storage, now: k.now, limits }) };
}

test("a put is read back under the key apm.kept.v1:<repo>:<contract>, and repositories do not mix", () => {
  const { k, storage, kept } = make();
  assert.equal(kept.keptPut("a/b", "whoami", value), true);
  assert.deepEqual(entryKeys(storage), [`${KEPT_PREFIX}a/b:whoami`]);
  k.add(5000);
  assert.deepEqual(kept.keptGet("a/b", "whoami", schema), { value, savedAt: 1_000_000 });
  assert.equal(kept.keptAge("a/b", "whoami"), 5000);
  assert.equal(kept.keptGet("c/d", "whoami", schema), null);
  assert.equal(kept.keptAge("c/d", "whoami"), null);
});

test("the fixed list is built from the contract objects", () => {
  for (const name of ["engineStatus", "inbox", "runsFeed", "runtimeFeed", "forYouFeed", "boardIssues", "boardPrs", "boardIssuePreview", "boardPrPreview", "lineAt", "attentionPage", "runsPage", "docsList", "agentStats", "supervisorSummary", "whoami"]) {
    assert.ok(name in KEPT_CONTRACTS, name);
  }
  const { kept } = make();
  assert.equal(kept.keptPut("a/b", "decideRpc", { ok: true }), false);
  assert.equal(kept.keptGet("a/b", "decideRpc", z.unknown()), null);
});

test("a value that holds a credential is refused, and an older entry under its key is deleted", () => {
  const { storage, kept } = make();
  const body = "A1b2C3d4E5f6G7h8I9j0K1l2";
  for (const text of [
    `ghp_${body}`, `ghs_${body}`, `ghu_${body}`, `gho_${body}`, `github_pat_${body}`, `xoxb-1234567890-${body}`,
    `Bearer ${body}`, `authorization: bearer ${body}`, `sk-${body}`, "AKIA0123456789ABCDEF", `glpat-${body}`, `npm_${"a1B2".repeat(9)}`,
    "-----BEGIN RSA PRIVATE KEY-----",
  ]) {
    kept.keptPut("a/b", "whoami", value);
    assert.equal(entryKeys(storage).length, 1);
    assert.equal(kept.keptPut("a/b", "whoami", { user: `see ${text} here`, error: null }), false, text);
    assert.deepEqual(entryKeys(storage), [], text);
  }
});

test("text that only names a token prefix is kept", () => {
  const { kept } = make();
  const prose = { user: "the guard refuses ghp_, github_pat_ and Bearer  and a -----BEGIN header", error: null };
  assert.equal(kept.keptPut("a/b", "whoami", prose), true);
  assert.deepEqual(kept.keptGet("a/b", "whoami", schema)?.value, prose);
});

test("a put reads and parses no entry while the total cap has room, and the index sees the puts of this store", () => {
  const { k, storage, kept } = make();
  kept.keptPut("a/1", "whoami", value);
  let reads = 0;
  // Only reads of kept entries count: the login marker of a repository is read on each whoami put.
  const counted: KeptStorage = { ...storage, getItem: (key) => { if (key.startsWith(KEPT_PREFIX)) reads++; return storage.getItem(key); } };
  const k2 = createKeptData({ storage: counted, now: k.now });
  k2.keptPut("a/2", "whoami", value);
  const first = reads;
  assert.equal(first, 1);
  k2.keptPut("a/3", "whoami", value);
  k2.keptPut("a/3", "whoami", value);
  assert.equal(reads, first);
});

test("the default instance works with no browser storage", () => {
  assert.equal(keptPut("a/default", "whoami", value), true);
  assert.deepEqual(keptGet("a/default", "whoami", schema)?.value, value);
  assert.ok((keptAge("a/default", "whoami") ?? -1) >= 0);
});

test("without localStorage the adapter is memory; a localStorage that throws falls back to memory too", () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
    const a = browserStorage();
    a.setItem("k", "v");
    assert.equal(a.getItem("k"), "v");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { length: 0, key: () => null, getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => {} },
    });
    const b = browserStorage();
    b.setItem("k", "v");
    assert.equal(b.getItem("k"), "v");
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved); else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("a working localStorage is used", () => {
  const data = new Map<string, string>();
  const ls = {
    get length() { return data.size; }, key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); },
  };
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: ls });
    const kept = createKeptData({ storage: browserStorage() });
    assert.equal(kept.keptPut("a/b", "whoami", value), true);
    assert.deepEqual([...data.keys()].filter((k) => k.startsWith(KEPT_PREFIX)), [`${KEPT_PREFIX}a/b:whoami`]);
    assert.deepEqual(kept.keptGet("a/b", "whoami", schema)?.value, value);
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved); else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("a write or a read that throws is ignored", () => {
  const broken: KeptStorage = {
    getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("quota"); },
    removeItem: () => { throw new Error("denied"); }, keys: () => { throw new Error("denied"); },
  };
  const kept = createKeptData({ storage: broken });
  assert.equal(kept.keptPut("a/b", "whoami", value), false);
  assert.equal(kept.keptGet("a/b", "whoami", schema), null);
  assert.equal(kept.keptAge("a/b", "whoami"), null);
});

test("an entry over the size cap is refused", () => {
  const { storage, kept } = make({ entryBytes: 60 });
  assert.equal(kept.keptPut("a/b", "whoami", value), true);
  assert.equal(kept.keptPut("a/b", "whoami", { user: "x".repeat(100), error: null }), false);
  assert.deepEqual(entryKeys(storage), []);
});

test("at the total cap the oldest entry goes first", () => {
  const entry = JSON.stringify({ savedAt: 1_000_000, value }).length;
  const { k, storage, kept } = make({ totalBytes: entry * 2 + 10 });
  kept.keptPut("a/1", "whoami", value);
  k.add(10);
  kept.keptPut("a/2", "whoami", value);
  k.add(10);
  kept.keptPut("a/3", "whoami", value);
  assert.deepEqual(entryKeys(storage).sort(), [`${KEPT_PREFIX}a/2:whoami`, `${KEPT_PREFIX}a/3:whoami`]);
});

test("an entry past the age limit is not returned and is deleted", () => {
  const { k, storage, kept } = make({ maxAgeMs: 1000 });
  kept.keptPut("a/b", "whoami", value);
  k.add(1000);
  assert.ok(kept.keptGet("a/b", "whoami", schema));
  k.add(1);
  assert.equal(kept.keptGet("a/b", "whoami", schema), null);
  assert.deepEqual(entryKeys(storage), []);
});

test("an entry that fails its schema, or is not valid JSON, is not returned and is deleted", () => {
  const { storage, kept } = make();
  kept.keptPut("a/b", "whoami", { user: 5 });
  assert.equal(kept.keptGet("a/b", "whoami", schema), null);
  assert.deepEqual(entryKeys(storage), []);
  storage.setItem(`${KEPT_PREFIX}a/b:whoami`, "{not json");
  assert.equal(kept.keptGet("a/b", "whoami", schema), null);
  assert.deepEqual(entryKeys(storage), []);
  storage.setItem(`${KEPT_PREFIX}a/b:whoami`, JSON.stringify({ nothing: 1 }));
  assert.equal(kept.keptAge("a/b", "whoami"), null);
  assert.deepEqual(entryKeys(storage), []);
});

test("the first access of a store deletes every expired, future-dated and invalid entry (#2256)", () => {
  const { k, storage } = make({ maxAgeMs: 1000 });
  const put = (name: string, text: string) => storage.setItem(`${KEPT_PREFIX}${name}`, text);
  const at = k.now();
  put("old/r:whoami", JSON.stringify({ savedAt: at - 1001, value }));
  put("future/r:whoami", JSON.stringify({ savedAt: at + 1, value }));
  put("junk/r:whoami", "{not json");
  put("nodate/r:whoami", JSON.stringify({ value }));
  put("fresh/r:whoami", JSON.stringify({ savedAt: at - 1000, value }));
  storage.setItem("other.app:key", "x");
  createKeptData({ storage, now: k.now, limits: { maxAgeMs: 1000 } }).keptGet("none/r", "whoami", schema);
  assert.deepEqual(entryKeys(storage), [`${KEPT_PREFIX}fresh/r:whoami`]);
  assert.equal(storage.getItem("other.app:key"), "x");
  // A store that only puts does the same sweep.
  put("old/r:whoami", JSON.stringify({ savedAt: at - 5000, value }));
  const second = createKeptData({ storage, now: k.now, limits: { maxAgeMs: 1000 } });
  second.keptPut("new/r", "whoami", value);
  assert.deepEqual(entryKeys(storage).sort(), [`${KEPT_PREFIX}fresh/r:whoami`, `${KEPT_PREFIX}new/r:whoami`]);
});

test("the total cap covers the entries that another store wrote on the same storage (#2256)", () => {
  const entry = JSON.stringify({ savedAt: 1_000_000, value }).length;
  const { k, storage } = make();
  const limits = { totalBytes: entry * 2 + 10 };
  const one = createKeptData({ storage, now: k.now, limits });
  const two = createKeptData({ storage, now: k.now, limits });
  one.keptPut("a/1", "whoami", value);
  k.add(10);
  two.keptPut("a/2", "whoami", value);
  k.add(10);
  // `one` built its index before `two` wrote: it must see a/2, and it must see that a/1 was removed by `two` below.
  one.keptPut("a/3", "whoami", value);
  assert.deepEqual(entryKeys(storage).sort(), [`${KEPT_PREFIX}a/2:whoami`, `${KEPT_PREFIX}a/3:whoami`]);
  k.add(10);
  two.keptPut("a/4", "whoami", value);
  assert.deepEqual(entryKeys(storage).sort(), [`${KEPT_PREFIX}a/3:whoami`, `${KEPT_PREFIX}a/4:whoami`]);
  one.keptPut("a/5", "whoami", value);
  assert.equal(entryKeys(storage).length, 2, "the cap holds over both stores");
});

test("a live whoami with another login clears that repository's entries, and only its own (#2256)", () => {
  const { storage, kept } = make();
  const feed = { repo: "a/b" };
  kept.keptPut("a/b", "whoami", { user: "me", error: null });
  kept.keptPut("a/b", "inbox", feed);
  kept.keptPut("c/d", "whoami", { user: "other", error: null });
  kept.keptPut("c/d", "inbox", feed);
  assert.equal(storage.getItem("apm.kept.login:a/b"), "me");
  // The same login clears nothing.
  kept.keptPut("a/b", "whoami", { user: "me", error: null });
  assert.ok(kept.keptGet("a/b", "inbox", z.unknown()));
  // A null user (a failed read) clears nothing and keeps the marker.
  kept.keptPut("a/b", "whoami", { user: null, error: "x" });
  assert.equal(storage.getItem("apm.kept.login:a/b"), "me");
  assert.ok(kept.keptGet("a/b", "inbox", z.unknown()));
  // Another login clears the repository (in any case), writes the marker and the new answer.
  kept.keptPut("A/B", "whoami", { user: "you", error: null });
  assert.equal(kept.keptGet("a/b", "inbox", z.unknown()), null);
  assert.equal(storage.getItem("apm.kept.login:a/b"), "you");
  assert.deepEqual(kept.keptGet("A/B", "whoami", schema)?.value, { user: "you", error: null });
  assert.ok(kept.keptGet("c/d", "inbox", z.unknown()), "another repository stays");
  assert.equal(storage.getItem("apm.kept.login:c/d"), "other");
});

test("the shell's login check clears a repository with no whoami put, as the Reviews, Tasks, Docs and APM views never store one (#2256)", () => {
  const { storage, kept } = make();
  kept.keptLogin("a/b", "me");
  kept.keptPut("a/b", "inbox", { repo: "a/b" });
  kept.keptPut("c/d", "inbox", { repo: "c/d" });
  kept.keptLogin("A/B", "me");
  assert.ok(kept.keptGet("a/b", "inbox", z.unknown()), "the same login clears nothing");
  kept.keptLogin("a/b", null);
  kept.keptLogin("a/b", "");
  assert.ok(kept.keptGet("a/b", "inbox", z.unknown()), "no login clears nothing");
  kept.keptLogin("A/B", "you");
  assert.equal(kept.keptGet("a/b", "inbox", z.unknown()), null);
  assert.equal(storage.getItem("apm.kept.login:a/b"), "you");
  assert.ok(kept.keptGet("c/d", "inbox", z.unknown()), "another repository stays");
});

test("a repository with entries of an older build and no login marker is cleared once by its first live whoami (#2256)", () => {
  const { k, storage } = make();
  storage.setItem(`${KEPT_PREFIX}a/b:inbox`, JSON.stringify({ savedAt: k.now(), value: { repo: "a/b" } }));
  const kept = createKeptData({ storage, now: k.now });
  assert.ok(kept.keptGet("a/b", "inbox", z.unknown()), "an old entry is read with no error");
  kept.keptPut("a/b", "whoami", { user: "me", error: null });
  assert.equal(kept.keptGet("a/b", "inbox", z.unknown()), null);
  kept.keptPut("a/b", "inbox", { repo: "a/b" });
  kept.keptPut("a/b", "whoami", { user: "me", error: null });
  assert.ok(kept.keptGet("a/b", "inbox", z.unknown()), "the next answer with the marker clears nothing");
});
