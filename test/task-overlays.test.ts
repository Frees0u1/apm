// The Tasks board's overlay and drag reducers (client/task-overlays.ts): every transition TaskBoard.tsx dispatches.
import assert from "node:assert/strict";
import test from "node:test";
import { dragReducer, mustCloseSheets, noDrag, noOverlays, overlaysReducer, type Overlays, type OverlaysAction } from "../client/task-overlays.ts";

const run = (s: Overlays, ...actions: OverlaysAction[]) => actions.reduce(overlaysReducer, s);
const running = { repo: "acme/a", issue: 3, run: "r1", state: "running", agentId: "ag" } as const;
const allOpen = run(noOverlays,
  { type: "openMove", key: "acme/a#1" },
  { type: "openBlocked", key: "acme/a#2" },
  { type: "askBlock", target: { repo: "acme/a", number: 1, from: "Ready" } },
  { type: "askClose", target: { repo: "acme/a", issue: 1 } },
  { type: "showAlreadyRunning", target: running },
);

test("each open action opens its overlay, and close closes only the one named", () => {
  assert.deepEqual(allOpen, {
    pickingKey: "acme/a#1", detail: "acme/a#2", blocking: { repo: "acme/a", number: 1, from: "Ready" }, closing: { repo: "acme/a", issue: 1 }, alreadyRunning: running,
  });
  for (const which of ["pickingKey", "detail", "blocking", "closing", "alreadyRunning"] as const) {
    const closed = overlaysReducer(allOpen, { type: "close", which });
    assert.equal(closed[which], null, `close ${which}`);
    for (const other of Object.keys(allOpen) as (keyof Overlays)[]) if (other !== which) assert.equal(closed[other], allOpen[other], `close ${which} keeps ${other}`);
  }
  assert.equal(overlaysReducer(noOverlays, { type: "close", which: "detail" }), noOverlays, "closing a closed overlay changes nothing");
});

test("issueGone closes the Move sheet, and returns the same state when it is closed", () => {
  const gone = overlaysReducer(allOpen, { type: "issueGone" });
  assert.equal(gone.pickingKey, null);
  assert.equal(gone.detail, "acme/a#2");
  assert.equal(overlaysReducer(gone, { type: "issueGone" }), gone);
});

test("closeForPreview closes the Move, Blocked and Block sheets and keeps the dialogs", () => {
  const closed = overlaysReducer(allOpen, { type: "closeForPreview" });
  assert.equal(closed.pickingKey, null);
  assert.equal(closed.detail, null);
  assert.equal(closed.blocking, null);
  assert.deepEqual(closed.closing, { repo: "acme/a", issue: 1 });
  assert.equal(closed.alreadyRunning, running);
});

// TaskBoard dispatches closeForPreview while it renders. A dispatch then always renders again, so the guard must be false
// once the sheets are closed (or the render loops), and a stray dispatch must change nothing.
test("on the preview with no sheet open nothing is dispatched, and a dispatch returns the same state", () => {
  assert.equal(mustCloseSheets(true, noOverlays), false);
  assert.equal(mustCloseSheets(false, allOpen), false, "the full list closes nothing");
  assert.equal(mustCloseSheets(true, allOpen), true);
  const closed = overlaysReducer(allOpen, { type: "closeForPreview" });
  assert.equal(mustCloseSheets(true, closed), false, "the render after the close does not dispatch again");
  assert.equal(overlaysReducer(noOverlays, { type: "closeForPreview" }), noOverlays);
  assert.equal(overlaysReducer(closed, { type: "closeForPreview" }), closed);
  // Each sheet alone still triggers the close.
  for (const a of [{ type: "openMove", key: "k" }, { type: "openBlocked", key: "k" }, { type: "askBlock", target: { repo: "r", number: 1, from: null } }] as OverlaysAction[]) {
    assert.equal(mustCloseSheets(true, overlaysReducer(noOverlays, a)), true, a.type);
  }
});

test("drag: start, hover in and out of cells, and end", () => {
  const drag = { key: "acme/a#1", repo: "acme/a", from: "Ready", states: ["Ready", "Working"] };
  const started = dragReducer(noDrag, { type: "dragStart", drag });
  assert.deepEqual(started, { drag, hover: null });
  const a = dragReducer(started, { type: "hover", cell: "acme/a\0Working", on: true });
  assert.equal(a.hover, "acme/a\0Working");
  assert.equal(dragReducer(a, { type: "hover", cell: "acme/a\0Working", on: true }), a, "the same hover changes nothing");
  // The next cell enters before the last one leaves: the leave keeps the new hover.
  const b = dragReducer(a, { type: "hover", cell: "acme/a\0Ready", on: true });
  assert.equal(dragReducer(b, { type: "hover", cell: "acme/a\0Working", on: false }), b);
  assert.equal(dragReducer(b, { type: "hover", cell: "acme/a\0Ready", on: false }).hover, null);
  assert.deepEqual(dragReducer(b, { type: "dragEnd" }), noDrag);
  assert.equal(dragReducer(noDrag, { type: "dragEnd" }), noDrag, "a move with no drag changes nothing");
});
