import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { BOOTH_ROBOT_H, robotsW, CHIP, chipBox, chipDy, STAMP_CHIP_DY, handBackTone, stampStyle, hasIdleHead, IDLE_HEAD, idleLabel, idleText, liveLanes, laneGroups, laneSlots, PLANNED_W, dispatchRank, mergesNow, approvalMark, holdsForYou, laneBoxes, FACTORY, lineRefresher, agentsFullOn, agentsFullPlace, escapeLeavesFull, refreshGate, reworkLoop, SHIP_BELT_GAP, SHIP_BELT_LIMIT, SHIP_BELT_PAD, SHIP_OVERFLOW_W, shipAnimates, shipBeltWidth, shipBeltWindow, shipCrateSettleTargets, shipCrateSize, shipLabel, shipSlotX, STATIONS, arrivals, bandTop, dropMs, laneExit, SHIP_DROP_MS, SHIP_EXIT_SHIFT, shiftHoldMs, FLAG_GAP, handBackLoop, laneDraw, laneTops, LOOP_X, loopChevron, mergeRuns, ROW_PAD, wrapsOnShip, drawnCrew, handBacks, lineGeometry, parseIssueInput, skipAt, stampAt, visitsNow, type Crate, type LaneBox, type LaneDraw, type LineData, type Rect, type ShipItem, type Stamp, type Station } from "../client/agents-line.ts";
import { ROBOT, robotBox } from "../client/robot-geometry.ts";
import { contrast, parse } from "../client/tint.ts";
import { shipBrief } from "../client/task-brief.ts";
import { BOB_MS, bobCurve, FEELS, CHIP_IN_DELAY, CHIP_IN_MS, dropLeaving, mergePresence, RIDER_DROP, RIDER_DROP_MS } from "../client/motion-tokens.ts";
import { visibleAgents, type AgentStatus, type CardAgent } from "../shared/agents.ts";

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

test("live lanes never fold and a lane with no agent grows the head", () => {
  const many = Array.from({ length: 12 }, (_, n) => ({ ...crate(n + 1, "plan", n), idle: { status: "Waiting for dispatch", reason: null, tone: "muted" as const } }));
  assert.equal(liveLanes(many).length, 12);
  // Shipped crates have no lane and no idle head.
  assert.equal(liveLanes([crate(1, "shipped", 0)]).length, 0);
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

test("a station row's crate group (the crate and its robots) is centered in the row; shipped, in the bin", () => {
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
  // A place in the live merge queue also shows the card, merging or not, and only at Merge.
  const place = { position: 2, first: false, merging: false };
  assert.equal(mergeRuns({ merge: undefined, queue: place, station: "merge" }), true);
  assert.equal(mergeRuns({ merge: undefined, queue: place, station: "approval" }), false);
  assert.equal(mergesNow({ merge: undefined, queue: place }), false);
  assert.equal(mergesNow({ merge: undefined, queue: { ...place, merging: true } }), true);
  assert.equal(mergesNow({ merge, queue: undefined }), true);
  assert.equal(wrapsOnShip(true, true), true);
  assert.equal(wrapsOnShip(false, true), false);
  assert.equal(wrapsOnShip(true, shipAnimates({ reduceMotion: false })), true);
  assert.equal(wrapsOnShip(true, shipAnimates({ reduceMotion: true })), false);
});

const issues = (cs: readonly Crate[]) => cs.map((c) => c.issue);
const queued = (c: Crate, queue: NonNullable<Crate["queue"]>): Crate => ({ ...c, queue });

test("lanes: the progress lanes go furthest step first, the lower issue number breaks a tie; needing you and age do not order them", () => {
  const g = laneGroups([
    crate(1, "implement", 10, [agent("a")]), crate(2, "review", 50, [agent("b")], [ok("implement", 9)]), crate(3, "implement", 90, [agent("c", "attention")], [ok("implement", 9)]),
    crate(4, "merge", 70, [], [], true), crate(5, "review", 20, [agent("d")], [ok("implement", 9)]), crate(6, "verify", 1),
  ]);
  assert.deepEqual(issues(g.progress), [4, 6, 2, 5, 1, 3]);
  assert.deepEqual([g.plan.length, g.planned.length], [0, 0]);
});

test("lanes: merging and the merge queue are one step; a paused crate keeps its step", () => {
  const merging = { pr: 7, head: "h", since: 0 };
  const g = laneGroups([
    crate(1, "verify", 0, [agent("v")]), { ...crate(2, "merge", 0), merge: merging }, queued(crate(3, "merge", 0), { position: 2, first: false, merging: false }),
    queued(crate(4, "merge", 0), { position: 1, first: true, merging: true }), { ...crate(5, "approval", 0), paused: true },
  ]);
  assert.deepEqual(issues(g.progress), [2, 3, 4, 5, 1]);
});

test("lanes: rework counts as Implement; a hand-back to Implement from Review, Verify or Merge does too", () => {
  const stamps = [ok("implement", 9), ok("review", 9), fail("verify", 9)];
  const g = laneGroups([
    { ...crate(1, "merge", 0, [], [ok("implement", 9)]), rework: { pr: 9, at: 0 } },
    crate(2, "implement", 0, [agent("i")], stamps), crate(3, "review", 0, [agent("r")], [ok("implement", 9)]),
    { ...crate(4, "merge", 0), rework: { pr: 9, at: 0 }, merge: { pr: 9, head: "h", since: 0 } },
  ]);
  // The merge attempt on crate 4 keeps it at Merge; the rework crate at Merge with no attempt (crate 1) is at Implement and goes after Review.
  assert.deepEqual(issues(g.progress), [4, 3, 1, 2]);
});

test("lanes: Plan lanes follow the progress lanes by issue number; planned lanes come last in the Tasks dispatch order", () => {
  const crates = [
    crate(9, "implement", 0), crate(7, "plan", 0, [agent("p")]), crate(8, "implement", 0), crate(3, "review", 0, [agent("r")], [ok("implement", 4)]),
    crate(6, "plan", 0), crate(10, "implement", 0), crate(11, "shipped", 0),
  ];
  const rank = new Map([[9, 0], [8, 1]]);
  const g = laneGroups(crates, rank);
  // Crate 10 has the marks of a planned crate but no place in the Tasks queue columns, so it is a progress lane.
  assert.deepEqual([issues(g.progress), issues(g.plan), issues(g.planned)], [[3, 10], [6, 7], [9, 8]]);
  assert.deepEqual(issues(liveLanes(crates, rank)), [3, 10, 6, 7, 9, 8]);
  // No rank (the issues list has not answered): planned lanes sort by issue number.
  assert.deepEqual(issues(laneGroups(crates).planned), [8, 9, 10]);
});

test("planned detection: a crate with the marks of a planned one but an issue outside Ready and Backlog stays in progress; with no rank the marks decide", () => {
  // A first run that ended with no stamp (needs-user, failed, no report): the issue is Working or Blocked, not in the queue columns.
  const stalled = crate(1, "implement", 0);
  const waiting = crate(2, "implement", 0);
  const g = laneGroups([stalled, waiting], new Map([[2, 0]]));
  assert.deepEqual([issues(g.planned), issues(g.progress)], [[2], [1]]);
  // The issues list has not answered (no rank): the marks decide, so both are planned.
  assert.deepEqual(issues(laneGroups([stalled, waiting]).planned), [1, 2]);
  // The list answered with no Ready or Backlog issue (an empty rank): nothing waits for dispatch, so both stay in progress.
  const none = laneGroups([stalled, waiting], new Map());
  assert.deepEqual([issues(none.planned), issues(none.progress)], [[], [1, 2]]);
});

test("planned detection: a crate at Implement with an implement stamp, an implementer or a PR stays in progress", () => {
  const planned = crate(1, "implement", 0);
  const g = laneGroups([
    planned, crate(2, "implement", 0, [agent("i")]), crate(3, "implement", 0, [], [ok("implement", 4)]), { ...crate(4, "implement", 0), prs: [44] },
    { ...crate(5, "implement", 0, [], [ok("implement", 5), fail("verify", 5)]), rework: { pr: 5, at: 0 } }, crate(6, "implement", 0, [{ ...agent("r"), role: "reviewer" }]),
  ]);
  assert.deepEqual([issues(g.planned), issues(g.progress)], [[1, 6], [2, 3, 4, 5]]);
});

test("every crate on the line has a lane, also when the lanes do not fit side by side; shipped ones never do", () => {
  const crates = [crate(1, "plan", 0, [agent("a")]), crate(2, "plan", 1), crate(3, "implement", 2), crate(4, "verify", 3, [], [], true), crate(5, "shipped", 4)];
  assert.deepEqual(issues(liveLanes(crates)), [4, 1, 2, 3]);
});

test("the dispatch rank is the Ready issues, then the Backlog ones, in the list's order; other states have no place", () => {
  const rank = dispatchRank([{ number: 5, state: "Backlog" }, { number: 9, state: "Ready" }, { number: 2, state: "Working" }, { number: 7, state: "Ready" }, { number: 1, state: null }, { number: 4, state: "Backlog" }]);
  assert.deepEqual([...rank], [[9, 0], [7, 1], [5, 2], [4, 3]]);
  assert.equal(dispatchRank(undefined).size, 0);
});

test("the planned area: collapsed it takes no lane width (only its toggle); open, the planned lanes follow the toggle", () => {
  const g = laneGroups([crate(1, "review", 0, [agent("a")]), crate(2, "plan", 0), crate(3, "implement", 0), crate(4, "implement", 0)]);
  const shut = laneSlots(g, 100, false);
  assert.deepEqual([issues(shut.lanes), shut.toggleX, shut.width], [[1, 2], 200, 200 + PLANNED_W]);
  const open = laneSlots(g, 100, true);
  assert.deepEqual(issues(open.lanes), [1, 2, 3, 4]);
  assert.deepEqual([open.x.get(3), open.x.get(4), open.width], [200 + PLANNED_W, 300 + PLANNED_W, 400 + PLANNED_W]);
  assert.ok(PLANNED_W >= 40);
  // No planned crate: no area, no toggle.
  const none = laneSlots(laneGroups([crate(1, "plan", 0)]), 100, true);
  assert.deepEqual([none.toggleX, none.width], [null, 100]);
  assert.equal(laneSlots(laneGroups([]), 100, false).width, 100);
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
  const none = { crates: new Set(), robots: new Set(), stamps: new Set(), left: new Set(), ships: new Set(), planned: new Set() };
  assert.deepEqual(arrivals(null, before), none);
  const after: LineData = {
    ...line([crate(1, "implement", 0, [agent("b")], [ok("plan")]), crate(2, "plan", 5), crate(9, "shipped", 0, [], [ok("merge")])]),
    shipItems: [{ pr: 90, issue: 9, title: "t9", at: "2026-12-11T10:00:00.000Z" }],
  };
  assert.deepEqual(arrivals(before, after), { crates: new Set([2]), robots: new Set(["1/b"]), stamps: new Set(["1/0", "9/0"]), left: new Set([9]), ships: new Set([90]), planned: new Set() });
  assert.deepEqual(arrivals(after, after), none);
});

test("arrivals().planned: a crate that went from Plan to the planned group counts; one that went on to progress, or was already planned, does not", () => {
  const before = line([crate(1, "plan", 0), crate(2, "plan", 0), crate(3, "implement", 0)]);
  // Crate 1 finished Plan and waits in the queue; crate 2 started work (an implementer); crate 3 was planned already.
  const after = line([crate(1, "implement", 0), crate(2, "implement", 0, [{ ...agent("a"), role: "implementer" }]), crate(3, "implement", 0)]);
  const rank = new Map([[1, 0], [3, 1]]);
  assert.deepEqual(arrivals(before, after, rank).planned, new Set([1]));
  assert.deepEqual(arrivals(null, after, rank).planned, new Set(), "nothing is new on the first frame");
  // No rank (the issues list has not answered): the marks decide.
  assert.deepEqual(arrivals(before, after, undefined).planned, new Set([1]));
  // An issue outside the queue columns stays a progress lane, so it is no planned arrival.
  assert.deepEqual(arrivals(before, after, new Map([[3, 0]])).planned, new Set());
});

test("laneExit: a shipped lane moves left and fades; a lane that finished Plan goes to the toggle when the area is collapsed; reduced motion has no exit", () => {
  const o = { toggleX: 300, open: false, reduceMotion: false };
  assert.deepEqual(laneExit("ship", 120, o), { x: 120 - SHIP_EXIT_SHIFT, opacity: 0 });
  assert.deepEqual(laneExit("ship", 120, { ...o, open: true }), { x: 120 - SHIP_EXIT_SHIFT, opacity: 0 });
  assert.deepEqual(laneExit("planned", 120, o), { x: 300, opacity: 0 });
  assert.equal(laneExit("planned", 120, { ...o, open: true }), null, "an open area draws the lane there: it glides to its slot");
  assert.equal(laneExit("planned", 120, { ...o, toggleX: null }), null);
  assert.equal(laneExit("ship", 120, { ...o, reduceMotion: true }), null);
  assert.equal(laneExit("planned", 120, { ...o, reduceMotion: true }), null);
});

test("the ship drop time is the wrap plus the slowest drop; the lanes right of a shipping lane hold their glide for it, others do not", () => {
  assert.equal(SHIP_DROP_MS, FEELS.snap.ms + FEELS.flow.ms);
  // A shipping crate drops on `flow` even for a short fall (Merge to Shipped is under one row), so the drop ends at SHIP_DROP_MS.
  assert.equal(FEELS.snap.ms + dropMs(false, true), SHIP_DROP_MS);
  assert.equal(dropMs(false, false), FEELS.glide.ms);
  assert.equal(dropMs(true, false), FEELS.flow.ms);
  assert.equal(shiftHoldMs(200, [120]), SHIP_DROP_MS);
  assert.equal(shiftHoldMs(120, [120]), SHIP_DROP_MS, "the lane that takes the gap");
  assert.equal(shiftHoldMs(60, [120]), 0, "a lane to its left");
  assert.equal(shiftHoldMs(200, []), 0, "no lane ships in this frame");
  // The belt delay (client/ShipBelt.tsx) is this same constant.
  assert.match(readFileSync(new URL("../client/ShipBelt.tsx", import.meta.url), "utf8"), /handoff\.has\(s\.issue\)\) \? SHIP_DROP_MS/);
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
  const fetching = qc.fetchQuery({ queryKey: ["apm", "line", "r", "at"], queryFn: () => new Promise<string>((done) => { release = () => done("x"); }) });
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
          // The merge card with the queue place chip (a crate at Merge has no run, so it is never paused).
          draws.push({ ...base, station, stamps: before.map((s) => ({ ...s, pr: !under })), approval: { under }, merging: true, mergeCard: { now: !under, strong: under, place: 2 }, robots, more, visits: 2, paused: false });
        }
      }
    }
  }
  const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  // A chip and the hourglass sit on the crate's edge by design.
  const edge = new Set(["chip-more", "chip-visits", "chip-queue", "hourglass", "stamp-visits"]);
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
              const rule = { "chip-more": ["right", dy.more], "chip-visits": ["right", dy.visits], "chip-queue": ["left", dy.queue], hourglass: ["left", dy.hourglass], "stamp-visits": ["right", STAMP_CHIP_DY] } as const;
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
              if (b.item === "hourglass" || b.item === "chip-queue") continue;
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
  assert.ok(ratio(FACTORY.mergeInk, FACTORY.merge) >= 4.5, `mergeInk on merge: ${ratio(FACTORY.mergeInk, FACTORY.merge).toFixed(2)}`);
  assert.ok(ratio(FACTORY.floor, FACTORY.hazard) >= 4.5, "floor on hazard");
});

test("the robots on the line keep the rows' heights: the booth row stays 38 px and two robots on a crate stand head to head", () => {
  // The robot's own geometry, inks and phase are checked in test/robot.test.ts.
  // The booth row keeps the height it had with the old robot (head 22: 38 px).
  assert.ok(BOOTH_ROBOT_H <= 38);
  // Two robots on a crate stand side by side with their heads touching; the +N chip and the lane width are checked by laneBoxes.
  const b = robotBox(33);
  assert.ok(Math.abs(robotsW(33, 2) - (b.w + ROBOT.headW * b.u)) < 1e-9);
  assert.equal(robotsW(33, 0), 0);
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

test("every color the line draws comes from FACTORY", () => {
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
  // Live merges animate; only reduced motion lands the belt crates at once.
  assert.equal(shipAnimates({ reduceMotion: true }), false);
  assert.equal(shipAnimates({ reduceMotion: false }), true);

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

  assert.deepEqual(shipCrateSettleTargets(98), { x: 98, opacity: 1, sealScale: 1 });
});


test("the merge card: every queued crate at Merge draws it, the first strongly; the place chip stands on the crate and clears the card (#1859)", () => {
  const g = lineGeometry(false, 964);
  const at = (queue: NonNullable<Crate["queue"]>) => laneDraw(queued(crate(1, "merge", 0), queue), "merge", 0);
  assert.deepEqual(at({ position: 1, first: true, merging: true }).mergeCard, { now: true, strong: true, place: 1 });
  assert.deepEqual(at({ position: 1, first: true, merging: false }).mergeCard, { now: false, strong: true, place: 1 });
  assert.deepEqual(at({ position: 2, first: false, merging: true }).mergeCard, { now: true, strong: false, place: 2 });
  assert.deepEqual(at({ position: 3, first: false, merging: false }).mergeCard, { now: false, strong: false, place: 3 });
  // With no queue data the card is the plain `Merging` one of `Crate.merge`; a crate that is in no queue draws none.
  const plain = laneDraw({ ...crate(2, "merge", 0), merge: { pr: 7, head: "h", since: 0 } }, "merge", 0);
  assert.deepEqual(plain.mergeCard, { now: true, strong: false, place: null });
  assert.equal(laneDraw(crate(3, "merge", 0), "merge", 0).mergeCard, undefined);
  assert.equal(laneDraw(queued(crate(4, "approval", 0), { position: 1, first: true, merging: false }), "approval", 0).mergeCard, undefined);
  // The chip box exists only with a place, stands left at the foot of the crate, and meets no other box.
  const boxes = laneBoxes(g, at({ position: 2, first: false, merging: false }));
  const chip = boxes.find((b) => b.item === "chip-queue")!;
  const crateBox = boxes.find((b) => b.item === "crate")!;
  assert.deepEqual(chip, { item: "chip-queue", cell: "merge", ...chipBox(crateBox, "left", chipDy(g).queue) });
  assert.ok(boxes.some((b) => b.item === "merging"));
  assert.equal(laneBoxes(g, laneDraw({ ...crate(2, "merge", 0), merge: { pr: 7, head: "h", since: 0 } }, "merge", 0)).some((b) => b.item === "chip-queue"), false);
  assert.equal(laneBoxes(g, at({ position: null as never, first: true, merging: true })).some((b) => b.item === "chip-queue"), false);
});
