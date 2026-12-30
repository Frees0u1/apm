// The follow-up run: queue, start, answer, re-ask, store, notify. Everything runs on the memory backend and a
// temporary state directory; the fake gh layer counts calls, and a follow-up run must make none.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { reask } from "../workflow/lib/engine/delivery.mjs";
import { engineRead } from "../workflow/lib/engine/reads.mjs";
import { addFollowUp, editFollowUp, formatFollowUp, getFollowUp, queueFollowUpReport, recordFollowUpReport, removeFollowUp, scheduleFollowUp, tryFollowUpReport } from "../workflow/lib/engine/follow-ups.mjs";
import { capacityFor } from "../workflow/lib/engine/admit.mjs";
import { continuationJobFromStopped, retryRun, stoppedSnapshot } from "../workflow/lib/engine/control.mjs";
import { createLauncher, rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { makePublisher } from "../workflow/lib/engine/publisher.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, notify: ["notify-test", "{title}", "{message}"], dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
const answer = (run, over = {}) => `Looked.\n\n\`\`\`apm-follow-up\n${JSON.stringify({ v: 1, run, status: "on-track", summary: "All good.", changes: ["PR merged"], action: null, ...over })}\n\`\`\`\n`;

function setup(t, { capacity = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fu-"));
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fu-wt-"));
  t.after(() => [dir, wt].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  let clock = Date.parse("2026-12-26T10:00:00Z");
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: [], prs: [] };
  writeSnapshot(dir, snapshot);
  const calls = [];
  const gh = new Proxy({}, { get: (_, name) => (...args) => (calls.push([String(name), ...args]), null) });
  const built = [];
  const cfg = capacity ? { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, ...capacity } } } : config;
  const engine = {
    dir, state: filesState(dir), config: cfg, repo: "acme/widgets", now: () => clock, backends: { memory: mem }, gh: null,
    launcher: { backend: "memory", build: (job, d, run) => (built.push({ job, run: run.run }), { prompt: "answer it", cwd: wt, title: "" }) },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  engine.publisher = makePublisher({ config: cfg, gh: () => gh, backends: engine.backends });
  return { dir, wt, mem, engine, calls, built, advance: (ms) => (clock += ms) };
}
const add = (s, title = "Does it land?") => addFollowUp(s.engine.state, { title, question: "Did the PR merge?", subject: "12", hints: ["check CI"] }, { by: "maintainer" });
const liveRuns = (s) => runs.listRuns(s.dir).filter((r) => r.role === "follow-up");
const notifyLog = (s) => filesState(s.dir).doc("notify").get({ log: [] }).log;

test("a late report preserves edits and the next launch uses them", (t) => {
  const s = setup(t);
  const state = s.engine.state;
  const f = add(s);
  const launcher = createLauncher({ ...config, root: s.wt }, s.dir, {
    checkout: () => s.wt, snapshot: () => ({ repo: s.engine.repo, issues: [], prs: [] }),
  });
  const job = { role: "follow-up", followUp: f.id };
  const first = launcher.build(job, { job }, { run: "r1" });
  const changed = editFollowUp(state, f.id, { question: "Is CI green?", subject: 23, hints: ["check logs"] });
  recordFollowUpReport(state, f.id, { status: "done", summary: "Merged", changes: [], action: null }, { run: "r1" });
  assert.match(first.prompt, /Did the PR merge\?[\s\S]*#12[\s\S]*check CI/);
  const stored = getFollowUp(state, f.id);
  assert.deepEqual(stored, { ...changed, reports: stored.reports, lastReportAt: stored.lastReportAt });
  assert.equal(stored.reports.length, 1);
  const second = launcher.build(job, { job }, { run: "r2" });
  assert.match(second.prompt, /Is CI green\?[\s\S]*#23[\s\S]*check logs/);
});

test("queue: an unknown id throws; one job per id; a queued or live run queues nothing (AC-1)", async (t) => {
  const s = setup(t);
  await assert.rejects(() => queueFollowUpReport(s.engine.state, "fu-9"), (e) => e.code === "NO_FOLLOW_UP");
  const f = add(s);
  const first = await queueFollowUpReport(s.engine.state, f.id, { by: "maintainer" });
  assert.equal(first.queued, true);
  assert.match((await queueFollowUpReport(s.engine.state, f.id)).why, /already queued/);
  const other = add(s, "Another");
  assert.equal((await queueFollowUpReport(s.engine.state, other.id)).queued, true, "a second id has its own key");
  await tick(s.engine);
  const r = liveRuns(s).find((x) => x.ref.followUp === f.id);
  assert.ok(r);
  assert.match((await queueFollowUpReport(s.engine.state, f.id)).why, /already live/);
});

test("start: the tick starts the job as a follow-up run with the follow-up id (AC-2)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  const res = await tick(s.engine);
  assert.equal(res.started.length, 1);
  assert.deepEqual([s.built[0].job.role, s.built[0].job.followUp, s.built[0].job.issue ?? null], ["follow-up", f.id, null]);
  const r = liveRuns(s)[0];
  assert.deepEqual([r.role, r.phase, r.ref.followUp, r.ref.issue], ["follow-up", "follow-up", f.id, null]);
});

test("trial: a trial job starts as a normal follow-up run and its report is stored like any other (#2314 AC-3)", async (t) => {
  const s = setup(t);
  const f = add(s);
  assert.equal((await tryFollowUpReport(s.engine, f.id, { by: "maintainer", now: s.engine.now() })).queued, true);
  assert.equal((await tick(s.engine)).started.length, 1);
  const r = liveRuns(s)[0];
  assert.deepEqual([r.role, r.ref.followUp], ["follow-up", f.id]);
  // A second trial while the run is live queues nothing and says why.
  const again = await tryFollowUpReport(s.engine, f.id, { now: s.engine.now() });
  assert.equal(again.queued, false);
  assert.match(again.why, /already live/);
  assert.equal(readQueueLen(s), 0, "no second job for the same follow-up");
  s.mem.finish(r.run, answer(r.run, { summary: "Trial." }));
  await tick(s.engine);
  assert.deepEqual(getFollowUp(s.engine.state, f.id).reports.map((x) => x.summary), ["Trial."]);
});

test("schedule: the tick sets the time, then starts one run when the time is due (#2062)", async (t) => {
  const s = setup(t);
  const f = add(s);
  scheduleFollowUp(s.engine.state, f.id, { time: "09:00" });
  assert.equal((await tick(s.engine)).started.length, 0, "the first tick only sets the time");
  const next = Date.parse(getFollowUp(s.engine.state, f.id).nextReportAt);
  assert.ok(next > s.engine.now());
  s.advance(next - s.engine.now() + 60_000);
  const res = await tick(s.engine);
  assert.equal(res.started.length, 1);
  assert.deepEqual(res.followUpSchedule, [{ id: f.id, queued: true }]);
  assert.equal(liveRuns(s).length, 1);
});

test("capacity: one follow-up run is live, also when the config sets a higher value; the second job waits (AC-8)", async (t) => {
  const s = setup(t, { capacity: { "follow-up": 3 } });
  assert.equal(capacityFor(s.engine.config, "follow-up"), 1);
  assert.equal(capacityFor({ dispatch: { capacity: { "follow-up": 0 } } }, "follow-up"), 0);
  const [a, b] = [add(s, "A"), add(s, "B")];
  await queueFollowUpReport(s.engine.state, a.id);
  await queueFollowUpReport(s.engine.state, b.id);
  await tick(s.engine);
  assert.equal(liveRuns(s).length, 1);
  assert.equal(readQueueLen(s), 1, "the second job stays queued");
});
const readQueueLen = (s) => filesState(s.dir).queue.get({ v: 1, jobs: [] }).jobs.length;

test("answer: a valid answer is stored, notifies once, and makes no GitHub call (AC-6, AC-7, AC-9)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  s.mem.finish(r.run, answer(r.run, { summary: "Merged.", status: "done", action: "Close it" }));
  for (let i = 0; i < 4; i++) { s.advance(31_000); await tick(s.engine); }
  const rec = getFollowUp(s.engine.state, f.id);
  assert.equal(rec.reports.length, 1);
  assert.deepEqual([rec.reports[0].status, rec.reports[0].summary, rec.reports[0].action, rec.reports[0].run], ["done", "Merged.", "Close it", r.run]);
  assert.equal(rec.lastReportAt, rec.reports[0].at);
  assert.equal(runs.readRun(s.dir, r.run).state, "recorded");
  assert.deepEqual(s.calls, [], "no GitHub call");
  const sent = notifyLog(s).filter((e) => e.event.startsWith("follow-up."));
  assert.deepEqual(sent.map((e) => e.event), ["follow-up.needs-you"]);
  assert.match(sent[0].message, /Does it land\?: Merged\./);
  assert.ok(filesState(s.dir).events.read({ kind: "follow-up.reported" }).length === 1);
});

const v2Body = (run) => ({ v: 2, run, status: "needs-attention", summary: "Two PRs wait on you.", needsYou: [{ ref: { kind: "pr", number: 5 }, reason: "Approval waits", action: "Approve the head" }], items: [{ ref: { kind: "issue", number: 12 }, title: "Short title", stage: "PendingReview", blocker: null, next: "Merge" }], metrics: [{ label: "Permission asks", value: "4, down 2" }], changes: ["PR 4 merged"], action: null });

test("answer: a v2 report, fenced or bare, on a record with v1 history is stored whole, and the next prompt reads it (AC-5)", async (t) => {
  const s = setup(t);
  const f = add(s);
  recordFollowUpReport(s.engine.state, f.id, { v: 1, status: "on-track", summary: "old", changes: [], action: null }, { run: "r0", now: Date.parse("2026-12-25T10:00:00Z") });
  for (const [i, wrap] of [(b) => `Looked.\n\n\`\`\`apm-follow-up\n${JSON.stringify(b)}\n\`\`\`\n`, (b) => JSON.stringify(b)].entries()) {
    await queueFollowUpReport(s.engine.state, f.id);
    await tick(s.engine);
    const r = liveRuns(s).find((x) => x.state !== "recorded" && x.state !== "reported");
    s.mem.finish(r.run, wrap(v2Body(r.run)));
    for (let k = 0; k < 4; k++) { s.advance(31_000); await tick(s.engine); }
    const reports = getFollowUp(s.engine.state, f.id).reports;
    assert.equal(reports.length, i + 2);
    const last = reports.at(-1);
    assert.deepEqual([last.v, last.needsYou.length, last.items.length, last.metrics.length, last.changes, last.action], [2, 1, 1, 1, ["PR 4 merged"], null]);
    assert.equal("needsYou" in reports[0], false, "the v1 entry stays as it was");
  }
  const prompt = rolePrompt({ role: "follow-up", followUp: f.id, followUpRecord: getFollowUp(s.engine.state, f.id), provider: "claude" }, "rN", config);
  assert.ok(prompt.includes("needs you: Approval waits"));
  assert.deepEqual(notifyLog(s).map((e) => e.event), ["follow-up.needs-you", "follow-up.needs-you"]);
});

// `apm-flow engine run <id>` as text, through the read the CLI uses.
const engineRun = (dir, id) => engineRead("run", dir, { flag: () => false, option: (n, d) => d, positional: () => [id] }, "usage").out;
const MISSING = [{ what: "gh pr list", reason: "network is blocked", provider: "codex", source: "sandbox" }, { what: "git fetch", reason: "no permission rule", provider: "codex", source: "broker" }];
const v3Body = (run) => ({ ...v2Body(run), v: 3, missing: MISSING });

test("answer: a v4 report with `details` is stored whole through the run (AC-2, AC-3)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  const details = "# Full list\n\n- #1\n- #2";
  s.mem.finish(r.run, `\`\`\`apm-follow-up\n${JSON.stringify({ ...v3Body(r.run), v: 4, details })}\n\`\`\``);
  for (let k = 0; k < 4; k++) { s.advance(31_000); await tick(s.engine); }
  const [stored] = getFollowUp(s.engine.state, f.id).reports;
  assert.deepEqual([stored.v, stored.details, stored.missing], [4, details, MISSING]);
});

test("answer: a v3 report is stored with `missing`, the run record holds it next to denials, and `engine run` and `follow-up show` print it (AC-1, AC-4, AC-5)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  runs.updateRun(s.engine.state, r.run, { denials: [{ shape: "gh pr list", rule: "no-rule" }] }, Date.now());
  s.mem.finish(r.run, `\`\`\`apm-follow-up\n${JSON.stringify(v3Body(r.run))}\n\`\`\``);
  for (let k = 0; k < 4; k++) { s.advance(31_000); await tick(s.engine); }
  const rec = getFollowUp(s.engine.state, f.id);
  assert.deepEqual([rec.reports[0].v, rec.reports[0].missing], [3, MISSING]);
  const run = runs.readRun(s.dir, r.run);
  assert.deepEqual(run.missing, MISSING);
  assert.equal(run.denials.length, 1, "the denials stay");
  const shown = engineRun(s.dir, r.run);
  assert.match(shown, /denials: `gh pr list` \(no-rule\)/);
  assert.match(shown, /missing: gh pr list \(sandbox, codex\): network is blocked/);
  assert.match(shown, /missing: git fetch \(broker, codex\): no permission rule/);
  assert.match(formatFollowUp(rec), /missing: git fetch \(broker, codex\): no permission rule/);
});

test("answer: a new missing item opens one follow-up-missing card; the same items again open none (#2315 AC-1)", async (t) => {
  const s = setup(t);
  const f = add(s);
  const cards = () => filesState(s.dir).decisions.all().filter((d) => d.kind === "follow-up-missing");
  const report = async (missing) => {
    await queueFollowUpReport(s.engine.state, f.id);
    await tick(s.engine);
    const r = liveRuns(s).at(-1);
    s.mem.finish(r.run, `\`\`\`apm-follow-up\n${JSON.stringify({ ...v2Body(r.run), v: 3, missing })}\n\`\`\``);
    for (let k = 0; k < 4; k++) { s.advance(31_000); await tick(s.engine); }
  };
  const head = { what: "head", reason: "no permission rule", provider: "codex", source: "broker" };
  await report([head]);
  assert.equal(cards().length, 1);
  assert.equal(cards()[0].context.items[0].pattern, "head *");
  await report([head]);
  assert.equal(cards().length, 1, "the same item opens no new card");
  await report([head, { ...head, what: "wc" }]);
  assert.equal(cards().filter((d) => d.status === "open").length, 1);
  assert.deepEqual(cards().filter((d) => d.status === "open")[0].context.items.map((i) => i.key), ["head *", "wc *"]);
});

test("answer: a card that cannot open does not stop the route step, and the report is stored once (#2315 review)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  // Only the card reads the permissions file: a store that throws from now on stops the card, nothing else.
  s.engine.store = { localPermissions: () => { throw new Error("bad permissions.yml"); } };
  s.mem.finish(r.run, `\`\`\`apm-follow-up\n${JSON.stringify({ ...v2Body(r.run), v: 3, missing: [{ what: "head", reason: "no rule", provider: "codex", source: "broker" }] })}\n\`\`\``);
  for (let k = 0; k < 6; k++) { s.advance(31_000); await tick(s.engine); }
  assert.equal(getFollowUp(s.engine.state, f.id).reports.length, 1, "no duplicate report");
  assert.ok(runs.readRun(s.dir, r.run).routed, "the run is routed");
  assert.ok(filesState(s.dir).events.read().some((e) => e.kind === "follow-up.missing-card-failed" && e.id === f.id));
});

test("cli list: the denials of the run that the last report names stay, while a newer run has not reported (#2315 review)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  runs.updateRun(s.engine.state, r.run, { denials: [{ shape: "wc", rule: "needs:wc" }] }, Date.now());
  s.mem.finish(r.run, `\`\`\`apm-follow-up\n${JSON.stringify({ ...v2Body(r.run), v: 3, missing: [] })}\n\`\`\``);
  for (let k = 0; k < 4; k++) { s.advance(31_000); await tick(s.engine); }
  await queueFollowUpReport(s.engine.state, f.id);
  s.advance(31_000);
  await tick(s.engine);
  assert.equal(liveRuns(s).length, 2, "a newer run is admitted and has not reported");
  const { currentMissingItems } = await import("../workflow/lib/engine/follow-up-missing.mjs");
  assert.ok(currentMissingItems(s.engine, f.id).some((i) => i.key === "wc *"));
});

test("answer: a v1 or v2 report leaves `run.missing` empty and the entry has no `missing`", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  s.mem.finish(r.run, `\`\`\`apm-follow-up\n${JSON.stringify(v2Body(r.run))}\n\`\`\``);
  for (let k = 0; k < 4; k++) { s.advance(31_000); await tick(s.engine); }
  assert.equal("missing" in getFollowUp(s.engine.state, f.id).reports[0], false);
  assert.deepEqual(runs.readRun(s.dir, r.run).missing, []);
  assert.doesNotMatch(engineRun(s.dir, r.run), /missing:|denials:/);
});

test("answer: a v2 report over a limit is refused like any bad answer", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  s.mem.finish(r.run, `\`\`\`apm-follow-up\n${JSON.stringify({ ...v2Body(r.run), summary: "x".repeat(101) })}\n\`\`\``);
  for (let i = 0; i < 6; i++) { s.advance(131_000); await tick(s.engine); }
  assert.equal(s.mem.sent.length, 1, "one re-ask");
  assert.match(s.mem.sent[0].text, /summary must be one line of 1 to 100 characters/);
});

test("answer: on-track sends the info event", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  s.mem.finish(r.run, answer(r.run));
  for (let i = 0; i < 4; i++) { s.advance(31_000); await tick(s.engine); }
  assert.deepEqual(notifyLog(s).map((e) => e.event), ["follow-up.report"]);
});

test("re-ask: a bad answer gets one re-ask, then `unknown` is stored; the run is not no_report and no card opens (AC-5)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  s.mem.finish(r.run, "no block here");
  s.advance(31_000);
  await tick(s.engine);
  assert.equal(s.mem.sent.length, 1);
  assert.equal(s.mem.sent[0].text, reask(r.run, null, null, "follow-up"));
  s.mem.finish(r.run, answer(r.run, { status: "great" }));
  for (let i = 0; i < 5; i++) { s.advance(131_000); await tick(s.engine); }
  assert.equal(s.mem.sent.length, 1, "only one re-ask");
  const got = runs.readRun(s.dir, r.run);
  assert.notEqual(got.state, "no_report");
  assert.equal(got.state, "recorded");
  const [rep] = getFollowUp(s.engine.state, f.id).reports;
  assert.equal(rep.status, "unknown");
  assert.match(rep.error, /status must be one of/);
  assert.deepEqual(filesState(s.dir).events.read({ kind: "decision" }), []);
  assert.deepEqual(notifyLog(s).map((e) => e.event), ["follow-up.report"]);
});

test("store: a report for a removed follow-up is dropped with an event (AC-6)", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  removeFollowUp(s.engine.state, f.id, { by: "maintainer" });
  s.mem.finish(r.run, answer(r.run));
  for (let i = 0; i < 4; i++) { s.advance(31_000); await tick(s.engine); }
  assert.equal(filesState(s.dir).events.read({ kind: "follow-up.report-dropped" }).length, 1);
  assert.deepEqual(notifyLog(s), [], "nothing was stored, so nothing is told");
});

test("queue: a queued job whose follow-up was removed is dropped", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  removeFollowUp(s.engine.state, f.id, { by: "maintainer" });
  const res = await tick(s.engine);
  assert.equal(res.started.length, 0);
  assert.equal(readQueueLen(s), 0);
});

test("brief: the prompt holds the question, subject, hints and last report; the contract names the block and schema (AC-2, AC-10)", () => {
  const followUpRecord = { id: "fu-1", title: "Lands?", question: "Did it merge?", subject: 12, hints: ["check CI"], reports: [{ at: "2026-12-25T10:00:00.000Z", status: "on-track", summary: "Waiting for CI.", action: "Re-run CI" }] };
  const prompt = rolePrompt({ role: "follow-up", followUp: "fu-1", followUpRecord, provider: "claude" }, "r1", config);
  for (const part of ["Did it merge?", "issue or PR #12", "check CI", "status on-track; Waiting for CI.; action: Re-run CI", "```apm-follow-up", '"run": "r1"', "Read only", "$schema"]) assert.ok(prompt.includes(part), part);
  assert.ok(!prompt.includes("apm-report"), "no apm-report envelope");
  for (const part of ["format v4", "one line (no line break)", "at most 100 characters", "at most 5 things", "at most 12 issues or PRs", "at most 5 figures", "A report over a limit is refused", "v is 4", "and details (null when the question needs no long answer)"]) assert.ok(prompt.includes(part), part);
  // The `details` rule: when to write it, what a check names, the \n escape, and null otherwise.
  for (const part of ["`details` is Markdown of 1 to 20000 characters, or null", "a full list, a change log or a check of an effect", "name each data source or command and its result", "as \\n in the JSON string", "Otherwise give null"]) assert.ok(prompt.includes(part), part);
  // AC-6: the `missing` list, the sandbox case and the run's provider.
  for (const part of ["`missing` lists at most 10 things you could not read", "also a refusal by the sandbox of your provider", "`source`: `sandbox`", "give \"claude\""]) assert.ok(prompt.includes(part), part);
  const v2Last = rolePrompt({ role: "follow-up", followUp: "fu-1", followUpRecord: { ...followUpRecord, reports: [{ at: "2026-12-26T10:00:00.000Z", status: "needs-attention", summary: "Two wait.", needsYou: [{ ref: null, reason: "Approve #5", action: "approve" }], action: null }] }, provider: "claude" }, "r3", config);
  assert.ok(v2Last.includes("needs you: Approve #5"), "the last v2 report's Needs you reaches the next prompt");
  const first = rolePrompt({ role: "follow-up", followUp: "fu-2", followUpRecord: { ...followUpRecord, reports: [] }, provider: "claude" }, "r2", config);
  assert.match(first, /Last report: none/);
});

test("brief: the report is in report.language with its docSkills writing skill, and answers context, gap and fix (#2584 AC-1, AC-4)", () => {
  const record = { id: "fu-1", question: "q", reports: [] };
  const brief = (c) => rolePrompt({ role: "follow-up", followUp: "fu-1", followUpRecord: record, provider: "claude" }, "r1", c);
  // zh-CN has no own entry: the base tag zh gives the skill.
  const zh = brief({ ...config, report: { ...config.report, language: "zh-CN" }, docSkills: { en: "asd-ste100", zh: "stc" } });
  assert.ok(zh.includes("Write every text field of the report in `zh-CN` (`report.language`)"), "report language");
  assert.ok(zh.includes("Load the `stc` skill by name before you write the report"), "the zh writing skill");
  assert.ok(!zh.includes("Load the `asd-ste100` skill by name before you write the report"), "not the skill of another language");
  // An exact tag wins over the base tag.
  assert.ok(brief({ ...config, report: { ...config.report, language: "zh-CN" }, docSkills: { zh: "stc", "zh-CN": "stc-cn" } }).includes("Load the `stc-cn` skill"));
  // No skill for the language: the brief names none.
  const none = brief({ ...config, report: { ...config.report, language: "ja" }, docSkills: { en: "asd-ste100" } });
  assert.ok(none.includes("in `ja` (`report.language`)"));
  assert.ok(!none.includes("skill by name before you write the report"));
  for (const part of [
    "The maintainer does not remember the work", "Context: what this follow-up tracks and why it matters", "Gap: the target or baseline, the current value", "Fix: the next step, who takes it, and what it changes",
    "never a bare number", "Explain each internal code", "The `reason` gives the gap and why it matters", "The `action` gives the concrete step and what it changes",
    "List only open work and work that changed since the last report", "Give an issue and its PR as one item", "The `label` says what the figure counts", "with its target or baseline",
    "Start it with three short sections in the report language: context, gap and fix", "`label` (48)", "`value` (40,",
  ]) assert.ok(zh.includes(part), part);
  assert.ok(!zh.includes("put the numbers in the parts, not in prose"), "the old compression rule is gone");
});

test("brief: missing lists only the reads the answer needed; a refused write is expected and a plan-mode run writes no plan file (#2424 AC-1, AC-2)", () => {
  const prompt = rolePrompt({ role: "follow-up", followUp: "fu-1", followUpRecord: { id: "fu-1", question: "q", reports: [] }, provider: "claude" }, "r1", config);
  for (const part of ["Put in it only a command or read that your answer needed", "Never put a write, an edit or a plan file in it", "A refused write or edit is expected: do not list it in `missing`", "If you run in plan mode, write no plan file: put the report in your final message"]) assert.ok(prompt.includes(part), part);
  assert.ok(!prompt.includes("every command or read that was refused"));
});

test("The follow-up brief uses the maintainer clock and permits a null next step", (t) => {
  const saved = process.env.TZ;
  t.after(() => {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  });
  process.env.TZ = "Asia/Shanghai";
  const now = Date.parse("2026-12-28T06:05:00Z");
  const prompt = rolePrompt({ role: "follow-up", followUp: "fu-1", now, provider: "claude" }, "r1", { ...config, report: { timeZone: "America/New_York" } });
  assert.match(prompt, /Maintainer time zone .*America\/New_York \(UTC-05:00\). Local time: 28\/12\/2026, 01:05/);
  assert.doesNotMatch(prompt, /Asia\/Shanghai/);
  assert.match(prompt, /every day and time in the report. Include the end time for each partial day/);
  assert.match(prompt, /null when the item has no next step\). Never use filler text/);
});

test("launcher: build gives a follow-up job the record, a default-branch checkout and the strict output schema", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fu-l-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = filesState(dir);
  const f = addFollowUp(state, { title: "T", question: "Q?" }, { by: "maintainer" });
  const seen = [];
  const launcher = createLauncher(config, dir, { state, snapshot: () => ({ repo: "acme/widgets", defaultBranch: "main", issues: [], prs: [] }), checkout: (...args) => (seen.push(args.at(-1)), "/tmp/co") });
  const built = launcher.build({ role: "follow-up", followUp: f.id }, { provider: "claude" }, { run: "r9", repo: "acme/widgets" });
  assert.deepEqual(seen, [{ branch: "main" }]);
  assert.equal(built.cwd, "/tmp/co");
  assert.match(built.prompt, /Question: Q\?/);
  assert.deepEqual(built.outputSchema.properties.items.items.properties.next.anyOf.map((s) => s.type), ["string", "null"]);
  assert.deepEqual(built.outputSchema.required, ["v", "run", "status", "summary", "needsYou", "items", "metrics", "missing", "changes", "action", "details"]);
  assert.deepEqual(built.outputSchema.properties.run.enum, ["r9"]);
  assert.deepEqual(built.outputSchema.properties.v.enum, [4]);
  assert.deepEqual(built.outputSchema.properties.details.anyOf.map((s) => s.type), ["string", "null"]);
  assert.equal(built.outputSchema.properties.details.anyOf[0].maxLength, 20000);
  assert.deepEqual(built.outputSchema.properties.missing.items.properties.source.enum, ["sandbox", "broker", "other"]);
  assert.equal(built.outputSchema.properties.missing.maxItems, 10);
  assert.equal(built.outputSchema.additionalProperties, false);
  assert.equal(built.outputSchema.properties.summary.maxLength, 100);
  // Strict mode: every object of the schema lists all its properties as required.
  const strict = (o) => { if (o && typeof o === "object") { if (o.type === "object") assert.deepEqual(Object.keys(o.properties).sort(), [...o.required].sort()); Object.values(o).forEach(strict); } };
  strict(built.outputSchema);
});

test("lost: a follow-up run whose agent is gone stores `unknown`: no stall card, no retry job", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const r = liveRuns(s)[0];
  s.mem.remove(r.run);
  for (let i = 0; i < 3; i++) { s.advance(31_000); await tick(s.engine); }
  assert.equal(runs.readRun(s.dir, r.run).state, "lost");
  const [rep] = getFollowUp(s.engine.state, f.id).reports;
  assert.equal(rep.status, "unknown");
  assert.match(rep.error, /was lost/);
  assert.equal(readQueueLen(s), 0, "no retry job");
  assert.deepEqual(filesState(s.dir).events.read({ kind: "decision" }), []);
});

test("slot: an ended run (a re-ask may follow) still holds the one follow-up slot and its id", async (t) => {
  const s = setup(t);
  const [a, b] = [add(s, "A"), add(s, "B")];
  await queueFollowUpReport(s.engine.state, a.id);
  await tick(s.engine);
  const first = liveRuns(s)[0];
  runs.transition(s.dir, first.run, "ended", {}, s.engine.now());
  assert.match((await queueFollowUpReport(s.engine.state, a.id)).why, /already live/);
  await queueFollowUpReport(s.engine.state, b.id);
  await tick(s.engine);
  assert.equal(liveRuns(s).length, 1, "no second run while the first awaits its re-ask");
  assert.equal(readQueueLen(s), 1);
  runs.transition(s.dir, first.run, "ended", {}, s.engine.now());
  runs.transition(s.dir, first.run, "suspended", {}, s.engine.now());
  await tick(s.engine);
  assert.equal(liveRuns(s).length, 1, "a suspended run holds the slot too");
});

test("retry: a retried or handed-off follow-up run keeps its follow-up id, so the new job is not dropped", async (t) => {
  const s = setup(t);
  const f = add(s);
  await queueFollowUpReport(s.engine.state, f.id);
  await tick(s.engine);
  const first = liveRuns(s)[0];
  s.mem.remove(first.run);
  for (let i = 0; i < 3; i++) { s.advance(31_000); await tick(s.engine); }
  const job = retryRun(s.dir, first.run, { by: "maintainer", now: s.engine.now() });
  assert.equal(job.followUp, f.id);
  await tick(s.engine);
  const second = liveRuns(s).find((r) => r.run !== first.run);
  assert.equal(second?.ref.followUp, f.id);
  const snap = stoppedSnapshot(second);
  assert.equal(snap.followUp, f.id);
  assert.equal(continuationJobFromStopped(snap).followUp, f.id);
});
