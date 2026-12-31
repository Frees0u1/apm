// Engine ticks under provider quota: usage, rejection parsing, the resume probe, AGY suspension and the probe pool (workflow/lib/engine/recovery.mjs, docs/architecture-v2/09 section 9.8).
import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { usageFromMuseCli } from "../workflow/lib/engine/backends/test-support.mjs";
import { normalizeUsage, quotaCheck } from "../workflow/lib/engine/quota.mjs";
import { quotaRejection } from "../workflow/lib/engine/recovery.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { bare, issue, report, setup } from "./engine-tick-helper.mjs";

test("quota: muse CLI windows pause over the threshold and clear once the window drops or resets", () => {
  const now = Date.parse("2026-12-22T01:00:00Z");
  const config = { quota: { enabled: true, pausePercent: 90 } };
  const usage = (session, weekly, resetsAt) => normalizeUsage({ providers: [usageFromMuseCli(JSON.stringify({ schemaVersion: 1, allowance: { window: { usedPercent: session, resetsAtMs: Date.parse(resetsAt) }, weekly: { usedPercent: weekly, resetsAtMs: Date.parse("2026-12-28T00:00:00Z") } } }), "muse", now)] }, now);
  const over = quotaCheck(config, usage(95, 10, "2026-12-22T05:00:00Z"), "muse", 90, now);
  assert.equal(over.over, true);
  assert.match(over.detail, /Session 95% >= 90%/);
  assert.equal(quotaCheck(config, usage(30, 10, "2026-12-22T05:00:00Z"), "muse", 90, now).over, false, "the window dropped");
  assert.equal(quotaCheck(config, usage(95, 10, "2026-12-22T05:00:00Z"), "muse", 90, Date.parse("2026-12-22T05:00:01Z")).over, false, "the window reset");
  assert.equal(quotaCheck(config, usage(20, 100, "2026-12-22T05:00:00Z"), "muse", 90, now).over, true, "a full weekly window pauses");
});

test("quota: normalizeUsage keeps the CLI usage state for the next tick and drops an empty one", () => {
  const cliUsage = { muse: { at: 1, entry: null } };
  assert.deepEqual(normalizeUsage({ providers: [], cliUsage }, 5).cliUsage, cliUsage);
  assert.equal("cliUsage" in normalizeUsage({ providers: [], cliUsage: {} }, 5), false);
});

test("quota rejection recognizes structured and explicit provider limits, but not transient throttles", () => {
  const now = Date.parse("2026-12-06T10:00:00Z");
  assert.equal(quotaRejection("agy:gemini", "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.", now, now).pool, "agy:gemini");
  assert.equal(quotaRejection("claude", "You've hit your weekly limit · resets Dec 9 at 12pm (Asia/Singapore)", now, now).pool, "claude");
  assert.equal(quotaRejection("codex", "ERROR: You've hit your usage limit. Try again at 7:58 PM.", now, now).pool, "codex");
  assert.equal(quotaRejection("codebuddy", { code: "-32003", error: "Provider request failed", diagnostic: '{"statusCode":429,"category":"quota"}' }, now, now).pool, "codebuddy");
  // Muse's own subscription 429 (observed live): the banner names the pool and the shared ISO parse reads the reset.
  const muse429 = "API error 429 [request_id=1d556ab1]: Subscription quota exhausted. Your usage window resets at 2026-12-06T11:47:12Z. (rate_limit_error)";
  assert.deepEqual(quotaRejection("muse", muse429, now, now), { pool: "muse", retryAt: Date.parse("2026-12-06T11:47:12Z"), resetsAt: "2026-12-06T11:47:12.000Z", detail: "Subscription quota exhausted", failures: 1 });
  assert.equal(quotaRejection("muse", "API Error: Server is temporarily limiting requests", now, now), null);
  assert.equal(quotaRejection("claude", "API Error: Server is temporarily limiting requests", now, now), null);
  assert.equal(quotaRejection("codex", "ECONNRESET", now, now), null);
});

test("quota rejection reads the reset of a Claude banner as a clock time in its zone (#1789)", () => {
  const banner = (time, zone) => `You've hit your 5-hour limit · resets ${time} (${zone})`;
  const resetsAt = (text, at) => quotaRejection("claude", text, Date.parse(at), Date.parse(at) + 9_000).resetsAt;
  // 02:22:29Z is 10:22 in Singapore (UTC+8): 2:30pm is the same day, 06:30Z.
  const live = quotaRejection("claude", banner("2:30pm", "Asia/Singapore"), Date.parse("2026-12-24T02:22:29Z"), Date.parse("2026-12-24T02:22:38Z"));
  assert.equal(live.resetsAt, "2026-12-24T06:30:00.000Z");
  assert.equal(live.retryAt, Date.parse("2026-12-24T06:30:00Z"));
  // 23:00 in Singapore: 1:15am is after midnight, on the next day there.
  assert.equal(resetsAt(banner("1:15am", "Asia/Singapore"), "2026-12-24T15:00:00Z"), "2026-12-24T17:15:00.000Z");
  // 12am is midnight, 12pm is noon; a time without minutes counts as :00.
  assert.equal(resetsAt(banner("12am", "Asia/Singapore"), "2026-12-24T15:00:00Z"), "2026-12-24T16:00:00.000Z");
  assert.equal(resetsAt(banner("12pm", "Asia/Singapore"), "2026-12-24T02:00:00Z"), "2026-12-24T04:00:00.000Z");
  // New York moves from EST (UTC-5) to EDT (UTC-4) at 2am on 2026-03-08: 3:30am that day is 07:30Z, not 08:30Z.
  assert.equal(resetsAt(banner("3:30am", "America/New_York"), "2026-03-08T05:00:00Z"), "2026-03-08T07:30:00.000Z");
  // And back to EST at 2am on 2026-11-01: 9am that day is 14:00Z.
  assert.equal(resetsAt(banner("9am", "America/New_York"), "2026-11-01T04:30:00Z"), "2026-11-01T14:00:00.000Z");
  // An unknown zone or a time that is not a clock time gives no reset: the run waits on the backoff.
  const unknown = quotaRejection("claude", banner("2:30pm", "Mars/Olympus_Mons"), Date.parse("2026-12-24T02:22:29Z"), Date.parse("2026-12-24T02:22:29Z"));
  assert.equal(unknown.resetsAt, null);
  assert.equal(unknown.retryAt, Date.parse("2026-12-24T02:23:29Z"));
  assert.equal(resetsAt(banner("13:30pm", "Asia/Singapore"), "2026-12-24T02:22:29Z"), null);
  // The engine saw the banner late (15:00 in Singapore, the reset was 14:30): the nearest 2:30pm is past, so no reset and
  // the backoff, not tomorrow's 2:30pm.
  const late = quotaRejection("claude", banner("2:30pm", "Asia/Singapore"), Date.parse("2026-12-24T07:00:00Z"), Date.parse("2026-12-24T07:00:00Z"));
  assert.equal(late.resetsAt, null);
  assert.equal(late.retryAt, Date.parse("2026-12-24T07:01:00Z"));
  // A weekly banner with a date is past the 24-hour cap and is not read as a clock time.
  assert.equal(resetsAt("You've hit your weekly limit · resets Dec 27, 9am (Asia/Singapore)", "2026-12-24T02:22:29Z"), null);
});

test("a resumed quota probe drops its old backend error; the same error still shown with no turn id does not suspend it again (#1789)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const old = "You've hit your usage limit";
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, old);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  assert.equal(runs.readRun(dir, run).delivery.backendError, old);

  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }]);
  const resumed = runs.readRun(dir, run);
  assert.equal(resumed.quotaProbe, "claude");
  assert.equal(resumed.delivery.backendError, undefined);
  assert.equal(resumed.delivery.backendFailure, undefined);
  assert.equal(resumed.delivery.staleError, old);

  // The new turn ends with no error and no report. The backend still shows the old error, with no turn id (Paseo's
  // fallback from the agent's lastError).
  advance(1_000);
  mem.finish(run, "Working on it", new Date(engine.now()).toISOString());
  Object.assign(mem.byRun(run), { lastError: old, lastFailure: { error: old } });
  const collected = (await tick(engine)).collected;
  assert.deepEqual(collected, [{ run, to: "running", reask: 1 }]);
  const asked = runs.readRun(dir, run);
  assert.equal(asked.state, "running");
  assert.equal(asked.delivery.backendError, null);
  assert.equal(asked.quotaProbe, null);

  // The same error with no turn id on an agent in error is a turn that failed again: it is captured and suspends the run.
  advance(1_000);
  mem.finish(run, "Still no report", new Date(engine.now()).toISOString());
  mem.fail(run, old);
  assert.deepEqual((await tick(engine)).collected, [{ run, to: "suspended", pool: "claude" }]);
  assert.equal(runs.readRun(dir, run).delivery.backendError, old);
});

test("a continued run on an agent that still shows an old quota error is asked for its report, not suspended (#1789)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  const old = "You've hit your usage limit";
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  // Paseo still shows an old quota banner as the agent's error, with no turn id.
  const agent = () => Object.assign(mem.byRun(first), { lastError: old, lastFailure: { error: old } });
  agent();
  await tick(engine);

  // The next turn of the issue continues on the same agent: the error from before the dispatch is stale.
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const next = (await tick(engine)).started[0].run;
  assert.notEqual(next, first);
  assert.equal(runs.readRun(dir, next).state, "running");
  assert.equal(runs.readRun(dir, next).delivery.staleError, old);

  // Its turn ends with no error and no report, and the agent still shows the old error.
  advance(1_000);
  mem.finish(first, "Working on it", new Date(engine.now()).toISOString());
  agent();
  assert.deepEqual((await tick(engine)).collected, [{ run: next, to: "running", reask: 1 }]);
});

test("quota: a fresh usage report clears a quota rejection early, before its retry time", async (t) => {
  const { normalizeUsage, writeUsage } = await import("../workflow/lib/engine/quota.mjs");
  const { recordQuotaRejection, recoveryProviderStatus } = await import("../workflow/lib/engine/recovery.mjs");
  const { usageFromReports } = await import("../workflow/lib/engine/backends/test-support.mjs");
  const { dir, engine, advance } = setup(t, { issues: [] });
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  // A rejection observed now, with a 30-minute backoff.
  const rejectedAt = engine.now();
  recordQuotaRejection(dir, { pool: "claude", retryAt: rejectedAt + 30 * 60_000, failures: 1 }, rejectedAt);
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude").available, false, "rejected until retryAt");

  // A later tick writes usage.json (usage.at > observedAt) with a stale provider fetchedAt <= observedAt.
  advance(2_000);
  writeUsage(dir, normalizeUsage({
    providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(rejectedAt - 10_000).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }],
  }, engine.now()));
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude").available, false, "stale provider fetchedAt never clears early even when usage.at is newer");

  // Missing or unparseable provider fetchedAt (including via usageFromReports) never clears early.
  const fromReports = usageFromReports({ reports: [{ sourceId: "claude", report: { status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] } }] });
  assert.equal(fromReports.fetchedAt, null, "usageFromReports does not synthesize a top-level fetchedAt");
  writeUsage(dir, normalizeUsage(fromReports, engine.now()));
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude").available, false, "missing provider fetchedAt never clears early");
  writeUsage(dir, normalizeUsage({
    providers: [{ providerId: "claude", status: "available", fetchedAt: "not-a-date", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }],
  }, engine.now()));
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude").available, false, "unparseable provider fetchedAt never clears early");

  // One minute later Paseo reports the pool at 20% with a provider fetchedAt strictly newer than observedAt: clears early.
  advance(60_000);
  writeUsage(dir, normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] }, engine.now()));
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude").available, true, "fresh usage under the threshold clears the rejection early");

  // Pooled provider mapping: agy:gemini maps to Paseo's antigravity provider id.
  const agyRejectedAt = engine.now();
  recordQuotaRejection(dir, { pool: "agy:gemini", retryAt: agyRejectedAt + 30 * 60_000, failures: 1 }, agyRejectedAt);
  advance(5_000);
  writeUsage(dir, normalizeUsage({
    providers: [{ providerId: "antigravity", status: "available", fetchedAt: new Date(agyRejectedAt).toISOString(), windows: [{ id: "gemini", label: "Gemini", usedPct: 10, resetsAt: null }] }],
  }, engine.now()));
  assert.equal(recoveryProviderStatus(engine, engine.now())("agy:gemini").available, false, "pooled provider with fetchedAt === observedAt stays rejected");
  advance(5_000);
  writeUsage(dir, normalizeUsage({
    providers: [{ providerId: "antigravity", status: "available", fetchedAt: new Date(engine.now()).toISOString(), windows: [{ id: "gemini", label: "Gemini", usedPct: 10, resetsAt: null }] }],
  }, engine.now()));
  assert.equal(recoveryProviderStatus(engine, engine.now())("agy:gemini").available, true, "pooled provider with fresh antigravity fetchedAt clears early");
});

test("quota: stale usage.at does not resume suspended runs early; fresh fetchedAt resumes one probe on the same session and backs off on repeat rejection", async (t) => {
  const { normalizeUsage, writeUsage } = await import("../workflow/lib/engine/quota.mjs");
  const { quotaRejection, resumeSuspended, suspendRun } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, capacity: { ...engine.config.dispatch.capacity, implementer: 2 } }, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  const started = (await tick(engine)).started;
  assert.equal(started.length, 2);
  const [r1, r2] = started.map((s) => runs.readRun(dir, s.run));
  const t0 = engine.now();

  // Exponential backoff: 1m -> 2m -> 4m.
  const rej1 = quotaRejection("claude", "You've hit your usage limit", t0, t0, 0);
  const rej2 = quotaRejection("claude", "You've hit your usage limit", t0, t0, 1);
  const rej3 = quotaRejection("claude", "You've hit your usage limit", t0, t0, 2);
  assert.equal(rej1.retryAt - t0, 60_000);
  assert.equal(rej2.retryAt - t0, 120_000);
  assert.equal(rej3.retryAt - t0, 240_000);

  // Suspend both runs on the same quota pool (mark agents idle in the fake backend, then running -> ended -> suspended).
  mem.finish(r1.run, "You've hit your usage limit");
  mem.finish(r2.run, "You've hit your usage limit");
  runs.transition(dir, r1.run, "ended", {}, t0);
  runs.transition(dir, r2.run, "ended", {}, t0);
  suspendRun(engine, r1, rej1, { id: "turn-1" });
  suspendRun(engine, r2, rej1, { id: "turn-2" });

  // Stale provider fetchedAt written on a later tick keeps both suspended.
  advance(2_000);
  writeUsage(dir, normalizeUsage({
    providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(t0 - 5_000).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 15, resetsAt: null }] }],
  }, engine.now()));
  assert.deepEqual(await resumeSuspended(engine, null), [], "stale fetchedAt does not resume suspended runs before retryAt");
  assert.equal(runs.readRun(dir, r1.run).state, "suspended");
  assert.equal(runs.readRun(dir, r2.run).state, "suspended");

  // Fresh provider fetchedAt resumes only ONE probe run on the same session; sibling waits.
  advance(5_000);
  writeUsage(dir, normalizeUsage({
    providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(engine.now()).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 15, resetsAt: null }] }],
  }, engine.now()));
  const resumed = await resumeSuspended(engine, null);
  assert.equal(resumed.length, 1, "only one probe resumes on the shared pool");
  assert.equal(resumed[0].to, "running");
  const probeRun = runs.readRun(dir, resumed[0].run);
  const siblingRun = runs.readRun(dir, resumed[0].run === r1.run ? r2.run : r1.run);
  assert.equal(probeRun.state, "running");
  assert.equal(probeRun.quotaProbe, "claude");
  assert.equal(probeRun.backend.agentId, (probeRun.run === r1.run ? r1 : r2).backend.agentId, "resumes on the same session handle");
  assert.equal(siblingRun.state, "suspended", "sibling stays suspended while probe is active");
  assert.ok(mem.sent.some((s) => s.agentId === probeRun.backend.agentId && /Resume APM run/.test(s.text)), "resume message sent to original session");
});

test("quota rejection on AGY suspends without publishing, releases capacity, and auto-resumes on the original conversation", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  let published = 0;
  engine.publisher = async () => { published++; return { published: true }; };
  const run = (await tick(engine)).started[0].run;
  const original = runs.readRun(dir, run);
  assert.equal(original.provider, "agy:gemini");
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  advance(30_000);
  const held = await tick(engine);
  assert.deepEqual(held.collected, [{ run, to: "suspended", pool: "agy:gemini" }]);
  assert.deepEqual(runs.activeByRole(runs.listRuns(dir)), {});
  assert.equal(mem.sent.length, 0);
  assert.equal(published, 0);
  assert.equal(decisions.openDecisions(dir).length, 0, "routine quota suspension opens 0 decisions");
  assert.equal((await tick(engine)).resumed.length, 0, "does not resume before retryAt");

  advance(61_000);
  const send = mem.send;
  mem.send = (...args) => { send(...args); throw new Error("reply disconnected"); };
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  mem.send = send;
  const resumed = await tick(engine);
  const active = runs.readRun(dir, run);
  assert.deepEqual(resumed.resumed, [{ run, to: "running" }]);
  assert.equal(active.backend.agentId, original.backend.agentId);
  assert.equal(active.attempt, original.attempt);
  assert.equal(active.quotaProbe, "agy:gemini");
  assert.equal(mem.agents.size, 1);
  assert.equal(mem.sent.length, 1);
  assert.equal(published, 0);
  mem.finish(run, report({ role: "implementer", run, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(published, 1);
});

// Two agy implementer runs hit the quota wall; one minute later one of them resumes as the pool's probe.
// `before(run)` runs before the wall: a test plants the turn the run showed when it failed.
const AGY_WALL = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
async function probing(t, before = () => {}, count = 2) {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"])].slice(0, count) });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {}, capacity: { ...engine.config.dispatch.capacity, implementer: 3 } } };
  const started = (await tick(engine)).started.map((s) => s.run);
  for (const r of started) {
    before(mem, r);
    mem.fail(r, `${AGY_WALL} Resets in 1m0s.`);
  }
  await tick(engine);
  assert.deepEqual(started.map((r) => runs.readRun(dir, r).state), Array(count).fill("suspended"));
  advance(61_000);
  const resumed = (await tick(engine)).resumed;
  assert.equal(resumed.length, 1, "one probe per pool");
  const probe = resumed[0].run;
  const sibling = started.find((r) => r !== probe);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini");
  const at = () => new Date(engine.now()).toISOString();
  const rejected = () => Boolean(filesState(dir).doc("quota-rejections").get({})["agy:gemini"]);
  const passed = () => filesState(dir).events.read({}).filter((e) => e.kind === "run.quota_probe_passed");
  return { dir, mem, engine, advance, probe, sibling, at, rejected, passed };
}

test("a running quota probe's first new reply that is no banner releases the pool: the sibling resumes in the same tick (#1790)", async (t) => {
  const { dir, mem, engine, advance, probe, sibling, at, rejected, passed } = await probing(t);
  advance(5_000);
  mem.say(probe, "I read the issue and start with the failing test.", at());
  const next = await tick(engine);
  assert.deepEqual(next.quotaProbesSettled, [{ run: probe, pool: "agy:gemini" }]);
  const p = runs.readRun(dir, probe);
  assert.equal(p.state, "running", "the probe keeps working");
  assert.equal(p.quotaProbe, null);
  assert.equal(rejected(), false, "the pool's rejection is gone");
  assert.deepEqual(passed().map((e) => [e.run, e.pool]), [[probe, "agy:gemini"]]);
  assert.ok(next.resumed.some((x) => x.run === sibling && x.to === "running"), "the sibling resumes in the same tick");
  assert.equal(runs.readRun(dir, sibling).state, "running");
});

test("a running quota probe whose only new reply is a quota banner keeps the pool held (#1790)", async (t) => {
  const { dir, mem, engine, advance, probe, sibling, at, rejected, passed } = await probing(t);
  advance(5_000);
  mem.say(probe, AGY_WALL, at());
  const next = await tick(engine);
  assert.deepEqual(next.quotaProbesSettled, []);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini");
  assert.equal(rejected(), true);
  assert.equal(passed().length, 0);
  assert.equal(runs.readRun(dir, sibling).state, "suspended");
});

test("a running quota probe that shows only the turn from before its resume keeps the pool held (#1790)", async (t) => {
  // The failed turn: the run's last reply before the wall, the same key as delivery.previousTurn after the resume.
  const { dir, mem, engine, advance, probe, sibling, at, rejected } = await probing(t, (m, r) => m.say(r, "Working on the tests."));
  advance(5_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini", "the same turn key as previousTurn");
  assert.equal(runs.readRun(dir, sibling).state, "suspended");
  // A turn with a new key but older than the resume dispatch proves nothing either.
  mem.say(probe, "An old reply the backend listed late.", new Date(engine.now() - 3600_000).toISOString());
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini", "older than dispatchedAt");
  assert.equal(rejected(), true);
  assert.equal(runs.readRun(dir, sibling).state, "suspended");
  // The first real reply after the resume releases the pool.
  mem.say(probe, "Now the real reply.", at());
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).quotaProbe, null);
});

test("a quota probe that passed early and later ends its turn on a banner is suspended again and the rejection is recorded again (#1790)", async (t) => {
  const { dir, mem, engine, advance, probe, at, rejected } = await probing(t);
  advance(5_000);
  mem.say(probe, "Starting.", at());
  await tick(engine);
  assert.equal(rejected(), false);
  advance(60_000);
  mem.finish(probe, AGY_WALL, at());
  await tick(engine);
  const p = runs.readRun(dir, probe);
  assert.equal(p.state, "suspended");
  assert.equal(p.suspension.pool, "agy:gemini");
  assert.equal(rejected(), true);
});

test("a probe whose turn ended after reconcile read it does not pass on its text: collect decides that turn (#1790)", async (t) => {
  const { settleQuotaProbes } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance, probe, sibling, at, rejected } = await probing(t);
  advance(5_000);
  // A reply that is no banner, then a structured quota failure with no banner text, in the gap between reconcile and settle.
  mem.say(probe, "Starting.", at());
  mem.fail(probe, "quota", { category: "quota" });
  assert.deepEqual(await settleQuotaProbes(engine), []);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini");
  assert.equal(rejected(), true);
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).state, "suspended", "collect reads the structured failure");
  assert.equal(runs.readRun(dir, sibling).state, "suspended", "the sibling never resumed into the wall");
});

test("a running probe passes despite a failure of the older wall turn, but not with a failure of the turn it read (#1790)", async (t) => {
  const { settleQuotaProbes } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance, probe, at } = await probing(t);
  const agent = mem.agents.get(runs.readRun(dir, probe).backend.agentId);
  advance(5_000);
  mem.say(probe, "Starting.", at());
  // The status still reports running, as Paseo can just before it reports the end of the turn.
  agent.lastFailure = { error: "quota", category: "quota", turnId: agent.turns.at(-1).id };
  assert.deepEqual(await settleQuotaProbes(engine), [], "a failure of the turn read here");
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini");
  // Paseo keeps the failure of the wall turn before the resume until a turn completes.
  agent.lastFailure = { error: "quota", category: "quota", turnId: "turn-of-the-wall" };
  assert.deepEqual(await settleQuotaProbes(engine), [{ run: probe, pool: "agy:gemini" }]);
});

test("a probe whose turn ended idle after its reply is left to collect, which passes it at the turn end (#1790)", async (t) => {
  const { settleQuotaProbes } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance, probe, at, rejected } = await probing(t);
  advance(5_000);
  mem.finish(probe, "Done with this step.", at());
  assert.deepEqual(await settleQuotaProbes(engine), [], "an ended turn is not settled from its text");
  assert.equal(rejected(), true);
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).quotaProbe, null, "collect clears the claim at the turn end");
  assert.equal(rejected(), false);
});

// A probe that asks for a permission before it writes a reply. Its provider is the supervisor's only candidate.
const ASK = (id = "req-1") => ({ id, provider: "agy:gemini", name: "Bash", kind: "tool", input: { command: "npm pack a version" } });
const pendingOf = (dir, run) => Object.entries(runs.readRun(dir, run).permissions ?? {}).filter(([, v]) => v === "pending").map(([id]) => id);

test("a quota probe that waits for a permission passes on the ask and frees the supervisor, without approving it (#2692)", async (t) => {
  const { supervisorQuiet } = await import("../workflow/lib/engine/supervisor-agent.mjs");
  const { dir, mem, engine, advance, probe, sibling, at, rejected, passed } = await probing(t);
  advance(5_000);
  mem.ask(probe, ASK());
  assert.notEqual(supervisorQuiet(engine, null), null, "the probe holds the supervisor's only provider");
  assert.equal(supervisorQuiet(engine, null).until, null, "with no known end");
  const next = await tick(engine);
  assert.deepEqual(next.quotaProbesSettled, [{ run: probe, pool: "agy:gemini" }]);
  assert.deepEqual(passed().map((e) => [e.run, e.by]), [[probe, "permission"]]);
  assert.equal(runs.readRun(dir, probe).quotaProbe, null);
  assert.equal(rejected(), false);
  assert.deepEqual(pendingOf(dir, probe), ["req-1"], "nothing was approved");
  assert.equal(mem.sent.filter((s) => s.permission).length, 0);
  assert.equal(runs.readRun(dir, sibling).state, "running", "the sibling resumes once");
  // The sibling is the pool's next probe (the existing one-probe-per-pool rule). Its first reply releases the supervisor.
  assert.equal(runs.readRun(dir, sibling).quotaProbe, "agy:gemini");
  advance(5_000);
  mem.say(sibling, "Starting.", at());
  await tick(engine);
  assert.equal(supervisorQuiet(engine, null), null, "the supervisor is available again");
  assert.equal(passed().length, 2, "one pass per probe, none repeated");
  assert.deepEqual(pendingOf(dir, probe), ["req-1"]);
});

test("with no suspended sibling, one tick passes the probe on its ask and frees the supervisor (#2692)", async (t) => {
  const { supervisorQuiet } = await import("../workflow/lib/engine/supervisor-agent.mjs");
  const { pendingAsks } = await import("../workflow/lib/engine/permissions.mjs");
  const { dir, mem, engine, advance, probe, rejected, passed } = await probing(t, () => {}, 1);
  advance(5_000);
  mem.ask(probe, ASK());
  assert.equal(supervisorQuiet(engine, null)?.until, null, "the probe holds the supervisor's only provider, with no known end");
  await tick(engine);
  assert.deepEqual(passed().map((e) => [e.run, e.by]), [[probe, "permission"]]);
  assert.equal(rejected(), false);
  assert.equal(supervisorQuiet(engine, null), null, "free after one tick");
  assert.deepEqual(pendingAsks(runs.listRuns(dir)).map((a) => [a.run, a.request]), [[probe, "req-1"]], "the ask is still pending for the permission route");
  assert.equal(mem.sent.filter((s) => s.permission).length, 0, "nothing was approved");
});

test("a probe whose last turn is still the wall turn with its banner passes on a later ask (#2692)", async (t) => {
  const { dir, mem, engine, advance, probe, rejected, passed } = await probing(t, (m, r) => m.say(r, AGY_WALL));
  advance(5_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini", "the old banner alone proves nothing");
  mem.ask(probe, ASK());
  await tick(engine);
  assert.deepEqual(passed().map((e) => [e.run, e.by]), [[probe, "permission"]]);
  assert.equal(rejected(), false);
  assert.deepEqual(pendingOf(dir, probe), ["req-1"]);
});

test("a probe's ask does not pass it while a fresh banner is the newest reply (#2692)", async (t) => {
  const { dir, mem, engine, advance, probe, at } = await probing(t);
  advance(5_000);
  mem.say(probe, AGY_WALL, at());
  mem.ask(probe, ASK());
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini");
});

test("a quota probe's ask that predates its resume does not pass it (#2692)", async (t) => {
  const { settleQuotaProbes } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance, probe, sibling, rejected } = await probing(t);
  advance(5_000);
  mem.ask(probe, ASK());
  const dispatched = runs.readRun(dir, probe).delivery.dispatchedAt;
  runs.updateRun(dir, probe, { permissions: { "req-1": "pending" }, asks: { "req-1": { at: new Date(Date.parse(dispatched) - 60_000).toISOString() } } }, engine.now());
  assert.deepEqual(await settleQuotaProbes(engine), []);
  assert.equal(runs.readRun(dir, probe).quotaProbe, "agy:gemini");
  assert.equal(rejected(), true);
  assert.equal(runs.readRun(dir, sibling).state, "suspended");
});

test("a quota probe with no reply and no ask still expires after 20 minutes (#2692)", async (t) => {
  const { expireQuotaProbes } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, engine, advance, probe, sibling } = await probing(t);
  advance(21 * 60_000);
  assert.deepEqual(expireQuotaProbes(engine), [{ run: probe, pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, probe).quotaProbe, null);
  assert.equal(runs.readRun(dir, sibling).state, "suspended");
});

test("a quota probe that passed on an ask and then ends on a banner is suspended again (#2692)", async (t) => {
  const { dir, mem, engine, advance, probe, at, rejected } = await probing(t);
  advance(5_000);
  mem.ask(probe, ASK());
  await tick(engine);
  assert.equal(rejected(), false);
  mem.answer(probe, "req-1");
  advance(60_000);
  mem.finish(probe, AGY_WALL, at());
  await tick(engine);
  assert.equal(runs.readRun(dir, probe).state, "suspended");
  assert.equal(rejected(), true);
});

test("a fresh engine object over the same state settles a probe's ask once, with no second resume or pass (#2692)", async (t) => {
  const { dir, mem, engine, advance, probe, sibling, passed } = await probing(t);
  advance(5_000);
  mem.ask(probe, ASK());
  await tick(engine);
  const resumes = mem.sent.length;
  const { engine: fresh } = { engine: Object.assign(Object.create(Object.getPrototypeOf(engine)), engine) };
  await tick(fresh);
  assert.equal(passed().length, 1);
  assert.equal(mem.sent.length, resumes, "no second resume or brief");
  assert.equal(runs.readRun(dir, sibling).state, "running");
  assert.deepEqual(pendingOf(dir, probe), ["req-1"]);
});

test("recovery probe gate (#1558): an active probe run and an intent-bearing suspended run each block a second probe, read from the run index", async (t) => {
  const { recoveryProviderStatus } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine } = setup(t, { issues: [] });
  const gate = () => recoveryProviderStatus(engine, engine.now())("claude");
  assert.notEqual(gate().detail, "waiting for the quota recovery probe");
  const make = (id, issue) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue, role: "implementer", run: id }, engine.now()), engine.now());
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, engine.now());
    runs.transition(dir, r.run, "running", { backend: h }, engine.now());
    return r.run;
  };
  const running = make("probe1", 12);
  runs.updateRun(dir, running, { quotaProbe: "claude" }, engine.now());
  assert.equal(gate().detail, "waiting for the quota recovery probe", "an active probe run");
  assert.equal(recoveryProviderStatus(engine, engine.now())("claude", { resumeRun: running }).detail === "waiting for the quota recovery probe", false, "the probe run itself is not blocked");
  runs.updateRun(dir, running, { quotaProbe: null }, engine.now());
  assert.notEqual(gate().detail, "waiting for the quota recovery probe", "no probe left");
  const other = make("susp1", 13);
  runs.updateRun(dir, other, { state: "suspended", suspension: { pool: "claude", intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }, engine.now());
  assert.equal(gate().detail, "waiting for the quota recovery probe", "a suspended run with a resume intent");
});

test("recovery probe fact (#2690): a waiting probe gives kind probe and the probe fact; the legacy fields stay; the fact clears when the probe ends", async (t) => {
  const { recoveryProviderStatus, expireQuotaProbes, recordQuotaRejection } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
  const status = () => recoveryProviderStatus(engine, engine.now())("claude");
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: "probe2" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  assert.equal(status().kind, undefined, "no probe: no kind");
  runs.updateRun(dir, r.run, { quotaProbe: "claude" }, engine.now());
  const waiting = status();
  assert.deepEqual({ available: waiting.available, hard: waiting.hard, detail: waiting.detail }, { available: false, hard: true, detail: "waiting for the quota recovery probe" });
  assert.equal(waiting.kind, "probe");
  assert.deepEqual(waiting.probe, { provider: "claude", run: "probe2", issue: 12, role: "implementer", awaiting: null, usage: "unknown" });
  runs.updateRun(dir, r.run, { permissions: { q1: "pending" } }, engine.now());
  assert.equal(status().probe.awaiting, "permission", "a pending ask on the probe run");
  advance(21 * 60_000);
  expireQuotaProbes(engine);
  assert.equal(status().kind, undefined, "an expired probe leaves no fact");
  assert.equal(status().probe, undefined);
  runs.updateRun(dir, r.run, { quotaProbe: "claude" }, engine.now());
  assert.equal(status().kind, "probe");
  runs.updateRun(dir, r.run, { quotaProbe: null }, engine.now());
  assert.equal(status().probe, undefined, "a passed probe leaves no fact");
  recordQuotaRejection(dir, { pool: "claude", retryAt: engine.now() + 3_600_000 }, engine.now());
  const rejected = status();
  assert.equal(rejected.kind, undefined, "another rejection is not a probe");
  assert.equal(rejected.probe, undefined);
  assert.match(rejected.detail, /provider rejected quota/);
});

test("recovery probe fact (#2690): usage is below only for a measured reading newer than the probe's start", async (t) => {
  const { recoveryProviderStatus } = await import("../workflow/lib/engine/recovery.mjs");
  const { normalizeUsage, writeUsage } = await import("../workflow/lib/engine/quota.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: "probe3" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  const dispatchedAt = engine.now();
  runs.updateRun(dir, r.run, { quotaProbe: "claude", delivery: { dispatchedAt: new Date(dispatchedAt).toISOString() } }, engine.now());
  const usageOf = (fetchedAt, windows) => writeUsage(dir, normalizeUsage({ providers: [{ providerId: "claude", status: "available", fetchedAt: new Date(fetchedAt).toISOString(), windows }] }, engine.now()));
  const window = { id: "5h", label: "5h", usedPct: 20, resetsAt: null };
  const probeUsage = () => recoveryProviderStatus(engine, engine.now())("claude").probe.usage;
  advance(60_000);
  usageOf(dispatchedAt - 10_000, [window]);
  assert.equal(probeUsage(), "unknown", "a reading from before the probe started proves nothing");
  usageOf(engine.now(), [window]);
  assert.equal(probeUsage(), "below", "a fresh measured reading under the threshold");
  usageOf(engine.now(), [{ ...window, usedPct: 95 }]);
  assert.equal(probeUsage(), "unknown", "a reading over the threshold is not below");
  usageOf(engine.now(), [{ ...window, resetsAt: new Date(engine.now() - 1000).toISOString() }]);
  assert.equal(probeUsage(), "unknown", "every window past its reset leaves no measurement");
});

test("Slice 4: a quota probe that never ends expires after 20 minutes and clears the claim", async (t) => {
  const { expireQuotaProbes } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: "probe" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.updateRun(dir, r.run, { quotaProbe: "claude" }, engine.now());
  advance(19 * 60_000);
  assert.deepEqual(expireQuotaProbes(engine), [], "the probe may legitimately take a while");
  advance(2 * 60_000);
  assert.deepEqual(expireQuotaProbes(engine), [{ run: r.run, pool: "claude" }]);
  assert.equal(runs.readRun(dir, r.run).quotaProbe, null);
});

test("quota recovery: a status without a session id is unknown, not a replaced conversation", async () => {
  const { readyToSend } = await import("../workflow/lib/engine/recovery.mjs");
  const view = { status: "idle", sessionKey: "s1", archived: false, pendingPermissions: 0 };
  assert.equal(await readyToSend({}, { agentId: "a" }, view, "s1"), true);
  assert.equal(await readyToSend({}, { agentId: "a" }, { ...view, sessionKey: null }, "s1"), true);
  assert.equal(await readyToSend({}, { agentId: "a" }, { ...view, sessionKey: "s2" }, "s1"), false);
  assert.equal(await readyToSend({}, { agentId: "a" }, { ...view, status: "running" }, "s1"), false);
});

