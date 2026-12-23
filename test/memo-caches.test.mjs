// The module-level memo caches of the long-running engine worker are bounded. The tests watch behavior (an evicted
// entry is computed again), so the caches export nothing for them.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MemoMap } from "../workflow/lib/memo-map.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { migrateEvents } from "../workflow/lib/engine/store.mjs";
import { clearGitFacts, immutable, originUrl, setGitRunner } from "../workflow/lib/git-facts.mjs";
import { warnOnce } from "../workflow/lib/config/runtime.mjs";
import { readable } from "../workflow/lib/broker-paths.mjs";

const tmp = (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-memo-")));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const mkdirs = (root, n) => Array.from({ length: n }, (_, i) => {
  const d = path.join(root, `d${i}`);
  fs.mkdirSync(d);
  return d;
});

test("MemoMap: the cap evicts the oldest, keep protects, sweep removes matches", () => {
  const m = new MemoMap(3, { keep: (k) => k === "a" });
  for (const k of ["a", "b", "c", "d", "e"]) m.set(k, k);
  assert.deepEqual([...m.keys()], ["a", "d", "e"]);
  assert.equal(m.sweep((k) => k !== "a"), 2);
  assert.deepEqual([...m.keys()], ["a"]);
  m.set("a", 2);
  assert.equal(m.get("a"), 2);
});

test("byDir: a state of a removed directory leaves when another directory is added", (t) => {
  const root = tmp(t);
  const [gone, other] = mkdirs(root, 2);
  const a = stateOf(gone);
  assert.equal(stateOf(gone), a);
  fs.rmSync(gone, { recursive: true });
  stateOf(other);
  fs.mkdirSync(gone);
  assert.notEqual(stateOf(gone), a);
});

test("byDir: the cap drops the oldest state", (t) => {
  const dirs = mkdirs(tmp(t), 300);
  const first = stateOf(dirs[0]);
  for (const d of dirs.slice(1)) stateOf(d);
  assert.notEqual(stateOf(dirs[0]), first);
  assert.equal(stateOf(dirs[299]), stateOf(dirs[299]));
});

test("byDir: a state that holds a lock or an open run-cache scope is not evicted", (t) => {
  const root = tmp(t);
  const [dir, other] = mkdirs(root, 2);
  const s = stateOf(dir);
  s.lock("probe", () => {
    fs.rmSync(dir, { recursive: true });
    stateOf(other);
    assert.equal(s.busy(), true);
  });
  assert.equal(s.busy(), false);
  assert.equal(stateOf(dir), s);
  s.runs.withCache(() => {
    assert.equal(s.busy(), true);
    stateOf(path.join(root, "never-made"));
  });
  assert.equal(stateOf(dir), s);
});

test("byDir: a state built with options is never evicted, by the sweep or by the cap", (t) => {
  const root = tmp(t);
  const missing = path.join(root, "not-made-yet");
  const engineState = stateOf(missing, { now: () => 1 });
  const dirs = mkdirs(root, 300);
  for (const d of dirs) stateOf(d);
  assert.equal(stateOf(missing), engineState);
});

test("folded: the entry of a removed archive file leaves", (t) => {
  const dir = tmp(t);
  const line = `${JSON.stringify({ at: new Date().toISOString(), kind: "x" })}\n`;
  fs.writeFileSync(path.join(dir, "events.jsonl"), line);
  migrateEvents(dir);
  const archive = path.join(dir, "events-migrated");
  const [name] = fs.readdirSync(archive);
  assert.equal(migrateEvents(dir), 0, "a folded archive is not read again");
  fs.rmSync(archive, { recursive: true });
  assert.equal(migrateEvents(dir), 0);
  fs.mkdirSync(archive);
  fs.writeFileSync(path.join(archive, name), line);
  assert.ok(migrateEvents(dir) > 0, "the same file back is new again: its entry had left");
});

test("git facts: the cap drops the oldest answer, and a folder with no git config is forgotten", (t) => {
  const calls = [];
  const prev = setGitRunner((cwd, args) => (calls.push(args.join(" ")), args[0] === "rev-parse" ? "/x/.git" : "url"));
  t.after(() => setGitRunner(prev));
  let reads = 0;
  for (let i = 0; i < 5000; i += 1) immutable(`k${i}`, () => ++reads);
  immutable("k0", () => ++reads);
  assert.equal(reads, 5001, "the oldest answer was asked again");
  clearGitFacts();
  originUrl(path.join(tmp(t), "no-checkout"));
  const n = calls.length;
  originUrl(path.join(tmp(t), "no-checkout"));
  assert.ok(calls.length > n);
});

test("warned: a message the cap dropped warns again", () => {
  const out = [];
  warnOnce("memo-first", (m) => out.push(m));
  warnOnce("memo-first", (m) => out.push(m));
  assert.equal(out.length, 1);
  for (let i = 0; i < 300; i += 1) warnOnce(`memo-test ${i}`, () => {});
  warnOnce("memo-first", (m) => out.push(m));
  assert.equal(out.length, 2);
});

test("broker rootCache: the oldest root is resolved again after the cap", (t) => {
  const dirs = mkdirs(tmp(t), 300);
  const seen = [];
  const realpath = (p) => (seen.push(p), p);
  const ask = (d) => readable(path.join(d, "f"), { worktree: d, state: d, realpath });
  ask(dirs[0]);
  const once = seen.filter((p) => p === dirs[0]).length;
  ask(dirs[0]);
  assert.equal(seen.filter((p) => p === dirs[0]).length, once, "cached");
  for (const d of dirs.slice(1)) ask(d);
  ask(dirs[0]);
  assert.ok(seen.filter((p) => p === dirs[0]).length > once, "dropped by the cap");
});
