// The words and choices of the engine panel and the engine-control sheet (client/engine-text.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { foldedRows, menuChoices, pauseIntro, providerControl, providerMeta, providerState, quietRow, rateLimitText, resumeArgs, runningIndicatorLabel, timeText, type AllPause, type Health, type StoppedRun } from "../client/engine-text.ts";
import { getLanguage, setLanguage, t } from "../client/i18n/index.ts";
import type { ProviderBlock } from "../shared/contracts.ts";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const stopped = (run: string) => ({ run }) as StoppedRun;
const pause = (p: object) => p as AllPause;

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

test("the provider caption gives the reason and counts down to recovery", () => {
  const base: ProviderBlock = { name: "claude", running: [], allowed: true, pause: null, quota: null, status: null };
  assert.equal(providerMeta(base, NOW, t).text, "");
  const until = "2026-12-19T12:00:00Z";
  const paused = { ...base, pause: { id: "p1", kind: "pause" as const, by: "engine", reason: "quota: 5h 95%", at: until, until } };
  assert.equal(providerMeta(paused, NOW, t).text, "Quota limit · 2h 0m left");
  assert.equal(providerMeta(paused, NOW + 60_000, t, "claude").text, "Quota limit (claude) · 1h 59m left");
  assert.equal(providerMeta(paused, Date.parse(until), t).text, "Quota limit");
  assert.equal(providerMeta({ ...paused, pause: { ...paused.pause, by: "ann", reason: "Maintenance" } }, NOW, t).text, "Maintenance · 2h 0m left");
  const gated: ProviderBlock = { ...base, status: { available: false, kind: null, detail: "Session limit", pausePercent: 90, resetsAt: until } };
  assert.equal(providerMeta(gated, NOW, t).text, "Session limit · 2h 0m left");
});

test("the provider status reads Auto normal, Auto quota pause with the reset time, or Off with its expiry (#2663)", () => {
  const base: ProviderBlock = { name: "claude", running: [], allowed: true, pause: null, quota: null, status: null };
  const zone = { timeZone: "Asia/Singapore", locale: "en" };
  assert.deepEqual(providerState(base, NOW, t, zone), { mode: "auto", text: "Normal", warning: false, recoveryAt: null });
  assert.equal(providerState({ ...base, allowed: false }, NOW, t, zone).text, "Normal · not in profile");
  const until = "2026-12-19T12:00:00Z"; // 20:00 in Singapore
  const quota = { ...base, pause: { id: "q", kind: "pause" as const, by: "engine", reason: "quota: 5h 95%", at: until, until } };
  assert.equal(providerState(quota, NOW, t, zone).text, "Quota pause · resets Dec 19, 08:00 PM");
  assert.equal(providerState(quota, NOW, t, { ...zone, inheritedTarget: "claude" }).text, "Quota pause · resets Dec 19, 08:00 PM · (claude)");
  const gated: ProviderBlock = { ...base, status: { available: false, kind: null, detail: "Session limit", pausePercent: 90, resetsAt: until } };
  assert.equal(providerState(gated, NOW, t, zone).text, "Quota pause · resets Dec 19, 08:00 PM");
  assert.equal(providerState({ ...base, pause: quota.pause }, Date.parse(until), t, zone).text, "Quota pause", "no reset time after the recovery time");
  const off = { ...base, pause: { id: "p", kind: "pause" as const, by: "ann", at: "" } };
  assert.deepEqual(providerState(off, NOW, t, zone), { mode: "off", text: "Off", warning: true, recoveryAt: null });
  const timed = { ...base, pause: { id: "p", kind: "pause" as const, by: "ann", at: "", until } };
  assert.equal(providerState(timed, NOW, t, zone).mode, "off", "a timed pause by a person is Off, never Auto");
  assert.equal(providerState(timed, NOW, t, zone).text, "Off · until Dec 19, 08:00 PM");
  assert.equal(providerState({ ...off, pause: { ...off.pause, reason: "Maintenance" } }, NOW, t, zone).text, "Off · Maintenance");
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
    assert.equal(providerState(base, NOW, t).text, "正常");
  } finally {
    setLanguage(before);
  }
});

test("the provider caption leaves out the running count and the indicator label names it (#2603)", () => {
  const base: ProviderBlock = { name: "claude", running: [], allowed: true, pause: null, quota: null, status: null };
  assert.equal(providerMeta(base, NOW, t).text, "");
  assert.equal(runningIndicatorLabel(0, t), null);
  const oneRun = { ...base, running: [{ run: "r1", role: "implementer", ref: null, provider: "claude" }] };
  assert.equal(providerMeta(oneRun, NOW, t).text, "", "a positive count shows in the corner indicator, not in the caption");
  assert.equal(runningIndicatorLabel(1, t), "1 run on it");
  const twoRuns = { ...base, running: [{ run: "r1", role: "implementer", ref: null, provider: "claude" }, { run: "r2", role: "reviewer", ref: null, provider: "claude" }] };
  assert.equal(providerMeta(twoRuns, NOW, t).text, "");
  assert.equal(runningIndicatorLabel(2, t), "2 runs on it");
  const before = getLanguage();
  setLanguage("zh-CN");
  try {
    assert.equal(runningIndicatorLabel(0, t), null);
    assert.equal(runningIndicatorLabel(1, t), "1 个运行使用它");
    assert.equal(runningIndicatorLabel(3, t), "3 个运行使用它");
  } finally {
    setLanguage(before);
  }
});

test("the provider caption leaves the countdown to the dial that shows the same instant (#2605)", () => {
  const base: ProviderBlock = { name: "claude", running: [], allowed: true, pause: null, quota: null, status: null };
  const until = "2026-12-19T12:00:00.000Z";
  const paused = { ...base, pause: { id: "p1", kind: "pause" as const, by: "engine", reason: "quota: 5h 95%", at: until, until } };
  const withReset = (resetsAt: string | null): ProviderBlock => ({ ...paused, quota: { error: null, plan: null, windows: [{ id: "5h", name: "Session", usedPercent: 95, resetsAt, blocked: true }] } } as ProviderBlock);
  assert.equal(providerMeta(withReset("2026-12-19T12:00:00Z"), NOW, t).text, "Quota limit", "same instant in another ISO form");
  assert.equal(providerMeta(withReset(until), NOW, t).text, "Quota limit", "same string");
  assert.equal(providerMeta(withReset("2026-12-19T13:00:00Z"), NOW, t).text, "Quota limit · 2h 0m left", "different instants: both show");
  assert.equal(providerMeta(withReset(null), NOW, t).text, "Quota limit · 2h 0m left", "no dial reset");
  assert.equal(providerMeta(paused, NOW, t).text, "Quota limit · 2h 0m left", "no dial");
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
