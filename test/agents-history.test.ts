// The engine's line history (workflow/lib/engine/history.mjs) must keep the shape of client/agents-line.ts: the key lists
// below are typed against the client's types, so a renamed or removed field breaks the compile, and a field the fold stops
// writing or adds breaks the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { handBacks, stampAt, type Crate, type EngineHead, type LineData, type Stamp, type StationState } from "../client/agents-line.ts";
import type { CardAgent } from "../shared/agents.ts";
import { isoTimeSchema, lineAtSchema, lineEventsSchema } from "../shared/agents-line.ts";

// The engine is plain JavaScript with no declarations: its modules come in as `any`, and the types below are the client's.
const load = async (file: string) => import(file);
const { lineAt, lineEvents } = await load("../workflow/lib/engine/history.mjs");
const { createRun, newRun, transition } = await load("../workflow/lib/engine/runs.mjs");
const { memoryState } = await load("../workflow/lib/engine/state/index.mjs");

const keys = <T extends object>(k: Record<keyof T, true>) => Object.keys(k).sort();
const LINE = keys<LineData>({ crates: true, stations: true, engine: true, shipped: true, shipItems: true, repo: true, supervisor: true });
const CRATE = keys<Crate>({ issue: true, title: true, prs: true, station: true, agents: true, since: true, trail: true, waitsOnYou: true, paused: true, approval: true, rework: true, reviewSkip: true, merge: true, idle: true });
const STAMP = keys<Stamp>({ station: true, outcome: true, at: true, pr: true });
const STATION = keys<StationState>({ station: true, word: true, tone: true, slots: true });
// The replayed engine carries string facts only; `chips` belongs to the live booth.
const HEAD = keys<Omit<EngineHead, "chips">>({ word: true, tone: true, facts: true, running: true });
const AGENT = keys<CardAgent>({ id: true, run: true, name: true, role: true, provider: true, model: true, status: true, since: true, open: true });
const OPTIONAL = ["waitsOnYou", "paused", "approval", "rework", "reviewSkip", "merge", "idle"];
const min = (n: number) => Date.parse("2026-12-10T10:00:00Z") + n * 60_000;

function walk(state: unknown, run: string, role: string, steps: [string, number, object?][]) {
  createRun(state, newRun({ run, role, issue: 7, pr: 30, provider: "agy:gemini", startedBy: { kind: "engine" } }, min(steps[0][1])), min(steps[0][1]));
  for (const [to, m, patch] of steps.slice(1)) transition(state, run, to, { backend: { kind: "memory", agentId: "a" }, ...patch }, min(m));
}

test("lineAt keeps the shape of LineData, Crate, Stamp, StationState, EngineHead and CardAgent", () => {
  const state = memoryState();
  const done = (run: string, role: string, from: number, result: object) =>
    walk(state, run, role, [["queued", from], ["starting", from], ["running", from + 1], ["ended", from + 2], ["reported", from + 3, { result }], ["recorded", from + 4]]);
  done("i1", "implementer", 0, { status: "awaiting-approval" });
  done("v1", "verifier", 10, { status: "fail" });
  walk(state, "i2", "implementer", [["queued", 20], ["starting", 20], ["running", 21]]);
  const line: LineData = lineAt(state, new Date(min(25)).toISOString());

  const own = (o: object, want: string[], optional: string[] = []) => {
    const got = Object.keys(o).sort();
    assert.deepEqual(got.filter((k) => !optional.includes(k)), want.filter((k) => !optional.includes(k)));
    assert.ok(got.every((k) => want.includes(k)), `unknown field in ${got}`);
  };
  own(line, [...LINE, "at", "range", "truncated"], ["at", "range", "truncated"]);
  assert.equal(line.supervisor, null);
  const crate: Crate = line.crates[0];
  own(crate, CRATE, OPTIONAL);
  crate.trail.forEach((s) => own(s, STAMP));
  crate.agents.forEach((a) => own(a, AGENT));
  line.stations.forEach((s) => own(s, STATION));
  own(line.engine, HEAD);
  assert.equal(line.stations.length, 6);
  assert.equal(crate.agents[0].provider, "agy");
  // The robot names its run: `id` is the Paseo agent ("a" here), so the run id is its own field.
  assert.equal(crate.agents[0].id, "a");
  assert.equal(crate.agents[0].run, "i2");

  // The client's own functions read the engine's output: the fail stamp is a verify -> implement hand-back.
  assert.equal(stampAt(crate, "verify")?.stamp.outcome, "fail");
  assert.deepEqual(handBacks(crate), [{ from: "verify", to: "implement" }]);
});

test("after implement the crate waits at review, and a recorded skip needs the event's reason without a review lookup", () => {
  const state = memoryState();
  const done = (run: string, role: string, from: number, result: object) =>
    walk(state, run, role, [["queued", from], ["starting", from], ["running", from + 1], ["ended", from + 2], ["reported", from + 3, { result }], ["recorded", from + 4]]);
  done("p1", "planner", 0, { status: "planned" });
  done("i1", "implementer", 10, { status: "awaiting-approval" });
  const line: LineData = lineAt(state, new Date(min(16)).toISOString());
  assert.equal(line.crates[0].station, "review");
  assert.ok(!("reviewSkip" in line.crates[0]));
  // A reason-less skip with no review record to read stays unknown.
  state.events.append({ kind: "review.planned", pr: 30, issue: 7, head: "a".repeat(40), reviewers: 0 }, min(15));
  assert.ok(!("reviewSkip" in lineAt(state, new Date(min(16)).toISOString()).crates[0]));
  // The event's own reason is enough: no review record is read.
  state.events.append({ kind: "review.planned", pr: 30, issue: 7, head: "a".repeat(40), reviewers: 0, reason: "self-review is enough" }, min(17));
  assert.deepEqual(lineAt(state, new Date(min(18)).toISOString()).crates[0].reviewSkip, { pr: 30, at: min(17), reason: "self-review is enough" });
  // The shared schema keeps the skip, so the board RPCs parse a skipping line.
  const parsed = lineAtSchema.parse(JSON.parse(JSON.stringify(lineAt(state, new Date(min(18)).toISOString()))));
  assert.deepEqual(parsed.crates[0].reviewSkip, { pr: 30, at: min(17), reason: "self-review is enough" });
});

test("the shared schemas parse the real lineAt and lineEvents output of the engine (#1030)", () => {
  const state = memoryState();
  const done = (run: string, role: string, from: number, result: object) =>
    walk(state, run, role, [["queued", from], ["starting", from], ["running", from + 1], ["ended", from + 2], ["reported", from + 3, { result }], ["recorded", from + 4]]);
  done("i1", "implementer", 0, { status: "awaiting-approval" });
  done("v1", "verifier", 10, { status: "fail" });
  walk(state, "i2", "implementer", [["queued", 20], ["starting", 20], ["running", 21]]);
  const at = lineAtSchema.parse(JSON.parse(JSON.stringify(lineAt(state, new Date(min(25)).toISOString()))));
  assert.equal(at.crates[0].trail[0].station, "implement");
  const events = lineEventsSchema.parse(JSON.parse(JSON.stringify(lineEvents(state, { issue: 7 }))));
  assert.ok(events.events.length > 0 && events.events.every((e) => e.issue === 7));
  const empty = lineEventsSchema.parse(JSON.parse(JSON.stringify(lineEvents(memoryState())))).range;
  assert.equal(empty.from, null);
  assert.match(empty.to, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(at.range.to, /^\d{4}-\d{2}-\d{2}$/);
});

test("LineData without a supervisor field (an older engine) parses with supervisor null (#1122)", () => {
  const old = JSON.parse(JSON.stringify(lineAt(memoryState(), new Date(min(1)).toISOString())));
  delete old.supervisor;
  assert.equal(lineAtSchema.parse(old).supervisor, null);
  old.supervisor = { agentId: "s1", provider: "claude", mode: "autopilot", since: null };
  assert.equal(lineAtSchema.parse(old).supervisor?.status, "running");
});

test("isoTimeSchema accepts a time and refuses a value that could be read as a CLI flag (#1030)", () => {
  assert.equal(isoTimeSchema.safeParse("2026-12-18T00:00:00.000Z").success, true);
  for (const bad of ["--issue", "-1", "--since-merge 1", "2026-13-45x"]) assert.equal(isoTimeSchema.safeParse(bad).success, false, bad);
  assert.equal(isoTimeSchema.safeParse("").success, false);
});
