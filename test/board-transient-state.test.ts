// Transient UI state: dialogs drop their form state when they close or switch target, timers stop on replacement or
// unmount, destructive confirmations are scoped per repository, and late async answers write nothing. The logic that can run
// in node is tested directly; the dialogs are React components, so their structure is checked in the source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { confirmKey, isArmed } from "../client/confirmKey.ts";
import { withoutImage } from "../client/draftImages.ts";
import { createRunsTracker, type FetchRunsSections, type PageResult } from "../client/runsSections.ts";
import { createRequestGuard } from "../client/requestGuard.ts";
import { createKeyedTimers, createSlotTimer } from "../client/timers.ts";
import type { RequestImage } from "../shared/contracts.ts";

const src = (file: string) => readFileSync(new URL(`../client/${file}`, import.meta.url), "utf8");

test("dialogs mount a keyed or conditional body instead of resetting state while rendering", () => {
  const wanted: [string, RegExp][] = [
    ["ApmSettings.tsx", /open \? <NewProfileBody \{\.\.\.p\} \/>/],
    ["ApmSettings.tsx", /p\.row \? <OverrideBody key=\{p\.row\.key\}/],
    ["AlreadyRunningDialog.tsx", /target \? <AlreadyRunningBody key=/],
    ["HandBack.tsx", /state \? <HandBackBody key=/],
    ["Requests.tsx", /p\.open \? <RequestsListOpen \{\.\.\.p\} \/>/],
    ["SettingsView.tsx", /open \? <RepoPickerOpen \{\.\.\.p\} \/>/],
    ["TaskBoard.tsx", /target \? <BlockBody key=/],
    ["WorkClose.tsx", /target \? <CloseWorkBody key=/],
  ];
  for (const [file, re] of wanted) assert.match(src(file), re, `${file} mounts its body conditionally`);
  for (const file of ["ApmSettings.tsx", "AlreadyRunningDialog.tsx", "HandBack.tsx", "SettingsView.tsx", "WorkClose.tsx"]) {
    assert.doesNotMatch(src(file), /\bwasOpen\b|\bseenTarget\b|\bseenNumber\b|const \[seen, setSeen\]|searchKey/, `${file} keeps no render-time reset`);
  }
  assert.doesNotMatch(src("TaskBoard.tsx").split("function BlockBody")[0].split("function BlockDialog")[1] ?? "", /seenNumber/);
  assert.doesNotMatch(src("Requests.tsx"), /const \[wasOpen, setWasOpen\]/);
});

// A set during render always renders again, also with the same value: an unguarded one loops until React gives up.
test("the Tasks board closes its sheets on the preview only while one is open", () => {
  const board = src("TaskBoard.tsx");
  assert.match(board, /if \(mustCloseSheets\(readOnly, overlays\)\) dispatch\(\{ type: "closeForPreview" \}\);/);
  assert.doesNotMatch(board, /if \(readOnly\) (\{ )?(setPicking|dispatch)/);
});

test("request guard: only the newest answer counts, and nothing counts after cancel", () => {
  const g = createRequestGuard();
  const a = g.begin();
  const b = g.begin();
  assert.equal(g.isCurrent(a), false, "an older diff answer is stale");
  assert.equal(g.isCurrent(b), true);
  g.cancel();
  assert.equal(g.isCurrent(b), false, "an answer after unmount is dropped");
  assert.equal(g.isCurrent(g.begin()), true, "a remount can ask again");
  assert.match(src("ApmSettings.tsx"), /diffGuard\.current\.isCurrent\(token\)/);
});

test("keyed timers: a repeat start is ignored and flushAll runs each pending removal once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timers = createKeyedTimers();
  const fired: string[] = [];
  const note = (s: string) => void fired.push(s);
  assert.equal(timers.start("a", 100, () => note("a")), true);
  assert.equal(timers.start("a", 100, () => note("a2")), false, "a second remove press while it fades does nothing");
  timers.start("b", 100, () => note("b"));
  timers.flushAll();
  assert.deepEqual(fired, ["a", "b"], "closing the sheet mid-fade still removes the image");
  t.mock.timers.tick(500);
  assert.deepEqual(fired, ["a", "b"], "each removal runs once, not again at its old deadline");
  fired.length = 0;
  assert.equal(timers.size(), 0);
  timers.start("c", 100, () => note("c"));
  t.mock.timers.tick(100);
  assert.deepEqual(fired, ["c"]);
  assert.equal(timers.size(), 0, "a fired timer leaves the map");
});

test("slot timer: a new timer replaces the old one, so request A never clears request B early", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slot = createSlotTimer();
  const fired: string[] = [];
  const note = (s: string) => void fired.push(s);
  slot.set(1000, () => note("A"));
  t.mock.timers.tick(600);
  slot.set(1000, () => note("B"));
  t.mock.timers.tick(600);
  assert.deepEqual(fired, [], "A's timer did not fire at its old deadline");
  t.mock.timers.tick(400);
  assert.deepEqual(fired, ["B"]);
  slot.set(1000, () => note("C"));
  slot.clear();
  t.mock.timers.tick(2000);
  assert.deepEqual(fired, ["B"], "clear on unmount stops the pending timer");
  assert.match(src("Requests.tsx"), /if \(doneRef\.current !== id\) return;/);
});

const img = (data: string): RequestImage => ({ data, mimeType: "image/png", name: `${data}.png` }) as RequestImage;

test("removing an image works on the draft as it is now", () => {
  const rendered = [img("a"), img("b")];
  // Image c was pasted after the render that showed [a, b]: removing b by value keeps it.
  const draft = [img("a"), img("b"), img("c")];
  assert.deepEqual(withoutImage(draft, rendered[1]).map((i) => i.data), ["a", "c"]);
  // The form was sent meanwhile: the draft is empty or new, and nothing comes back.
  assert.deepEqual(withoutImage([], rendered[1]), []);
  assert.deepEqual(withoutImage([img("z")], rendered[1]).map((i) => i.data), ["z"]);
  assert.deepEqual(withoutImage(draft, undefined).map((i) => i.data), ["a", "b", "c"]);
});

test("confirmations are armed per repository and id", () => {
  assert.equal(confirmKey("acme/a", "d1"), "acme/a:d1");
  const armed = confirmKey("acme/a", "d1");
  assert.equal(isArmed(armed, "acme/a", "d1"), true);
  assert.equal(isArmed(armed, "acme/b", "d1"), false, "the same decision id in another repository stays unarmed");
  assert.equal(isArmed(null, "acme/a", "d1"), false);
  const needs = src("NeedsYou.tsx");
  assert.match(needs, /const disarm = \(\) => \{ confirmDrop\.clear\(\); confirmClose\.clear\(\); \};/, "one helper clears both confirmations");
  assert.match(needs, /onPress=\{\(\) => \{ disarm\(\); void p\.send\(/, "sending clears the confirmations");
  assert.match(needs, /onPress=\{disarm\}/, "Cancel clears the confirmations and brings the option row back");
  assert.match(needs, /if \(o\.id === "drop"\) return confirmDrop;\s*return o\.id === closeOption\?\.id \? confirmClose : null;/, "Give up and Close each arm their own confirmation");
  assert.match(needs, /confirms\.press\(confirmKey\(repo, d\.id\)\)/, "the confirmation arms per repository and id");
  assert.doesNotMatch(needs, /confirmDrop !== d\.id|confirmClose !== d\.id/);
});

test("replacing a saved secret stays armed while the new one is generated, until it succeeds or is cancelled", () => {
  const live = src("LiveUpdates.tsx");
  assert.match(live, /if \(stored\.secret && !sure\) return void confirm\.press\("secret"\); generate\.mutate\(\);/, "the second press does not disarm before generate");
  assert.match(live, /onSuccess: \(\{ secret \}\) => \{.*confirm\.clear\(\)/, "success clears the confirmation");
});

test("runs tracker: a deep-link answer after dispose writes nothing and consumes no nonce", async () => {
  const answers: { resolve(v: unknown): void; reject(e: unknown): void }[] = [];
  const fetch: FetchRunsSections = {
    attentionPage: () => new Promise<PageResult>(() => undefined),
    runsPage: () => new Promise<PageResult>(() => undefined),
    runRecord: () => new Promise<unknown>((resolve, reject) => void answers.push({ resolve, reject })),
  };
  const tracker = createRunsTracker(fetch, () => undefined, String);
  const opened: string[] = [];
  const settled: number[] = [];
  tracker.select("acme/a", "active", "", new Set());
  tracker.deepLink("acme/a", "r9", 1, (r) => void opened.push(r.run), (n) => void settled.push(n));
  tracker.deepLink("acme/a", "r8", 2, (r) => void opened.push(r.run), (n) => void settled.push(n));
  tracker.dispose();
  answers[0].resolve({ run: "r9", role: "implementer", phase: "implement", ref: { issue: 1, pr: null }, state: "running", attempt: 1, provider: "p", model: "m",
    startedBy: { kind: "engine" }, times: { admitted: "2026-12-06T10:00:00Z", updated: "2026-12-06T10:00:00Z" }, note: null, agentId: "a", result: null, delivery: null, routed: null, backend: { agentId: "a" } });
  answers[1].reject(new Error("gone"));
  await new Promise((res) => setImmediate(res, 0));
  await new Promise((res) => setImmediate(res, 0));
  assert.deepEqual(opened, []);
  assert.deepEqual(settled, []);
});

test("hooks read current RPC callers and open rows from effects", () => {
  const paging = src("useRunsPaging.ts");
  assert.match(paging, /useLayoutEffect\(\(\) => \{ rpc\.page = page;/, "the tracker reads the newest RPC callers");
  assert.doesNotMatch(paging, /\n {2}if \(pending && wanted\)/, "onRow is never called while rendering");
  assert.match(paging, /tracker\.select\(repo, filter, base, liveIds\); \}, \[tracker, repo, filter, base, liveIds, snap\]\)/, "a section dropped after an answer under an old key is read again");
  assert.match(src("motion.ts"), /\}, \[slide, layout, items, render\]\)/, "a web card measures again when its parent renders");
  assert.match(src("motion.ts"), /useEffect\(\(\) => \(\) => \{ stopRef\.current\?\.\(\); \}, \[\]\)/, "useFlowScroll stops its spring on unmount");
  assert.match(src("TaskBoard.tsx"), /useEffect\(\(\) => \{ if \(!mutPendingRef\.current\) resetMut\(\); \}, \[forKey, closed, resetMut, mutPendingRef\]\)/, "BlockedSheet drops a stale reply error");
});
