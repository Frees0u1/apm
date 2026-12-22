// The words and choices of the engine panel and the engine-control sheet (client/engine-text.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { foldedRows, menuChoices, pauseIntro, plural, providerMeta, rateLimitText, resumeArgs, type AllPause, type Health, type StoppedRun } from "../client/engine-text.ts";
import type { ProviderBlock } from "../shared/contracts.ts";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const stopped = (run: string) => ({ run }) as StoppedRun;
const pause = (p: object) => p as AllPause;

test("plural adds an s except for one", () => {
  assert.equal(plural(1, "run"), "1 run");
  assert.equal(plural(0, "run"), "0 runs");
  assert.equal(plural(3, "run"), "3 runs");
});

test("compact folds host, GitHub, profile and provider; a rate-limited GitHub row stays out; wide folds nothing", () => {
  const all = { host: true, github: true, profile: true, provider: true };
  assert.deepEqual(foldedRows(true, all, false), ["host", "github", "profile", "provider"]);
  assert.deepEqual(foldedRows(true, all, true), ["host", "profile", "provider"]);
  assert.deepEqual(foldedRows(false, all, false), []);
  assert.deepEqual(foldedRows(true, { host: false, github: false, profile: false, provider: false }, false), []);
  assert.deepEqual(foldedRows(true, { host: false, github: true, profile: false, provider: false }, true), []);
});

test("the GitHub text is empty without a limit, a backoff wins over the quota", () => {
  assert.equal(rateLimitText(undefined, NOW), null);
  assert.equal(rateLimitText({} as Health, NOW), null);
  const quota = rateLimitText({ rateLimit: { remaining: 40, limit: 50, identity: "bot" } } as Health, NOW);
  assert.deepEqual(quota, { text: "40/50 (bot)", limited: false });
  const noIdentity = rateLimitText({ rateLimit: { remaining: 1, limit: 5 } } as Health, NOW);
  assert.equal(noIdentity?.text, "1/5");
  const both = { rateLimit: { remaining: 1, limit: 5 }, rateLimitBackoff: { until: "2026-12-19T11:00:00Z" } } as Health;
  assert.match(rateLimitText(both, NOW)!.text, /^rate limited until /);
  assert.equal(rateLimitText(both, NOW)!.limited, true);
  const past = { rateLimit: { remaining: 1, limit: 5 }, rateLimitBackoff: { until: "2026-12-19T09:00:00Z" } } as Health;
  assert.equal(rateLimitText(past, NOW)!.limited, false);
});

test("each off step names what it does", () => {
  assert.match(pauseIntro("no-new", 0, false), /^No new issues will be picked/);
  assert.match(pauseIntro("drain", 2, false), /^No new agents will start\. 2 live runs will finish/);
  assert.match(pauseIntro("drain", 0, false), /engine will go off immediately\.$/);
  assert.match(pauseIntro("stop", 1, true), /^Loading 1 live agent… /);
  assert.match(pauseIntro("stop", 2, false), /^Stop and archive 2 live agents immediately/);
  assert.match(pauseIntro("stop", 0, true), /^No live agents are running/);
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
  assert.equal(providerMeta(base, NOW).text, "");
  const until = "2026-12-19T12:00:00Z";
  const paused = { ...base, pause: { id: "p1", kind: "pause" as const, by: "engine", reason: "quota: 5h 95%", at: until, until } };
  assert.equal(providerMeta(paused, NOW).text, "Quota limit · 2h 0m left");
  assert.equal(providerMeta(paused, NOW + 60_000, "claude").text, "Quota limit (claude) · 1h 59m left");
  assert.equal(providerMeta(paused, Date.parse(until)).text, "Quota limit");
  assert.equal(providerMeta({ ...paused, pause: { ...paused.pause, by: "ann", reason: "Maintenance" } }, NOW).text, "Maintenance · 2h 0m left");
  const gated: ProviderBlock = { ...base, status: { available: false, kind: null, detail: "Session limit", pausePercent: 90, resetsAt: until } };
  assert.equal(providerMeta(gated, NOW).text, "Session limit · 2h 0m left");
});
