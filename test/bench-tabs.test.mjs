// The tab open benchmark (scripts/bench-tabs): the pure parts, and the read list against the client. No process, port or
// network here; the script itself is run by hand (docs/development.md "Tab open benchmark").
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { jsonBytes, Missing, openSession } from "../scripts/bench-tabs/harness.ts";
import { median, renderBytes, renderFirst, renderHeader, renderNotes, renderTable, summarize } from "../scripts/bench-tabs/format.mjs";
import { resolveBenchIdentity } from "../scripts/bench-tabs/identity.mjs";
import { FIRST_CONTENT, NOT_TIMED, SHELL, TAB_NAMES, TABS, WORKER_READS } from "../scripts/bench-tabs/reads.mjs";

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

test("jsonBytes: the UTF-8 length of the JSON text, multibyte text included, 0 for no JSON text", () => {
  assert.equal(jsonBytes({ a: 1 }), 7);
  assert.equal(jsonBytes("é"), 4); // "\"é\"": two quotes and a two-byte letter
  assert.equal(jsonBytes("日本"), 8); // two quotes and two three-byte letters
  assert.equal(jsonBytes(undefined), 0);
});

test("summarize: bytes are the median per read and the median over runs of the tab sum", () => {
  const run = (x, y) => ({ cold: { x: { ms: 1, bytes: x }, y: { ms: 2, bytes: y }, z: { ms: 3, bytes: 9999 } }, warm: {} });
  // z is a shell read and never counts.
  const s = summarize([run(100, 10), run(300, 30), run(200, 20)], ["x", "y"]);
  assert.deepEqual(s.reads.map((r) => [r.name, r.bytes]), [["x", 200], ["y", 20]]);
  assert.equal(s.bytes, 220);
  // Runs without bytes (an older child) give null, and the timing fields are the same.
  const none = summarize([{ cold: { x: { ms: 4 } }, warm: {} }], ["x"]);
  assert.equal(none.bytes, null);
  assert.equal(none.reads[0].bytes, null);
  assert.equal(none.cold, 4);
});

const kindOf = (n) => (n === "feed" ? "sub" : "rpc");
const bytesOf = (total, ...reads) => ({ bytes: total, reads: reads.map(([name, b]) => ({ name, ms: 1, bytes: b })) });

test("renderBytes: a total row and a row per read, labelled answer or first event, in B or KB", () => {
  const a = bytesOf(2348, ["feed", 300], ["list", 2048]);
  assert.equal(renderBytes(["Docs"], { Docs: a }, null, kindOf), [
    "| Tab | Read | Bytes |",
    "|---|---|---:|",
    "| Docs | total | 2.3 KB |",
    "| Docs | feed (first event) | 300 B |",
    "| Docs | list (answer) | 2.0 KB |",
  ].join("\n"));
});

test("renderBytes: with a base it shows before, after and the change with the percent", () => {
  const a = bytesOf(1500, ["feed", 500], ["list", 1000]);
  const b = bytesOf(2500, ["feed", 500], ["list", 2000]);
  const rows = renderBytes(["Docs"], { Docs: a }, { Docs: b }, kindOf).split("\n");
  assert.equal(rows[0], "| Tab | Read | Bytes before | Bytes after | Bytes change |");
  assert.equal(rows[2], "| Docs | total | 2.4 KB | 1.5 KB | -1000 B (-40%) |");
  assert.equal(rows[3], "| Docs | feed (first event) | 500 B | 500 B | 0 B (0%) |");
  assert.equal(rows[4], "| Docs | list (answer) | 2.0 KB | 1000 B | -1000 B (-50%) |");
  // A tab, or a read, that the ref lacks is n/a before; a side with no bytes is –.
  assert.match(renderBytes(["Docs"], { Docs: a }, {}, kindOf).split("\n")[2], /\| Docs \| total \| n\/a \| 1\.5 KB \| – \|/);
  assert.match(renderBytes(["Docs"], { Docs: a }, { Docs: bytesOf(null) }, kindOf).split("\n")[3], /\| Docs \| feed \(first event\) \| n\/a \| 500 B \| – \|/);
});

const all = [{ tab: "Shell", reads: SHELL }, ...TABS];
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("read list: every tab of the bar is listed, with its reads", () => {
  assert.deepEqual(TAB_NAMES, ["Shell", "For you", "Tasks", "Agents", "APM", "Stats", "Docs", "APM config", "APM permissions", "About"]);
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
    assert.ok(WORKER_READS.has("supervisorSummary"), "supervisorSummary runs through the warm worker");
    for (const name of names) await assert.rejects(s.readsOf[name](), Missing, `${name} is n/a`);
    s.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openSession: one missing method makes only its own read n/a", async () => {
  const dir = stubRoot({ "server/apm.ts": "export const createApm = () => ({ runsPage: async () => 1 });" });
  try {
    const s = await openSession({ root: dir, cli: "none", repo: "o/r", checkout: dir });
    await s.readsOf.runsPage();
    await assert.rejects(s.readsOf.attentionPage(), Missing);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openSession: a read returns its value, so its UTF-8 bytes can be counted", async () => {
  const dir = stubRoot({ "server/apm.ts": "export const createApm = () => ({ runsPage: async () => ({ title: '日本' }), watch: async (_r, _p, push) => push({ n: 1 }) });" });
  try {
    const s = await openSession({ root: dir, cli: "none", repo: "o/r", checkout: dir });
    assert.equal(jsonBytes(await s.readsOf.runsPage()), 18); // {"title":"日本"}: 12 ASCII bytes and 6 for two letters
    assert.deepEqual(await s.readsOf.engineStatus(), { n: 1 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const WRAP = "/kit/workflow/identity/bin";
const never = () => { throw new Error("must not be called"); };

test("resolveBenchIdentity: auto in a human shell runs as the person with no probe", () => {
  const r = resolveBenchIdentity({ mode: "auto", env: { PATH: "/usr/bin" }, probeLogin: never, repoUsesApp: never, wrapperDir: WRAP });
  assert.equal(r.identity, "person");
  assert.equal(r.env.APM_IDENTITY, "human");
});

test("resolveBenchIdentity: auto in an App session uses the person's login when there is one, else the App", () => {
  const env = { APM_IDENTITY: "app", PATH: `${WRAP}:/usr/bin`, GH_TOKEN: "bot" };
  const person = resolveBenchIdentity({ mode: "auto", env, probeLogin: () => "someone", repoUsesApp: never, wrapperDir: WRAP });
  assert.equal(person.identity, "person");
  assert.equal(person.env.GH_TOKEN, undefined);
  const app = resolveBenchIdentity({ mode: "auto", env, probeLogin: () => null, repoUsesApp: never, wrapperDir: WRAP });
  assert.equal(app.identity, "app");
  assert.equal(app.env.GH_TOKEN, "bot");
});

test("resolveBenchIdentity: auto with an agent marker and the wrapper on PATH needs identity: app in the repository", () => {
  const env = { CLAUDECODE: "1", PATH: `${WRAP}:/usr/bin` };
  assert.equal(resolveBenchIdentity({ mode: "auto", env, probeLogin: never, repoUsesApp: () => false, wrapperDir: WRAP }).identity, "person");
  assert.equal(resolveBenchIdentity({ mode: "auto", env, probeLogin: () => null, repoUsesApp: () => true, wrapperDir: WRAP }).identity, "app");
});

test("resolveBenchIdentity: person and app are explicit and never probe", () => {
  const person = resolveBenchIdentity({ mode: "person", env: { GH_TOKEN: "bot", GITHUB_TOKEN: "bot" }, probeLogin: never, repoUsesApp: never, wrapperDir: WRAP });
  assert.deepEqual(person, { identity: "person", env: { APM_IDENTITY: "human" } });
  const app = resolveBenchIdentity({ mode: "app", env: { PATH: `/a:${WRAP}:/usr/bin` }, probeLogin: never, repoUsesApp: never, wrapperDir: WRAP });
  assert.equal(app.identity, "app");
  assert.equal(app.env.APM_IDENTITY, "app");
  assert.equal(app.env.PATH, `${WRAP}:/a:/usr/bin`);
});

test("renderHeader names the GitHub identity", () => {
  const meta = { runs: 5, repo: "o/r", machine: "m", node: "v1", tree: { commit: "0123456789abcdef", version: "1.0.0" }, ref: null };
  assert.match(renderHeader({ ...meta, identity: "person" })[1], /GitHub identity person;/);
  assert.match(renderHeader({ ...meta, identity: "app" })[1], /GitHub identity App;/);
});
