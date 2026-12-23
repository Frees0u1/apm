// The tab open benchmark (scripts/bench-tabs): the pure parts, and the read list against the client. No process, port or
// network here; the script itself is run by hand (docs/development.md "Tab open benchmark").
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { median, renderFirst, renderNotes, renderTable, summarize } from "../scripts/bench-tabs/format.mjs";
import { FIRST_CONTENT, NOT_TIMED, SHELL, TAB_NAMES, TABS } from "../scripts/bench-tabs/reads.mjs";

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

test("summarize: the first content is the first preferred read that gave a time, so a ref without the preview is timed by the list (AC-6)", () => {
  const first = ["p", "l"];
  const tree = [{ cold: { p: { ms: 20 }, l: { ms: 900 } }, warm: { p: { ms: 1 }, l: { ms: 5 } } }, { cold: { p: { ms: 40 }, l: { ms: 800 } }, warm: {} }];
  const after = summarize(tree, ["p", "l"], [], first);
  assert.deepEqual(after.first, { ms: 30, read: "p" });
  assert.equal(after.cold, 850); // the tab time is still its slowest read
  const ref = summarize([{ cold: { p: { na: "no preview" }, l: { ms: 700 } }, warm: {} }], ["p", "l"], [], first);
  assert.deepEqual(ref.first, { ms: 700, read: "l" });
  assert.equal(summarize(tree, ["p", "l"]).first, null);
  assert.deepEqual(summarize([{ cold: { p: { skipped: "offline" } }, warm: {} }], ["p", "l"], [], first).first, { ms: null, read: null });
});

test("renderFirst: one line per tab with a first content, the ref's beside the tree's", () => {
  const a = { first: { ms: 30, read: "p" } }, b = { first: { ms: 700.4, read: "l" } };
  assert.equal(renderFirst(["Docs", "Tasks"], { Docs: {}, Tasks: a }, null), "- Tasks first content (cold): 30 ms (p)");
  assert.equal(renderFirst(["Tasks"], { Tasks: a }, { Tasks: b }), "- Tasks first content (cold): 700 ms (l) before, 30 ms (p) after");
  assert.equal(renderFirst(["Tasks"], { Tasks: a }, {}), "- Tasks first content (cold): n/a before, 30 ms (p) after");
  assert.equal(renderFirst(["Docs"], { Docs: {} }, null), "");
});

test("read list: Tasks first content names reads of the tab, the preview first", () => {
  assert.deepEqual(FIRST_CONTENT.Tasks, ["boardIssuePreview", "boardIssues"]);
  const names = TABS.find((t) => t.tab === "Tasks").reads.map((r) => r.name);
  for (const n of FIRST_CONTENT.Tasks) assert.ok(names.includes(n), n);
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
