// The line history readers over the activity projection (state/activity.mjs activitySource): the same output as the source
// fold, also after retention and rebuild, and a read-only fallback to the source fold. No port, no socket.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createLineReader, fsLineDeps } from "../server/line.ts";
import { checkManifest, PROJECTION_VERSION } from "../shared/line-history.mjs";
import { lineAt, lineBrief, lineEvents } from "../workflow/lib/engine/history.mjs";
import { deliveryStats } from "../workflow/lib/delivery-stats.mjs";
import { createRun, newRun, transition } from "../workflow/lib/engine/runs.mjs";
import { readActivity, updateActivity } from "../workflow/lib/engine/state/activity.mjs";
import { filesState, readOnlyState } from "../workflow/lib/engine/state/files.mjs";
import { writeJson } from "../workflow/lib/engine/store.mjs";

const cli = fileURLToPath(new URL("../bin/apm-flow.mjs", import.meta.url));

const T0 = Date.parse("2026-12-10T10:00:00Z");
const DAY = 1440;
const min = (n) => T0 + n * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const handle = { kind: "memory", agentId: "a" };

function walk(state, { run, role, issue = null, pr = null, steps }) {
  createRun(state, newRun({ run, role, issue, pr, provider: "claude", startedBy: { kind: "engine" } }, min(steps[0][1])), min(steps[0][1]));
  for (const [to, m, patch = {}] of steps.slice(1)) transition(state, run, to, { backend: handle, ...patch }, min(m));
}
const finish = (run, role, issue, pr, from, result, patch = {}) => ({
  run, role, issue, pr,
  steps: [["queued", from], ["starting", from], ["running", from + 1], ["ended", from + 5], ["reported", from + 6, { result }], ["recorded", from + 7, patch]],
});
// A terminal run that the engine has routed: it is not indexed, so prune may remove its record.
const routed = { routed: { at: "2026-12-10T10:00:00.000Z", next: "none", by: "engine" } };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-line-projection-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Issue 7 on the first kept days, an old run that retention expires, a run just before the first kept day, an empty event
// day, a legacy event file with a repeated line, and a live run.
function fixture(t) {
  const dir = temp(t);
  const state = filesState(dir);
  const old = -9 * DAY;
  // The old run is routed but bound to issue 5 (the binding keeps it through prune).
  walk(state, finish("old", "implementer", 5, 20, old, { status: "awaiting-approval" }, routed));
  state.bindings.set(5, { agent: { run: "old" } });
  state.events.append({ kind: "merged", pr: 20, issue: 5, title: "Five", sha: "old" }, min(old + 30));
  // Admitted on 2026-12-09, before the first kept day, terminal and routed with no binding. Its moves are on 12-09; a late
  // move, a quota wait and a resume are on 12-10 and survive.
  walk(state, finish("edge", "reviewer", 7, 30, -DAY, { status: "reviewed", findings: [{ file: "a", scenario: "s", suggestion: "x" }] }, routed));
  state.events.append({ kind: "run.suspended", run: "edge", pool: "claude" }, min(-DAY + 8));
  state.events.append({ kind: "run", run: "edge", from: "reported", to: "recorded", role: "reviewer", ref: { issue: 7, pr: 30 } }, min(6));
  state.events.append({ kind: "run.suspended", run: "edge", pool: "claude" }, min(7));
  state.events.append({ kind: "run.resumed", run: "edge", pool: "claude" }, min(8));
  walk(state, finish("p1", "planner", 7, null, 0, { status: "planned" }));
  walk(state, finish("i1", "implementer", 7, 30, 10, { status: "awaiting-approval" }));
  walk(state, finish("v1", "verifier", 7, 30, 20, { status: "fail" }));
  walk(state, { run: "i2", role: "implementer", issue: 7, pr: 30, steps: [["queued", 30], ["starting", 31], ["suspended", 33, { suspension: { pool: "claude" } }], ["running", 50]] });
  state.events.append({ kind: "run.suspended", run: "i2", pool: "claude" }, min(33));
  state.events.append({ kind: "run.resumed", run: "i2", pool: "claude" }, min(50));
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", base: "main", sha: "abc" }, min(70));
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", base: "main", sha: "abc" }, min(70));
  fs.mkdirSync(path.join(dir, "events"), { recursive: true });
  fs.writeFileSync(path.join(dir, "events", "2026-12-05.jsonl"), "");
  const first = fs.readFileSync(path.join(dir, "events", "2026-12-10.jsonl"), "utf8").split("\n")[0];
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${first}\n${JSON.stringify({ at: iso(min(5)), kind: "merged", pr: 31, issue: 8, title: "Eight", sha: "leg" })}\n`);
  assert.equal(updateActivity(dir), "published");
  return dir;
}

const withoutProjection = (t, dir) => {
  const copy = temp(t);
  fs.cpSync(dir, copy, { recursive: true });
  fs.rmSync(path.join(copy, "line", "activity.json"));
  return copy;
};

function outputs(source) {
  return {
    at: [-9 * DAY, -DAY, 0, 17, 40, 60, 90].map((m) => lineAt(source, iso(min(m)))),
    events: lineEvents(source, {}),
    since: lineEvents(source, { since: iso(min(30)) }),
    issue: lineEvents(source, { issue: 7 }),
    brief: [5, 7, 8].map((issue) => lineBrief(source, { issue })),
    range: source.range(),
    runs: source.runs().length,
  };
}

// Both paths over one state directory: the projection serves the first, the source fold the second.
function same(t, dir, { range = true } = {}) {
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState(withoutProjection(t, dir));
  assert.equal(folded.projection, false);
  const a = outputs(projected);
  const b = outputs(folded);
  if (!range) delete a.range, delete b.range;
  assert.deepEqual(a, b);
  return a;
}

const tree = (dir) => {
  const out = {};
  const walkDir = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walkDir(f);
      else out[path.relative(dir, f)] = fs.readFileSync(f, "utf8");
    }
  };
  walkDir(dir);
  return out;
};

test("the readers give the source fold's output from the projection, with a duplicate legacy line and an empty day", (t) => {
  const dir = fixture(t);
  const out = same(t, dir);
  assert.equal(out.range.from, "2026-12-01");
  assert.ok(out.events.events.length > 10);
});

test("the equality holds after daily retention and after a rebuild", (t) => {
  const dir = fixture(t);
  const before = same(t, dir);
  const state = filesState(dir);
  const removed = state.prune({ keepDays: 3, at: T0 });
  assert.ok(removed.events > 0, "the old day files go");
  assert.equal(updateActivity(dir), "published");
  const after = same(t, dir);
  assert.ok(after.events.events.length < before.events.events.length, "the expired events are gone from both paths");
  assert.equal(updateActivity(dir, { rebuild: true }), "published");
  assert.deepEqual(same(t, dir), after);
});

test("an old run whose move files expire, and a run just before the first kept day, read the same on both sides of the cutoff", (t) => {
  const dir = fixture(t);
  const state = filesState(dir);
  const recordOf = (run, day) => path.join(dir, "runs", day, `${run}.json`);
  // The first kept day is 2026-12-10. "edge" (admitted 12-09, routed, unbound) goes; "old" stays because it is bound.
  assert.equal(state.prune({ keepDays: 1, at: T0 }).runs, 1);
  assert.equal(fs.existsSync(recordOf("edge", "2026-12-09")), false);
  assert.equal(fs.existsSync(recordOf("old", "2026-12-01")), true);
  assert.deepEqual(fs.readdirSync(path.join(dir, "events")), ["2026-12-10.jsonl"]);
  assert.equal(updateActivity(dir), "published");
  const kept = same(t, dir);
  assert.ok(kept.brief.every((b) => typeof b.truncated === "boolean"));
  // The record is gone, its moves before the cutoff are gone, and its in-window quota events and late move stay.
  const projected = readOnlyState(dir);
  assert.deepEqual(projected.events({ run: "edge" }).map((e) => e.kind), ["run", "run.suspended", "run.resumed"]);
  assert.equal(projected.runs().some((r) => r.run === "edge"), false);
  assert.equal(projected.runs().some((r) => r.run === "old"), true);
  // Remove the binding and prune again: the old indexed run goes too, and both paths still agree.
  state.bindings.remove(5);
  assert.equal(state.prune({ keepDays: 1, at: T0 }).runs, 1);
  assert.equal(fs.existsSync(recordOf("old", "2026-12-01")), false);
  assert.equal(updateActivity(dir), "published");
  const after = same(t, dir);
  assert.equal(readOnlyState(dir).runs().some((r) => r.run === "old"), false);
  assert.ok(after.runs < kept.runs);
});

test("a run admitted on the first kept day's first second stays, one a second earlier goes, and both paths agree", (t) => {
  const dir = temp(t);
  const state = filesState(dir);
  const first = -600; // 2026-12-10T00:00:00Z
  walk(state, finish("pre", "implementer", 11, 41, first - 1, { status: "awaiting-approval" }, routed));
  walk(state, finish("bnd", "implementer", 12, 42, first, { status: "awaiting-approval" }, routed));
  state.events.append({ kind: "merged", pr: 41, issue: 11, title: "Pre" }, min(first));
  state.events.append({ kind: "merged", pr: 42, issue: 12, title: "Bound" }, min(first));
  assert.equal(state.prune({ keepDays: 1, at: T0 }).runs, 1);
  assert.equal(updateActivity(dir), "published");
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState(withoutProjection(t, dir));
  assert.deepEqual(projected.runs().map((r) => r.run), ["bnd"]);
  assert.deepEqual(folded.runs().map((r) => [r.run, r.times.admitted]), projected.runs().map((r) => [r.run, r.times.admitted]));
  assert.deepEqual(projected.range(), folded.range());
  assert.equal(projected.range().from, "2026-12-10");
  for (const issue of [11, 12]) {
    assert.deepEqual(lineBrief(projected, { issue }), lineBrief(folded, { issue }));
    assert.deepEqual(lineEvents(projected, { issue }), lineEvents(folded, { issue }));
  }
  assert.deepEqual(lineAt(projected, iso(min(0))), lineAt(folded, iso(min(0))));
});

// A zero-reviewer plan is a skip on the line and in the brief; a missing plan and a plan that names reviewers are
// not. Issue 11 skips on a retained legacy record (no reason on the event); issue 12 on a new event reason with no
// record at all; issue 13 has the `no plan` fallback; issue 14 names reviewers; issue 15 skips on PR 44 and then moves
// to PR 45, which names a reviewer.
test("a recorded zero-reviewer plan marks the review station skipped from its time, on both read paths", (t) => {
  const dir = temp(t);
  const state = filesState(dir);
  const H = "a".repeat(40);
  const impl = (issue, pr, from) => {
    walk(state, finish(`p${issue}`, "planner", issue, null, 0, { status: "planned" }));
    walk(state, finish(`i${issue}`, "implementer", issue, pr, from, { status: "awaiting-approval" }));
  };
  fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
  const record = (pr, issue, planned, why) => writeJson(path.join(dir, "reviews", `pr-${pr}.json`),
    { v: 1, pr, issue, h0: H, at: iso(min(15)), planned, why, sent: planned === 0, released: null, slots: [] });
  impl(11, 40, 10);
  state.events.append({ kind: "review.planned", pr: 40, issue: 11, head: H, reviewers: 0 }, min(15));
  record(40, 11, 0, "implementer self-review is enough");
  impl(12, 41, 10);
  state.events.append({ kind: "review.planned", pr: 41, issue: 12, head: H, reviewers: 0, reason: "docs-only change" }, min(25));
  impl(13, 42, 10);
  state.events.append({ kind: "review.planned", pr: 42, issue: 13, head: H, reviewers: 0 }, min(15));
  record(42, 13, 0, "no plan");
  impl(14, 43, 10);
  state.events.append({ kind: "review.planned", pr: 43, issue: 14, head: H, reviewers: 2 }, min(15));
  record(43, 14, 2, "two areas");
  walk(state, finish("p15", "planner", 15, null, 0, { status: "planned" }));
  walk(state, finish("i15a", "implementer", 15, 44, 10, { status: "awaiting-approval" }));
  walk(state, finish("i15b", "implementer", 15, 45, 30, { status: "awaiting-approval" }));
  state.events.append({ kind: "review.planned", pr: 44, issue: 15, head: H, reviewers: 0, reason: "one-file change" }, min(12));
  state.events.append({ kind: "review.planned", pr: 45, issue: 15, head: H, reviewers: 1 }, min(32));
  record(45, 15, 1, "one area");
  assert.equal(updateActivity(dir), "published");

  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState(withoutProjection(t, dir));
  assert.equal(folded.projection, false);
  // Both paths agree, although the projection drops the event's reviewer count: the fold never reads it.
  for (const issue of [11, 12, 13, 14, 15]) {
    assert.deepEqual(lineBrief(projected, { issue }), lineBrief(folded, { issue }), `brief ${issue}`);
  }
  for (const m of [14, 16, 26, 40]) {
    assert.deepEqual(lineAt(projected, iso(min(m))), lineAt(folded, iso(min(m))), `line at ${m}`);
  }

  const at = (issue, m) => lineAt(projected, iso(min(m))).crates.find((c) => c.issue === issue);
  assert.deepEqual(lineAt(projected, iso(min(20))).stations.map((s) => s.station), ["plan", "implement", "review", "verify", "approval", "merge"]);
  // The mark first shows at the recorded time, with the plan's reason.
  assert.ok(!("reviewSkip" in at(11, 14)), "an earlier frame is free of the later skip");
  assert.deepEqual(at(11, 16).reviewSkip, { pr: 40, at: min(15), reason: "implementer self-review is enough" });
  assert.equal(at(11, 16).station, "review", "after implement the crate waits at review");
  assert.deepEqual(at(12, 30).reviewSkip, { pr: 41, at: min(25), reason: "docs-only change" });
  // A missing plan and a plan that names reviewers leave no mark and no brief entry.
  for (const issue of [13, 14]) {
    assert.ok(!("reviewSkip" in at(issue, 30)), `issue ${issue} stays unknown`);
    assert.ok(!lineBrief(projected, { issue }).entries.some((e) => e.kind === "review.skip"), `brief ${issue}`);
  }
  // A skip on an earlier PR does not mark a later PR.
  assert.deepEqual(at(15, 20).reviewSkip, { pr: 44, at: min(12), reason: "one-file change" });
  assert.ok(!("reviewSkip" in at(15, 40)));

  const brief = (issue) => lineBrief(projected, { issue }).entries.filter((e) => e.kind === "review.skip");
  assert.deepEqual(brief(11), [{ at: iso(min(15)), sinceMs: 5 * 60_000, round: 1, issue: 11, kind: "review.skip", pr: 40, text: "Review skipped: implementer self-review is enough" }]);
  assert.deepEqual(brief(12).map((e) => [e.pr, e.at, e.text]), [[41, iso(min(25)), "Review skipped: docs-only change"]]);
  // One entry for the original PR, even after the item moves on.
  assert.deepEqual(brief(15).map((e) => e.pr), [44]);
});

test("equal timestamps keep the source order", (t) => {
  const dir = temp(t);
  const state = filesState(dir);
  for (let i = 0; i < 3; i += 1) state.events.append({ kind: "merged", pr: 40 + i, issue: 9, title: `T${i}` }, min(1));
  state.events.append({ kind: "merged", pr: 50, issue: 9, title: "late" }, min(DAY));
  updateActivity(dir);
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState(withoutProjection(t, dir));
  assert.deepEqual(projected.events({}), folded.events({}));
  assert.deepEqual(projected.events({ since: min(DAY) }), folded.events({ since: min(DAY) }));
  assert.deepEqual(projected.events({ kind: "merged", run: null }), folded.events({ kind: "merged", run: null }));
  assert.deepEqual(projected.range(), folded.range());
});

test("an empty history reads the same on both paths", (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, "events"));
  assert.equal(updateActivity(dir), "published");
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState(withoutProjection(t, dir));
  assert.deepEqual(projected.range(), folded.range());
  assert.equal(projected.range().from, null);
  assert.deepEqual(projected.events({}), []);
  assert.deepEqual(projected.runs(), []);
});

test("the range starts at the earliest event day file, empty days included, or at the earliest record day", (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, "events"));
  fs.writeFileSync(path.join(dir, "events", "2026-11-01.jsonl"), "");
  fs.mkdirSync(path.join(dir, "runs", "2026-10-20"), { recursive: true });
  // A record of another version still counts for the range, and not for runs().
  fs.writeFileSync(path.join(dir, "runs", "2026-10-20", "x.json"), JSON.stringify({ v: 1, run: "x", times: { admitted: "2026-10-20T01:00:00Z" } }));
  fs.writeFileSync(path.join(dir, "runs", "active.json"), "{}");
  updateActivity(dir);
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  assert.equal(projected.range().from, "2026-10-20");
  assert.equal(projected.range().to, new Date().toISOString().slice(0, 10));
  assert.deepEqual(projected.runs(), []);
  assert.deepEqual(projected.range(), readOnlyState(withoutProjection(t, dir)).range());
  fs.rmSync(path.join(dir, "runs", "2026-10-20"), { recursive: true });
  updateActivity(dir);
  assert.equal(readOnlyState(dir).range().from, "2026-11-01");
});

// Each case spoils the projection; the readers then fold the source and leave the directory as it was.
const spoil = {
  "a missing file": (dir) => fs.rmSync(path.join(dir, "line", "activity.json")),
  "a missing shard": (dir) => {
    const shards = path.join(dir, "line", "shards");
    const [first] = fs.readdirSync(shards);
    fs.rmSync(path.join(shards, first));
  },
  "a bad checksum": (dir) => {
    const file = path.join(dir, "line", "activity.json");
    const cache = JSON.parse(fs.readFileSync(file, "utf8"));
    cache.checksum = "0".repeat(64);
    fs.writeFileSync(file, JSON.stringify(cache));
  },
  "an older v2 version": (dir) => fs.writeFileSync(path.join(dir, "line", "activity.json"), JSON.stringify({ meta: { v: 2, files: [] }, runs: [], events: [], checksum: "0".repeat(64) })),
  "a newer version": (dir) => fs.writeFileSync(path.join(dir, "line", "activity.json"), JSON.stringify({ meta: { v: PROJECTION_VERSION + 1 } })),
  "a source append after publication": (dir) => fs.appendFileSync(path.join(dir, "events", "2026-12-10.jsonl"), `${JSON.stringify({ at: iso(min(80)), kind: "merged", pr: 99, issue: 9 })}\n`),
  "a new source file after publication": (dir) => fs.writeFileSync(path.join(dir, "events", "2026-12-11.jsonl"), ""),
};
for (const [name, change] of Object.entries(spoil)) {
  test(`with ${name} the readers fold the source and write nothing`, (t) => {
    const dir = fixture(t);
    change(dir);
    const before = tree(dir);
    const source = readOnlyState(dir);
    assert.equal(source.projection, false);
    const out = outputs(source);
    assert.ok(out.events.events.length > 0);
    assert.deepEqual(tree(dir), before);
  });
}

test("with an unsupported inventory the readers fold the source and write nothing", (t) => {
  const dir = fixture(t);
  const real = fs.statSync;
  t.mock.method(fs, "statSync", (file, options) => {
    const stat = real(file, options);
    if (options?.bigint && stat.isFile()) return { isFile: () => true, dev: stat.dev, ino: 0n, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
    return stat;
  });
  const before = tree(dir);
  const source = readOnlyState(dir);
  assert.equal(source.projection, false);
  assert.ok(outputs(source).events.events.length > 0);
  assert.deepEqual(tree(dir), before);
});

test("hold, supervisor, permission and merge events read the same on both paths", (t) => {
  const dir = temp(t);
  const s = filesState(dir);
  walk(s, finish("ic", "implementer", 9, 60, 0, { status: "awaiting-approval" }));
  walk(s, finish("vp", "verifier", null, 60, 10, { status: "pass" }));
  s.events.append({ kind: "supervisor.allow", role: "verifier", for: "1h", by: "sup" }, min(12));
  s.events.append({ type: "runtime.add", entry: { id: "h1", kind: "hold", issue: 9, reason: "wait" } }, min(30));
  s.events.append({ type: "runtime.remove", id: "h1", kind: "hold", by: "al" }, min(31));
  s.events.append({ kind: "supervisor.escalate", key: "k", eventKind: "stall", ref: { pr: 60 }, reason: "busy" }, min(32));
  s.events.append({ kind: "merged", pr: 60, issue: 9 }, min(40));
  s.events.append({ kind: "issue.cleaned", issue: 9 }, min(45));
  updateActivity(dir);
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState(withoutProjection(t, dir));
  assert.deepEqual(lineBrief(projected, { issue: 9 }), lineBrief(folded, { issue: 9 }));
  assert.deepEqual(lineEvents(projected, {}), lineEvents(folded, {}));
  assert.deepEqual(lineAt(projected, iso(min(31))), lineAt(folded, iso(min(31))));
});

test("a run record in a day folder and a claimed copy keep the newer one, and the findings stay a countable array", (t) => {
  const dir = temp(t);
  const rec = (updated, findings) => JSON.stringify({ v: 2, run: "d", role: "reviewer", state: "recorded", routed: true, times: { admitted: "2026-12-10T01:00:00Z", updated }, result: { status: "reviewed", findings } });
  fs.mkdirSync(path.join(dir, "runs", "2026-12-10"), { recursive: true });
  fs.mkdirSync(path.join(dir, "runs", "_migrating"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", "2026-12-10", "d.json"), rec("2026-12-10T02:00:00Z", []));
  fs.writeFileSync(path.join(dir, "runs", "_migrating", "d.json"), rec("2026-12-10T03:00:00Z", [{ file: "a" }, { file: "b" }]));
  fs.writeFileSync(path.join(dir, "runs", "active.json"), "{}");
  updateActivity(dir);
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const [run] = projected.runs();
  assert.equal(run.times.updated, "2026-12-10T03:00:00Z");
  assert.equal(run.result.findings.length, 2);
  assert.deepEqual(projected.runs().map((r) => r.times.updated), readOnlyState(withoutProjection(t, dir)).runs().map((r) => r.times.updated));
});

test("v3 sharded equivalence: lineAt, lineBrief, engine line and rebuild-line match the source fold on CLI and board paths", async (t) => {
  const repo = temp(t);
  const home = temp(t);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo }).status, 0);
  const slug = `local-${path.basename(repo)}`;
  const dir = path.join(home, "apm", slug);
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, XDG_STATE_HOME: home };
  const runCli = (...args) => {
    const res = spawnSync(process.execPath, [cli, ...args], { cwd: repo, env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };

  // Multi-day history with run archives, legacy events, duplicate lines, and flat + _migrating runs.
  const state = filesState(dir);
  walk(state, finish("p1", "planner", 7, null, -2 * DAY, { status: "planned" }, routed));
  walk(state, finish("i1", "implementer", 7, 30, -DAY, { status: "awaiting-approval" }, routed));
  walk(state, finish("v1", "verifier", 7, 30, 0, { status: "pass" }));
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", sha: "abc" }, min(20));
  // Pack older runs into runs/archive/<day>.json.
  assert.ok(state.pack({ at: min(60) }) >= 1, "at least one run archived");
  // Add legacy events (with duplicate line) and legacy flat + _migrating runs.
  const firstEvent = fs.readFileSync(path.join(dir, "events", "2026-12-10.jsonl"), "utf8").split("\n")[0];
  fs.writeFileSync(path.join(dir, "events.1.jsonl"), `${firstEvent}\n${JSON.stringify({ at: iso(min(5)), kind: "merged", pr: 31, issue: 8, title: "Eight", sha: "e1" })}\n`);
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${firstEvent}\n`);
  fs.mkdirSync(path.join(dir, "runs", "_migrating"), { recursive: true });
  fs.writeFileSync(path.join(dir, "runs", "flat.json"), JSON.stringify({ v: 2, run: "flat", role: "planner", state: "recorded", ref: { issue: 8, pr: null }, times: { admitted: iso(min(1)), updated: iso(min(2)) }, result: { status: "planned" } }));
  fs.writeFileSync(path.join(dir, "runs", "_migrating", "flat.json"), JSON.stringify({ v: 2, run: "flat", role: "planner", state: "recorded", ref: { issue: 8, pr: null }, times: { admitted: iso(min(1)), updated: iso(min(3)) }, result: { status: "planned" } }));

  // Build via `engine rebuild-line`.
  runCli("engine", "rebuild-line");
  const read = readActivity(dir);
  assert.equal(read.status, "valid");
  assert.ok(read.manifest.meta.shards.length >= 3, "multiple day shards plus current shard");

  const atIso = iso(min(60));
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  const folded = readOnlyState(withoutProjection(t, dir));
  assert.equal(folded.projection, false);

  // Direct API equivalence.
  assert.deepEqual(lineAt(projected, atIso), lineAt(folded, atIso));
  for (const issue of [7, 8]) assert.deepEqual(lineBrief(projected, { issue }), lineBrief(folded, { issue }));

  // CLI `engine line` equivalence.
  const cliAt = JSON.parse(runCli("engine", "line", "--at", atIso));
  assert.deepEqual(cliAt, JSON.parse(JSON.stringify(lineAt(folded, atIso))));
  for (const issue of [7, 8]) {
    const cliBrief = JSON.parse(runCli("engine", "line", "--brief", "--issue", String(issue)));
    assert.deepEqual(cliBrief, JSON.parse(JSON.stringify(lineBrief(folded, { issue }))));
  }

  // Board reader equivalence (no CLI fallback).
  const cliCalls = [];
  const deps = {
    ...fsLineDeps(async (_r, args) => { cliCalls.push(args); throw new Error("unexpected CLI call"); }, () => {}, path.join(home, "apm")),
    stateDir: () => dir,
    now: () => min(60),
  };
  const board = createLineReader(deps);
  assert.deepEqual(JSON.parse(JSON.stringify(await board.lineAt("local/repo"))), JSON.parse(JSON.stringify(lineAt(folded, atIso))));
  for (const issue of [7, 8]) {
    assert.deepEqual(JSON.parse(JSON.stringify(await board.lineBrief("local/repo", issue))), JSON.parse(JSON.stringify(lineBrief(folded, { issue }))));
  }
  assert.deepEqual(cliCalls, []);
});

test("byRoleModel outcome figures are the same from the source records and from the projection", (t) => {
  const dir = temp(t);
  const day = path.join(dir, "runs", "2026-12-10");
  fs.mkdirSync(day, { recursive: true });
  const rec = (run, role, extra) => ({ v: 2, run, role, provider: "claude", model: "opus", state: "recorded", routed: true, ref: { issue: 1, pr: 1 }, times: { admitted: "2026-12-10T01:00:00Z", started: "2026-12-10T01:00:00Z", updated: "2026-12-10T02:00:00Z" }, ...extra });
  const out = (status) => ({ id: `x:${status}`, status, reason: status === "rejected" ? "private reason" : null });
  const records = [
    rec("a", "reviewer", { result: { status: "reviewed", findings: [{}, {}, {}] }, findingOutcomes: [out("fixed"), out("rejected"), out("open")] }),
    rec("b", "reviewer", { result: { status: "reviewed", findings: [{}, {}] } }),
    rec("c", "reviewer", { result: { status: "reviewed", findings: [] }, findingOutcomes: [] }),
    rec("d", "verifier", { result: { status: "fail" }, blocking: 2, findingOutcomes: [out("fixed"), out("fixed")] }),
    rec("e", "verifier", { result: { status: "fail" }, blocking: 3 }),
  ];
  for (const r of records) fs.writeFileSync(path.join(day, `${r.run}.json`), JSON.stringify(r));
  fs.writeFileSync(path.join(dir, "runs", "active.json"), "{}");
  updateActivity(dir);
  const projected = readOnlyState(dir);
  assert.equal(projected.projection, true);
  assert.equal(JSON.stringify(projected.runs()).includes("private reason"), false);
  const win = { since: Date.parse("2026-12-09T00:00:00Z"), until: Date.parse("2026-12-11T00:00:00Z") };
  const figures = (state) => deliveryStats(state.runs(), [], win).byRoleModel.map(({ role, outcomes, acceptedRate }) => ({ role, outcomes, acceptedRate }));
  const fromProjection = figures(projected);
  assert.deepEqual(fromProjection, figures(readOnlyState(withoutProjection(t, dir))));
  assert.deepEqual(fromProjection, [
    { role: "reviewer", outcomes: { fixed: 1, rejected: 1, open: 1, unknown: 2 }, acceptedRate: { rate: 0.5, n: 2 } },
    { role: "verifier", outcomes: { fixed: 2, rejected: 0, open: 0, unknown: 3 }, acceptedRate: { rate: 1, n: 2 } },
  ]);
});

test("checkManifest accepts an entry with a valid shard index or none, and refuses a malformed index", (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, "events"), { recursive: true });
  fs.writeFileSync(path.join(dir, "events", "2026-12-10.jsonl"), `${JSON.stringify({ at: iso(T0), kind: "supervisor.mode", mode: "x", issue: 7, run: "r" })}\n`);
  assert.equal(updateActivity(dir), "published");
  const manifest = readActivity(dir).manifest;
  const [entry] = manifest.meta.shards;
  assert.deepEqual(Object.keys(entry.index).sort(), ["issues", "latest", "links", "open", "prs", "runs", "supervisor"]);
  assert.deepEqual(entry.index.issues, [7]);
  assert.equal(entry.index.latest, T0);
  const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
  const check = (change) => {
    const copy = JSON.parse(JSON.stringify(manifest));
    change(copy.meta.shards[0]);
    copy.checksum = sha(JSON.stringify({ meta: copy.meta }));
    return checkManifest(copy, sha);
  };
  assert.equal(checkManifest(manifest, sha), "valid");
  assert.equal(check((e) => delete e.index), "valid", "an entry from before the index");
  for (const [name, change] of Object.entries({
    "not an object": (e) => { e.index = []; },
    "issues not a list": (e) => { e.index.issues = "7"; },
    "an object among the runs": (e) => { e.index.runs.push({}); },
    "latest not a number": (e) => { e.index.latest = "now"; },
    "a link without a PR": (e) => { e.index.links = [{ path: "events/2026-12-10.jsonl", issue: 1 }]; },
    "a link with a path outside the projection": (e) => { e.index.links = [{ path: "../x", pr: 1, issue: 1 }]; },
    "a supervisor kind that does not exist": (e) => { e.index.supervisor = { other: { t: 1, digest: "0".repeat(64) } }; },
    "a supervisor digest that is not a hash": (e) => { e.index.supervisor = { mode: { t: 1, digest: "x" } }; },
  })) assert.equal(check(change), "invalid", name);
});
