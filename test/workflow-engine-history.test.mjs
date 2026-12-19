// The line history (engine/history.mjs): lineAt and lineEvents over memoryState and fixture files. No port, no socket.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handBacks } from "../client/agents-line.ts";
import { lineAt, lineEvents } from "../workflow/lib/engine/history.mjs";
import { createRun, newRun, transition } from "../workflow/lib/engine/runs.mjs";
import { recordClosed } from "../workflow/lib/engine/snapshot.mjs";
import { readOnlyState } from "../workflow/lib/engine/state/files.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";
import { engineRead } from "../workflow/lib/engine/reads.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const T0 = Date.parse("2026-12-10T10:00:00Z");
const min = (n) => T0 + n * 60_000;
const handle = { kind: "memory", agentId: "a" };

// One run walked through its states: steps are [state, minute, patch].
function walk(state, { run, role, issue = null, pr = null, provider = "claude", steps }) {
  createRun(state, newRun({ run, role, issue, pr, provider, startedBy: { kind: "engine" } }, min(steps[0][1])), min(steps[0][1]));
  for (const [to, m, patch = {}] of steps.slice(1)) transition(state, run, to, { backend: handle, ...patch }, min(m));
}
const finish = (run, role, issue, pr, from, result) => ({
  run, role, issue, pr,
  steps: [["queued", from], ["starting", from], ["running", from + 1], ["ended", from + 5], ["reported", from + 6, { result }], ["recorded", from + 7]],
});

// Issue 7: planned, implemented (PR 30), the verifier fails it, a second implementer run waits for quota and resumes,
// the verifier passes it, PR 30 merges.
function history() {
  const state = memoryState();
  walk(state, finish("p1", "planner", 7, null, 0, { status: "planned" }));
  walk(state, finish("i1", "implementer", 7, 30, 10, { status: "awaiting-approval" }));
  walk(state, finish("v1", "verifier", 7, 30, 20, { status: "fail" }));
  walk(state, { run: "i2", role: "implementer", issue: 7, pr: 30, steps: [["queued", 30], ["starting", 31], ["suspended", 33, { suspension: { pool: "claude" } }], ["running", 50], ["ended", 55], ["reported", 56, { result: { status: "awaiting-approval" } }], ["recorded", 57]] });
  state.events.append({ kind: "run.suspended", run: "i2", pool: "claude" }, min(33));
  state.events.append({ kind: "run.resumed", run: "i2", pool: "claude" }, min(50));
  walk(state, finish("v2", "verifier", 7, 30, 60, { status: "pass" }));
  walk(state, finish("r0", "reviewer", 7, 30, 62, { status: "reviewed", findings: [] }));
  state.events.append({ kind: "merged", pr: 30, issue: 7, title: "Seven", base: "main", sha: "abc" }, min(70));
  // A reviewer on another item reports findings.
  walk(state, finish("r1", "reviewer", 8, 31, 5, { status: "reviewed", findings: [{ file: "a", scenario: "s", suggestion: "x" }] }));
  return state;
}

const stationsOf = (line, issue) => line.crates.find((c) => c.issue === issue);

test("lineAt: a verifier fail followed by a new implementer run is a verify to implement hand-back", () => {
  const state = history();
  const line = lineAt(state, iso(min(40)));
  const crate = stationsOf(line, 7);
  assert.equal(crate.station, "implement");
  assert.deepEqual(crate.trail.map((s) => [s.station, s.outcome]), [["plan", "done"], ["implement", "done"], ["verify", "fail"]]);
  assert.deepEqual(handBacks(crate), [{ from: "verify", to: "implement" }]);
  assert.equal(crate.title, "#7");
});

test("lineAt: the trail holds only the stamps at or before t; before the work it is empty", () => {
  const state = history();
  assert.deepEqual(stationsOf(lineAt(state, iso(min(17))), 7).trail.map((s) => s.station), ["plan", "implement"]);
  assert.equal(stationsOf(lineAt(state, iso(min(17))), 7).station, "verify");
  assert.equal(stationsOf(lineAt(state, iso(min(-5))), 7), undefined);
});

test("lineAt: a quota wait shows the run paused and the station and engine as Quota wait, then running again", () => {
  const state = history();
  const during = lineAt(state, iso(min(40)));
  assert.equal(stationsOf(during, 7).paused, true);
  assert.equal(during.stations.find((s) => s.station === "implement").word, "Quota wait");
  assert.equal(during.engine.word, "Quota wait");
  const after = lineAt(state, iso(min(52)));
  assert.equal(stationsOf(after, 7).paused, undefined);
  assert.equal(after.stations.find((s) => s.station === "implement").word, "Running");
});

test("lineAt: a merge moves the crate to shipped and counts it; a reviewer finding is a fail stamp", () => {
  const state = history();
  const before = lineAt(state, iso(min(69)));
  assert.equal(before.shipped, 0);
  assert.equal(stationsOf(before, 7).station, "merge");
  assert.equal(stationsOf(before, 7).waitsOnYou, true);
  const after = lineAt(state, iso(min(71)));
  assert.equal(after.shipped, 1);
  assert.equal(stationsOf(after, 7).station, "shipped");
  assert.equal(stationsOf(after, 7).title, "Seven");
  assert.equal(stationsOf(after, 7).trail.at(-1).outcome, "done");
  // Issue 8 (a reviewer run): the finding is a fail stamp, so the crate goes back to implement.
  assert.deepEqual(stationsOf(after, 8).trail.map((s) => [s.station, s.outcome]), [["review", "fail"]]);
  assert.equal(stationsOf(after, 8).station, "implement");
});

test("where a crate waits: reviewers before the verifier, a fail of any reviewer of the round wins, only hand-on reports stamp", () => {
  const state = memoryState();
  // Issue 9: two parallel reviewers; A starts first and reports a finding late, B starts second and reports clean early.
  walk(state, finish("a9", "implementer", 9, 41, 0, { status: "awaiting-approval" }));
  walk(state, { run: "ra", role: "reviewer", issue: 9, pr: 41, steps: [["queued", 10], ["starting", 10], ["running", 11], ["ended", 29], ["reported", 30, { result: { status: "reviewed", findings: [{ file: "a", scenario: "s", suggestion: "x" }] } }], ["recorded", 31]] });
  walk(state, { run: "rb", role: "reviewer", issue: 9, pr: 41, steps: [["queued", 12], ["starting", 12], ["running", 13], ["ended", 19], ["reported", 20, { result: { status: "reviewed", findings: [] } }], ["recorded", 21]] });
  const nine = (m) => stationsOf(lineAt(state, iso(min(m))), 9);
  assert.equal(nine(25).station, "review", "reviewer A still works, though B reported clean");
  assert.equal(nine(25).agents.length, 1);
  // Issue 11: one clean reviewer. The verifier is next, so the crate waits at verify, not for the approval.
  walk(state, finish("a11", "implementer", 11, 43, 0, { status: "awaiting-approval" }));
  walk(state, finish("r11", "reviewer", 11, 43, 10, { status: "reviewed", findings: [] }));
  const eleven = stationsOf(lineAt(state, iso(min(30))), 11);
  assert.equal(eleven.station, "verify");
  assert.equal(eleven.waitsOnYou, undefined);
  assert.equal(nine(35).station, "implement", "the other reviewer's finding sends it back");
  assert.deepEqual(nine(35).trail.map((s) => [s.station, s.outcome]), [["implement", "done"], ["review", "done"], ["review", "fail"]]);
  // Issue 10: needs-user and failed reports hand nothing on: no stamp, the crate stays at its station.
  walk(state, finish("a10", "implementer", 10, 42, 0, { status: "needs-user" }));
  walk(state, finish("v10", "verifier", 10, 42, 10, { status: "failed" }));
  const ten = stationsOf(lineAt(state, iso(min(40))), 10);
  assert.deepEqual(ten.trail, []);
  assert.equal(ten.station, "verify");
  assert.equal(lineEvents(state, { issue: 10 }).events.some((e) => e.kind === "verdict"), false);
});

test("a run whose start is in the legacy event file and whose end is in a day file ends at its end", (t) => {
  const dir = fixtureDir(t);
  const ev = (m, e) => JSON.stringify({ at: iso(min(m)), ...e });
  const ref = { issue: 7, pr: null };
  fs.appendFileSync(path.join(dir, "events", "2026-12-10.jsonl"), `${ev(9, { kind: "run", run: "i1", from: "running", to: "ended", role: "implementer", ref })}\n`);
  const live = lineAt(readOnlyState(dir), iso(min(20)));
  assert.deepEqual(live.crates[0].agents, [], "the ended run is no robot");
  assert.equal(live.engine.word, "Idle");
});

test("lineEvents: the events come back in time order, with each filter", () => {
  const state = history();
  const all = lineEvents(state, {});
  const times = all.events.map((e) => Date.parse(e.at));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(["run.start", "run.end", "bind", "handover", "verdict", "merge", "quota.wait", "quota.resumed"].every((k) => all.events.some((e) => e.kind === k)), "every kind is there");
  const verdicts = all.events.filter((e) => e.kind === "verdict" && e.role === "verifier");
  assert.deepEqual(verdicts.map((e) => [e.outcome, e.text]), [["fail", "verifier failed PR 30"], ["done", "verifier passed PR 30"]]);
  assert.ok(all.events.some((e) => e.kind === "handover" && e.text === "verify handed #7 to implement"));
  assert.ok(all.events.every((e) => !e.issue || e.issue === 7 || e.issue === 8));
  assert.equal(lineEvents(state, { issue: 8 }).events.every((e) => e.issue === 8), true);
  const since = lineEvents(state, { since: iso(min(45)) }).events;
  assert.ok(since.length && since.every((e) => Date.parse(e.at) >= min(45)));
  const afterMerge = lineEvents(state, { sinceMerge: 30 }).events;
  assert.deepEqual(afterMerge.map((e) => e.kind), []);
  assert.throws(() => lineEvents(state, { sinceMerge: 99 }), /no merge of PR 99/);
});

test("lineEvents: a hold and its release come from the config store's runtime entries", () => {
  const state = memoryState();
  state.events.append({ type: "runtime.add", entry: { id: "hold-1", kind: "hold", issue: 12, reason: "wait for #5", by: "alice" } }, min(1));
  state.events.append({ type: "runtime.remove", id: "hold-1", kind: "hold", by: "alice", reason: "released" }, min(9));
  state.events.append({ type: "runtime.add", entry: { id: "pause-1", kind: "pause", provider: "claude" } }, min(2));
  const { events } = lineEvents(state, {});
  assert.deepEqual(events.map((e) => [e.kind, e.issue, e.text]), [["hold", 12, "held #12: wait for #5"], ["hold.cleared", 12, "#12 released"]]);
});

// The supervisor: created at minute 5, mode autopilot at 6, rotated at 20, off at 40, created again at 60.
function supervised() {
  const state = history();
  const add = (e, m) => state.events.append(e, min(m));
  add({ kind: "supervisor.created", agentId: "s1", provider: "agy:gemini" }, 5);
  add({ kind: "supervisor.mode", mode: "autopilot", from: "copilot" }, 6);
  add({ kind: "supervisor.approve", pr: 30, head: "abc", by: "x" }, 15);
  add({ kind: "supervisor.created", agentId: "s2", provider: "claude" }, 20);
  add({ kind: "supervisor.escalate", key: "k", eventKind: "review", ref: { pr: 30 }, reason: "retries" }, 25);
  add({ kind: "supervisor.allow", role: "implementer", for: "30m" }, 30);
  add({ kind: "supervisor.confine", file: "docs/a.md", problems: [] }, 35);
  add({ kind: "supervisor.retired", key: "k" }, 36);
  add({ kind: "supervisor.off", agentId: "s2" }, 40);
  add({ kind: "supervisor.created", agentId: "s3", provider: "other-tool" }, 60);
  return state;
}

test("lineAt: the supervisor is the agent the latest supervisor.created made, null after supervisor.off", () => {
  const state = supervised();
  const at = (m) => lineAt(state, iso(min(m))).supervisor;
  assert.equal(at(4), null);
  assert.deepEqual(at(5), { agentId: "s1", provider: "agy", since: iso(min(5)), mode: "copilot", status: "running" });
  assert.equal(at(7).mode, "autopilot");
  assert.equal(at(7).status, "running");
  state.events.append({ kind: "supervisor.mode", mode: "idle", from: "autopilot" }, min(65));
  assert.deepEqual([at(66).mode, at(66).status], ["idle", "idle"]);
  // Rotation: the newest agent shows, once; the mode carries over.
  assert.deepEqual([at(21).agentId, at(21).provider, at(21).mode], ["s2", "claude", "autopilot"]);
  // supervisor.retired retires a tracked item, not the agent.
  assert.equal(at(37).agentId, "s2");
  assert.equal(at(41), null);
  assert.deepEqual([at(61).agentId, at(61).provider], ["s3", "other"]);
});

test("lineEvents: supervisor approve and escalate are events of their item, allow and confine of the repository", () => {
  const state = supervised();
  const sup = lineEvents(state, {}).events.filter((e) => e.kind.startsWith("supervisor."));
  assert.deepEqual(sup.map((e) => [e.kind, e.issue, e.pr, e.text]), [
    ["supervisor.start", null, null, "supervisor started"],
    ["supervisor.mode", null, null, "supervisor mode autopilot"],
    ["supervisor.approve", 7, 30, "supervisor approved PR 30"],
    ["supervisor.start", null, null, "supervisor started"],
    ["supervisor.escalate", 7, 30, "supervisor escalated PR 30"],
    ["supervisor.allow", null, null, "supervisor allowed implementer for 30m"],
    ["supervisor.confine", null, null, "supervisor confined docs/a.md"],
    ["supervisor.stop", null, null, "supervisor stopped"],
    ["supervisor.start", null, null, "supervisor started"],
  ]);
  // The issue filter keeps the item events only.
  assert.deepEqual(lineEvents(state, { issue: 7 }).events.filter((e) => e.kind.startsWith("supervisor.")).map((e) => e.kind), ["supervisor.approve", "supervisor.escalate"]);
});

test("truncated: a time before the first day kept says so; inside retention it does not", () => {
  const state = history();
  assert.equal(lineAt(state, iso(min(40))).truncated, false);
  assert.equal(lineAt(state, "2026-12-01T00:00:00Z").truncated, true);
  assert.equal(lineEvents(state, { since: "2026-12-01T00:00:00Z" }).truncated, true);
  assert.equal(lineEvents(state, { since: iso(min(20)) }).truncated, false);
  assert.equal(lineEvents(state, {}).truncated, false);
});

// The files: a scratch state directory with day files, a legacy event file and a run record, hashed before and after.
function fixtureDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-history-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "events"));
  fs.mkdirSync(path.join(dir, "runs", "2026-12-10"), { recursive: true });
  const ev = (m, e) => JSON.stringify({ at: iso(min(m)), ...e });
  fs.writeFileSync(path.join(dir, "events", "2026-12-10.jsonl"), `${ev(2.5, { kind: "run.update", run: "i1", fields: ["backend"] })}\n`);
  // A pre-day event file: still unmigrated (the run's moves and a merge are in it), and a read must leave it where it is.
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${ev(1, { kind: "run", run: "i1", from: null, to: "queued", role: "implementer", ref: { issue: 7, pr: null } })}\n${ev(2, { kind: "run", run: "i1", from: "queued", to: "running", role: "implementer", ref: { issue: 7, pr: null } })}\n${ev(3, { kind: "merged", pr: 30, issue: 7, title: "Seven", sha: "abc" })}\n`);
  const run = newRun({ run: "i1", role: "implementer", issue: 7, provider: "claude", startedBy: { kind: "engine" } }, min(1));
  fs.writeFileSync(path.join(dir, "runs", "2026-12-10", "i1.json"), JSON.stringify({ ...run, state: "running" }));
  fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({ i1: "2026-12-10" }));
  return dir;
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

test("a read leaves the state directory as it was, with a legacy events.jsonl and an unindexed layout present", (t) => {
  const dir = fixtureDir(t);
  const before = tree(dir);
  const source = readOnlyState(dir);
  const line = lineAt(source, iso(min(4)));
  assert.equal(line.shipped, 1, "the legacy line is read where it lies");
  assert.equal(line.crates[0].agents[0].id, "i1");
  assert.equal(lineEvents(source, {}).events.some((e) => e.kind === "merge"), true);
  assert.deepEqual(tree(dir), before);
  // The command reads the same way, and prints what the fold returns.
  const out = JSON.parse(cli(dir, "--at", iso(min(4))).out);
  assert.equal(out.shipped, 1);
  assert.equal(JSON.parse(cli(dir, "--events", "--issue", "7").out).events.length > 0, true);
  assert.deepEqual(tree(dir), before);
});

test("the real apm-flow engine line creates no folder in a state directory that has no logs/", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-line-repo-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-line-home-"));
  t.after(() => [repo, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  const env = { ...process.env, XDG_STATE_HOME: home };
  useLocalProfile(repo, { env });
  const dir = path.join(home, "apm", `local-${path.basename(repo)}`);
  fs.mkdirSync(path.join(dir, "events"), { recursive: true });
  fs.writeFileSync(path.join(dir, "events", "2026-12-10.jsonl"), `${JSON.stringify({ at: iso(min(1)), kind: "merged", pr: 30, issue: 7 })}\n`);
  const before = tree(dir);
  const bin = path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs");
  const at = spawnSync(process.execPath, [bin, "engine", "line", "--at", iso(min(4))], { cwd: repo, encoding: "utf8", env });
  assert.equal(at.status, 0, at.stderr);
  assert.equal(JSON.parse(at.stdout).shipped, 1);
  const events = spawnSync(process.execPath, [bin, "engine", "line", "--events"], { cwd: repo, encoding: "utf8", env });
  assert.equal(events.status, 0, events.stderr);
  assert.deepEqual(tree(dir), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["events"], "no logs folder, no other");
  assert.equal(spawnSync(process.execPath, [bin, "engine", "line", "--at", "soon"], { cwd: repo, encoding: "utf8", env }).status, 2);
});

// `apm-flow engine line` with its arguments, as bin/apm-flow.mjs hands them to engineRead.
function cli(dir, ...args) {
  const flag = (name) => args.includes(name);
  const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  return engineRead("line", dir, { flag, option, positional: () => [] }, "line --at <ISO> | line --events");
}

test("engine line: a bad argument is a usage error (exit 2) and prints nothing", (t) => {
  const dir = fixtureDir(t);
  for (const args of [[], ["--at", "soon"], ["--events", "--issue", "x"], ["--events", "--since", "soon"], ["--events", "--at", iso(min(1))], ["--at", iso(min(1)), "--issue", "7"]]) {
    assert.throws(() => cli(dir, ...args), (e) => e.usage === true, args.join(" "));
  }
  // A PR that never merged is not a usage error: there is nothing to start after.
  assert.throws(() => cli(dir, "--events", "--since-merge", "99"), (e) => e.usage === true);
});

function iso(t) {
  return new Date(t).toISOString();
}

// A closed issue leaves the line, with or without a merge event.
const snapOf = (repo, numbers, at) => ({ v: 1, repo, at: iso(at), issues: numbers.map((number) => ({ number, title: `T${number}` })), prs: [] });
function closedWithoutMerge() {
  const state = memoryState();
  walk(state, finish("i9", "implementer", 9, 40, 0, { status: "awaiting-approval" }));
  walk(state, finish("v9", "verifier", 9, 40, 10, { status: "pass" }));
  return state;
}

test("lineAt: an issue closed without a merge event is shipped, not waiting on you (#1119)", () => {
  const state = closedWithoutMerge();
  assert.equal(stationsOf(lineAt(state, iso(min(30))), 9).station, "merge");
  state.snapshot.set(snapOf("o/r", [], min(100)));
  const crate = stationsOf(lineAt(state, iso(min(200))), 9);
  assert.equal(crate.station, "shipped");
  assert.equal(crate.waitsOnYou, undefined);
});

test("lineAt: a closed issue with no close event ships from its last activity; with no snapshot nothing ships (#1119)", () => {
  const state = closedWithoutMerge();
  assert.equal(stationsOf(lineAt(state, iso(min(200))), 9).station, "merge");
  state.snapshot.set(snapOf("o/r", [], min(100)));
  assert.equal(stationsOf(lineAt(state, iso(min(14))), 9).station, "verify");
  assert.equal(stationsOf(lineAt(state, iso(min(40))), 9).station, "shipped");
  state.snapshot.set(snapOf("o/r", [9], min(100)));
  assert.equal(stationsOf(lineAt(state, iso(min(200))), 9).station, "merge");
});

test("lineAt: an issue.closed event ships the crate from its time on, not before (#1119)", () => {
  const state = closedWithoutMerge();
  state.events.append({ kind: "issue.closed", issue: 9, title: "Nine", pr: null }, min(60));
  assert.equal(stationsOf(lineAt(state, iso(min(59))), 9).station, "merge");
  assert.equal(stationsOf(lineAt(state, iso(min(60))), 9).station, "shipped");
  assert.equal(stationsOf(lineAt(state, iso(min(500))), 9).station, "shipped");
  assert.ok(lineEvents(state).events.some((e) => e.kind === "close" && e.issue === 9 && e.text === "#9 closed"));
});

test("lineAt: an issue reopened after its close waits on you again while it is open (#1119)", () => {
  const state = closedWithoutMerge();
  state.events.append({ kind: "issue.closed", issue: 9, title: "Nine", pr: null }, min(5));
  state.snapshot.set(snapOf("o/r", [9], min(100)));
  const crate = stationsOf(lineAt(state, iso(min(200))), 9);
  assert.equal(crate.station, "merge");
  assert.equal(crate.waitsOnYou, true);
  state.events.append({ kind: "issue.closed", issue: 9, title: "Nine", pr: null }, min(150));
  state.snapshot.set(snapOf("o/r", [], min(160)));
  assert.equal(stationsOf(lineAt(state, iso(min(200))), 9).station, "shipped");
});

test("lineAt: a live run on a shipped issue keeps its lane, and its robot opens its Paseo agent (#1119)", () => {
  const state = closedWithoutMerge();
  state.events.append({ kind: "issue.closed", issue: 9, title: "Nine", pr: null }, min(30));
  walk(state, { run: "v10", role: "verifier", issue: 9, pr: 40, steps: [["queued", 40], ["starting", 40], ["running", 41]] });
  const crate = stationsOf(lineAt(state, iso(min(50))), 9);
  assert.equal(crate.station, "verify");
  assert.equal(crate.agents[0].id, "a");
  assert.equal(crate.agents[0].open, "self");
  assert.match(crate.agents[0].name, /#9 Nine/);
});

test("recordClosed: one issue.closed per issue that left the open set; none without a previous snapshot or for another repo (#1119)", () => {
  const state = memoryState();
  state.events.append({ kind: "merged", pr: 12, issue: 2, base: "main", sha: "s" }, min(1));
  const prev = snapOf("o/r", [1, 2, 3], min(10));
  assert.deepEqual(recordClosed(state, null, snapOf("o/r", [], min(20))), []);
  assert.deepEqual(recordClosed(state, snapOf("o/x", [1], min(10)), snapOf("o/r", [], min(20))), []);
  const made = recordClosed(state, prev, snapOf("o/r", [3], min(20)));
  assert.deepEqual(made.map((e) => [e.issue, e.pr]), [[1, null], [2, 12]]);
  assert.deepEqual(recordClosed(state, snapOf("o/r", [3], min(20)), snapOf("o/r", [3], min(21))), []);
  // A reopened issue that closes again is recorded again.
  assert.equal(recordClosed(state, snapOf("o/r", [1, 3], min(30)), snapOf("o/r", [3], min(31))).length, 1);
  assert.equal(state.events.read({ kind: "issue.closed" }).length, 3);
});
