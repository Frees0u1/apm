// The line history (engine/history.mjs): lineAt and lineEvents over memoryState and fixture files. No port, no socket.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handBacks } from "../client/agents-line.ts";
import { lineBriefSchema } from "../shared/agents-line.ts";
import { lineAt, lineBrief, lineEvents } from "../workflow/lib/engine/history.mjs";
import { postEvent } from "../workflow/lib/engine/implementers.mjs";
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

test("lineAt: a crate whose only run is the implementer run that names its PR lists that PR (#1884)", () => {
  const state = memoryState();
  walk(state, finish("i1", "implementer", 9, 41, 0, { status: "awaiting-approval" }));
  assert.deepEqual(stationsOf(lineAt(state, iso(min(30))), 9).prs, [41]);
});

test("lineAt: the trail holds only the stamps at or before t; before the work it is empty", () => {
  const state = history();
  assert.deepEqual(stationsOf(lineAt(state, iso(min(17))), 7).trail.map((s) => s.station), ["plan", "implement"]);
  assert.equal(stationsOf(lineAt(state, iso(min(17))), 7).station, "review");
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
  assert.equal(stationsOf(before, 7).station, "approval");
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

test("lineEvents: runs that start at one time hand over from the run before them, and the next run from the first of them", () => {
  const state = memoryState();
  walk(state, finish("i20", "implementer", 20, 50, 0, { status: "awaiting-approval" }));
  // A reviewer and a verifier start in the same minute: neither hands over to the other.
  walk(state, finish("ra20", "reviewer", 20, 50, 10, { status: "reviewed", findings: [] }));
  walk(state, finish("vb20", "verifier", 20, 50, 10, { status: "pass" }));
  walk(state, finish("i21", "implementer", 20, 50, 20, { status: "awaiting-approval" }));
  // Another issue's runs in between change nothing on issue 20.
  walk(state, finish("p22", "planner", 22, null, 15, { status: "planned" }));
  const handovers = lineEvents(state, { issue: 20 }).events.filter((e) => e.kind === "handover").map((e) => [e.run, e.text]);
  assert.deepEqual(handovers, [
    ["ra20", "implement handed #20 to review"],
    ["vb20", "implement handed #20 to verify"],
    ["i21", "review handed #20 to implement"],
  ]);
  assert.equal(lineEvents(state, { issue: 22 }).events.some((e) => e.kind === "handover"), false);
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
  const brief = spawnSync(process.execPath, [bin, "engine", "line", "--brief", "--issue", "7"], { cwd: repo, encoding: "utf8", env });
  assert.equal(brief.status, 0, brief.stderr);
  assert.equal(JSON.parse(brief.stdout).entries.some((e) => e.kind === "merged"), true);
  assert.deepEqual(tree(dir), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["events"], "no logs folder, no other");
  assert.equal(spawnSync(process.execPath, [bin, "engine", "line", "--at", "soon"], { cwd: repo, encoding: "utf8", env }).status, 2);
});

// `apm-flow engine line` with its arguments, as bin/apm-flow.mjs hands them to engineRead.
function cli(dir, ...args) {
  // Like bin/cli.mjs: a read removes the flag or option, so a second read of it finds nothing.
  const flag = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return false;
    args.splice(i, 1);
    return true;
  };
  const option = (name, fallback) => {
    const i = args.indexOf(name);
    if (i < 0) return fallback;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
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

// The brief (lineBrief). Issue 21 has the shape of a long item with four rounds: plan, implement, review with 3 findings, implement, verify
// fail, implement, verify fail, implement, verify pass, approve, merge synced, merge start, merged, a verifier cancelled after.
function briefHistory() {
  const state = memoryState();
  const finding = { file: "a", scenario: "s", suggestion: "x" };
  walk(state, finish("pl", "planner", 21, null, 0, { status: "planned" }));
  walk(state, finish("i1", "implementer", 21, 40, 10, { status: "awaiting-approval", head: "a".repeat(40) }));
  walk(state, finish("r1", "reviewer", 21, 40, 20, { status: "reviewed", findings: [finding, finding, finding] }));
  walk(state, finish("i2", "implementer", 21, 40, 30, { status: "awaiting-approval" }));
  walk(state, finish("v1", "verifier", 21, 40, 40, { status: "fail" }));
  walk(state, finish("i3", "implementer", 21, 40, 50, { status: "awaiting-approval" }));
  walk(state, finish("v2", "verifier", 21, 40, 60, { status: "fail" }));
  walk(state, finish("i4", "implementer", 21, 40, 70, { status: "awaiting-approval" }));
  walk(state, finish("v3", "verifier", 21, 40, 80, { status: "pass" }));
  state.events.append({ kind: "supervisor.approve", pr: 40, head: "b".repeat(40), by: "sup" }, min(90));
  state.events.append({ kind: "merge.synced", pr: 40, issue: 21 }, min(92));
  state.events.append({ kind: "merge.start", pr: 40, issue: 21, head: "b".repeat(40) }, min(94));
  state.events.append({ kind: "merged", pr: 40, issue: 21, title: "T", sha: "abc" }, min(96));
  walk(state, { run: "v4", role: "verifier", issue: 21, pr: 40, steps: [["queued", 98], ["starting", 98], ["running", 99], ["cancelled", 100, { note: "PR not open" }]] });
  // Noise: another item, and the repository-wide allow of a role this item has no live run of.
  walk(state, finish("x1", "implementer", 22, 41, 0, { status: "awaiting-approval" }));
  state.events.append({ kind: "supervisor.allow", role: "reviewer", for: "1h", by: "sup" }, min(5));
  return state;
}

test("lineBrief: the order, times, rounds and durations of an item shaped like #1107", () => {
  const brief = lineBrief(briefHistory(), { issue: 21 });
  assert.deepEqual(lineBriefSchema.parse(brief), brief);
  assert.deepEqual(brief.entries.map((e) => (e.kind === "run" ? `run:${e.role}` : e.kind)), [
    "run:planner", "handover", "run:implementer", "handover", "run:reviewer", "handover", "run:implementer", "handover", "run:verifier",
    "handover", "run:implementer", "handover", "run:verifier", "handover", "run:implementer", "handover", "run:verifier",
    "supervisor.approve", "merge.synced", "merge.start", "merged", "run:verifier",
  ]);
  assert.deepEqual(brief.entries.filter((e) => e.kind === "run").map((e) => e.round), [1, 1, 1, 2, 2, 3, 3, 4, 4, 4]);
  assert.equal(Math.max(...brief.entries.map((e) => e.round)), 4);
  const i1 = brief.entries.find((e) => e.run === "i1");
  assert.deepEqual([i1.queued, i1.started, i1.ended, i1.reported], [iso(min(10)), iso(min(11)), iso(min(15)), iso(min(16))]);
  assert.deepEqual([i1.status, i1.pr, i1.head, i1.attempt, i1.provider], ["awaiting-approval", 40, "a".repeat(40), 1, "claude"]);
  assert.equal(brief.entries.find((e) => e.run === "r1").findings, 3);
  assert.equal(brief.entries.find((e) => e.run === "i1").findings, null);
  const cancelled = brief.entries.find((e) => e.run === "v4");
  assert.deepEqual([cancelled.note, cancelled.status, cancelled.reported], ["PR not open", null, null]);
  assert.equal(brief.entries[0].sinceMs, null);
  assert.equal(brief.entries[1].sinceMs, min(10) - min(0));
  assert.equal(brief.entries.find((e) => e.kind === "merged").sinceMs, 2 * 60_000);
  assert.deepEqual(brief.entries.map((e) => Date.parse(e.at)), brief.entries.map((e) => Date.parse(e.at)).sort((a, b) => a - b));
  const roles = brief.durations.rounds.map((r) => [r.round, r.roles]);
  assert.deepEqual(roles, [
    [1, { planner: 240_000, implementer: 240_000, reviewer: 240_000 }],
    [2, { implementer: 240_000, verifier: 240_000 }],
    [3, { implementer: 240_000, verifier: 240_000 }],
    [4, { implementer: 240_000, verifier: 240_000 + 60_000 }],
  ]);
  // The verifier passed at minute 86 and the supervisor approved at 90.
  assert.deepEqual(brief.durations.maintainerWait, { totalMs: 4 * 60_000, spans: [{ why: "pass", from: iso(min(86)), to: iso(min(90)), ms: 4 * 60_000 }] });
  assert.equal(brief.truncated, false);
});

test("lineBrief: a quota wait is on its run and does not count as role time; permission waits are matched by request", () => {
  const state = history();
  const wait = lineBrief(state, { issue: 7 }).entries.find((e) => e.run === "i2");
  assert.deepEqual(wait.quotaWaits, [{ from: iso(min(33)), to: iso(min(50)), pool: "claude", ms: 17 * 60_000 }]);
  const round = lineBrief(state, { issue: 7 }).durations.rounds.find((r) => r.round === 2);
  assert.equal(round.quotaWait, 17 * 60_000);
  assert.equal(round.roles.implementer, 5 * 60_000, "the wait came before it ran");
  // A run asks twice; the answers are told apart by request.
  const s = memoryState();
  walk(s, { run: "ia", role: "implementer", issue: 30, steps: [["queued", 0], ["starting", 0], ["running", 1], ["waiting", 3, { note: "permission: git push" }], ["running", 8], ["waiting", 10, { note: "permission: rm -rf x" }], ["running", 11], ["ended", 20], ["reported", 21, { result: { status: "awaiting-approval" } }]] });
  s.events.append({ kind: "permission", run: "ia", request: "q1", decision: "pending", subject: "git push" }, min(3));
  s.events.append({ kind: "permission", run: "ia", request: "q2", decision: "pending", subject: "rm -rf x" }, min(10));
  s.events.append({ kind: "permission", run: "ia", request: "q3", decision: "allow", subject: "ls" }, min(10));
  s.events.append({ kind: "permission.answer", run: "ia", request: "q2", answer: "deny", by: "bob", waitMs: 60_000 }, min(11));
  s.events.append({ kind: "permission.answer", run: "ia", request: "q1", answer: "once", by: "alice", waitMs: 300_000 }, min(8));
  const entry = lineBrief(s, { issue: 30 }).entries.find((e) => e.run === "ia");
  assert.deepEqual(entry.permissionWaits.map((p) => [p.request, p.subject, p.decision, p.answer, p.by, p.waitMs]), [["q1", "git push", "pending", "once", "alice", 300_000], ["q2", "rm -rf x", "pending", "deny", "bob", 60_000]]);
  assert.equal(lineBrief(s, { issue: 30 }).durations.rounds[0].permissionWait, 360_000, "a request the broker allowed at once is no wait");
});

test("lineBrief: a second request while the run already waits is its own wait; a resolution closes a wait", () => {
  const s = memoryState();
  walk(s, { run: "ib", role: "implementer", issue: 32, steps: [["queued", 0], ["starting", 0], ["running", 1], ["waiting", 3, { note: "permission: a" }], ["running", 9], ["ended", 20]] });
  s.events.append({ kind: "permission", run: "ib", request: "A", decision: "pending", subject: "a" }, min(3));
  s.events.append({ kind: "permission", run: "ib", request: "B", decision: "pending", subject: "b" }, min(4));
  s.events.append({ kind: "permission.answer", run: "ib", request: "A", answer: "once", by: "al", waitMs: 120_000 }, min(5));
  s.events.append({ kind: "permission.resolved", run: "ib", request: "B", waitMs: 300_000, resolution: "paseo" }, min(9));
  const waits = lineBrief(s, { issue: 32 }).entries.find((e) => e.run === "ib").permissionWaits;
  assert.deepEqual(waits.map((p) => [p.request, p.answer, p.waitMs]), [["A", "once", 120_000], ["B", "paseo", 300_000]]);
});

test("lineBrief: a run asked again for its report ends at its last end; a quota reconcile opens a quota wait", () => {
  const s = memoryState();
  walk(s, { run: "ic", role: "implementer", issue: 33, steps: [["queued", 0], ["starting", 0], ["running", 1], ["ended", 5], ["running", 6], ["ended", 10], ["reported", 11, { result: { status: "awaiting-approval" } }]] });
  s.events.append({ kind: "run.quota_reconciled", run: "ic", pool: "claude" }, min(7));
  s.events.append({ kind: "run.resumed", run: "ic", pool: "claude" }, min(8));
  s.events.append({ kind: "supervisor.allow", role: "implementer", for: "1h", by: "sup" }, min(9));
  const brief = lineBrief(s, { issue: 33 });
  const entry = brief.entries.find((e) => e.run === "ic");
  assert.equal(entry.ended, iso(min(10)));
  assert.deepEqual(entry.quotaWaits.map((q) => q.ms), [60_000]);
  assert.equal(brief.durations.rounds[0].roles.implementer, 8 * 60_000, "1..10 less the 1 minute quota wait");
  assert.equal(brief.entries.some((e) => e.kind === "supervisor.allow"), true, "the run is live until its last end");
});

test("lineBrief: entries at one time keep log order; a run whose start is before the first day kept is truncated", () => {
  const s = memoryState();
  walk(s, finish("ie", "implementer", 34, 80, 0, { status: "awaiting-approval" }));
  s.events.append({ kind: "merge.failed", pr: 80, issue: 34, failure: "conflict" }, min(30));
  walk(s, { run: "if", role: "implementer", issue: 34, pr: 80, steps: [["queued", 30], ["starting", 30], ["running", 31]] });
  const kinds = lineBrief(s, { issue: 34 }).entries.map((e) => e.kind === "run" ? `run:${e.run}` : e.kind);
  assert.deepEqual(kinds.slice(-2), ["merge.failed", "run:if"]);
  // Files: a run admitted on a pruned day, its later moves kept.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-brief-"));
  try {
    fs.mkdirSync(path.join(dir, "events"));
    fs.mkdirSync(path.join(dir, "runs", "2026-12-10"), { recursive: true });
    const run = newRun({ run: "cut", role: "implementer", issue: 35, provider: "claude", startedBy: { kind: "engine" } }, Date.parse("2026-12-08T10:00:00Z"));
    fs.writeFileSync(path.join(dir, "runs", "2026-12-10", "cut.json"), JSON.stringify({ ...run, state: "ended" }));
    fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({ cut: "2026-12-10" }));
    fs.writeFileSync(path.join(dir, "events", "2026-12-10.jsonl"), `${JSON.stringify({ at: iso(min(2)), kind: "run", run: "cut", from: "running", to: "ended", role: "implementer", ref: { issue: 35, pr: null } })}\n`);
    assert.equal(lineBrief(readOnlyState(dir), { issue: 35 }).truncated, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("lineBrief: a needs-user report waits on the maintainer until the next run starts", () => {
  const s = memoryState();
  walk(s, finish("ia", "implementer", 31, 50, 0, { status: "needs-user" }));
  walk(s, finish("ib", "implementer", 31, 50, 40, { status: "awaiting-approval" }));
  const { durations } = lineBrief(s, { issue: 31 });
  assert.deepEqual(durations.maintainerWait.spans, [{ why: "needs-user", from: iso(min(6)), to: iso(min(40)), ms: 34 * 60_000 }]);
  assert.equal(durations.maintainerWait.totalMs, 34 * 60_000);
});

test("lineBrief: a run that names only a PR, a hold and a supervisor allow belong to the item by the rules", () => {
  const s = memoryState();
  walk(s, finish("ic", "implementer", 9, 60, 0, { status: "awaiting-approval" }));
  walk(s, finish("vp", "verifier", null, 60, 10, { status: "pass" }));
  s.events.append({ kind: "supervisor.allow", role: "verifier", for: "1h", by: "sup" }, min(12));
  s.events.append({ kind: "supervisor.allow", role: "planner", for: "1h", by: "sup" }, min(12));
  s.events.append({ type: "runtime.add", entry: { id: "h1", kind: "hold", issue: 9, reason: "wait" } }, min(30));
  s.events.append({ type: "runtime.remove", id: "h1", kind: "hold", by: "al" }, min(31));
  s.events.append({ kind: "supervisor.escalate", key: "k", eventKind: "stall", ref: { pr: 60 }, reason: "busy" }, min(32));
  s.events.append({ kind: "merged", pr: 60, issue: 9 }, min(40));
  s.events.append({ kind: "issue.cleaned", issue: 9 }, min(45));
  const { entries } = lineBrief(s, { issue: 9 });
  assert.ok(entries.some((e) => e.run === "vp"), "the PR-only run is in");
  assert.deepEqual(entries.filter((e) => e.kind !== "run" && e.kind !== "handover").map((e) => e.kind), ["supervisor.allow", "hold", "hold.cleared", "supervisor.escalate", "merged"]);
  assert.equal(entries.find((e) => e.kind === "supervisor.allow").role, "verifier");
  assert.equal(entries.some((e) => e.kind === "closed"), false, "a merged item has no second end");
  const closed = memoryState();
  walk(closed, finish("ic", "implementer", 9, null, 0, { status: "awaiting-approval" }));
  closed.events.append({ kind: "issue.cleaned", issue: 9 }, min(45));
  assert.equal(lineBrief(closed, { issue: 9 }).entries.at(-1).kind, "closed");
  assert.deepEqual(lineBrief(closed, { issue: 99 }).entries, []);
});

test("lineBrief: queue and merge failure steps come by issue or PR; a pass waits until the queue takes the PR; a clean range is not truncated", () => {
  const s = memoryState();
  walk(s, finish("va", "verifier", 12, 70, 0, { status: "pass" }));
  s.events.append({ kind: "merge.queue.added", pr: 70, issue: 12, head: "c".repeat(40) }, min(20));
  s.events.append({ kind: "merge.failed", pr: 70, head: "c".repeat(40), failure: "conflict" }, min(21));
  s.events.append({ kind: "merged", pr: 70, issue: 12 }, min(22));
  s.events.append({ kind: "merge.done", pr: 70, issue: 12 }, min(23));
  const brief = lineBrief(s, { issue: 12 });
  assert.deepEqual(brief.entries.filter((e) => e.kind !== "run").map((e) => e.kind), ["merge.queue.added", "merge.failed", "merged", "merge.done"]);
  assert.deepEqual(brief.durations.maintainerWait.spans.map((x) => [x.why, x.ms]), [["pass", 14 * 60_000]]);
  assert.equal(brief.truncated, false);
  assert.throws(() => lineBrief(s, { issue: 0 }), (e) => e.usage === true);
});

// The engine writes a second `approval` for the same GitHub review after a head sync.
test("lineBrief: two approval events of one review are one entry; other ids, and none, stay one each", () => {
  const s = memoryState();
  walk(s, finish("va", "verifier", 12, 70, 0, { status: "pass" }));
  const approval = (id, minute, extra = {}) => s.events.append({ kind: "approval", pr: 70, issue: 12, decision: "approved", role: "human", by: "Frees0u1", head: "c".repeat(40), ...(id ? { id } : {}), ...extra }, min(minute));
  approval("review:9", 20);
  approval("review:9", 25);
  approval("review:10", 30);
  approval(null, 31);
  approval(null, 32);
  s.events.append({ kind: "approval", pr: 71, issue: 12, decision: "approved", role: "human", by: "Frees0u1", id: "review:9" }, min(33));
  // A second verifier passes at minute 21, between the review and its repeat: its wait ends at the repeat (minute 25), as if the repeat had an entry.
  walk(s, finish("vb", "verifier", 12, 70, 15, { status: "pass" }));
  const { entries, durations } = lineBrief(s, { issue: 12 });
  assert.deepEqual(durations.maintainerWait.spans.map((x) => [x.from, x.to]), [[min(6), min(15)], [min(21), min(25)]].map((p) => p.map((t) => new Date(t).toISOString())));
  const approvals = entries.filter((e) => e.kind === "approval");
  assert.equal(approvals.length, 5, "review:9 once on PR 70, review:10, two with no id, review:9 on PR 71");
  assert.deepEqual(approvals.map((e) => e.at), [min(20), min(30), min(31), min(32), min(33)].map((t) => new Date(t).toISOString()));
});

// Why each step happened. PR 30 conflicts with the default branch twice on one head, because the default branch moved
// between the two checks, so the engine accepted two sync-main hand-backs.
test("lineBrief: two sync-main conflicts on one PR head are one rework entry with its reason and count; engine steps name the engine", () => {
  const H = "a".repeat(40);
  const s = memoryState();
  walk(s, finish("p1", "planner", 7, null, 0, { status: "planned" }));
  walk(s, finish("i1", "implementer", 7, 30, 10, { status: "awaiting-approval", head: H }));
  walk(s, finish("v1", "verifier", 7, 30, 20, { status: "pass", head: H }));
  s.events.append({ kind: "merge.start", pr: 30, issue: 7, head: H }, min(30));
  s.events.append({ kind: "merge.failed", pr: 30, issue: 7, head: H, failure: "conflict" }, min(31));
  for (const [main, at] of [["m1", 32], ["m2", 34]]) {
    const posted = postEvent(s, 7, { key: `sync-main:conflict:${H}:${main}`, kind: "sync-main", head: H, source: "engine", pr: 30, reason: "conflict", text: "conflict" }, min(at));
    assert.equal(posted.added, true);
  }
  walk(s, finish("i2", "implementer", 7, 30, 40, { status: "awaiting-approval", head: "b".repeat(40) }));
  s.events.append({ kind: "merged", pr: 30, issue: 7 }, min(60));
  const brief = lineBrief(s, { issue: 7 });
  assert.deepEqual(lineBriefSchema.parse(brief), brief);
  const rework = brief.entries.filter((e) => e.kind === "rework");
  assert.equal(rework.length, 1);
  assert.deepEqual(
    [rework[0].at, rework[0].reason, rework[0].count, rework[0].actor, rework[0].text],
    [iso(min(32)), "conflict", 2, "engine", "PR 30 conflicts with the default branch: sent back ×2"],
  );
  for (const e of brief.entries.filter((x) => ["handover", "merge.start", "merge.failed", "merged"].includes(x.kind))) assert.equal(e.actor, "engine", e.kind);
  assert.equal(brief.entries.find((e) => e.run === "i2").cause, "rework");
  assert.equal(brief.entries.find((e) => e.run === "i1").cause, undefined, "the first implementer run fixes nothing");
  // One refused merge reads as such, with no count suffix.
  const refused = memoryState();
  walk(refused, finish("i1", "implementer", 7, 30, 10, { status: "awaiting-approval", head: H }));
  postEvent(refused, 7, { key: `sync-main:${H}`, kind: "sync-main", head: H, source: "engine", pr: 30, reason: "merge-refused", text: "refused" }, min(20));
  const one = lineBrief(refused, { issue: 7 }).entries.find((e) => e.kind === "rework");
  assert.deepEqual([one.count, one.text], [1, "PR 30 merge was refused: sent back"]);
});

test("lineBrief: a slot wait has its length and the busy issues; none under 1 min and none while the item waits on the maintainer", () => {
  const s = memoryState();
  // Other items: verifier vb (issue 51) is live from minute 2 to 15, vd (issue 53) ended at 4, vc (issue 52) starts at 25.
  walk(s, { run: "vb", role: "verifier", issue: 51, pr: 91, steps: [["queued", 2], ["starting", 2], ["running", 3], ["ended", 15], ["reported", 16, { result: { status: "pass" } }]] });
  walk(s, { run: "vd", role: "verifier", issue: 53, pr: 93, steps: [["queued", 0], ["starting", 0], ["running", 1], ["ended", 4]] });
  walk(s, finish("vc", "verifier", 52, 92, 25, { status: "pass" }));
  // A long verifier vl (issue 58) runs from minute 0 to 300, and vo (issue 57) started at 1 and has no end.
  walk(s, { run: "vl", role: "verifier", issue: 58, pr: 98, steps: [["queued", 0], ["starting", 0], ["running", 1], ["ended", 300]] });
  walk(s, { run: "vo", role: "verifier", issue: 57, pr: 97, steps: [["queued", 1], ["starting", 1], ["running", 2]] });
  // Implementer ix (issue 54) is live from minute 0 to 100.
  walk(s, { run: "ix", role: "implementer", issue: 54, pr: 94, steps: [["queued", 0], ["starting", 0], ["running", 1], ["ended", 100]] });
  // Issue 50: the implementer reports at 6, the verifier is queued at 20 (14 min later, while vb ran), fails at 26, and the next
  // implementer is queued 30 s after that.
  walk(s, finish("ia", "implementer", 50, 90, 0, { status: "awaiting-approval" }));
  walk(s, finish("va", "verifier", 50, 90, 20, { status: "fail" }));
  walk(s, { run: "ib", role: "implementer", issue: 50, pr: 90, steps: [["queued", 26.5], ["starting", 26.5], ["running", 27], ["ended", 30]] });
  const brief = lineBrief(s, { issue: 50 });
  assert.deepEqual(lineBriefSchema.parse(brief), brief);
  const run = (id) => brief.entries.find((e) => e.run === id);
  assert.deepEqual(run("va").slotWait, { ms: 14 * 60_000, busy: [51, 57, 58] }, "a long run that started before ready, and a run with no end, are busy too");
  assert.equal(run("ia").slotWait, undefined, "the first run has no ready time");
  assert.equal(run("ib").slotWait, undefined, "30 s is no slot wait");
  assert.equal(run("ib").cause, "verify-fix");
  // Issue 60: a verifier pass waits on the maintainer until the next implementer run, queued 24 min later while ix ran.
  walk(s, finish("i60", "implementer", 60, 95, 0, { status: "awaiting-approval" }));
  walk(s, finish("v60", "verifier", 60, 95, 10, { status: "pass" }));
  walk(s, finish("i60b", "implementer", 60, 95, 40, { status: "awaiting-approval" }));
  assert.equal(lineBrief(s, { issue: 60 }).entries.find((e) => e.run === "i60b").slotWait, undefined, "a verifier pass waits on the maintainer");
  // Issue 61: a needs-user report waits on the maintainer.
  walk(s, finish("i61", "implementer", 61, 96, 0, { status: "needs-user" }));
  walk(s, finish("i61b", "implementer", 61, 96, 30, { status: "awaiting-approval" }));
  assert.equal(lineBrief(s, { issue: 61 }).entries.find((e) => e.run === "i61b").slotWait, undefined, "a needs-user report waits on the maintainer");
  // Issue 62: a design draft waits on the maintainer until the next implementer run.
  walk(s, finish("i62", "implementer", 62, 89, 0, { status: "design-review" }));
  walk(s, finish("i62b", "implementer", 62, 89, 50, { status: "awaiting-approval" }));
  const design = lineBrief(s, { issue: 62 });
  assert.deepEqual(lineBriefSchema.parse(design), design);
  assert.equal(design.entries.find((e) => e.run === "i62b").slotWait, undefined, "a design-review report waits on the maintainer");
  assert.deepEqual(design.durations.maintainerWait.spans, [{ why: "design-review", from: iso(min(6)), to: iso(min(50)), ms: 44 * 60_000 }]);
});

test("lineBrief: an implementer fix run names its cause; the latest stamp wins", () => {
  const finding = { file: "a", scenario: "s", suggestion: "x" };
  const s = memoryState();
  walk(s, finish("i70", "implementer", 70, 97, 0, { status: "awaiting-approval" }));
  walk(s, finish("r70", "reviewer", 70, 97, 10, { status: "reviewed", findings: [finding] }));
  walk(s, finish("i70b", "implementer", 70, 97, 20, { status: "awaiting-approval" }));
  assert.equal(lineBrief(s, { issue: 70 }).entries.find((e) => e.run === "i70b").cause, "review-fix");
  walk(s, finish("i71", "implementer", 71, 98, 0, { status: "awaiting-approval" }));
  walk(s, finish("r71", "reviewer", 71, 98, 10, { status: "reviewed", findings: [finding] }));
  walk(s, finish("v71", "verifier", 71, 98, 20, { status: "fail" }));
  walk(s, finish("i71b", "implementer", 71, 98, 30, { status: "awaiting-approval" }));
  assert.equal(lineBrief(s, { issue: 71 }).entries.find((e) => e.run === "i71b").cause, "verify-fix");
  // A clean review is no fail stamp: the next implementer run has no cause.
  walk(s, finish("i72", "implementer", 72, 99, 0, { status: "awaiting-approval" }));
  walk(s, finish("r72", "reviewer", 72, 99, 10, { status: "reviewed", findings: [] }));
  walk(s, finish("i72b", "implementer", 72, 99, 20, { status: "awaiting-approval" }));
  assert.equal(lineBrief(s, { issue: 72 }).entries.find((e) => e.run === "i72b").cause, undefined);
});

test("lineBrief: a review of an older head is stale; a review of the newest head is not, also after a stale one", () => {
  const [H1, H2] = ["a".repeat(40), "b".repeat(40)];
  const s = memoryState();
  walk(s, finish("i80", "implementer", 80, 99, 0, { status: "awaiting-approval", head: H1 }));
  walk(s, finish("r80", "reviewer", 80, 99, 10, { status: "reviewed", head: H1, findings: [] }));
  walk(s, finish("i80b", "implementer", 80, 99, 20, { status: "awaiting-approval", head: H2 }));
  walk(s, finish("r80b", "reviewer", 80, 99, 30, { status: "reviewed", head: H1, findings: [] }));
  walk(s, finish("v80", "verifier", 80, 99, 40, { status: "pass", head: H2 }));
  const brief = lineBrief(s, { issue: 80 });
  assert.deepEqual(lineBriefSchema.parse(brief), brief);
  const run = (id) => brief.entries.find((e) => e.run === id);
  assert.equal(run("r80").stale, undefined);
  assert.equal(run("r80b").stale, true, "H2 was handed over before it started");
  assert.equal(run("v80").stale, undefined, "the stale review does not count as the newest head");
  // A head that no run reported (a person pushed it) is not stale.
  walk(s, finish("v81", "verifier", 81, 88, 0, { status: "fail", head: H1 }));
  walk(s, finish("v81b", "verifier", 81, 88, 10, { status: "pass", head: H2 }));
  assert.equal(lineBrief(s, { issue: 81 }).entries.find((e) => e.run === "v81b").stale, undefined);
  // The first implementer run has no PR on its record; its handover head still counts for the item.
  walk(s, finish("i82", "implementer", 82, null, 0, { status: "awaiting-approval", head: H1 }));
  walk(s, finish("i82b", "implementer", 82, 87, 10, { status: "awaiting-approval", head: H2 }));
  walk(s, finish("r82", "reviewer", 82, 87, 20, { status: "reviewed", head: H1, findings: [] }));
  assert.equal(lineBrief(s, { issue: 82 }).entries.find((e) => e.run === "r82").stale, true);
});

test("lineBriefSchema: a brief from before #1840 parses, and keeps the new fields when they are there", () => {
  const base = { at: iso(min(0)), sinceMs: null, round: 1, issue: 1 };
  const run = {
    ...base, kind: "run", run: "r", role: "verifier", station: "verify", provider: "claude", model: null, attempt: 1, pr: 2,
    queued: iso(min(0)), started: null, ended: null, reported: null, status: null, findings: null, head: null, note: null, quotaWaits: [], permissionWaits: [],
  };
  const event = { ...base, kind: "rework", pr: 2, head: null, text: "PR 2 sent back for rework" };
  const old = { issue: 1, entries: [run, event], durations: { rounds: [], maintainerWait: { totalMs: 0, spans: [] } }, range: { from: null, to: "2026-12-10" }, truncated: false };
  assert.deepEqual(lineBriefSchema.parse(old), old);
  const now = { ...old, entries: [{ ...run, slotWait: { ms: 120_000, busy: [3, 4] }, cause: "rework", stale: true }, { ...event, actor: "engine", reason: "conflict", count: 2 }] };
  assert.deepEqual(lineBriefSchema.parse(now), now);
});

test("engine line --brief: usage errors, a read that writes nothing, and truncated for a run past retention", (t) => {
  const dir = fixtureDir(t);
  for (const args of [["--brief"], ["--brief", "--issue", "x"], ["--brief", "--issue", "7", "--at", iso(min(1))], ["--brief", "--issue", "7", "--since", iso(min(1))], ["--brief", "--issue", "7", "--since-merge", "3"], ["--brief", "--issue", "7", "--events"]]) {
    assert.throws(() => cli(dir, ...args), (e) => e.usage === true, args.join(" "));
  }
  const before = tree(dir);
  const brief = JSON.parse(cli(dir, "--brief", "--issue", "7").out);
  assert.deepEqual(lineBriefSchema.parse(brief), brief);
  assert.equal(brief.entries.some((e) => e.run === "i1"), true);
  assert.equal(brief.truncated, false);
  assert.deepEqual(tree(dir), before);
  // A run record with no `run` events (past retention) falls back to its times and says so.
  const run = newRun({ run: "old", role: "verifier", issue: 8, provider: "claude", startedBy: { kind: "engine" } }, min(1));
  fs.writeFileSync(path.join(dir, "runs", "2026-12-10", "old.json"), JSON.stringify({ ...run, state: "ended", times: { ...run.times, started: iso(min(2)), ended: iso(min(3)) } }));
  fs.writeFileSync(path.join(dir, "runs", "active.json"), JSON.stringify({ i1: "2026-12-10", old: "2026-12-10" }));
  assert.equal(JSON.parse(cli(dir, "--brief", "--issue", "8").out).truncated, true);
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
  assert.equal(stationsOf(lineAt(state, iso(min(30))), 9).station, "approval");
  state.snapshot.set(snapOf("o/r", [], min(100)));
  const crate = stationsOf(lineAt(state, iso(min(200))), 9);
  assert.equal(crate.station, "shipped");
  assert.equal(crate.waitsOnYou, undefined);
});

test("lineAt: a closed issue with no close event ships from its last activity; with no snapshot nothing ships (#1119)", () => {
  const state = closedWithoutMerge();
  assert.equal(stationsOf(lineAt(state, iso(min(200))), 9).station, "approval");
  state.snapshot.set(snapOf("o/r", [], min(100)));
  assert.equal(stationsOf(lineAt(state, iso(min(14))), 9).station, "verify");
  assert.equal(stationsOf(lineAt(state, iso(min(40))), 9).station, "shipped");
  state.snapshot.set(snapOf("o/r", [9], min(100)));
  assert.equal(stationsOf(lineAt(state, iso(min(200))), 9).station, "approval");
});

test("lineAt: an issue.closed event ships the crate from its time on, not before (#1119)", () => {
  const state = closedWithoutMerge();
  state.events.append({ kind: "issue.closed", issue: 9, title: "Nine", pr: null }, min(60));
  assert.equal(stationsOf(lineAt(state, iso(min(59))), 9).station, "approval");
  assert.equal(stationsOf(lineAt(state, iso(min(60))), 9).station, "shipped");
  assert.equal(stationsOf(lineAt(state, iso(min(500))), 9).station, "shipped");
  assert.ok(lineEvents(state).events.some((e) => e.kind === "close" && e.issue === 9 && e.text === "#9 closed"));
});

test("lineAt: an issue reopened after its close waits on you again while it is open (#1119)", () => {
  const state = closedWithoutMerge();
  state.events.append({ kind: "issue.closed", issue: 9, title: "Nine", pr: null }, min(5));
  state.snapshot.set(snapOf("o/r", [9], min(100)));
  const crate = stationsOf(lineAt(state, iso(min(200))), 9);
  assert.equal(crate.station, "approval");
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

test("lineAt: a crate whose runs were all a planner's is planOnly, and one implementer run ends that (#1770)", () => {
  const state = memoryState();
  walk(state, finish("p1", "planner", 7, null, 0, { status: "planned" }));
  walk(state, finish("p2", "planner", 8, null, 0, { status: "planned" }));
  // Issue 8 had an implementer that started and failed before any PR: its trail holds only the plan stamp.
  walk(state, { run: "i8", role: "implementer", issue: 8, pr: null, steps: [["queued", 20], ["starting", 20], ["running", 21], ["ended", 25]] });
  const crate = (line, issue) => line.crates.find((c) => c.issue === issue);
  const early = lineAt(state, new Date(min(15)).toISOString());
  assert.equal(crate(early, 7).planOnly, true);
  assert.equal(crate(early, 8).planOnly, true);
  const later = lineAt(state, new Date(min(30)).toISOString());
  assert.equal(crate(later, 7).planOnly, true);
  assert.equal("planOnly" in crate(later, 8), false);
});
