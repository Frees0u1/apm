// The engine tick against the in-memory backend: acceptance scenarios A2, A4, A5 and A7 (docs/architecture-v2/05).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { placeholderValues } from "../workflow/lib/agysettings.mjs";
import { compile } from "../workflow/lib/policy.mjs";
import { assertBackend, runLabels, runTitle, stateFromAgent, workspaceTitle } from "../workflow/lib/engine/backend.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { pause as pauseCmd, resume as resumeCmd } from "../workflow/lib/config/commands.mjs";
import { handOffRun, handoffTargets, requeueStoppedRuns } from "../workflow/lib/engine/control.mjs";
import { archiveAgents } from "../workflow/lib/engine/merge.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { attentionRuns } from "../workflow/lib/engine/cli.mjs";
import { lostRunsFromLedger } from "../workflow/lib/config/migrate.mjs";
import { quotaRejection } from "../workflow/lib/engine/recovery.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { PLAN, planItem } from "./plan-helper.mjs";
import { releaseLease } from "../workflow/lib/engine/lease.mjs";
import { endQuiesce, quiesced, quiescedTick, startQuiesce } from "../workflow/lib/engine/quiesce.mjs";
import { engineStateDirs, leaseFree, quiesceCommand, waitLeaseFree } from "../workflow/lib/quiesce-cli.mjs";
import { acquireLease, conflictEvents, engineStale, LEASE_MS, readHealth, readQueue, reask, reportMatches, tick, brokerPass } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs, GONE_GRACE_MS } from "../workflow/lib/engine/queue.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
const report = (r) => "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```\n";
const issue = (number, labels) => {
  const sz = labels.find((l) => /^Size:[SM]$/.test(l))?.split(":")[1];
  return { number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [planItem(sz ? { plan: { ...PLAN, size: sz } } : {})], complete: true };
};

// An open PR with no labels (no PendingReview rule applies): the target a queued job names.
const bare = (number, issueNo) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: "f".repeat(40), labels: [], comments: [], reviewItems: [], complete: true });
// The open decisions as [kind, target, option ids].
const stalledDecisions = (dir) => decisions.openDecisions(dir).map((d) => [d.kind, d.target, d.options.map((o) => o.id).join(",")]);
function setup(t, { launcher = true, issues = [], prs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const now = () => clock;
  const mem = memoryBackend();
  const built = [];
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, state: filesState(dir), config, repo: "acme/widgets", now, backends: { memory: mem },
    launcher: launcher ? { backend: "memory", build: (job, d, run) => (built.push({ job, d, run: run.run }), { prompt: `work on ${job.issue}`, cwd: "/tmp/wt", title: "Fix it" }) } : null,
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, built, advance: (ms) => (clock += ms), snapshot };
}

test("backend: the interface is checked; labels, title and agent status mapping", () => {
  assert.throws(() => assertBackend({ kind: "x", create() {} }), /lacks list, status, lastTurn, send, respondToPermission, archive/);
  assertBackend(memoryBackend());
  const r = { run: "r1", repo: "acme/widgets", role: "verifier", ref: { issue: 12, pr: 144 } };
  assert.deepEqual(runLabels(r), { "apm.repo": "acme/widgets", "apm.role": "verifier", "apm.run": "r1", "apm.issue": "12", "apm.pr": "144" });
  // `#<issue>/<role> <title>`: the flat agents list shows the issue, the role and the task.
  assert.equal(runTitle({ role: "planner", ref: { issue: 88 } }, "Fix X"), "#88/planner Fix X");
  assert.equal(runTitle(r, "Fix X"), "#12/verifier Fix X");
  assert.equal(runTitle({ ...r, role: "implementer", phase: "revise", attempt: 2 }, "Fix X"), "#12/implementer Fix X · revise · attempt 2");
  assert.equal(runTitle({ role: "implementer", ref: { issue: 88 }, attempt: 2 }, "Fix X"), "#88/implementer Fix X · attempt 2");
  assert.equal(runTitle({ role: "reviewer", ref: { issue: 88, pr: 90 }, review: { slot: 1 } }, "Fix X"), "#88/reviewer 2 Fix X");
  assert.equal(runTitle({ role: "verifier", ref: { pr: 198 } }, "Release"), "PR #198/verifier Release");
  assert.equal(runTitle({ role: "setup", ref: {} }, "ignored"), "setup");
  assert.equal(runTitle({ role: "setup" }), "setup");
  assert.equal(runTitle({ role: "planner", ref: { issue: 88 } }), "#88/planner");
  const long = runTitle({ role: "planner", ref: { issue: 88 } }, "x".repeat(200));
  assert.equal(long, `#88/planner ${"x".repeat(79)}…`);
  assert.equal(workspaceTitle({ issue: 12, pr: 30, title: "Add export" }), "#12 Add export");
  assert.equal(workspaceTitle({ pr: 198, title: "Release 0.7.0" }), "PR #198 Release 0.7.0");
  assert.equal(workspaceTitle(), "");
  assert.equal(stateFromAgent(null), "lost");
  assert.equal(stateFromAgent({ status: "running", pendingPermissions: 1 }), "waiting");
  assert.equal(stateFromAgent({ status: "idle", pendingPermissions: 0 }), "ended");
  assert.equal(stateFromAgent({ status: "initializing", pendingPermissions: 0 }), "running");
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

test("tick: the broker answers an agent's permission requests; a pending one waits for the maintainer (A6)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  // Inside the policy: approved on the backend; clearly forbidden: denied. Neither holds the run.
  mem.ask(run, bash("p1", "git status"));
  mem.ask(run, bash("p2", "gh pr merge 5 --squash"));
  advance(30_000);
  await tick(engine);
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["p1", "allow"], ["p2", "deny"]]);
  assert.equal(runs.readRun(dir, run).state, "running");
  // Anything else stays for the maintainer: the run waits, a permission signal is queued, nothing is answered.
  mem.ask(run, bash("p3", "npm pack left-pad version"));
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "waiting");
  assert.ok(signals.pendingSignals(dir).some((x) => x.key === `permission:${run}:p3`));
  advance(30_000);
  await tick(engine);
  assert.equal(mem.sent.filter((s) => s.permission).length, 2, "a request is decided once");
  assert.equal(runs.readRun(dir, run).state, "waiting");
  // The maintainer answers in Paseo: the agent lists no request and the run is running again.
  mem.answer(run, "p3");
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "running");
});

test("tick: ready work starts on a free slot, ends with a report, and routing starts the verifier (A2)", async (t) => {
  const { dir, mem, engine, built, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Backlog"])] });
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  assert.equal(t1.started.length, 1);
  const run = runs.readRun(dir, t1.started[0].run);
  assert.equal(run.state, "running");
  assert.equal(run.provider, "claude");
  assert.equal(run.backend.kind, "memory");
  assert.equal(built[0].job.issue, 12);
  const agent = mem.byRun(run.run);
  assert.equal(agent.labels["apm.issue"], "12");
  assert.equal(agent.spec.idempotencyKey, run.run);
  assert.equal(agent.spec.title, "#12/implementer Fix it");
  // The registry is the only record: the engine writes no agents.md.
  assert.equal(fs.existsSync(path.join(dir, "agents.md")), false);

  // A permission request: waiting, then running again.
  mem.ask(run.run);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run.run).state, "waiting");
  mem.answer(run.run);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run.run).state, "running");

  mem.finish(run.run, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  const done = runs.readRun(dir, run.run);
  assert.equal(done.state, "reported"); // no publisher in this engine: routed as reported
  assert.equal(done.result.status, "awaiting-approval");
  assert.equal(done.routed.next, "verify");
  const verifier = runs.listRuns(dir, { role: "verifier" })[0];
  assert.equal(verifier.state, "running");
  assert.deepEqual(verifier.ref, { issue: 12, pr: 30 });
  assert.equal(verifier.startedBy.cause, run.run);
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${run.run}:awaiting-approval`));
  // A routed run is not routed twice.
  advance(30_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "verifier" }).length, 1);
});

test("tick: capacity full means no ready signal; a freed slot announces the work once (A7, #138)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["Ready"]), issue(14, ["Working"])] });
  // A live implementer run on issue 14 takes the one implementer slot.
  const busy = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 14, role: "implementer", run: "i14" }, engine.now()), engine.now());
  runs.transition(dir, busy.run, "starting", {}, engine.now());
  const t1 = await tick(engine);
  assert.equal(t1.admitted.length, 0);
  assert.match(t1.refused[0].reasons.join(), /capacity: 1 of 1 implementer/);
  assert.equal(signals.pendingSignals(dir).filter((s) => s.kind === "ready").length, 0);
  // The run ends (cancelled): the slot is free, one ready signal; a second tick does not repeat it.
  runs.transition(dir, busy.run, "cancelled", { routed: { at: new Date(engine.now()).toISOString(), next: "none" } }, engine.now());
  engine.github = { refresh: () => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", issues: [issue(12, ["Ready"]), issue(14, ["PendingReview"])], prs: [] }) };
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.signals, ["ready:implementer:issue-12"]);
  advance(30_000);
  assert.deepEqual((await tick(engine)).signals, []);
  assert.equal(runs.listRuns(dir).length, 1); // no launcher: nothing started (only issue 14's run)
});

test("tick: a dead implementer session stalls the issue; the maintainer's retry replaces it on the same model (A4, v3 section 5)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  assert.equal(implementers.readBinding(filesState(dir), 12).agent.agentId, mem.byRun(first).handle.agentId);
  mem.remove(first);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, first).state, "lost");
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:lost`));
  // The turn is sent again, but the bound session is gone: no replacement by itself, the issue stalls.
  const waiting = t2.started.find((x) => x.job.role === "implementer");
  assert.equal(runs.readRun(dir, waiting.run).state, "cancelled");
  assert.equal(mem.agents.size, 1, "no new agent");
  assert.match(implementers.readBinding(filesState(dir), 12).stall.reason, /cannot take the next turn/);
  assert.equal(readStalls(filesState(dir))[0].sessionGone, true);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-12", "retry,fresh,hold,drop,close"]]);
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.options.find((o) => o.id === "retry").maintainerOnly, true);
  decisions.decide(dir, d.id, "retry", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  // The maintainer's retry: the same turn goes to a replacement on the same model; with no conversation to fork it reads GitHub.
  const second = runs.readRun(dir, t3.started.find((x) => x.job.role === "implementer").run);
  assert.equal(second.provider, "claude");
  assert.equal(second.state, "running");
  assert.ok(readEvents(dir, { run: second.run }).some((e) => e.kind === "run.handoff" && e.context === "github"));
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.agent.agentId, mem.byRun(second.run).handle.agentId);
  assert.equal(b.turn.run, second.run);
  assert.ok(b.turn.events.some((e) => e.key === `start:${first}`), "the lost turn's events are sent again");
  assert.equal(b.stall, null);
});

test("a stalled card on an issue offers a maintainer-only close; a maintainer's answer records work close, an agent's is refused (#1107 AC-4)", async (t) => {
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.remove(first);
  advance(30_000);
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.options.find((o) => o.id === "close").maintainerOnly, true);
  assert.throws(() => decisions.decide(dir, d.id, "close", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, d.id, "close", { by: "alice", note: "no longer needed" });
  await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "close");
  assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue, w.by, w.reason]), [["close", 12, "alice", "no longer needed"]]);
});

test("tick: a worker that ends without a report is re-asked twice, then no_report (A5)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  for (let i = 1; i <= 2; i++) {
    mem.finish(run, "I am done, no block here.");
    advance(30_000);
    await tick(engine);
    assert.equal(runs.readRun(dir, run).state, "running");
    assert.equal(runs.readRun(dir, run).delivery.asks, i);
  }
  assert.deepEqual(mem.sent.map((s) => s.text), [reask(run), reask(run)]);
  mem.finish(run, "Still nothing.");
  advance(30_000);
  await tick(engine);
  const r = runs.readRun(dir, run);
  assert.equal(r.state, "no_report");
  assert.deepEqual(r.delivery.checked, ["last message", path.join("/tmp/wt", ".apm", "outbox", run, "report.md")]);
  // The stall now names the run, so the run's note only points at the stall's decision (the reason sits on the stall).
  assert.match(r.note, /^stalled: decision d-\d+$/);
  // An implementer without a report never gets a new agent or a decision: its issue stalls, its session stays bound.
  assert.equal(r.routed.next, "stall");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.match(b.stall.reason, /no report from the implementer session after 2 re-asks/);
  // What the turns left behind, to tell a provider failure from a task failure: how long each ran, the last message.
  assert.deepEqual(r.delivery.evidence.map((e) => e.text), ["I am done, no block here.", "I am done, no block here.", "Still nothing."]);
  assert.ok(r.delivery.evidence.every((e) => Number.isInteger(e.seconds)));
  assert.match(b.stall.reason, /; its turns ended \d+ s, \d+ s, \d+ s after their message; last message: “Still nothing\.”/);
  assert.equal(b.turn, null);
  assert.equal(b.agent.agentId, mem.byRun(run).handle.agentId);
  assert.equal(mem.list({ labels: { "apm.role": "implementer" } }).length, 1, "no second implementer agent");
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 0);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-12", "retry,fresh,hold,drop,close"]], "the stall's decision, never a new-agent approval");
});

test("tick: a job refused for capacity waits in the queue and starts when a slot frees", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [], prs: [bare(109, 9)] });
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 3 } } };
  // Three verifiers' worth of PRs fill the verifier slots (default 3), then a fourth implementer report asks for one.
  const mk = (n) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: n, pr: 100 + n, role: "verifier", run: `v${n}` }, engine.now()), engine.now());
    runs.transition(dir, r.run, "starting", {}, engine.now());
    runs.transition(dir, r.run, "running", { backend: mem.create({ labels: runLabels(r), idempotencyKey: r.run }) }, engine.now());
  };
  [1, 2, 3].forEach(mk);
  const impl = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 9, role: "implementer", run: "i9" }, engine.now()), engine.now());
  runs.transition(dir, "i9", "starting", {}, engine.now());
  runs.transition(dir, "i9", "running", { backend: mem.create({ labels: runLabels(impl), idempotencyKey: "i9" }) }, engine.now());
  mem.finish("i9", report({ role: "implementer", issue: 9, pr: 109, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  const t1 = await tick(engine);
  assert.match(t1.refused.find((r) => r.job.role === "verifier").reasons.join(), /capacity: 3 of 3 verifier/);
  assert.equal(readQueue(dir).length, 1);
  mem.finish("v1", report({ role: "verifier", issue: null, pr: 101, status: "pass", next: "maintainer", head: "a".repeat(40) }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.ok(t2.started.some((s) => s.job.pr === 109 && s.job.role === "verifier"));
  assert.equal(readQueue(dir).length, 0);
});

test("tick: health goes to engine.json; a failing step is recorded and the others still run", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.github = { refresh: () => { throw new Error("GitHub is down"); } };
  const r = await tick(engine);
  assert.deepEqual(r.errors.map((e) => e.step), ["snapshot"]);
  assert.equal(r.snapshot, null);
  const h = readHealth(dir);
  assert.match(h.error, /snapshot: GitHub is down/);
  assert.equal(h.lastTick, new Date(engine.now()).toISOString());
  assert.equal(engineStale(h, engine.now() + 60_000), false);
  assert.equal(engineStale(h, engine.now() + 91_000), true);
  assert.equal(engineStale(null), true);
});

test("tick: a queued job refused only for a pause with an end time is stored selfClearing; a pause without one is not (#543)", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [bare(30, 12)] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30 }], engine.now());
  const until = new Date(engine.now() + 3_600_000).toISOString();
  const timed = store.addRuntime({ kind: "pause", reason: "release day", by: "alice", until });
  await tick(engine);
  assert.deepEqual(readQueue(dir).map((q) => q.selfClearing), [true]);
  store.removeRuntime(timed.id, { by: "alice" });
  store.addRuntime({ kind: "pause", reason: "release day", by: "alice" });
  advance(30_000);
  await tick(engine);
  assert.deepEqual(readQueue(dir).map((q) => q.selfClearing), [false]);
});

test("tick: without a launcher, a queued job admitted after a refusal keeps no stale refusal (#543)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["PendingReview"])], prs: [bare(30, 12)] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30 }], engine.now());
  const timed = store.addRuntime({ kind: "pause", reason: "release day", by: "alice", until: new Date(engine.now() + 3_600_000).toISOString() });
  await tick(engine);
  assert.deepEqual(readQueue(dir).map((q) => [q.reasons.length > 0, q.selfClearing]), [[true, true]]);
  store.removeRuntime(timed.id, { by: "alice" });
  advance(30_000);
  await tick(engine);
  const left = readQueue(dir);
  assert.ok(left.length === 0 || left.every((q) => q.reasons.length === 0 && q.selfClearing === false), "admitted: the old refusal is gone");
});

test("tick: a runtime pause, hold or deferral keeps ready work from starting; lifting it starts the work", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
  const pause = store.addRuntime({ kind: "pause", reason: "release day", by: "alice" });
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0);
  assert.match(t1.refused[0].reasons.join(), /paused: release day/);
  store.removeRuntime(pause.id, { by: "alice" });
  const defer = store.addRuntime({ kind: "defer", issue: 12, reason: "no size", by: "alice" });
  advance(30_000);
  assert.match((await tick(engine)).refused[0].reasons.join(), /deferred: #12/);
  store.removeRuntime(defer.id, { by: "alice" });
  // v1 files are never read.
  fs.writeFileSync(path.join(dir, "PAUSED_DISPATCH"), "x");
  fs.writeFileSync(path.join(dir, "deferred.txt"), "12\n");
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 1);
});

test("tick: an implementer launch whose create() throws is retried on the same turn, then stalls (never silent)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  mem.create = () => {
    throw new Error("boom");
  };
  const t1 = await tick(engine);
  const first = t1.started[0].run;
  assert.equal(runs.readRun(dir, first).state, "failed");
  assert.deepEqual(attentionRuns(runs.listRuns(dir)).map((r) => r.run), [first]);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(runs.readRun(dir, first).routed.next, "retry");
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `run:${first}:failed`));
  assert.equal(t2.started.length, 1, "the turn is sent again");
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 1);
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 0);
  assert.match(implementers.readBinding(filesState(dir), 12).stall.reason, /could not be recovered 3 times in a row \(failed to start \(start failed: boom\)\)/);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-12", "retry,hold,drop,close"]]);
  assert.deepEqual(attentionRuns(runs.listRuns(dir)), []);
});

test("collect: a report naming another run, issue or PR does not mark this run reported", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  mem.finish(run, report({ role: "implementer", issue: 12, pr: 30, run: "someone-else", status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "running"); // re-asked
  assert.match(runs.readRun(dir, run).delivery.lastError, /names another run \(someone-else\)/);
  assert.equal(reportMatches({ role: "implementer", issue: 13 }, { role: "implementer", run: "r", ref: { issue: 12 } }), false);
  assert.equal(reportMatches({ role: "verifier", pr: 31 }, { role: "verifier", run: "r", ref: { issue: 12, pr: 30 } }), false);
  assert.equal(reportMatches({ role: "verifier", pr: 30, run: "r" }, { role: "verifier", run: "r", ref: { issue: 12, pr: 30 } }), true);
});

test("fill: without a launcher an admitted queued job stays queued until a run for it exists", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, prs: [bare(30, 12)] });
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30, cause: "x" }], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.signals, ["ready:verifier:pr-30"]);
  assert.equal(readQueue(dir).length, 1);
  advance(30_000);
  await tick(engine);
  assert.equal(readQueue(dir).length, 1);
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", run: "v1" }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", {}, engine.now());
  advance(30_000);
  await tick(engine);
  assert.equal(readQueue(dir).length, 0);
});

test("tick: one engine at a time (the lease); a dead holder's lease is taken over", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  const now = engine.now();
  const held = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(held.ok, true);
  assert.equal(acquireLease(dir, { now, host: "h1", pid: 222, alive: () => true }).ok, false);
  const r = await tick({ ...engine, host: "h2" });
  assert.equal(r.skipped, "lease");
  assert.equal(acquireLease(dir, { now, host: "h1", pid: 222, alive: () => false }).ok, true);
  assert.equal(acquireLease(dir, { now: now + LEASE_MS + 1, host: "h3", pid: 1, alive: () => true }).ok, true);
});

test("tick: an approval starts no agent (the engine merges), feedback revises the PR, a reply resumes a Blocked issue; one job per signal", async (t) => {
  const HEAD = "a".repeat(40);
  const marker = (at, m) => ({ at, body: `<!-- apm:${m} -->\n[claude] ready`, login: "alice", bot: false });
  const pr = (number, issueNo, items) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: HEAD, labels: [{ name: "PendingReview" }], comments: items, reviewItems: [], headAt: "2026-12-06T08:00:00Z", complete: true });
  const blocked = { ...issue(14, ["Blocked"]), items: [marker("2026-12-06T08:00:00Z", "needs-user"), { at: "2026-12-06T09:00:00Z", body: "Use option A.", login: "alice", bot: false }] };
  const prs = [
    { ...pr(30, 12, [marker("2026-12-06T08:00:00Z", "awaiting-approval")]), reviewItems: [{ at: "2026-12-06T09:00:00Z", body: "", login: "alice", bot: false, approved: true, commit: HEAD }] },
    pr(31, 13, [marker("2026-12-06T08:00:00Z", "awaiting-approval"), { at: "2026-12-06T09:00:00Z", body: "Rename the button.", login: "alice", bot: false }]),
    pr(32, 15, [marker("2026-12-06T08:00:00Z", "awaiting-approval"), { at: "2026-12-06T09:00:00Z", body: "/reject", login: "alice", bot: false }]),
  ];
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingReview"]), issue(13, ["PendingReview"]), blocked, issue(15, ["PendingReview"])], prs });
  engine.gh = { defaultBranch: () => "main", labeler: () => null };
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 5 } } };
  const t1 = await tick(engine);
  assert.deepEqual(t1.signalJobs, [
    { role: "implementer", phase: "revise", issue: 13, pr: 31 },
    { role: "planner", phase: "plan", issue: 14, pr: null }, // no implementer was ever bound: the reply re-plans it
  ]);
  const started = t1.started.map((s) => [s.job.role, s.job.phase ?? null, s.job.pr ?? s.job.issue]);
  assert.ok(!started.some(([role, , n]) => role !== "verifier" && n === 30), JSON.stringify(started));
  // PR 31 has no implementer APM started: its feedback waits behind a hand-back card instead of starting an agent.
  assert.ok(!started.some(([role]) => role === "implementer"), JSON.stringify(started));
  assert.deepEqual(decisions.openDecisions(dir).filter((d) => d.context?.role === "handback").map((d) => d.target), ["issue-13"]);
  // The signals still show on the next tick, but their runs took them: nothing new starts for them.
  for (const s of t1.started) mem.finish(s.run, "still working");
  advance(30_000);
  const t2 = await tick(engine);
  // The feedback of PR 31 still waits behind its card (one card, the same event key): no second event, no agent.
  assert.deepEqual(t2.signalJobs.map((j) => j.pr), [31]);
  assert.equal(decisions.openDecisions(dir).filter((d) => d.context?.role === "handback").length, 1);
  assert.ok(runs.listRuns(dir).every((r) => r.ref?.pr !== 30 || r.role === "verifier"));
});

test("tick: queued jobs of closed work start nothing and are dropped; a PR role queued by issue finds its open PR (A12)", async (t) => {
  const openPr = { number: 70, title: "PR 70", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-7", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, engine, built, advance } = setup(t, { issues: [issue(7, ["Working"])], prs: [openPr] });
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 3 } } };
  enqueueJobs(dir, [
    { role: "implementer", issue: 64, phase: "implement", continuation: true },
    { role: "verifier", issue: 43, continuation: true },
    { role: "verifier", issue: 7, continuation: true },
  ], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  // Only the open work starts: issue 7's verifier on its PR (the PendingReview rule then has nothing to add).
  assert.deepEqual(t1.started.map((s) => [s.job.role, s.job.pr]).sort(), [["verifier", 70]]);
  assert.ok(built.every((b) => b.job.issue === 7));
  assert.deepEqual(readQueue(dir).map((q) => q.reasons[0].split(" (")[0]).sort(), ["#43 has no open PR", "#64 is not open"]);
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started, []);
  assert.deepEqual(t2.dropped.map((d) => d.reason).sort(), ["#43 has no open PR", "#64 is not open"]);
  assert.deepEqual(readQueue(dir), []);
});

test("tick: a v1 ledger line for closed work rebuilds a lost run through lostRunsFromLedger and starts nothing (A12)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [] });
  fs.writeFileSync(path.join(dir, "agents.md"), `#64 implementer running -> report · since 2026-12-06T09:00:00Z · id:abcdef12 · provider:claude · run:r64\n`);
  const lost = lostRunsFromLedger(dir, { repo: "acme/widgets", now: engine.now() });
  assert.equal(lost.length, 1);
  assert.equal(lost[0].run, "r64");
  assert.equal(lost[0].state, "lost");
  assert.equal(lost[0].role, "implementer");
  assert.equal(lost[0].ref.issue, 64);
  // Create the run records the way applyMigration does.
  for (const r of lost) if (!runs.readRun(dir, r.run)) runs.createRun(dir, r, engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.started, [], "closed work from the ledger starts nothing");
  assert.equal(mem.agents.size, 0);
  assert.equal(runs.readRun(dir, "r64").state, "lost");
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started, [], "still nothing after the gone grace");
  assert.equal(mem.agents.size, 0);
  assert.equal(runs.readRun(dir, "r64").state, "lost");
});

test("tick: work the supervisor queues with apm-flow start goes before other ready work (A11, a rule such as Size:S first)", async (t) => {
  // Issue 20 (Size:M) comes first in pick order; the supervisor applies "Size:S first" by queueing issue 21 (Size:S).
  const { dir, engine } = setup(t, { issues: [issue(20, ["Ready", "Size:M"]), issue(21, ["Ready", "Size:S"])] });
  enqueueJobs(dir, [{ role: "implementer", issue: 21, phase: "implement", cause: "rule" }], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.issue), [21]);
  assert.match(t1.refused.find((r) => r.job.issue === 20).reasons.join(), /capacity/);
});

test("tick: a Working issue without a run takes no slot; it is adopted as a lost run that stalls, never retried by itself (A12)", async (t) => {
  const { dir, engine, advance } = setup(t, { launcher: false, issues: [issue(12, ["Ready"]), issue(88, ["Working"])], prs: [] });
  const t1 = await tick(engine);
  assert.deepEqual(t1.orphans.map((o) => o.issue), [88]);
  assert.deepEqual(t1.signals.filter((s) => s.startsWith("ready:")), ["ready:implementer:issue-12"]);
  const orphan = runs.listRuns(dir, { issue: 88 })[0];
  assert.equal(orphan.state, "lost");
  assert.equal(orphan.startedBy.kind, "orphan");
  assert.equal(orphan.routed.next, "stall");
  const open = decisions.openDecisions(dir);
  assert.deepEqual(stalledDecisions(dir), [["stalled", "issue-88", "retry,hold,drop,close"]]);
  assert.match(open[0].question, /The work stopped: it is Working on GitHub, but no agent works on it/);
  assert.match(runs.readRun(dir, orphan.run).note, new RegExp(`^stalled: decision ${open[0].id}$`), "the run note only points at the decision");
  // Adopted once: later ticks add no run and no decision.
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.orphans, []);
  assert.equal(runs.listRuns(dir, { issue: 88 }).length, 1);
  assert.equal(decisions.openDecisions(dir).length, 1);
  // Starting the orphan's implementer creates an agent: the maintainer's answer, not the supervisor's.
  assert.throws(() => decisions.decide(dir, open[0].id, "retry", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, open[0].id, "retry", { by: "alice" });
  advance(30_000);
  await tick(engine);
  assert.equal(decisions.readDecision(dir, open[0].id).status, "applied");
  assert.deepEqual(readStalls(filesState(dir)), []);
  assert.equal(implementers.readBinding(filesState(dir), 88).inbox[0].key, `decision:${open[0].id}`);
});

test("closed work: a live verifier on a merged PR is stopped after the grace, releasing its workspace (live acceptance)", async () => {
  const { stopClosedWork } = await import("../workflow/lib/engine/work-stops.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gone-"));
  let clock = Date.parse("2026-12-06T14:44:00Z");
  const archived = [];
  const archivedWorkspaces = [];
  const engine = {
    dir, state: filesState(dir),
    repo: "acme/widgets",
    config,
    now: () => clock,
    backends: {
      memory: {
        archive: async (h) => archived.push(h.agentId),
        archiveWorkspace: async (id) => archivedWorkspaces.push(id),
      },
    },
  };
  const mk = (role, ref, agentId, workspaceId = null) => {
    const r = runs.newRun({ repo: "acme/widgets", ...ref, role, phase: runs.ROLE_PHASE[role], startedBy: { kind: "engine" } }, clock);
    r.state = "running";
    r.backend = { kind: "memory", agentId, ...(workspaceId ? { workspaceId } : {}) };
    runs.createRun(dir, r, clock);
    return r.run;
  };
  const verifier = mk("verifier", { issue: 183, pr: 186 }, "v1", "ws-183");
  const live = mk("implementer", { issue: 7, pr: null }, "i1", "ws-7");
  const snap = (at) => ({ at: new Date(at).toISOString(), issues: [issue(7, ["Working"])], prs: [] });
  assert.deepEqual(await stopClosedWork(engine, snap(clock), runs.listRuns(dir)), []);
  assert.ok(runs.readRun(dir, verifier).goneAt);
  clock += GONE_GRACE_MS;
  const out = await stopClosedWork(engine, snap(clock), runs.listRuns(dir));
  assert.deepEqual(out.map((x) => x.run), [verifier]);
  assert.equal(runs.readRun(dir, verifier).state, "cancelled");
  assert.match(runs.readRun(dir, verifier).note, /PR #186 is not open/);
  assert.deepEqual(archived, ["v1"]);
  assert.deepEqual(archivedWorkspaces, ["ws-183"]);
  assert.equal(runs.readRun(dir, live).state, "running");
});

test("closed work: GitHub saying closed stops a run and retires a binding at once; open or a failed read keeps the grace", async () => {
  const { stopClosedWork } = await import("../workflow/lib/engine/work-stops.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gone-"));
  const clock = Date.parse("2026-12-06T14:44:00Z");
  const answers = new Map();
  const asked = [];
  const engine = {
    dir, state: filesState(dir), repo: "acme/widgets", config, now: () => clock,
    gh: { json: (...args) => { const n = Number(args[1].split("/").at(-1)); asked.push(n); const a = answers.get(n); if (a instanceof Error) throw a; return a && { number: n, repository_url: "https://api.github.com/repos/Acme/Widgets", ...a }; } },
  };
  const mk = (pr) => {
    const r = runs.newRun({ repo: "acme/widgets", issue: pr, pr, role: "verifier", phase: runs.ROLE_PHASE.verifier, startedBy: { kind: "engine" } }, clock);
    r.state = "running";
    runs.createRun(dir, r, clock);
    return r.run;
  };
  const closed = mk(11), open = mk(12), failed = mk(13), moved = mk(14);
  answers.set(14, { state: "open", repository_url: "https://api.github.com/repos/acme/elsewhere" }); // transferred: redirect answer
  answers.set(11, { state: "closed" });
  answers.set(12, { state: "open" });
  answers.set(13, new Error("HTTP 502"));
  const snap = { at: new Date(clock).toISOString(), issues: [], prs: [] };
  const out = await stopClosedWork(engine, snap, runs.listRuns(dir));
  assert.deepEqual(out.map((x) => x.run), [closed]);
  assert.equal(runs.readRun(dir, closed).state, "cancelled");
  assert.equal(runs.readRun(dir, open).state, "running");
  assert.equal(runs.readRun(dir, open).goneAt ?? null, null);
  assert.equal(runs.readRun(dir, failed).state, "running");
  assert.ok(runs.readRun(dir, failed).goneAt); // a failed read falls back to the grace
  assert.ok(runs.readRun(dir, moved).goneAt); // an answer about another repository is no answer: the grace applies
});

test("fill: a job queued before the snapshot whose PR has merged waits, then is dropped, and never starts (live acceptance)", async (t) => {
  const { dir, engine, built, advance } = setup(t, { prs: [] });
  // The engine queued a verifier for release PR 198; the PR merged before the verifier started.
  enqueueJobs(dir, [{ role: "verifier", issue: null, pr: 198, cause: "pending-review" }], engine.now());
  advance(30_000);
  await tick(engine);
  assert.equal(built.length, 0);
  assert.equal(readQueue(dir).length, 1);
  advance(GONE_GRACE_MS);
  const t2 = await tick(engine);
  assert.equal(built.length, 0);
  assert.deepEqual(t2.dropped.map((d) => d.job.pr), [198]);
  assert.equal(readQueue(dir).length, 0);
});

test("tick: drain (graceful off) lets live implementer and verifier finish and report, but starts nothing routed (#199)", async (t) => {
  const openPr = { number: 50, title: "PR 50", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-11", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(10, ["Ready"]), issue(11, ["PendingReview"]), issue(12, ["Ready"])], prs: [openPr] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-drain-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // Start implementer (issue 10) and verifier (PR 50).
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  const imp = t1.started.find((s) => s.job.role === "implementer").run;
  const ver = t1.started.find((s) => s.job.role === "verifier").run;

  // Graceful off (drain).
  const p = pauseCmd(store, { by: "alice", reason: "before release" });
  assert.equal(p.entry.drain, true);

  // Both finish with reports that normally route to verifier and revise.
  mem.finish(imp, report({ role: "implementer", issue: 10, pr: 51, status: "awaiting-approval", next: "verify", run: imp }));
  mem.finish(ver, report({ role: "verifier", issue: 11, pr: 50, status: "fail", next: "implementer", head: "a".repeat(40), run: ver }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(runs.readRun(dir, imp).state, "reported");
  assert.equal(runs.readRun(dir, ver).state, "reported");
  assert.equal(t2.routed.length, 2);
  // Nothing starts while draining/off — neither issue 12 nor the routed verifier/revise jobs.
  assert.deepEqual(t2.started, []);
  // Routed work is preserved for when the engine resumes: the verifier in the queue, the revise in issue 11's inbox.
  const qRoles = readQueue(dir).map((q) => `${q.job.role}:${q.job.pr}`).sort();
  assert.deepEqual(qRoles, ["verifier:51"]);
  assert.deepEqual(implementers.readBinding(filesState(dir), 11).inbox.map((e) => [e.kind, e.source, e.head]), [["revise", "verifier", "a".repeat(40)]]);
  // Engine signal notifies the supervisor.
  assert.ok(signals.pendingSignals(dir).some((s) => s.key === `engine:pause:${p.entry.id}` && /never resume without the maintainer/.test(s.text)));
});

test("tick: run, permission and merged signals nobody acks expire; a waiting permission stays", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [], prs: [] });
  const DAY = 24 * 60 * 60 * 1000;
  const t0 = engine.now();
  const active = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 14, role: "implementer", run: "act1" }, t0), t0);
  runs.updateRun(dir, active.run, { permissions: { reqA: "pending", reqB: "allowed" } }, t0);
  const done = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 15, role: "implementer", run: "done1" }, t0), t0);
  runs.transition(dir, done.run, "cancelled", {}, t0);
  const q = (key, kind, at = t0) => signals.enqueue(dir, { key, kind, text: key }, at);
  q("run:done1:recorded", "run");
  q("run:act1:waiting", "run");
  q("run:gone1:lost", "run");
  q("permission:act1:reqA", "permission");
  q("permission:act1:reqB", "permission");
  q("merged:77", "merged", t0 - 2 * DAY);
  q("merged:78", "merged");
  advance(1000);
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  assert.deepEqual(signals.allSignals(dir).map((s) => s.key).sort(), ["merged:78", "permission:act1:reqA", "run:act1:waiting"]);
});

test("tick: the pause signal outlives the age limit while the pause lasts", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [], prs: [] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-pause-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  engine.store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  const p = pauseCmd(engine.store, { by: "alice", reason: "x" });
  await tick(engine);
  advance(3 * 24 * 60 * 60 * 1000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.ok(signals.allSignals(dir).some((s) => s.key === `engine:pause:${p.entry.id}`));
});

test("tick: a verifier fail on a PR outside the branch scheme is never turned into an implementer job or a binding", async (t) => {
  const approved = { login: "alice", approved: true, changes: false, commit: "a".repeat(40), at: "2026-12-06T09:50:00Z", body: "", bot: false };
  const outside = { number: 523, title: "PR 523", isDraft: false, author: { login: "alice" }, headRefName: "fix/relay-say", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [], closes: [518], comments: [], reviewItems: [approved], complete: true };
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(518, ["Backlog"])], prs: [outside] });
  const t1 = await tick(engine);
  const started = t1.started.find((s) => s.job.role === "verifier");
  assert.equal(started?.job.pr, 523, "the closing reference gives the approved outside PR a verifier");
  assert.equal(started.job.issue, null, "the verifier job carries no issue: nothing is bound");
  mem.finish(started.run, report({ role: "verifier", issue: null, pr: 523, status: "fail", next: "implementer", head: "a".repeat(40), run: started.run }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.deepEqual(readQueue(dir).filter((q) => q.job.role === "implementer"), []);
  assert.deepEqual(implementers.listBindings(filesState(dir)), []);
});

test("tick: hard off stops and archives live implementer and verifier within one tick, and resume continues both (#199)", async (t) => {
  const openPr = { number: 50, title: "PR 50", isDraft: false, author: { login: "bot" }, headRefName: "agent/issue-11", baseRefName: "main", isCrossRepository: false, headRefOid: "a".repeat(40), labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true };
  const { dir, mem, engine, built, advance } = setup(t, { issues: [issue(10, ["Ready"]), issue(11, ["PendingReview"])], prs: [openPr] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-hardoff-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // Start implementer (issue 10) and verifier (PR 50).
  const t1 = await tick(engine);
  assert.deepEqual(t1.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  const [r1, r2] = t1.started.map((s) => s.run);

  // Hard off (`pause --now`).
  const p = pauseCmd(store, { by: "alice", reason: "release freeze", now: true });
  assert.equal(p.entry.hard, true);
  assert.equal(p.entry.drain, false);

  // Within one tick: both are cancelled with "stopped by alice: hard off", archived on the backend, and recorded on the pause entry.
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(t2.hardStopped.length, 2);
  assert.deepEqual(t2.started, []);
  for (const id of [r1, r2]) {
    const r = runs.readRun(dir, id);
    assert.equal(r.state, "cancelled");
    assert.equal(r.note, "stopped by alice: hard off");
    assert.equal(mem.byRun(id).archived, true);
  }
  const activeAgents = (await mem.list({ labels: { "apm.repo": "acme/widgets" } })).filter((a) => !a.archived);
  assert.equal(activeAgents.length, 0);

  const savedPause = store.runtime({ kind: "pause" }).find((e) => e.id === p.entry.id);
  assert.equal(savedPause.stopped.length, 2);

  // Resume: requeues both as continuations (`continuation: true`), and the next tick starts both.
  const resumed = resumeCmd(store, { by: "alice" });
  const stopped = resumed.removed.flatMap((e) => e.stopped || []);
  const { queued } = requeueStoppedRuns(dir, stopped, { by: "alice", now: engine.now() });
  assert.equal(queued.length, 2);
  assert.ok(queued.every((j) => j.continuation === true && j.attempt === 2 && j.handoffFrom?.agentId));

  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.errors, []);
  assert.deepEqual(t3.started.map((s) => s.job.role).sort(), ["implementer", "verifier"]);
  // The verifier continues as a continuation of PR 50; issue 10's stopped turn goes to its bound implementer's inbox and
  // its next turn replaces the archived session on the same model, carrying the old conversation.
  const continued = built.slice(2);
  const ver = continued.find((b) => b.job.role === "verifier");
  assert.equal(ver.job.continuation, true);
  assert.equal(ver.job.pr, 50);
  const imp = continued.find((b) => b.job.role === "implementer");
  assert.equal(imp.job.issue, 10);
  assert.equal(imp.job.turn.kind, "implement");
  const next = t3.started.find((s) => s.job.role === "implementer").run;
  assert.ok(readEvents(dir, { run: next }).some((e) => e.kind === "run.handoff" && e.context === "fork" && e.from === t1.started.find((s) => s.job.role === "implementer").run));
  assert.equal(implementers.readBinding(filesState(dir), 10).agent.agentId, mem.byRun(next).handle.agentId);
});

test("tick: hard-off stopped snapshots survive plain pause, expiry, and preserve hand-queued provider jobs (#199)", async (t) => {
  const { dir, engine, advance } = setup(t, { issues: [issue(10, ["Ready"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-hardoff-edge-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;

  // pause --now rejects --for / --until.
  assert.throws(() => pauseCmd(store, { by: "alice", now: true, for: "1h" }), /cannot be combined with --for or --until/);

  // Start implementer (issue 10), hard off, stop within one tick.
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 1);
  const p1 = pauseCmd(store, { by: "alice", now: true });
  advance(30_000);
  await tick(engine);
  assert.equal(store.runtime({ kind: "pause" }).find((e) => e.id === p1.entry.id).stopped.length, 1);

  // Plain pause after hard off preserves the stopped snapshots.
  const p2 = pauseCmd(store, { by: "alice", reason: "switch to drain" });
  assert.equal(p2.entry.drain, true);
  assert.equal(p2.entry.stopped.length, 1);

  // Hand-queued job with explicit provider is preserved by requeueStoppedRuns.
  const customJob = { role: "implementer", issue: 10, pr: null, phase: "implement", attempt: 1, provider: "codex" };
  enqueueJobs(dir, [customJob], engine.now());
  requeueStoppedRuns(dir, p2.entry.stopped, { by: "alice", now: engine.now() });
  const q = readQueue(dir);
  assert.equal(q.length, 1);
  assert.equal(q[0].job.provider, "codex");

  // If a pause with stopped runs expires (e.g. via extendRuntime), the next tick requeues them before dropping it.
  store.extendRuntime(p2.entry.id, new Date(engine.now() + 60_000).toISOString(), { by: "alice" });
  advance(120_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
});

test("tick: Backlog promotion promotes best eligible issue when Ready is empty, records event, and starts it next tick", async (t) => {
  const bIssue = (number, labels, { type = "Bug", body = "", login = "alice" } = {}) => ({
    number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })),
    type: type ? { name: type } : null, user: { login, type: "User" }, items: [planItem()], complete: true,
  });
  // Live-check scenario (issues 152 and 154): issue 154 depends on issue 152; issue 155 is Size:L (planner, skipped); issue 156 is lower priority.
  const issues = [
    bIssue(154, ["Backlog", "Priority:P0", "Size:S"], { body: "Depends on #152" }),
    bIssue(152, ["Backlog", "Priority:P1", "Size:S"]),
    bIssue(155, ["Backlog", "Priority:P0", "Size:L"]),
    bIssue(156, ["Backlog", "Priority:P2", "Size:S"]),
  ];
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues });
  engine.config = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 2 }, backlog: { ...config.dispatch.backlog, maxPerRun: 1 } } };
  const calls = [];
  engine.gh = {
    setState: (n, _states, to) => {
      calls.push(["state", n, to]);
      const target = snapshot.issues.find((x) => x.number === n);
      if (target) target.labels = [...target.labels.filter((l) => l.name !== "Backlog"), { name: to }];
    },
    comment: (n, body) => calls.push(["comment", n, body]),
    labeler: () => null,
  };

  // Tick 1: Ready empty, maxPerRun: 1 -> promotes issue 152 only (issue 154 depends on issue 152, issue 155 is Size:L).
  const t1 = await tick(engine);
  assert.deepEqual(t1.promoted.map((p) => p.issue), [152]);
  assert.deepEqual(calls, [
    ["state", 152, "Ready"],
    ["comment", 152, "<!-- apm:promoted -->\n[apm] Picked from Backlog with capacity free; rank 2 of 3: Priority:P1, then lowest issue number."],
  ]);
  const ev = readEvents(dir, { kind: "backlog.promote" });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].issue, 152);
  assert.equal(ev[0].why, "rank 2 of 3: Priority:P1, then lowest issue number"); // rank 1 is the Size:L issue waiting for a planner
  assert.match(ev[0].quota, /below 70%/);

  // Tick 2: issue 152 is now Ready -> fill starts issue 152; 1 slot still free, so issue 156 is promoted (issue 154 still waits on issue 152).
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started.map((s) => s.job.issue), [152]);
  assert.deepEqual(t2.promoted.map((p) => p.issue), [156]);

  // Tick 3: issue 152 finishes and closes, issue 156 starts -> 1 slot free, issue 154's dependency is closed -> issue 154 is promoted!
  const r152 = t2.started[0].run;
  mem.finish(r152, report({ role: "implementer", issue: 152, pr: 200, status: "awaiting-approval", next: "verify" }));
  snapshot.issues = snapshot.issues.filter((i) => i.number !== 152);
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.started.filter((s) => s.job.role === "implementer").map((s) => s.job.issue), [156]);
  assert.deepEqual(t3.promoted.map((p) => p.issue), [154]);
});

test("tick: Backlog promotion respects Ready capacity, quota, pause/drain, hold, defer, disabled, and stale snapshot", async (t) => {
  const bIssue = (number, labels, { type = "Bug", body = "", login = "alice" } = {}) => ({
    number, title: `Issue ${number}`, body, labels: labels.map((name) => ({ name })),
    type: type ? { name: type } : null, user: { login, type: "User" }, items: [planItem()], complete: true,
  });
  const makeCase = (t, { issues, prs = [], cfg = {}, usagePct = null, storeSetup = null, refresh = true } = {}) => {
    const { dir, mem, engine, advance, snapshot } = setup(t, { issues, prs });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-bl-home-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
    engine.store = store;
    engine.config = {
      ...config,
      dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 }, ...cfg.dispatch },
      quota: { ...config.quota, ...cfg.quota },
    };
    if (!refresh) engine.github = null;
    if (usagePct != null) {
      mem.setUsage({ fetchedAt: new Date(engine.now()).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "5h", label: "5h", usedPct: usagePct, resetsAt: new Date(engine.now() + 3600_000).toISOString() }] }] });
    }
    if (storeSetup) storeSetup(store);
    const calls = [];
    engine.gh = { setState: (n, _s, to) => calls.push(["state", n, to]), comment: (n, b) => calls.push(["comment", n, b]), labeler: () => null };
    return { dir, mem, engine, advance, snapshot, calls };
  };

  // 1. Ready work takes the capacity -> Backlog not promoted.
  {
    const { engine, calls } = makeCase(t, { issues: [bIssue(1, ["Ready"]), bIssue(2, ["Backlog", "Size:S"])] });
    const res = await tick(engine);
    assert.deepEqual(res.started.map((s) => s.job.issue), [1]);
    assert.deepEqual(res.promoted, []);
    assert.deepEqual(calls, []);
  }

  // 2. Dependent Ready does NOT block Backlog promotion.
  {
    const { engine } = makeCase(t, { issues: [bIssue(1, ["Ready"], { body: "Depends on #9" }), bIssue(9, ["Working"]), bIssue(2, ["Backlog", "Size:S"])] });
    const res = await tick(engine);
    assert.deepEqual(res.promoted.map((p) => p.issue), [2]);
  }

  // 3. Over dispatch.backlog.quotaPercent -> not promoted.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], cfg: { quota: { enabled: true, pausePercent: 90 } }, usagePct: 75 });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 4. Over quota.startWorkPercent (when lower than backlog.quotaPercent) -> not promoted.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], cfg: { quota: { enabled: true, pausePercent: 90, startWorkPercent: 50 } }, usagePct: 55 });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 5. Dispatch-wide pause (including drain) -> not promoted.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Size:S"])],
      storeSetup: (s) => s.addRuntime({ kind: "pause", reason: "draining", by: "alice" }),
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 6. Held or deferred issue -> skipped, next eligible issue promoted instead.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Priority:P0", "Size:S"]), bIssue(3, ["Backlog", "Priority:P1", "Size:S"]), bIssue(4, ["Backlog", "Priority:P2", "Size:S"])],
      storeSetup: (s) => {
        s.addRuntime({ kind: "hold", issue: 2, reason: "wait", by: "alice" });
        s.addRuntime({ kind: "defer", issue: 3, reason: "later", by: "alice" });
      },
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted.map((p) => p.issue), [4]);
  }

  // 7. Issue with an open PR -> skipped.
  {
    const { engine } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], prs: [bare(20, 2)] });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 8. Disabled via dispatch.backlog.enabled: false -> not promoted.
  {
    const { engine } = makeCase(t, {
      issues: [bIssue(2, ["Backlog", "Size:S"])],
      cfg: { dispatch: { backlog: { ...config.dispatch.backlog, enabled: false } } },
    });
    const res = await tick(engine);
    assert.deepEqual(res.promoted, []);
  }

  // 9. Stale snapshot (no refresh) does not promote the same issue twice.
  {
    const { engine, advance } = makeCase(t, { issues: [bIssue(2, ["Backlog", "Size:S"])], refresh: false });
    const t1 = await tick(engine);
    assert.deepEqual(t1.promoted.map((p) => p.issue), [2]);
    advance(30_000);
    const t2 = await tick(engine);
    assert.deepEqual(t2.promoted, []);
  }
});

test("broker pass: requests are answered from local state with no GitHub call, and a tick brokers before its snapshot (design 7.3)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const run = (await tick(engine)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "gh pr merge 12 --squash"));
  mem.ask(run, bash("p2", "npm pack left-pad version"));
  let refreshed = 0;
  const local = { ...engine, github: { refresh: () => (refreshed++, null) } };
  const r = await brokerPass(local);
  assert.deepEqual(r, { runs: 1, pending: 1 });
  assert.equal(refreshed, 0);
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["p1", "deny"]]);
  // A tick runs the broker first: a request that arrived is answered even when GitHub then fails.
  mem.ask(run, bash("p3", "git status"));
  advance(30_000);
  const order = [];
  const failing = { ...engine, github: { refresh: () => (order.push(mem.sent.filter((s) => s.permission).length), Promise.reject(new Error("GitHub is down"))) } };
  const res = await tick(failing);
  assert.equal(order[0], 2, "p3 was answered before the snapshot");
  assert.ok(res.errors.some((e) => e.step === "snapshot"));
  assert.equal(runs.readRun(dir, run).state, "waiting");
});

test("unattended-allow settles what would wait, never a deny; a hand-switched full-access mode is flagged (design 7.4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: dir, XDG_STATE_HOME: dir, HOME: "/nonexistent" }, now: engine.now });
  const run = (await tick(engine)).started[0].run;
  const eng = { ...engine, store };
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "npm pack react version"));
  await brokerPass(eng);
  assert.equal(mem.sent.filter((s) => s.permission).length, 0, "pending without the entry");
  store.addRuntime({ kind: "unattended-allow", run, until: new Date(Date.parse("2026-12-06T11:00:00Z")).toISOString(), reason: "overnight", by: "alice" });
  mem.ask(run, bash("p2", "git push origin main"));
  mem.ask(run, bash("p3", "npm pack left-pad version"));
  advance(1000);
  await brokerPass(eng);
  const answers = Object.fromEntries(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]));
  assert.deepEqual(answers, { p1: "allow", p2: "deny", p3: "allow" }, "the pending request is re-decided; Tier 0 still denies");
  // A hand-switched native bypass mode is recorded on the run, and cleared when it is switched back.
  mem.byRun(run).modeId = "full-access";
  await brokerPass(eng);
  assert.equal(runs.readRun(dir, run).bypass, "full-access");
  assert.ok(readEvents(dir, { kind: "permission.bypass_detected" }).length === 1);
  mem.byRun(run).modeId = "accept-edits";
  await brokerPass(eng);
  assert.equal(runs.readRun(dir, run).bypass, null);
  // fullAccess is a bypass mode too (the tick's own list once missed it), and so is muse's allowAll.
  for (const mode of ["fullAccess", "allowAll"]) {
    mem.byRun(run).modeId = mode;
    await brokerPass(eng);
    assert.equal(runs.readRun(dir, run).bypass, mode);
  }
});

test("measured asking: waitMs on every resolution, a notification at askTimeout, a second reminder at askTimeoutFatal that keeps the run alive, asks per merged PR (design 7.6)", async (t) => {
  const { askTimeouts, askStats } = await import("../workflow/lib/engine/asktimeout.mjs");
  const notified = [];
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const eng = { ...engine, config: { ...config, notify: ["notify-send", "{title}", "{message}"], permissions: { askTimeout: "5m", askTimeoutFatal: "60m" } } };
  const run = (await tick(eng)).started[0].run;
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  mem.ask(run, bash("p1", "npm pack left-pad version"));
  await brokerPass(eng);
  assert.deepEqual(await askTimeouts(eng), { notified: [], escalated: [] });
  advance(6 * 60_000);
  const soft = await askTimeouts(eng);
  assert.deepEqual(soft.notified.map((n) => [n.request, n.waitMs]), [["p1", 6 * 60_000]]);
  assert.deepEqual((await askTimeouts(eng)).notified, [], "notified once");
  assert.ok(readEvents(dir, { kind: "permission.notify" }).length === 1);
  // The maintainer answers in Paseo: the resolution carries how long the request waited.
  mem.answer(run, "p1");
  await brokerPass(eng);
  assert.deepEqual(readEvents(dir, { kind: "permission.resolved" }).map((e) => [e.resolution, e.waitMs]), [["paseo", 6 * 60_000]]);
  // A request nobody answers for an hour reminds the maintainer once more; the run keeps waiting, its agent untouched.
  mem.ask(run, bash("p2", "npm pack react version"));
  await brokerPass(eng);
  advance(61 * 60_000);
  const hard = await askTimeouts(eng);
  assert.equal(hard.escalated.length, 1);
  assert.notEqual(runs.readRun(dir, run).state, "lost");
  assert.equal((await askTimeouts(eng)).escalated.length, 0, "escalated once");
  const rows = askStats(dir);
  assert.equal(rows[0].asks, 2);
  assert.equal(rows[0].waitTotalMs, 6 * 60_000 + 61 * 60_000);
  void notified;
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
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    engine.store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
    return engine.store;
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
  assert.deepEqual(decisions.openDecisions(dir), []);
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  engine.store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  engine.store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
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

test("idle report grace allows a late report without asking again", async (t) => {
  const { mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.reportGraceMs = 30_000;
  const run = (await tick(engine)).started[0].run;
  mem.byRun(run).status = "idle";
  assert.deepEqual((await tick(engine)).collected, []);
  assert.equal(mem.sent.length, 0);
  advance(10_000);
  mem.finish(run, report({ role: "implementer", run, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  const result = await tick(engine);
  assert.equal(result.collected[0].to, "reported");
  assert.equal(mem.sent.length, 0);
});

test("a revision reuses its implementer, rejects the previous turn, and reconciles a lost send receipt", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  mem.send = (...args) => { send(...args); throw new Error("reply disconnected"); };
  const revision = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, revision).state, "starting");
  assert.equal(mem.agents.size, 1);
  mem.send = send;
  await tick(engine);
  assert.equal(runs.readRun(dir, revision).state, "running");
  assert.deepEqual(await archiveAgents(engine, { issue: 12 }), [], "the prior run cannot archive the shared agent");
  assert.equal(mem.byRun(first).archived, false);
  assert.equal(mem.sent.length, 1);
  advance(1000);
  mem.byRun(first).status = "idle";
  assert.deepEqual((await tick(engine)).collected, []);
  mem.finish(first, report({ role: "implementer", run: revision, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(runs.readRun(dir, revision).result.run, revision);
});

test("a revise falls back to an earlier reusable implementer when the latest attempt failed (#243)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // A later attempt that failed to start (no handle) must not block reuse of the earlier session.
  const bad = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 55, role: "implementer", phase: "revise", run: "bad1" }, engine.now()), engine.now());
  runs.transition(dir, bad.run, "failed", { note: "start failed" }, engine.now());
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const revision = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, revision).backend.agentId, runs.readRun(dir, first).backend.agentId);
  assert.equal(mem.agents.size, 1);
});

test("a quota rejection while sending a reused continuation suspends and auto-resumes the same run", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  const originalAgent = runs.readRun(dir, first).backend.agentId;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  const send = mem.send;
  mem.send = (...args) => {
    if (args[1].includes("Continue in this issue's existing workspace")) {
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

test("tick: failing gh keeps exit code and redacted stderr without repeating query text", async (t) => {
  const { makeGh } = await import("../workflow/lib/github.mjs");
  const { formatEngineStatus } = await import("../workflow/lib/engine/cli.mjs");
  const { dir, engine } = setup(t);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fake-gh-"));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const ghBin = path.join(binDir, "gh");
  fs.writeFileSync(ghBin, "#!/bin/sh\necho 'HTTP 502: Bad Gateway token ghp_secret123' >&2\nexit 1\n", { mode: 0o755 });
  const ghClient = makeGh(dir, { env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` } });
  engine.github = { refresh: () => ghClient.gh("api", "graphql", "-f", "query=query($o:String!){repository{name}}") };
  await tick(engine);
  const health = readHealth(dir);
  assert.match(health.error, /^snapshot: gh api graphql failed \(exit 1\): HTTP 502: Bad Gateway token \[REDACTED\]$/);
  assert.ok(!health.error.includes("query("));
  const statusOut = formatEngineStatus(dir, [], engine.now());
  assert.match(statusOut, /HTTP 502/);
  assert.match(statusOut, /exit 1/);
});

test("pause --no-new blocks new issues and Backlog promotion while allowing revise, verifier and continuations (#219)", async (t) => {
  const { admit, runtimeGates } = await import("../workflow/lib/engine/admit.mjs");
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { dir, mem, engine, advance } = setup(t, {
    issues: [
      issue(10, ["Ready", "Size:S"]),
      issue(11, ["Backlog", "Size:S"]),
      issue(12, ["Working", "Size:S"]),
    ],
    prs: [
      { number: 50, headRefName: "agent/issue-12", state: "OPEN", isDraft: false, labels: [{ name: "PendingReview" }] },
    ],
  });
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: dir, XDG_STATE_HOME: dir, HOME: "/nonexistent" }, now: engine.now });
  // Mutually exclusive flag guards.
  assert.throws(() => pause(store, { by: "alice", now: true, noNew: true }), /cannot both be set/);
  assert.throws(() => pause(store, { by: "alice", provider: "claude", noNew: true }), /cannot be combined with --provider/);

  const res = pause(store, { by: "alice", noNew: true, reason: "wind down" });
  assert.equal(res.entry.noNew, true);
  assert.equal(res.entry.drain, false);
  assert.match(res.out, /no new work.*finishing in-flight/);

  const gates = runtimeGates(store);
  assert.equal(gates.paused.all, null);
  assert.match(gates.paused.noNew, /wind down, by alice/);

  // Direct admission checks: new implementer/planner blocked; revise, verifier, continuation allowed.
  const baseCtx = { config: engine.config, now: engine.now(), activeRuns: [], active: {}, ...gates, issue: null, openIssues: new Set([10, 11, 12]), providerStatus: null };
  assert.equal(admit({ role: "implementer", issue: 10, phase: "implement" }, baseCtx).ok, false);
  assert.match(admit({ role: "implementer", issue: 10, phase: "implement" }, baseCtx).reasons[0], /^paused \(no new work\):/);
  assert.equal(admit({ role: "planner", issue: 10, phase: "plan" }, baseCtx).ok, false);
  assert.equal(admit({ role: "implementer", issue: 12, pr: 50, phase: "revise" }, baseCtx).ok, true);
  assert.equal(admit({ role: "implementer", issue: 12, phase: "implement", continuation: true }, baseCtx).ok, true);
  assert.equal(admit({ role: "verifier", issue: 12, pr: 50 }, baseCtx).ok, true);

  // Tick with store + a queued verifier: new Ready issue 10 and Backlog issue 11 do not start/promote, while the queued
  // in-flight verifier starts normally.
  const promoted = [];
  const eng = {
    ...engine,
    store,
    promoteGh: { promote: (n) => promoted.push(n) },
  };
  enqueueJobs(dir, [
    { role: "verifier", issue: 12, pr: 50 },
  ], engine.now());
  advance(1000);
  const t1 = await tick(eng);
  assert.deepEqual(t1.started.map((s) => `${s.job.role}:${s.job.pr ?? s.job.issue}`).sort(), ["verifier:50"]);
  assert.equal(t1.started.some((s) => s.job.issue === 10), false, "new Ready issue #10 must not start");
  assert.deepEqual(t1.promoted, [], "Backlog promotion must be blocked under --no-new");
  assert.deepEqual(promoted, []);
  void mem;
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
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-s5-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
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

test("memory backend: create() invokes preConfine with the worktree dir before the agent exists", async () => {
  const mem = memoryBackend();
  const seen = [];
  const handle = mem.create({
    labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, prompt: "work", cwd: "/tmp/wt-1",
    preConfine: (dir) => { seen.push([dir, mem.agents.size]); },
  });
  assert.deepEqual(seen, [["/tmp/wt-1", 0]], "confined before any agent was created");
  assert.ok(mem.agents.has(handle.agentId));
});

test("createAgent: a fresh-worktree build is confined before the agent starts", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // A linked worktree (the primary checkout gets only the deny rules every role shares).
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  fs.mkdirSync(path.join(base, "primary"));
  git(path.join(base, "primary"), "init", "-q");
  git(path.join(base, "primary"), "commit", "-q", "--allow-empty", "-m", "x");
  const wt = path.join(base, "wt");
  git(path.join(base, "primary"), "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  // A fresh worktree: the engine does not confine before create (the backend makes the worktree), so the
  // backend's preConfine call is the only confinement before the first turn.
  engine.launcher.build = () => ({ prompt: "work", cwd: wt, worktree: { branch: "agent/issue-12" }, worktreeKey: "issue-12", title: "Fix it" });
  const started = (await tick(engine)).started;
  assert.equal(started.length, 1);
  const run = runs.readRun(dir, started[0].run);
  assert.equal(run.state, "running");
  const file = path.join(wt, ".claude", "settings.local.json");
  assert.ok(fs.existsSync(file), "the confinement settings were written into the worktree");
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  const expected = compile(engine.config, "implementer", "claude", placeholderValues(engine.config, wt));
  assert.deepEqual(written.permissions.deny, expected.settings.permissions.deny, "the implementer deny list, before the first turn");
  assert.equal(mem.agents.size, 1);
});

test("createAgent: a confinement failure after create archives the agent, and a failed archive is named in the note", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  // A directory that looks like a worktree, with local settings that are not valid JSON: confinement reports a problem.
  execFileSync("git", ["init", "-q"], { cwd: wt });
  fs.mkdirSync(path.join(wt, ".claude"));
  fs.writeFileSync(path.join(wt, ".claude", "settings.local.json"), "{ not json");
  // A backend that makes its own worktree: the engine does not confine before create, and this one never calls preConfine.
  engine.launcher.build = () => ({ prompt: "work", cwd: wt, worktree: { branch: "agent/issue-12" }, worktreeKey: "issue-12", title: "Fix it" });
  mem.create = () => ({ agentId: "a1", cwd: wt });
  mem.archive = async () => {
    throw new Error("daemon unreachable");
  };
  const started = (await tick(engine)).started;
  const run = runs.readRun(dir, started[0].run);
  assert.equal(run.state, "failed");
  assert.match(run.note, /confinement failed: .*settings\.local\.json/);
  assert.match(run.note, /could not be archived and may still be running: daemon unreachable/);
  assert.equal(fs.readFileSync(path.join(wt, ".claude", "settings.local.json"), "utf8"), "{ not json", "the user's file is left untouched");
  const ev = readEvents(dir, { run: run.run }).find((e) => e.kind === "run.archive-failed");
  assert.equal(ev?.agentId, "a1", "an event records the agent that may still be running");
  assert.match(ev.error, /daemon unreachable/);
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

test("tick: the merge queue record is written on every path (normal, rate limited, paused) and never on a dry run (#409)", async (t) => {
  const H = "a".repeat(40);
  const pr = { ...bare(30, 12), headRefOid: H, labels: [{ name: "PendingReview" }], reviewItems: [{ login: "alice", approved: true, changes: false, commit: H, at: "2026-12-06T09:00:00Z", bot: false }] };
  const file = (dir) => path.join(dir, "merge-queue.json");
  const read = (dir) => JSON.parse(fs.readFileSync(file(dir), "utf8"));
  // Normal pass: the PR waits for its verdict/checks; its entry is there with the snapshot's date.
  const a = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  await tick(a.engine);
  assert.deepEqual([...read(a.dir).prs, ...read(a.dir).holds].map((e) => [e.pr, e.approvedBy]), [[30, "alice"]]);
  assert.equal(read(a.dir).snapshotAt, a.snapshot.at);
  // Rate limited: the merge step is skipped, the record is still written from the snapshot on disk, and says why.
  const b = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  b.engine.github = { refresh: () => { throw new Error("API rate limit exceeded"); } };
  await tick(b.engine);
  assert.match(read(b.dir).paused, /^GitHub rate limited until /);
  assert.equal(read(b.dir).prs.length + read(b.dir).holds.length, 1);
  // A dry run writes nothing.
  const c = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  c.engine.dryRun = true;
  await tick(c.engine);
  assert.equal(fs.existsSync(file(c.dir)), false);
  // No snapshot at all: an empty record with no snapshot date.
  const d = setup(t);
  fs.rmSync(path.join(d.dir, "snapshot.json"));
  d.engine.github = null;
  await tick(d.engine);
  assert.deepEqual([read(d.dir).prs, read(d.dir).snapshotAt], [[], null]);
});

test("tick: under a dispatch-wide pause the merge queue still records, and says why nothing merges (#409)", async (t) => {
  const H = "a".repeat(40);
  const pr = { ...bare(30, 12), headRefOid: H, labels: [{ name: "PendingReview" }], reviewItems: [{ login: "alice", approved: true, changes: false, commit: H, at: "2026-12-06T09:00:00Z", bot: false }], statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" }] };
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [pr] });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-mq-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  engine.store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  pauseCmd(engine.store, { by: "alice", reason: "freeze", now: true });
  await tick(engine);
  const q = JSON.parse(fs.readFileSync(path.join(dir, "merge-queue.json"), "utf8"));
  assert.ok(q.paused);
  assert.deepEqual(q.prs.map((e) => [e.pr, e.stage, e.needsYou]), [[30, "held", false]]);
});

test("tick: a CONFLICTING PR gets one sync-main per (PR head, default-branch head); a turn, a stall, a draft or a state other than CONFLICTING gets none (#478)", (t) => {
  const prOf = (extra = {}) => ({ ...bare(30, 12), mergeable: "CONFLICTING", ...extra });
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [prOf()] });
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const snapOf = (prs, oid = "b".repeat(40)) => ({ v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", defaultBranchOid: oid, issues: [], prs });
  const inbox = () => implementers.readBinding(filesState(dir), 12).inbox.filter((e) => e.kind === "sync-main");
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()])).map((e) => e.pr), [30]);
  assert.equal(inbox().length, 1);
  assert.equal(inbox()[0].head, "f".repeat(40));
  // The shared sync-main text, the same builder as the refused merge's.
  assert.equal(inbox()[0].text, implementers.syncMainText(`PR #30 conflicts with main at head ${"f".repeat(12)}, so GitHub runs no CI on it.`, "main"));
  for (const words of [/Never rebase or force-push/, /git show --remerge-diff/, /local test record name that head/, /Verification artifacts/]) assert.match(inbox()[0].text, words);
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()])), [], "the same heads send nothing more");
  assert.equal(inbox().length, 1);
  assert.equal(conflictEvents(engine, snapOf([prOf()], "c".repeat(40))).length, 1, "a new default-branch head is a new event");
  assert.equal(inbox().length, 2);
  // Nothing for MERGEABLE, UNKNOWN or a draft.
  for (const extra of [{ mergeable: "MERGEABLE" }, { mergeable: "UNKNOWN" }, { isDraft: true }]) assert.deepEqual(conflictEvents(engine, snapOf([prOf(extra)], "d".repeat(40))), []);
  // A snapshot older than the end of the last turn (the implementer may have synced since) sends nothing; neither does a head whose refused merge already sent its sync-main.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, history: [...b.history, { at: new Date(engine.now() + 60_000).toISOString(), what: "turn.end", outcome: "awaiting-approval" }] }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "9".repeat(40))), [], "stale snapshot");
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, history: [], seen: [...b.seen, `sync-main:${"f".repeat(40)}`] }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "9".repeat(40))), [], "refused merge's key seen");
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, seen: [] }));
  // Nothing while the implementer is in a turn or stalled.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, turn: { kind: "ci-fix", events: [] } }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "e".repeat(40))), []);
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, turn: null, stall: { reason: "x", at: new Date(engine.now()).toISOString() } }));
  assert.deepEqual(conflictEvents(engine, snapOf([prOf()], "e".repeat(40))), []);
});

test("tick: a conflict's sync-main is held while the reviewers are out and joins the review-fix turn (#586)", async (t) => {
  const prOf = () => ({ ...bare(30, 12), mergeable: "CONFLICTING" });
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [prOf()] });
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", pr: 30 }, "test", engine.now());
  const snap = { v: 1, repo: "acme/widgets", at: new Date(engine.now()).toISOString(), defaultBranch: "main", defaultBranchOid: "b".repeat(40), issues: [issue(12, ["PendingReview"])], prs: [prOf()] };
  // A reviewer slot's run: `runState` for a `running` slot (default running, a started run).
  const writeReview = (statuses, sent = false, runState = "running") => {
    fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
    fs.rmSync(path.join(dir, "runs"), { recursive: true, force: true });
    statuses.forEach((status, i) => { if (status === "running") runs.createRun(dir, { ...runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "reviewer", run: `rv${i}` }, engine.now()), state: runState }, engine.now()); });
    fs.writeFileSync(path.join(dir, "reviews", "pr-30.json"), JSON.stringify({ v: 1, pr: 30, issue: 12, h0: "f".repeat(40), at: new Date(engine.now()).toISOString(), planned: statuses.length, why: "x", sent, released: null, slots: statuses.map((status, i) => ({ i, focus: "f", paths: [], status, attempts: 0, providers: [], run: status === "running" ? `rv${i}` : null, findings: status === "returned" ? [{ file: "a.mjs", scenario: "s", suggestion: "x" }] : [], summary: null, by: null })) }));
  };
  const kinds = () => implementers.readBinding(filesState(dir), 12).inbox.map((e) => e.kind);
  // AC-1: every open slot running, or none open and the findings not sent: held.
  writeReview(["running"]);
  assert.deepEqual(conflictEvents(engine, snap), []);
  writeReview(["returned", "running"]);
  assert.deepEqual(conflictEvents(engine, snap), []);
  assert.deepEqual(kinds(), []);
  // AC-2: a slot pending, queued, missing or waiting, or no review record, does not hold it.
  for (const status of ["pending", "queued", "missing", "waiting"]) {
    writeReview(["running", status]);
    const out = conflictEvents(engine, { ...snap, defaultBranchOid: status.padEnd(40, "0") });
    assert.equal(out.length, 1, `${status} slot: the sync goes`);
  }
  // A `running` slot whose run is still queued, starting or suspended (held by startHold on this conflict) is not out: the sync goes.
  for (const runState of ["queued", "starting", "suspended"]) {
    writeReview(["running"], false, runState);
    assert.equal(conflictEvents(engine, { ...snap, defaultBranchOid: runState.padEnd(40, "1") }).length, 1, `${runState} reviewer run: the sync goes`);
  }
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [], seen: [] }));
  fs.rmSync(path.join(dir, "reviews"), { recursive: true, force: true });
  assert.equal(conflictEvents(engine, snap).length, 1, "no review record");
  // AC-3: the tick sends the findings first, then the conflict step: one inbox with both events.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [], seen: [] }));
  writeReview(["returned"]);
  const { reviewStep } = await import("../workflow/lib/engine/reviews.mjs");
  const sent = await reviewStep(engine, snap, []);
  assert.deepEqual(sent.sent, [30]);
  assert.equal(conflictEvents(engine, snap).length, 1);
  assert.deepEqual(kinds().sort(), ["review-fix", "sync-main"]);
});

// One start hold for a verifier and a reviewer on every start path.
const reviewable = (number, issueNo) => ({ ...bare(number, issueNo), labels: [{ name: "PendingReview" }] });
const holdSetup = (t) => {
  const s = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [reviewable(30, 12)] });
  implementers.bindAgent(filesState(s.dir), 12, { agent: { kind: "memory", agentId: "impl-12" }, provider: "claude", model: "opus", pr: 30 }, "test", s.engine.now());
  return s;
};
const reviewerJob = { role: "reviewer", issue: 12, pr: 30, cause: "review:pr-30:0", attempt: 1, review: { focus: "x", paths: [], head: "f".repeat(40), slot: 0 } };
const reviewerIntent = { provider: "claude", model: "", thinking: null, permission: { mode: "plan" }, paseo: { provider: "claude", model: "", thinking: null } };
const syncEvent = { key: "sync-main:x", kind: "sync-main", head: "f".repeat(40), source: "engine", pr: 30, text: "sync" };

test("start hold: a sync-main event waiting for the implementer keeps the verifier and the reviewer queued; they start once its turn is over (#521)", async (t) => {
  const { dir, engine, advance } = holdSetup(t);
  implementers.postEvent(filesState(dir), 12, syncEvent, engine.now());
  // A stalled binding keeps its event waiting (no turn is sent), so the hold stays visible across the tick.
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, stall: { reason: "x", at: new Date(engine.now()).toISOString() } }));
  enqueueJobs(dir, [{ role: "verifier", issue: 12, pr: 30, cause: "x" }, reviewerJob], engine.now());
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors, []);
  assert.deepEqual(runs.listRuns(dir).filter((r) => ["verifier", "reviewer"].includes(r.role)), [], "no verifier or reviewer starts beside the implementer's waiting event");
  assert.equal(readQueue(dir).length, 2);
  assert.ok(readQueue(dir).every((q) => /implementer of #12/.test(q.reasons?.[0] ?? "")), "each job keeps its hold reason");
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [], stall: null }));
  advance(30_000);
  await tick(engine);
  const started = runs.listRuns(dir).map((r) => r.role);
  assert.ok(started.includes("reviewer"), "the reviewer starts once the implementer has no turn and an empty inbox");
  assert.ok(started.includes("verifier"));
});

test("start hold: a PR the snapshot shows CONFLICTING or red holds a reviewer before the event is posted (#521)", async (t) => {
  const { engine } = holdSetup(t);
  const { startHold } = await import("../workflow/lib/engine/delivery.mjs");
  const snap = (pr) => ({ issues: [issue(12, ["PendingReview"])], prs: [{ ...reviewable(30, 12), ...pr }] });
  assert.match(startHold(engine, snap({ mergeable: "CONFLICTING" }), reviewerJob).why, /conflicts/);
  assert.match(startHold(engine, snap({ checkState: "FAILURE" }), reviewerJob).why, /CI is red/);
  assert.equal(startHold(engine, snap({ checkState: "FAILURE" }), { role: "verifier", pr: 30 }).red, true);
  assert.equal(startHold(engine, snap({}), reviewerJob), null);
});

test("start hold: a held reviewer's create intent stays starting, and a suspended one is not re-created (#521)", async (t) => {
  const { dir, mem, engine, advance } = holdSetup(t);
  implementers.postEvent(filesState(dir), 12, syncEvent, engine.now());
  const mk = (id) => runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "reviewer", provider: "claude", run: id }, engine.now()), engine.now());
  const a = mk("rv-start");
  runs.transition(dir, a.run, "starting", { backend: { kind: "memory" }, startIntent: { job: reviewerJob, decision: reviewerIntent } }, engine.now());
  const b = mk("rv-susp");
  runs.transition(dir, b.run, "starting", { startIntent: { job: reviewerJob, decision: reviewerIntent } }, engine.now());
  runs.transition(dir, b.run, "suspended", { backend: { kind: "memory" }, suspension: { pool: "claude", failures: 1 } }, engine.now());
  advance(60_000);
  await tick(engine);
  const startRun = runs.readRun(dir, a.run);
  assert.equal(startRun.state, "starting");
  assert.match(startRun.note, /^waiting: the implementer of #12/);
  assert.equal(runs.readRun(dir, b.run).state, "suspended");
  assert.equal([...mem.agents.values()].filter((x) => ["rv-start", "rv-susp"].includes(x.labels?.["apm.run"])).length, 0);
});

test("run.confine names the role whose profile the implementer's turn replaced (#521)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])], prs: [bare(55, 12)] });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  fs.mkdirSync(path.join(base, "primary"));
  git(path.join(base, "primary"), "init", "-q");
  git(path.join(base, "primary"), "commit", "-q", "--allow-empty", "-m", "x");
  const wt = path.join(base, "wt");
  git(path.join(base, "primary"), "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  engine.launcher.build = () => ({ prompt: "work", cwd: wt, worktreeKey: "issue-12", title: "Fix it" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "design-review", next: "maintainer" }), new Date(engine.now()).toISOString());
  await tick(engine);
  // A reviewer's compiled profile is in the shared worktree file now.
  const file = path.join(wt, ".claude", "settings.local.json");
  const reviewer = compile(engine.config, "reviewer", "claude", placeholderValues(engine.config, wt)).settings.permissions;
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: reviewer.allow, deny: reviewer.deny } }));
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 55, phase: "revise" }], engine.now());
  await tick(engine);
  assert.deepEqual(readEvents(dir).filter((e) => e.kind === "run.confine" && e.replaced).map((e) => e.replaced), ["reviewer"]);
  const implementer = compile(engine.config, "implementer", "claude", placeholderValues(engine.config, wt)).settings.permissions;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).permissions.deny, implementer.deny);
});

// A binding whose last turn ended needs-user waits for the maintainer: a later maintainer comment wakes it.
const TURN_START = "2026-12-06T09:00:00Z";
const TURN_END = "2026-12-06T10:00:00Z";
const LATER = "2026-12-06T11:00:00Z";
const human = (at, extra = {}) => ({ at, body: "Use option A.", login: "alice", bot: false, ...extra });
function askedFixture(t, { outcome = "needs-user", ...patch } = {}) {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])], prs: [bare(55, 12)] });
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null, pr: 55 }, "start", engine.now());
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, ...patch, history: [...b.history, { at: TURN_START, what: "turn", run: "r1", kind: "implement", head: null }, { at: TURN_END, what: "turn.end", run: "r1", outcome }] }));
  const snap = (items, pr = {}) => ({ issues: [{ ...issue(12, ["Blocked"]), items }], prs: [{ ...bare(55, 12), ...pr }] });
  return { dir, engine, snap };
}

test("stallReplies: a maintainer comment after a needs-user turn end wakes the binding, on the issue, the PR or a PR review (#569)", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  for (const [where, snapOf] of [
    ["issue", (snap) => snap([human(LATER)])],
    ["PR comment", (snap) => snap([], { comments: [human(LATER)] })],
    ["PR review", (snap) => snap([], { reviewItems: [human(LATER, { body: "", approved: false })] })],
  ]) {
    const { dir, engine, snap } = askedFixture(t);
    const out = stallReplies(engine, snapOf(snap));
    assert.deepEqual(out, [{ issue: 12, pr: 55, at: LATER }], where);
    const [event] = implementers.readBinding(filesState(dir), 12).inbox;
    assert.equal(event.key, `reply:12@${LATER}`, where);
    assert.equal(event.source, "maintainer", where);
    assert.equal(event.kind, "revise", where);
    // Nothing repeats while the event waits.
    assert.deepEqual(stallReplies(engine, snapOf(snap)), [], where);
  }
});

test("stallReplies: a wait set by a decision answer ends only on a comment made after it (#639)", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  const { dir, engine, snap } = askedFixture(t);
  implementers.setWait(filesState(dir), 12, { signal: "main-green", by: "maintainer", decision: "d-1", why: "decision d-1" }, Date.parse(LATER) + 60_000);
  assert.deepEqual(stallReplies(engine, snap([human(LATER)])), [], "a comment from before the answer wakes nothing");
  assert.ok(implementers.readBinding(filesState(dir), 12).wait);
  const after = "2026-12-06T12:00:00Z";
  assert.deepEqual(stallReplies(engine, snap([human(after)])), [{ issue: 12, pr: 55, at: after }], "a later comment ends the wait");
  assert.equal(implementers.readBinding(filesState(dir), 12).wait, null);
});

test("a subscribe answer retried after a crash between setWait and its mark registers nothing again (#639)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  const options = [{ id: "A", label: "Wait for main", does: "wait until main is green", subscribe: { signal: "main-green", target: null } }, OPTS[1]];
  mem.finish(first, askReport(first, { options }), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  decisions.decide(dir, d.id, "A", { by: "alice" });
  // The crash: the wait is on the binding (and may already have resumed), the step is not marked.
  implementers.setWait(filesState(dir), 12, { signal: "main-green", by: "maintainer", decision: d.id, why: "x" }, engine.now());
  const since = implementers.readBinding(filesState(dir), 12).wait.since;
  await tick(engine);
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.wait.since, since, "not set again");
  assert.equal(b.history.filter((h) => h.what === "wait" && h.decision === d.id).length, 1);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "A");
});

test("stallReplies: a reply made while the turn ran, before its end was routed, still wakes the binding", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  const during = "2026-12-06T09:30:00Z";
  const { engine, snap } = askedFixture(t);
  assert.deepEqual(stallReplies(engine, snap([human(during)])), [{ issue: 12, pr: 55, at: during }]);
});

test("stallReplies: no event for an earlier comment, a bot or agent comment, a paused binding or another outcome (#569)", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  const none = (label, items, opts) => {
    const { dir, engine, snap } = askedFixture(t, opts);
    assert.deepEqual(stallReplies(engine, snap(items)), [], label);
    assert.equal(implementers.readBinding(filesState(dir), 12).inbox.length, 0, label);
  };
  none("before the turn start", [human("2026-12-06T08:00:00Z")]);
  none("a bot", [human(LATER, { bot: true })]);
  none("an agent-prefixed comment", [human(LATER, { body: "[claude] done" })]);
  none("a stranger", [human(LATER, { login: "mallory" })]);
  none("paused", [human(LATER)], { paused: { by: "alice", at: TURN_END, reason: "hold" } });
  none("awaiting-approval", [human(LATER)], { outcome: "awaiting-approval" });
});

test("tick: a reply on a Blocked issue after a needs-user turn starts exactly one implementer turn (#569)", async (t) => {
  const blocked = issue(12, ["Ready"]);
  const { dir, mem, engine, advance } = setup(t, { issues: [blocked], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(implementers.readBinding(filesState(dir), 12).inbox.length, 0);
  // The issue is Blocked with the implementer's question; the maintainer answers a second later.
  advance(1000);
  const at = new Date(engine.now()).toISOString();
  blocked.labels = [{ name: "Blocked" }];
  blocked.items.push({ at, body: "<!-- apm:needs-user -->\n[claude] which one?", login: "alice", bot: false });
  advance(1000);
  blocked.items.push(human(new Date(engine.now()).toISOString()));
  const woken = await tick(engine);
  assert.equal(woken.stallReplies.length, 1);
  await tick(engine);
  await tick(engine);
  const turns = readEvents(dir).filter((e) => e.kind === "implementer.turn" || e.kind === "turn.start");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.counts.turns, 2, `one implement turn plus exactly one for the reply (turn events: ${turns.length})`);
});

// A stall raised because the bound session could not take a turn lifts itself once it can.
function recheckFixture(t, status) {
  const { dir, engine } = setup(t, { issues: [issue(13, ["PendingReview"])] });
  engine.backends = { paseo: { kind: "paseo", status: async () => status() } };
  implementers.bindAgent(filesState(dir), 13, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null }, "start", engine.now());
  implementers.stallBinding(filesState(dir), 13, "its implementer session cannot take the next turn: not on a branch", engine.now(), { sessionGone: true });
  return { dir, engine };
}

test("tick: a sessionGone stall lifts once the bound session can take turns again, and stays while it cannot (#513)", async (t) => {
  let current = () => null;
  const { dir, engine } = recheckFixture(t, () => current());
  const { stallRecheck } = await import("../workflow/lib/engine/stall-lift.mjs");
  // Still unusable, then a status that throws: the stall stays.
  assert.deepEqual(await stallRecheck(engine), []);
  current = () => { throw new Error("daemon disconnected"); };
  assert.deepEqual(await stallRecheck(engine), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
  assert.equal(readStalls(filesState(dir)).length, 1);
  // A dry run does nothing, even when the session is usable.
  current = () => ({ id: "a1", status: "idle", provider: "claude", model: "sonnet" });
  assert.deepEqual(await stallRecheck({ ...engine, dryRun: true }), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
  // Usable: the stall and its entry are gone, the same agent stays bound, the budgets are kept, and the event is recorded.
  implementers.editBinding(filesState(dir), 13, (b) => ({ ...b, counts: { ...b.counts, recoveries: 2 } }));
  assert.equal((await stallRecheck(engine)).length, 1);
  assert.equal(implementers.readBinding(filesState(dir), 13).counts.recoveries, 2);
  assert.equal(implementers.readBinding(filesState(dir), 13).stall, null);
  assert.equal(implementers.readBinding(filesState(dir), 13).agent.agentId, "a1");
  assert.equal(readStalls(filesState(dir)).length, 0);
  assert.equal(readEvents(dir).filter((e) => e.kind === "stall.resolved").length, 1);
});

test("tick: a sessionGone stall whose replacement the maintainer approved is left to that answer (#513)", async (t) => {
  const { dir, engine } = recheckFixture(t, () => ({ id: "a1", status: "idle", provider: "claude", model: "sonnet" }));
  implementers.approveReplacement(filesState(dir), 13, "alice", engine.now());
  const { stallRecheck } = await import("../workflow/lib/engine/stall-lift.mjs");
  assert.deepEqual(await stallRecheck(engine), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
});

test("tick: a sessionGone stall whose cause liveSession cannot see (the permission mode) is not lifted", async (t) => {
  const { dir, engine } = recheckFixture(t, () => ({ id: "a1", status: "idle", provider: "claude", model: "sonnet" }));
  implementers.stallBinding(filesState(dir), 13, "its implementer session cannot take the next turn: its permission mode could not be switched to the role's policy", engine.now(), { sessionGone: true });
  const { stallRecheck } = await import("../workflow/lib/engine/stall-lift.mjs");
  assert.deepEqual(await stallRecheck(engine), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
});

test("start hold: a verifier waiting on the hold does not time out; without a snapshot it waits; a moved head cancels it once the hold lifts", async (t) => {
  const { reconcile } = await import("../workflow/lib/engine/tick.mjs");
  const { verifierTimeouts } = await import("../workflow/lib/engine/delivery.mjs");
  const { dir, engine, advance } = holdSetup(t);
  const job = { role: "verifier", issue: 12, pr: 30, cause: "x" };
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, pr: 30, role: "verifier", provider: "claude", run: "v-wait" }, engine.now()), engine.now());
  runs.transition(dir, r.run, "starting", { backend: { kind: "memory" }, targetHead: "a".repeat(40), startIntent: { job, decision: reviewerIntent } }, engine.now());
  implementers.postEvent(filesState(dir), 12, syncEvent, engine.now());
  const snap = { issues: [issue(12, ["PendingReview"])], prs: [reviewable(30, 12)] };
  await reconcile(engine, runs.listRuns(dir), snap);
  assert.match(runs.readRun(dir, r.run).note, /^waiting: /);
  // The wait is longer than the verifier timeout, and still not a timeout.
  advance(60 * 60_000);
  assert.deepEqual(await verifierTimeouts(engine, runs.listRuns(dir)), []);
  // No snapshot this tick: the run waits (the hold reads the PR from the snapshot).
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [] }));
  await reconcile(engine, runs.listRuns(dir), null);
  assert.equal(runs.readRun(dir, r.run).state, "starting");
  assert.match(runs.readRun(dir, r.run).note, /no GitHub snapshot/);
  // The hold lifted and the PR head moved on (f..., not a...): the verifier is cancelled, not created for the old head.
  await reconcile(engine, runs.listRuns(dir), snap);
  assert.equal(runs.readRun(dir, r.run).state, "cancelled");
});

// A fake GitHub layer for the ask step: the labels and comments of issue 12, and what the engine wrote.
function askGh({ blockedNotes = ["<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\n**Reason**\n\nx\n"], labels = ["Blocked"] } = {}) {
  const wrote = { comments: [], states: [] };
  return {
    wrote,
    issueItems: () => [...blockedNotes.map((n) => (typeof n === "string" ? { body: n } : n)), ...wrote.comments.map(([, body]) => ({ body }))],
    json: () => ({ state: "open", labels: labels.map((name) => ({ name })) }),
    comment: (n, body) => wrote.comments.push([n, body]),
    setState: (n, _states, label) => wrote.states.push([n, label]),
  };
}
const askReport = (run, extra = {}) => report({ role: "implementer", run, issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Keep the field?", ...extra });
const OPTS = [{ id: "A", label: "Keep it", does: "the field stays" }, { id: "B", label: "Drop it", does: "the field goes" }];
const askEvents = (dir, id) => readEvents(dir).filter((e) => e.kind === "implementer.event" && e.key === `decision:${id}`).length;
// A report the publisher set Blocked for (`published`), as route() sees the run.
const ask = async (engine, role, run, extra = {}, published = { engineBlocked: true }) => (await import("../workflow/lib/engine/asks.mjs")).openAsk(engine, { run, ref: { issue: 12 }, delivery: { published } }, { role, status: "needs-user", needs: "Which?", options: OPTS, issue: 12, ...extra }, engine.now());

test("an implementer's needs-user opens one maintainer-only ask with its options and recommendation (AC-1)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS, recommend: "B" }), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual([d.kind, d.target, d.maintainerOnly, d.question, d.options.map((o) => [o.id, o.effect])], ["ask", "issue-12", true, "Keep the field?", [["A", "the field stays"], ["B", "the field goes"], ["block", "the issue is parked in Blocked and its runs stop until you resume it"], ["close", "the engine stops all work on #12, closes its PR and closes the issue as not planned"]]]);
  assert.equal(d.recommendation.option, "B");
  await tick(engine);
  assert.equal(decisions.openDecisions(dir).length, 1, "a second route of the run opens no second card");
});

test("a planner's needs-user opens an ask on the issue; a verifier's opens one on its PR with the report's options (#571 AC-1)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const planner = await ask(engine, "planner", "p1");
  assert.deepEqual([planner.kind, planner.target, planner.context.role, planner.options.length], ["ask", "issue-12", "planner", 4]);
  const { openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const v = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "Is it intended?", options: OPTS, recommend: "A", pr: 55, head: "a".repeat(40) }, engine.now());
  assert.deepEqual([v.kind, v.target, v.maintainerOnly, v.options.map((o) => o.id), decisions.readDecision(dir, v.id).recommendation.option, v.context.head], ["ask", "pr-55", true, ["A", "B"], "A", "a".repeat(40)]);
  // Outside APM (no issue) the card is on the PR as well.
  const outside = openAsk(engine, { run: "v2", ref: { pr: 77 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "Which?", pr: 77, head: "b".repeat(40) }, engine.now());
  assert.deepEqual([outside.target, outside.options.map((o) => o.id)], ["pr-77", ["reply", "drop"]]);
  assert.equal(decisions.openDecisions(dir).length, 3);
});

test("an answered verifier card posts the decision on the PR and queues exactly one verifier job; the card survives the issue-closed rule (#571 AC-2, AC-4)", async (t) => {
  const { askStep, dismissAsks, openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  const gh = askGh({ blockedNotes: [], labels: [] });
  engine.mergeGh = gh;
  const head = "a".repeat(40);
  const d = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "Is it intended?", options: OPTS, pr: 55, head }, engine.now());
  const snap = { issues: [], prs: [{ ...bare(55, 12), headRefOid: head }] };
  assert.deepEqual(dismissAsks(engine, snap), [], "no issue in the snapshot, the PR card stays");
  decisions.decide(dir, d.id, "A", { by: "alice", note: "yes" });
  assert.deepEqual(await askStep(engine, snap), [], "the job is queued by the step itself");
  assert.deepEqual(readQueue(dir).map((q) => [q.job.role, q.job.pr, q.job.cause]), [["verifier", 55, `decision:${d.id}`]], "on disk before the step is recorded");
  assert.equal(gh.wrote.comments.length, 1);
  assert.equal(gh.wrote.comments[0][0], 55, "the comment is on the PR");
  assert.deepEqual(await askStep(engine, snap), [], "once");
});

test("Give up on a verifier card closes only the PR, not the issue's work (#571)", async (t) => {
  const { askStep, openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const { readDrops } = await import("../workflow/lib/engine/drop.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  engine.mergeGh = askGh({ blockedNotes: [], labels: [] });
  const head = "a".repeat(40);
  const d = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", pr: 55, head }, engine.now());
  decisions.decide(dir, d.id, "drop", { by: "alice" });
  await askStep(engine, { issues: [], prs: [{ ...bare(55, 12), headRefOid: head }] });
  assert.deepEqual(readDrops(filesState(dir)).map((x) => [x.issue, x.pr]), [[null, 55]]);
});

test("a PR card is dismissed when the PR closes, its head moves or a newer verifier report arrives, not by a plain comment (#571 AC-4)", async (t) => {
  const { dismissAsks, openAsk, settleAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  const head = "a".repeat(40);
  const open = (run) => openAsk(engine, { run, ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, pr: 55, head }, engine.now());
  const pr = (extra = {}) => ({ ...bare(55, 12), headRefOid: head, comments: [], ...extra });
  const statusOf = (d) => decisions.readDecision(dir, d.id).status;
  let d = open("v1");
  dismissAsks(engine, { issues: [issue(12, ["PendingReview"])], prs: [pr({ comments: [human(LATER)] })] });
  assert.equal(statusOf(d), "open", "a plain comment does not dismiss it");
  dismissAsks(engine, { issues: [], prs: [pr({ headRefOid: "c".repeat(40) })] });
  assert.equal(statusOf(d), "dismissed", "head moved");
  d = open("v2");
  dismissAsks(engine, { issues: [], prs: [] });
  assert.equal(statusOf(d), "dismissed", "PR closed");
  d = open("v3");
  settleAsks(engine, { run: "v6", ref: { issue: 12, pr: 55 } }, { role: "verifier", status: "failed", pr: 55 }, engine.now());
  assert.equal(statusOf(d), "open", "a failed report is no verdict");
  settleAsks(engine, { run: "v4", ref: { issue: 12, pr: 55 } }, { role: "verifier", status: "pass", pr: 55 }, engine.now());
  assert.equal(statusOf(d), "dismissed", "newer verifier report");
  // A refused-merge card is not a verifier's: a verdict on the PR leaves it open.
  const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
  const { decision: mergeCard } = requestDecision(dir, {
    kind: "ask", key: "ask:merge:pr-55@x", target: "pr-55", ref: { issue: null, pr: 55 }, question: "refused",
    options: [{ id: "retry", label: "Retry", effect: "e" }, { id: "drop", label: "Close", effect: "e" }], context: { role: "merge", pr: 55, head },
  }, engine.now());
  settleAsks(engine, { run: "v7", ref: { issue: 12, pr: 55 } }, { role: "verifier", status: "pass", pr: 55 }, engine.now());
  assert.equal(statusOf(mergeCard), "open");
});


test("a Blocked a person set on a PR stays when its merge card is answered (#571 AC-3)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
  const head = "d".repeat(40);
  const { dir, engine } = setup(t, { issues: [], prs: [] });
  const gh = askGh({ blockedNotes: [{ body: "<!-- apm:blocked -->\nhold on", at: "2999-01-01T00:00:00Z" }], labels: ["Blocked"] });
  engine.mergeGh = gh;
  const { decision } = requestDecision(dir, {
    kind: "ask", key: "ask:merge:pr-90@x", target: "pr-90", ref: { issue: null, pr: 90 }, maintainerOnly: true, question: "refused",
    options: [{ id: "reply", label: "Reply", needsNote: true, effect: "e" }, { id: "drop", label: "Close", effect: "e" }],
    context: { role: "merge", pr: 90, issue: null, head, engineBlocked: true },
  }, engine.now());
  decisions.decide(dir, decision.id, "reply", { by: "alice", note: "n" });
  await askStep(engine, { issues: [], prs: [{ number: 90, headRefOid: head, comments: [] }] });
  assert.deepEqual(gh.wrote.states, []);
});

test("a needs-user report without options offers Reply (needs a note) and Give up (AC-1)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual(d.options.map((o) => [o.id, Boolean(o.needsNote)]), [["reply", true], ["block", false], ["close", false], ["drop", false]]);
  assert.throws(() => decisions.decide(dir, d.id, "reply", { by: "alice" }), (e) => e.code === "NOTE_REQUIRED");
  assert.throws(() => decisions.decide(dir, d.id, "reply", { by: "supervisor:1", fromAgent: true, note: "x" }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.recommend(dir, d.id, "reply", { why: "needs data", by: "supervisor:1" });
  assert.equal(decisions.readDecision(dir, d.id).status, "open");
  // An answer by a login outside the maintainers is rejected and reopens the decision.
  decisions.decide(dir, d.id, "reply", { by: "mallory", note: "do it" });
  await tick(engine);
  const reopened = decisions.readDecision(dir, d.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answer, null);
  assert.equal(reopened.voided.reason, "rejected-unauthorized");
  assert.equal(reopened.rejections.length, 1);
});

test("answering block on an issue ask card posts the decision, queues work pause, and does not wake or re-plan on the same tick (#771 AC-2, AC-3)", async (t) => {
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { answeredAt, planJobs } = await import("../workflow/lib/engine/planning.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh({ blockedNotes: [], labels: ["Ready"] });
  engine.mergeGh = gh;
  const d = await ask(engine, "planner", "p1", {}, {});
  decisions.decide(dir, d.id, "block", { by: "alice", note: "wait for Q2" });
  const res = await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
  assert.equal(gh.wrote.comments.length, 1);
  assert.match(String(gh.wrote.comments[0][1] ?? gh.wrote.comments[0].body ?? gh.wrote.comments[0]), /<!-- apm:decision -->/);
  assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue, w.reason]), [["pause", 12, "wait for Q2"]]);
  assert.equal(askEvents(dir, d.id), 0, "block does not wake the worker");
  assert.equal(answeredAt(engine, 12), -Infinity, "block does not count as an answer that triggers re-planning");
  assert.deepEqual(planJobs(engine, { issues: [issue(12, ["Ready"])], prs: [] }), [], "pending pause prevents same-tick re-planning");
  assert.equal(res.started.length, 0, "same tick starts no worker");
});

test("answering close on a planner's ask card records one work close, lifts no Blocked and starts no planner (#1107 AC-1, AC-2, AC-3, AC-5)", async (t) => {
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const d = await ask(engine, "planner", "p1", { options: [{ id: "C", label: "Close #12", does: "close it" }] }, { engineBlocked: true, priorState: "Ready" });
  assert.deepEqual(d.options.map((o) => o.id), ["C", "block", "close"]);
  assert.match(d.options.find((o) => o.id === "close").effect, /closes the issue as not planned/);
  decisions.decide(dir, d.id, "close", { by: "alice", note: "not needed" });
  const res = await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "close");
  assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue, w.by, w.reason]), [["close", 12, "alice", "not needed"]]);
  assert.deepEqual(gh.wrote.states, [], "Blocked is not lifted back to Ready");
  assert.equal(gh.wrote.comments.length, 1);
  assert.equal(askEvents(dir, d.id), 0);
  assert.deepEqual(res.started.filter((s) => s.role === "planner"), [], "no planner starts");
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1, "a second tick posts no second decision comment");
  assert.equal(readWorks(dir).length, 1, "and records no second request");
});

test("answering close on a planner's ask card of a Ready issue queues no planner in the same tick or the next (#1107 AC-3)", async (t) => {
  const { planJobs } = await import("../workflow/lib/engine/planning.mjs");
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.mergeGh = askGh({ blockedNotes: [], labels: ["Ready"] });
  const d = await ask(engine, "planner", "p1", {}, {});
  decisions.decide(dir, d.id, "close", { by: "alice" });
  const res = await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "close");
  assert.deepEqual(res.started.filter((s) => s.job?.role === "planner"), []);
  assert.deepEqual(planJobs(engine, { issues: [issue(12, ["Ready"])], prs: [] }), [], "the pending close covers the issue");
  assert.equal(readWorks(dir).filter((w) => w.action === "close").length, 1);
});

test("a verifier's ask card offers no close option (#1107 AC-1)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  const { openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const v = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, pr: 55, head: "a".repeat(40) }, engine.now());
  assert.ok(!v.options.some((o) => o.id === "close"));
});

test("non-Blocked Ready issue with open ask or waiting binding is not re-picked or woken; GitHub reply dismisses and re-plans (#771 AC-3)", async (t) => {
  const { planState } = await import("../workflow/lib/plan.mjs");
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(decisions.openDecisions(dir).length, 1);
  // Issue stays Ready with a newer updated_at (e.g. from publishing the report): next tick must not re-pick or post ready:.
  const later = new Date(engine.now() + 60_000).toISOString();
  engine.github = { refresh: async () => ({ at: later, issues: [{ ...issue(12, ["Ready"]), updated_at: later }], prs: [] }) };
  const second = await tick(engine);
  assert.equal(second.started.length, 0);
  assert.equal(readEvents(dir).filter((e) => e.kind === "implementer.event" && String(e.key).startsWith("ready:")).length, 0);
  // planState advances `since` on a maintainer comment even when no plan exists yet.
  const st = planState({ number: 99, created_at: "2026-12-06T09:00:00Z", items: [{ login: "alice", bot: false, at: "2026-12-06T10:05:00Z", body: "use approach A" }] }, engine.config);
  assert.equal(st.state, "missing");
  assert.equal(st.since, "2026-12-06T10:05:00Z");
});

test("an answer posts once, wakes the worker once and restores the engine's Blocked to the prior state (AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { priorState: "Working", engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.context.priorState, "Working");
  decisions.decide(dir, d.id, "B", { by: "alice", note: "it is unused" });
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1);
  assert.match(gh.wrote.comments[0][1], /^<!-- apm:decision -->\nMaintainer decision d-\d+ \(by alice\): Drop it — the field goes\.\n\n> it is unused/);
  assert.deepEqual(gh.wrote.states, [[12, "Working"]]);
  assert.equal(askEvents(dir, d.id), 1);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "B");
  await tick(engine);
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1, "later ticks post nothing again");
  assert.equal(askEvents(dir, d.id), 1, "and wake the worker once");
});

test("an implementer option with subscribe keeps it on the card; answering it registers the wait and wakes nothing (#639)", async (t) => {
  const { waitStep } = await import("../workflow/lib/engine/waits.mjs");
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  const options = [{ id: "A", label: "Wait for main", does: "wait until main is green", subscribe: { signal: "main-green", target: null } }, OPTS[1]];
  mem.finish(first, askReport(first, { options }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { priorState: "Working", engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual(d.options[0].subscribe, { signal: "main-green", target: null });
  assert.equal(d.options[1].subscribe, undefined);
  decisions.decide(dir, d.id, "A", { by: "alice" });
  await tick(engine);
  assert.match(gh.wrote.comments[0][1], /The work waits on main-green\./);
  assert.deepEqual(gh.wrote.states, [[12, "Working"]], "Blocked is lifted as before");
  assert.equal(askEvents(dir, d.id), 0, "no wake event, it would clear the wait");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.deepEqual([b.wait.signal, b.wait.target, b.wait.by], ["main-green", null, "maintainer"]);
  assert.match(b.wait.why, new RegExp(`decision ${d.id}`));
  const since = b.wait.since;
  await tick(engine);
  await tick(engine);
  assert.equal(implementers.readBinding(filesState(dir), 12).wait.since, since, "a later tick registers nothing again");
  assert.equal(askEvents(dir, d.id), 0);
  const green = { issues: [], prs: [], main: { oid: "a".repeat(40), ci: "green", failed: [] }, at: new Date(engine.now() + 1000).toISOString() };
  assert.equal((await waitStep(engine, green)).length, 1);
  assert.equal((await waitStep(engine, green)).length, 0, "resumes once");
  assert.equal(implementers.readBinding(filesState(dir), 12).inbox.filter((e) => e.key.startsWith("wait:")).length, 1);
});

test("a planner's answered ask queues exactly one planner job (AC-2)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const snap = { issues: [issue(12, ["Blocked"])], prs: [] };
  const d = await ask(engine, "planner", "p1");
  decisions.decide(dir, d.id, "A", { by: "alice" });
  assert.deepEqual(await askStep(engine, snap), [{ role: "planner", issue: 12, phase: "plan", cause: `decision:${d.id}` }]);
  assert.deepEqual(gh.wrote.states, [[12, "Ready"]], "no prior state recorded: board.unblockTo");
  assert.deepEqual(await askStep(engine, snap), [], "once");
});

test("an answer that fails halfway is retried without repeating the steps already done (AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  decisions.decide(dir, d.id, "A", { by: "alice" });
  const setState = gh.setState;
  gh.setState = () => { throw new Error("GitHub is down"); };
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1);
  assert.deepEqual(decisions.readDecision(dir, d.id).answer.steps, ["comment"]);
  assert.equal(decisions.readDecision(dir, d.id).status, "answered");
  gh.setState = setState;
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1, "the comment is not posted again");
  assert.deepEqual(gh.wrote.states, [[12, "Ready"]]);
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
});

test("a Blocked a person set, and paused work, keep Blocked after an answer (AC-3)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  // The publisher did not set it (it was Blocked already), a person's note came after the card, or the work is paused.
  for (const how of ["not-set-by-engine", "newer-manual-note", "paused"]) {
    const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
    const gh = askGh();
    engine.mergeGh = gh;
    if (how === "paused") engine.store = { runtime: () => [{ kind: "hold", paused: true, issue: 12 }] };
    const d = await ask(engine, "implementer", "r1", {}, how === "not-set-by-engine" ? {} : { engineBlocked: true });
    if (how === "newer-manual-note") gh.issueItems = () => [{ body: "<!-- apm:blocked -->\nmine", at: new Date(Date.parse(d.at) + 5000).toISOString() }];
    decisions.decide(dir, d.id, "A", { by: "alice" });
    await askStep(engine, { issues: [issue(12, ["Blocked"])], prs: [] });
    assert.equal(gh.wrote.comments.length, 1);
    assert.deepEqual(gh.wrote.states, []);
  }
});

test("Give up posts the comment and requests the drop, and lifts nothing (AC-2)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { readDrops } = await import("../workflow/lib/engine/drop.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const d = await ask(engine, "implementer", "r1", { options: undefined });
  decisions.decide(dir, d.id, "drop", { by: "alice" });
  await askStep(engine, { issues: [issue(12, ["Blocked"])], prs: [] });
  assert.equal(gh.wrote.comments.length, 1);
  assert.deepEqual(gh.wrote.states, []);
  assert.deepEqual(readDrops(filesState(dir)).map((x) => [x.issue, x.decision]), [[12, d.id]]);
  assert.equal(askEvents(dir, d.id), 0);
});

test("a plain maintainer comment after the card opened, or a closed issue, dismisses it; the decision comment is agent text (AC-4)", async (t) => {
  const { dismissAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { userSignal } = await import("../workflow/lib/protocol.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const d = await ask(engine, "implementer", "r1");
  const at = (ms) => new Date(Date.parse(d.at) + ms).toISOString();
  const snap = (items) => ({ issues: [{ ...issue(12, ["Blocked"]), items }], prs: [] });
  const agentText = { body: "<!-- apm:decision -->\nMaintainer decision", at: at(1000), login: "alice" };
  assert.deepEqual(dismissAsks(engine, snap([{ body: "earlier", at: at(-1000), login: "alice" }, agentText])), [], "earlier and agent text do not count");
  assert.deepEqual(dismissAsks(engine, snap([{ body: "go on with B", at: at(2000), login: "alice" }])), [d.id]);
  assert.equal(decisions.readDecision(dir, d.id).status, "dismissed");
  const e = await ask(engine, "implementer", "r2");
  assert.deepEqual(dismissAsks(engine, { issues: [], prs: [] }), [e.id], "a closed issue");
  assert.equal(userSignal([agentText], { maintainers: ["alice"], agents: ["claude"] }), null);
});

test("a reply made after the asking turn started but before the card opened dismisses the card (the reply already woke the worker)", async (t) => {
  const { dismissAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const started = new Date(engine.now() - 60_000).toISOString();
  runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", phase: "implement", run: "r1" }, engine.now()), engine.now());
  runs.updateRun(dir, "r1", { times: { started } }, engine.now());
  const d = await ask(engine, "implementer", "r1");
  const reply = { body: "use B", at: new Date(engine.now() - 30_000).toISOString(), login: "alice" };
  assert.ok(Date.parse(reply.at) < Date.parse(d.at), "older than the card");
  assert.deepEqual(dismissAsks(engine, { issues: [{ ...issue(12, ["Blocked"]), items: [reply] }], prs: [] }), [d.id]);
});

test("a card that supersedes an unanswered one keeps its prior state and engine-Blocked record (AC-2)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const a = await ask(engine, "implementer", "r1", {}, { priorState: "Working", engineBlocked: true });
  const b = await ask(engine, "implementer", "r2", {}, {});
  assert.equal(decisions.readDecision(dir, a.id).status, "superseded");
  assert.deepEqual([b.context.priorState, b.context.engineBlocked], ["Working", true]);
});

test("a later report on the issue (the worker went on) dismisses the earlier run's open card", async (t) => {
  const { settleAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const d = await ask(engine, "implementer", "r1");
  settleAsks(engine, { run: "r1", ref: { issue: 12 } }, { role: "implementer", status: "needs-user", needs: "Which?", options: OPTS, issue: 12 }, engine.now());
  assert.equal(decisions.readDecision(dir, d.id).status, "open", "its own run's report keeps its card");
  settleAsks(engine, { run: "r2", ref: { issue: 12, pr: 55 } }, { role: "implementer", status: "awaiting-approval", issue: 12, pr: 55 }, engine.now());
  assert.equal(decisions.readDecision(dir, d.id).status, "dismissed");
});

test("askStep carries out no answer a maintainer did not give, even when route did not reject it", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const d = await ask(engine, "implementer", "r1");
  decisions.decide(dir, d.id, "A", { by: "mallory" });
  await askStep(engine, { issues: [issue(12, ["Blocked"])], prs: [] });
  const reopened = decisions.readDecision(dir, d.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answer, null);
  assert.equal(reopened.voided.reason, "rejected-unauthorized");
  assert.equal(reopened.rejections.length, 1);
  assert.deepEqual([gh.wrote.comments, gh.wrote.states, askEvents(dir, d.id)], [[], [], 0]);
});

test("a Codex decision resumes the same session despite an old bare approval of its native question", async (t) => {
  const { dir, mem, engine, built } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...config, dispatch: { ...config.dispatch, provider: "codex" } };
  engine.mergeGh = askGh();
  const first = (await tick(engine)).started[0].run;
  const agent = mem.byRun(first);
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  // The previous turn ended with a report, but Paseo still lists the async question on the idle agent.
  const q = { id: "q", provider: "codex", name: "request_user_input_async", kind: "question", title: "Question" };
  mem.ask(first, q);
  decisions.decide(dir, d.id, "B", { by: "alice", note: "Use the combined behavior" });
  await tick(engine);
  const revision = runs.listRuns(dir).find((r) => r.session?.previousRun === first);
  assert.equal(revision.state, "starting");
  runs.updateRun(dir, revision.run, { permissions: { q: "approve" } }, engine.now());
  const respond = mem.respondToPermission;
  mem.respondToPermission = () => { throw new Error("disconnected"); };
  await tick(engine);
  assert.equal(runs.readRun(dir, revision.run).state, "starting", "a failed dismissal still blocks delivery");
  mem.respondToPermission = respond;
  await tick(engine);
  await tick(engine);
  assert.deepEqual(mem.list({ labels: { "apm.role": "implementer" } }).map((a) => a.handle.agentId), [agent.handle.agentId]);
  assert.equal(agent.status, "running");
  assert.equal(runs.readRun(dir, revision.run).permissions.q, "deny");
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["q", "deny"]]);
  assert.deepEqual(mem.sent.filter((s) => s.text).map((s) => s.agentId), [agent.handle.agentId]);
  assert.match(built.at(-1).job.turn.events[0].text, /Use the combined behavior/);
});

test("tick: the daily prune runs once per UTC day; a failing prune is recorded, retried next tick, and the tick goes on", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(13, ["Ready"])] });
  const real = stateOf(dir);
  let fail = true;
  let calls = 0;
  engine.state = { ...real, prune: (o) => { calls += 1; if (fail) throw new Error("disk full"); return real.prune(o); } };
  const t1 = await tick(engine);
  assert.deepEqual(t1.errors.map((e) => e.step), ["retention"]);
  assert.equal(real.doc("retention").get(null), null, "a failed prune leaves the day unrecorded");
  fail = false;
  const t2 = await tick(engine);
  assert.deepEqual(t2.errors, []);
  assert.equal(real.doc("retention").get(null).day, new Date(engine.now()).toISOString().slice(0, 10));
  await tick(engine);
  assert.equal(calls, 2, "no third prune the same UTC day");
});

test("acquireLease refuses a second concurrent tick in the same process (same host and pid) (#734)", (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  const now = engine.now();
  const first = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(first.ok, true);
  const second = acquireLease(dir, { now: now + 1000, host: "h1", pid: 111, alive: () => true });
  assert.equal(second.ok, false, "same host and pid must not overlap while the lease is live");
});

test("same reviewer cause launched twice in one tick and across two ticks creates only one job and one run (#734 AC-2, AC-3)", async (t) => {
  const { dir, engine } = setup(t, { issues: [], prs: [] });
  const head = "359149cadcf8dda86894b06756a9f09a74e20493";
  const jobA = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:0", attempt: 1, review: { focus: "f", paths: ["client/**"], head, slot: 0 } };
  // Same cause with differing optional fields (phase set, issue omitted).
  const jobB = { role: "reviewer", pr: 729, phase: "review", cause: "review:pr-729:0:0", attempt: 1, review: { head, slot: 0 } };
  enqueueJobs(dir, [jobA, jobB], engine.now());
  assert.equal(readQueue(dir).length, 1, "one tick: two jobs for the same reviewer cause and head collapse to one queued job");
  // Same PR, slot, and attempt for a different head stays distinct in the queue.
  const jobOtherHead = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:0", attempt: 1, review: { focus: "f", paths: ["client/**"], head: "b".repeat(40), slot: 0 } };
  enqueueJobs(dir, [jobOtherHead], engine.now());
  assert.equal(readQueue(dir).length, 2, "a reviewer job for a different head is not dropped by jobKey");

  // Across two ticks: first run is in `starting` with no `review` field yet and no agent handle.
  const starting = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 296, pr: 729, role: "reviewer", provider: "claude", startedBy: { kind: "engine", cause: "review:pr-729:0:0" }, run: "rv-starting" }, engine.now()), engine.now());
  runs.transition(dir, starting.run, "starting", {}, engine.now());
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  const out = await fill(engine, [jobA, jobB], null);
  assert.equal(out.started.length, 0, "second tick starts no duplicate while first run is in starting without review/handle");
  assert.equal(runs.listRuns(dir, { role: "reviewer", pr: 729 }).length, 1);
});

test("a starting run whose backend.create returns no agent handle fails with a recorded reason instead of staying silently in starting (#734 AC-4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [], prs: [] });
  const head = "359149cadcf8dda86894b06756a9f09a74e20493";
  const job = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:0", attempt: 1, review: { focus: "f", paths: ["client/**"], head, slot: 0 } };
  const origCreate = mem.create.bind(mem);
  mem.create = async () => ({ cwd: dir }); // no agentId

  const { reconcile } = await import("../workflow/lib/engine/tick.mjs");
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  const out = await fill(engine, [job], null);
  assert.equal(out.started.length, 1);
  const r1 = runs.readRun(dir, out.started[0].run);
  assert.equal(r1.state, "failed", "launch transitions to failed when backend.create returns no handle");
  assert.match(r1.note, /no agent handle/i);
  assert.equal(readEvents(dir).some((e) => e.run === r1.run && e.kind === "run.created"), false, "no run.created event without a handle");

  // Also when reconcile retries a starting run's startIntent (after a transient timeout) and backend.create returns no handle.
  const job2 = { role: "reviewer", issue: 296, pr: 729, cause: "review:pr-729:0:1", attempt: 2, review: { focus: "f", paths: ["client/**"], head, slot: 0 } };
  mem.create = async () => { throw new Error("request timed out"); };
  const out2 = await fill(engine, [job2], null);
  assert.equal(out2.started.length, 1);
  const r2Id = out2.started[0].run;
  assert.equal(runs.readRun(dir, r2Id).state, "starting", "transient timeout keeps the run in starting with startIntent");

  mem.create = async () => ({ cwd: dir }); // no agentId on retry
  advance(31_000); // the first start retry waits 30 s
  await reconcile(engine, runs.listRuns(dir), { issues: [issue(296, ["PendingReview"])], prs: [{ ...bare(729, 296), headRefOid: head }] });
  const after = runs.readRun(dir, r2Id);
  assert.equal(after.state, "failed", "reconcile moves a startIntent with no handle to failed instead of leaving it in starting");
  assert.match(after.note, /no agent handle/i);
  mem.create = origCreate;
});

test("unauthorized answers reopen live decisions with rejection history across all four kinds and never replay (#699 AC-2)", async (t) => {
  const { applyDecision, openStallDecisions, handoffDecision } = await import("../workflow/lib/engine/stalled.mjs");
  const { recordStall } = await import("../workflow/lib/engine/stalls.mjs");
  const { dir, engine } = setup(t, { issues: [issue(664, ["PendingReview"]), issue(700, ["Working"])], prs: [bare(695, 664)] });
  const now = engine.now();

  // 1. stalled (verifier retry is maintainerOnly)
  const s1 = recordStall(engine.state, { key: "verifier:695", kind: "verifier", issue: 664, pr: 695, role: "verifier", reason: "verifier failed", retry: { job: { role: "verifier", issue: 664, pr: 695 } } }, now);
  openStallDecisions(engine, null, now);
  const dStall = decisions.openDecisions(dir).find((d) => d.kind === "stalled");
  decisions.decide(dir, dStall.id, "retry", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dStall.id), { authorized: false, now: now + 200 }), []);
  // Second unauthorized attempt appends to rejections without losing the first.
  decisions.decide(dir, dStall.id, "retry", { by: "otheruser", now: now + 300 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dStall.id), { authorized: false, now: now + 400 }), []);
  const reopenedStall = decisions.readDecision(dir, dStall.id);
  assert.equal(reopenedStall.status, "open");
  assert.equal(reopenedStall.answer, null);
  assert.equal(reopenedStall.rejections.length, 2);
  assert.deepEqual(reopenedStall.rejections.map((r) => r.answer.by), ["localuser", "otheruser"]);
  assert.equal(reopenedStall.voided.answer.by, "otheruser");
  assert.equal(readEvents(dir).filter((e) => e.kind === "decision.reopened" && e.id === dStall.id && e.by === "otheruser").length, 1);

  // 2. implementer-handoff
  const s2 = recordStall(engine.state, { key: "implementer:700", kind: "implementer", issue: 700, provider: "codex", reason: "provider gone", ask: "implementer-handoff" }, now);
  const dHandoff = handoffDecision(engine, s2, now, { issues: [{ number: 700, title: "Handoff title" }], prs: [] });
  assert.equal(dHandoff.title, "Handoff title");
  assert.match(dHandoff.question, /^The implementer cannot continue on /);
  assert.doesNotMatch(dHandoff.question, /#700|Handoff title/, "the card title and the brief name the target; the question does not");
  decisions.decide(dir, dHandoff.id, "model-1", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dHandoff.id), { authorized: false, now: now + 200 }), []);
  assert.equal(decisions.readDecision(dir, dHandoff.id).status, "open");
  assert.equal(decisions.readDecision(dir, dHandoff.id).rejections.length, 1);

  // 3. quota
  const { decision: dQuota } = decisions.requestDecision(dir, {
    kind: "quota", key: "quota:claude@2026-12-20T00:00:00Z", target: "provider-claude", ref: null, maintainerOnly: true,
    question: "claude is at 98%. Pause?",
    options: [
      { id: "pause", label: "Pause claude", effect: "pauses claude", maintainerOnly: true },
      { id: "continue", label: "Keep using it", effect: "nothing changes", maintainerOnly: true },
    ],
    context: { provider: "claude", until: "2026-12-20T00:00:00Z" },
  }, now);
  decisions.decide(dir, dQuota.id, "pause", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dQuota.id), { authorized: false, now: now + 200 }), []);
  assert.equal(decisions.readDecision(dir, dQuota.id).status, "open");
  assert.equal(decisions.readDecision(dir, dQuota.id).rejections.length, 1);

  // 4. ask
  const dAsk = await ask(engine, "implementer", "r-ask-1");
  decisions.decide(dir, dAsk.id, "A", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dAsk.id), { authorized: false, now: now + 200 }), []);
  assert.equal(decisions.readDecision(dir, dAsk.id).status, "open");
  assert.equal(decisions.readDecision(dir, dAsk.id).rejections.length, 1);

  // Resolved/lifted stall stays closed and does not reopen even on unauthorized answer.
  const { clearStall } = await import("../workflow/lib/engine/stalls.mjs");
  clearStall(engine.state, s1.key, now + 500, "resolved");
  decisions.decide(dir, dStall.id, "retry", { by: "localuser", now: now + 600 });
  applyDecision(engine, decisions.readDecision(dir, dStall.id), { authorized: false, now: now + 700 });
  assert.equal(decisions.readDecision(dir, dStall.id).status, "applied");
  assert.equal(decisions.readDecision(dir, dStall.id).answer.applied.what, "ignored-lifted");

  clearStall(engine.state, s2.key, now + 500, "resolved");
  decisions.decide(dir, dHandoff.id, "model-1", { by: "localuser", now: now + 600 });
  applyDecision(engine, decisions.readDecision(dir, dHandoff.id), { authorized: false, now: now + 700 });
  assert.equal(decisions.readDecision(dir, dHandoff.id).status, "applied");
  assert.equal(decisions.readDecision(dir, dHandoff.id).answer.applied.what, "ignored-lifted");
});

test("stranded live stalls and weekly quota asks recover with one fresh card; repeated ticks do not duplicate; authorized retry queues one job (#699 AC-3, AC-4)", async (t) => {
  const { applyDecision, openStallDecisions } = await import("../workflow/lib/engine/stalled.mjs");
  const { recordStall, readStalls } = await import("../workflow/lib/engine/stalls.mjs");
  const { weeklyQuotaAsks } = await import("../workflow/lib/engine/quota.mjs");
  const { dir, engine } = setup(t, { issues: [issue(664, ["PendingReview"])], prs: [bare(695, 664)] });
  const now = engine.now();

  // Seed an existing stranded stall: live stall whose only historical decision was applied with rejected-unauthorized.
  recordStall(engine.state, { key: "verifier:695", kind: "verifier", issue: 664, pr: 695, role: "verifier", reason: "verifier failed", retry: { job: { role: "verifier", issue: 664, pr: 695 } } }, now);
  openStallDecisions(engine, null, now);
  const [legacy] = decisions.openDecisions(dir);
  decisions.decide(dir, legacy.id, "retry", { by: "localuser", now: now + 100 });
  decisions.markApplied(dir, legacy.id, "rejected-unauthorized", now + 200);
  assert.equal(decisions.openDecisions(dir).length, 0);

  // Next tick recovers it with exactly one fresh open card while preserving the old rejected record on disk.
  const opened1 = openStallDecisions(engine, null, now + 300);
  assert.equal(opened1.length, 1);
  assert.equal(decisions.readDecision(dir, legacy.id).answer.applied.what, "rejected-unauthorized", "old rejected record preserved");
  assert.equal(decisions.openDecisions(dir).length, 1);
  const [fresh] = decisions.openDecisions(dir);
  assert.notEqual(fresh.id, legacy.id);

  // Repeated ticks do not duplicate cards.
  assert.deepEqual(openStallDecisions(engine, null, now + 400), []);
  assert.equal(decisions.openDecisions(dir).length, 1);

  // Authorized retry queues exactly one job and clears the stall.
  decisions.decide(dir, fresh.id, "retry", { by: "alice", maintainers: ["alice"], now: now + 500 });
  const jobs = applyDecision(engine, decisions.readDecision(dir, fresh.id), { authorized: true, now: now + 600 });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].role, "verifier");
  assert.equal(readStalls(engine.state).length, 0);
  assert.deepEqual(openStallDecisions(engine, null, now + 700), []);

  // Stranded weekly quota ask also recovers once and does not duplicate on repeated ticks.
  const resetsAt = new Date(now + 3 * 24 * 3600_000).toISOString();
  const usage = { v: 1, at: new Date(now).toISOString(), providers: { claude: { status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "7d", label: "Weekly", usedPct: 99, resetsAt }] } } };
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: {} } };
  const q1 = weeklyQuotaAsks(engine, usage, now);
  assert.equal(q1.length, 1);
  decisions.decide(dir, q1[0].decision, "pause", { by: "localuser", now: now + 100 });
  decisions.markApplied(dir, q1[0].decision, "rejected-unauthorized", now + 200);
  const q2 = weeklyQuotaAsks(engine, usage, now + 300);
  assert.equal(q2.length, 1);
  assert.notEqual(q2[0].decision, q1[0].decision);
  assert.equal(decisions.readDecision(dir, q1[0].decision).answer.applied.what, "rejected-unauthorized");
  assert.deepEqual(weeklyQuotaAsks(engine, usage, now + 400), [], "repeated ticks do not duplicate recovered quota ask");
});

test("capacity: permission wait reserves implementer slot under cap=1 + no-new and releases on completion (#700)", async (t) => {
  const { panelState } = await import("../workflow/lib/engine/panel.mjs");
  const { answerPermission } = await import("../workflow/lib/engine/permissions.mjs");
  const { dir, mem, engine, advance, snapshot } = setup(t, {
    issues: [
      issue(665, ["Ready"]),
      issue(678, ["Ready"]),
    ],
    prs: [bare(693, 665), bare(689, 678)],
  });
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, capacity: { ...engine.config.dispatch.capacity, implementer: 1 } },
  };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-700-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now: engine.now });
  engine.store = store;

  const implCap = () => panelState({ config: engine.config, dir, store, now: engine.now() }).capacity.find((c) => c.role === "implementer");

  // Establish two existing implementer bindings.
  enqueueJobs(dir, [
    { role: "implementer", issue: 665, phase: "implement" },
    { role: "implementer", issue: 678, phase: "implement" },
  ], engine.now());
  await tick(engine);
  const seed1 = runs.listRuns(dir, { role: "implementer", issue: 665 }).at(-1);
  assert.equal(seed1.state, "running");
  mem.finish(seed1.run, report({ role: "implementer", issue: 665, pr: 693, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);
  const seed2 = runs.listRuns(dir, { role: "implementer", issue: 678 }).at(-1);
  assert.equal(seed2.state, "running");
  mem.finish(seed2.run, report({ role: "implementer", issue: 678, pr: 689, status: "awaiting-approval", next: "verify", head: "b".repeat(40) }));
  advance(10_000);
  await tick(engine);
  assert.deepEqual(implCap(), { role: "implementer", active: 0, max: 1 });

  // Enable no-new and add a new Ready issue that must stay blocked.
  implementers.settleHandover(engine.state, 665, "a".repeat(40), engine.now());
  implementers.settleHandover(engine.state, 678, "b".repeat(40), engine.now());
  pauseCmd(store, { noNew: true, by: "alice", reason: "drain" });
  snapshot.issues = [issue(665, ["Working"]), issue(678, ["Working"]), issue(701, ["Ready"])];

  // First binding starts ci-fix; the new Ready issue is blocked by no-new.
  implementers.postEvent(engine.state, 665, { key: "ci-fix:693:1", kind: "ci-fix", head: "f".repeat(40), pr: 693, source: "ci", text: "Fix CI" }, engine.now());
  advance(10_000);
  await tick(engine);
  const r1 = runs.listRuns(dir, { role: "implementer", issue: 665 }).at(-1);
  assert.equal(r1.state, "running");
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 701 }).length, 0, "no-new blocks new issue #701");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // First binding hits two pending permission requests -> moves to waiting with waitReason: "permission".
  const ask = (cmd, id) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command: cmd } });
  mem.ask(seed1.run, ask("npm pack a version", "req-1"));
  mem.ask(seed1.run, ask("npm pack b version", "req-2"));
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r1.run).state, "waiting");
  assert.equal(runs.readRun(dir, r1.run).waitReason, "permission");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // Second binding gets sync-main while the first waits for permission: it must stay queued across ticks.
  const before678 = runs.listRuns(dir, { role: "implementer", issue: 678 }).length;
  implementers.postEvent(engine.state, 678, { key: "sync-main:689:1", kind: "sync-main", head: "f".repeat(40), pr: 689, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 678 }).length, before678, "#678 stays queued while #665 waits on permission");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // Answer req-1 on the board and req-2 on the backend (Paseo): still reserved in the answer-to-reconcile window.
  await answerPermission(engine, r1.run, "req-1", "once", { by: "alice", backend: mem });
  mem.answer(seed1.run, "req-2");
  assert.equal(runs.readRun(dir, r1.run).state, "waiting");
  assert.equal(runs.readRun(dir, r1.run).waitReason, "permission");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // Next tick reconciles the first run back to running: no double counting, second binding still queued.
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r1.run).state, "running");
  assert.equal(runs.readRun(dir, r1.run).waitReason, undefined);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 678 }).length, before678, "#678 stays queued after #665 resumes");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });

  // First binding finishes its turn -> releases the slot -> second binding starts sync-main; new issue still blocked.
  mem.finish(seed1.run, report({ run: r1.run, role: "implementer", issue: 665, pr: 693, status: "awaiting-approval", next: "verify", head: "c".repeat(40) }));
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r1.run).state, "reported");
  const r2 = runs.listRuns(dir, { role: "implementer", issue: 678 }).at(-1);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 678 }).length, before678 + 1, "#678 starts once #665 releases the slot");
  assert.equal(r2.state, "running");
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 701 }).length, 0, "no-new still blocks #701");
  assert.deepEqual(implCap(), { role: "implementer", active: 1, max: 1 });
});

test("capacity: cap > 1 allows other runs up to cap and unrelated roles while one waits on permission (#700)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [
      issue(10, ["Ready"]),
      issue(11, ["Ready"]),
      issue(12, ["Ready"]),
    ],
    prs: [bare(20, 99)],
  });
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, capacity: { ...engine.config.dispatch.capacity, implementer: 2, verifier: 1 } },
  };
  // Start first implementer and put it in permission wait.
  enqueueJobs(dir, [{ role: "implementer", issue: 10, phase: "implement" }], engine.now());
  await tick(engine);
  const r10 = runs.listRuns(dir, { role: "implementer", issue: 10 }).at(-1);
  assert.equal(r10.state, "running");
  mem.ask(r10.run, { id: "req-10", provider: "claude", name: "Bash", kind: "tool", input: { command: "npm pack x version" } });
  advance(10_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, r10.run).state, "waiting");
  assert.equal(runs.readRun(dir, r10.run).waitReason, "permission");

  // Enqueue two more implementers and a verifier.
  enqueueJobs(dir, [
    { role: "implementer", issue: 11, phase: "implement" },
    { role: "implementer", issue: 12, phase: "implement" },
    { role: "verifier", issue: 99, pr: 20, phase: "verify" },
  ], engine.now());
  advance(10_000);
  await tick(engine);
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 11 }).at(-1)?.state, "running", "second implementer starts up to cap=2");
  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 12 }).length, 0, "third implementer stays queued at cap=2");
  assert.equal(runs.listRuns(dir, { role: "verifier", pr: 20 }).at(-1)?.state, "running", "unrelated verifier role is unaffected");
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

test("openStallDecisions reconciles pre-existing obsolete stall decisions on restart while respecting holds and current-head failures (#718)", async (t) => {
  const { openStallDecisions } = await import("../workflow/lib/engine/stalled.mjs");
  const { allDecisions, requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
  const { readStalls, recordStall } = await import("../workflow/lib/engine/stalls.mjs");
  const { readQueue } = await import("../workflow/lib/engine/store.mjs");
  const OLD = "a".repeat(40);
  const NEW = "b".repeat(40);
  const pr = {
    number: 715, title: "Fix", state: "OPEN", isDraft: false,
    headRefName: "agent/issue-715", headRefOid: NEW, mergeable: "MERGEABLE",
    labels: [{ name: "PendingReview" }], comments: [], statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
  };
  const { dir, engine, advance } = setup(t, { issues: [issue(715, ["PendingReview"])], prs: [pr] });
  const now = engine.now();

  // Simulate pre-existing state from before restart: lost verifier run with unverifiable head, recorded stall, and open decision d-1.
  const staleRun = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 715, pr: 715, role: "verifier", provider: "claude", run: "75da6afc534a" }, now), now);
  runs.transition(dir, staleRun.run, "starting", { targetHead: null }, now);
  runs.transition(dir, staleRun.run, "lost", { note: "quota resume: The PR head changed or cannot be verified.", routed: { at: new Date(now).toISOString(), next: "stall", by: "engine" } }, now);
  const stall = recordStall(engine.state, {
    key: "verifier:pr-715", kind: "verifier", role: "verifier", issue: 715, pr: 715, run: staleRun.run,
    provider: "claude", reason: "verifier run 75da6afc534a lost",
  }, now);
  const { decision } = requestDecision(engine.state, {
    kind: "stalled", key: `stall:${stall.key}@${stall.at}`, target: "pr-715", ref: { issue: 715, pr: 715 }, run: staleRun.run,
    question: "PR #715 stalled", facts: {}, options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }],
    context: { stall: stall.key, at: stall.at, kind: "verifier" },
  }, now);

  // Without any recovery queued/active/complete, the decision must remain open.
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, now + 1000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === decision.id).status, "open");

  // With a queued recovery job for the PR, a Manual label or runtime hold still prevents dismissal.
  enqueueJobs(dir, [{ role: "verifier", issue: 715, pr: 715, cause: "pending-review" }], now + 2000);
  assert.equal(readQueue(engine.state).length, 1);
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview", "Manual"])], prs: [pr] }, now + 3000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === decision.id).status, "open", "Manual label blocks auto-dismissal");
  engine.store = { runtime: () => [{ id: "h1", kind: "hold", pr: 715, by: "alice", reason: "hold" }] };
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, now + 4000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === decision.id).status, "open", "runtime hold blocks auto-dismissal");
  engine.store = null;

  // Once hold is removed and recovery is queued, openStallDecisions clears the stall and dismisses the decision with evidence.
  advance(5000);
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, engine.now());
  const dismissed = allDecisions(engine.state).find((d) => d.id === decision.id);
  assert.equal(dismissed.status, "dismissed");
  assert.match(dismissed.dismissed.reason, /superseded: verifier stall for unverifiable target head replaced by queued recovery/);
  assert.equal(readStalls(engine.state).length, 0);
  assert.ok(runs.readRun(dir, staleRun.run), "original run record is retained as evidence");

  // Unresolved failure on the CURRENT head (targetHead === NEW) is never dismissed even if a job is queued.
  const currRun = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 715, pr: 715, role: "verifier", provider: "claude", run: "v-curr-fail" }, engine.now()), engine.now());
  runs.transition(dir, currRun.run, "starting", { targetHead: NEW }, engine.now());
  runs.transition(dir, currRun.run, "failed", { note: "crashed", routed: { at: new Date(engine.now()).toISOString(), next: "stall", by: "engine" } }, engine.now());
  const currStall = recordStall(engine.state, {
    key: "verifier:pr-715", kind: "verifier", role: "verifier", issue: 715, pr: 715, run: currRun.run,
    provider: "claude", reason: "verifier failed on current head",
  }, engine.now());
  const opened = openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, engine.now() + 1000);
  assert.equal(opened.length, 1);
  assert.equal(allDecisions(engine.state).find((d) => d.key === `stall:${currStall.key}@${currStall.at}`).status, "open");
  assert.equal(readStalls(engine.state).length, 1);

  // Linked issue via closes-reference outside branch scheme: Manual label or runtime hold on linked issue prevents dismissal.
  const extPr = {
    number: 720, title: "External fix", state: "OPEN", isDraft: false,
    headRefName: "fix/external", headRefOid: NEW, mergeable: "MERGEABLE", closes: [721],
    labels: [{ name: "PendingReview" }], comments: [], statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
  };
  const extRun = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: null, pr: 720, role: "verifier", provider: "claude", run: "v-ext-old" }, engine.now()), engine.now());
  runs.transition(dir, extRun.run, "starting", { targetHead: OLD }, engine.now());
  runs.transition(dir, extRun.run, "lost", { note: "quota resume: The PR head changed or cannot be verified.", routed: { at: new Date(engine.now()).toISOString(), next: "stall", by: "engine" } }, engine.now());
  const extStall = recordStall(engine.state, {
    key: "verifier:pr-720", kind: "verifier", role: "verifier", issue: null, pr: 720, run: extRun.run,
    provider: "claude", reason: "verifier run v-ext-old lost",
  }, engine.now());
  const { decision: extDec } = requestDecision(engine.state, {
    kind: "stalled", key: `stall:${extStall.key}@${extStall.at}`, target: "pr-720", ref: { issue: null, pr: 720 }, run: extRun.run,
    question: "PR #720 stalled", facts: {}, options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }],
    context: { stall: extStall.key, at: extStall.at, kind: "verifier" },
  }, engine.now());
  enqueueJobs(dir, [{ role: "verifier", issue: null, pr: 720, cause: "pending-review" }], engine.now());
  openStallDecisions(engine, { issues: [issue(721, ["PendingReview", "Manual"])], prs: [extPr] }, engine.now() + 2000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === extDec.id).status, "open", "Manual label on linked issue blocks dismissal");
  engine.store = { runtime: () => [{ id: "h-ext", kind: "hold", issue: 721, by: "alice", reason: "hold linked" }] };
  openStallDecisions(engine, { issues: [issue(721, ["PendingReview"])], prs: [extPr] }, engine.now() + 3000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === extDec.id).status, "open", "runtime hold on linked issue blocks dismissal");
  engine.store = null;
  openStallDecisions(engine, { issues: [issue(721, ["PendingReview"])], prs: [extPr] }, engine.now() + 4000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === extDec.id).status, "dismissed", "dismissed once linked issue hold clears");
  assert.notEqual(OLD, NEW);
});

const liveGh = (repo, answers) => ({
  async json(...args) {
    if (args[0] === "api" && Object.hasOwn(answers, args[1])) {
      const v = answers[args[1]];
      if (v instanceof Error) throw v;
      return v;
    }
    return null;
  },
});

test("post-merge sync-main: stale snapshot discards queued sync-main turn without launching or stalling (#711 AC-1)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(612, ["Ready"])],
    prs: [bare(709, 612)],
  });
  // Seed an existing implementer binding.
  enqueueJobs(dir, [{ role: "implementer", issue: 612, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 612, pr: 709, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);
  const before = runs.listRuns(dir, { role: "implementer", issue: 612 }).length;

  // Snapshot is stale (still shows issue and PR open), but live GitHub confirms PR merged and issue closed.
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/709": { number: 709, state: "closed", merged_at: "2026-12-14T12:59:02Z", head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/612": { number: 612, state: "closed", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: [] },
  });
  implementers.postEvent(engine.state, 612, { key: "sync-main:709:1", kind: "sync-main", head: "f".repeat(40), pr: 709, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  const res = await tick(engine);

  assert.equal(runs.listRuns(dir, { role: "implementer", issue: 612 }).length, before, "no sync-main run launched");
  assert.equal(implementers.readBinding(engine.state, 612), null, "binding retired");
  assert.equal(readStalls(engine.state).length, 0, "no stall recorded");
  assert.equal(decisions.openDecisions(dir).length, 0, "no decision opened");
  assert.ok(res.dropped.some((d) => d.job?.issue === 612 && d.job?.phase === "sync-main"), "drop recorded");
});

test("post-merge sync-main: late failed report and no_report settle without stalling or re-creating binding (#711 AC-2)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(612, ["Ready"])],
    prs: [bare(709, 612)],
  });
  enqueueJobs(dir, [{ role: "implementer", issue: 612, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 612, pr: 709, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);

  // Admit a sync-main turn while PR is still open (no live gh yet).
  implementers.postEvent(engine.state, 612, { key: "sync-main:709:late", kind: "sync-main", head: "f".repeat(40), pr: 709, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);
  const syncRun = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  assert.equal(syncRun.phase, "sync-main");
  assert.equal(syncRun.state, "running");

  // Meanwhile PR merges and issue closes; binding was even retired, and the implementer reports failed.
  implementers.unbind(engine.state, 612, engine.now(), "already retired");
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/709": { number: 709, state: "closed", merged_at: "2026-12-14T12:59:02Z", head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/612": { number: 612, state: "closed", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: [] },
  });
  mem.finish(seed.run, report({ run: syncRun.run, role: "implementer", issue: 612, pr: 709, status: "failed", next: "retry", summary: "PR already merged and head branch gone" }));
  advance(10_000);
  await tick(engine);

  const routedRun = runs.readRun(dir, syncRun.run);
  assert.equal(routedRun.routed?.next, "none", "late sync-main failure settled with next=none");
  assert.match(routedRun.note ?? "", /settled without stalling/i);
  assert.equal(implementers.readBinding(engine.state, 612), null, "retired binding is not re-created");
  assert.equal(readStalls(engine.state).length, 0, "no stall recorded");
  assert.equal(decisions.openDecisions(dir).length, 0, "no decision opened");

  // Also cover no_report on a sync-main run when PR merged and issue closed.
  const noRep = runs.createRun(dir, runs.newRun({ repo: engine.repo, issue: 612, pr: 709, role: "implementer", phase: "sync-main" }, engine.now()), engine.now());
  runs.updateRun(dir, noRep.run, { state: "no_report" }, engine.now());
  advance(10_000);
  await tick(engine);
  const routedNoRep = runs.readRun(dir, noRep.run);
  assert.equal(routedNoRep.routed?.next, "none", "late sync-main no_report settled with next=none");
  assert.equal(implementers.readBinding(engine.state, 612), null, "binding still not re-created");
  assert.equal(readStalls(engine.state).length, 0, "no stall recorded for no_report");
});

test("post-merge sync-main: existing implementer stall decision is dismissed on live merge confirmation and closed snapshot, but kept when only PR closed unmerged (#711 AC-3)", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, {
    issues: [issue(612, ["Ready"]), issue(613, ["Ready"])],
    prs: [bare(709, 612), bare(710, 613)],
  });
  // Create a sync-main implementer stall + open decision.
  enqueueJobs(dir, [{ role: "implementer", issue: 612, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 612, pr: 709, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);
  implementers.postEvent(engine.state, 612, { key: "sync-main:709:stall", kind: "sync-main", head: "f".repeat(40), pr: 709, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);
  const syncRun = runs.listRuns(dir, { role: "implementer", issue: 612 }).at(-1);
  mem.finish(seed.run, report({ run: syncRun.run, role: "implementer", issue: 612, pr: 709, status: "failed", next: "retry", summary: "head branch gone" }));
  advance(10_000);
  await tick(engine);
  assert.equal(readStalls(engine.state).length, 1, "stall recorded before live confirmation");
  assert.equal(decisions.openDecisions(dir).length, 1, "decision opened before live confirmation");

  // Next tick still has a stale snapshot (issue and PR still open), but live GitHub confirms merged + closed.
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/709": { number: 709, state: "closed", merged_at: "2026-12-14T12:59:02Z", head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/612": { number: 612, state: "closed", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: [] },
  });
  advance(10_000);
  await tick(engine);
  assert.equal(readStalls(engine.state).length, 0, "obsolete sync-main stall cleared under stale snapshot");
  assert.equal(implementers.readBinding(engine.state, 612), null, "binding retired");
  assert.equal(decisions.openDecisions(dir).length, 0, "existing stall decision dismissed");

  // Snapshot-based implementer stall reconciliation:
  // 1) PR closed unmerged while its issue stays open -> stall must stay.
  const { openStallDecisions } = await import("../workflow/lib/engine/stalled.mjs");
  implementers.stallBinding(engine.state, 613, "manual stall on issue", engine.now());
  openStallDecisions(engine, snapshot, engine.now());
  assert.equal(readStalls(engine.state).length, 1);
  assert.equal(decisions.openDecisions(dir).length, 1);

  snapshot.prs = []; // PR closed unmerged while the issue stays in snapshot.issues
  openStallDecisions(engine, snapshot, engine.now() + 1000);
  assert.equal(readStalls(engine.state).length, 1, "implementer stall kept when issue is still open");
  assert.equal(decisions.openDecisions(dir).length, 1, "decision kept when issue is still open");

  // 2) Issue closes in snapshot -> stall cleared, binding.stall cleared, decision dismissed.
  snapshot.issues = [];
  openStallDecisions(engine, snapshot, engine.now() + 2000);
  assert.equal(readStalls(engine.state).length, 0, "implementer stall cleared when issue closed in snapshot");
  assert.equal(implementers.readBinding(engine.state, 613)?.stall, null, "binding.stall cleared consistently");
  assert.equal(decisions.openDecisions(dir).length, 0, "decision dismissed when issue closed in snapshot");
});

test("post-merge sync-main: open PR or unmerged PR preserves sync-main retry and stall behavior (#711 AC-4)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(614, ["Ready"])],
    prs: [bare(711, 614)],
  });
  enqueueJobs(dir, [{ role: "implementer", issue: 614, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 614 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 614, pr: 711, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));
  advance(10_000);
  await tick(engine);

  // Live GitHub says PR and issue are still open.
  engine.gh = liveGh(engine.repo, {
    "repos/{owner}/{repo}/pulls/711": { number: 711, state: "open", merged_at: null, head: { sha: "a".repeat(40) }, base: { repo: { full_name: engine.repo } } },
    "repos/{owner}/{repo}/issues/614": { number: 614, state: "open", repository_url: `https://api.github.com/repos/${engine.repo}`, labels: ["Working"] },
  });
  implementers.postEvent(engine.state, 614, { key: "sync-main:711:open", kind: "sync-main", head: "f".repeat(40), pr: 711, source: "merge", text: "Sync main" }, engine.now());
  advance(10_000);
  await tick(engine);

  const syncRun = runs.listRuns(dir, { role: "implementer", issue: 614 }).at(-1);
  assert.equal(syncRun.phase, "sync-main", "sync-main turn admitted for open PR");
  assert.equal(syncRun.state, "running");

  mem.finish(seed.run, report({ run: syncRun.run, role: "implementer", issue: 614, pr: 711, status: "failed", next: "retry", summary: "merge conflict in src/app.ts" }));
  advance(10_000);
  await tick(engine);

  assert.equal(runs.readRun(dir, syncRun.run).routed?.next, "stall", "open PR sync-main failure still stalls");
  assert.equal(readStalls(engine.state).length, 1, "stall recorded for open PR");
  assert.equal(decisions.openDecisions(dir).length, 1, "decision opened for open PR");
});

test("skillsDrift gate holds new starts and bound implementer turns without stalling, then resumes once cleared (#369)", async (t) => {
  let drift = [];
  const { dir, mem, engine, advance } = setup(t, {
    issues: [issue(3692, ["Ready"]), issue(3690, ["Backlog"])],
    prs: [bare(4691, 3692), bare(4690, 3690)],
    cfg: { dispatch: { capacity: { implementer: 2 } } },
  });
  engine.skillsDrift = () => drift;

  // Bind an implementer on the second issue before drift begins.
  enqueueJobs(dir, [{ role: "implementer", issue: 3692, phase: "implement" }], engine.now());
  await tick(engine);
  const seed = runs.listRuns(dir, { role: "implementer", issue: 3692 }).at(-1);
  mem.finish(seed.run, report({ role: "implementer", issue: 3692, pr: 4691, status: "awaiting-approval", next: "verify", head: "a".repeat(40) }));

  // Skills drift starts: a revise event arrives for the bound implementer, and a verifier is queued.
  drift = [{ provider: "claude", scope: "user", count: 2, installed: "0.1.0", cli: "0.2.0", detail: "claude (2 unit(s) built for 0.1.0, CLI is 0.2.0)" }];
  implementers.postEvent(engine.state, 3692, { key: "revise:4691:1", kind: "revise", head: null, pr: 4691, source: "maintainer", text: "Fix nit" }, engine.now());
  enqueueJobs(dir, [{ role: "verifier", issue: 3690, pr: 4690, cause: "test-drift" }], engine.now());

  // Tick 1: skills drift active -> nothing starts, queued verifier carries selfClearing: true, bound implementer waits quietly (no pin stall).
  advance(10_000);
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0, "no runs start while skills drift is active");
  assert.equal(readStalls(engine.state).length, 0, "skills drift never stalls bound implementers");
  assert.equal(decisions.openDecisions(dir).length, 0, "skills drift opens no decisions");
  const q1 = readQueue(dir).find((e) => e.job.pr === 4690);
  assert.ok(q1, "queued verifier remains in queue");
  assert.equal(q1.selfClearing, true);
  assert.match(q1.reasons.join("; "), /skills drift:/);

  // Tick 2: drift clears -> queued verifier and bound implementer turn both admit and start.
  drift = [];
  advance(10_000);
  const t2 = await tick(engine);
  assert.ok(t2.started.some((s) => s.job.role === "verifier" && s.job.pr === 4690), "queued verifier starts once drift clears");
  assert.ok(t2.started.some((s) => s.job.role === "implementer" && s.job.issue === 3692), "bound implementer turn starts once drift clears");
});

test("verifier doctor failure during or after hot update auto-retries once, then stalls on repeat or persistent non-drift failure (#369)", async (t) => {
  // Case A: mid-flight verifier fails doctor while skillsDrift is still active -> queued as doctor-retry:<run>, held until drift clears, then runs.
  {
    let drift = [];
    const { dir, mem, engine, advance } = setup(t, {
      issues: [issue(3693, ["PendingReview"])],
      prs: [bare(4693, 3693)],
    });
    engine.skillsDrift = () => drift;
    engine.offlineDoctorOk = () => false;

    enqueueJobs(dir, [{ role: "verifier", issue: 3693, pr: 4693, cause: "initial" }], engine.now());
    await tick(engine);
    const v1 = runs.listRuns(dir, { role: "verifier", pr: 4693 }).at(-1);
    assert.equal(v1.state, "running");

    // Hot update happens mid-flight: skills drift appears, verifier fails doctor.
    drift = [{ provider: "claude", scope: "user", count: 1, installed: "0.1.0", cli: "0.2.0", detail: "claude (1 unit(s) built for 0.1.0, CLI is 0.2.0)" }];
    mem.finish(v1.run, report({ run: v1.run, role: "verifier", issue: 3693, pr: 4693, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);

    assert.equal(runs.readRun(dir, v1.run).routed?.next, "retry", "doctor failure during drift routes to retry");
    assert.equal(readStalls(engine.state).length, 0, "no stall recorded during drift");
    assert.equal(decisions.openDecisions(dir).length, 0, "no maintainer decision opened");
    const q = readQueue(dir);
    assert.equal(q.length, 1);
    assert.equal(q[0].job.cause, `doctor-retry:${v1.run}`);
    assert.equal(q[0].selfClearing, true);

    // Drift clears -> doctor-retry runs.
    drift = [];
    advance(10_000);
    await tick(engine);
    const v2 = runs.listRuns(dir, { role: "verifier", pr: 4693 }).at(-1);
    assert.notEqual(v2.run, v1.run);
    assert.equal(v2.startedBy?.cause, `doctor-retry:${v1.run}`);

    // If the doctor-retry run ALSO fails doctor (even with offlineDoctorOk true), it must stall (bounded to 1 auto-retry).
    engine.offlineDoctorOk = () => true;
    mem.finish(v2.run, report({ run: v2.run, role: "verifier", issue: 3693, pr: 4693, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);
    assert.equal(runs.readRun(dir, v2.run).routed?.next, "stall", "second doctor failure stalls normally");
    assert.equal(readStalls(engine.state).length, 1);
    assert.equal(decisions.openDecisions(dir).length, 1);
  }

  // Case B: drift already cleared before route() runs (skillsDrift empty, offlineDoctorOk true) -> auto-retries once immediately.
  {
    const { dir, mem, engine, advance } = setup(t, {
      issues: [issue(3694, ["PendingReview"])],
      prs: [bare(4694, 3694)],
    });
    engine.skillsDrift = () => [];
    engine.offlineDoctorOk = () => true;

    enqueueJobs(dir, [{ role: "verifier", issue: 3694, pr: 4694, cause: "initial" }], engine.now());
    await tick(engine);
    const v1 = runs.listRuns(dir, { role: "verifier", pr: 4694 }).at(-1);
    mem.finish(v1.run, report({ run: v1.run, role: "verifier", issue: 3694, pr: 4694, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);

    assert.equal(runs.readRun(dir, v1.run).routed?.next, "retry");
    assert.equal(readStalls(engine.state).length, 0);
    const v2 = runs.listRuns(dir, { role: "verifier", pr: 4694 }).at(-1);
    assert.equal(v2.startedBy?.cause, `doctor-retry:${v1.run}`);
    assert.equal(v2.state, "running");
  }

  // Case C: persistent non-drift doctor failure (skillsDrift empty, offlineDoctorOk false) -> stalls immediately.
  {
    const { dir, mem, engine, advance } = setup(t, {
      issues: [issue(3695, ["PendingReview"])],
      prs: [bare(4695, 3695)],
    });
    engine.skillsDrift = () => [];
    engine.offlineDoctorOk = () => false;

    enqueueJobs(dir, [{ role: "verifier", issue: 3695, pr: 4695, cause: "initial" }], engine.now());
    await tick(engine);
    const v1 = runs.listRuns(dir, { role: "verifier", pr: 4695 }).at(-1);
    mem.finish(v1.run, report({ run: v1.run, role: "verifier", issue: 3695, pr: 4695, status: "failed", next: "retry", summary: "apm-flow doctor failed; run apm-setup" }));
    advance(10_000);
    await tick(engine);

    assert.equal(runs.readRun(dir, v1.run).routed?.next, "stall");
    assert.equal(readStalls(engine.state).length, 1);
    assert.equal(decisions.openDecisions(dir).length, 1);
  }
});

test("#703: open implementer ask decision blocks merge refusal, snapshot conflict, and automatic turn dispatch; continue wakes once, hold stays parked, settled routes new conflicts", async (t) => {
  const head = "a".repeat(40);
  const base1 = "1".repeat(40);
  const base2 = "2".repeat(40);
  let snapBase = base1;
  let mergeable = "CONFLICTING";
  const prObj = () => ({
    ...bare(730, 703),
    headRefOid: head,
    mergeable,
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviewItems: [{ login: "alice", approved: true, commit: head, at: "2026-12-06T09:00:00Z" }],
    comments: [],
  });
  let phase = "pick";
  const currentIssue = () => issue(703, [phase === "pick" ? "Ready" : "PendingReview"]);
  const currentPrs = () => (phase === "pick" ? [] : [prObj()]);
  const { dir, mem, engine, advance } = setup(t, {
    issues: [currentIssue()],
    prs: currentPrs(),
  });
  engine.github = {
    refresh: () => ({
      at: new Date(engine.now()).toISOString(),
      defaultBranch: "main",
      defaultBranchOid: snapBase,
      main: { ci: "green", failed: [] },
      issues: [currentIssue()],
      prs: currentPrs(),
    }),
  };
  engine.mergeGh = {
    ...askGh({ blockedNotes: [], labels: ["Blocked"] }),
    json: (...args) => {
      if (args[0] === "api" && String(args[1]).includes("/compare/")) return { behind_by: 1 };
      return { state: "open", labels: [{ name: "Blocked" }] };
    },
    api: () => { throw new Error("Merge conflict between base and head (HTTP 422)"); },
    gh: () => { throw new Error("Merge conflict between base and head (HTTP 422)"); },
  };

  // Start and bind the implementer via the normal initial turn, then hand over to PendingReview.
  const t0 = await tick(engine);
  const initRun = t0.started[0].run;
  advance(5_000);
  mem.finish(initRun, report({
    run: initRun, role: "implementer", issue: 703, pr: 730,
    status: "awaiting-approval", next: "verify", needs: null, head, summary: "initial PR",
  }), new Date(engine.now()).toISOString());
  advance(5_000);
  await tick(engine);

  // Switch snapshot to PendingReview + CONFLICTING; snapshot conflict starts a sync-main turn.
  phase = "review";
  advance(5_000);
  const t1 = await tick(engine);
  const syncStart = t1.started.find((s) => s.job.role === "implementer" && s.job.turn?.kind === "sync-main");
  assert.ok(syncStart, "snapshot conflict starts a sync-main turn");
  const run1 = syncStart.run;

  // Implementer stops with needs-user (options: A = continue, B = hold on main-green).
  const holdOpts = [
    { id: "A", label: "Continue", does: "retry the sync" },
    { id: "B", label: "Wait for main", does: "park until main is green", subscribe: { signal: "main-green" } },
  ];
  advance(5_000);
  mem.finish(initRun, report({
    run: run1, role: "implementer", issue: 703, pr: 730,
    status: "needs-user", next: "maintainer", needs: "Permission denied during sync-main",
    options: holdOpts,
  }), new Date(engine.now()).toISOString());

  // Tick 2: route opens ask decision; same tick's merge/conflict/fill must NOT start another turn.
  advance(5_000);
  const t2 = await tick(engine);
  assert.equal(t2.started.length, 0, "no second turn started in the same tick");
  const [askDec] = decisions.openDecisions(dir);
  assert.equal(askDec?.kind, "ask");
  assert.equal(askDec?.target, "issue-703");
  assert.equal(implementers.readBinding(filesState(dir), 703).inbox.length, 0);

  // Defense-in-depth: even if an automatic event is manually in the inbox while ask is open, dispatchTurns does not launch it.
  implementers.postEvent(filesState(dir), 703, {
    key: `sync-main:${head}`, kind: "sync-main", head, source: "engine", pr: 730, text: "auto merge refusal",
  }, engine.now());
  advance(5_000);
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 0, "automatic inbox event does not launch while ask decision is open");
  assert.equal(decisions.openDecisions(dir).length, 1, "ask decision remains open");

  // Clear the synthetic automatic event and answer with B (hold/subscribe): binding stays parked, no turn starts.
  implementers.editBinding(filesState(dir), 703, (b) => ({ ...b, inbox: [] }));
  decisions.decide(dir, askDec.id, "B", { by: "alice" });
  advance(5_000);
  const t4 = await tick(engine);
  assert.equal(t4.started.length, 0, "hold/subscribe answer keeps binding parked");
  assert.ok(implementers.readBinding(filesState(dir), 703).wait, "binding is parked on wait");

  // Clear wait, open a second ask, and answer with A (continue): wakes the bound session once.
  implementers.clearWait(filesState(dir), 703, "maintainer", engine.now());
  const { openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const ask2 = openAsk(engine, { run: "r-ask-2", ref: { issue: 703, pr: 730 }, delivery: { published: { engineBlocked: true } } }, {
    role: "implementer", status: "needs-user", needs: "Continue?", options: holdOpts, issue: 703, pr: 730,
  }, engine.now());
  decisions.decide(dir, ask2.id, "A", { by: "alice" });
  advance(5_000);
  const t5 = await tick(engine);
  assert.equal(t5.started.length, 1, "authorized continue answer wakes the bound session once");
  const run2 = t5.started[0].run;

  // Finish run2 cleanly, then advance base to base2: a new conflict routes normally after settlement.
  advance(5_000);
  mem.finish(initRun, report({
    run: run2, role: "implementer", issue: 703, pr: 730,
    status: "awaiting-approval", next: "verify", needs: null, head, summary: "synced",
  }), new Date(engine.now()).toISOString());
  advance(5_000);
  await tick(engine);
  snapBase = base2;
  advance(5_000);
  const t6 = await tick(engine);
  assert.equal(t6.started.some((s) => s.job.role === "implementer" && s.job.turn?.kind === "sync-main"), true, "new conflict routes after settlement");
});

// A suspended implementer on agy:gemini (quota out for 5 hours) in a profile that also has claude.
async function mixedSuspended(t) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, mem, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, LONG);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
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

test("run.created carries why for a balancer pick and none for a plain first choice (#838 AC-5)", async (t) => {
  const { dir, engine } = setup(t, { issues: [], prs: [] });
  const { fill } = await import("../workflow/lib/engine/queue.mjs");
  engine.config = { ...config, balancer: { enabled: true, loadWeight: 10, unknownHeadroom: 50 }, dispatch: { ...config.dispatch, providers: ["claude", "codex"], roles: { verifier: ["claude", "codex"] }, capacity: { verifier: 2 } } };
  const out = await fill(engine, [{ role: "verifier", issue: 296, pr: 729, cause: "verify:pr-729", attempt: 1 }], null);
  assert.equal(out.started.length, 1);
  const created = readEvents(dir, { run: out.started[0].run }).find((e) => e.kind === "run.created");
  assert.equal(created.provider, "claude");
  assert.equal(created.why, "balancer: claude: 50% headroom, load 0");
  engine.config = { ...engine.config, balancer: { enabled: false } };
  const plain = await fill(engine, [{ role: "verifier", issue: 297, pr: 730, cause: "verify:pr-730", attempt: 1 }], null);
  const plainCreated = readEvents(dir, { run: plain.started[0].run }).find((e) => e.kind === "run.created");
  assert.equal("why" in plainCreated, false);
});

test("tick: an active quiesce marker takes the lease, runs no step and frees the lease; an expired marker is ignored", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  const now = engine.now();
  startQuiesce(dir, { reason: "hot-update", forMs: 60_000, now });
  const r = await tick(engine);
  assert.deepEqual([r.skipped, r.reason, r.errors], ["quiesced", "hot-update", []]);
  assert.equal(readHealth(dir), null, "no step ran: engine.json is not written");
  assert.equal(leaseFree(dir, now), true, "the lease is released");
  // Past `until` the marker is ignored and the tick runs.
  startQuiesce(dir, { reason: "hot-update", forMs: 60_000, now: now - 120_000 });
  const again = await tick(engine);
  assert.equal(again.skipped, undefined);
  assert.ok(readHealth(dir));
  endQuiesce(dir);
  assert.equal(quiesced(dir, now), null);
});

test("tick: the permission broker answers while the engine is quiesced, also in the tick itself", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  startQuiesce(dir, { forMs: 60_000, now: engine.now() });
  const r = await brokerPass(engine);
  assert.equal(typeof r.runs, "number");
  const skipped = await tick(engine);
  assert.equal(skipped.skipped, "quiesced");
  assert.equal(typeof skipped.brokered.runs, "number", "a quiesced tick still brokers");
  const failing = await quiescedTick(dir, engine.now(), () => { throw new Error("no daemon"); });
  assert.deepEqual([failing.skipped, failing.brokered], ["quiesced", null]);
});

test("quiesce: the command marks every repository of the machine and starts the window after the wait", (t) => {
  const { dir } = setup(t, { launcher: false });
  const other = path.join(path.dirname(dir), `other-${path.basename(dir)}`);
  fs.mkdirSync(other, { recursive: true });
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  fs.writeFileSync(path.join(other, "state.json"), `${JSON.stringify({ v: 5 })}\n`);
  assert.ok(engineStateDirs(dir).includes(other));
  const lease = acquireLease(other, { now: Date.now(), host: "h1", pid: 111, alive: () => true });
  assert.equal(lease.ok, true);
  const args = (list) => ({ flag: (n) => list.includes(n), option: (n, fb) => (list.includes(n) ? list[list.indexOf(n) + 1] : fb) });
  let first = null;
  const sleep = () => {
    first ??= quiesced(dir)?.at;
    assert.ok(quiesced(other), "the other repository is marked while we wait");
    releaseLease(other, lease.lease);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  };
  const r = quiesceCommand(dir, args(["--for", "15m", "--wait", "--reason", "hot-update"]), { sleep });
  assert.match(r.out, /quiesced until .*, 2 repositories\nno tick is running/);
  assert.ok(Date.parse(quiesced(dir).at) > Date.parse(first), "the marker was written again after the wait");
  assert.ok(quiesced(other));
  assert.match(quiesceCommand(dir, args(["--off"])).out, /removed/);
  assert.equal(quiesced(other), null);
});

test("quiesce: waitLeaseFree returns once the lease is free and false at the timeout", async (t) => {
  const { dir, engine } = setup(t, { launcher: false });
  let now = engine.now();
  const held = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(held.ok, true);
  assert.equal(leaseFree(dir, now, { host: "h1", alive: () => false }), true, "a dead holder on this host frees the lease");
  assert.equal(leaseFree(dir, now, { host: "h2", alive: () => false }), false, "another host's holder is trusted until the lease expires");
  const clock = { now: () => now, sleep: (ms) => { now += ms; if (now >= engine.now() + 3_000) releaseLease(dir, held.lease); } };
  assert.equal(waitLeaseFree(dir, { timeoutMs: 10_000, pollMs: 1_000, ...clock }), true);
  now = engine.now();
  const held2 = acquireLease(dir, { now, host: "h1", pid: 111, alive: () => true });
  assert.equal(held2.ok, true);
  assert.equal(waitLeaseFree(dir, { timeoutMs: 3_000, pollMs: 1_000, now: () => now, sleep: (ms) => { now += ms; } }), false);
});

test("tick: an implementer whose design-review report was refused stalls with the refusal named", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.gh = { json: (...args) => (args[0] === "pr" && args[1] === "view" ? { isDraft: false } : null) };
  const run = (await tick(engine)).started[0].run;
  const refused = "```apm-report\n" + JSON.stringify({ v: 1, run, role: "implementer", issue: 12, pr: 30, status: "design-review", next: "maintainer", needs: null, summary: "d" }) + "\n```";
  for (let i = 0; i < 3; i++) {
    mem.finish(run, refused);
    advance(30_000);
    await tick(engine);
  }
  assert.equal(runs.readRun(dir, run).state, "no_report");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.match(b.stall.reason, /no report from the implementer session after 2 re-asks/);
  assert.match(b.stall.reason, /its report was refused: PR #30 is Ready for review, so its design is accepted/);
});

// A start that fails on the connection is retried by the engine; a stalled card opens only after the last retry.
async function startingPlanner(t, failures) {
  const { sessionPolicy } = await import("../workflow/lib/engine/recovery.mjs");
  const env = setup(t, { issues: [issue(13, ["Backlog"])] });
  const decision = { provider: "claude", model: null, thinking: "medium", permission: { policy: "read", caps: ["read", "gh-read"], mode: "plan" }, paseo: { provider: "claude", model: "", thinking: "medium" } };
  const job = { role: "planner", issue: 13, phase: "plan" };
  const r = runs.createRun(env.dir, runs.newRun({ repo: "acme/widgets", issue: 13, role: "planner", phase: "plan", provider: "claude", run: "retry-1", backend: { kind: "memory" } }, env.engine.now()), env.engine.now());
  runs.transition(env.dir, r.run, "starting", { startIntent: { job, decision }, sessionPolicy: sessionPolicy(env.engine.config, decision, "planner") }, env.engine.now());
  const create = env.mem.create.bind(env.mem);
  const errors = [...failures];
  const calls = [];
  env.mem.create = (spec) => { calls.push(spec.idempotencyKey); const e = errors.shift(); if (e) throw new Error(e); return create(spec); };
  return { ...env, run: r.run, calls };
}

test("a start that fails twice on the connection is retried after each delay and then runs, with no stall (#1141 AC-1)", async (t) => {
  const { dir, engine, advance, run, calls } = await startingPlanner(t, ["Transport closed (code 1006)", "cannot list modes of claude: Transport not connected"]);
  await tick(engine);
  const first = runs.readRun(dir, run);
  assert.equal(first.state, "starting");
  assert.match(first.note, /^waiting: start retry 1 of 2 after: Transport closed/);
  advance(31_000);
  await tick(engine);
  assert.match(runs.readRun(dir, run).note, /start retry 2 of 2/);
  advance(121_000);
  await tick(engine);
  const done = runs.readRun(dir, run);
  assert.equal(done.state, "running");
  assert.equal(done.attempt, 1);
  assert.deepEqual(calls, [run, run, run], "every retry reuses the idempotency key");
  assert.deepEqual(decisions.openDecisions(dir), []);
  assert.equal(readStalls(filesState(dir)).length, 0);
});

test("three failed starts leave the run failed and open one stalled card that lists every error (#1141 AC-2)", async (t) => {
  const { dir, engine, advance, run } = await startingPlanner(t, ["Transport closed (code 1006)", "websocket disconnected", "Transport not connected"]);
  await tick(engine);
  advance(31_000);
  await tick(engine);
  advance(121_000);
  await tick(engine);
  const failed = runs.readRun(dir, run);
  assert.equal(failed.state, "failed");
  assert.deepEqual(failed.startRetries.map((x) => x.error), ["Transport closed (code 1006)", "websocket disconnected", "Transport not connected"]);
  const open = decisions.openDecisions(dir);
  assert.deepEqual(open.map((d) => d.kind), ["stalled"]);
  assert.match(JSON.stringify(open[0]), /start failed after 3 tries: 1\) Transport closed \(code 1006\) 2\) websocket disconnected 3\) Transport not connected/);
});

test("a start error that is not a connection error fails at once, with no retry (#1141 AC-3)", async (t) => {
  const { dir, engine, run, calls } = await startingPlanner(t, ["confinement failed: bad rule"]);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "failed");
  assert.equal(calls.filter((key) => key === run).length, 1);
  assert.equal(runs.readRun(dir, run).startRetries?.length ?? 0, 0);
});

test("no start retry runs before retryAt, or on a tick where the host does not answer (#1141 AC-4)", async (t) => {
  const { dir, mem, engine, advance, run, calls } = await startingPlanner(t, ["Transport closed (code 1006)"]);
  await tick(engine);
  advance(10_000);
  await tick(engine);
  assert.equal(calls.length, 1, "before retryAt");
  advance(30_000);
  const list = mem.list.bind(mem);
  mem.list = () => { throw new Error("Transport not connected"); };
  await tick(engine).catch(() => {});
  assert.equal(calls.length, 1, "the host did not answer");
  mem.list = list;
  await tick(engine);
  assert.equal(calls.length, 2);
  assert.equal(runs.readRun(dir, run).state, "running");
});
