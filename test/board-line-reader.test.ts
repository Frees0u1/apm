// The board server's in-process line reader (server/line.ts) and the `apm.line.changed` push (server/apm.ts watchLine):
// the same output as the CLI's fold over one projection, no CLI call while the projection is usable, one CLI call per read
// when it is not, and one push per change of the projection file. Temporary directories only; no port, no socket.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { createApm, PUSH_MS, type ApmDeps } from "../server/apm.ts";
import { createLineReader, fsLineDeps, parseProjection } from "../server/line.ts";
import { PROJECTION_VERSION, projectionSource } from "../shared/line-history.mjs";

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

test("the reader serves a recorded zero-reviewer skip from the retained review record like the CLI fold", async (t) => {
  const { base, dir, state } = fixture(t);
  state.events.append({ kind: "review.planned", pr: 30, issue: 7, head: "h".repeat(40), reviewers: 0 }, min(15));
  fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
  fs.writeFileSync(path.join(dir, "reviews", "pr-30.json"), JSON.stringify({
    v: 1, pr: 30, issue: 7, h0: "h".repeat(40), at: iso(min(15)), planned: 0, why: "self-review is enough", sent: true, released: null, slots: [],
  }));
  assert.equal(updateActivity(dir), "published");
  const { line, calls } = reader(base);
  const source = readOnlyState(dir);
  const at = iso(min(40));
  assert.deepEqual(jsonOf(await line.lineAt(REPO, at)), jsonOf(lineAt(source, at)));
  assert.deepEqual(jsonOf(await line.lineBrief(REPO, 7)), jsonOf(lineBrief(source, { issue: 7 })));
  assert.deepEqual(calls, [], "no CLI call while the projection is usable");
  const crate = jsonOf(await line.lineAt(REPO, at)).crates.find((c: { issue: number }) => c.issue === 7);
  assert.deepEqual(crate.reviewSkip, { pr: 30, at: min(15), reason: "self-review is enough" });
  const skip = jsonOf(await line.lineBrief(REPO, 7)).entries.filter((e: { kind: string }) => e.kind === "review.skip");
  assert.deepEqual(skip.map((e: { pr: number; text: string }) => [e.pr, e.text]), [[30, "Review skipped: self-review is enough"]]);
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

test("an unchanged projection is read and folded once for all line reads, a changed one again", async (t) => {
  const { base, dir, state } = fixture(t);
  const file = path.join(dir, "line", "activity.json");
  const reads: string[] = [];
  const real = fsLineDeps(async () => { throw new Error("no CLI call expected"); }, () => {}, base);
  const line = createLineReader({ ...real, read: (f) => { reads.push(f); return real.read(f); } });
  const source = readOnlyState(dir);
  await line.lineAt(REPO, iso(min(40)));
  await line.lineEvents(REPO, { since: iso(min(5)) });
  await line.lineEvents(REPO, { issue: 7 });
  await line.lineBrief(REPO, 7);
  assert.equal(reads.filter((f) => f === file).length, 1, "the file is parsed once");
  // The fold is kept on the entry's source: two reads return the same line event objects, built by one fold. A source that
  // folded at each read would build new ones.
  const one = (await line.lineEvents(REPO, {}) as { events: object[] }).events;
  const two = (await line.lineEvents(REPO, { issue: 7 }) as { events: object[] }).events;
  assert.ok(one.length > 0 && two.length > 0);
  assert.ok(two.every((e) => one.includes(e)), "the second read reuses the events of the first fold");
  assert.deepEqual(jsonOf(await line.lineEvents(REPO, { since: iso(min(5)) })), jsonOf(lineEvents(source, { since: iso(min(5)) })));
  walk(state, "v1", "verifier", 20, { status: "pass" });
  assert.equal(updateActivity(dir), "published");
  const after = jsonOf(await line.lineEvents(REPO, {}));
  assert.equal(reads.filter((f) => f === file).length, 2, "a changed projection is parsed again");
  assert.ok(after.events.some((e: { run: string }) => e.run === "v1"));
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
  assert.match(logs.at(-1) ?? "", /is invalid/);

  bad(JSON.stringify({ ...JSON.parse(good), meta: { v: PROJECTION_VERSION + 1, files: [] } }));
  await line.lineAt(REPO, iso(min(1)));
  assert.deepEqual(calls.at(-1), ["engine", "line", "--at", iso(min(1))]);
  assert.match(logs.at(-1) ?? "", /newer format/);

  bad("{");
  await line.lineAt(REPO, iso(min(2)));
  assert.match(logs.at(-1) ?? "", /not JSON/);
  assert.equal(calls.length, 5);
  assert.ok("cache" in parseProjection(good));
});

test("a state directory of a newer version, a v1 file with an unknown key, and a fold that throws all read through the CLI", async (t) => {
  const { base, dir } = fixture(t);
  const answer = { events: [], range: { from: null, to: "2026-12-10" }, truncated: false };
  const file = path.join(dir, "line", "activity.json");
  const good = fs.readFileSync(file, "utf8");

  // A state.json above the version this build reads (the CLI refuses it with "Incompatible APM state format").
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ v: 99 }));
  const newer = reader(base, () => answer);
  await newer.line.lineEvents(REPO, {});
  assert.equal(newer.calls.length, 1);
  assert.match(newer.logs.at(-1) ?? "", /state directory is at version 99/);
  fs.rmSync(path.join(dir, "state.json"));

  // The CLI calls such a file invalid (an event key outside the allowlist, though the checksum is right).
  const cache = JSON.parse(good);
  cache.events[0].rows[0].event.surprise = 1;
  const { checksum: _drop, ...body } = cache;
  fs.writeFileSync(file, JSON.stringify({ ...body, checksum: createHash("sha256").update(JSON.stringify({ meta: body.meta, runs: body.runs, events: body.events }), "utf8").digest("hex") }));
  const strict = reader(base, () => answer);
  await strict.line.lineEvents(REPO, {});
  assert.equal(strict.calls.length, 1);
  assert.match(strict.logs.at(-1) ?? "", /invalid/);
  assert.equal(readOnlyState(dir).projection, false, "the CLI reads the source for it too");

  // A fold that throws is not the caller's mistake: the CLI answers, and keeps answering until the file changes.
  fs.writeFileSync(file, good);
  const calls: string[][] = [];
  const logs: string[] = [];
  const base2 = fsLineDeps(async (_r, args) => { calls.push(args); return answer; }, (m) => logs.push(m), base);
  const line = createLineReader({ ...base2, snapshot: () => { throw new Error("boom"); } });
  assert.deepEqual(await line.lineAt(REPO, iso(min(40))), answer);
  assert.match(logs.at(-1) ?? "", /folding line\/activity.json failed \(boom\)/);
  await line.lineBrief(REPO, 7);
  assert.equal(calls.length, 2);

  // A bad filter is the caller's: it is thrown and starts no CLI call.
  const plain = reader(base);
  await assert.rejects(plain.line.lineEvents(REPO, { sinceMerge: 999 }), /no merge of PR 999/);
  assert.deepEqual(plain.calls, []);
});

test("the projection source builds its unfiltered events and runs once", async (t) => {
  const { dir } = fixture(t);
  const cache = JSON.parse(fs.readFileSync(path.join(dir, "line", "activity.json"), "utf8"));
  const source = projectionSource(cache);
  assert.equal(source.events({}), source.events({}));
  assert.equal(source.runs(), source.runs());
  assert.notEqual(source.events({ since: iso(min(30)) }), source.events({}));
  assert.ok(source.events({ since: iso(min(30)) }).length < source.events({}).length);
});

// A watcher with a fake clock: the projection's identity is a variable.
function watcher(served?: string | null) {
  let id: string | null = "a";
  const timers: (() => void)[] = [];
  // The heartbeat timer is never fired here, so only line events arrive; the type follows watchLine's push.
  const pushed: unknown[] = [];
  const ctrl = new AbortController();
  const deps = {
    checkRepo: async () => REPO,
    line: { identityOf: () => id, servedIdentity: () => served },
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

test("apm.line.changed at open: one push when the last read served an older projection than the file holds, none otherwise", async () => {
  const stale = watcher("old");
  await stale.start();
  assert.deepEqual(stale.pushed, [{ repo: REPO, at: iso(min(0)) }], "a tick wrote the file after the tab's read");
  const fresh = watcher("a");
  await fresh.start();
  assert.deepEqual(fresh.pushed, []);
  const unread = watcher(undefined);
  await unread.start();
  assert.deepEqual(unread.pushed, [], "no read yet: the tab's first read will see the file");
});

test("apm.line.changed refuses a repository that is not selected", async () => {
  const w = watcher();
  const apm = createApm({ checkRepo: async () => { throw new Error("not one of the configured repositories"); }, line: { identityOf: () => null, servedIdentity: () => undefined }, setTimer: () => 1, clearTimer: () => {}, now: () => 0 } as unknown as ApmDeps);
  await assert.rejects(apm.watchLine("evil/repo", () => {}, w.ctrl.signal), /not one of/);
});

test("apm.line.changed: aborting during pending checkRepo leaves zero timers and zero listeners (#1630)", async () => {
  let releaseCheck!: () => void;
  const checkGate = new Promise<void>((r) => { releaseCheck = r; });
  const activeTimers = new Set<number>();
  let tid = 0;
  let idReads = 0;
  const apm = createApm({
    checkRepo: async () => { await checkGate; return REPO; },
    line: { identityOf: () => { idReads++; return "a"; }, servedIdentity: () => undefined },
    now: () => min(0),
    setTimer: () => { const id = ++tid; activeTimers.add(id); return id; },
    clearTimer: (h: unknown) => { activeTimers.delete(h as number); },
  } as unknown as ApmDeps);
  const ctrl = new AbortController();
  const p = apm.watchLine(REPO, () => {}, ctrl.signal);
  ctrl.abort();
  releaseCheck();
  await p;
  assert.equal(activeTimers.size, 0);
  apm.lineTicked(REPO);
  assert.equal(idReads, 0, "no line listener remains after abort during checkRepo");
});
