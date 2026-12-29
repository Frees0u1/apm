// One tick reads each run record from disk at most once (the per-tick run cache, state/common.mjs runs.withCache).
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { exportAll } from "../workflow/lib/engine/state/common.mjs";
import { filesState, memoryState } from "../workflow/lib/engine/state/index.mjs";
import { verifierFailJob } from "../workflow/lib/engine/verifier-loop.mjs";
import { route, tick } from "../workflow/lib/engine/tick.mjs";
import { issue, setup } from "./engine-tick-helper.mjs";

test("tick: each run record is read from disk at most once per tick (AC-2)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["Backlog"]), issue(13, ["Backlog"]), issue(14, ["Backlog"])] });
  const T0 = engine.now();
  // Settled runs: terminal and routed, so no step writes them and every read in the tick is a read of the run space.
  for (let i = 1; i <= 6; i += 1) {
    const rec = runs.newRun({ issue: 10 + (i % 3), role: "planner", run: `done${i}` }, T0 - 3_600_000);
    engine.state.runs.create({ ...rec, state: "recorded", routed: { at: new Date(T0).toISOString(), next: "none" } });
  }
  await tick(engine); // a first tick settles what it settles
  const reads = new Map();
  const real = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (typeof file === "string" && /[\\/]runs[\\/]\d{4}-\d{2}-\d{2}[\\/][^\\/]+\.json$/.test(file)) reads.set(file, (reads.get(file) ?? 0) + 1);
    return real(file, ...rest);
  });
  const result = await tick(engine);
  assert.deepEqual(result.errors, []);
  assert.ok(reads.size >= 6, `the tick read the run files (${reads.size})`);
  for (const [file, n] of reads) assert.ok(n <= 1, `${file} was read ${n} times`);
});

test("route: a run another process routed after the tick's cached list is not routed again", (t) => {
  const { dir, engine } = setup(t);
  const rec = runs.newRun({ issue: 12, pr: 30, role: "verifier", run: "v1" }, engine.now());
  engine.state.runs.create({ ...rec, state: "lost", note: "agent gone" });
  const other = filesState(dir); // a second process, such as `apm-flow engine retry`
  engine.state.runs.withCache(() => {
    const listed = runs.listRuns(engine.state);
    other.runs.update("v1", (r) => ({ ...r, routed: { at: new Date(engine.now()).toISOString(), next: "retry" } }));
    const out = route(engine, listed);
    assert.deepEqual(out.routed, []);
    assert.deepEqual(out.jobs, []);
    assert.deepEqual(out.signals, []);
  });
  assert.equal(runs.readRun(dir, "v1").routed.next, "retry");
});

test("tick: reads only active.json, its indexed records, and recent day folders — never old day folders or archives (AC-1, AC-2)", async (t) => {
  const DAY_MS = 86_400_000;
  const { dir, engine } = setup(t, { issues: [issue(12, ["Backlog"])] });
  const T0 = engine.now();
  const routedAt = (ms) => new Date(ms).toISOString();
  const makeSettled = (id, admittedMs) => {
    const rec = runs.newRun({ issue: 12, role: "planner", run: id }, admittedMs);
    engine.state.runs.create({
      ...rec,
      state: "recorded",
      times: { ...rec.times, updated: routedAt(admittedMs) },
      routed: { at: routedAt(admittedMs), next: "none" },
    });
  };
  // Recent runs (today and yesterday): in the 2-UTC-day recent window.
  makeSettled("recent-today", T0 - 3_600_000);
  makeSettled("recent-yest", T0 - DAY_MS);
  // Old run (5 days ago), packed into runs/archive/<day>.json.
  makeSettled("old-archived", T0 - 5 * DAY_MS);
  assert.equal(engine.state.pack({ at: T0 }), 1, "old run packed into archive");
  // Old run (4 days ago), left unpacked in an old day folder.
  makeSettled("old-unpacked", T0 - 4 * DAY_MS);
  // Old live run (6 days ago), indexed in runs/active.json (admitted, so tick reads it without mutating).
  const oldLive = runs.newRun({ issue: 12, role: "planner", run: "old-live" }, T0 - 6 * DAY_MS);
  engine.state.runs.create({ ...oldLive, state: "admitted" });

  await tick(engine); // settle retention/upgrade/first pass

  const readFiles = [];
  const real = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    const out = real(file, ...rest);
    if (typeof file === "string" && /[\\/]runs[\\/]/.test(file)) readFiles.push(file);
    return out;
  });

  const result = await tick(engine);
  assert.deepEqual(result.errors, []);

  // Must not read runs/archive/ or the old unpacked day folder.
  const oldDay = new Date(T0 - 4 * DAY_MS).toISOString().slice(0, 10);
  assert.equal(readFiles.some((f) => /[\\/]runs[\\/]archive[\\/]/.test(f)), false, `tick must not read archives: ${readFiles}`);
  assert.equal(readFiles.some((f) => f.includes(`/${oldDay}/`) || f.includes(`\\${oldDay}\\`)), false, `tick must not read old day folder ${oldDay}: ${readFiles}`);
  // Must have read recent runs and the old live indexed run.
  assert.ok(readFiles.some((f) => f.endsWith("recent-today.json")), "read today's recent run");
  assert.ok(readFiles.some((f) => f.endsWith("recent-yest.json")), "read yesterday's recent run");
  assert.ok(readFiles.some((f) => f.endsWith("old-live.json")), "read old live indexed run");

  // Inside withCache, runs.list() and runs.since() see only live and recent runs.
  engine.state.runs.withCache(() => {
    const cachedIds = engine.state.runs.list().map((r) => r.run);
    assert.ok(cachedIds.includes("recent-today"));
    assert.ok(cachedIds.includes("recent-yest"));
    assert.ok(cachedIds.includes("old-live"));
    assert.equal(cachedIds.includes("old-archived"), false);
    assert.equal(cachedIds.includes("old-unpacked"), false);

    const sinceIds = engine.state.runs.since(0).map((r) => r.run);
    assert.equal(sinceIds.includes("old-archived"), false);
    assert.equal(sinceIds.includes("old-unpacked"), false);

    // Explicit uncached: true still sees every run.
    const uncachedIds = engine.state.runs.list({ uncached: true }).map((r) => r.run);
    assert.ok(uncachedIds.includes("old-archived"));
    assert.ok(uncachedIds.includes("old-unpacked"));
  }, { now: engine.now });

  // Outside withCache (CLI, board, state export), every run within retention is still visible.
  const outside = filesState(dir, { now: () => T0 });
  const allIds = outside.runs.list().map((r) => r.run);
  for (const id of ["recent-today", "recent-yest", "old-archived", "old-unpacked", "old-live"]) {
    assert.ok(allIds.includes(id), `outside withCache runs.list() includes ${id}`);
  }
  const sinceAllIds = outside.runs.list({ since: T0 - 10 * DAY_MS }).map((r) => r.run);
  assert.ok(sinceAllIds.includes("old-archived"), "outside runs.list({ since }) includes packed archive");
  const updatedSinceIds = outside.runs.since(0).map((r) => r.run);
  assert.ok(updatedSinceIds.includes("old-archived"), "outside runs.since() includes packed archive");
  const exportedIds = exportAll(outside).runs.map((r) => r.run);
  assert.ok(exportedIds.includes("old-archived"), "exportAll includes packed archive");
});

test("memoryState: withCache matches filesState recent-window semantics", () => {
  const DAY_MS = 86_400_000;
  const T0 = Date.parse("2026-12-20T12:00:00Z");
  const st = memoryState({ now: () => T0 });
  const add = (id, ms, state = "recorded") => {
    const rec = runs.newRun({ issue: 1, role: "planner", run: id }, ms);
    st.runs.create({
      ...rec,
      state,
      times: { ...rec.times, updated: new Date(ms).toISOString() },
      ...(state === "recorded" ? { routed: { at: new Date(ms).toISOString(), next: "none" } } : {}),
    });
  };
  add("recent", T0 - DAY_MS);
  add("old-ended", T0 - 5 * DAY_MS);
  add("old-live", T0 - 5 * DAY_MS, "running");

  st.runs.withCache(() => {
    assert.deepEqual(st.runs.list().map((r) => r.run).sort(), ["old-live", "recent"]);
    assert.deepEqual(st.runs.since(0).map((r) => r.run).sort(), ["old-live", "recent"]);
    assert.deepEqual(st.runs.list({ uncached: true }).map((r) => r.run).sort(), ["old-ended", "old-live", "recent"]);
  });
  assert.deepEqual(st.runs.list().map((r) => r.run).sort(), ["old-ended", "old-live", "recent"]);
});

test("verifierFailJob: counts older packed verifier fails in failStreak inside withCache", (t) => {
  const DAY_MS = 86_400_000;
  const { engine } = setup(t);
  const T0 = engine.now();
  const makeFail = (id, head, ms) => {
    const rec = runs.newRun({ issue: 12, pr: 30, role: "verifier", run: id }, ms);
    engine.state.runs.create({
      ...rec,
      state: "recorded",
      times: { ...rec.times, reported: new Date(ms).toISOString(), updated: new Date(ms).toISOString() },
      result: { status: "fail", head, summary: `failed ${head}` },
      routed: { at: new Date(ms).toISOString(), next: "implementer" },
    });
  };
  makeFail("v-old-1", "aaaa1111", T0 - 5 * DAY_MS);
  makeFail("v-old-2", "bbbb2222", T0 - 4 * DAY_MS);
  assert.equal(engine.state.pack({ at: T0 }), 2, "older verifier fails packed");
  makeFail("v-new-3", "cccc3333", T0 - 1_000);

  engine.state.runs.withCache(() => {
    const run = engine.state.runs.get("v-new-3");
    const job = verifierFailJob(engine, run, run.result, T0);
    assert.equal(job, null, "3rd consecutive fail (2 packed + 1 recent) opens verifier-loop card instead of revise job");
  }, { now: engine.now });
});

test("indexed: routed runs with an active wait or pending quota check stay in active.json and the tick cache", (t) => {
  const DAY_MS = 86_400_000;
  const { engine } = setup(t);
  const T0 = engine.now();
  const oldMs = T0 - 5 * DAY_MS;

  // Finding 1: routed recorded run with an active wait stays indexed and is not packed.
  const waitingRec = runs.newRun({ issue: 12, role: "planner", run: "old-wait" }, oldMs);
  engine.state.runs.create({
    ...waitingRec,
    state: "recorded",
    times: { ...waitingRec.times, updated: new Date(oldMs).toISOString() },
    routed: { at: new Date(oldMs).toISOString(), next: "none" },
    wait: { signal: "main-green", since: new Date(oldMs).toISOString() },
  });

  // Finding 2: routed failed run with a backend handle and quotaChecks < 2 stays indexed until checked twice.
  const quotaRec = runs.newRun({ issue: 13, role: "planner", run: "old-quota-fail" }, oldMs);
  engine.state.runs.create({
    ...quotaRec,
    state: "failed",
    backend: { kind: "paseo", agentId: "ag-1" },
    times: { ...quotaRec.times, ended: new Date(T0 - 3_600_000).toISOString(), updated: new Date(oldMs).toISOString() },
    routed: { at: new Date(T0 - 3_600_000).toISOString(), next: "none" },
    quotaChecks: 1,
  });

  assert.equal(engine.state.pack({ at: T0 }), 0, "neither waiting nor pending-quota-check run is packed");
  engine.state.runs.withCache(() => {
    const ids = engine.state.runs.list().map((r) => r.run);
    assert.ok(ids.includes("old-wait"), "old waiting run visible in tick cache");
    assert.ok(ids.includes("old-quota-fail"), "old pending-quota-check run visible in tick cache");
  }, { now: engine.now });

  // Clearing wait and finishing quotaChecks removes both from active.json so they leave the tick cache.
  engine.state.runs.update("old-wait", (r) => ({ ...r, wait: null }));
  engine.state.runs.update("old-quota-fail", (r) => ({ ...r, quotaChecks: 2 }));
  engine.state.runs.withCache(() => {
    const ids = engine.state.runs.list().map((r) => r.run);
    assert.equal(ids.includes("old-wait"), false, "cleared wait leaves tick cache");
    assert.equal(ids.includes("old-quota-fail"), false, "checked quota run leaves tick cache");
  }, { now: engine.now });
});

test("tick: an idle tick reads no whole event log (AC-5)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["Backlog"])] });
  await tick(engine); // a first tick settles what it settles
  const whole = [];
  const real = engine.state.events.read;
  t.mock.method(engine.state.events, "read", (filter = {}) => {
    if (filter.since == null) whole.push(filter);
    return real(filter);
  });
  const result = await tick(engine);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(whole, [], "no events.read without since");
});

test("tick: the decisions folder is read once per tick (AC-4)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["Backlog"])] });
  await tick(engine);
  const reads = new Map();
  const real = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (dir, ...rest) => {
    if (typeof dir === "string" && /[\\/]decisions$/.test(dir)) reads.set(dir, (reads.get(dir) ?? 0) + 1);
    return real(dir, ...rest);
  });
  await tick(engine);
  assert.ok(reads.size >= 1, "the tick listed the decisions folder");
  for (const [dir, n] of reads) assert.ok(n <= 1, `${dir} was listed ${n} times`);
});
