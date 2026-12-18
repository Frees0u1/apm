// The engine's line history (workflow/lib/engine/history.mjs) must keep the shape of client/agents-line.ts: the key lists
// below are typed against the client's types, so a renamed or removed field breaks the compile, and a field the fold stops
// writing or adds breaks the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { handBacks, stampAt, type Crate, type EngineHead, type LineData, type Stamp, type StationState } from "../client/agents-line.ts";
import type { CardAgent } from "../shared/agents.ts";

// The engine is plain JavaScript with no declarations: its modules come in as `any`, and the types below are the client's.
const load = async (file: string) => import(file);
const { lineAt } = await load("../workflow/lib/engine/history.mjs");
const { createRun, newRun, transition } = await load("../workflow/lib/engine/runs.mjs");
const { memoryState } = await load("../workflow/lib/engine/state/index.mjs");

const keys = <T extends object>(k: Record<keyof T, true>) => Object.keys(k).sort();
const LINE = keys<LineData>({ crates: true, stations: true, engine: true, shipped: true, repo: true });
const CRATE = keys<Crate>({ issue: true, title: true, prs: true, station: true, agents: true, since: true, trail: true, waitsOnYou: true, paused: true });
const STAMP = keys<Stamp>({ station: true, outcome: true, at: true, pr: true });
const STATION = keys<StationState>({ station: true, word: true, tone: true, slots: true });
const HEAD = keys<EngineHead>({ word: true, tone: true, facts: true, running: true });
const AGENT = keys<CardAgent>({ id: true, name: true, role: true, provider: true, model: true, status: true, since: true, open: true });
const OPTIONAL = ["waitsOnYou", "paused"];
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
  const crate: Crate = line.crates[0];
  own(crate, CRATE, OPTIONAL);
  crate.trail.forEach((s) => own(s, STAMP));
  crate.agents.forEach((a) => own(a, AGENT));
  line.stations.forEach((s) => own(s, STATION));
  own(line.engine, HEAD);
  assert.equal(line.stations.length, 5);
  assert.equal(crate.agents[0].provider, "agy");

  // The client's own functions read the engine's output: the fail stamp is a verify -> implement hand-back.
  assert.equal(stampAt(crate, "verify")?.stamp.outcome, "fail");
  assert.deepEqual(handBacks(crate), [{ from: "verify", to: "implement" }]);
});
