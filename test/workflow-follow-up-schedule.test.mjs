// Scheduled follow-up reports: the occurrence rule (local time) and the tick step, on the in-memory state.
// The expected times are built with local Date values, so the test holds in any time zone.
import assert from "node:assert/strict";
import test from "node:test";
import { addFollowUp, formatFollowUp, getFollowUp, nextOccurrence, queueFollowUpReport, scheduleFollowUp, scheduleStep, tryFollowUpReport } from "../workflow/lib/engine/follow-ups.mjs";
import { readQueue } from "../workflow/lib/engine/store.mjs";
import { memoryState } from "../workflow/lib/engine/state/index.mjs";

const local = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi).getTime();
const NOW = local(2026, 12, 26, 10, 0); // a Saturday
const iso = (ms) => new Date(ms).toISOString();

function setup({ clock = NOW, config = {}, store = null, providerStatus = undefined } = {}) {
  const state = memoryState({ now: () => clock });
  const engine = { state, config: { dispatch: { provider: "claude", providers: [], roles: {} }, ...config }, now: () => engine.clock, clock, store, providerStatus };
  addFollowUp(state, { title: "t", question: "q" });
  return { state, engine };
}
const queued = (state) => readQueue(state).filter((e) => e.job?.role === "follow-up");

test("nextOccurrence: strictly after now, local time, daily and weekday lists", () => {
  assert.equal(nextOccurrence({ time: "09:00", days: ["daily"] }, NOW), iso(local(2026, 12, 27, 9, 0)));
  assert.equal(nextOccurrence({ time: "10:00", days: ["daily"] }, NOW), iso(local(2026, 12, 27, 10, 0)), "equal to now is not after now");
  assert.equal(nextOccurrence({ time: "10:01", days: ["daily"] }, NOW), iso(local(2026, 12, 26, 10, 1)));
  assert.equal(nextOccurrence({ time: "08:00", days: ["mon", "fri"] }, NOW), iso(local(2026, 12, 28, 8, 0)));
  assert.equal(nextOccurrence({ time: "08:00", days: ["sat"] }, NOW), iso(local(2027, 1, 2, 8, 0)), "same weekday, time passed: next week");
});

test("a due follow-up with a provider gets one queued job and moves to the next time (AC-1)", async () => {
  const { state, engine } = setup();
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  assert.deepEqual(await scheduleStep(engine), [], "first tick only sets the time");
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, iso(local(2026, 12, 27, 9, 0)));
  assert.equal(queued(state).length, 0, "no report when the time is first set");
  engine.clock = local(2026, 12, 27, 9, 5);
  const out = await scheduleStep(engine);
  assert.deepEqual(out, [{ id: "fu-1", queued: true }]);
  assert.equal(queued(state).length, 1);
  assert.equal(queued(state)[0].job.by, "schedule");
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, iso(local(2026, 12, 28, 9, 0)));
  assert.equal(getFollowUp(state, "fu-1").lastSkip, null);
  assert.deepEqual(await scheduleStep(engine), [], "the same tick time again queues nothing");
  assert.equal(queued(state).length, 1);
});

test("no provider: no job, lastSkip with the reason, an event, and the next time moves on (AC-2)", async () => {
  const providerStatus = () => ({ available: false, detail: "claude 98%" });
  const { state, engine } = setup({ providerStatus });
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  await scheduleStep(engine);
  engine.clock = local(2026, 12, 27, 9, 5);
  const out = await scheduleStep(engine);
  assert.equal(out[0].queued, false);
  assert.match(out[0].reason, /no quota: claude claude 98%/);
  assert.equal(queued(state).length, 0);
  const f = getFollowUp(state, "fu-1");
  assert.equal(f.lastSkip.at, iso(engine.clock));
  assert.match(f.lastSkip.reason, /no quota/);
  assert.equal(f.nextReportAt, iso(local(2026, 12, 28, 9, 0)));
  const events = state.events.read({ kind: "follow-up.skipped" });
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "fu-1");
  assert.match(formatFollowUp(f), /last skip: .*no quota/);
  // The next due time queues, and a queued job clears the skip.
  engine.providerStatus = undefined;
  engine.clock = local(2026, 12, 28, 9, 5);
  assert.equal((await scheduleStep(engine))[0].queued, true);
  assert.equal(getFollowUp(state, "fu-1").lastSkip, null);
});

// No providerStatus stub: usage data goes through recoveryProviderStatus -> usageProviderStatus with the quota settings.
// The values follow test/workflow-engine-quota-admission.test.mjs: pausePercent 90 (the kit default), a normal working
// reading of 45% on the 5h window, a high reading of 96%, and a usage report that is fresh for one hour.
test("the real quota guard: a normal reading queues, a high reading skips, and the hold ends when the window resets (AC-2)", async () => {
  const HOUR = 3600_000;
  const config = { quota: { enabled: true, pausePercent: 90, startWorkPercent: null, providers: { claude: { enabled: true, pausePercent: 90 } } } };
  const { state, engine } = setup({ config });
  const usage = (usedPct, fetchedAt, resetsAt) => ({ v: 1, at: iso(fetchedAt), providers: { claude: { status: "available", fetchedAt: iso(fetchedAt), windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: iso(resetsAt) }], error: null } } });
  addFollowUp(state, { title: "second", question: "q" });
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  scheduleFollowUp(state, "fu-2", { time: "09:40" });
  await scheduleStep(engine); // sets both times for tomorrow
  // Normal reading: below 90%, so the due report queues.
  engine.clock = local(2026, 12, 27, 9, 5);
  state.doc("usage").set(usage(45, engine.clock, engine.clock + 3 * HOUR));
  assert.deepEqual(await scheduleStep(engine), [{ id: "fu-1", queued: true }]);
  // High reading: over 90%, so the due report skips and names the window and its reset time.
  engine.clock = local(2026, 12, 28, 9, 5);
  const resetsAt = engine.clock + 25 * 60_000;
  state.doc("usage").set(usage(96, engine.clock, resetsAt));
  const [skipped] = await scheduleStep(engine);
  assert.equal(skipped.queued, false);
  assert.match(skipped.reason, /no quota: claude 5h 96% >= 90%, resets /);
  assert.equal(queued(state).filter((e) => e.job.followUp === "fu-1").length, 1, "no second job for fu-1");
  // The window resets at 09:30. Nothing is changed by hand: the 09:40 time of fu-2 is due, the report queues.
  engine.clock = local(2026, 12, 28, 9, 45);
  assert.ok(engine.clock > resetsAt);
  assert.deepEqual(await scheduleStep(engine), [{ id: "fu-2", queued: true }]);
});

// A trial reads the same measured quota as the schedule. The readings are those of the test above (and so of
// test/workflow-engine-quota-admission.test.mjs): 45% normal, 96% over the 90% pause threshold, reset by the clock only.
test("trial: with the real quota guard a normal reading queues, a high reading refuses, and the reset allows it again with no change by hand (#2314 AC-1)", async () => {
  const HOUR = 3600_000;
  const config = { quota: { enabled: true, pausePercent: 90, startWorkPercent: null, providers: { claude: { enabled: true, pausePercent: 90 } } } };
  const { state, engine } = setup({ config });
  const usage = (usedPct, fetchedAt, resetsAt) => ({ v: 1, at: iso(fetchedAt), providers: { claude: { status: "available", fetchedAt: iso(fetchedAt), windows: [{ id: "five_hour", label: "5h", usedPct, resetsAt: iso(resetsAt) }], error: null } } });
  addFollowUp(state, { title: "second", question: "q" });
  const at = local(2026, 12, 28, 9, 5);
  state.doc("usage").set(usage(45, at, at + 3 * HOUR));
  assert.equal((await tryFollowUpReport(engine, "fu-1", { now: at })).queued, true, "a normal reading queues");
  const high = local(2026, 12, 28, 10, 5);
  const resetsAt = high + 25 * 60_000;
  state.doc("usage").set(usage(96, high, resetsAt));
  const refused = await tryFollowUpReport(engine, "fu-2", { now: high });
  assert.equal(refused.queued, false);
  assert.match(refused.why, /no quota: claude 5h 96% >= 90%, resets /);
  assert.equal(queued(state).filter((e) => e.job.followUp === "fu-2").length, 0, "a refused trial queues nothing");
  const after = resetsAt + 5 * 60_000;
  assert.ok(after > resetsAt);
  assert.equal((await tryFollowUpReport(engine, "fu-2", { now: after })).queued, true, "after the reset the trial queues, with nothing changed by hand");
});

test("a provider pause and a dispatch-wide pause skip with a reason (AC-2)", async () => {
  const entries = [{ kind: "pause", provider: "claude", by: "maintainer", reason: "holiday" }];
  const store = { runtime: () => entries };
  const { state, engine } = setup({ store });
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  await scheduleStep(engine);
  engine.clock = local(2026, 12, 27, 9, 5);
  assert.match((await scheduleStep(engine))[0].reason, /claude paused: holiday/);
  entries.splice(0, entries.length, { kind: "pause", by: "engine", reason: "quota: all providers", noNew: true });
  engine.clock = local(2026, 12, 28, 9, 5);
  assert.match((await scheduleStep(engine))[0].reason, /^no quota: every provider is out of quota/);
  entries.splice(0, entries.length);
  engine.clock = local(2026, 12, 28, 9, 6);
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  await scheduleStep(engine);
  engine.clock = local(2026, 12, 29, 9, 5);
  assert.equal((await scheduleStep(engine))[0].queued, true, "with no pause a report queues");
  engine.clock = local(2026, 12, 30, 9, 5);
  entries.splice(0, entries.length, { kind: "pause", by: "maintainer", reason: "stop" });
  assert.match((await scheduleStep(engine))[0].reason, /^paused: stop/);
});

test("trial: one job, or the reason for none: a queued job, a pause, no quota; an unknown id throws (#2314 AC-1)", async () => {
  const entries = [];
  const { state, engine } = setup({ store: { runtime: () => entries } });
  await assert.rejects(() => tryFollowUpReport(engine, "fu-9"), (e) => e.code === "NO_FOLLOW_UP");
  const first = await tryFollowUpReport(engine, "fu-1", { by: "maintainer", now: NOW });
  assert.equal(first.queued, true);
  assert.equal(queued(state).length, 1);
  assert.equal(queued(state)[0].job.by, "maintainer");
  assert.match((await tryFollowUpReport(engine, "fu-1", { now: NOW })).why, /already queued/);
  assert.equal(queued(state).length, 1, "a second trial queues nothing");
  addFollowUp(state, { title: "u", question: "q" });
  entries.push({ kind: "pause", provider: "claude", by: "maintainer", reason: "holiday" });
  assert.match((await tryFollowUpReport(engine, "fu-2", { now: NOW })).why, /claude paused: holiday/);
  entries.splice(0, entries.length, { kind: "pause", by: "engine", reason: "quota: all providers", noNew: true });
  assert.match((await tryFollowUpReport(engine, "fu-2", { now: NOW })).why, /^no quota: every provider is out of quota/);
  entries.splice(0, entries.length, { kind: "pause", by: "maintainer", reason: "stop" });
  assert.match((await tryFollowUpReport(engine, "fu-2", { now: NOW })).why, /^paused: stop/);
  assert.equal(queued(state).length, 1, "a refused trial queues nothing");
});

test("many missed times give one report (AC-3)", async () => {
  const { state, engine } = setup();
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  await scheduleStep(engine);
  engine.clock = local(2027, 1, 5, 12, 0); // ten days later: ten times were missed
  assert.deepEqual(await scheduleStep(engine), [{ id: "fu-1", queued: true }]);
  assert.equal(queued(state).length, 1);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, iso(local(2027, 1, 6, 9, 0)));
});

test("an already queued job is a skip, not a second job", async () => {
  const { state, engine } = setup();
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  await scheduleStep(engine);
  await queueFollowUpReport(state, "fu-1", { by: "maintainer" });
  engine.clock = local(2026, 12, 27, 9, 5);
  const out = await scheduleStep(engine);
  assert.match(out[0].reason, /already queued/);
  assert.equal(queued(state).length, 1);
});

test("followUps.schedule: false stops scheduled reports; an on-demand report still queues (AC-4)", async () => {
  const { state, engine } = setup({ config: { followUps: { schedule: false } } });
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  await scheduleStep(engine);
  engine.clock = local(2026, 12, 27, 9, 5);
  assert.deepEqual(await scheduleStep(engine), []);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, null);
  assert.equal(queued(state).length, 0);
  assert.equal((await queueFollowUpReport(state, "fu-1", { by: "maintainer" })).queued, true);
});

test("a schedule that is off, missing or a dry run does nothing (AC-4)", async () => {
  const { state, engine } = setup();
  assert.deepEqual(await scheduleStep(engine), []);
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  scheduleFollowUp(state, "fu-1", { on: false });
  engine.clock = local(2026, 12, 27, 9, 5);
  assert.deepEqual(await scheduleStep(engine), []);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, null);
  scheduleFollowUp(state, "fu-1", { on: true });
  engine.dryRun = true;
  assert.deepEqual(await scheduleStep(engine), []);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, null);
});

test("every schedule change clears nextReportAt, and the tick calculates it again (AC-5)", async () => {
  const { state, engine } = setup();
  scheduleFollowUp(state, "fu-1", { time: "09:00", days: "mon" });
  await scheduleStep(engine);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, iso(local(2026, 12, 28, 9, 0)));
  for (const change of [{ time: "18:00", days: "daily" }, { on: false }, { on: true }]) {
    scheduleFollowUp(state, "fu-1", change);
    assert.equal(getFollowUp(state, "fu-1").nextReportAt, null, JSON.stringify(change));
  }
  engine.clock = local(2026, 12, 28, 9, 5); // the old Monday 09:00 time has passed, but the schedule changed
  assert.deepEqual(await scheduleStep(engine), [], "a time of an old schedule starts no report");
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, iso(local(2026, 12, 28, 18, 0)));
  assert.match(formatFollowUp(getFollowUp(state, "fu-1")), /next report: /);
});

// The schedule reads `report.timeZone`. Every instant below is fixed in UTC, so the tests hold on any host.
const at = (s) => Date.parse(s);
const sched = (time, ...days) => ({ time, days: days.length ? days : ["daily"] });

test("nextOccurrence: a zone sets the calendar day and the weekday, and the host zone is the default (#2382 AC-1)", () => {
  const now = at("2026-12-26T20:00:00Z"); // Saturday 20:00 UTC, Sunday 05:00 in Tokyo
  assert.equal(nextOccurrence(sched("08:00", "sun"), now, "Asia/Tokyo"), "2026-12-26T23:00:00.000Z", "Sunday in Tokyo is not Sunday in UTC");
  assert.equal(nextOccurrence(sched("08:00", "sun"), now, "UTC"), "2026-12-27T08:00:00.000Z");
  assert.equal(nextOccurrence(sched("08:00", "mon"), now, "Asia/Tokyo"), "2026-12-27T23:00:00.000Z");
  assert.equal(nextOccurrence(sched("05:00", "daily"), now, "Asia/Tokyo"), "2026-12-27T20:00:00.000Z", "equal to now is not after now");
  assert.equal(nextOccurrence(sched("09:00", "daily"), NOW), iso(local(2026, 12, 27, 9, 0)), "no zone: the host zone");
});

test("nextOccurrence: a spring gap advances by the gap, an autumn overlap uses the first occurrence only (#2382 AC-2)", () => {
  const ny = "America/New_York";
  // 2026-03-08: 02:00 EST jumps to 03:00 EDT, so 02:30 does not exist.
  assert.equal(nextOccurrence(sched("02:30"), at("2026-03-08T05:00:00Z"), ny), "2026-03-08T07:30:00.000Z", "02:30 becomes 03:30 EDT");
  assert.equal(nextOccurrence(sched("02:30"), at("2026-03-08T07:30:00Z"), ny), "2026-03-09T06:30:00.000Z", "the day after is a normal day");
  // 2026-11-01: 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST).
  assert.equal(nextOccurrence(sched("01:30"), at("2026-11-01T04:00:00Z"), ny), "2026-11-01T05:30:00.000Z", "the first copy");
  assert.equal(nextOccurrence(sched("01:30"), at("2026-11-01T06:00:00Z"), ny), "2026-11-02T06:30:00.000Z", "between the copies: the second copy is not used");
  assert.equal(nextOccurrence(sched("01:30"), at("2026-11-01T06:30:00Z"), ny), "2026-11-02T06:30:00.000Z");
});

// The write results of the follow-ups document: true when an update returned a value (a write), false for undefined.
function spyWrites(state) {
  const writes = [];
  const doc = state.doc.bind(state);
  state.doc = (name, ...rest) => {
    const d = doc(name, ...rest);
    if (name !== "follow-ups") return d;
    return { ...d, update: (fn) => d.update((cur) => { const next = fn(cur); writes.push(next !== undefined); return next; }) };
  };
  return writes;
}

test("a zone change replaces a future instant with no report, and a record with no instant only sets its time (#2382 AC-3)", async () => {
  const { state, engine } = setup({ clock: at("2026-12-26T10:00:00Z"), config: { report: { timeZone: "Asia/Tokyo" } } });
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  assert.deepEqual(await scheduleStep(engine), []);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, "2026-12-27T00:00:00.000Z", "no instant: only the next time is set");
  const writes = spyWrites(state);
  assert.deepEqual(await scheduleStep(engine), []);
  assert.deepEqual(writes, [false], "a second tick before the time is due writes nothing");
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, "2026-12-27T00:00:00.000Z", "the same zone changes nothing");
  engine.config.report.timeZone = "America/New_York"; // an earlier instant
  assert.deepEqual(await scheduleStep(engine), []);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, "2026-12-26T14:00:00.000Z");
  engine.config.report.timeZone = "Asia/Tokyo"; // a later instant
  assert.deepEqual(await scheduleStep(engine), []);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, "2026-12-27T00:00:00.000Z");
  assert.equal(queued(state).length, 0, "a zone change queues no report");
});

test("a zone change with a due instant queues one report and stores the next instant in the new zone (#2382 AC-4)", async () => {
  const { state, engine } = setup({ clock: at("2026-12-26T10:00:00Z"), config: { report: { timeZone: "Asia/Tokyo" } } });
  scheduleFollowUp(state, "fu-1", { time: "09:00" });
  await scheduleStep(engine);
  engine.config.report.timeZone = "America/New_York";
  engine.clock = at("2026-12-27T00:30:00Z"); // the Tokyo instant is due
  assert.deepEqual(await scheduleStep(engine), [{ id: "fu-1", queued: true }]);
  assert.equal(getFollowUp(state, "fu-1").nextReportAt, "2026-12-27T14:00:00.000Z");
  assert.deepEqual(await scheduleStep(engine), [], "the same tick again queues nothing");
  assert.equal(queued(state).length, 1);
  // A skip keeps its reason, and many missed times give one report.
  const skipped = setup({ clock: at("2026-12-26T10:00:00Z"), providerStatus: () => ({ available: false, detail: "claude 98%" }), config: { report: { timeZone: "Asia/Tokyo" } } });
  scheduleFollowUp(skipped.state, "fu-1", { time: "09:00" });
  await scheduleStep(skipped.engine);
  skipped.engine.config.report.timeZone = "UTC";
  skipped.engine.clock = at("2027-01-05T12:00:00Z");
  const [out] = await scheduleStep(skipped.engine);
  assert.equal(out.queued, false);
  assert.match(out.reason, /no quota/);
  assert.equal(getFollowUp(skipped.state, "fu-1").nextReportAt, "2027-01-06T09:00:00.000Z");
  assert.equal(queued(skipped.state).length, 0);
});
