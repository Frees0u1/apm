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
function make(limits?: Partial<KeptLimits>) {
  const k = clock();
  const storage = memoryStorage();
  return { k, storage, kept: createKeptData({ storage, now: k.now, limits }) };
}

test("a put is read back under the key apm.kept.v1:<repo>:<contract>, and repositories do not mix", () => {
  const { k, storage, kept } = make();
  assert.equal(kept.keptPut("a/b", "whoami", value), true);
  assert.deepEqual(storage.keys(), [`${KEPT_PREFIX}a/b:whoami`]);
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
    assert.equal(storage.keys().length, 1);
    assert.equal(kept.keptPut("a/b", "whoami", { user: `see ${text} here`, error: null }), false, text);
    assert.deepEqual(storage.keys(), [], text);
  }
});

test("text that only names a token prefix is kept", () => {
  const { kept } = make();
  const prose = { user: "the guard refuses ghp_, github_pat_ and Bearer  and a -----BEGIN header", error: null };
  assert.equal(kept.keptPut("a/b", "whoami", prose), true);
  assert.deepEqual(kept.keptGet("a/b", "whoami", schema)?.value, prose);
});

test("a put reads and parses no entry while the total cap has room, and the index sees the puts of this store", () => {
  const { storage, kept } = make();
  kept.keptPut("a/1", "whoami", value);
  let reads = 0;
  const counted: KeptStorage = { ...storage, getItem: (k) => { reads++; return storage.getItem(k); } };
  const k2 = createKeptData({ storage: counted });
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
    assert.deepEqual([...data.keys()], [`${KEPT_PREFIX}a/b:whoami`]);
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
  assert.deepEqual(storage.keys(), []);
});

test("at the total cap the oldest entry goes first", () => {
  const entry = JSON.stringify({ savedAt: 1_000_000, value }).length;
  const { k, storage, kept } = make({ totalBytes: entry * 2 + 10 });
  kept.keptPut("a/1", "whoami", value);
  k.add(10);
  kept.keptPut("a/2", "whoami", value);
  k.add(10);
  kept.keptPut("a/3", "whoami", value);
  assert.deepEqual(storage.keys().sort(), [`${KEPT_PREFIX}a/2:whoami`, `${KEPT_PREFIX}a/3:whoami`]);
});

test("an entry past the age limit is not returned and is deleted", () => {
  const { k, storage, kept } = make({ maxAgeMs: 1000 });
  kept.keptPut("a/b", "whoami", value);
  k.add(1000);
  assert.ok(kept.keptGet("a/b", "whoami", schema));
  k.add(1);
  assert.equal(kept.keptGet("a/b", "whoami", schema), null);
  assert.deepEqual(storage.keys(), []);
});

test("an entry that fails its schema, or is not valid JSON, is not returned and is deleted", () => {
  const { storage, kept } = make();
  kept.keptPut("a/b", "whoami", { user: 5 });
  assert.equal(kept.keptGet("a/b", "whoami", schema), null);
  assert.deepEqual(storage.keys(), []);
  storage.setItem(`${KEPT_PREFIX}a/b:whoami`, "{not json");
  assert.equal(kept.keptGet("a/b", "whoami", schema), null);
  assert.deepEqual(storage.keys(), []);
  storage.setItem(`${KEPT_PREFIX}a/b:whoami`, JSON.stringify({ nothing: 1 }));
  assert.equal(kept.keptAge("a/b", "whoami"), null);
  assert.deepEqual(storage.keys(), []);
});
