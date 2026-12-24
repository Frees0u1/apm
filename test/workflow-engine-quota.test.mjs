// Engine ticks under provider quota: rejection, suspension, probing, resume, reconcile and Hand off (workflow/lib/engine/recovery.mjs, docs/architecture-v2/09 section 9.8).
import assert from "node:assert/strict";
import test from "node:test";
import { handOffRun, handoffTargets } from "../workflow/lib/engine/control.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { usageFromMuseCli } from "../workflow/lib/engine/backends/paseo.mjs";
import { normalizeUsage, quotaCheck } from "../workflow/lib/engine/quota.mjs";
import { QUOTA_HANDOFF_FAR_RESET_MS } from "../workflow/lib/engine/quota-waits.mjs";
import { clearQuotaRejection, quotaRejection, recordQuotaRejection } from "../workflow/lib/engine/recovery.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { reportSchema } from "../workflow/lib/report.mjs";
import { rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { attachStore, bare, issue, report, setup, stalledDecisions } from "./engine-tick-helper.mjs";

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
  const { usageFromReports } = await import("../workflow/lib/engine/backends/paseo.mjs");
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

// A suspended implementer on agy with its quota exhausted for 5 hours; the profile is then switched to claude.
async function droppedImplementer(t) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, mem, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, LONG);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  const useStore = () => {
    return attachStore(t, engine);
  };
  toClaude(engine);
  return { ...ctx, run, useStore };
}

test("a suspended implementer on a provider the profile dropped gives way while its quota is exhausted: its turn goes back to the inbox and the handoff card opens", async (t) => {
  const { dir, mem, engine, advance, run } = await droppedImplementer(t);
  advance(61_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.resumed.map((r) => [r.run, r.to]), [[run, "cancelled"]]);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.turn, null);
  assert.equal(b.counts.recoveries, 0, "no session was lost: the recoveries budget is untouched");
  assert.equal(b.provider, "agy:gemini", "still pinned to its provider");
  assert.deepEqual(stalledDecisions(dir).map(([k]) => k), ["implementer-handoff"]);
  assert.match(decisions.openDecisions(dir)[0].question, /pinned provider agy:gemini is not in the active profile/);
  const implementerAgents = () => [...mem.agents.values()].filter((x) => /^#\d+\/implementer/.test(x.spec?.title ?? "")).length;
  assert.equal(implementerAgents(), 1);

  // Switching back lifts the stall: the same agent session takes the turn once its quota returns.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  advance(5 * 3600_000);
  const started = [];
  for (let n = 0; n < 3; n++) started.push(...(await tick(engine)).started);
  const after = implementers.readBinding(filesState(dir), 12);
  assert.equal(after.stall, null, "the pin stall lifted itself");
  assert.equal(after.counts.recoveries, 0);
  assert.ok(started.some((x) => x.job.role === "implementer"), "the turn started again");
  assert.equal(implementerAgents(), 1, "the same agent session, no replacement");
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("a drain entry present before the tick keeps a suspended implementer waiting for its quota instead of giving way", async (t) => {
  const { dir, engine, advance, run, useStore } = await droppedImplementer(t);
  useStore().addRuntime({ kind: "drain", provider: "agy", reason: "finish", by: "alice" });
  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, []);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  // No give-way or stall card. The reset is 5 hours away, so the quota-handoff card offers the maintainer a move.
  assert.deepEqual(decisions.openDecisions(dir).map((d) => d.kind), ["quota-handoff"]);
  advance(5 * 3600_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }]);
});

test("no suspended run gives way while a dispatch-wide pause is in force or the runtime entries are unreadable", async (t) => {
  const { dir, engine, advance, run, useStore } = await droppedImplementer(t);
  const store = useStore();
  store.addRuntime({ kind: "pause", reason: "maintenance", by: "alice", until: new Date(engine.now() + 24 * 3600_000).toISOString() });
  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "a dispatch-wide pause");
  engine.store = Object.assign(Object.create(store), { runtime: () => { throw new Error("corrupt"); } });
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "unreadable entries hide drain entries");
});

test("a suspended run whose resume message may have been delivered gives way only when the backend confirms it was not", async (t) => {
  const { dir, engine, advance, run } = await droppedImplementer(t);
  runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }), engine.now());
  advance(61_000);
  const backend = engine.backends.memory;
  backend.hasMessage = async () => undefined;
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "an unknown answer waits");
  backend.hasMessage = async () => false;
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled", "confirmed not delivered");
});

test("a quota-suspended implementer whose agent is gone hands its turn back and stalls; the maintainer's retry forks the conversation into a replacement", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, "Halfway through editing parser.mjs", new Date(engine.now()).toISOString());
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  mem.byRun(run).archived = true;

  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const [d] = decisions.openDecisions(dir);
  assert.ok(d, "no replacement by itself: the maintainer decides");
  assert.match(d.question, /cannot take the next turn/);
  decisions.decide(dir, d.id, "retry", { by: "alice" });
  advance(30_000);
  const t2 = await tick(engine);
  const next = runs.readRun(dir, t2.started.find((x) => x.job.role === "implementer").run);
  assert.equal(next.provider, "agy:gemini");
  const agent = mem.byRun(next.run);
  assert.equal(agent.spec.attachments.length, 1, "the fork-context attachment rides along");
  assert.match(agent.spec.attachments[0].text, /Halfway through editing parser\.mjs/);
  assert.equal(implementers.readBinding(filesState(dir), 12).agent.agentId, agent.handle.agentId);
});

test("a failed snapshot skips a suspended verifier for one tick instead of opening a maintainer decision", async (t) => {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  snapshot.prs.push(bare(55, 12)); // the PR exists by the time the verifier launches, so it records its head
  await tick(engine); // the verifier starts in the same tick
  const verifier = runs.listRuns(dir, { role: "verifier" })[0].run;
  assert.equal(runs.readRun(dir, verifier).state, "running");
  mem.fail(verifier, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  advance(61_000);
  // The snapshot step fails this tick: a transient GitHub hiccup, not a moved PR.
  const refresh = engine.github.refresh;
  engine.github.refresh = () => { throw new Error("GitHub hiccup"); };
  const skipped = await tick(engine);
  assert.deepEqual(skipped.resumed, [], "a failed snapshot retries next tick, it does not decide");
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  assert.equal(decisions.openDecisions(dir).filter((d) => d.run === verifier).length, 0, "no maintainer decision opens for a failed snapshot");
  assert.ok(skipped.errors.some((e) => e.step === "snapshot"));
  // The next tick, with GitHub back, resumes the verifier on the same head.
  engine.github.refresh = refresh;
  const resumed = await tick(engine);
  assert.deepEqual(resumed.resumed, [{ run: verifier, to: "running" }]);
});

// A verifier suspended on an agy quota wall (Resets in: hours, so it keeps waiting while the test advances).
async function suspendedVerifier(t, banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.") {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, mem, engine, snapshot } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  snapshot.prs.push(bare(55, 12));
  await tick(engine);
  const verifier = runs.listRuns(dir, { role: "verifier" })[0].run;
  mem.fail(verifier, banner);
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  return { ...ctx, verifier };
}
const toClaude = (engine) => (engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude"], roles: {} } });
const LONG = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5h0m0s.";

test("a suspended verifier on a provider the profile dropped is lost, its agent archived, and a stalled card names the provider", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t, LONG);
  toClaude(engine);
  advance(61_000);
  await tick(engine);
  const lost = runs.readRun(dir, verifier);
  assert.equal(lost.state, "lost", "it gives way even though its quota is still exhausted");
  assert.equal(mem.byRun(verifier).archived, true);
  const open = decisions.openDecisions(dir).filter((d) => d.kind === "stalled");
  assert.equal(open.length, 1);
  assert.match(open[0].question, /provider agy is not in the active profile/);
  assert.equal(open[0].run, verifier, "the card is about this run");
});

test("a suspended verifier on a provider the profile dropped resumes on its own session when a drain entry names it, with no decision", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t);
  const agents = mem.agents.size;
  toClaude(engine);
  attachStore(t, engine);
  engine.store.addRuntime({ kind: "drain", provider: "agy", reason: "finish", by: "alice" });
  advance(61_000);
  const resumed = await tick(engine);
  assert.deepEqual(resumed.resumed, [{ run: verifier, to: "running" }]);
  assert.equal(mem.agents.size, agents, "no new agent");
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("a suspended verifier whose session is gone is lost and stalls: a fresh run is the maintainer's", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t);
  mem.byRun(verifier).archived = true;
  advance(61_000);
  const t2 = await tick(engine);
  const lost = runs.readRun(dir, verifier);
  assert.equal(lost.state, "lost");
  assert.equal(lost.routed.next, "stall");
  assert.match(decisions.openDecisions(dir)[0].question, /was lost \(quota resume: The original agent is no longer available\.\)/, "why it was lost is in the decision");
  assert.ok(!t2.started.some((s) => s.job.role === "verifier"), "no new verifier agent by itself");
  assert.deepEqual(stalledDecisions(dir), [["stalled", "pr-55", "retry,hold,drop"]]);
});

test("a quota wait is never a stall, however long; the maintainer's Hand off replaces a verifier with a fresh run elsewhere", async (t) => {
  const { dir, engine, advance, verifier } = await suspendedVerifier(t, LONG);
  // The quota resets in 5 hours: 4 hours on (twice the old two-hour limit) it is still only a wait.
  advance(4 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  assert.deepEqual(readStalls(filesState(dir)), [], "hours of waiting are only a wait");
  assert.deepEqual(decisions.openDecisions(dir), []);
  await assert.rejects(handOffRun(engine, verifier, { by: "alice" }), (e) => e.code === "NO_TARGET", "no other provider in the profile");
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "claude"] } };
  assert.deepEqual(handoffTargets(engine, runs.readRun(dir, verifier)).map((x) => [x.target, x.available]), [["claude", true]]);
  const res = await handOffRun(engine, verifier, { by: "alice" });
  assert.deepEqual([res.to, res.available], ["claude", true]);
  assert.equal(runs.readRun(dir, verifier).state, "cancelled");
  const t2 = await tick(engine);
  const next = t2.started.find((x) => x.job.role === "verifier");
  assert.ok(next, "a fresh verifier run");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
  await assert.rejects(handOffRun(engine, next.run, { by: "alice" }), (e) => e.code === "NOT_WAITING");
});

test("Hand off moves an implementer waiting for quota to the chosen provider; the next turn runs there", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, LONG);
  await tick(engine);
  advance(4 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  assert.deepEqual(decisions.openDecisions(dir).map((d) => [d.kind, d.run]), [["quota-handoff", run]], "after 2 hours with claude available: one card, the turn still waits in place");
  await assert.rejects(handOffRun(engine, run, { to: "codex", by: "alice" }), (e) => e.code === "NO_TARGET");
  await handOffRun(engine, run, { to: "claude", by: "alice" });
  assert.equal(runs.readRun(dir, run).state, "cancelled", "the waiting turn gives way");
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  const t2 = await tick(engine);
  const next = t2.started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the next turn goes to a session on the new provider");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("Hand off works through the CLI's stateless engine: a waiting implementer turn moves providers", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, LONG);
  await tick(engine);
  advance(4 * 3600_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  // The handoff CLI builds { dir, config, store, now } with no state: the move must not read engine.state.
  const cli = { dir, config: engine.config, store: null, now: engine.now };
  await handOffRun(cli, run, { to: "claude", by: "alice" });
  assert.equal(runs.readRun(dir, run).state, "cancelled", "the waiting turn gives way");
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  const t2 = await tick(engine);
  const next = t2.started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the next turn goes to a session on the new provider");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("a lost verifier stalls at once with what it left behind; the supervisor may hold, a fresh run is the maintainer's", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  attachStore(t, engine);
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  snapshot.prs.push(bare(55, 12));
  advance(30_000);
  await tick(engine);
  const v1 = runs.listRuns(dir, { role: "verifier" })[0].run;
  mem.remove(v1);
  advance(30_000);
  await tick(engine); // lost
  advance(30_000);
  const t2 = await tick(engine);
  assert.ok(!t2.started.some((s) => s.job.role === "verifier"), "no fresh run by itself");
  assert.equal(runs.readRun(dir, v1).routed.next, "stall");
  assert.deepEqual(stalledDecisions(dir), [["stalled", "pr-55", "retry,hold,drop"]]);
  const [d] = decisions.openDecisions(dir);
  assert.match(d.question, /^The verifier stopped: the verifier run \(attempt 1\) was lost .*; it ran \d+ s/);
  assert.throws(() => decisions.decide(dir, d.id, "retry", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  setMode(dir, "autopilot");
  decisions.decide(dir, d.id, "hold", { by: "supervisor:1", fromAgent: true });
  advance(30_000);
  await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "hold");
  assert.deepEqual(engine.store.runtime({ kind: "hold" }).map((h) => h.pr), [55]);
  assert.equal(readStalls(filesState(dir)).length, 1, "a hold keeps the stall recorded");
});

test("a suspended planner whose create was interrupted is recreated from its start intent, with no approval", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(13, ["Backlog"])] });
  const decision = { provider: "claude", model: "", thinking: null, permission: { mode: "plan" }, paseo: { provider: "claude", model: "", thinking: null } };
  const job = { role: "planner", issue: 13, phase: "plan" };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 13, role: "planner", phase: "plan", provider: "claude", run: "susp-1" }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", { startIntent: { job, decision } }, engine.now());
  runs.transition(dir, r.run, "suspended", { backend: { kind: "memory" }, suspension: { pool: "claude", failures: 1 } }, engine.now());
  advance(30_000);
  const resumed = await tick(engine);
  assert.equal(runs.readRun(dir, r.run).state, "running");
  assert.equal(mem.agents.size, 1);
  assert.deepEqual(resumed.resumed.filter((x) => x.run === r.run), [{ run: r.run, to: "running" }]);
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("a quota rejection while sending a reused continuation suspends and auto-resumes the same run", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const build = engine.launcher.build;
  // The real prompt of the job the engine builds, so the test sees which builds carry the report schema.
  engine.launcher.build = (...args) => ({ ...build(...args), prompt: rolePrompt(args[0], args[2].run, engine.config), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  const originalAgent = runs.readRun(dir, first).backend.agentId;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // The agent still shows an old error from before the next turn.
  Object.assign(mem.byRun(first), { lastError: "old banner", lastFailure: { error: "old banner" } });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  const refused = [];
  mem.send = (...args) => {
    if (args[1].includes("Continue in this issue's existing workspace")) {
      refused.push(args[1]);
      throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    }
    return send(...args);
  };
  const resumed = (await tick(engine)).started[0];
  assert.equal(resumed.state, "suspended");
  assert.equal(runs.readRun(dir, resumed.run).backend.agentId, originalAgent);
  mem.send = send;
  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run: resumed.run, to: "running" }]);
  assert.equal(runs.readRun(dir, resumed.run).backend.agentId, originalAgent);
  assert.equal(mem.agents.size, 1);
  // The error from before the first dispatch stays stale after the resume.
  assert.equal(runs.readRun(dir, resumed.run).delivery.staleError, "old banner");
  // The session's first prompt carries the full schema; the continued turn (dispatchContinuation) and its quota resume
  // (sendResume) carry only the envelope line, the outbox rule and a pointer to the spec.
  const schema = JSON.stringify(reportSchema());
  assert.ok(mem.agents.get(originalAgent).spec.prompt.includes(schema));
  const resumeText = mem.sent.filter((s) => s.text?.includes("Continue in this issue's existing workspace")).map((s) => s.text);
  assert.equal(refused.length, 1);
  assert.equal(resumeText.length, 1);
  for (const text of [...refused, ...resumeText]) {
    assert.ok(!text.includes(schema), "no full schema on a continued turn");
    assert.match(text, new RegExp(`Set "run": "${resumed.run}", "role": "implementer", "issue": 12, "pr": 55; status is one of awaiting-approval`));
    assert.ok(text.includes(`.apm/outbox/${resumed.run}/report.md`));
    assert.match(text, /apm-flow report template --role implementer --status <status>/);
  }
});

test("a quota rejection while re-asking for a report suspends the existing run", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, "No report yet", new Date(engine.now()).toISOString());
  const send = mem.send;
  mem.send = (...args) => {
    if (args[1].includes("ended without a valid apm-report")) {
      throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    }
    return send(...args);
  };
  const result = await tick(engine);
  assert.deepEqual(result.collected, [{ run, to: "suspended", pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  assert.equal(mem.agents.size, 1);
});

test("a second quota rejection after an auto-resume re-suspends silently with backoff", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  const agentId = runs.readRun(dir, run).backend.agentId;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");

  advance(61_000);
  const send = mem.send;
  mem.send = () => { throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits."); };
  const retry = await tick(engine);
  assert.deepEqual(retry.resumed, [{ run, to: "suspended" }]);
  const held = runs.readRun(dir, run);
  assert.equal(held.state, "suspended");
  assert.equal(held.suspension.failures, 2);
  assert.equal(decisions.openDecisions(dir).length, 0);
  assert.equal(held.backend.agentId, agentId);
  assert.equal(mem.agents.size, 1);

  mem.send = send;
  advance(121_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }]);
  assert.equal(runs.readRun(dir, run).backend.agentId, agentId);
  assert.equal(mem.agents.size, 1);
});

test("a quota rejection during Create suspends and auto-resumes the same run idempotently", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const start = mem.create;
  const keys = [];
  mem.create = (spec) => {
    keys.push(spec.idempotencyKey);
    if (keys.length === 1) throw new Error("⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    return start(spec);
  };
  const first = (await tick(engine)).started[0];
  assert.equal(first.state, "suspended");
  assert.equal((await tick(engine)).resumed.length, 0);
  advance(61_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run: first.run, to: "running" }]);
  assert.deepEqual(keys, [first.run, first.run]);
  assert.equal(runs.listRuns(dir).length, 1);
});

test("Slice 4: single-run pool probing and multi-provider isolation", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"]), issue(14, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: { implementer: ["agy:gemini", "claude"] }, capacity: { ...engine.config.dispatch.capacity, implementer: 3 } } };
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 3);
  const [r1, r2] = t1.started.map((s) => s.run);
  mem.fail(r1, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  mem.fail(r2, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  await tick(engine);
  assert.equal(runs.readRun(dir, r1).state, "suspended");
  assert.equal(runs.readRun(dir, r2).state, "suspended");

  // New unstarted work (issue 15) admits on healthy claude without replacing r1/r2.
  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Working"]), issue(13, ["Working"]), issue(14, ["Working"]), issue(15, ["Ready"])], prs: [] });
  const t2 = await tick(engine);
  const r15 = t2.started.find((s) => s.job.issue === 15);
  assert.ok(r15);
  assert.equal(runs.readRun(dir, r15.run).provider, "claude");
  assert.equal(runs.readRun(dir, r1).state, "suspended");

  // When retryAt expires, only ONE probe run resumes first while its sibling waits.
  advance(61_000);
  const t3 = await tick(engine);
  assert.equal(t3.resumed.length, 1);
  const probe = t3.resumed[0].run;
  const sibling = probe === r1 ? r2 : r1;
  assert.equal(runs.readRun(dir, sibling).state, "suspended");

  // Once the probe finishes its turn without quota rejection, the sibling auto-resumes on the next tick.
  mem.finish(probe, report({ role: "implementer", run: probe, issue: probe === r1 ? 12 : 13, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  advance(30_000);
  const t4 = await tick(engine);
  assert.deepEqual(t4.resumed, [{ run: sibling, to: "running" }]);
});

// Two agy implementer runs hit the quota wall; one minute later one of them resumes as the pool's probe.
// `before(run)` runs before the wall: a test plants the turn the run showed when it failed.
const AGY_WALL = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
async function probing(t, before = () => {}) {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {}, capacity: { ...engine.config.dispatch.capacity, implementer: 3 } } };
  const started = (await tick(engine)).started.map((s) => s.run);
  for (const r of started) {
    before(mem, r);
    mem.fail(r, `${AGY_WALL} Resets in 1m0s.`);
  }
  await tick(engine);
  assert.deepEqual(started.map((r) => runs.readRun(dir, r).state), ["suspended", "suspended"]);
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

test("Slice 5: a historical run gets at most two quota probes, and is not probed a day after it ended", async (t) => {
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const snap = { v: 1, repo: "acme/widgets", defaultBranch: "main", issues: [issue(12, ["Working"])], prs: [] };
  const mk = (id, at) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: id }, at), at);
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": id }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, at);
    runs.transition(dir, r.run, "running", { backend: h }, at);
    runs.transition(dir, r.run, "ended", {}, at);
    runs.transition(dir, r.run, "no_report", {}, at);
    return r;
  };
  const r = mk("hist", engine.now());
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 1);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 2);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, r.run).quotaChecks, 2, "a run is not probed for ever");
  const old = mk("old", engine.now());
  advance(25 * 60 * 60_000);
  await reconcileHistoricalQuotaRuns(engine, snap, engine.now());
  assert.equal(runs.readRun(dir, old.run).quotaChecks, undefined, "a run older than a day is past every quota window");
});

test("Slice 5: manual pause auto-resumes on quota recovery and respects --no-auto-resume / non-quota pauses", async (t) => {
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { normalizeUsage, syncManualQuotaPauses } = await import("../workflow/lib/engine/quota.mjs");
  const { mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const store = attachStore(t, engine);
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };

  // Non-quota pause (quotaArmed: false) stays manual even when usage is healthy.
  const healthyUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 10, resetsAt: null }] }] }, engine.now());
  pause(store, { by: "alice", reason: "maintenance", autoResumeOnQuota: true });
  assert.deepEqual(syncManualQuotaPauses(engine, healthyUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);

  // When quota exhaustion is observed while paused, it arms and lifts once quota recovers.
  const overUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: null }] }] }, engine.now());
  assert.deepEqual(syncManualQuotaPauses(engine, overUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" })[0].quotaArmed, true);

  advance(60_000);
  const recoveredUsage = normalizeUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] }, engine.now());
  const lifted = syncManualQuotaPauses(engine, recoveredUsage, engine.now());
  assert.equal(lifted.length, 1);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);

  // --no-auto-resume never lifts automatically.
  pause(store, { by: "alice", reason: "stay off", autoResumeOnQuota: false, quotaTargets: ["claude"], quotaArmed: true });
  assert.deepEqual(syncManualQuotaPauses(engine, recoveredUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  // A pause written before autoResumeOnQuota existed (the field empty) never lifts itself either, even armed
  // by an observed quota exhaustion: empty counts as off.
  store.addRuntime({ kind: "pause", reason: "release freeze", by: "alice", drain: true, quotaArmed: true, quotaTargets: ["claude"] });
  assert.deepEqual(syncManualQuotaPauses(engine, recoveredUsage, engine.now()), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 2);

  // Through a tick: refreshQuota() calls syncManualQuotaPauses(), so an armed auto-resume pause lifts on a tick
  // once the backend reports recovered usage — the wiring the direct calls above do not cover. Provider-scoped,
  // so it does not replace the dispatch-wide pauses above (pause() replaces pauses of the same scope).
  const tickPause = pause(store, { provider: "claude", by: "alice", reason: "quota pause", autoResumeOnQuota: true, quotaTargets: ["claude"], quotaArmed: true });
  assert.equal(store.runtime({ kind: "pause" }).length, 3);
  mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: 20, resetsAt: null }] }] });
  advance(30_000);
  const ticked = await tick(engine);
  assert.deepEqual(ticked.quota?.autoResumed, [{ pauseId: tickPause.entry.id, quotaTargets: ["claude"] }]);
  assert.equal(store.runtime({ kind: "pause" }).length, 2, "only the auto-resume pause lifts; the two manual pauses stay");
  assert.equal(store.runtime({ kind: "pause" }).some((e) => e.id === tickPause.entry.id), false);
});

test("Slice 6: a quota probe that resumes restores the Blocked label the engine set, once", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {}, capacity: { implementer: 1 } } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1m0s.");
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");

  // The report that wrote Blocked was quota-caused.
  const blocked = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "blocked" }, engine.now()), engine.now());
  runs.transition(dir, blocked.run, "starting", {}, engine.now());
  runs.transition(dir, blocked.run, "running", { backend: { kind: "memory", agentId: "blocked" } }, engine.now());
  runs.transition(dir, blocked.run, "ended", { result: { status: "failed", summary: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, blocked.run, "reported", {}, engine.now());
  runs.transition(dir, blocked.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());

  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Blocked"])], prs: [] });
  const moved = [];
  engine.quotaGh = () => ({ issueItems: () => [], setState: (n, _states, to) => moved.push([n, to]) });
  advance(61_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.resumed, [{ run, to: "running" }]);
  assert.deepEqual(t2.quotaUnblocked, [{ issue: 12, to: "Working", applied: true }]);
  assert.deepEqual(moved, [[12, "Working"]]);
  // The label is gone from the snapshot, so a later resume does not write it again.
  engine.github.refresh = () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Working"])], prs: [] });
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.quotaUnblocked ?? [], []);
  assert.deepEqual(moved, [[12, "Working"]]);
});

test("reconcileQuotaBlockedIssues: a real failure before a quota failure keeps Blocked; an engine marker does not", async (t) => {
  const { reconcileQuotaBlockedIssues } = await import("../workflow/lib/ops.mjs");
  const { dir, engine, advance } = setup(t, { issues: [issue(21, ["Blocked"]), issue(22, ["Blocked"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner, blocked = true } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: { kind: "memory", agentId: id } }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: blocked ? { published: true, state: "Blocked" } : { published: true } } }, engine.now());
    return rr;
  };
  // Issue 21: a real failure opened the Blocked period, a quota failure came later. The quota run did not
  // re-publish Blocked (the issue was already Blocked), so the window starts at the real failure and the
  // old latest-only check restored it; the window check keeps it Blocked.
  publishedRun("block-x-first", 21, { summary: "Tests still fail on main." });
  advance(1_000);
  publishedRun("block-q-later", 21, { blocked: false });
  // Issue 22: quota-only, but the issue carries the comment the engine itself posted when it set Blocked.
  // That marker must not count as a maintainer's block.
  publishedRun("block-q-marker", 22);
  const moved = [];
  const fakeG = {
    openIssues: () => [21, 22].map((number) => ({ number, state: "open", labels: [{ name: "Blocked" }] })),
    openPrs: () => [],
    issueItems: (n) => (n === 22 ? [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\n**Reason**\n\n" + banner + "\n\n**Needed**\n\nA maintainer decision on how to continue.\n" }] : []),
    setState: (n, _states, to) => moved.push([n, to]),
  };
  const restored = reconcileQuotaBlockedIssues(engine.config, fakeG, dir, { fix: true, now: engine.now() });
  assert.deepEqual(restored, [{ issue: 22, to: "Working", applied: true }], "real-first keeps Blocked; the engine marker does not block a quota-only restore");
  assert.deepEqual(moved, [[22, "Working"]]);
});

test("Slice 5: reconcileHistoricalQuotaRuns and reconcileQuotaBlockedIssues restore quota-only runs and Blocked issues", async (t) => {
  const { reconcileQuotaBlockedIssues } = await import("../workflow/lib/ops.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Blocked"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", model: "gemini-4-neon-high", thinking: "high", run: "old-q" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.transition(dir, r.run, "ended", { delivery: { backendError: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  recordStall(filesState(dir), { key: "implementer:12", kind: "implementer", issue: 12, run: r.run, reason: "no report" }, engine.now());

  advance(10_000);
  const t1 = await tick(engine);
  assert.deepEqual(t1.quotaReconciled, [{ run: r.run, pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, r.run).state, "suspended");
  assert.deepEqual(readStalls(filesState(dir)), [], "a quota wait, not a stall");
  assert.equal(decisions.openDecisions(dir).length, 0);

  // A published failed report whose one-line summary is the provider banner is what set Blocked. The restore reads
  // the run that caused the label, not the newest run of the issue.
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: { kind: "memory", agentId: id } }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());
    return rr;
  };
  publishedRun("block-q", 12);
  publishedRun("block-x", 13, { summary: "Tests still fail on main." });
  publishedRun("block-marker", 15);
  publishedRun("block-q2", 16);
  advance(1_000);
  publishedRun("block-x2", 16, { summary: "Tests still fail on main." }); // later: not quota-caused any more
  const moved = [];
  const fakeG = {
    openIssues: () => [12, 13, 15, 16, 17].map((number) => ({ number, state: "open", labels: [{ name: "Blocked" }] })),
    openPrs: () => [],
    issueItems: (n) => (n === 15 ? [{ body: "<!-- apm:blocked -->" }] : []),
    setState: (n, _states, to) => moved.push([n, to]),
  };
  const restored = reconcileQuotaBlockedIssues(engine.config, fakeG, dir, { fix: true, now: engine.now() });
  assert.deepEqual(restored, [{ issue: 12, to: "Working", applied: true }], "a manual label, a manual marker and a later non-quota failure keep Blocked");
  assert.deepEqual(moved, [[12, "Working"]]);
});

test("reconcile: a failed snapshot reconciles nothing, so dead runs on closed issues stay dead", async (t) => {
  // Quota-detection accuracy case: a failed GitHub snapshot must not resurrect dead runs.
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "old-q" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  runs.transition(dir, r.run, "ended", { delivery: { backendError: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, null, engine.now()), []);
  assert.equal(runs.readRun(dir, r.run).state, "no_report", "no snapshot, no revival");
  // With a snapshot that still shows the issue open, the same run is revived.
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now()), [{ run: r.run, pool: "agy:gemini" }]);
  assert.equal(runs.readRun(dir, r.run).state, "suspended");
});

test("reconcile: agent prose that only mentions quota is not revived as a quota wall (#255, #17)", async (t) => {
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "agy:gemini", run: "prose" }, engine.now()), engine.now());
  const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
  runs.transition(dir, r.run, "starting", {}, engine.now());
  runs.transition(dir, r.run, "running", { backend: h }, engine.now());
  mem.finish(r.run, "The parser test says quota exceeded handling is wrong.", new Date(engine.now()).toISOString());
  runs.transition(dir, r.run, "ended", { result: { status: "failed", failure: "Tests failed: quota exceeded handling in the parser is wrong." } }, engine.now());
  runs.transition(dir, r.run, "no_report", { note: "no report" }, engine.now());
  assert.deepEqual(await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now()), []);
  assert.equal(runs.readRun(dir, r.run).state, "no_report");
});

test("reconcile: an already-published quota-failed report is cancelled and requeued as a continuation", async (t) => {
  // Quota-detection accuracy case: a published quota-failed report resumes the work instead of
  // only getting its label fixed, while a published non-quota failure is left alone.
  const { reconcileHistoricalQuotaRuns } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const publishedRun = (id, issueNo, { status = "failed", summary = banner } = {}) => {
    const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider: "agy:gemini", run: id }, engine.now()), engine.now());
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": rr.run }, prompt: "work" });
    runs.transition(dir, rr.run, "starting", {}, engine.now());
    runs.transition(dir, rr.run, "running", { backend: h }, engine.now());
    runs.transition(dir, rr.run, "ended", { result: { status, summary } }, engine.now());
    runs.transition(dir, rr.run, "reported", {}, engine.now());
    runs.transition(dir, rr.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, engine.now());
    return rr;
  };
  const q = publishedRun("pub-q", 12);
  const x = publishedRun("pub-x", 13, { summary: "Tests still fail on main." });
  const out = await reconcileHistoricalQuotaRuns(engine, snapshot, engine.now());
  assert.deepEqual(out, [{ run: q.run, pool: "agy:gemini" }], "only the quota-caused report is requeued");
  assert.equal(runs.readRun(dir, q.run).state, "cancelled");
  assert.equal(runs.readRun(dir, x.run).state, "published", "a published non-quota failure is left alone");
  const queued = readQueue(dir);
  assert.equal(queued.length, 1);
  assert.deepEqual([queued[0].job.role, queued[0].job.issue, queued[0].job.continuation], ["implementer", 12, true]);
});

test("resume: one run's backend error does not stall its siblings, and a failed send clears its probe intent", async (t) => {
  // Quota-detection accuracy case: a flaky backend call must not stall every resumption, and a
  // probe that was never delivered must not starve its siblings on the pool.
  const { resumeSuspended } = await import("../workflow/lib/engine/recovery.mjs");
  const { dir, mem, engine, snapshot } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"]), issue(14, ["Ready"]), issue(15, ["Ready"]), issue(16, ["Ready"])] });
  // Two pools: the probe gate allows only one resumed run per pool per probe window, so the send-failure half
  // runs on codex, where no claude probe blocks it.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {}, capacity: { ...engine.config.dispatch.capacity, implementer: 5 } } };
  const suspendedRun = (id, issueNo, provider = "claude") => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: issueNo, role: "implementer", provider, run: id }, engine.now()), engine.now());
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, engine.now());
    runs.transition(dir, r.run, "running", { backend: h }, engine.now());
    runs.transition(dir, r.run, "ended", {}, engine.now());
    runs.transition(dir, r.run, "suspended", { suspension: { pool: provider, failures: 1, detail: `${provider} quota exhausted`, autoResume: true } }, engine.now());
    mem.fail(r.run, "backend failure");
    return { run: r.run, handle: h };
  };
  const a = suspendedRun("s-a", 12);
  const b = suspendedRun("s-b", 13);
  const c = suspendedRun("s-c", 14);
  // The first run's backend throws on status: its sibling still resumes. c stays suspended behind the quota
  // probe b just claimed on claude, not behind a's error.
  const realStatus = mem.status.bind(mem);
  mem.status = (h) => {
    if (h.agentId === a.handle.agentId) throw new Error("daemon hiccup");
    return realStatus(h);
  };
  assert.deepEqual((await resumeSuspended(engine, snapshot, null)).map((x) => x.run), [b.run]);
  assert.equal(runs.readRun(dir, a.run).state, "suspended");
  assert.equal(runs.readRun(dir, b.run).state, "running");
  assert.equal(runs.readRun(dir, c.run).state, "suspended");
  mem.status = realStatus;
  // The next run's send throws a non-quota error: it keeps its suspension but loses its probe intent, and its
  // sibling on the same pool still resumes.
  const d = suspendedRun("s-d", 15, "codex");
  const e = suspendedRun("s-e", 16, "codex");
  const realSend = mem.send.bind(mem);
  mem.send = (h, text, opts) => {
    if (h.agentId === d.handle.agentId) throw new Error("send failed");
    return realSend(h, text, opts);
  };
  assert.deepEqual((await resumeSuspended(engine, snapshot, null)).map((x) => x.run), [e.run]);
  assert.equal(runs.readRun(dir, d.run).state, "suspended");
  assert.equal(runs.readRun(dir, d.run).suspension.intent, null, "a failed send leaves no phantom probe");
  assert.equal(runs.readRun(dir, e.run).state, "running");
  mem.send = realSend;
});

test("quota-suspended verifier on changed or unverifiable head is superseded even without quota, queues once, and verifies when quota returns (#718)", async (t) => {
  const { recordQuotaRejection, resumeSuspended } = await import("../workflow/lib/engine/recovery.mjs");
  const { readQueue } = await import("../workflow/lib/engine/store.mjs");
  const { readStalls } = await import("../workflow/lib/engine/stalls.mjs");
  const OLD = "1".repeat(40);
  const NEW = "2".repeat(40);
  const pr = {
    number: 715, title: "Fix", state: "OPEN", isDraft: false,
    headRefName: "agent/issue-715", headRefOid: NEW, mergeable: "MERGEABLE",
    labels: [{ name: "PendingReview" }], comments: [], statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
  };
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(715, ["PendingReview"])], prs: [pr] });
  const now = engine.now();

  // Record active quota rejection on claude so quota is unavailable.
  recordQuotaRejection(dir, { pool: "claude", retryAt: now + 30 * 60_000, detail: "claude quota exhausted", failures: 1 }, now);

  // Create a quota-suspended verifier targeting OLD head (changed).
  const vOld = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 715, pr: 715, role: "verifier", provider: "claude", run: "v-old-head" }, now), now);
  const handle = await mem.create({ prompt: "verify", labels: { "apm.run": vOld.run } });
  runs.transition(dir, vOld.run, "starting", { targetHead: OLD, backend: handle }, now);
  runs.transition(dir, vOld.run, "suspended", { suspension: { pool: "claude", retryAt: now + 30 * 60_000, failures: 1 } }, now);

  // Missing snapshot must wait instead of cancelling.
  assert.deepEqual(await resumeSuspended(engine, null, null), []);
  assert.equal(runs.readRun(dir, vOld.run).state, "suspended");

  // With snapshot confirming NEW head, tick supersedes vOld even while quota is unavailable, queues exactly one verifier for NEW, and records no stall.
  advance(10_000);
  await tick(engine);
  const cancelled = runs.readRun(dir, vOld.run);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.routed?.next, "none");
  assert.match(cancelled.note, /obsolete head/);
  assert.equal(mem.byRun(vOld.run).archived, true);
  assert.equal(readStalls(engine.state).length, 0, "superseded run records no stall");
  assert.equal(readQueue(engine.state).filter((q) => q.job.role === "verifier" && q.job.pr === 715).length, 1, "one verifier queued while quota unavailable");

  // Repeated tick while quota is still unavailable keeps exactly one queued job and creates no duplicate runs.
  advance(10_000);
  await tick(engine);
  assert.equal(readQueue(engine.state).filter((q) => q.job.role === "verifier" && q.job.pr === 715).length, 1);
  assert.equal(runs.listRuns(dir, { role: "verifier", pr: 715 }).length, 1);

  // Once quota returns, the queued verifier starts on NEW head and can eventually verify it.
  advance(35 * 60_000);
  await tick(engine);
  const live = runs.listRuns(dir, { role: "verifier", pr: 715 }).find((r) => r.run !== vOld.run);
  assert.ok(live, "fresh verifier started after quota returned");
  assert.equal(live.state, "running");
  assert.equal(live.targetHead, NEW);
  mem.finish(live.run, report({ run: live.run, role: "verifier", issue: 715, pr: 715, status: "pass", next: "maintainer", head: NEW }));
  advance(10_000);
  await tick(engine);
  const done = runs.readRun(dir, live.run);
  assert.equal(done.state, "reported");
  assert.equal(done.result?.status, "pass");
  assert.equal(done.result?.head, NEW);
});

// A suspended implementer on agy:gemini (quota out for 5 hours) in a profile that also has claude. By default the
// provider states no reset: the 2-hour rule applies, and the test sets a 5-hour retryAt (on the suspension and the
// recorded rejection) so that no probe resumes the run while the clock runs. `banner` sets the provider's message
// instead, a stated reset included; `prepare` runs before the suspending tick; `provider` is the run's target.
const NO_RESET = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
async function mixedSuspended(t, { banner = null, prepare = null, provider = "agy:gemini" } = {}) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, mem, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider, providers: [provider, "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  prepare?.(ctx);
  mem.fail(run, banner ?? NO_RESET);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  if (!banner) {
    const retryAt = engine.now() + 5 * 3600_000;
    runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, retryAt } }), engine.now());
    filesState(dir).doc("quota-rejections").update((cur) => ({ ...cur, "agy:gemini": { ...cur["agy:gemini"], retryAt } }));
    assert.equal(runs.readRun(dir, run).suspension.resetsAt, null);
  }
  return { ...ctx, run };
}
const handoffCards = (dir) => decisions.allDecisions(dir).filter((d) => d.kind === "quota-handoff");

test("moveImplementer cancels a detached suspended implementer run too, and the next turn starts on the new provider (#296)", async (t) => {
  const { dir, engine, run } = await mixedSuspended(t);
  // The run no longer is the binding's current turn (a revived or older run).
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  implementers.moveImplementer({ ...engine, state: filesState(dir) }, 12, "claude", { by: "alice", why: "test" }, engine.now());
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const next = (await tick(engine)).started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the target is free: the next turn starts");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("a suspended implementer run on a binding pinned to another provider is cancelled and the waiting turn starts; a revived run on the binding's own provider still resumes", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  implementers.repinBinding(filesState(dir), 12, { provider: "claude" }, "alice", engine.now());
  implementers.approveReplacement(filesState(dir), 12, "alice", engine.now());
  advance(61_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled", "pinned elsewhere: it gives way while its quota is out");
  assert.equal(implementers.readBinding(filesState(dir), 12).counts.recoveries, 0);
  assert.equal(runs.readRun(dir, t2.started.find((s) => s.job.role === "implementer").run).provider, "claude");

  const own = await mixedSuspended(t);
  implementers.editBinding(filesState(own.dir), 12, (b) => Object.assign(b, { turn: null }), own.engine.now());
  own.advance(5 * 3600_000);
  assert.deepEqual((await tick(own.engine)).resumed, [{ run: own.run, to: "running" }], "same provider as the binding: it resumes");
});

test("a run suspended for 2 hours while another provider has quota opens one maintainer-only card; wait or a second suspension opens no second one", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  advance(110 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), [], "before 2 hours");
  advance(11 * 60_000);
  await tick(engine);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.equal(handoffCards(dir).length, 1);
  assert.equal(card.maintainerOnly, true);
  assert.equal(card.run, run);
  assert.deepEqual(card.options.map((o) => o.label), ["Move to claude", "Wait for agy:gemini"]);
  assert.match(card.question, new RegExp(`${run}.*agy:gemini`));
  assert.throws(() => decisions.decide(dir, card.id, "model-1", { by: "bot", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, card.id, "wait", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(decisions.readDecision(dir, card.id).status, "applied");
  assert.equal(runs.readRun(dir, run).state, "suspended");
  advance(3600_000);
  await tick(engine);
  assert.equal(handoffCards(dir).length, 1, "a wait answer opens no second card");
});

test("a Move answer on the card hands the run off like the CLI; the card is dismissed when the run leaves suspended", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  assert.equal(decisions.readDecision(dir, card.id).answer.applied.what, "handoff:claude");

  const other = await mixedSuspended(t);
  other.advance(121 * 60_000);
  await tick(other.engine);
  const [open] = handoffCards(other.dir);
  runs.transition(other.dir, other.run, "cancelled", { note: "stopped" }, other.engine.now());
  await tick(other.engine);
  assert.equal(decisions.readDecision(other.dir, open.id).status, "dismissed");
});

test("a dropped provider hands back the turn of a suspended run that is no longer the binding's current turn, and clears a binding stall whose record is gone", async (t) => {
  const { dir, engine, advance, run } = await droppedImplementer(t);
  // An ended turn revived as suspended: the binding has no current turn, an empty inbox and a stall with no record.
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null, inbox: [], stall: { reason: "no report", at: new Date(engine.now()).toISOString() } }), engine.now());
  advance(61_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.counts.recoveries, 0);
  assert.deepEqual(stalledDecisions(dir).map(([k]) => k), ["implementer-handoff"], "the work is not dropped silently: the handoff card opens");
});

test("a confirmed delivery of the resume message puts the run back to running even though its provider was dropped", async (t) => {
  const { dir, engine, advance, run } = await droppedImplementer(t);
  runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }), engine.now());
  engine.backends.memory.hasMessage = async () => true;
  advance(61_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.resumed, [{ run, to: "running" }]);
  assert.equal(runs.readRun(dir, run).state, "running");
});

test("a card answer waits while the resume message may have arrived; no card opens for a confirmed delivery", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-1", at: new Date(engine.now()).toISOString() } } }), engine.now());
  engine.backends.memory.hasMessage = async () => undefined;
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended", "unknown delivery: the answer waits");
  assert.equal(decisions.readDecision(dir, card.id).status, "answered");
  engine.backends.memory.hasMessage = async () => false;
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "cancelled", "not delivered: the answer is applied");

  const other = await mixedSuspended(t);
  runs.updateRun(other.dir, other.run, (r) => ({ suspension: { ...r.suspension, intent: { id: "msg-2", at: new Date(other.engine.now()).toISOString() } } }), other.engine.now());
  other.engine.backends.memory.hasMessage = async () => true;
  other.advance(121 * 60_000);
  await tick(other.engine);
  assert.deepEqual(handoffCards(other.dir), [], "delivery confirmed: no card");
});

test("a Move answer for a suspended verifier archives its old agent, like the CLI", async (t) => {
  const { dir, mem, engine, advance, verifier } = await suspendedVerifier(t, LONG);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "claude"] } };
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.ok(card, "the card opens");
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "cancelled");
  assert.equal(mem.byRun(verifier).archived, true);
});

test("two suspended runs of one issue each get their own card", async (t) => {
  const { dir, engine, advance, run } = await mixedSuspended(t);
  const r = runs.readRun(dir, run);
  runs.createRun(dir, { ...r, run: "planner-x", role: "planner", phase: "plan" }, engine.now());
  advance(121 * 60_000);
  await tick(engine);
  const cards = handoffCards(dir).filter((d) => d.status === "open");
  assert.deepEqual(cards.map((d) => d.run).sort(), [run, "planner-x"].sort());
  assert.equal(new Set(cards.map((d) => d.target)).size, 2);
});

test("a failed quota probe neither restarts the 2-hour clock nor dismisses the open card", async (t) => {
  const { dir, mem, engine, advance, run } = await mixedSuspended(t);
  const since = runs.readRun(dir, run).suspension.since;
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.ok(card);
  advance(4 * 3600_000);
  await tick(engine); // the quota is back: the probe resumes the run, in this tick
  assert.equal(runs.readRun(dir, run).state, "running");
  assert.equal(decisions.readDecision(dir, card.id).status, "open", "the card waits for the probe's outcome");
  mem.fail(run, LONG);
  await tick(engine);
  const again = runs.readRun(dir, run);
  assert.equal(again.state, "suspended");
  assert.equal(again.suspension.since, since, "the wait began at the first suspension");
  assert.equal(decisions.readDecision(dir, card.id).status, "open");
  assert.equal(handoffCards(dir).length, 1);
});

test("no card opens when no other provider of the role has quota", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini"] } };
  advance(121 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

const NEAR = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 45m0s.";
const isoIn = (engine, ms) => new Date(engine.now() + ms).toISOString();
// The quota guard on, and the agy:gemini usage window at 100% until `ms` from now.
const overGemini = (mem, engine, ms) => {
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  mem.setUsage({ fetchedAt: isoIn(engine, 0), providers: [{ providerId: "antigravity", status: "available", fetchedAt: isoIn(engine, 0), windows: [{ id: "gemini", label: "Gemini", usedPct: 100, resetsAt: isoIn(engine, ms) }] }] });
};

test("a run whose stated quota reset is an hour or more away gets the card at once, and the card names the reset (#1813)", async (t) => {
  assert.equal(QUOTA_HANDOFF_FAR_RESET_MS, 3600_000);
  const { dir, run } = await mixedSuspended(t, { banner: LONG });
  const [card] = handoffCards(dir);
  assert.ok(card, "the card opens in the suspending tick, with no 2-hour wait");
  assert.equal(handoffCards(dir).length, 1);
  assert.equal(card.run, run);
  assert.equal(card.maintainerOnly, true);
  assert.deepEqual(card.options.map((o) => o.label), ["Move to claude", "Wait for agy:gemini"]);
  const reset = runs.readRun(dir, run).suspension.resetsAt;
  assert.ok(reset, "the provider stated the reset");
  assert.ok(card.facts.quota.includes(`quota resets ${reset}`), card.facts.quota);
});

test("a far reset opens no card while no other provider has quota; the card opens on the tick another provider has it (#1813)", async (t) => {
  const { dir, engine, advance } = await mixedSuspended(t, {
    banner: LONG,
    prepare: ({ dir: d, engine: e }) => recordQuotaRejection(d, { pool: "claude", retryAt: e.now() + 6 * 3600_000, resetsAt: isoIn(e, 6 * 3600_000), failures: 1 }, e.now()),
  });
  advance(60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), [], "claude is out of quota too");
  clearQuotaRejection(dir, "claude", engine.now());
  advance(60_000);
  await tick(engine);
  assert.equal(handoffCards(dir).length, 1, "claude has quota again: the card opens before 2 hours");
});

test("a run whose stated reset is under an hour away gets no early card and resumes at the reset, with or without another provider (#1813)", async (t) => {
  for (const providers of [["agy:gemini", "claude"], ["agy:gemini"]]) {
    const { dir, engine, advance, run } = await mixedSuspended(t, { banner: NEAR });
    engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers } };
    advance(30 * 60_000);
    await tick(engine);
    assert.deepEqual(handoffCards(dir), [], `no card before the reset (${providers})`);
    advance(16 * 60_000);
    assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }], "it resumes at the reset");
    assert.deepEqual(handoffCards(dir), []);
  }
});

test("a run on a bare provider reads only the reset of the pool it waits on, not a far reset of a sibling pool (#1813)", async (t) => {
  // The banner names agy:gemini (45 minutes). A recorded agy:claude-gpt rejection resets in 4 hours.
  const { dir, engine, advance, run } = await mixedSuspended(t, {
    banner: NEAR,
    provider: "agy",
    prepare: ({ dir: d, engine: e }) => recordQuotaRejection(d, { pool: "agy:claude-gpt", retryAt: e.now() + 4 * 3600_000, resetsAt: isoIn(e, 4 * 3600_000), failures: 1 }, e.now()),
  });
  assert.equal(runs.readRun(dir, run).provider, "agy");
  assert.equal(runs.readRun(dir, run).suspension.pool, "agy:gemini");
  assert.deepEqual(handoffCards(dir), [], "the run waits on agy:gemini, whose reset is near");
  advance(30 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
  advance(16 * 60_000);
  assert.deepEqual((await tick(engine)).resumed, [{ run, to: "running" }], "it resumes at the agy:gemini reset");
});

test("a known reset of the usage window over the threshold counts as the run's reset (#1813)", async (t) => {
  const { dir, run } = await mixedSuspended(t, {
    banner: NO_RESET,
    prepare: ({ mem, engine: e }) => overGemini(mem, e, 3 * 3600_000),
  });
  assert.equal(runs.readRun(dir, run).suspension.resetsAt, null, "the provider stated no reset");
  const [card] = handoffCards(dir);
  assert.ok(card, "the window resets in 3 hours: the card opens at once");
  assert.match(card.facts.quota, /quota resets \d{4}-/);
});

// A bound implementer whose turn waits in the inbox (its run ended) while its pinned provider is paused but still in the profile.
async function pausedPin(t) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  runs.transition(dir, run, "cancelled", { note: "turn over" }, engine.now());
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  const store = attachStore(t, engine);
  store.addRuntime({ kind: "pause", provider: "agy:gemini", reason: "weekly quota", by: "alice" });
  implementers.postEvent(filesState(dir), 12, { key: "sync:1", kind: "sync-main", source: "engine", text: "merge main" }, engine.now());
  return { ...ctx, store };
}

test("a pinned turn waiting on a paused provider that is still in the profile opens one card after 2 hours; a Move answer re-pins and the turn starts there (#1518)", async (t) => {
  const { dir, engine, advance } = await pausedPin(t);
  await tick(engine);
  assert.match(implementers.refusalText(implementers.readBinding(filesState(dir), 12)), /paused: agy:gemini/);
  advance(110 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), [], "before 2 hours");
  advance(11 * 60_000);
  await tick(engine);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.equal(handoffCards(dir).length, 1, "one card, however many ticks");
  assert.match(card.key, /^quota-handoff:issue-12@agy:gemini:\d{4}-/);
  assert.equal(card.target, "issue-12");
  assert.equal(card.run, null);
  assert.equal(card.maintainerOnly, true);
  assert.deepEqual(card.options.map((o) => o.id), ["model-1", "wait"]);
  assert.equal(card.status, "open", "the card is not dismissed by the next tick");
  assert.throws(() => decisions.decide(dir, card.id, "model-1", { by: "bot", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  const started = [];
  for (let n = 0; n < 3; n++) started.push(...(await tick(engine)).started);
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "claude");
  assert.equal(decisions.readDecision(dir, card.id).answer.applied.what, "repin:claude");
  const next = started.find((s) => s.job.role === "implementer");
  assert.ok(next, "the waiting turn starts on the new provider");
  assert.equal(runs.readRun(dir, next.run).provider, "claude");
});

test("the issue card is dismissed when the pause lifts, and a wait answer opens no second card (#1518)", async (t) => {
  const first = await pausedPin(t);
  await tick(first.engine);
  first.advance(121 * 60_000);
  await tick(first.engine);
  const [card] = handoffCards(first.dir);
  assert.ok(card);
  first.store.removeRuntime((e) => e.kind === "pause", { by: "alice" });
  const started = [];
  for (let n = 0; n < 3; n++) started.push(...(await tick(first.engine)).started);
  assert.ok(started.some((s) => s.job.role === "implementer"), "the turn started on its own provider");
  assert.equal(decisions.readDecision(first.dir, card.id).status, "dismissed");

  const second = await pausedPin(t);
  await tick(second.engine);
  second.advance(121 * 60_000);
  await tick(second.engine);
  const [open] = handoffCards(second.dir);
  decisions.decide(second.dir, open.id, "wait", { by: "alice", maintainers: ["alice"] });
  await tick(second.engine);
  second.advance(3600_000);
  await tick(second.engine);
  assert.equal(handoffCards(second.dir).length, 1, "a wait answer opens no second card");
});

test("a later pause of the same provider on the same issue opens its own card (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  const [first] = handoffCards(dir);
  store.removeRuntime((e) => e.kind === "pause", { by: "alice" });
  await tick(engine);
  await tick(engine);
  assert.equal(decisions.readDecision(dir, first.id).status, "dismissed");
  // The turn ran and ended; a new event waits while the provider is paused again.
  const run = runs.listRuns(dir).find((r) => r.role === "implementer" && runs.isActive(r));
  if (run) runs.transition(dir, run.run, "cancelled", { note: "turn over" }, engine.now());
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  store.addRuntime({ kind: "pause", provider: "agy:gemini", reason: "weekly quota", by: "alice" });
  implementers.postEvent(filesState(dir), 12, { key: "sync:2", kind: "sync-main", source: "engine", text: "merge main again" }, engine.now());
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  assert.equal(handoffCards(dir).filter((d) => d.status === "open").length, 1, "the second wait gets a card of its own");
});

test("an answer is moot when the turn started on the pinned provider before it was applied (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  decisions.decide(dir, card.id, "model-1", { by: "alice", maintainers: ["alice"] });
  // The turn is under way on the pinned provider by the time the step reads the answer.
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: { run: "r-x", kind: "sync-main" } }), engine.now());
  store.removeRuntime((e) => e.kind === "pause", { by: "alice" });
  await tick(engine);
  assert.equal(implementers.readBinding(filesState(dir), 12).provider, "agy:gemini", "not re-pinned");
  assert.equal(decisions.readDecision(dir, card.id).answer.applied.what, "ignored:moved");
});

test("a detached suspended implementer run of the issue keeps the run card only: no second, issue card for the same wait (#1518)", async (t) => {
  const { dir, mem, engine, advance } = await mixedSuspended(t);
  // The suspended run is no longer the current turn, and a new event waits while the provider is paused.
  implementers.editBinding(filesState(dir), 12, (b) => Object.assign(b, { turn: null }), engine.now());
  attachStore(t, engine).addRuntime({ kind: "pause", provider: "agy:gemini", reason: "weekly quota", by: "alice" });
  implementers.postEvent(filesState(dir), 12, { key: "sync:3", kind: "sync-main", source: "engine", text: "merge main" }, engine.now());
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  await tick(engine);
  void mem;
  assert.equal(handoffCards(dir).length, 1);
  assert.ok(handoffCards(dir)[0].run, "the one card is the run's");
});

test("a paused alternative is not offered; no card opens when every other provider is paused too (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

test("the issue card offers only the alternative that is not paused (#1518)", async (t) => {
  const { dir, engine, advance, store } = await pausedPin(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini", "claude", "codex"] } };
  store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  const [card] = handoffCards(dir);
  assert.deepEqual(card.options.map((o) => o.label), ["Move to codex", "Wait for agy:gemini"]);
});

test("no issue card opens while no other provider has quota (#1518)", async (t) => {
  const { dir, engine, advance } = await pausedPin(t);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["agy:gemini"] } };
  await tick(engine);
  advance(121 * 60_000);
  await tick(engine);
  assert.deepEqual(handoffCards(dir), []);
});

const rejectPin = (ctx, ms) => recordQuotaRejection(ctx.dir, { pool: "agy:gemini", retryAt: ctx.engine.now() + ms, resetsAt: isoIn(ctx.engine, ms), failures: 1 }, ctx.engine.now());

test("the issue card opens at once when the pinned provider's recorded reset is an hour or more away (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  rejectPin(ctx, 3 * 3600_000);
  await tick(ctx.engine); // the turn is refused: it waits for its pinned provider
  await tick(ctx.engine);
  const [card] = handoffCards(ctx.dir);
  assert.ok(card, "the next tick, no 2-hour wait");
  assert.equal(card.target, "issue-12");
  assert.ok(card.facts.quota.includes(`quota resets ${isoIn(ctx.engine, 3 * 3600_000)}`), card.facts.quota);
});

test("the issue card opens at once when the pinned provider's usage window over the threshold resets an hour or more away (#1813)", async (t) => {
  const { dir, mem, engine } = await pausedPin(t);
  overGemini(mem, engine, 2 * 3600_000);
  await tick(engine);
  await tick(engine);
  assert.equal(handoffCards(dir).length, 1);
});

test("a near reset of the pinned provider keeps the 2-hour rule for the issue card; the maintainer's pause has no reset (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  rejectPin(ctx, 30 * 60_000);
  await tick(ctx.engine);
  ctx.advance(20 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "the reset is near");
  ctx.advance(90 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "the rejection is over; the pause has no reset: before 2 hours, no card");
  ctx.advance(11 * 60_000);
  await tick(ctx.engine);
  assert.equal(handoffCards(ctx.dir).length, 1, "after 2 hours");
});

test("a near reset of the pinned provider opens no issue card, before or after 2 hours, while every other provider is paused (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  ctx.store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  rejectPin(ctx, 30 * 60_000);
  await tick(ctx.engine);
  ctx.advance(20 * 60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "the reset is near");
  ctx.advance(101 * 60_000);
  await tick(ctx.engine);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), [], "after 2 hours: no other provider can take the turn");
});

test("a far reset of the pinned provider opens no issue card while every other provider is paused (#1813)", async (t) => {
  const ctx = await pausedPin(t);
  ctx.store.addRuntime({ kind: "pause", provider: "claude", reason: "away", by: "alice" });
  rejectPin(ctx, 3 * 3600_000);
  await tick(ctx.engine);
  ctx.advance(60_000);
  await tick(ctx.engine);
  assert.deepEqual(handoffCards(ctx.dir), []);
});

test("resumeSuspended keeps suspension.intent when deliverMessage throws and deliveryOf returns unknown, and clears it only on none (#1628)", async (t) => {
  const { resumeSuspended } = await import("../workflow/lib/engine/recovery.mjs");
  for (const mode of ["missing", "throws"]) {
    const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
    engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
    const run = (await tick(engine)).started[0].run;
    mem.fail(run, "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.");
    await tick(engine);
    assert.equal(runs.readRun(dir, run).state, "suspended");
    assert.equal(runs.readRun(dir, run).suspension.intent ?? null, null, "starts with null intent (first-attempt path)");
    advance(61_000);
    mem.send = () => { throw new Error("socket reset"); };
    if (mode === "missing") delete mem.hasMessage;
    else mem.hasMessage = async () => { throw new Error("probe unavailable"); };
    await resumeSuspended(engine, null);
    const afterUnknown = runs.readRun(dir, run);
    assert.ok(afterUnknown.suspension?.intent?.id, `intent kept when hasMessage ${mode}`);
    mem.hasMessage = async () => false;
    await resumeSuspended(engine, null);
    assert.equal(runs.readRun(dir, run).suspension?.intent ?? null, null, "intent cleared only when deliveryOf returns none");
  }
});
