// The tab open benchmark (scripts/bench-tabs): the pure parts, and the read list against the client. No process, port or
// network here; the script itself is run by hand (docs/development.md "Tab open benchmark").
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Missing, openSession } from "../scripts/bench-tabs/harness.ts";
import { median, renderNotes, renderTable, summarize } from "../scripts/bench-tabs/format.mjs";
import { NOT_TIMED, SHELL, TAB_NAMES, TABS } from "../scripts/bench-tabs/reads.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("median: odd, even, one value and none", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.equal(median([]), null);
});

test("summarize: the tab time of a run is its slowest read, the result is the median over runs", () => {
  const run = (a, b, c) => ({ cold: { x: { ms: a }, y: { ms: b }, z: { ms: 999 } }, warm: { x: { ms: c }, y: { ms: 1 } } });
  // z is not a read of this tab (a shell read): it never counts.
  const s = summarize([run(10, 50, 5), run(20, 30, 9), run(15, 40, 7)], ["x", "y"]);
  assert.equal(s.cold, 40);
  assert.equal(s.warm, 7);
  assert.deepEqual(s.slowest, { name: "y", ms: 40 });
  assert.deepEqual(s.skipped, []);
});

test("summarize: skipped, n/a and failed reads are named, and the tab time covers the others", () => {
  const runs = [{ cold: { x: { ms: 12 }, y: { skipped: "offline" }, z: { na: "no z" }, w: { error: "boom" } }, warm: { x: { ms: 3 } } }];
  const s = summarize(runs, ["x", "y", "z", "w"]);
  assert.equal(s.cold, 12);
  assert.deepEqual(s.skipped, [{ name: "y", why: "offline" }]);
  assert.deepEqual(s.na, [{ name: "z", why: "no z" }]);
  assert.deepEqual(s.errors, [{ name: "w", why: "boom" }]);
  const none = summarize([{ cold: { y: { skipped: "offline" } }, warm: { y: { skipped: "offline" } } }], ["y"]);
  assert.equal(none.cold, null);
  assert.equal(none.slowest, null);
});

test("renderTable: one pair of columns without a base, before, after and change with one", () => {
  const a = { cold: 120.4, warm: 10, slowest: { name: "r", ms: 120.4 }, skipped: [], na: [], errors: [] };
  const b = { cold: 100, warm: 10, slowest: null, skipped: [{ name: "r", why: "offline" }], na: [], errors: [] };
  assert.equal(renderTable(["Docs"], { Docs: a }, null), [
    "| Tab | Cold | Warm | Slowest read (cold) |",
    "|---|---:|---:|---|",
    "| Docs | 120 ms | 10 ms | r 120 ms |",
  ].join("\n"));
  const both = renderTable(["Docs"], { Docs: a }, { Docs: b }).split("\n");
  assert.equal(both[0], "| Tab | Cold before | Cold after | Cold change | Warm before | Warm after | Warm change | Slowest read (after, cold) |");
  assert.equal(both[2], "| Docs | 100 ms* | 120 ms | +20 ms (+20%) | 10 ms* | 10 ms | 0 ms (0%) | r 120 ms |");
  // A tab that the ref lacks entirely is n/a.
  assert.match(renderTable(["Docs"], { Docs: a }, {}).split("\n")[2], /\| Docs \| n\/a \| 120 ms \| – \| n\/a \| 10 ms \| – \|/);
});

test("renderNotes: every skipped, n/a and failed read and every warning has a line", () => {
  const s = { skipped: [{ name: "a", why: "offline" }], na: [{ name: "b", why: "missing" }], errors: [{ name: "c", why: "boom" }], warnings: ["run 2 failed: timeout"] };
  assert.equal(renderNotes(["Docs"], [["tree", { Docs: s }]]), [
    "- tree Docs › a: skipped (offline)",
    "- tree Docs › b: n/a (missing)",
    "- tree Docs › c: failed (boom)",
    "- tree Docs: run 2 failed: timeout",
  ].join("\n"));
});

test("summarize: warnings pass through and mark the cell, so a dropped run is never silent", () => {
  const s = summarize([{ cold: { x: { ms: 5 } }, warm: { x: { ms: 2 } } }], ["x"], ["run 2 failed: timeout"]);
  assert.deepEqual(s.warnings, ["run 2 failed: timeout"]);
  assert.match(renderTable(["Docs"], { Docs: s }, null), /\| Docs \| 5 ms\* \| 2 ms\* \|/);
});

const all = [{ tab: "Shell", reads: SHELL }, ...TABS];
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("read list: every tab of the bar is listed, with its reads", () => {
  assert.deepEqual(TAB_NAMES, ["Shell", "For you", "Tasks", "Agents", "APM", "Stats", "Docs", "APM config", "About"]);
  for (const t of all) assert.ok(t.reads.length > 0, `${t.tab} has reads`);
});

test("read list: each client file exists and names the RPC or subscription it cites", () => {
  for (const t of all) {
    for (const r of t.reads) {
      assert.ok(fs.existsSync(path.join(root, r.file)), `${t.tab} › ${r.name}: ${r.file} exists`);
      assert.match(read(r.file), new RegExp(`\\b${r.token}\\b`), `${t.tab} › ${r.name}: ${r.file} names ${r.token}`);
      if (r.startedBy) assert.ok(fs.existsSync(path.join(root, r.startedBy)), `${t.tab} › ${r.name}: ${r.startedBy} exists`);
    }
  }
  for (const n of NOT_TIMED) assert.match(read(n.file), new RegExp(`\\b${n.name}\\b`), `${n.name} is named in ${n.file}`);
});

// A ref that lacks a method of a server object, or an export of a module, gives n/a for that read, not a failed run.
// The roots are stub modules in a temporary directory: nothing is spawned and no port is opened.
const stubRoot = (files) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-tabs-"));
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  const all = {
    "server/config.ts": "export const useStore = () => {}; export const readSettings = async () => ({});",
    "shared/contracts.ts": "export const settingsSchema = { parse: (x) => x };",
    "server/gh.ts": "", "server/board.ts": "", "server/stats.ts": "export const createStats = () => ({});",
    "server/docs.ts": "export const createDocs = () => ({});",
    "server/apm.ts": "export const createApm = () => ({});",
    "server/apm-worker.ts": "export const createApmWorker = () => ({});",
    "server/line.ts": "export const createLineReader = () => ({}); export const fsLineDeps = () => ({});",
    "server/engine-host.ts": "", "server/logic.ts": "", "server/workflow.ts": "",
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  return dir;
};

test("openSession: every read of a ref without its method or export rejects with Missing", async () => {
  const dir = stubRoot({});
  try {
    const s = await openSession({ root: dir, cli: "none", repo: "o/r", checkout: dir });
    const names = Object.keys(s.readsOf);
    assert.ok(names.includes("supervisorSummary") && names.includes("docsList"));
    for (const name of names) await assert.rejects(s.readsOf[name](), Missing, `${name} is n/a`);
    s.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openSession: one missing method makes only its own read n/a", async () => {
  const dir = stubRoot({ "server/apm.ts": "export const createApm = () => ({ mergeQueue: async () => 1 });" });
  try {
    const s = await openSession({ root: dir, cli: "none", repo: "o/r", checkout: dir });
    await s.readsOf.mergeQueueGet();
    await assert.rejects(s.readsOf.attentionPage(), Missing);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
