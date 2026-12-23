// A run that is over leaves no outbox, and a backup only while it is the sole copy (workflow/lib/engine/leftovers.mjs).
// The daily retention drops old backups and quota rejections long past their retry time. Temporary folders only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { backupDir } from "../workflow/lib/engine/backups.mjs";
import { outboxDir } from "../workflow/lib/engine/delivery.mjs";
import { pruneRunLeftovers } from "../workflow/lib/engine/leftovers.mjs";
import { createRun, readRun, newRun } from "../workflow/lib/engine/runs.mjs";
import { filesState, retention } from "../workflow/lib/engine/state/index.mjs";

const NOW = Date.parse("2026-12-14T10:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-leftovers-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, "state");
  const root = path.join(tmp, "root");
  fs.mkdirSync(dir);
  fs.mkdirSync(root);
  execFileSync("git", ["init", "--quiet", "-b", "main", root]);
  return { tmp, dir, root, engine: { dir, config: { root }, now: () => NOW } };
}

// A run record with an outbox folder (and, with `backup`, a backup folder) in `cwd`.
function makeRun(dir, cwd, run, fields, backup = null) {
  createRun(dir, { ...newRun({ run, role: "implementer", issue: 12 }, NOW), cwd, ...fields }, NOW);
  fs.mkdirSync(outboxDir(cwd, run), { recursive: true });
  fs.writeFileSync(path.join(outboxDir(cwd, run), "report.md"), "report");
  if (backup) {
    fs.mkdirSync(path.join(backupDir(cwd, run), path.dirname(backup.rel)), { recursive: true });
    fs.writeFileSync(path.join(backupDir(cwd, run), backup.rel), backup.saved);
    fs.mkdirSync(path.dirname(path.join(cwd, backup.rel)), { recursive: true });
    if (backup.current != null) fs.writeFileSync(path.join(cwd, backup.rel), backup.current);
  }
}

test("leftovers: the outbox of a cancelled, failed, no_report or lost run is removed; a revivable or open run keeps it (#1668 AC-1)", (t) => {
  const { tmp, dir, engine } = setup(t);
  const cwd = path.join(tmp, "wt");
  const handle = { kind: "memory", agentId: "a1" };
  const ended = { ended: new Date(NOW - 60_000).toISOString() };
  const specs = {
    cancelled: { state: "cancelled" }, failed: { state: "failed", times: ended }, noreport: { state: "no_report", times: ended }, lost: { state: "lost" },
    revivable: { state: "no_report", backend: handle, times: ended }, running: { state: "running", backend: handle }, reported: { state: "reported" },
  };
  for (const [run, fields] of Object.entries(specs)) makeRun(dir, cwd, run, fields);
  const swept = pruneRunLeftovers(engine).sort();
  assert.deepEqual(swept, ["cancelled", "failed", "lost", "noreport"]);
  for (const run of swept) assert.ok(!fs.existsSync(outboxDir(cwd, run)), `${run}: outbox removed`);
  for (const run of ["revivable", "running", "reported"]) assert.ok(fs.existsSync(outboxDir(cwd, run)), `${run}: outbox kept`);
  assert.ok(readRun(dir, "failed").leftovers, "the sweep is marked");
  assert.deepEqual(pruneRunLeftovers(engine), [], "swept once");
});

test("leftovers: a run that ended more than 2 days ago is not read or rewritten (#1668 review)", (t) => {
  const { tmp, dir, engine } = setup(t);
  const cwd = path.join(tmp, "wt");
  makeRun(dir, cwd, "old", { state: "cancelled", times: { ended: new Date(NOW - 5 * DAY).toISOString() } });
  const before = readRun(dir, "old");
  assert.deepEqual(pruneRunLeftovers(engine), []);
  assert.deepEqual(readRun(dir, "old"), before, "the record is not rewritten");
  assert.ok(fs.existsSync(outboxDir(cwd, "old")));
});

test("leftovers: the backup goes only when every file equals the worktree file (#1668 AC-2)", (t) => {
  const { tmp, dir, engine } = setup(t);
  const state = { state: "cancelled" };
  const wt = (name) => path.join(tmp, name);
  makeRun(dir, wt("same"), "same", state, { rel: ".claude/settings.json", saved: "mine", current: "mine" });
  makeRun(dir, wt("differs"), "differs", state, { rel: ".claude/settings.json", saved: "mine", current: "replaced" });
  makeRun(dir, wt("missing"), "missing", state, { rel: "rules/a.md", saved: "mine", current: null });
  pruneRunLeftovers(engine);
  assert.ok(!fs.existsSync(backupDir(wt("same"), "same")));
  assert.ok(fs.existsSync(backupDir(wt("differs"), "differs")), "a different file keeps the only copy");
  assert.ok(fs.existsSync(backupDir(wt("missing"), "missing")), "a missing file keeps the only copy");
});

test("retention: a backup older than state.keepDays goes, a newer one stays (#1668 AC-3)", (t) => {
  const { tmp, root, engine } = setup(t);
  const wt = path.join(tmp, "wt");
  execFileSync("git", ["-C", root, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "--quiet", "--allow-empty", "-m", "x"]);
  execFileSync("git", ["-C", root, "worktree", "add", "--quiet", "-b", "side", wt]);
  for (const [place, name, ageDays] of [[root, "old", 40], [wt, "older", 31], [wt, "new", 5]]) {
    const dir = backupDir(place, name);
    fs.mkdirSync(dir, { recursive: true });
    const at = new Date(NOW - ageDays * DAY);
    fs.utimesSync(dir, at, at);
  }
  engine.config.state = { keepDays: 30 };
  engine.state = filesState(engine.dir, { now: () => NOW });
  retention(engine, NOW);
  assert.ok(!fs.existsSync(backupDir(root, "old")) && !fs.existsSync(backupDir(wt, "older")));
  assert.ok(fs.existsSync(backupDir(wt, "new")));
  assert.equal(engine.state.doc("retention").get(null).backups, 2);
});

test("retention: a quota rejection more than 24 h past its retry time goes; an active or recent one stays (#1668 AC-4)", (t) => {
  const { engine } = setup(t);
  engine.state = filesState(engine.dir, { now: () => NOW });
  engine.config.root = null;
  engine.state.doc("quota-rejections").set({
    "claude:old": { retryAt: NOW - 25 * HOUR }, "claude:recent": { retryAt: NOW - 2 * HOUR }, "claude:active": { retryAt: NOW + HOUR },
  });
  retention(engine, NOW);
  assert.deepEqual(Object.keys(engine.state.doc("quota-rejections").get({})).sort(), ["claude:active", "claude:recent"]);
  assert.equal(engine.state.doc("retention").get(null).quotaRejections, 1);
});
