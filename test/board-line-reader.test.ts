// The board server's in-process line reader (server/line.ts) and the `apm.line.changed` push (server/apm.ts watchLine):
// the same output as the CLI's fold over one projection, no CLI call while the projection is usable, one CLI call per read
// when it is not, and one push per change of the projection file. The hot projection (line/hot.json): what the writer keeps,
// the live line it serves, and when it is written. Temporary directories only; no port, no socket.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { createApm, PUSH_MS, type ApmDeps } from "../server/apm.ts";
import { createLineReader, fsLineDeps, parseProjection, type LineDeps } from "../server/line.ts";
import { checkProjection, PROJECTION_VERSION, projectionSource } from "../shared/line-history.mjs";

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

function walk(state: unknown, run: string, role: string, from: number, result: object, ref: { issue: number | null; pr: number | null } = { issue: 7, pr: 30 }) {
  createRun(state, newRun({ run, role, ...ref, provider: "claude", startedBy: { kind: "engine" } }, min(from)), min(from));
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

// The reader's dependencies over the real files, with the clock at `now` (by default two hours after T0, so the frames of
// the base fixture are within the last day and read the hot file).
const pinned = (cli: LineDeps["cli"], log: LineDeps["log"], base: string, now = min(120)): LineDeps => ({ ...fsLineDeps(cli, log, base), now: () => now });

function reader(base: string, cli: (args: string[]) => unknown = () => { throw new Error("no CLI call expected"); }, now = min(120)) {
  const calls: string[][] = [];
  const logs: string[] = [];
  const line = createLineReader(pinned(async (_repo, args) => { calls.push(args); return cli(args); }, (m) => logs.push(m), base, now));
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
  const real = pinned(async () => { throw new Error("no CLI call expected"); }, () => {}, base);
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
  const hot = path.join(dir, "line", "hot.json");
  const good = fs.readFileSync(file, "utf8");
  // Without a snapshot the hot projection keeps every row: the two files hold the same text.
  assert.equal(fs.readFileSync(hot, "utf8"), good);
  const answer = { events: [], range: { from: null, to: "2026-12-10" }, truncated: false };
  const { line, calls, logs } = reader(base, () => answer);
  const bad = (text: string | null) => { for (const f of [file, hot]) if (text === null) fs.rmSync(f); else fs.writeFileSync(f, text); };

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
  const base2 = pinned(async (_r, args) => { calls.push(args); return answer; }, (m) => logs.push(m), base);
  const line = createLineReader({ ...base2, snapshot: () => { throw new Error("boom"); } });
  assert.deepEqual(await line.lineAt(REPO, iso(min(40))), answer);
  assert.match(logs.at(-1) ?? "", /folding line\/hot.json failed \(boom\)/);
  assert.deepEqual(await line.lineAt(REPO, iso(min(41))), answer);
  assert.equal(calls.length, 2, "the hot entry keeps reading through the CLI");
  // The brief folds the full file, which has an entry of its own and reads no snapshot.
  assert.equal(jsonOf(await line.lineBrief(REPO, 7)).issue, 7);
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

// The hot projection (line/hot.json) over three days of history, read at NOW. Issue 7 (the base fixture) shipped on the
// first day and is closed. Issue 8 is open, with old work only: a verifier run and a `review.planned` event that name only
// its PR. Issue 9 is closed: old work, and a merge two hours before NOW. Issue 11 is open (reopened), with an old `merged`
// event that names only its PR. A setup run is still live from the first day, and the supervisor started on the first day.
const DAY = 24 * 60 * 60_000;
const NOW = T0 + 3 * DAY;
const HEAD = "h".repeat(40);
const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
type Row = { run?: string; kind: string; pr?: number; entry?: { id?: string } };
const runsOf = (cache: unknown) => projectionSource(cache as never).runs().map((r) => String(r.run)).sort();
const rowsOf = (cache: unknown) => projectionSource(cache as never).events({}) as unknown as Row[];

function hotFixture(t: TestContext) {
  const { base, dir, state } = fixture(t);
  walk(state, "i8", "implementer", 100, { status: "awaiting-approval" }, { issue: 8, pr: 40 });
  state.events.append({ kind: "review.planned", pr: 40, head: HEAD, reviewers: 0, reason: "self-review is enough" }, min(150));
  state.events.append({ kind: "runtime.add", type: "runtime.add", entry: { kind: "hold", id: "h8", issue: 8, reason: "wait" } }, min(160));
  state.events.append({ kind: "runtime.add", type: "runtime.add", entry: { kind: "hold", id: "h7", issue: 7, reason: "wait" } }, min(60));
  walk(state, "v8", "verifier", 200, { status: "pass", head: HEAD }, { issue: null, pr: 40 });
  walk(state, "i9", "implementer", 300, { status: "awaiting-approval" }, { issue: 9, pr: 50 });
  state.events.append({ kind: "merged", pr: 50, issue: 9, title: "Nine", sha: "def" }, NOW - 2 * 60 * 60_000);
  walk(state, "i11", "implementer", 400, { status: "awaiting-approval" }, { issue: 11, pr: 60 });
  state.events.append({ kind: "merged", pr: 60, sha: "fed" }, min(420));
  createRun(state, newRun({ run: "s1", role: "setup", provider: "claude" }, min(0)), min(0));
  transition(state, "s1", "starting", { backend: { kind: "memory", agentId: "s" } }, min(0));
  transition(state, "s1", "running", {}, min(1));
  state.events.append({ kind: "supervisor.created", agentId: "sup", provider: "claude" }, min(5));
  state.events.append({ kind: "supervisor.mode", mode: "autopilot" }, min(6));
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({ v: 1, repo: REPO, at: iso(NOW), issues: [{ number: 8, title: "Eight" }, { number: 11, title: "Eleven" }], prs: [] }));
  assert.equal(updateActivity(dir, { now: NOW }), "published");
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, "line", name), "utf8"));
  return { base, dir, state, read };
}

test("the hot projection drops the old rows of a closed issue and keeps the last day and every row of an open issue", async (t) => {
  const { read } = hotFixture(t);
  const hot = read("hot.json");
  const full = read("activity.json");
  assert.equal(checkProjection(hot, digest), "valid");
  assert.deepEqual(hot.meta, full.meta, "the same format and the same source files");
  assert.deepEqual(hot.runs.map((g: { path: string }) => g.path), full.runs.map((g: { path: string }) => g.path));
  assert.deepEqual(hot.events.map((g: { path: string }) => g.path), full.events.map((g: { path: string }) => g.path));
  assert.deepEqual(runsOf(hot), ["i11", "i8", "i9", "s1", "v8"]);
  const rows = rowsOf(hot);
  const all = rowsOf(full);
  const of = (list: Row[], run: string) => list.filter((e) => e.run === run);
  // Issue 7 is closed and its rows are three days old: they go.
  const ofSeven = (e: Row) => e.run === "p1" || e.run === "i1" || (e.kind === "merged" && e.pr === 30) || e.entry?.id === "h7";
  const old = all.filter(ofSeven);
  assert.ok(old.length > 0);
  assert.ok(!rows.some(ofSeven));
  // A hold names its issue in its entry.
  assert.ok(rows.some((e) => e.entry?.id === "h8"));
  // The open issues keep every row, also a row that names only the PR.
  for (const run of ["i8", "v8", "i11"]) assert.deepEqual(of(rows, run), of(all, run));
  assert.ok(rows.some((e) => e.kind === "review.planned" && e.pr === 40));
  assert.ok(rows.some((e) => e.kind === "merged" && e.pr === 60));
  // Issue 9 merged in the last day: its old run stays with the merge. The live setup run and the supervisor stay.
  assert.deepEqual(of(rows, "i9"), of(all, "i9"));
  assert.deepEqual(of(rows, "s1"), of(all, "s1"));
  assert.deepEqual(rows.filter((e) => e.kind.startsWith("supervisor.")).map((e) => e.kind), ["supervisor.created", "supervisor.mode"]);
  assert.equal(rows.length, all.length - old.length);
});

test("the live line from the hot projection equals the full fold at now for each crate it shows and for the stations, engine, repository lane and supervisor", async (t) => {
  const { base, dir } = hotFixture(t);
  const { line, calls } = reader(base, undefined, NOW);
  const at = iso(NOW);
  const hot = jsonOf(await line.lineAt(REPO, at));
  const full = jsonOf(lineAt(readOnlyState(dir), at));
  assert.deepEqual(calls, []);
  assert.deepEqual(full.crates.map((c: { issue: number }) => c.issue), [7, 8, 9, 11]);
  assert.deepEqual(hot.crates.map((c: { issue: number }) => c.issue), [8, 9, 11]);
  for (const crate of hot.crates) assert.deepEqual(crate, full.crates.find((c: { issue: number }) => c.issue === crate.issue));
  assert.deepEqual(hot.crates.find((c: { issue: number }) => c.issue === 8).reviewSkip?.reason, "self-review is enough");
  for (const key of ["stations", "engine", "repo", "supervisor"]) assert.deepEqual(hot[key], full[key], key);
  assert.equal(hot.repo.length, 1);
  assert.equal(hot.supervisor.mode, "autopilot");
  // The Shipped belt covers the last day and the open issues: the old merge of the closed issue 7 is not on it.
  assert.deepEqual(full.shipItems.map((s: { pr: number }) => s.pr), [50, 60, 30]);
  assert.deepEqual(hot.shipItems.map((s: { pr: number }) => s.pr), [50, 60]);
  assert.equal(hot.shipped, 2);
});

test("the writer rewrites the hot projection only when its text changes, also when the full projection is unchanged", async (t) => {
  const { dir, read } = hotFixture(t);
  const file = path.join(dir, "line", "hot.json");
  const stamp = () => {
    const s = fs.statSync(file, { bigint: true });
    return `${s.ino}:${s.mtimeNs}`;
  };
  const text = fs.readFileSync(file, "utf8");
  const first = stamp();
  assert.equal(updateActivity(dir, { now: NOW }), "unchanged");
  assert.equal(stamp(), first, "a tick that changes nothing leaves the file and its identity");
  assert.equal(updateActivity(dir, { now: NOW, rebuild: true }), "published");
  assert.equal(stamp(), first, "a rebuild of the same rows leaves it too");
  // A day later the merge of the closed issue 9 is old: the full projection is unchanged, and the hot one drops issue 9.
  assert.equal(updateActivity(dir, { now: NOW + DAY }), "unchanged");
  assert.notEqual(stamp(), first);
  const later = read("hot.json");
  assert.equal(checkProjection(later, digest), "valid");
  assert.deepEqual(runsOf(later), ["i11", "i8", "s1", "v8"]);
  // A rebuild at NOW gives the first text again. Without a snapshot the hot projection keeps every row.
  assert.equal(updateActivity(dir, { now: NOW, rebuild: true }), "published");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  fs.rmSync(path.join(dir, "snapshot.json"));
  assert.equal(updateActivity(dir, { now: NOW }), "unchanged");
  assert.equal(fs.readFileSync(file, "utf8"), fs.readFileSync(path.join(dir, "line", "activity.json"), "utf8"));
});

test("the live line reads only the hot file and keys the push on it; the full file is parsed once, only for a brief or the events", async (t) => {
  const { base, dir } = hotFixture(t);
  const fullFile = path.join(dir, "line", "activity.json");
  const hotFile = path.join(dir, "line", "hot.json");
  const reads: string[] = [];
  const real = pinned(async () => { throw new Error("no CLI call expected"); }, () => {}, base, NOW);
  const line = createLineReader({ ...real, read: (f) => { reads.push(f); return real.read(f); } });
  assert.equal(line.servedIdentity(REPO), undefined);
  assert.equal(line.identityOf(REPO), real.identity(hotFile));
  await line.lineAt(REPO, iso(NOW));
  await line.lineAt(REPO, iso(NOW - 60_000));
  assert.equal(line.servedIdentity(REPO), real.identity(hotFile));
  assert.equal(reads.filter((f) => f === hotFile).length, 1);
  assert.deepEqual(reads.filter((f) => f === fullFile), [], "the live line does not parse the full file");
  const source = readOnlyState(dir);
  assert.deepEqual(jsonOf(await line.lineBrief(REPO, 7)), jsonOf(lineBrief(source, { issue: 7 })), "a closed issue's brief comes from the full file");
  assert.deepEqual(jsonOf(await line.lineEvents(REPO, { issue: 7 })), jsonOf(lineEvents(source, { issue: 7 })));
  assert.equal(reads.filter((f) => f === fullFile).length, 1, "the full file is parsed once for the brief and the events");
  // A write of the full file alone does not move the push identity.
  const id = line.identityOf(REPO);
  fs.writeFileSync(fullFile, fs.readFileSync(fullFile, "utf8"));
  assert.equal(line.identityOf(REPO), id);
  // A repository that leaves the settings drops both entries.
  line.forgetRepo(REPO);
  assert.equal(line.servedIdentity(REPO), undefined);
});

test("a replay frame from before the last day folds the full file and keeps the crate and shipment of a closed issue", async (t) => {
  const { base, dir } = hotFixture(t);
  const fullFile = path.join(dir, "line", "activity.json");
  const hotFile = path.join(dir, "line", "hot.json");
  const reads: string[] = [];
  const real = pinned(async () => { throw new Error("no CLI call expected"); }, () => {}, base, NOW);
  const line = createLineReader({ ...real, read: (f) => { reads.push(f); return real.read(f); } });
  const source = readOnlyState(dir);
  // Issue 7 closed on the first day, more than a day before NOW: the hot file has none of its rows.
  const at = iso(min(80));
  const frame = jsonOf(await line.lineAt(REPO, at));
  assert.deepEqual(frame, jsonOf(lineAt(source, at)));
  assert.deepEqual(frame.crates.find((c: { issue: number }) => c.issue === 7)?.station, "shipped");
  assert.deepEqual(frame.shipItems.map((s: { pr: number }) => s.pr), [30]);
  assert.deepEqual(reads.filter((f) => f === hotFile), [], "the frame does not parse the hot file");
  assert.equal(reads.filter((f) => f === fullFile).length, 1);
  assert.equal(line.servedIdentity(REPO), undefined, "a replay frame is not the live read the push compares with");
  // A frame within the last day folds the hot file.
  const recent = iso(NOW - DAY + 60_000);
  assert.deepEqual(jsonOf(await line.lineAt(REPO, recent)).crates.map((c: { issue: number }) => c.issue), [8, 9, 11]);
  assert.equal(reads.filter((f) => f === hotFile).length, 1);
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
