// The host fault `paseo-transport` (workflow/lib/engine/host-health.mjs): repeated start failures on a connection error
// become one fact and one cause card in place of one stalled card for each run. Everything is fake: a temp state directory,
// a fake clock and no backend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { clearHostFault, evaluateHostHealth, hostFaultActive, isTransportStartFailure, noteGoodStart, noteTransportStartFailure, stallCauseOf, transportFaultConfig } from "../workflow/lib/engine/host-health.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";

const T0 = Date.parse("2026-12-19T10:00:00Z");
const MIN = 60_000;

function setup(t, transportFault = undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-host-fault-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const engine = { dir, state: filesState(dir), now: () => clock, config: transportFault ? { engine: { transportFault } } : {} };
  const fail = (n) => {
    const run = `r${n}`;
    noteTransportStartFailure(engine, { run }, clock);
    recordStall(engine.state, { key: `run:verifier:pr-${n}`, kind: "verifier", role: "verifier", pr: n, run, reason: "failed to start", retry: { job: { role: "verifier", pr: n } }, cause: "paseo-transport" }, clock);
  };
  const open = () => decisions.openDecisions(dir).map((d) => [d.kind, d.key.split("@")[0]]);
  const tickOnce = () => {
    const opened = evaluateHostHealth(engine, clock, { enqueue: (jobs) => engine.queued.push(...jobs) });
    return [...opened, ...openStallDecisions(engine, null, clock)];
  };
  engine.queued = [];
  return { dir, engine, fail, open, tickOnce, advance: (ms) => (clock += ms) };
}

test("N failures of different runs in the window record the fact and open one cause card; per-run cards stay shut", (t) => {
  const s = setup(t);
  s.fail(1);
  s.tickOnce();
  assert.deepEqual(s.open(), [["stalled", "stall:run:verifier:pr-1"]], "below N the stall card opens as today");
  s.advance(MIN);
  s.fail(2);
  s.advance(MIN);
  s.fail(3);
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), true);
  assert.deepEqual(s.open(), [["host-fault", "host-fault:paseo-transport"]], "one card; the earlier per-run card is dismissed");
  assert.equal(decisions.openDecisions(s.dir)[0].target, "host", "host-fault decision targets host");
  s.tickOnce();
  assert.equal(s.open().length, 1, "a later tick opens no second card");
  assert.equal(readStalls(s.engine.state).length, 3, "the stalls stay");
  s.advance(MIN);
  s.fail(4);
  s.tickOnce();
  assert.deepEqual(s.open(), [["host-fault", "host-fault:paseo-transport"]], "a stall that comes while the fact stands opens no card");
  assert.ok(s.engine.state.events.read({ kind: "host.fault" }).length === 1);
});

test("fewer than N runs, failures outside the window and repeated failures of one run record no fact", (t) => {
  const s = setup(t);
  s.fail(1);
  s.fail(2);
  noteTransportStartFailure(s.engine, { run: "r2" }, T0);
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), false, "two runs, and a run counts once");
  s.advance(11 * MIN);
  s.fail(3);
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), false, "the first two are older than the window");
  assert.deepEqual(s.open().map((d) => d[0]), ["stalled", "stalled", "stalled"]);
});

test("the first good start clears the fact, dismisses the card and retries each held stall once", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.fail(n);
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), true);
  s.advance(MIN);
  noteGoodStart(s.engine, s.engine.now());
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), false);
  assert.deepEqual(s.open(), [], "the card is dismissed and no per-run card opens");
  assert.deepEqual(s.engine.queued.map((j) => j.pr).sort(), [1, 2, 3], "one retry job for each held stall");
  assert.equal(readStalls(s.engine.state).length, 0);
  s.tickOnce();
  assert.equal(s.engine.queued.length, 3, "no second retry");
  assert.equal(s.engine.state.events.read({ kind: "host.fault.cleared" }).length, 1);
});

test("the retry answer is the maintainer's: an agent cannot give it and an unauthorized one is reopened", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.fail(n);
  s.tickOnce();
  const [card] = decisions.openDecisions(s.dir);
  assert.equal(card.options.find((o) => o.id === "retry").maintainerOnly, true);
  assert.throws(() => decisions.decide(s.dir, card.id, "retry", { by: "supervisor:abc", fromAgent: true, supervisorMode: "autopilot", now: T0 }), { code: "MAINTAINER_ONLY" });
  decisions.decide(s.dir, card.id, "retry", { by: "mallory", now: T0 });
  const answered = decisions.readDecision(s.dir, card.id);
  assert.deepEqual(applyDecision(s.engine, answered, { authorized: false, now: T0 }), []);
  assert.equal(decisions.readDecision(s.dir, card.id).status, "open", "reopened as rejected-unauthorized");
  assert.equal(hostFaultActive(s.engine.state), true);
  decisions.decide(s.dir, card.id, "retry", { by: "alice", maintainers: ["alice"], now: T0 });
  const jobs = applyDecision(s.engine, decisions.readDecision(s.dir, card.id), { authorized: true, now: T0 });
  assert.deepEqual(jobs.map((j) => j.pr).sort(), [1, 2, 3]);
  assert.equal(hostFaultActive(s.engine.state), false);
  assert.equal(decisions.readDecision(s.dir, card.id).status, "applied");
});

test("the wait answer keeps the fact and opens no second card", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.fail(n);
  s.tickOnce();
  const [card] = decisions.openDecisions(s.dir);
  decisions.decide(s.dir, card.id, "wait", { by: "alice", now: T0 });
  applyDecision(s.engine, decisions.readDecision(s.dir, card.id), { authorized: true, now: T0 });
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), true);
  assert.deepEqual(s.open(), []);
  assert.deepEqual(clearHostFault(s.engine, "test", T0).length, 3);
});

test("engine.transportFault sets the count and the window", (t) => {
  const s = setup(t, { failures: 2, windowMinutes: 3 });
  assert.deepEqual(transportFaultConfig(s.engine), { failures: 2, windowMinutes: 3 });
  s.fail(1);
  s.advance(4 * MIN);
  s.fail(2);
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), false, "the first failure is outside the 3-minute window");
  s.advance(MIN);
  s.fail(3);
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), true, "2 runs inside 3 minutes");
  assert.deepEqual(transportFaultConfig({ config: {} }), { failures: 3, windowMinutes: 10 });
});

test("only a run that failed to start on a connection error carries the cause", () => {
  const failed = { state: "failed", startRetries: [{ at: 1, error: "Transport closed (code 1006)" }], startFailedOn: "transport" };
  assert.equal(stallCauseOf(failed), "paseo-transport");
  assert.equal(isTransportStartFailure({ state: "failed", startRetries: [{ at: 1, error: "model not found" }] }), false);
  assert.equal(stallCauseOf({ state: "failed" }), null);
  assert.equal(stallCauseOf({ ...failed, state: "lost" }), null);
});

test("a wait answer keeps the fact, and the card comes back after the window", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.fail(n);
  s.tickOnce();
  const [card] = decisions.openDecisions(s.dir);
  decisions.decide(s.dir, card.id, "wait", { by: "alice", now: T0 });
  applyDecision(s.engine, decisions.readDecision(s.dir, card.id), { authorized: true, now: T0 });
  s.advance(9 * MIN);
  s.tickOnce();
  assert.deepEqual(s.open(), [], "quiet inside the window");
  s.advance(2 * MIN);
  s.tickOnce();
  assert.deepEqual(s.open(), [["host-fault", "host-fault:paseo-transport"]], "held work has a card again");
});

test("a wait answer to an older card does not defer a newer fact", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.fail(n);
  s.tickOnce();
  const [card] = decisions.openDecisions(s.dir);
  decisions.decide(s.dir, card.id, "wait", { by: "alice", now: T0 });
  const answered = decisions.readDecision(s.dir, card.id);
  s.advance(MIN);
  noteGoodStart(s.engine, s.engine.now());
  s.tickOnce();
  s.advance(MIN);
  for (const n of [4, 5, 6]) s.fail(n);
  s.tickOnce();
  applyDecision(s.engine, answered, { authorized: true, now: s.engine.now() });
  const fact = s.engine.state.doc("host-health").get(null).facts["paseo-transport"];
  assert.ok(fact.decision, "the newer fact keeps its open card");
  assert.equal(fact.quietUntil, undefined);
});

test("a held stall is retried once by a clear: when it fails again, its own card opens", (t) => {
  const s = setup(t);
  for (const n of [1, 2, 3]) s.fail(n);
  s.tickOnce();
  s.advance(MIN);
  noteGoodStart(s.engine, s.engine.now());
  s.tickOnce();
  assert.equal(s.engine.queued.length, 3);
  s.advance(MIN);
  for (const n of [1, 2, 3]) s.fail(n);
  s.tickOnce();
  assert.equal(hostFaultActive(s.engine.state), true, "the retried starts failed again: a new fact");
  s.advance(MIN);
  noteGoodStart(s.engine, s.engine.now());
  s.tickOnce();
  assert.equal(s.engine.queued.length, 3, "no second automatic retry");
  assert.equal(readStalls(s.engine.state).length, 3);
  assert.deepEqual(s.open().map((d) => d[0]), ["stalled", "stalled", "stalled"], "each stall now has its own card");
});

test("an old connection error does not give a later failure of another kind the cause", () => {
  const run = { state: "failed", startRetries: [{ at: 1, error: "Transport closed (code 1006)" }], note: "start failed: build error" };
  assert.equal(stallCauseOf(run), null, "no mark: launch.mjs set none");
  assert.equal(stallCauseOf({ ...run, startFailedOn: "transport" }), "paseo-transport");
});
