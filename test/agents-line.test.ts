import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { bobPhase, BOOTH_ROBOT_H, ROBOT, robotBox, robotsW, CHIP, chipBox, chipDy, STAMP_CHIP_DY, logRows, handBackTone, stampStyle, hasIdleHead, IDLE_HEAD, idleLabel, idleText, liveLanes, approvalMark, holdsForYou, laneBoxes, FACTORY, lineRefresher, agentsFullOn, agentsFullPlace, escapeLeavesFull, DEFAULT_SPEED, nextSpeed, readSpeed, refreshGate, reworkLoop, SHIP_BELT_GAP, SHIP_BELT_LIMIT, SHIP_BELT_PAD, SHIP_OVERFLOW_W, shipAnimates, shipBackwardAfter, shipBeltWidth, shipBeltWindow, shipCrateSettleTargets, shipCrateSize, shipLabel, shipSlotX, SPEEDS, stepMs, STATIONS, writeSpeed, arrivals, bandTop, FLAG_GAP, handBackLoop, laneDraw, laneTops, LOOP_X, loopChevron, mergeRuns, ROW_PAD, pileTop, PILE_BACK, wrapsOnShip, drawnCrew, eventAt, frameScheduler, handBacks, laneOrder, lanes, lineGeometry, nearestEvent, nextEventAt, parseIssueInput, pendingEnterKey, PRESET_RANGES, queueCounts, rangeQuery, replayEvents, shouldEnterReplay, skipAt, stampAt, taskLifeDraft, trackStops, trackTicks, validRangeKey, visitsNow, type Crate, type LaneBox, type LaneDraw, type LineData, type Rect, type ShipItem, type Stamp, type Station } from "../client/agents-line.ts";
import { contrast, parse } from "../client/tint.ts";
import { shipBrief } from "../client/task-brief.ts";
import { BOB_MS, bobCurve, CHIP_IN_DELAY, CHIP_IN_MS, dropLeaving, mergePresence, RIDER_DROP, RIDER_DROP_MS } from "../client/motion-tokens.ts";
import { AGENT_COLORS, visibleAgents, type AgentStatus, type CardAgent } from "../shared/agents.ts";

const agent = (id: string, status: AgentStatus = "running"): CardAgent =>
  ({ id, name: id, role: "implementer", provider: "claude", model: null, status, since: null, open: "self" });
const crate = (issue: number, station: Crate["station"], since: number, agents: CardAgent[] = [], trail: Stamp[] = [], waitsOnYou = false): Crate =>
  ({ issue, title: `t${issue}`, prs: [], station, agents, since, trail, waitsOnYou });
const ok = (station: Stamp["station"], pr: number | null = null): Stamp => ({ station, outcome: "done", at: 0, pr });
const fail = (station: Stamp["station"], pr: number | null = null): Stamp => ({ station, outcome: "fail", at: 0, pr });
const line = (crates: Crate[]): LineData => ({ crates, stations: [], engine: { word: "Running", tone: "ok", facts: [], running: true }, shipped: 0, shipItems: [], repo: [], supervisor: null });

test("the line is six station rows under the lane heads and above the Shipped row; a row is as tall as its tallest cell group", () => {
  const g = lineGeometry(true, 390);
  assert.deepEqual([bandTop(g, 0), bandTop(g, 5), bandTop(g, 6), g.height], [36, 516, 612, 662]);
  assert.ok(g.headH <= 36 && g.binH === 50);
  // The tallest group: the Approval mark with its line (18 + 1 + 10), 1 px, the robots (33) and the crate (29), with 2 px above and below.
  assert.equal(g.bandH, 2 * ROW_PAD + 18 + 1 + 10 + FLAG_GAP + 33 + 29);
  assert.equal(g.bandH, 96);
  // The crate holds its stencil (line 13), a 1 px gap and the PR sticker (line 11) inside its 2 px border.
  assert.ok(g.crateH - 4 >= 13 + 1 + 11);
  const w = lineGeometry(false, 964);
  assert.deepEqual([w.side, w.laneW, w.fit, w.headH, w.bandH, w.binH], [152, 100, 8, 44, 2 * ROW_PAD + 24 + 2 + 11 + FLAG_GAP + 43 + 36, 56]);
  assert.equal(w.bandH, 121);
});

test("live lanes never fold, a lane with no agent grows the head, and replay keeps the fold", () => {
  const many = Array.from({ length: 12 }, (_, n) => ({ ...crate(n + 1, "plan", n), idle: { status: "Waiting for dispatch", reason: null, tone: "muted" as const } }));
  const g = lineGeometry(true, 390);
  assert.equal(liveLanes(g, many).lanes.length, 12);
  assert.equal(liveLanes(g, many).queue.length, 0);
  assert.ok(lanes(g, many, false).queue.length > 0); // replay: the quiet crates fold
  // Shipped crates have no lane and no idle head.
  assert.equal(liveLanes(g, [crate(1, "shipped", 0)]).lanes.length, 0);
  assert.equal(hasIdleHead(many), true);
  assert.equal(hasIdleHead([crate(1, "plan", 0, [agent("a")])]), false);
  assert.equal(hasIdleHead([{ ...many[0], station: "shipped" }]), false);
  // The head grows by one single-line IDLE_HEAD on both layouts; every band moves with it and the default stays as it was.
  assert.equal(IDLE_HEAD, 16);
  for (const compact of [true, false]) {
    const base = lineGeometry(compact, 964);
    const tall = lineGeometry(compact, 964, true);
    assert.equal(tall.headH, base.headH + IDLE_HEAD);
    assert.equal(tall.height, base.height + IDLE_HEAD);
    assert.equal(bandTop(tall, 0), tall.headH);
    assert.deepEqual([tall.bandH, tall.binH, tall.laneW], [base.bandH, base.binH, base.laneW]);
  }
  assert.equal(idleLabel(many[0]), "Waiting for dispatch");
  assert.equal(idleLabel({ ...many[0], idle: { status: "Waiting for dispatch", reason: "", tone: "muted" } }), "Waiting for dispatch");
  assert.equal(idleLabel({ ...many[0], idle: { status: "Waiting for dispatch", reason: "Waits on you", tone: "warn" } }), "Waits on you");
  assert.equal(idleLabel(crate(1, "plan", 0)), null);
  assert.equal(idleText(many[0]), "Waiting for dispatch");
  assert.equal(idleText({ ...many[0], idle: { status: "Waiting for dispatch", reason: "Held: freeze", tone: "warn" } }), "Waiting for dispatch: Held: freeze");
  assert.equal(idleText(crate(1, "plan", 0)), null);
});

test("on a phone at least three lanes show in full and they share the width: no lane is cut off at the edge", () => {
  for (const width of [320, 360, 390, 430, 600]) {
    const g = lineGeometry(true, width);
    assert.ok(g.fit >= 3, `fit at ${width}`);
    assert.ok(g.side + g.fit * g.laneW <= width, `fit lanes inside ${width}`);
    assert.ok(width - g.side - g.fit * g.laneW < g.fit, `no spare lane width at ${width}`); // only rounding is left over
  }
  assert.ok(lineGeometry(true, 430).laneW >= lineGeometry(true, 390).laneW || lineGeometry(true, 430).fit > lineGeometry(true, 390).fit);
});

test("a station row's crate group (the crate and its robots) and a queue pile are centered in the row; shipped, in the bin", () => {
  const g = lineGeometry(true, 390);
  const none = { stamps: [], skip: false, approval: null, hold: false, merging: false, rework: false };
  assert.equal(laneTops(g, "plan", false, none).crate, 36 + 34);
  assert.equal(laneTops(g, "merge", false, none).crate, 516 + 34);
  assert.equal(laneTops(g, "shipped", false, none).crate, 612 + 10.5);
  for (const compact of [true, false]) {
    const w = lineGeometry(compact, 390);
    STATIONS.forEach((s, i) => {
      const row = bandTop(w, i);
      const mid = row + w.bandH / 2;
      for (const riders of [false, true]) {
        const top = laneTops(w, s, riders, none).crate - (riders ? w.riderH : 0);
        const h = w.crateH + (riders ? w.riderH : 0);
        assert.ok(Math.abs(top + h / 2 - mid) <= 1, `${s} crate group centered, riders ${riders}, compact ${compact}`);
        assert.ok(top >= row && top + h <= row + w.bandH, `${s} crate group in the row, riders ${riders}, compact ${compact}`);
      }
      // A queue pile (front crate and back plates) is one group, centered in its row.
      const top = pileTop(w, s) - PILE_BACK;
      assert.ok(Math.abs(top + (w.crateH + PILE_BACK) / 2 - mid) <= 1 && top >= row && top + w.crateH + PILE_BACK <= row + w.bandH, `${s} pile centered, compact ${compact}`);
    });
  }
});

test("the Merging card and the Rework pill never show together: while a merge runs the Merge cell shows the card", () => {
  const g = lineGeometry(true, 390);
  const d = { stamps: [], skip: false, approval: null, hold: false, merging: true, rework: true };
  const t = laneTops(g, "merge", false, d);
  assert.notEqual(t.card, null);
  assert.equal(t.rework, null);
  // Elsewhere (no merge runs at Merge) the Rework pill stands in the Merge cell.
  assert.notEqual(laneTops(g, "implement", false, d).rework, null);
  assert.notEqual(laneTops(g, "merge", false, { ...d, merging: false }).rework, null);
});

test("laneDraw reads a crate's marks: the PR of each stamp, the hold only without an Approval mark, the Rework mark", () => {
  const c: Crate = { ...crate(7, "approval", 0, [], [ok("plan"), ok("implement", 230), fail("verify", 230), ok("implement", 230)], true), rework: { pr: 230, at: 0 } };
  const d = laneDraw(c, c.station, 0);
  assert.deepEqual(d.stamps, [{ station: "plan", pr: false, visits: 1 }, { station: "implement", pr: true, visits: 2 }, { station: "verify", pr: true, visits: 1 }]);
  assert.equal(d.hold, true);
  assert.equal(d.rework, true);
  assert.equal(d.visits, 1);
  const at = new Date(0).toISOString();
  assert.equal(laneDraw({ ...c, approval: { state: "Awaiting approval", by: null, actor: null, pr: 230, head: "h", at } }, "approval", 0).hold, false);
});

test("mid-glide, the lane draws one stamp set and the hand-back loop starts and ends at marks it draws", () => {
  // Verify failed: the crate is back at Implement but still glides from Verify, where its marks stay until it settles.
  const c = crate(8, "implement", 0, [], [ok("plan"), ok("implement", 230), ok("review", 230), fail("verify", 230)]);
  assert.deepEqual(handBacks(c).map((h) => [h.from, h.to]), [["verify", "implement"]]);
  for (const compact of [true, false]) {
    const g = lineGeometry(compact, compact ? 380 : 1280);
    // The stamp of the station the crate is at stays out of the lane, mid-glide (`rest` is Verify) and settled.
    const d = laneDraw(c, "verify", 0);
    assert.deepEqual(d.stamps.map((s) => s.station), ["plan", "review", "verify"]);
    assert.deepEqual(laneDraw(c, "implement", 0).stamps.map((s) => s.station), ["plan", "review", "verify"]);
    const boxes = laneBoxes(g, d);
    const l = handBackLoop(g, boxes, "verify", "implement");
    // The loop starts at the failed Verify stamp, which the lane draws, and ends on the conveyor of the empty Implement cell.
    const stamp = boxes.find((b) => b.item === "stamp" && b.cell === "verify")!;
    assert.deepEqual([l.bottomEnd, l.bottom], [stamp.x, stamp.y + stamp.h / 2]);
    assert.equal(boxes.some((b) => b.cell === "implement"), false);
    assert.deepEqual([l.topEnd, l.top], [(g.laneW - g.track) / 2, bandTop(g, STATIONS.indexOf("implement")) + g.bandH / 2]);
  }
});

test("the Merging pill is for a crate with an active merge at Merge only; only a crate that just shipped wraps, and only when it animates", () => {
  const merge = { pr: 7 } as unknown as Crate["merge"];
  assert.equal(mergeRuns({ merge, station: "merge" }), true);
  assert.equal(mergeRuns({ merge: undefined, station: "merge" }), false);
  assert.equal(mergeRuns({ merge, station: "approval" }), false);
  assert.equal(wrapsOnShip(true, true), true);
  assert.equal(wrapsOnShip(false, true), false);
  for (const o of [{ first: true, backward: false, reduceMotion: false }, { first: false, backward: true, reduceMotion: false }, { first: false, backward: false, reduceMotion: true }]) {
    assert.equal(wrapsOnShip(true, shipAnimates(o)), false, JSON.stringify(o));
  }
});

test("replay speed: starts at 10x, the button cycles 1, 5, 10, 30, 60 and wraps, a step takes 1600 ms over the speed", () => {
  assert.equal(DEFAULT_SPEED, 10);
  assert.equal(readSpeed(), 10);
  assert.deepEqual([...SPEEDS], [1, 5, 10, 30, 60]);
  assert.deepEqual([1, 5, 10, 30, 60].map(nextSpeed), [5, 10, 30, 60, 1]);
  assert.equal(stepMs(1), 1600);
  assert.equal(stepMs(10), 160);
  assert.equal(stepMs(60), 1600 / 60);
});

test("the chosen replay speed is kept for the session: a read after a write gives the new speed", () => {
  writeSpeed(30);
  assert.equal(readSpeed(), 30);
  writeSpeed(DEFAULT_SPEED);
  assert.equal(readSpeed(), 10);
});

test("lanes: needs you first, then the crates with a robot (newest first), then the furthest along and longest waiting", () => {
  const order = laneOrder([
    crate(1, "plan", 10, [agent("a")]), crate(2, "review", 50, [agent("b")]), crate(3, "implement", 90, [agent("c", "attention")]),
    crate(4, "merge", 70, [], [], true), crate(5, "review", 20, [agent("d")]),
  ]).map((c) => c.issue);
  assert.deepEqual(order, [4, 3, 2, 5, 1]);
  const quiet = laneOrder([crate(6, "plan", 5), crate(7, "merge", 9), crate(8, "merge", 3), crate(9, "implement", 99, [agent("e")])]).map((c) => c.issue);
  assert.deepEqual(quiet, [9, 8, 7, 6]);
});

test("when the lanes do not fit, the quiet crates fold into the queue; opened, every crate has a lane; shipped ones never do", () => {
  const g = lineGeometry(true, 300); // 3 lanes fit
  const crates = [crate(1, "plan", 0, [agent("a")]), crate(2, "plan", 1), crate(3, "implement", 2), crate(4, "verify", 3, [], [], true), crate(5, "shipped", 4)];
  const folded = lanes(g, crates, false);
  assert.deepEqual([folded.lanes.map((c) => c.issue), folded.queue.map((c) => c.issue)], [[4, 1], [3, 2]]);
  assert.deepEqual(queueCounts(folded.queue), [1, 1, 0, 0, 0, 0]);
  assert.deepEqual(lanes(g, crates, true).lanes.map((c) => c.issue), [4, 1, 3, 2]);
  assert.deepEqual(lanes(g, crates.slice(0, 3), false), { lanes: laneOrder(crates.slice(0, 3)), queue: [] });
});

test("the stations run plan, implement, review, verify, approval, merge: review comes before verify", () => {
  assert.deepEqual([...STATIONS], ["plan", "implement", "review", "verify", "approval", "merge"]);
});

test("a recorded zero-reviewer plan shows Skip at the review station; only a stamp of the same PR wins over the skip", () => {
  const skip = { pr: 241, at: 0, reason: "self-review is enough" };
  assert.deepEqual(skipAt({ ...crate(219, "implement", 0), reviewSkip: skip }), skip);
  assert.deepEqual(skipAt({ ...crate(219, "review", 0), reviewSkip: skip }), skip, "the pill shows while the crate waits at review");
  assert.equal(skipAt({ ...crate(219, "verify", 0, [], [ok("review", 241)]), reviewSkip: skip }), null, "a review that ran wins");
  assert.deepEqual(skipAt({ ...crate(219, "verify", 0, [], [ok("review", 240)]), reviewSkip: skip }), skip, "a stamp of an earlier PR does not hide the later PR's skip");
  assert.equal(skipAt(crate(219, "verify", 0)), null, "a pending or unknown review shows no Skip");
});

test("a lane's stamps: the last one at each station and how often the crate passed it; the crate counts its own visit", () => {
  const c = crate(212, "verify", 0, [], [ok("plan"), ok("implement", 230), fail("verify", 230), ok("implement", 236)]);
  assert.deepEqual(stampAt(c, "implement"), { stamp: ok("implement", 236), index: 3, visits: 2 });
  assert.equal(stampAt(c, "review"), null);
  assert.equal(visitsNow(c), 2);
});

test("a failed verdict followed by an earlier station is a hand-back up the lane; a failure still at its station is not yet", () => {
  assert.deepEqual(handBacks(crate(1, "verify", 0, [], [ok("plan"), ok("implement"), fail("verify"), ok("implement")])), [{ from: "verify", to: "implement" }]);
  assert.deepEqual(handBacks(crate(1, "implement", 0, [], [ok("plan"), ok("implement"), ok("verify"), fail("review")])), [{ from: "review", to: "implement" }]);
  assert.deepEqual(handBacks(crate(1, "review", 0, [], [ok("plan"), ok("implement"), ok("verify")])), []);
});

test("review findings are a yellow warning (stamp and hand-back); a failed verify and a merge rework stay red", () => {
  assert.deepEqual(stampStyle({ station: "review", outcome: "fail" }), { tone: "warn", icon: "TriangleAlert", label: "findings" });
  assert.deepEqual(stampStyle({ station: "review", outcome: "done" }), { tone: "ok", icon: "Check", label: "done" });
  assert.deepEqual(stampStyle({ station: "verify", outcome: "fail" }), { tone: "danger", icon: "X", label: "failed" });
  assert.equal(handBackTone("review"), "warn");
  assert.equal(handBackTone("verify"), "danger");
  assert.equal(handBackTone("merge"), "danger");
});

test("new crates, robots and stamps and the crates that just shipped count only against an earlier frame", () => {
  const before = line([crate(1, "plan", 0, [agent("a")]), crate(9, "merge", 0)]);
  const none = { crates: new Set(), robots: new Set(), stamps: new Set(), left: new Set(), ships: new Set() };
  assert.deepEqual(arrivals(null, before), none);
  const after: LineData = {
    ...line([crate(1, "implement", 0, [agent("b")], [ok("plan")]), crate(2, "plan", 5), crate(9, "shipped", 0, [], [ok("merge")])]),
    shipItems: [{ pr: 90, issue: 9, title: "t9", at: "2026-12-11T10:00:00.000Z" }],
  };
  assert.deepEqual(arrivals(before, after), { crates: new Set([2]), robots: new Set(["1/b"]), stamps: new Set(["1/0", "9/0"]), left: new Set([9]), ships: new Set([90]) });
  assert.deepEqual(arrivals(after, after), none);
});

test("the event at a time is the last one at or before it", () => {
  const events = [10, 20, 30].map((at) => ({ at, clock: "", what: "" }));
  assert.deepEqual([eventAt(events, 5), eventAt(events, 10), eventAt(events, 25), eventAt(events, 99)], [-1, 0, 1, 2]);
});

test("the log rows are the last twelve events up to a time, newest first; the first row is the current event", () => {
  const events = Array.from({ length: 20 }, (_, n) => ({ at: (n + 1) * 10, clock: `c${n}`, what: `w${n}` }));
  const rows = logRows(events, 150);
  assert.equal(rows.length, 12);
  assert.deepEqual([rows[0].at, rows[11].at], [150, 40]);
  assert.deepEqual(logRows(events, 35).map((e) => e.at), [30, 20, 10]);
  assert.deepEqual(logRows(events, 5), []);
  assert.deepEqual(logRows([], 5), []);
});

test("the scrubber caps a long quiet gap and marks it broken; now sits at the right end", () => {
  const events = [0, 10, 1000].map((at) => ({ at, clock: "", what: "" }));
  const { x, broken } = trackStops(events, 1010, 20);
  // Spans: 10, 20 (capped from 990), 10: total 40.
  assert.deepEqual(x, [0, 0.25, 0.75]);
  assert.deepEqual(broken, [false, true, false]);
  assert.deepEqual(trackStops([], 5, 20), { x: [], broken: [] });
});

test("line events become replay events oldest first; an unreadable time is dropped", () => {
  const ev = (at: string, text: string) => ({ at, kind: "k", issue: null, pr: null, role: null, station: null, run: null, outcome: null, provider: null, text });
  const out = replayEvents([ev("2026-12-11T10:00:00Z", "b"), ev("nonsense", "x"), ev("2026-12-11T09:00:00Z", "a"), ev("2026-12-11T10:00:00Z", "c")]);
  assert.deepEqual(out.map((e) => [e.at, e.what]), [[Date.parse("2026-12-11T09:00:00Z"), "a"], [Date.parse("2026-12-11T10:00:00Z"), "b"], [Date.parse("2026-12-11T10:00:00Z"), "c"]]);
  assert.match(out[0].clock, /^\d\d:\d\d$/);
  assert.deepEqual(replayEvents([]), []);
});

test("a replay event keeps its kind, issue and PR, and the next event is the first one after a time", () => {
  const ev = { at: "2026-12-11T09:00:00Z", kind: "merge", issue: 212, pr: 230, role: null, station: null, run: null, outcome: null, provider: null, text: "PR 230 merged" };
  const [e] = replayEvents([ev]);
  assert.deepEqual([e.kind, e.issue, e.pr], ["merge", 212, 230]);
  const events = [10, 20, 30].map((at) => ({ at, clock: "", what: "" }));
  assert.deepEqual([nextEventAt(events, 5), nextEventAt(events, 10), nextEventAt(events, 29), nextEventAt(events, 30)], [10, 20, 30, null]);
});

test("a busy day merges into a bounded number of ticks; each jumps to its last event", () => {
  const events = Array.from({ length: 1700 }, (_, n) => ({ at: n * 1000, clock: "", what: "" }));
  const { x } = trackStops(events, 1700 * 1000, 30 * 60_000);
  const ticks = trackTicks(x, 300, 8);
  assert.ok(ticks.length <= Math.ceil(300 / 8) + 1, `${ticks.length} ticks`);
  assert.equal(ticks.reduce((s, t) => s + t.count, 0), 1700);
  assert.equal(ticks[ticks.length - 1].last, 1699);
  // Events far apart stay single ticks.
  assert.deepEqual(trackTicks([0, 0.5, 1], 300, 8).map((t) => t.count), [1, 1, 1]);
  assert.deepEqual(trackTicks([], 300, 8), []);
});

test("the knob snaps to the nearest event", () => {
  assert.equal(nearestEvent([0, 0.25, 0.75], 0.3), 1);
  assert.equal(nearestEvent([0, 0.25, 0.75], 0.9), 2);
  assert.equal(nearestEvent([], 0.5), -1);
});

// A read the test finishes by hand: `reads` holds each asked time with its resolver.
function harness() {
  const reads: { at: number; ok(v: string): void; no(e: Error): void }[] = [];
  const shown: [number, string][] = [];
  const failed: string[] = [];
  const s = frameScheduler<string>(
    (at) => new Promise((ok, no) => { reads.push({ at, ok, no }); }),
    (at, f) => shown.push([at, f]),
    (e) => failed.push((e as Error).message),
  );
  return { reads, shown, failed, s };
}
const tick = () => new Promise((r) => setImmediate(r));

test("the scheduler runs one read at a time and then reads the newest time asked for", async () => {
  const { reads, shown, s } = harness();
  s.want(1); s.want(2); s.want(3);
  assert.deepEqual(reads.map((r) => r.at), [1]);
  reads[0].ok("a"); await tick();
  assert.deepEqual(reads.map((r) => r.at), [1, 3]);
  assert.deepEqual(shown, [[1, "a"]]);
  reads[1].ok("c"); await tick();
  assert.deepEqual(shown, [[1, "a"], [3, "c"]]);
  assert.equal(reads.length, 2);
  s.want(3); assert.equal(reads.length, 2);
});

test("a read that ends after idle is not shown, and what was wanted is dropped", async () => {
  const { reads, shown, s } = harness();
  s.want(1); s.want(2); s.idle();
  reads[0].ok("a"); await tick();
  assert.deepEqual(shown, []);
  assert.equal(reads.length, 1);
  s.want(1); await tick();
  assert.deepEqual(reads.map((r) => r.at), [1, 1]);
});

test("a failed read keeps the frame shown and is not retried until asked again", async () => {
  const { reads, shown, failed, s } = harness();
  s.want(1); reads[0].ok("a"); await tick();
  s.want(2); reads[1].no(new Error("boom")); await tick();
  assert.deepEqual(failed, ["boom"]);
  assert.equal(reads.length, 2);
  s.want(2); assert.equal(reads.length, 3);
  reads[2].ok("b"); await tick();
  assert.deepEqual(shown, [[1, "a"], [2, "b"]]);
});

test("a read that fails after a newer time was asked for is not reported, and the newer time is read", async () => {
  const { reads, shown, failed, s } = harness();
  s.want(1); s.want(2);
  reads[0].no(new Error("boom")); await tick();
  assert.deepEqual(failed, []);
  assert.deepEqual(reads.map((r) => r.at), [1, 2]);
  reads[1].ok("b"); await tick();
  assert.deepEqual(shown, [[2, "b"]]);
});

test("with a debounce, times asked for within one window cause one read, for the newest time (#1169)", async () => {
  const timers: (() => void)[] = [];
  const cleared: unknown[] = [];
  const reads: number[] = [];
  const shown: number[] = [];
  const s = frameScheduler<string>(
    (at) => { reads.push(at); return Promise.resolve("f"); },
    (at) => shown.push(at),
    () => {},
    { debounceMs: 150, setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: (h) => cleared.push(h) },
  );
  s.want(1, true); s.want(2, true); s.want(3, true);
  assert.deepEqual(reads, [], "nothing is read inside the window");
  assert.deepEqual(cleared, [1, 2], "each newer time replaces the timer before it");
  timers[2]();
  assert.deepEqual(reads, [3]);
  await tick();
  assert.deepEqual(shown, [3]);
  s.want(4, true); s.idle();
  assert.deepEqual(cleared.slice(2), [4], "idle drops the timer");
  assert.deepEqual(reads, [3]);
});

test("a push while a read runs is kept, and exactly one more read follows when the reads end (#1169)", () => {
  const g = refreshGate();
  assert.equal(g.push(), true, "idle: read now");
  assert.equal(g.setBusy(true), false);
  assert.equal(g.push(), false, "a read runs: keep the push");
  assert.equal(g.push(), false, "a second push joins the first");
  assert.equal(g.setBusy(false), true, "the reads ended: one more read");
  assert.equal(g.setBusy(true), false);
  assert.equal(g.setBusy(false), false, "nothing was pushed during this one");
});

test("the feed's first live reads nothing, a later live reads again, and one during a read waits for it (#1169)", () => {
  const g = refreshGate();
  assert.equal(g.live(), false, "the first connection: the reads on mount are enough");
  assert.equal(g.live(), true, "reconnected: what changed meanwhile is unknown");
  g.setBusy(true);
  assert.equal(g.live(), false, "a read runs");
  assert.equal(g.setBusy(false), true, "it reads once more after");
});

// The order the render-based version lost: a push (or a reconnect) between the start of a read and the next render. The
// refresher asks the query cache, so no render is needed for it to see the read.
test("a push or a reconnect right after a read starts, with no render between, is kept and read once more (#1169)", async () => {
  const qc = new QueryClient();
  let reads = 0;
  const r = lineRefresher(qc, ["apm", "line", "r"], () => { reads++; });
  let release = () => {};
  const fetching = qc.fetchQuery({ queryKey: ["apm", "line", "r", "at"], queryFn: () => new Promise<string>((done) => { release = () => done("x"); }) });
  r.push();
  assert.equal(reads, 0, "a read runs: the push is kept");
  r.live();
  assert.equal(reads, 0, "the first live reads nothing");
  release();
  await fetching;
  assert.equal(reads, 1, "one more read, when the running read ended");
  r.push();
  assert.equal(reads, 2, "idle: a push reads at once");
  r.live();
  assert.equal(reads, 3, "a later live counts as a push");
  r.stop();
  qc.clear();
});

test("a reconnect right after a read starts, with no render between, is kept and read once more (#1169)", async () => {
  const qc = new QueryClient();
  let reads = 0;
  const r = lineRefresher(qc, ["apm", "line", "r"], () => { reads++; });
  r.live();
  assert.equal(reads, 0, "the first live: the reads on mount are enough");
  let release = () => {};
  const fetching = qc.fetchQuery({ queryKey: ["apm", "line", "r", "events", "today"], queryFn: () => new Promise<string>((done) => { release = () => done("x"); }) });
  r.live();
  assert.equal(reads, 0, "reconnected while a read runs: kept, not read into the running read");
  release();
  await fetching;
  assert.equal(reads, 1, "one read when the running read ended");
  await qc.fetchQuery({ queryKey: ["apm", "line", "r", "at"], queryFn: () => Promise.resolve("y") });
  assert.equal(reads, 1, "a read that ends with nothing kept reads nothing more");
  r.stop();
  qc.clear();
});

test("a want that is not a scrub reads at once and drops a pending wait, so a fast Play is not starved (#1169)", async () => {
  const timers: (() => void)[] = [];
  const cleared: unknown[] = [];
  const reads: number[] = [];
  const s = frameScheduler<string>(
    (at) => { reads.push(at); return Promise.resolve("f"); },
    () => {},
    () => {},
    { debounceMs: 150, setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: (h) => cleared.push(h) },
  );
  s.want(1, true);
  s.want(2);
  assert.deepEqual(reads, [2], "the plain want reads now");
  assert.deepEqual(cleared, [1], "and the scrub wait is dropped");
  await tick();
  for (const t of [3, 4, 5]) { s.want(t); await tick(); }
  assert.deepEqual(reads, [2, 3, 4, 5], "steps of Play each read");
});

test("a robot that leaves a crate stays on it, leaving, until its exit ends; none leaves on the first render", () => {
  const key = (a: CardAgent) => a.id;
  const first = mergePresence([], [agent("a"), agent("b")], key, false);
  assert.deepEqual(first.map((e) => e.leaving), [false, false]);
  const next = mergePresence(first, [agent("a")], key, true);
  assert.deepEqual(next.map((e) => [e.key, e.leaving]), [["a", false], ["b", true]]);
  assert.deepEqual(dropLeaving(next, "b").map((e) => e.key), ["a"]);
});

test("a robot that moves into the +N chip is not leaving: presence runs on the whole crew, the first two are drawn", () => {
  const key = (a: CardAgent) => a.id;
  const three = [agent("a"), agent("b"), agent("c")];
  const four = [...three, agent("d")];
  const grown = mergePresence(mergePresence([], three, key, false), four, key, true);
  assert.deepEqual(grown.map((e) => e.leaving), [false, false, false, false]);
  // Of the whole crew only the first two are drawn; "c" moved into the chip and neither draws nor fades.
  assert.deepEqual(drawnCrew(grown, visibleAgents(four).shown).map((e) => e.key), ["a", "b"]);
  // A robot that really left is still drawn while it fades.
  const left = mergePresence(grown, [agent("a"), agent("b"), agent("d")], key, true);
  assert.deepEqual(drawnCrew(left, visibleAgents([agent("a"), agent("b"), agent("d")]).shown).map((e) => [e.key, e.leaving]), [["a", false], ["b", false], ["c", true], ["d", false]]);
});

test("rangeQuery names the apm.line.events input of a range key and never a NaN", () => {
  const now = new Date(2026, 11, 19, 15, 30).getTime();
  assert.deepEqual(PRESET_RANGES.map((p) => p.key), ["day", "week", "month"]);
  assert.deepEqual(rangeQuery("day", now), { since: new Date(now - 24 * 60 * 60_000).toISOString() });
  assert.deepEqual(rangeQuery("week", now), { since: new Date(now - 7 * 24 * 60 * 60_000).toISOString() });
  assert.deepEqual(rangeQuery("month", now), { since: new Date(now - 30 * 24 * 60 * 60_000).toISOString() });
  assert.deepEqual(rangeQuery("issue:212", now), { issue: 212 });
  for (const bad of ["today", "merge:228", "merge:", "issue:", "issue:abc", "issue:0", "issue:-3", "issue:1.5", "issue:1e3", "issue:9007199254740993", "since", ""]) assert.equal(rangeQuery(bad, now), null, bad);
});

test("a pending pick enters only on its key's fresh, successful events", () => {
  assert.equal(shouldEnterReplay("week", "week", true, false, false), true);
  assert.equal(shouldEnterReplay(null, "week", true, false, false), false, "nothing pending");
  assert.equal(shouldEnterReplay("day", "week", true, false, false), false, "another key's data");
  assert.equal(shouldEnterReplay("day", "day", true, true, false), false, "cached data still fetching");
  assert.equal(shouldEnterReplay("day", "day", false, false, false), false, "no data yet");
  assert.equal(shouldEnterReplay("day", "day", true, false, true), false, "a failed read never enters");
});

test("a pick arms the pending enter key and a manual move clears it", () => {
  // Pick Task life for an issue with a slow read, then scrub, play Next, or press Now before the events
  // arrive: each manual move clears the pending key, so the late response cannot jump the position.
  assert.equal(pendingEnterKey({ kind: "pick", key: "issue:212" }), "issue:212");
  assert.equal(pendingEnterKey({ kind: "clear" }), null);
});

test("the Task life draft resets on every sheet open and close", () => {
  // Type invalid text on Last day, submit, close, and reopen on Last day: the draft is empty both times.
  assert.equal(taskLifeDraft("day"), "");
  assert.equal(taskLifeDraft(null), "");
  assert.equal(taskLifeDraft("issue:212"), "212");
  assert.equal(taskLifeDraft("issue:"), "");
});

test("validRangeKey gates the query without reading the clock", () => {
  assert.equal(validRangeKey("day"), true);
  assert.equal(validRangeKey("week"), true);
  assert.equal(validRangeKey("month"), true);
  assert.equal(validRangeKey("issue:212"), true);
  for (const bad of ["today", "merge:228", "", "issue:0"]) assert.equal(validRangeKey(bad), false, bad);
});

test("parseIssueInput takes a positive safe integer without any RPC and rejects the rest", () => {
  assert.equal(parseIssueInput("212"), 212);
  assert.equal(parseIssueInput("  212  "), 212);
  for (const bad of ["", "   ", "abc", "0", "-3", "1.5", "1e3", "212a", "#212", "9007199254740993"]) assert.equal(parseIssueInput(bad), null, JSON.stringify(bad));
});

test("full screen is on only for the Agents view with no page open, and Escape leaves it only with no sheet open", () => {
  assert.equal(agentsFullOn(true, "agents", false), true);
  assert.equal(agentsFullOn(false, "agents", false), false); // the control turns it off
  assert.equal(agentsFullOn(true, "tasks", false), false); // navigation away ends it
  assert.equal(agentsFullOn(true, "agents", true), false); // Settings or the configuration page covers the tab
  // A repository switch changes the place, so the Screen ends full screen with the view and page changes.
  assert.notEqual(agentsFullPlace("agents", null, "a/x"), agentsFullPlace("agents", null, "a/y"));
  assert.notEqual(agentsFullPlace("agents", null, "a/x"), agentsFullPlace("tasks", null, "a/x"));
  assert.notEqual(agentsFullPlace("agents", null, "a/x"), agentsFullPlace("agents", "settings", "a/x"));
  assert.equal(escapeLeavesFull({ full: true, sheetOpen: false, key: "Escape" }), true);
  assert.equal(escapeLeavesFull({ full: true, sheetOpen: true, key: "Escape" }), false); // the sheet takes the key
  assert.equal(escapeLeavesFull({ full: true, sheetOpen: false, key: "Enter" }), false);
  assert.equal(escapeLeavesFull({ full: false, sheetOpen: false, key: "Escape" }), false);
});

test("approval mark is an icon: raised hand, check or cross, with the approver under a decision", () => {
  const base = crate(219, "approval", 0);
  const at = new Date(0).toISOString();
  const mark = (state: string, by: string | null, actor: string | null) => approvalMark({ ...base, approval: { state, by, actor, pr: 241, head: "h", at } });
  assert.deepEqual(mark("Awaiting approval", null, null), { kind: "awaiting", icon: "Hand", tone: "hazard", under: null, a11y: "Awaiting approval" });
  assert.deepEqual(mark("Human approved", "octocat", "human"), { kind: "approved", icon: "Check", tone: "ok", under: "octocat", a11y: "Human approved by octocat" });
  assert.deepEqual(mark("Supervisor approved", "bot", "supervisor"), { kind: "approved", icon: "Check", tone: "ok", under: "Supervisor", a11y: "Supervisor approved by bot" });
  assert.deepEqual(mark("Human rejected", "octocat", "human"), { kind: "rejected", icon: "X", tone: "danger", under: "octocat", a11y: "Human rejected by octocat" });
  assert.deepEqual(mark("Supervisor rejected", "bot", "supervisor"), { kind: "rejected", icon: "X", tone: "danger", under: "Supervisor", a11y: "Supervisor rejected by bot" });
  assert.equal(approvalMark(base), null);
});

test("the raised hand shows only while the crate waits at Approval", () => {
  assert.equal(holdsForYou(crate(219, "approval", 0, [], [], true)), true);
  assert.equal(holdsForYou(crate(219, "approval", 0)), false);
  // At Merge the projection still sets waitsOnYou, with or without a merge attempt: no hand either way.
  assert.equal(holdsForYou(crate(219, "merge", 0, [], [], true)), false);
  assert.equal(holdsForYou({ ...crate(219, "merge", 0, [], [], true), merge: { pr: 241, head: "h", since: 0 } }), false);
});

test("the marks and labels of one lane never overlap, each stays inside its own cell, and each cell group is centered, phone and wide", () => {
  const draws: LaneDraw[] = [];
  const base: LaneDraw = { station: "plan", stamps: [], skip: false, approval: null, hold: false, merging: false, rework: false, robots: 0, more: false, visits: 1, paused: false };
  for (const station of [...STATIONS, "shipped"] as const) {
    // Every station before it keeps a stamp (the second visit shows ×2), and the busiest case of each mark stands at once.
    const before = STATIONS.slice(0, Math.max(0, STATIONS.indexOf(station as Station))).filter((s) => s !== "approval").map((s) => ({ station: s, pr: true, visits: 2 }));
    // Three agents draw three robots; from four agents, two robots and a +N chip (`visibleAgents`).
    for (const robots of [0, 1, 2, 3]) {
      // The +N chip only exists with robots (hidden agents), so a crate with none has no chip over its crate.
      for (const more of robots === 0 || robots === 3 ? [false] : [false, true]) {
        for (const under of [false, true]) {
          // A skipped review has no review stamp, and the hold tag shows only without an Approval mark.
          draws.push({ ...base, station, stamps: before.filter((s) => s.station !== "review"), skip: true, approval: { under }, merging: true, rework: true, robots, more, visits: 2, paused: true });
          draws.push({ ...base, station, stamps: before.map((s) => ({ ...s, pr: !under })), hold: true, merging: !under, rework: true, robots, more, visits: 2, paused: true });
          // `laneDraw` gives no stamp at the crate's own station.
          draws.push({ ...base, station, stamps: STATIONS.filter((s) => s !== "approval" && s !== station).map((s) => ({ station: s, pr: !more, visits: 1 })), approval: { under }, rework: !more, robots, more, visits: 1, paused: false });
        }
      }
    }
  }
  const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  // A chip and the hourglass sit on the crate's edge by design.
  const edge = new Set(["chip-more", "chip-visits", "hourglass", "stamp-visits"]);
  const touch = new Set([...edge, "crate", "stamp"]);
  // Every chip comes from the one anchor rule against its crate or its stamp ring.
  const anchorOf = (b: LaneBox, boxes: LaneBox[]) => b.item === "stamp-visits"
    ? boxes.filter((o) => o.item === "stamp" && o.y === b.y - STAMP_CHIP_DY)
    : boxes.filter((o) => o.item === "crate");
  for (const compact of [true, false]) {
    for (const idle of [false, true]) {
      // 380 and 460 give the narrowest phone lane (80 px).
      for (const width of compact ? [390, 360, 380, 460] : [1280]) {
        const g = lineGeometry(compact, width, idle);
        const seam = bandTop(g, STATIONS.length);
        const name = `${compact ? "phone" : "wide"}${idle ? " idle" : ""} ${width}`;
        const rowOf = (cell: Station | "shipped") => cell === "shipped" ? { top: seam, h: g.binH } : { top: bandTop(g, STATIONS.indexOf(cell)), h: g.bandH };
        let tallest = 0;
        for (const d of draws) {
          const boxes = laneBoxes(g, d);
          const what = `${name} at ${d.station} robots ${d.robots}`;
          // The cell rule: every box stands inside its own cell, and the group of each cell (its boxes without the chips,
          // which stand on an edge) is centered in the cell within 1 px, vertically and horizontally.
          for (const cell of new Set(boxes.map((b) => b.cell))) {
            const row = rowOf(cell);
            const group = boxes.filter((b) => b.cell === cell && !edge.has(b.item));
            const top = Math.min(...group.map((b) => b.y)), bottom = Math.max(...group.map((b) => b.y + b.h));
            const left = Math.min(...group.map((b) => b.x)), right = Math.max(...group.map((b) => b.x + b.w));
            assert.ok(Math.abs((top + bottom) / 2 - (row.top + row.h / 2)) <= 1, `${what}: the ${cell} group is centered vertically`);
            assert.ok(Math.abs((left + right) / 2 - g.laneW / 2) <= 1, `${what}: the ${cell} group is centered horizontally`);
            tallest = Math.max(tallest, bottom - top);
          }
          for (const b of boxes) {
            const row = rowOf(b.cell);
            assert.ok(b.x >= 0 && b.x + b.w <= g.laneW, `${what}: ${b.item} inside the lane width`);
            assert.ok(b.y >= row.top && b.y + b.h <= row.top + row.h, `${what}: ${b.item} inside its ${b.cell} cell`);
            assert.ok(b.y >= g.headH && b.y + b.h <= seam, `${what}: ${b.item} inside the tracks`);
            if (edge.has(b.item)) {
              assert.deepEqual([b.w, b.h], [CHIP, CHIP], `${what}: ${b.item} is one chip size`);
              const dy = chipDy(g);
              const rule = { "chip-more": ["right", dy.more], "chip-visits": ["right", dy.visits], hourglass: ["left", dy.hourglass], "stamp-visits": ["right", STAMP_CHIP_DY] } as const;
              const [side, off] = rule[b.item as keyof typeof rule];
              assert.ok(anchorOf(b, boxes).some((a) => { const want = chipBox(a, side, off); return want.x === b.x && want.y === b.y; }), `${what}: ${b.item} follows the shared anchor rule`);
            }
          }
          boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => {
            if ((edge.has(a.item) && (b.item === "crate" || b.item === "stamp")) || (edge.has(b.item) && (a.item === "crate" || a.item === "stamp"))) return;
            assert.ok(!overlap(a, b), `${what}: ${a.item} meets ${b.item}`);
            // Stamps, marks and labels keep 1 px between them and from the robots (a chip, the hourglass and the crate touch by design).
            if (!touch.has(a.item) && !touch.has(b.item)) assert.ok(!overlap({ ...a, x: a.x - 1, y: a.y - 1, w: a.w + 2, h: a.h + 2 }, b), `${what}: ${a.item} is less than 1 px from ${b.item}`);
          }));
          // The hand-back loops: each stays in the lane, each arm stays in its row and stops at the left edge of a box of
          // that cell (or on the conveyor when the cell is empty), and no arm crosses a box.
          const reworkBox = boxes.find((b) => b.item === "rework");
          const loops: [Station, Station, boolean][] = [["review", "plan", false], ["review", "implement", false], ["verify", "implement", false], ["verify", "review", false], ...(reworkBox ? [["merge", "implement", true] as [Station, Station, boolean]] : [])];
          for (const [from, to, rework] of loops) {
            const l = handBackLoop(g, boxes, from, to, rework);
            const how = `${what}: loop ${from} to ${to}`;
            assert.ok(l.x >= 0 && l.topEnd <= g.laneW && l.bottomEnd <= g.laneW && l.top < l.bottom, `${how} stays in the lane`);
            for (const [s, y, end] of [[to, l.top, l.topEnd], [from, l.bottom, l.bottomEnd]] as const) {
              const row = rowOf(s);
              assert.ok(y > row.top && y < row.top + row.h, `${how}: the arm stays in the ${s} row`);
              const conveyor = Math.abs(y - (row.top + row.h / 2)) < 0.01 && end === (g.laneW - g.track) / 2;
              const mine = boxes.filter((b) => b.cell === s);
              const inGroup = mine.length > 0 && y >= Math.min(...mine.map((b) => b.y)) && y <= Math.max(...mine.map((b) => b.y + b.h));
              assert.ok(end === LOOP_X || conveyor || (inGroup && mine.some((b) => b.x === end)), `${how}: the ${s} arm stops at a box`);
              const arm = { x: l.x, y: y - 1, w: end - l.x, h: 2 };
              // An arm with no length (the hourglass stands out of the crate to the loop's left) crosses nothing.
              if (arm.w > 0) for (const b of boxes) assert.ok(!overlap(arm, b), `${how}: the ${s} arm crosses ${b.item}`);
            }
            // The vertical line (2 px wide) and the chevron stay in the lane and cross no box of the rows they pass. Only the
            // hourglass may cover the line: it stands out of the crate's left edge (x 1 on a phone), drawn over the loop.
            const line = { x: l.x, y: l.top, w: 2, h: l.bottom - l.top };
            const chevron = loopChevron(l);
            assert.ok(chevron.x >= 0 && chevron.x + chevron.w <= g.laneW, `${how}: the chevron stays in the lane`);
            for (const b of boxes) {
              if (b.item === "hourglass") continue;
              assert.ok(!overlap(line, b), `${how}: the loop line crosses ${b.item}`);
              assert.ok(!overlap(chevron, b), `${how}: the chevron crosses ${b.item}`);
            }
          }
          // The Rework loop starts at the Rework pill (when the Merge cell has no stamp), with an arm that shows in an 80 px lane.
          if (reworkBox && !boxes.some((b) => b.cell === "merge" && b.item === "stamp")) {
            const l = handBackLoop(g, boxes, "merge", "implement", true);
            assert.deepEqual([l.bottomEnd, l.bottom], [reworkBox.x, reworkBox.y + reworkBox.h / 2], `${what}: the Rework loop starts at the pill`);
            assert.ok(l.bottomEnd - l.x >= 4, `${what}: the Rework arm shows`);
          }
        }
        // The row is as tall as the tallest cell group, and no taller.
        assert.equal(tallest, g.bandH - 2 * ROW_PAD, `${name}: the tallest group fills the row`);
      }
    }
  }
});

test("the ship belt crates are clearly smaller than before and Merge has its own purple", () => {
  assert.ok(shipCrateSize(true).w <= 56 && shipCrateSize(true).h <= 30);
  assert.ok(shipCrateSize(false).w <= 66 && shipCrateSize(false).h <= 34);
});

// The hue of a color in degrees, and the shortest distance between two hues on the wheel.
function hueOf(hex: string): number {
  const [r, g, b] = parse(hex)!.map((x) => x / 255);
  const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
  const h = d === 0 ? 0 : max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}
const hueGap = (a: string, b: string) => { const d = Math.abs(hueOf(a) - hueOf(b)); return Math.min(d, 360 - d); };
const ratio = (a: string, b: string) => contrast(parse(a)!, parse(b)!);

// The surfaces the Agents tab draws on: the floor and its alternate band, the panel, the plate and the belt.
const SURFACES = ["floor", "floorAlt", "panel", "plate", "belt"] as const;

test("the factory text reads at 4.5:1 on every surface it is drawn on", () => {
  for (const s of SURFACES) for (const t of ["text", "muted"] as const) {
    assert.ok(ratio(FACTORY[t], FACTORY[s]) >= 4.5, `${t} on ${s}: ${ratio(FACTORY[t], FACTORY[s]).toFixed(2)}`);
  }
  for (const s of ["crate", "sticker"] as const) {
    assert.ok(ratio(FACTORY.crateInk, FACTORY[s]) >= 4.5, `crateInk on ${s}: ${ratio(FACTORY.crateInk, FACTORY[s]).toFixed(2)}`);
  }
  // The merged crate's label, and the "You" tag and kit accent text on the hazard fill.
  assert.ok(ratio(FACTORY.crateInk, FACTORY.merge) >= 4.5, "crateInk on merge");
  assert.ok(ratio(FACTORY.floor, FACTORY.hazard) >= 4.5, "floor on hazard");
});

test("the robot's eyes read on its visor: light at 4.5:1, amber (waits on you) at 3:1; the visor reads on every robot fill", () => {
  assert.ok(ratio(FACTORY.eye, FACTORY.visor) >= 4.5, `eye on visor: ${ratio(FACTORY.eye, FACTORY.visor).toFixed(2)}`);
  assert.ok(ratio(FACTORY.warn, FACTORY.visor) >= 3, `warn on visor: ${ratio(FACTORY.warn, FACTORY.visor).toFixed(2)}`);
  for (const [provider, roles] of Object.entries(AGENT_COLORS)) for (const [role, fill] of Object.entries(roles)) {
    assert.ok(ratio(FACTORY.visor, fill) >= 3, `visor on ${provider} ${role}: ${ratio(FACTORY.visor, fill).toFixed(2)}`);
  }
});

test("the robot, its ring and its bob range fit inside the riders row (phone and wide) and the booth row", () => {
  const { ring } = ROBOT;
  const rows: [string, number][] = [["phone", lineGeometry(true, 390).riderH], ["wide", lineGeometry(false, 1280).riderH], ["booth", BOOTH_ROBOT_H]];
  for (const [name, h] of rows) {
    const b = robotBox(h);
    for (const dy of [-b.bob, 0, b.bob]) {
      const top = b.top + dy;
      // The ring at its top and bottom, the antenna lamp (y 0) and the body's foot (y 46).
      assert.ok(top + (ring.cy - ring.r - ring.stroke / 2) * b.u >= -1e-9, `${name}: the ring leaves the row at the top (bob ${dy})`);
      assert.ok(top + (ring.cy + ring.r + ring.stroke / 2) * b.u <= h + 1e-9, `${name}: the ring leaves the row at the bottom (bob ${dy})`);
      assert.ok(top >= 0 && top + ROBOT.h * b.u <= h + 1e-9, `${name}: the robot leaves the row (bob ${dy})`);
    }
    assert.ok(Math.abs(b.bob - 0.04 * ROBOT.h * b.u) < 1e-9, `${name}: the bob is 4% of the robot's height`);
    assert.ok(ROBOT.h * b.u >= 20, `${name}: the robot is at least 20 px tall`);
  }
  // The booth row keeps the height it had with the old robot (head 22: 38 px).
  assert.ok(BOOTH_ROBOT_H <= 38);
  // Two robots on a crate stand side by side with their heads touching; the +N chip and the lane width are checked by laneBoxes.
  const b = robotBox(33);
  assert.ok(Math.abs(robotsW(33, 2) - (b.w + ROBOT.headW * b.u)) < 1e-9);
  assert.equal(robotsW(33, 0), 0);
});

test("each lane bobs in its own phase: neighbouring issues are far apart on the cycle, and a phase is always the same", () => {
  const gap = (a: number, b: number) => { const d = Math.abs(a - b); return Math.min(d, 1 - d); };
  for (let n = 1; n < 2000; n++) {
    const p = bobPhase(n);
    assert.ok(p >= 0 && p < 1, `phase of ${n}`);
    assert.ok(gap(p, bobPhase(n + 1)) >= 0.3, `#${n} and #${n + 1}: ${gap(p, bobPhase(n + 1)).toFixed(2)}`);
  }
  assert.equal(bobPhase(1702), bobPhase(1702));
  assert.equal(bobPhase("agent-a"), bobPhase("agent-a"));
  assert.notEqual(bobPhase("agent-a"), bobPhase("agent-b"));
});

test("the bob curve is a sine of the amplitude, shifted by the phase, that ends where it starts", () => {
  const c = bobCurve(2, 0);
  assert.equal(c.inputRange[0], 0);
  assert.equal(c.inputRange[c.inputRange.length - 1], 1);
  assert.ok(Math.abs(c.outputRange[0] - c.outputRange[c.outputRange.length - 1]) < 1e-9);
  assert.ok(Math.abs(Math.min(...c.outputRange) + 2) < 1e-9 && Math.abs(Math.max(...c.outputRange) - 2) < 1e-9);
  assert.ok(Math.abs(bobCurve(2, 0.25).outputRange[0] + 2) < 1e-9, "a quarter cycle starts at the top");
  assert.deepEqual([BOB_MS, RIDER_DROP, RIDER_DROP_MS, CHIP_IN_DELAY, CHIP_IN_DELAY + CHIP_IN_MS], [1100, 16, 250, 250, 600]);
});

test("the factory stamps, marks and the merge tone read at 3:1 on every surface", () => {
  for (const s of SURFACES) for (const t of ["hazard", "ok", "warn", "danger", "merge"] as const) {
    assert.ok(ratio(FACTORY[t], FACTORY[s]) >= 3, `${t} on ${s}: ${ratio(FACTORY[t], FACTORY[s]).toFixed(2)}`);
  }
});

test("the crate edges read against their fills and the crate reads on the belt", () => {
  assert.ok(ratio(FACTORY.mergeEdge, FACTORY.merge) >= 2, "merge outline on the merge crate");
  assert.ok(ratio(FACTORY.mergeEdge, FACTORY.crate) >= 2, "merge ribbon on a crate");
  assert.ok(ratio(FACTORY.crateEdge, FACTORY.crate) >= 2, "crate edge on a crate");
  assert.ok(ratio(FACTORY.crate, FACTORY.belt) >= 3 && ratio(FACTORY.merge, FACTORY.belt) >= 3, "crates on the belt");
});

test("Merge is a purple at least 40 degrees of hue from warn, hazard and danger, and not the ok green", () => {
  for (const f of [FACTORY.merge, FACTORY.mergeEdge]) {
    const h = hueOf(f);
    assert.ok(h >= 255 && h <= 285, `merge hue ${h.toFixed(0)}`);
    for (const o of [FACTORY.warn, FACTORY.hazard, FACTORY.danger, FACTORY.ok]) assert.ok(hueGap(f, o) >= 40, `${f} vs ${o}: ${hueGap(f, o).toFixed(0)}`);
  }
});

test("every color the line and the robot draw comes from FACTORY", () => {
  assert.ok(parse(FACTORY.eye));
  for (const file of ["../client/AgentsLine.tsx", "../client/ShipBelt.tsx"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.deepEqual(source.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g), null, `${file} draws a color that is not in FACTORY`);
  }
});

test("rework draws a loop from merge to implement only with a recorded hand-back", () => {
  assert.deepEqual(reworkLoop({ ...crate(219, "implement", 0), rework: { pr: 241, at: 0 } }), { from: "merge", to: "implement", text: "Rework" });
  assert.equal(reworkLoop(crate(219, "implement", 0)), null);
});

test("ship belt labels, animation guards, windowing, slot positions, and brief target", () => {
  assert.equal(shipLabel(212, 230), "Merged #212 PR 230");
  assert.equal(shipLabel(null, 231), "Merged PR 231");
  assert.equal(shipAnimates({ first: true, backward: false, reduceMotion: false }), false);
  assert.equal(shipAnimates({ first: false, backward: true, reduceMotion: false }), false);
  assert.equal(shipAnimates({ first: false, backward: false, reduceMotion: true }), false);
  assert.equal(shipAnimates({ first: false, backward: false, reduceMotion: false }), true);

  const many: ShipItem[] = Array.from({ length: 462 }, (_, i) => ({
    pr: 1000 - i, issue: 500 - i, title: `Ship ${i}`, at: new Date(Date.UTC(2026, 11, 11, 12, 0) - i * 60_000).toISOString(),
  }));
  const win = shipBeltWindow(many);
  assert.equal(win.shown.length, SHIP_BELT_LIMIT);
  assert.equal(win.overflow, 462 - SHIP_BELT_LIMIT);
  assert.equal(win.shown[0].pr, 1000);
  assert.equal(win.shown[1].pr, 999);

  for (const compact of [true, false]) {
    const { w } = shipCrateSize(compact);
    assert.equal(shipSlotX(0, compact), SHIP_BELT_PAD);
    assert.equal(shipSlotX(1, compact), SHIP_BELT_PAD + w + SHIP_BELT_GAP);
    assert.ok(shipSlotX(2, compact) > shipSlotX(1, compact));
    assert.equal(shipBeltWidth(2, 0, compact), SHIP_BELT_PAD * 2 + 2 * w + SHIP_BELT_GAP);
    assert.equal(shipBeltWidth(2, 5, compact), SHIP_BELT_PAD * 2 + 2 * w + SHIP_BELT_GAP * 2 + SHIP_OVERFLOW_W);
  }

  const linked = shipBrief({ pr: 230, issue: 212, title: "Webhook retries", at: "2026-12-11T10:00:00.000Z" }, null);
  assert.equal(linked?.issue, 212);
  assert.equal(linked?.title, "#212 Webhook retries");
  assert.equal(shipBrief({ pr: 231, issue: null, title: "PR 231", at: "2026-12-11T10:00:00.000Z" }, null), null);

  assert.equal(shipBackwardAfter("scrub-back"), true);
  assert.equal(shipBackwardAfter("scrub-forward"), false);
  assert.equal(shipBackwardAfter("play"), false);
  assert.equal(shipBackwardAfter("next"), false);
  assert.equal(shipBackwardAfter("now"), false);
  assert.deepEqual(shipCrateSettleTargets(98), { x: 98, opacity: 1, sealScale: 1 });
});

