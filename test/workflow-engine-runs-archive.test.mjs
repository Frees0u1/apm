// Daily run archiving: pack older ended runs into runs/archive/<YYYY-MM-DD>.json, read across all history readers,
// restore on put/del, recover after crashes, and drop whole archive days in retention.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { exportAll, RECENT_DAYS } from "../workflow/lib/engine/state/common.mjs";
import { filesState, memoryState, retention } from "../workflow/lib/engine/state/index.mjs";
import { readOnlyState, runsStore } from "../workflow/lib/engine/state/files.mjs";
import { updateActivity } from "../workflow/lib/engine/state/activity.mjs";
import { lineAt, lineEvents } from "../workflow/lib/engine/history.mjs";

const NOW = Date.parse("2026-12-14T10:00:00Z");

function makeRun(id, { admitted, updated = admitted, state = "recorded", routed = { next: "none" }, issue = 1 } = {}) {
  return {
    v: 2,
    run: id,
    role: "implementer",
    phase: "implement",
    ref: { issue, pr: null },
    state,
    routed,
    times: { admitted, updated },
  };
}

function mkState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-runs-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, st: filesState(dir, { now: () => NOW }) };
}

test("AC-1: pack moves only unbound, routed terminal runs before yesterday 00:00 UTC into one archive per day", (t) => {
  assert.equal(RECENT_DAYS, 2);
  const { dir, st } = mkState(t);

  // Exact cutoff: NOW is 2026-12-14T10:00:00Z, so firstRecent is 2026-12-13.
  st.runs.create(makeRun("r-pack-a", { admitted: "2026-12-12T23:59:59.999Z", updated: "2026-12-12T23:59:59.999Z" }));
  st.runs.create(makeRun("r-pack-b", { admitted: "2026-12-12T01:00:00.000Z", updated: "2026-12-12T02:00:00.000Z" }));
  st.runs.create(makeRun("r-pack-old", { admitted: "2026-12-10T05:00:00.000Z", updated: "2026-12-11T05:00:00.000Z" }));

  // Must NOT pack:
  st.runs.create(makeRun("r-recent-admitted", { admitted: "2026-12-13T00:00:00.000Z", updated: "2026-12-13T00:00:00.000Z" }));
  st.runs.create(makeRun("r-recent-updated", { admitted: "2026-12-10T05:00:00.000Z", updated: "2026-12-13T00:00:00.000Z" }));
  st.runs.create(makeRun("r-live", { admitted: "2026-12-10T05:00:00.000Z", state: "running", routed: null }));
  st.runs.create(makeRun("r-ended-literal", { admitted: "2026-12-10T05:00:00.000Z", state: "ended", routed: { next: "none" } }));
  st.runs.create(makeRun("r-unrouted", { admitted: "2026-12-10T05:00:00.000Z", state: "recorded", routed: null }));
  st.runs.create(makeRun("r-bound-agent", { admitted: "2026-12-10T05:00:00.000Z" }));
  st.runs.create(makeRun("r-bound-turn", { admitted: "2026-12-10T05:00:00.000Z" }));
  st.bindings.set(1, { agent: { run: "r-bound-agent" }, turn: { run: "r-bound-turn" } });

  const packed = st.pack({ at: NOW });
  assert.equal(packed, 3);

  const arch12 = JSON.parse(fs.readFileSync(path.join(dir, "runs", "archive", "2026-12-12.json"), "utf8"));
  assert.equal(arch12.v, 1);
  assert.equal(arch12.day, "2026-12-12");
  assert.deepEqual(Object.keys(arch12.runs).sort(), ["r-pack-a", "r-pack-b"]);

  const arch10 = JSON.parse(fs.readFileSync(path.join(dir, "runs", "archive", "2026-12-10.json"), "utf8"));
  assert.deepEqual(Object.keys(arch10.runs), ["r-pack-old"]);

  // Emptied day folder 2026-12-12 is removed; 2026-12-10 and 2026-12-13 keep their non-packable files.
  assert.equal(fs.existsSync(path.join(dir, "runs", "2026-12-12")), false);
  for (const id of ["r-recent-updated", "r-live", "r-ended-literal", "r-unrouted", "r-bound-agent", "r-bound-turn"]) {
    assert.equal(fs.existsSync(path.join(dir, "runs", "2026-12-10", `${id}.json`)), true, `${id} stays as file`);
  }
  assert.equal(fs.existsSync(path.join(dir, "runs", "2026-12-13", "r-recent-admitted.json")), true);
});

test("AC-2 & AC-3: all history readers, exportAll, and readOnlyState (with and without projection) see packed runs", (t) => {
  const { dir, st } = mkState(t);
  st.runs.create(makeRun("r-old", { admitted: "2026-12-05T04:00:00.000Z", updated: "2026-12-05T05:00:00.000Z", issue: 10 }));
  st.runs.create(makeRun("r-mid", { admitted: "2026-12-10T04:00:00.000Z", updated: "2026-12-10T05:00:00.000Z", issue: 11 }));
  st.runs.create(makeRun("r-recent", { admitted: "2026-12-13T04:00:00.000Z", updated: "2026-12-13T05:00:00.000Z", issue: 12 }));
  st.runs.create(makeRun("r-old-live", { admitted: "2026-12-01T04:00:00.000Z", state: "running", routed: null, issue: 13 }));

  const beforeIds = st.runs.list().map((r) => r.run);
  const beforeExport = exportAll(st).runs.map((r) => r.run);
  const beforeRange = st.range();

  assert.equal(st.pack({ at: NOW }), 2);

  // runs.get, runs.list(), runs.list({ since }), runs.since(), runs.live(), range(), exportAll()
  assert.equal(st.runs.get("r-old")?.run, "r-old");
  assert.equal(st.runs.get("r-mid")?.run, "r-mid");
  assert.deepEqual(st.runs.list().map((r) => r.run), beforeIds);
  assert.deepEqual(st.runs.list({ since: "2026-12-09T00:00:00Z" }).map((r) => r.run), ["r-old-live", "r-mid", "r-recent"]);
  assert.deepEqual(st.runs.list({ since: "2026-12-13T00:00:00Z" }).map((r) => r.run), ["r-old-live", "r-recent"]);
  assert.deepEqual(st.runs.since("2026-12-10T00:00:00Z").map((r) => r.run), ["r-mid", "r-recent"]);
  assert.deepEqual(st.runs.live().map((r) => r.run), ["r-old-live"]);
  assert.deepEqual(st.range(), beforeRange);
  assert.deepEqual(exportAll(st).runs.map((r) => r.run), beforeExport);

  // readOnlyState without projection: returns packed runs without modifying directory
  const ro1 = readOnlyState(dir);
  assert.equal(ro1.projection, false);
  assert.deepEqual(ro1.runs().map((r) => r.run).sort(), [...beforeIds].sort());
  assert.equal(ro1.range().from, "2026-12-01");
  assert.ok(lineAt(ro1, NOW).crates.some((c) => c.issue === 10));
  assert.ok(lineEvents(ro1, {}).events.some((e) => e.run === "r-old"));

  // readOnlyState with activity projection: also returns packed runs
  assert.equal(updateActivity(dir), "published");
  const ro2 = readOnlyState(dir);
  assert.equal(ro2.projection, true);
  assert.deepEqual(ro2.runs().map((r) => r.run).sort(), [...beforeIds].sort());
  assert.equal(ro2.range().from, "2026-12-01");
});

test("AC-4: put restores a packed run to its day folder and removes its archive entry; del removes it", (t) => {
  const { dir, st } = mkState(t);
  st.runs.create(makeRun("r-1", { admitted: "2026-12-10T01:00:00.000Z", state: "failed" }));
  st.runs.create(makeRun("r-2", { admitted: "2026-12-10T02:00:00.000Z", state: "recorded" }));
  assert.equal(st.pack({ at: NOW }), 2);

  // Update r-1 from failed -> suspended (now indexed!)
  st.runs.update("r-1", (r) => ({ ...r, state: "suspended", times: { ...r.times, updated: "2026-12-14T10:00:00.000Z" } }));

  assert.equal(fs.existsSync(path.join(dir, "runs", "2026-12-10", "r-1.json")), true);
  const idx = JSON.parse(fs.readFileSync(path.join(dir, "runs", "active.json"), "utf8"));
  assert.equal(idx["r-1"], "2026-12-10");
  // r-2 is preserved in the archive
  const arch = JSON.parse(fs.readFileSync(path.join(dir, "runs", "archive", "2026-12-10.json"), "utf8"));
  assert.deepEqual(Object.keys(arch.runs), ["r-2"]);

  // del on packed r-2 removes it and deletes the now-empty archive file
  runsStore(dir).del("r-2");
  assert.equal(st.runs.get("r-2"), null);
  assert.equal(fs.existsSync(path.join(dir, "runs", "archive", "2026-12-10.json")), false);
});

test("AC-5: crash recovery deduplicates (newest updated wins, day file wins tie) and retry leaves one copy", (t) => {
  const { dir, st } = mkState(t);
  const base = makeRun("r-dup", { admitted: "2026-12-10T01:00:00.000Z", updated: "2026-12-10T02:00:00.000Z" });
  st.runs.create(base);
  assert.equal(st.pack({ at: NOW }), 1);

  // Simulate crash after archive write, before day file deletion: write a day file with the SAME updated time (tie -> day file wins)
  const dayFile = path.join(dir, "runs", "2026-12-10", "r-dup.json");
  fs.mkdirSync(path.dirname(dayFile), { recursive: true });
  fs.writeFileSync(dayFile, JSON.stringify({ ...base, note: "from-day-file" }));

  assert.equal(st.runs.list().length, 1);
  assert.equal(st.runs.get("r-dup").note, "from-day-file");
  assert.equal(runsStore(dir).peek().length, 1);
  assert.equal(runsStore(dir).peek()[0].note, "from-day-file");

  // Archive with newer updated time wins over stale day file
  const archFile = path.join(dir, "runs", "archive", "2026-12-10.json");
  fs.writeFileSync(archFile, JSON.stringify({
    v: 1,
    day: "2026-12-10",
    runs: { "r-dup": { ...base, note: "from-archive-newer", times: { ...base.times, updated: "2026-12-10T03:00:00.000Z" } } },
  }));
  assert.equal(st.runs.get("r-dup").note, "from-archive-newer");
  assert.equal(st.runs.list()[0].note, "from-archive-newer");

  // Retry pack removes the leftover day file and preserves the newer archive copy
  assert.equal(st.pack({ at: NOW }), 1);
  assert.equal(fs.existsSync(dayFile), false);
  assert.equal(st.runs.get("r-dup").note, "from-archive-newer");

  // Corrupt archive is never overwritten as empty
  fs.writeFileSync(archFile, "{not-json");
  st.runs.create(makeRun("r-other", { admitted: "2026-12-10T04:00:00.000Z" }));
  assert.throws(() => st.pack({ at: NOW }), /unreadable run archive/);
});

test("AC-6: retention packs before pruning, drops whole expired archives, and preserves newly bound runs", (t) => {
  const { dir, st } = mkState(t);
  st.runs.create(makeRun("r-expire-1", { admitted: "2026-11-01T01:00:00.000Z" }));
  st.runs.create(makeRun("r-expire-2", { admitted: "2026-11-01T02:00:00.000Z" }));
  st.runs.create(makeRun("r-bound-later", { admitted: "2026-11-01T03:00:00.000Z" }));
  st.runs.create(makeRun("r-keep-packed", { admitted: "2026-12-01T01:00:00.000Z" }));

  // Pack first, then add a binding referencing r-bound-later
  assert.equal(st.pack({ at: NOW }), 4);
  st.bindings.set(42, { agent: { run: "r-bound-later" } });

  const removed = retention({ state: st, config: { state: { keepDays: 30 } } }, NOW);
  assert.equal(removed.runs, 2, "counts each expired run once");
  assert.equal(fs.existsSync(path.join(dir, "runs", "archive", "2026-11-01.json")), false, "whole archive removed");
  assert.equal(fs.existsSync(path.join(dir, "runs", "archive", "2026-12-01.json")), true, "kept archive stays");
  assert.equal(fs.existsSync(path.join(dir, "runs", "2026-11-01", "r-bound-later.json")), true, "bound run restored");
  assert.deepEqual(st.runs.list().map((r) => r.run).sort(), ["r-bound-later", "r-keep-packed"]);
  assert.equal(st.doc("retention").get(null).packed, 0);
});

test("AC-7: memory backend pack returns 0 and matches files backend history and prune results", (t) => {
  const { st: files } = mkState(t);
  const mem = memoryState({ now: () => NOW });
  for (const st of [files, mem]) {
    st.runs.create(makeRun("r-old", { admitted: "2026-11-01T01:00:00.000Z" }));
    st.runs.create(makeRun("r-mid", { admitted: "2026-12-01T01:00:00.000Z" }));
    st.runs.create(makeRun("r-new", { admitted: "2026-12-13T01:00:00.000Z" }));
  }
  assert.equal(mem.pack({ at: NOW }), 0);
  assert.equal(files.pack({ at: NOW }), 2);
  assert.deepEqual(mem.runs.list(), files.runs.list());

  const mOut = mem.prune({ keepDays: 30, at: NOW });
  const fOut = files.prune({ keepDays: 30, at: NOW });
  assert.equal(mOut.runs, fOut.runs);
  assert.deepEqual(mem.runs.list(), files.runs.list());
});
