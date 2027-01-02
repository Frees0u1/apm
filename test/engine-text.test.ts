// The words and choices of the engine panel and the engine-control sheet (client/engine-text.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { estimateText, foldedRows, menuChoices, pauseIntro, providerControl, providerIndicator, quietRow, rateLimitText, resumeArgs, saysNothing, speedLine, timeText, type AllPause, type Health, type StoppedRun } from "../client/engine-text.ts";
import { getLanguage, setLanguage, t } from "../client/i18n/index.ts";
import type { ProviderBlock } from "../shared/contracts.ts";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const stopped = (run: string) => ({ run }) as StoppedRun;
const pause = (p: object) => p as AllPause;

test("Supervisor says folds parts with no content and keeps real messages (#2902)", () => {
  for (const v of ["", "  ", "nothing", "Nothing is stuck", "nothing stuck", "nothing needs you", "nothing right now", "nothing to report.", "nothing.", "none", "-", "无", "没有", "暂无"]) assert.equal(saysNothing(v), true, v);
  for (const v of ["no autopilot rights", "没有自动驾驶权限", "waiting, nothing else", "nothingness", "nothing merges until #98 is rebased", "nothing is running because all providers are paused", "nothing else, but PR #42 needs approval", "none of the PRs merge", "#12 stuck"]) assert.equal(saysNothing(v), false, v);
});

test("compact folds only the supervisor provider; machine rows live on the Machine page (#2634)", () => {
  assert.deepEqual(foldedRows(true, { provider: true }, false), ["provider"]);
  assert.deepEqual(foldedRows(true, { provider: true }, true), ["provider"]);
  assert.deepEqual(foldedRows(false, { provider: true }, false), []);
  assert.deepEqual(foldedRows(true, { provider: false }, false), []);
  assert.deepEqual(foldedRows(true, { host: true, github: true, profile: true, provider: true } as never, false), ["provider"]);
});

test("the GitHub text is empty without a limit, a backoff wins over the quota", () => {
  assert.equal(rateLimitText(undefined, NOW, t), null);
  assert.equal(rateLimitText({} as Health, NOW, t), null);
  const quota = rateLimitText({ rateLimit: { remaining: 40, limit: 50, identity: "bot" } } as Health, NOW, t);
  assert.deepEqual(quota, { text: "40/50 (bot)", limited: false });
  const noIdentity = rateLimitText({ rateLimit: { remaining: 1, limit: 5 } } as Health, NOW, t);
  assert.equal(noIdentity?.text, "1/5");
  const both = { rateLimit: { remaining: 1, limit: 5 }, rateLimitBackoff: { until: "2026-12-19T11:00:00Z" } } as Health;
  assert.match(rateLimitText(both, NOW, t)!.text, /^rate limited until /);
  assert.equal(rateLimitText(both, NOW, t)!.limited, true);
  const past = { rateLimit: { remaining: 1, limit: 5 }, rateLimitBackoff: { until: "2026-12-19T09:00:00Z" } } as Health;
  assert.equal(rateLimitText(past, NOW, t)!.limited, false);
});

test("each off step names what it does", () => {
  assert.match(pauseIntro("no-new", 0, false, t), /^No new issues will be picked/);
  assert.match(pauseIntro("drain", 1, false, t), /^No new agents will start\. 1 live run will finish/);
  assert.match(pauseIntro("drain", 2, false, t), /^No new agents will start\. 2 live runs will finish/);
  assert.match(pauseIntro("drain", 0, false, t), /engine will go off immediately\.$/);
  assert.match(pauseIntro("stop", 1, true, t), /^Loading 1 live agent… /);
  assert.match(pauseIntro("stop", 2, false, t), /^Stop and archive 2 live agents immediately/);
  assert.match(pauseIntro("stop", 0, true, t), /^No live agents are running/);
});

test("the menu offers only what the current pause allows", () => {
  assert.deepEqual(menuChoices(null, 2), { noNew: true, drain: true, stop: true, resume: false });
  assert.deepEqual(menuChoices(pause({ noNew: true }), 2), { noNew: false, drain: true, stop: true, resume: true });
  assert.deepEqual(menuChoices(pause({ noNew: false }), 2), { noNew: false, drain: false, stop: true, resume: true });
  assert.equal(menuChoices(pause({ noNew: false }), 0).stop, false, "draining with no live run has nothing left to stop");
  assert.equal(menuChoices(pause({ noNew: true }), 0).stop, true);
  assert.equal(menuChoices(pause({ hard: true }), 2).stop, false, "a hard stop cannot be stopped again");
});

test("resume restarts the kept stopped runs and drops the unchecked ones", () => {
  const runs = [stopped("a"), stopped("b")];
  assert.deepEqual(resumeArgs([], {}, false), { pause: false, restartStopped: undefined, dropRuns: undefined });
  assert.deepEqual(resumeArgs(runs, {}, false), { pause: false, restartStopped: true, dropRuns: [] });
  assert.deepEqual(resumeArgs(runs, { b: true }, false), { pause: false, restartStopped: true, dropRuns: ["b"] });
  assert.deepEqual(resumeArgs(runs, { a: true, b: true }, false), { pause: false, restartStopped: false, dropRuns: undefined });
  assert.deepEqual(resumeArgs(runs, {}, true), { pause: false, restartStopped: false, dropRuns: undefined });
});

// The 12 rows of the state table in docs/design.md 15.2.
test("the state indicator maps each provider state to one colour, a count and the tooltip facts (#2876)", () => {
  const zone = { timeZone: "UTC", locale: "en" };
  const session = "2026-12-19T12:00:00Z";
  const week = "2026-12-24T00:00:00Z";
  const quota = { error: null, plan: null, windows: [
    { id: "5h", name: "Session", usedPercent: 40, resetsAt: session },
    { id: "7d", name: "Weekly", usedPercent: 55, resetsAt: week },
  ] };
  const base: ProviderBlock = { name: "codex", running: [], allowed: true, pause: null, quota, status: null };
  const run = (id: string) => ({ run: id, role: "implementer", ref: null, provider: "codex" });
  const ind = (x: ProviderBlock, key = "codex", guardOff = false) => providerIndicator(x, key, NOW, t, { ...zone, guardOff });
  const quotaPause = (until: string) => ({ id: "q", kind: "pause" as const, by: "engine", reason: "quota: 5h 95%", at: "", until });
  // 1, 2: green; the arc turns and the count is the runs on the provider
  const busy = ind({ ...base, running: [run("r1"), run("r2")] });
  assert.deepEqual([busy.tone, busy.hollow, busy.turning, busy.count, busy.state, busy.lines], ["green", false, true, 2, "Auto · Normal", ["2 runs"]]);
  assert.deepEqual([ind(base).tone, ind(base).turning, ind(base).count, ind(base).lines], ["green", false, 0, []]);
  // 3: a session threshold pause; the count is the runs that wait for quota
  const waiting = [{ run: "r3", provider: "codex" }];
  const s = ind({ ...base, pause: quotaPause(session), waiting });
  assert.deepEqual([s.tone, s.count, s.state, s.lines], ["yellow", 1, "Auto · Quota pause", ["Resets Dec 19, 12:00 PM", "1 run waits for quota"]]);
  // 4: a pause that ends with the weekly window is the weekly threshold pause (the same instant in another ISO form)
  const w = ind({ ...base, pause: quotaPause("2026-12-24T00:00:00.000Z"), running: [run("r1")], waiting: [...waiting, { run: "queue:#12", provider: "codex" }] });
  assert.deepEqual([w.tone, w.turning, w.count, w.state], ["yellow", true, 2, "Auto · Weekly threshold pause"]);
  assert.deepEqual(w.lines, ["Resets Dec 24, 12:00 AM", "1 run", "2 runs wait for quota"], "both counts when both are more than 0");
  // 5: the provider refused work
  const wall = ind({ ...base, status: { available: false, kind: null, detail: "Session limit", pausePercent: 90, resetsAt: session }, waiting });
  assert.deepEqual([wall.tone, wall.count, wall.state, wall.lines], ["red", 1, "Auto · Quota wall", ["Resets Dec 19, 12:00 PM", "1 run waits for quota"]]);
  // 7, 8: Off, with and without an expiry, with the reason
  const off = ind({ ...base, pause: { id: "p", kind: "pause", by: "ann", at: "", reason: "Maintenance" }, running: [run("r1")] });
  assert.deepEqual([off.tone, off.turning, off.count, off.state, off.lines], ["gray", true, 1, "Off", ["Reason: Maintenance", "1 run"]]);
  assert.equal(ind({ ...base, pause: { id: "p", kind: "pause", by: "ann", at: "", until: session } }).state, "Off until Dec 19, 12:00 PM");
  assert.equal(ind({ ...base, pause: { id: "p", kind: "pause", by: "ann", at: "", until: "2026-12-19T09:00:00Z" } }).state, "Off", "a past expiry shows no time");
  // 9: a pool tile that inherits the base pause takes the base colour and names the base
  const pool = ind({ ...base, name: "agy", pause: { id: "p", kind: "pause", by: "ann", at: "", provider: "agy" } }, "agy:gemini");
  assert.deepEqual([pool.tone, pool.lines], ["gray", ["From agy"]]);
  assert.deepEqual(ind({ ...base, name: "agy", pause: { ...quotaPause(session), provider: "agy" } }, "agy:gemini").tone, "yellow");
  // 10: the usage is unknown or the read failed: the colour of the state, hollow
  const unknown = ind({ ...base, quota: null });
  assert.deepEqual([unknown.tone, unknown.hollow, unknown.state], ["green", true, "Auto · Quota unknown"]);
  const failed = ind({ ...base, quota: { ...quota, error: "timeout" }, pause: quotaPause(session) });
  assert.deepEqual([failed.tone, failed.hollow, failed.lines], ["yellow", true, ["Resets Dec 19, 12:00 PM", "Quota read failed: timeout"]]);
  // 11: not in the active profile
  const out = ind({ ...base, allowed: false });
  assert.deepEqual([out.tone, out.state], ["gray", "Auto · Not in profile"]);
  // Precedence: Off, not in profile, recovery check, quota pause, quota wall, green. The winner gives the colour and the count.
  const outPaused = ind({ ...base, allowed: false, pause: quotaPause(session), running: [run("r1")], waiting });
  assert.deepEqual([outPaused.tone, outPaused.state, outPaused.count], ["gray", "Auto · Not in profile", 1], "not in profile wins over a quota pause and counts the running runs");
  const offOut = ind({ ...base, allowed: false, pause: { id: "p", kind: "pause", by: "ann", at: "" } });
  assert.equal(offOut.state, "Off", "Off wins over not in profile");
  const pauseWall = ind({ ...base, pause: quotaPause(session), status: { available: false, kind: null, detail: "Session limit", pausePercent: 90, resetsAt: session } });
  assert.deepEqual([pauseWall.tone, pauseWall.state], ["yellow", "Auto · Quota pause"], "a quota pause wins over the quota wall");
  // 12: the quota guard off changes no colour and adds one line
  const guard = ind(base, "codex", true);
  assert.deepEqual([guard.tone, guard.lines], ["green", ["No auto-pause"]]);
  // The label is the one accessible source: it says the state and every fact in words, with no promise of more.
  assert.equal(s.a11y, "codex state: Auto, Quota pause, Resets Dec 19, 12:00 PM, 1 run waits for quota");
  // A past reset shows no reset line.
  assert.deepEqual(providerIndicator({ ...base, pause: quotaPause(session) }, "codex", Date.parse(session), t, zone).lines, []);
});

test("the speed line gives the exhaustion estimate in one unit, Lasts to reset, or No speed (#2876)", () => {
  assert.equal(estimateText(3 * 24 * 3_600_000 + 5 * 3_600_000), "3d");
  assert.equal(estimateText(3 * 3_600_000 + 59 * 60_000), "3h");
  assert.equal(estimateText(11 * 60_000 + 59_000), "11m");
  assert.equal(estimateText(5_000), "1m");
  assert.deepEqual(speedLine(18, 3 * 3_600_000, t), { text: "Empty in 3h", muted: false });
  assert.deepEqual(speedLine(18, null, t), { text: "Lasts to reset", muted: false });
  assert.deepEqual(speedLine(0, null, t), { text: "No speed", muted: true }, "a zero speed never reads 0%/h");
  assert.deepEqual(speedLine(null, null, t), { text: "No speed", muted: true });
  const before = getLanguage();
  setLanguage("zh-CN");
  try {
    assert.equal(speedLine(18, 3 * 3_600_000, t).text, "预计 3h 用完");
    assert.equal(speedLine(18, null, t).text, "撑到重置");
    assert.equal(providerIndicator({ name: "codex", running: [], allowed: true, pause: null, quota: null, status: null }, "codex", NOW, t).a11y, "codex 状态：自动，额度未知");
  } finally {
    setLanguage(before);
  }
});

test("the Auto / Off control names its mode and what a press does, also for a pause inherited from the base (#2663)", () => {
  const base: ProviderBlock = { name: "agy", running: [], allowed: true, pause: null, quota: null, status: null };
  const auto = providerControl(base, "agy:gemini", t);
  assert.deepEqual([auto.mode, auto.target], ["auto", "agy:gemini"]);
  assert.equal(auto.autoLabel, "Auto. agy:gemini follows its quota");
  assert.deepEqual(auto.lift, []);
  assert.equal(auto.offLabel, "Set agy:gemini to Off. It starts no new work. Live runs continue");
  const inherited = providerControl({ ...base, pause: { id: "p", kind: "pause", by: "ann", at: "", provider: "agy" } }, "agy:gemini", t);
  assert.deepEqual([inherited.mode, inherited.target], ["off", "agy"]);
  assert.equal(inherited.autoLabel, "Set agy:gemini to Auto. Lifts the manual pause on agy. Quota pauses stay");
  assert.equal(inherited.offLabel, "Off. agy:gemini starts no new work");
  assert.deepEqual(inherited.lift, ["agy"]);
  // The pool holds its own pause and the base holds one too: one press of Auto lifts both.
  const own = { ...base, pause: { id: "p2", kind: "pause" as const, by: "ann", at: "", provider: "agy:gemini" } };
  const basePause = { id: "p", kind: "pause" as const, by: "ann", at: "", provider: "agy" };
  const both = providerControl(own, "agy:gemini", t, basePause);
  assert.deepEqual([both.mode, both.target, both.lift], ["off", "agy:gemini", ["agy:gemini", "agy"]]);
  assert.equal(both.autoLabel, "Set agy:gemini to Auto. Lifts the manual pauses on agy:gemini and on agy, so the pools of agy that inherit it follow their quota too. Quota pauses stay");
  assert.deepEqual(providerControl(own, "agy:gemini", t, { ...basePause, by: "engine", reason: "quota: x" }).lift, ["agy:gemini"], "a quota pause on the base stays");
  assert.deepEqual(providerControl(own, "agy:gemini", t, null).lift, ["agy:gemini"]);
  const quotaPaused = providerControl({ ...base, pause: { id: "q", kind: "pause", by: "engine", reason: "quota: x", at: "", provider: "agy" } }, "agy:gemini", t);
  assert.deepEqual([quotaPaused.mode, quotaPaused.target], ["auto", "agy:gemini"], "Off on a quota-paused pool pauses the pool itself");
  const before = getLanguage();
  setLanguage("zh-CN");
  try {
    assert.equal(providerControl(base, "claude", t).autoLabel, "自动。claude 按额度运行");
  } finally {
    setLanguage(before);
  }
});

test("the Quiet row names the provider, the reason once, and the clearing path (#2543)", () => {
  const until = "2026-12-19T12:00:00Z";
  const known = quietRow({ until, reason: "exhausted", provider: "claude" }, t, "UTC");
  assert.match(known.title, /^Quiet until /);
  assert.equal(known.meta, "Provider claude");
  assert.equal(known.chip, "Out of quota");
  assert.ok(![known.title, known.meta, known.chip, known.a11y].some((s) => /exhausted/i.test(s ?? "")), "no raw exhausted word");
  assert.ok(!(known.meta ?? "").includes(known.chip), "the reason shows one time: the meta names the provider, the chip names the reason");
  const pausedNoProvider = quietRow({ until, reason: "paused", provider: null }, t, "UTC");
  assert.match(pausedNoProvider.title, /^Quiet until /);
  assert.equal(pausedNoProvider.meta, undefined);
  assert.equal(pausedNoProvider.chip, "Paused");
  const noEnd = quietRow({ until: null, reason: "exhausted", provider: "claude" }, t, "UTC");
  assert.equal(noEnd.title, "Quiet, no end time known");
  assert.equal(noEnd.meta, "Provider claude");
  assert.equal(noEnd.chip, "Out of quota");
  const before = getLanguage();
  setLanguage("zh-CN");
  try {
    const zh = quietRow({ until, reason: "exhausted", provider: "claude" }, t, "UTC");
    assert.match(zh.title, /^静默至 /);
    assert.equal(zh.meta, "提供方 claude");
    assert.equal(zh.chip, "额度已用完");
    assert.ok(![zh.title, zh.meta, zh.chip, zh.a11y].some((s) => /exhausted/i.test(s ?? "")), "no raw exhausted word in zh-CN");
    const zhNoEndNoProvider = quietRow({ until: null, reason: "paused" }, t, "UTC");
    assert.equal(zhNoEndNoProvider.title, "静默，结束时间未知");
    assert.equal(zhNoEndNoProvider.meta, undefined);
    assert.equal(zhNoEndNoProvider.chip, "已暂停");
  } finally {
    setLanguage(before);
  }
});

test("the GitHub row's times use the board zone (#2384)", () => {
  const both = { rateLimit: { remaining: 1, limit: 5, resetAt: "2026-12-19T16:30:00Z" }, rateLimitBackoff: { until: "2026-12-19T16:30:00Z" } } as Health;
  assert.match(rateLimitText(both, NOW, t, "Asia/Tokyo")!.text, /01:30/);
  assert.doesNotMatch(rateLimitText(both, NOW, t, "UTC")!.text, /01:30/);
  const quota = { rateLimit: { remaining: 1, limit: 5, resetAt: "2026-12-19T16:30:00Z" } } as Health;
  assert.match(rateLimitText(quota, NOW, t, "Asia/Tokyo")!.text, /^1\/5 · resets .*01:30/);
  assert.equal(timeText("2026-12-19T16:30:00Z", "Asia/Tokyo"), new Date("2026-12-19T16:30:00Z").toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" }));
});
