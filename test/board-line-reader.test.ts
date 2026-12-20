// The board server's in-process line reader (server/line.ts) and the `apm.line.changed` push (server/apm.ts watchLine):
// the same output as the CLI's fold over one projection, no CLI call while the projection is usable, one CLI call per read
// when it is not, and one push per change of the projection file. Temporary directories only; no port, no socket.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createApm, PUSH_MS, type ApmDeps } from "../server/apm.ts";
import { createLineReader, fsLineDeps, parseProjection } from "../server/line.ts";

// The engine is plain JavaScript with no declarations: its modules come in as `any`.
const load = async (file: string) => import(file);
const { lineAt, lineBrief, lineEvents } = await load("../workflow/lib/engine/history.mjs");
const { createRun, newRun, transition } = await load("../workflow/lib/engine/runs.mjs");
const { updateActivity } = await load("../workflow/lib/engine/state/activity.mjs");
const { filesState, readOnlyState } = await load("../workflow/lib/engine/state/files.mjs");

const REPO = "acme/widgets";
const T0 = Date.parse("2026-12-10T10:00:00Z");
const min = (n: number) => T0 + n * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

function walk(state: unknown, run: string, role: string, from: number, result: object) {
  createRun(state, newRun({ run, role, issue: 7, pr: 30, provider: "claude", startedBy: { kind: "engine" } }, min(from)), min(from));
  for (const [to, m, patch] of [["starting", from], ["running", from + 1], ["ended", from + 5], ["reported", from + 6, { result }], ["recorded", from + 7]] as [string, number, object?][]) {
    transition(state, run, to, { backend: { kind: "memory", agentId: "a" }, ...patch }, min(m));
  }
}

// A base directory holding the state directory of acme/widgets, with a published projection.
function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-board-line-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "acme-widgets");
  fs.mkdirSync(dir);
  const state = filesState(dir);
  walk(state, "p1", "planner", 0, { status: "planned" });
  walk(state, "i1", "implementer", 10, { status: "awaiting-approval" });
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", sha: "abc" }, min(70));
  assert.equal(updateActivity(dir), "published");
  return { base, dir, state };
}

function reader(base: string, cli: (args: string[]) => unknown = () => { throw new Error("no CLI call expected"); }) {
  const calls: string[][] = [];
  const logs: string[] = [];
  const line = createLineReader(fsLineDeps(async (_repo, args) => { calls.push(args); return cli(args); }, (m) => logs.push(m), base));
  return { line, calls, logs };
}

const jsonOf = (v: unknown) => JSON.parse(JSON.stringify(v));

test("with a valid projection the reader starts no CLI process and equals the CLI fold", async (t) => {
  const { base, dir } = fixture(t);
  const { line, calls } = reader(base);
  const source = readOnlyState(dir);
  assert.equal(source.projection, true);
  const at = iso(min(40));
  assert.deepEqual(jsonOf(await line.lineAt(REPO, at)), jsonOf(lineAt(source, at)));
  assert.deepEqual(jsonOf(await line.lineEvents(REPO, {})), jsonOf(lineEvents(source, {})));
  assert.deepEqual(jsonOf(await line.lineEvents(REPO, { issue: 7, since: iso(min(5)) })), jsonOf(lineEvents(source, { issue: 7, since: iso(min(5)) })));
  assert.deepEqual(jsonOf(await line.lineEvents(REPO, { sinceMerge: 30 })), jsonOf(lineEvents(source, { sinceMerge: 30 })));
  assert.deepEqual(jsonOf(await line.lineBrief(REPO, 7)), jsonOf(lineBrief(source, { issue: 7 })));
  assert.deepEqual(calls, []);
});

test("a changed projection file is read again, with no CLI call", async (t) => {
  const { base, dir, state } = fixture(t);
  const { line, calls } = reader(base);
  const before = jsonOf(await line.lineEvents(REPO, {}));
  const id = line.identityOf(REPO);
  assert.equal(line.identityOf(REPO), id);
  walk(state, "v1", "verifier", 20, { status: "pass" });
  assert.equal(updateActivity(dir), "published");
  assert.notEqual(line.identityOf(REPO), id);
  const after = jsonOf(await line.lineEvents(REPO, {}));
  assert.ok(after.events.length > before.events.length);
  assert.deepEqual(calls, []);
});

test("a missing, invalid or newer projection takes one CLI call per read, and says why", async (t) => {
  const { base, dir } = fixture(t);
  const file = path.join(dir, "line", "activity.json");
  const good = fs.readFileSync(file, "utf8");
  const answer = { events: [], range: { from: null, to: "2026-12-10" }, truncated: false };
  const { line, calls, logs } = reader(base, () => answer);
  const bad = (text: string | null) => (text === null ? fs.rmSync(file) : fs.writeFileSync(file, text));

  bad(null);
  assert.deepEqual(await line.lineEvents(REPO, { issue: 7 }), answer);
  assert.deepEqual(await line.lineEvents(REPO, { issue: 7 }), answer);
  assert.deepEqual(calls, [["engine", "line", "--events", "--issue", "7"], ["engine", "line", "--events", "--issue", "7"]]);
  assert.deepEqual(logs, []);

  bad(good.replace('"checksum":"', '"checksum":"0'));
  await line.lineBrief(REPO, 7);
  assert.deepEqual(calls.at(-1), ["engine", "line", "--brief", "--issue", "7"]);
  assert.match(logs.at(-1) ?? "", /bad checksum/);

  bad(JSON.stringify({ ...JSON.parse(good), meta: { v: 2, files: [] } }));
  await line.lineAt(REPO, iso(min(1)));
  assert.deepEqual(calls.at(-1), ["engine", "line", "--at", iso(min(1))]);
  assert.match(logs.at(-1) ?? "", /newer format/);

  bad("{");
  await line.lineAt(REPO, iso(min(2)));
  assert.match(logs.at(-1) ?? "", /not JSON/);
  assert.equal(calls.length, 5);
  assert.ok("cache" in parseProjection(good));
});

// A watcher with a fake clock: the projection's identity is a variable.
function watcher() {
  let id: string | null = "a";
  const timers: (() => void)[] = [];
  const pushed: { repo: string; at: string }[] = [];
  const ctrl = new AbortController();
  const deps = {
    checkRepo: async () => REPO,
    line: { identityOf: () => id },
    now: () => min(0),
    setTimer: (fn: () => void) => (timers.push(fn), timers.length),
    clearTimer: () => {},
  } as unknown as ApmDeps;
  const apm = createApm(deps);
  return { apm, timers, pushed, ctrl, setId: (v: string | null) => { id = v; }, start: () => apm.watchLine(REPO, (e) => { pushed.push(e); }, ctrl.signal) };
}

test("apm.line.changed: one push per change of the projection, after a tick end and on the timer; none at open", async () => {
  const w = watcher();
  await w.start();
  assert.deepEqual(w.pushed, []);
  w.apm.lineTicked(REPO);
  assert.deepEqual(w.pushed, [], "an unchanged projection pushes nothing");
  w.setId("b");
  w.apm.lineTicked(REPO);
  w.apm.lineTicked(REPO);
  assert.deepEqual(w.pushed, [{ repo: REPO, at: iso(min(0)) }], "a change pushes once");
  w.setId("c");
  w.timers[0]();
  assert.equal(w.pushed.length, 2, "the PUSH_MS check sees a rebuild between ticks");
  assert.ok(PUSH_MS > 0);
  w.setId(null);
  w.apm.lineTicked(REPO);
  assert.equal(w.pushed.length, 3, "a removed projection is a change too");
  w.ctrl.abort();
  w.setId("d");
  w.apm.lineTicked(REPO);
  assert.equal(w.pushed.length, 3, "an aborted subscription pushes nothing");
});

test("apm.line.changed refuses a repository that is not selected", async () => {
  const w = watcher();
  const apm = createApm({ checkRepo: async () => { throw new Error("not one of the configured repositories"); }, line: { identityOf: () => null }, setTimer: () => 1, clearTimer: () => {}, now: () => 0 } as unknown as ApmDeps);
  await assert.rejects(apm.watchLine("evil/repo", () => {}, w.ctrl.signal), /not one of/);
});
