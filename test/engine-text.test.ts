// The words and choices of the engine panel and the engine-control sheet (client/engine-text.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { menuChoices, pauseIntro, plural, providerMeta, rateLimitText, resumeArgs, type AllPause, type Health, type StoppedRun } from "../client/engine-text.ts";
import type { ProviderBlock } from "../shared/contracts.ts";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const stopped = (run: string) => ({ run }) as StoppedRun;
const pause = (p: object) => p as AllPause;

test("plural adds an s except for one", () => {
  assert.equal(plural(1, "run"), "1 run");
  assert.equal(plural(0, "run"), "0 runs");
  assert.equal(plural(3, "run"), "3 runs");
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

test("a provider line joins its runs, pause end, quota error and why it is unavailable", () => {
  const base = { name: "claude", running: [], allowed: true, pause: null, quota: null, status: null } as unknown as ProviderBlock;
  assert.equal(providerMeta(base, NOW), "");
  const busy = { ...base, running: [{ ref: { issue: 5 }, role: "implementer" }], allowed: false } as unknown as ProviderBlock;
  assert.match(providerMeta(busy, NOW), /^1 run on it \(implementer · /);
  const quota = { ...base, quota: { error: "boom" } } as unknown as ProviderBlock;
  assert.equal(providerMeta(quota, NOW), "quota: boom");
  const out = { ...base, status: { available: false, pausePercent: 90 } } as unknown as ProviderBlock;
  assert.equal(providerMeta(out, NOW), "Pause threshold 90%");
  const outDetail = { ...base, status: { available: false, detail: "no quota" } } as unknown as ProviderBlock;
  assert.equal(providerMeta(outDetail, NOW), "no quota");
});
