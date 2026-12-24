// The Full flow replay reducer (client/replay-state.ts): every transition AgentsTab.tsx dispatches.
import assert from "node:assert/strict";
import test from "node:test";
import type { LineData, ReplayEvent } from "../client/agents-line.ts";
import { initialReplay, replayReducer, type Replay, type ReplayAction } from "../client/replay-state.ts";

const run = (s: Replay, ...actions: ReplayAction[]) => actions.reduce(replayReducer, s);
const ev = (at: number): ReplayEvent => ({ at, clock: "", what: "" });
const events = [ev(10), ev(20), ev(30)];
const data = { crates: [] } as unknown as LineData;
const at = (t: number, s: Partial<Replay> = {}): Replay => ({ ...initialReplay, at: t, ...s });

test("scrub moves the replay and drops a pending auto-enter", () => {
  assert.deepEqual(run(initialReplay, { type: "pickRange", key: "week" }, { type: "scrub", at: 15 }), { ...initialReplay, rangeKey: "week", at: 15 });
});

test("play starts at the first event when live or at the end, and stays put in between", () => {
  assert.deepEqual(run(initialReplay, { type: "play", events }), at(10, { playing: true }));
  assert.deepEqual(run(at(30), { type: "play", events }), at(10, { playing: true }));
  assert.deepEqual(run(at(20), { type: "play", events }), at(20, { playing: true }));
  assert.equal(replayReducer(initialReplay, { type: "play", events: [] }), initialReplay, "no events: Play does nothing");
  assert.equal(run(at(20, { playing: true }), { type: "pause" }).playing, false);
});

test("next goes to the next event, or the first when live, and drops a pending auto-enter", () => {
  const armed = { ...initialReplay, enterKey: "day" };
  assert.deepEqual(run(armed, { type: "next", events }), at(10));
  assert.equal(run(at(10), { type: "next", events }).at, 20);
  assert.equal(run(at(30, { enterKey: "day" }), { type: "next", events }).at, 30, "after the last event it stays");
  assert.equal(run(at(30, { enterKey: "day" }), { type: "next", events }).enterKey, null);
  assert.equal(run(initialReplay, { type: "next", events: [] }).at, null);
});

test("goLive (Now) drops the time, Play, the frame, its error and a pending auto-enter", () => {
  const s = at(20, { playing: true, frame: { at: 20, data }, frameError: "x", enterKey: "week", rangeKey: "week", rangeOpen: true });
  assert.deepEqual(run(s, { type: "goLive" }), { ...initialReplay, rangeKey: "week", rangeOpen: true });
});

test("pickRange of another range goes live, closes the sheet and arms the auto-enter; the same range only closes the sheet", () => {
  const s = at(20, { playing: true, frame: { at: 20, data }, frameError: "x", rangeOpen: true });
  assert.deepEqual(run(s, { type: "pickRange", key: "week" }), { ...initialReplay, rangeKey: "week", enterKey: "week" });
  assert.deepEqual(run(s, { type: "pickRange", key: "day" }), { ...s, rangeOpen: false });
  assert.equal(run(initialReplay, { type: "setRangeOpen", open: true }).rangeOpen, true);
  assert.equal(run(s, { type: "setRangeOpen", open: false }).rangeOpen, false);
});

test("frameLoaded keeps the frame and clears the error; frameFailed keeps the frame and sets the error", () => {
  const loaded = run(at(20, { frameError: "x" }), { type: "frameLoaded", at: 20, data });
  assert.deepEqual(loaded.frame, { at: 20, data });
  assert.equal(loaded.frameError, null);
  const failed = run(loaded, { type: "frameFailed", error: "gone" });
  assert.equal(failed.frameError, "gone");
  assert.deepEqual(failed.frame, { at: 20, data });
});

test("retry clears the frame error in replay and changes nothing when live", () => {
  assert.equal(run(at(20, { frameError: "x" }), { type: "retry" }).frameError, null);
  const live = { ...initialReplay, frameError: "x" };
  assert.equal(replayReducer(live, { type: "retry" }), live);
});

test("enterReplay goes to the first event and clears the auto-enter; with no events it only clears", () => {
  const armed = { ...initialReplay, rangeKey: "week", enterKey: "week" };
  assert.deepEqual(run(armed, { type: "enterReplay", at: 10 }), { ...armed, enterKey: null, at: 10 });
  assert.deepEqual(run(armed, { type: "enterReplay", at: null }), { ...armed, enterKey: null });
});

test("stepEnd moves on to the next event; after the last, Last day goes live and another range stops", () => {
  assert.equal(run(at(10, { playing: true }), { type: "stepEnd", events }).at, 20);
  const dayEnd = at(30, { playing: true, frame: { at: 30, data } });
  assert.deepEqual(run(dayEnd, { type: "stepEnd", events }), initialReplay);
  const weekEnd = at(30, { playing: true, rangeKey: "week", frame: { at: 30, data } });
  assert.deepEqual(run(weekEnd, { type: "stepEnd", events }), { ...weekEnd, playing: false });
  assert.equal(replayReducer(initialReplay, { type: "stepEnd", events }), initialReplay, "live: nothing to step");
});
