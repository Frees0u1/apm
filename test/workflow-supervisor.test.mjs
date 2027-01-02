// Supervisor modes (idle | copilot | autopilot), runtime switching, event selection, PR approval proof,
// lease-based retry/escalation, and stale-target reverify.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateValue } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { briefSupervisor, brokerSupervisor, findSupervisor, supervisorBrief } from "../workflow/lib/engine/supervisor-agent.mjs";
import { allowWorkerGated, approvePrGated } from "../workflow/lib/supervisor-gates.mjs";
import {
  buildSupervisorPanel,
  commitSupervisorDelivery,
  deliveryOf,
  evaluateSupervisor,
  markEventsDelivered,
  permissionFact,
  prApprovalProof,
  reconcileSupervisorEvents,
  recoverableStaleTarget,
  selectSupervisorEvents,
} from "../workflow/lib/engine/supervisor.mjs";
import { runSupervisorCli } from "../workflow/lib/supervisor-cli.mjs";
import { bindAuthorizedAgent, clearAuthorizedAgent, isAuthorizedAgent, readMode, setMode, supervisorModeOf } from "../workflow/lib/supervisor-mode.mjs";
import { claimSession, readSession } from "../workflow/lib/supervisor-session.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { upgradeProfiles } from "../workflow/lib/config/upgrade.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { createRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-15T10:00:00Z");

function seedRepoBase(dir, yamlText = "maintainers:\n  - alice\n", branch = "main") {
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", branch);
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  fs.mkdirSync(path.join(dir, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".github", "apm", "config.yml"), yamlText);
  git("add", ".github/apm/config.yml");
  git("commit", "-m", "base config");
  const sha = git("rev-parse", "HEAD");
  writeRepoBase(dir, { branch, sha });
  return sha;
}

test("supervisor-mode: runtime switch is the single source of truth, takes effect immediately, and rejects invalid modes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-mode-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(supervisorModeOf(base, dir), "copilot");
  assert.throws(() => setMode(dir, "turbo"), /idle, copilot, autopilot/);

  const rec = setMode(dir, "idle", { by: "alice", now: T0 });
  assert.equal(rec.mode, "idle");
  assert.equal(readMode(dir).by, "alice");
  assert.equal(supervisorModeOf(base, dir), "idle");

  setMode(dir, "autopilot", { by: "alice", now: T0 + 1000 });
  assert.equal(supervisorModeOf(base, dir), "autopilot");
  
  setMode(dir, "copilot", { by: "alice", now: T0 + 2000 });

  assert.deepEqual(validateValue({ supervisor: { provider: "claude", model: "sonnet", effort: "medium" } }).errors, []);
  assert.equal(validateValue({ supervisor: { mode: "idle" } }).warnings.length, 1, "mode is runtime-only, not profile config");
});

test("supervisor migration: upgradeProfiles migrates overseer config/mode/rules/grants and overseer.json migrates to supervisor-session.json", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-mig-"));
  const stateDir = path.join(home, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const store = new ConfigStore({ root: home, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: stateDir } });
  fs.mkdirSync(path.dirname(store.machineProfileFile("default")), { recursive: true });
  fs.mkdirSync(store.dir, { recursive: true });
  fs.writeFileSync(store.machineProfileFile("default"), [
    "overseer:",
    "  provider: claude",
    "  model: sonnet",
    "  mode: on",
    "permissions:",
    "  rules:",
    "    overseer:",
    "      - match: 'Bash(gh status)'",
    "        decision: allow",
  ].join("\n") + "\n");
  fs.writeFileSync(store.permissionsFile, "grants:\n  - id: g-1\n    role: overseer\n    pattern: 'Bash(echo:*)'\n    by: alice\n    at: '2026-12-15T00:00:00Z'\n");
  fs.writeFileSync(path.join(home, "settings.yml"), "profiles: {default: default}\n");

  const upgraded = upgradeProfiles(store, T0, { stateDir });
  assert.equal(upgraded.length, 2);
  assert.equal(readMode(stateDir)?.mode, "autopilot", "legacy overseer.mode=on migrated to runtime supervisor-mode.json");
  const profileText = fs.readFileSync(store.machineProfileFile("default"), "utf8");
  assert.ok(!profileText.includes("overseer:"), "overseer block removed");
  assert.ok(profileText.includes("supervisor:"), "migrated to supervisor block");
  assert.ok(!profileText.includes("mode: on"), "mode removed from profile");
  assert.ok(fs.readFileSync(store.permissionsFile, "utf8").includes("role: supervisor"), "grant role migrated");

  // Legacy overseer.json migrates automatically to supervisor-session.json on first read.
  fs.writeFileSync(path.join(stateDir, "overseer.json"), JSON.stringify({ id: "old1", host: "h", since: "2026-12-15T00:00:00Z", seen: "2026-12-15T00:00:00Z" }));
  assert.equal(readSession(stateDir)?.id, "old1");
  assert.ok(fs.existsSync(path.join(stateDir, "supervisor-session.json")));
  assert.ok(!fs.existsSync(path.join(stateDir, "overseer.json")));
});

test("supervisor live switch: idle stops all events and archives agent; copilot advises in report.language; autopilot delivers events", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-live-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mem = memoryBackend();
  const config = { ...base, root: dir, report: { language: "zh-CN" } };
  const engine = { dir, config, repo: "acme/widgets", now: () => T0, backends: { memory: mem }, launcher: { backend: "memory" } };

  const d = decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:1", target: "issue-12", ref: { issue: 12 }, question: "Stuck?",
    options: [{ id: "retry", label: "Retry", effect: "retries" }, { id: "hold", label: "Hold", effect: "holds" }],
  }, T0).decision;

  // Idle: 0 cost, no agent created, nothing briefed.
  setMode(dir, "idle", { by: "alice", now: T0 });
  assert.deepEqual(await briefSupervisor(engine), { off: true });
  assert.equal(mem.list({ labels: { "apm.role": "supervisor" } }).length, 0);

  // Switch live to copilot: wakes agent with report.language (zh-CN) and refuses agent decide.
  setMode(dir, "copilot", { by: "alice", now: T0 + 1000 });
  const copilotRun = await briefSupervisor(engine);
  assert.equal(copilotRun.created, true);
  assert.match(mem.agents.get(copilotRun.agentId).spec.prompt, /in zh-CN \(report\.language\)/);
  assert.throws(() => decisions.decide(dir, d.id, "retry", { fromAgent: true, supervisorMode: supervisorModeOf(config, dir) }), { code: "SUPERVISOR_MODE" });
  const rec = decisions.recommend(dir, d.id, "retry", { why: "建议重试", by: "supervisor:1", supervisorMode: supervisorModeOf(config, dir) });
  assert.equal(rec.recommendation.why, "建议重试");

  // Switch live back to idle: archives engine agent immediately.
  setMode(dir, "idle", { by: "alice", now: T0 + 2000 });
  const offRes = await briefSupervisor(engine);
  assert.equal(offRes.archived, copilotRun.agentId);

  // Brief text in autopilot mentions unattended gates and report.language.
  assert.match(supervisorBrief({ repo: "a/b", mode: "autopilot", language: "zh-CN" }), /autopilot.*unattended.*zh-CN/s);
});

test("supervisor event selection: idle returns empty; copilot skips review/idle/quota; autopilot selects all", () => {
  const now = T0;
  const at = new Date(now - 7000).toISOString();
  const provider = { name: "p1", quota: { windows: [{ name: "Session", usedPercent: 80, resetsAt: new Date(now + 1_200_000).toISOString() }] }, status: { available: true } };
  const panel = {
    providers: [provider],
    paused: [{ issue: 2 }],
    permissions: [{ run: "a", request: "req-a", at }, { run: "b", request: "req-b", at: new Date(now).toISOString() }],
    decisions: [{ id: "d-7" }],
    stalls: [{ key: "s", at }],
    toApprove: [{ pr: 8, head: "1234567" }],
  };
  const snap = {
    issues: [1, 2].map((number) => ({ number, labels: ["Blocked"] })),
    prs: [{ number: 8, headRefOid: "1234567" + "0".repeat(33) }],
  };

  assert.equal(selectSupervisorEvents(panel, snap, {}, now, { mode: "idle" }).out.length, 0);
  const copilotOut = selectSupervisorEvents(panel, snap, {}, now, { mode: "copilot" }).out;
  assert.deepEqual(copilotOut.map((x) => x.kind).sort(), ["blocked", "decision", "permission", "stall"]);

  const autoOut = selectSupervisorEvents(panel, snap, {}, now, { mode: "autopilot" }).out;
  assert.equal(autoOut.length, 5);
  assert.ok(autoOut.some((x) => x.kind === "review"));

  // Quota pause and resume transitions in autopilot.
  provider.status.kind = "threshold";
  const cold = selectSupervisorEvents(panel, snap, { quota: { mode: "resume", until: 0 } }, now, { mode: "autopilot" });
  assert.equal(cold.out[0].msg, "quota pause");
  provider.status.kind = null;
  const resumed = selectSupervisorEvents(panel, snap, { quota: cold.quota }, now, { mode: "autopilot" });
  assert.equal(resumed.out[0].msg, "quota resume");
});

test("supervisor event selection: a provider held by a recovery probe still fires the quota pause event (#2690)", () => {
  const now = T0;
  const provider = { name: "p1", quota: { windows: [{ name: "Session", usedPercent: 10, resetsAt: new Date(now + 1_200_000).toISOString() }] }, status: { available: false, kind: "probe" } };
  const panel = { providers: [provider], paused: [], permissions: [], decisions: [], stalls: [], toApprove: [] };
  const paused = selectSupervisorEvents(panel, { issues: [], prs: [] }, { quota: { mode: "resume", until: 0 } }, now, { mode: "autopilot" });
  assert.equal(paused.out[0].msg, "quota pause");
});

test("supervisor proof, lease retries, escalation, retirement, and stale-target reverify", (t) => {
  const now = T0;
  const at = new Date(now - 7000).toISOString();
  const head = "551807ead57cfd97206e24e630bec1818c44b158";
  const pass = { v: 2, run: "7685ab37bf02", ref: { issue: 1, pr: 705 }, times: { admitted: at }, role: "verifier", state: "recorded", targetHead: head, result: { status: "pass", head } };
  const newer = { ...pass, times: { admitted: new Date(now).toISOString() } };

  assert.equal(prApprovalProof(705, head, [pass]).verified, true);
  assert.equal(prApprovalProof(705, head, [pass, { ...newer, result: { status: "fail" } }]).verified, false);
  // A later implementer run is a real implementer result, not a copied verifier record.
  const handover = { v: 2, run: "a1b2c3d4e5f6", ref: { issue: 1, pr: 705 }, times: { admitted: new Date(now).toISOString() }, role: "implementer", state: "recorded", targetHead: head, result: { status: "awaiting-approval", head } };
  // AC-1: a same-head awaiting-approval handover after the pass keeps the proof.
  const sameHead = prApprovalProof(705, head, [pass, handover]);
  assert.equal(sameHead.verified, true);
  assert.equal(sameHead.newer, false);
  // AC-3: any other later implementer run makes the proof stale.
  const stale = (patch) => prApprovalProof(705, head, [pass, { ...handover, ...patch }]);
  for (const patch of [
    { result: { status: "awaiting-approval", head: "0".repeat(40) } },
    { result: { status: "awaiting-approval" } },
    { result: { status: "awaiting-approval", head: head.slice(0, 7) } },
    { targetHead: "0".repeat(40) },
    { result: { status: "needs-user", head } },
    { result: { status: "failed", head } },
    { state: "running" },
    { state: "suspended" },
  ]) {
    const proof = stale(patch);
    assert.equal(proof.verified, false, JSON.stringify(patch));
    assert.equal(proof.newer || proof.live, true, JSON.stringify(patch));
  }
  assert.equal(stale({ state: "running" }).live, true);
  assert.equal(stale({ result: { status: "awaiting-approval", head: "0".repeat(40) } }).newer, true);
  assert.equal(stale({ result: { status: "awaiting-approval" } }).newer, true);
  assert.equal(prApprovalProof(705, head, [pass, { ...newer, role: "implementer", state: "recorded", result: { status: "pass", head } }]).newer, true, "an implementer record with a verifier-shaped result is still newer");
  assert.equal(prApprovalProof(705, head, [{ ...pass, targetHead: "0".repeat(40) }]).verified, false);
  assert.equal(prApprovalProof(705, head, [pass, { ...newer, state: "running" }]).verified, false);
  assert.equal(prApprovalProof(705, head, []).verified, false);

  assert.equal(permissionFact({ run: "r1", request: "bad;command" }).request, null);
  assert.equal(permissionFact({ run: "r1", request: "perm-1", ref: { issue: 9 } }).issue, 9);

  // Redelivery schedule, then dead and escalate, then retire when gone.
  const events = [
    { key: "k-perm", kind: "permission", msg: "permission", fact: { run: "r1", request: "p1", issue: 9 } },
    { key: "k-rev", kind: "review", msg: "review", fact: { pr: 705, head } },
  ];
  let r = reconcileSupervisorEvents(events, {}, now);
  assert.equal(r.due.length, 2);
  markEventsDelivered(r.ledger, events, now);
  // Defaults: 3 deliveries in 60 min, at 0, 1/7 and 3/7 of the window; dead (and escalated) at the window end.
  assert.equal(reconcileSupervisorEvents(events, structuredClone(r.ledger), now + 91_000).due.length, 0);
  r = reconcileSupervisorEvents(events, structuredClone(r.ledger), now + 515_000);
  assert.equal(r.due.length, 2);
  markEventsDelivered(r.ledger, r.due, now + 515_000);
  r = reconcileSupervisorEvents(events, structuredClone(r.ledger), now + 1_543_000);
  assert.equal(r.due.length, 2);
  markEventsDelivered(r.ledger, r.due, now + 1_543_000);
  const beforeEnd = reconcileSupervisorEvents(events, structuredClone(r.ledger), now + 3_599_000);
  assert.deepEqual([beforeEnd.due.length, beforeEnd.alerts.length, beforeEnd.dead.length], [0, 0, 0]);
  const afterCap = reconcileSupervisorEvents(events, structuredClone(r.ledger), now + 3_600_000);
  assert.equal(afterCap.due.length, 0);
  assert.equal(afterCap.alerts.length, 2);
  assert.equal(afterCap.dead.length, 2);
  assert.equal(reconcileSupervisorEvents([], r.ledger, now + 3_600_000).retired.length, 2);

  // Stale targetHead recovery queues verifier once via evaluateSupervisor.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-rev-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldRun = { ...pass, ref: { issue: 1, pr: 8 }, targetHead: "a".repeat(40) };
  const panelCase = {
    providers: [{ name: "p1", status: { available: true } }],
    paused: [], permissions: [], decisions: [], stalls: [], queued: [],
    runs: [oldRun],
    mergeQueue: { holds: [{ issue: 1, pr: 8, head, stage: "awaiting-approval" }] },
    toApprove: [{ pr: 8, head: head.slice(0, 7) }],
  };
  const snapCase = {
    prs: [{ number: 8, complete: true, headRefOid: head, baseRefName: "main", isCrossRepository: false, checkState: "SUCCESS", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED" }],
    issues: [{ number: 1, labels: [] }],
  };
  assert.ok(recoverableStaleTarget(prApprovalProof(8, head, [oldRun]), panelCase, snapCase));

  // Verify evaluateSupervisor enqueues reverify once and logs supervisor.reverify.
  const queued = [];
  const engine = { dir, config: { ...base, root: dir }, repo: "acme/widgets", now: () => now };
  createRun(filesState(dir), oldRun, now);
  const ev1 = evaluateSupervisor(engine, { panel: panelCase, snap: snapCase, mode: "autopilot", now, enqueueJob: (j) => queued.push(j) });
  assert.deepEqual(ev1.queuedReverify, [8]);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].role, "verifier");
  const ev2 = evaluateSupervisor(engine, { panel: panelCase, snap: snapCase, mode: "autopilot", now: now + 1000, enqueueJob: (j) => queued.push(j) });
  assert.deepEqual(ev2.queuedReverify, [], "deduplicated per pr + head");
  assert.ok(readEvents(dir).some((e) => e.kind === "supervisor.reverify" && e.pr === 8));
});

test("dead letters: a throw after the entry died (a busy queue lock in enqueueJob) leaves no line; the next tick writes one (#1155)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-dead-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const head = "551807ead57cfd97206e24e630bec1818c44b158";
  const WINDOW = 3_600_000;
  const run = { v: 2, run: "7685ab37bf02", ref: { issue: 1, pr: 8 }, times: { admitted: new Date(T0 - 7000).toISOString() }, role: "verifier", state: "recorded", targetHead: "a".repeat(40), result: { status: "pass", head } };
  createRun(filesState(dir), run, T0);
  const permission = { run: "r1", request: "p1", ref: { issue: 9 }, at: new Date(T0 - 10_000).toISOString() };
  const idle = { providers: [{ name: "p1", status: { available: true } }], paused: [], permissions: [], decisions: [], stalls: [], queued: [], runs: [run], toApprove: [] };
  const withReview = { ...idle, permissions: [permission], mergeQueue: { holds: [{ issue: 1, pr: 8, head, stage: "awaiting-approval" }] }, toApprove: [{ pr: 8, head: head.slice(0, 7) }] };
  const snap = {
    prs: [{ number: 8, complete: true, headRefOid: head, baseRefName: "main", isCrossRepository: false, checkState: "SUCCESS", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED" }],
    issues: [{ number: 1, labels: [] }],
  };
  const engine = { dir, config: { ...base, root: dir }, repo: "acme/widgets", now: () => T0 };
  // The permission entry is delivered at T0 and dies at T0 + WINDOW, when a fresh review appears with it.
  const first = evaluateSupervisor(engine, { panel: { ...idle, permissions: [permission] }, snap, mode: "autopilot", now: T0 });
  commitSupervisorDelivery(engine, first.state, first.fresh, T0);
  const later = T0 + WINDOW;
  assert.throws(() => evaluateSupervisor(engine, { panel: withReview, snap, mode: "autopilot", now: later, enqueueJob: () => { throw new Error("BUSY"); } }), /BUSY/);
  assert.equal(filesState(dir).deadLetters.list().length, 0, "no line when the tick did not persist");
  evaluateSupervisor(engine, { panel: withReview, snap, mode: "autopilot", now: later + 1000, enqueueJob: () => {} });
  assert.equal(filesState(dir).deadLetters.list().length, 1);
  evaluateSupervisor(engine, { panel: withReview, snap, mode: "autopilot", now: later + 2000, enqueueJob: () => {} });
  assert.equal(filesState(dir).deadLetters.list().length, 1, "stored as dead: no second line");
});

test("dead letters: an alerted permission entry from before the upgrade still dies; maxDeliveries is capped at 10 (#1155)", () => {
  const now = T0;
  const ev = [{ key: "k-p", kind: "permission", msg: "permission", fact: { run: "r1", request: "p1", issue: 9 } }];
  const r0 = reconcileSupervisorEvents(ev, {}, now);
  markEventsDelivered(r0.ledger, ev, now);
  r0.ledger["k-p"].alerted = true;
  const r1 = reconcileSupervisorEvents(ev, structuredClone(r0.ledger), now + 3_600_000);
  assert.equal(r1.dead.length, 1);
  assert.equal(r1.alerts.length, 0, "already alerted");
  assert.equal(deliveryOf({ supervisor: { delivery: { maxDeliveries: 5000, windowMinutes: 60 } } }).max, 10);
  assert.equal(deliveryOf({ supervisor: { delivery: { maxDeliveries: 4, windowMinutes: 60 } } }).max, 4);
  assert.equal(validateValue({ supervisor: { delivery: { maxDeliveries: 11 } } }).errors.length, 1);
  assert.deepEqual(validateValue({ supervisor: { delivery: { maxDeliveries: 10, windowMinutes: 0.5 } } }).errors, []);
});

test("supervisor review regressions: CLI refuses agent mode escalation, status reads config, undelivered quota survives, bound permissions included", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-reg-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Agent session (PASEO_AGENT_ID) cannot switch mode via CLI.
  let failed = null;
  const out = [];
  runSupervisorCli({
    sub: "mode", rest: ["autopilot"], root: dir, dir, paseoAgentId: "agent-123",
    flag: () => false, option: (_k, d) => d, fail: (m) => { failed = m; },
    ctx: () => ({ config: { ...base, supervisor: { mode: "copilot" } } }),
    print: (s) => out.push(s), errPrint: () => {},
  });
  assert.match(failed, /agent session cannot change supervisor mode/);
  assert.equal(readMode(dir), null);

  // 2. `supervisor status` reads live runtime mode (default copilot, then autopilot after setMode).
  setMode(dir, "autopilot", { by: "alice", now: T0 });
  out.length = 0;
  runSupervisorCli({
    sub: "status", rest: [], root: dir, dir, paseoAgentId: null,
    flag: () => false, option: (_k, d) => d, fail: (m) => { throw new Error(m); },
    ctx: () => ({ config: base }),
    print: (s) => out.push(s), errPrint: () => {},
  });
  assert.match(out[0], /mode: autopilot/);

  // 3. Undelivered quota pause event survives across ticks until commitSupervisorDelivery runs.
  const now = T0;
  const provider = { name: "p1", quota: { windows: [{ name: "Session", usedPercent: 99, resetsAt: new Date(now + 1_200_000).toISOString() }] }, status: { available: false, kind: "threshold", pausePercent: 98 } };
  const qPanel = { providers: [provider], paused: [], permissions: [], decisions: [], stalls: [], toApprove: [], queued: [], runs: [] };
  const engine = { dir, config: { ...base, root: dir }, repo: "acme/widgets", now: () => now };
  const first = evaluateSupervisor(engine, { panel: qPanel, snap: { issues: [], prs: [] }, mode: "autopilot", now });
  assert.equal(first.fresh.filter((x) => x.kind === "quota").length, 1);
  // Agent was busy/out-of-quota -> commitSupervisorDelivery not called -> next tick must STILL see the quota event!
  const second = evaluateSupervisor(engine, { panel: qPanel, snap: { issues: [], prs: [] }, mode: "autopilot", now: now + 30_000 });
  assert.equal(second.fresh.filter((x) => x.kind === "quota").length, 1, "undelivered quota event is not lost");
  commitSupervisorDelivery(engine, second.state, second.fresh, now + 30_000);
  const third = evaluateSupervisor(engine, { panel: qPanel, snap: { issues: [], prs: [] }, mode: "autopilot", now: now + 60_000 });
  assert.equal(third.fresh.filter((x) => x.kind === "quota").length, 0, "committed quota event is not repeated");

  // 4. buildSupervisorPanel includes pending permissions from bound implementer sessions.
  const st = filesState(dir);
  st.bindings.set(42, {
    v: 1, issue: 42, pr: 99, agent: { kind: "paseo", agentId: "bound-a1" },
    permissions: { "perm-bound-1": "pending" },
    asks: { "perm-bound-1": { at: new Date(now - 10_000).toISOString(), subject: "git push" } },
  });
  const built = buildSupervisorPanel(engine, { issues: [], prs: [] }, now);
  assert.ok(built.permissions.some((p) => p.request === "perm-bound-1" && p.ref?.issue === 42 && p.ref?.pr === 99));

  // 5. copilot -> autopilot transition does NOT swallow an active quota pause.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-qswitch-"));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const eng2 = { dir: dir2, config: { ...base, root: dir2 }, repo: "acme/widgets", now: () => now };
  evaluateSupervisor(eng2, { panel: qPanel, snap: { issues: [], prs: [] }, mode: "copilot", now });
  const afterSwitch = evaluateSupervisor(eng2, { panel: qPanel, snap: { issues: [], prs: [] }, mode: "autopilot", now: now + 1000 });
  assert.equal(afterSwitch.fresh.filter((x) => x.kind === "quota").length, 1, "switching copilot -> autopilot emits quota pause");

  // 6. reverified marker survives while verifier is queued/running (only cleared when PR leaves or head changes).
  const head = "551807ead57cfd97206e24e630bec1818c44b158";
  const oldRun = { v: 2, run: "7685ab37bf02", ref: { issue: 1, pr: 8 }, times: { admitted: new Date(now - 7000).toISOString() }, role: "verifier", state: "recorded", targetHead: "a".repeat(40), result: { status: "pass", head } };
  createRun(filesState(dir2), oldRun, now);
  const snap8 = { prs: [{ number: 8, complete: true, headRefOid: head, baseRefName: "main", isCrossRepository: false, checkState: "SUCCESS", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED" }], issues: [{ number: 1, labels: [] }] };
  const panel8 = { providers: [{ name: "p1", status: { available: true } }], paused: [], permissions: [], decisions: [], stalls: [], queued: [], runs: [oldRun], mergeQueue: { holds: [{ issue: 1, pr: 8, head, stage: "awaiting-approval" }] }, toApprove: [{ pr: 8, head: head.slice(0, 7) }] };
  const qJobs = [];
  assert.deepEqual(evaluateSupervisor(eng2, { panel: panel8, snap: snap8, mode: "autopilot", now, enqueueJob: (j) => qJobs.push(j) }).queuedReverify, [8]);
  // Tick 2: verifier is now queued, so `out` has no review event for PR 8 -> marker MUST survive!
  evaluateSupervisor(eng2, { panel: { ...panel8, queued: [{ pr: 8, role: "verifier" }] }, snap: snap8, mode: "autopilot", now: now + 1000 });
  // Tick 3: queued verifier dropped; PR 8 re-enters `out` -> MUST NOT re-queue a second time!
  assert.deepEqual(evaluateSupervisor(eng2, { panel: panel8, snap: snap8, mode: "autopilot", now: now + 2000, enqueueJob: (j) => qJobs.push(j) }).queuedReverify, []);
  assert.equal(qJobs.length, 1);

  // 7. 10m undelivered alert does NOT suppress the 2nd delivery attempt for a permission event.
  const permEv = [{ key: "k-p", kind: "permission", msg: "permission", fact: { run: "r1", request: "p1", issue: 1 } }];
  const r0 = reconcileSupervisorEvents(permEv, {}, now);
  const rBusy = reconcileSupervisorEvents(permEv, r0.ledger, now + 610_000);
  assert.equal(rBusy.alerts.length, 1);
  rBusy.ledger["k-p"].undeliveredAlerted = true;
  markEventsDelivered(rBusy.ledger, permEv, now + 620_000);
  const rRetry = reconcileSupervisorEvents(permEv, rBusy.ledger, now + 620_000 + 515_000);
  assert.equal(rRetry.due.length, 1, "2nd delivery attempt still fires after earlier busy alert");
});

test("contract: autopilot authorization: maintainer click archives copilot, binds authorizedAgentId, never auto-recreates on crash, and gates approve/allow", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-auth-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  seedRepoBase(dir);
  const mem = memoryBackend();
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".cfg"), XDG_STATE_HOME: path.join(dir, ".st") } });
  const engine = { dir, config: { ...base, root: dir }, store, repo: "acme/widgets", now: () => T0, backends: { memory: mem }, launcher: { backend: "memory" } };

  // Start in copilot with one decision -> creates copilot agent.
  decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:auth", target: "issue-5", ref: { issue: 5 }, question: "Stuck?",
    options: [{ id: "retry", label: "Retry", effect: "retries" }, { id: "hold", label: "Hold", effect: "holds" }],
  }, T0);
  const cop = await briefSupervisor(engine);
  assert.equal(cop.created, true);
  assert.equal(isAuthorizedAgent(dir, cop.agentId), false);

  // Maintainer clicks Autopilot (--authorize): archives old copilot agent and creates fresh authorized Autopilot agent.
  setMode(dir, "autopilot", { by: "alice", now: T0 + 1000, authorize: true });
  const auto = await briefSupervisor(engine);
  assert.equal(auto.created, true);
  assert.notEqual(auto.agentId, cop.agentId);
  assert.equal(mem.agents.get(cop.agentId).archived, true, "old copilot conversation archived");
  assert.equal(isAuthorizedAgent(dir, auto.agentId), true, "new Autopilot agent bound to authorizedAgentId");
  assert.equal(readMode(dir).authorizePending, false, "single-use token consumed");

  // The bound agent can run a plain call. A chained call is refused.
  const autoView = { ...(await mem.status({ kind: "memory", agentId: auto.agentId })), requests: [{ id: "q1", kind: "tool", name: "Bash", input: { command: "apm-flow supervisor allow --role implementer --for 6h" } }, { id: "q2", kind: "tool", name: "Bash", input: { command: "apm-flow supervisor allow --role implementer --for 6h && rm -rf /" } }] };
  await brokerSupervisor(engine, { handle: { kind: "memory", agentId: auto.agentId }, view: autoView, isClaim: false }, mem);
  assert.equal(mem.sent.find((x) => x.permission === "q1")?.response?.behavior, "allow");
  assert.equal(mem.sent.find((x) => x.permission === "q2")?.response?.behavior, "deny");

  // Gated `allowWorkerGated`: refuses unauthorized agent, non-Paseo agent env, supervisor role, >6h; allows worker <=6h.
  assert.throws(() => allowWorkerGated({ dir, store, role: "implementer", forDuration: "6h", paseoAgentId: "other-agent" }), /maintainer-authorized/);
  assert.throws(() => allowWorkerGated({ dir, store, role: "implementer", forDuration: "6h", paseoAgentId: null, env: { CLAUDECODE: "1" } }), /maintainer-authorized/);
  assert.throws(() => allowWorkerGated({ dir, store, role: "supervisor", forDuration: "6h", paseoAgentId: auto.agentId }), /never supervisor/);
  assert.throws(() => allowWorkerGated({ dir, store, role: "implementer", forDuration: "8h", paseoAgentId: auto.agentId }), /1s and 6h/);
  const allowed = allowWorkerGated({ dir, store, role: "implementer", forDuration: "6h", paseoAgentId: auto.agentId, now: T0 + 2000 });
  assert.match(allowed.out, /unattended-allow/);

  // Gated `approvePrGated`: refuses unauthorized agent, non-Paseo agent env, already-approved/missing-author/failing checks, submits APPROVE.
  const head = "551807ead57cfd97206e24e630bec1818c44b158";
  createRun(filesState(dir), { v: 2, run: "ver-ok-1", ref: { issue: 5, pr: 99 }, times: { admitted: new Date(T0).toISOString() }, role: "verifier", state: "recorded", targetHead: head, result: { status: "pass", head } }, T0);
  const ghCalls = [];
  const fakeGh = (args) => {
    ghCalls.push(args);
    if (args[0] === "api" && args[1] === "user") return "alice";
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: "OPEN", headRefOid: head, baseRefOid: "0".repeat(40), isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", labels: [], author: { login: "bob" }, changedFiles: 0 });
    if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "test", bucket: "pass", state: "SUCCESS" }]);
    if (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate")) return "";
    if (args[0] === "api" && String(args[1]).includes("/files")) return "[]";
    return "{}";
  };
  const maintainers = ["alice"];
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 99, head, maintainers, paseoAgentId: "rogue", ghExec: fakeGh }), /maintainer-authorized/);
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 99, head, maintainers, paseoAgentId: null, env: { CLAUDECODE: "1" }, ghExec: fakeGh }), /maintainer-authorized/);
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 99, head, paseoAgentId: auto.agentId, ghExec: fakeGh }), /configured maintainers/);
  const reviewsOf = (...rows) => (args) => (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate") ? rows.map((r) => r.join("\t")).join("\n") : fakeGh(args));
  const viewApproved = (inner) => (args) => (args[0] === "pr" && args[1] === "view"
    ? JSON.stringify({ state: "OPEN", headRefOid: head, baseRefOid: "0".repeat(40), isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "APPROVED", labels: [], author: { login: "bob" }, changedFiles: 0 })
    : inner(args));
  // A signed-in account outside `maintainers` is refused before any write (its approval would never count at the merge gate).
  const writesBefore = ghCalls.length;
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 99, head, maintainers: ["someone-else"], paseoAgentId: auto.agentId, ghExec: fakeGh }), /configured maintainer account/);
  assert.ok(!ghCalls.slice(writesBefore).some((a) => a.includes("event=APPROVE")));
  // AC-2: a maintainer approval of the current head still refuses, and names the head.
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 99, head, maintainers, paseoAgentId: auto.agentId, ghExec: viewApproved(reviewsOf(["alice", "APPROVED", head])) }), new RegExp(`already APPROVED on head ${head.slice(0, 7)}`));
  // AC-3: a failed reviews read refuses and posts nothing.
  const callsBefore = ghCalls.length;
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 99, head, maintainers, paseoAgentId: auto.agentId, ghExec: viewApproved((args) => { if (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate")) throw new Error("boom"); return fakeGh(args); }) }), /reviews could not be read/);
  assert.ok(!ghCalls.slice(callsBefore).some((a) => a.includes("event=APPROVE")));
  // AC-1: reviewDecision stays APPROVED from an older commit; the current head has no maintainer approval, so it is approved.
  const older = "1b3a57b0000000000000000000000000000000aa";
  const reapproved = approvePrGated({ dir, root: dir, pr: 99, head, maintainers, paseoAgentId: auto.agentId, ghExec: viewApproved(reviewsOf(["alice", "APPROVED", older], ["carol", "APPROVED", head])), now: T0 + 2500 });
  assert.equal(reapproved.head, head);
  assert.ok(ghCalls.slice(callsBefore).some((a) => a.includes("event=APPROVE") && a.includes(`commit_id=${head}`)));
  assert.throws(() => approvePrGated({
    dir, root: dir, pr: 99, head, maintainers, paseoAgentId: auto.agentId,
    ghExec: (args) => (args[0] === "pr" && args[1] === "view"
      ? JSON.stringify({ state: "OPEN", headRefOid: head, isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", labels: [], author: null })
      : fakeGh(args)),
  }), /author could not be verified/);
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 99, head, maintainers, paseoAgentId: auto.agentId, ghExec: (args) => (args[0] === "api" ? "apm-bot[bot]" : fakeGh(args)) }), /authenticated maintainer GitHub account/);
  const approved = approvePrGated({ dir, root: dir, pr: 99, head, maintainers, reason: "looks good", paseoAgentId: auto.agentId, ghExec: fakeGh, now: T0 + 3000 });
  assert.deepEqual(approved, { pr: 99, head, run: "ver-ok-1", by: "alice" });
  assert.ok(ghCalls.some((a) => a.includes("event=APPROVE") && a.includes(`commit_id=${head}`)));

  // If the authorized Autopilot agent is archived, the engine continues it: one forked successor takes the rights, no click.
  mem.agents.get(auto.agentId).archived = true;
  const next = await briefSupervisor(engine);
  assert.equal(next.created, true);
  assert.equal(next.handoff.hasContext, true);
  assert.equal(isAuthorizedAgent(dir, auto.agentId), false);
  assert.equal(isAuthorizedAgent(dir, next.agentId), true);
  assert.ok(!readEvents(dir).some((e) => e.kind === "supervisor.reauth-needed"));
});

function authSetup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-rights-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  seedRepoBase(dir);
  const mem = memoryBackend();
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".cfg"), XDG_STATE_HOME: path.join(dir, ".st") } });
  const engine = { dir, config: { ...base, root: dir }, store, repo: "acme/widgets", now: () => T0, backends: { memory: mem }, launcher: { backend: "memory" } };
  const ask = (key) => decisions.requestDecision(dir, {
    kind: "stalled", key, target: key, ref: { issue: 5 }, question: "Stuck?",
    options: [{ id: "retry", label: "Retry", effect: "retries" }, { id: "hold", label: "Hold", effect: "holds" }],
  }, T0);
  return { dir, mem, engine, ask };
}
const reauthEvents = (dir) => readEvents(dir).filter((e) => e.kind === "supervisor.reauth-needed");

test("contract: autopilot rights: a closed bound agent keeps its binding and is briefed, an archived one is continued once", async (t) => {
  const { dir, mem, engine, ask } = authSetup(t);
  engine.config.report = { ...engine.config.report, timeZone: "Pacific/Chatham" };
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  assert.equal(auto.created, true);
  const zone = "Resolved: `report.timeZone` = `Pacific/Chatham`.";
  assert.ok(mem.agents.get(auto.agentId).spec.prompt.includes(zone));
  // closed means "not running": the same agent is woken by the next brief, the rights stay.
  mem.agents.get(auto.agentId).status = "closed";
  ask("stall:b");
  const woken = await briefSupervisor(engine);
  assert.equal(woken.agentId, auto.agentId);
  assert.equal(woken.created, false);
  assert.ok(mem.sent.at(-1).text.includes(zone));
  assert.equal(readMode(dir).authorizedAgentId, auto.agentId);
  assert.equal(reauthEvents(dir).length, 0);
  // archived is gone: one successor takes the rights, also across later ticks with nothing to brief.
  mem.agents.get(auto.agentId).archived = true;
  for (let i = 0; i < 3; i++) await briefSupervisor(engine);
  const bound = readMode(dir).authorizedAgentId;
  assert.ok(bound && bound !== auto.agentId);
  assert.equal(reauthEvents(dir).length, 0);
  assert.deepEqual(mem.list({ labels: { "apm.role": "supervisor" } }).filter((v) => !v.archived).map((v) => v.handle.agentId), [bound]);
});

test("contract: autopilot rights: a live agent that is not the bound one gets no brief and no rights; a failed lookup keeps the binding", async (t) => {
  const { dir, mem, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  const status = mem.status;
  const list = mem.list;
  mem.list = () => [];
  mem.status = () => { throw new Error("temporary status timeout"); };
  await assert.rejects(briefSupervisor(engine), /temporary status timeout/);
  assert.equal(readMode(dir).authorizedAgentId, auto.agentId);
  mem.status = status;
  mem.list = list;
  // The bound agent is archived while another labelled agent is live.
  mem.agents.get(auto.agentId).archived = true;
  const other = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "other" });
  mem.agents.get(other.agentId).status = "idle";
  await briefSupervisor(engine);
  await briefSupervisor(engine);
  assert.equal(reauthEvents(dir).length, 0);
  assert.equal(isAuthorizedAgent(dir, other.agentId), false);
  assert.equal(mem.sent.filter((m) => m.agentId === other.agentId).length, 0, "the stranger is never briefed");
  const bound = readMode(dir).authorizedAgentId;
  assert.ok(bound && bound !== auto.agentId && bound !== other.agentId, "the engine's successor is bound");
});

test("contract: autopilot rights: the bound agent is found before a fresh claiming session; a pending click survives a clear", async (t) => {
  const { dir, mem, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  const chat = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "maintainer chat" });
  mem.agents.get(chat.agentId).status = "idle";
  claimSession(dir, { now: T0, paseoAgentId: chat.agentId });
  const found = await findSupervisor(engine, mem, T0);
  assert.equal(found.handle.agentId, auto.agentId);
  // A click between a tick's read and its clear is not lost.
  setMode(dir, "autopilot", { by: "alice", now: T0 + 1, authorize: true });
  assert.equal(clearAuthorizedAgent(dir, { notified: true, now: T0 + 2 }), null);
  assert.equal(readMode(dir).authorizePending, true);
});

test("contract: autopilot rights: the click archives a label-only supervisor agent but never a claiming chat; the panel flags missing rights", async (t) => {
  const { dir, mem, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0 });
  assert.equal(panelState({ config: engine.config, dir, store: engine.store, now: T0 }).supervisor.needsAuthorization, true);
  const labelled = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "old" });
  const chat = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "maintainer chat" });
  claimSession(dir, { now: T0, paseoAgentId: chat.agentId });
  setMode(dir, "autopilot", { by: "alice", now: T0 + 1, authorize: true });
  const fresh = await briefSupervisor(engine);
  assert.equal(fresh.created, true);
  assert.equal(mem.agents.get(labelled.agentId).archived, true);
  assert.notEqual(mem.agents.get(chat.agentId).archived, true);
  assert.equal(isAuthorizedAgent(dir, fresh.agentId), true);
  assert.equal(panelState({ config: engine.config, dir, store: engine.store, now: T0 }).supervisor.needsAuthorization, undefined);
});

test("contract: autopilot rights: a deleted bound agent is continued; a label-only agent made by a retried create is not re-bound; a withdrawn click binds nothing", async (t) => {
  const { dir, mem, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  mem.agents.delete(auto.agentId);
  await briefSupervisor(engine);
  const continued = readMode(dir).authorizedAgentId;
  assert.ok(continued && continued !== auto.agentId);
  assert.equal(reauthEvents(dir).length, 0);

  // A labelled agent created under the no-previous key (a click whose session write failed) is archived, and the
  // replacement is a new live agent, not that archived one handed back by the idempotent create.
  const stale = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "old", idempotencyKey: "apm-supervisor:acme/widgets:after:none" });
  setMode(dir, "autopilot", { by: "alice", now: T0 + 1, authorize: true });
  const fresh = await briefSupervisor(engine);
  assert.notEqual(fresh.agentId, stale.agentId);
  assert.equal(mem.agents.get(fresh.agentId).archived, false);
  assert.equal(isAuthorizedAgent(dir, fresh.agentId), true);

  // The click is withdrawn (mode switched without --authorize) before the bind: no rights are given.
  setMode(dir, "autopilot", { by: "alice", now: T0 + 2 });
  assert.equal(bindAuthorizedAgent(dir, "late-agent", { now: T0 + 3 }), null);
  assert.equal(readMode(dir).authorizedAgentId, null);
});

test("contract: approvePrGated records handled and failed outcomes + approve-failed event only for authorized autopilot agent (#1910)", async (t) => {
  const { dir, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  const head = "d".repeat(40);
  const st = stateOf(dir);
  st.snapshot.set({ v: 1, defaultBranch: "main", issues: [], prs: [{ number: 77, title: "Add supervisor status" }] });

  // Human terminal refusal (no paseoAgentId) records neither outcome nor approve-failed event.
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 77, head, maintainers: ["alice"], paseoAgentId: null, env: {}, ghExec: () => "alice", now: T0 + 500 }), /failed verifier proof/);
  assert.equal(st.doc("supervisor").get()?.outcomes?.[`pr:77:${head}`], undefined);
  assert.equal(readEvents(dir).filter((e) => e.kind === "supervisor.approve-failed").length, 0);

  // Authorized autopilot agent refusal records failed outcome and supervisor.approve-failed event.
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 77, head, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: () => "alice", now: T0 + 1000 }), /failed verifier proof/);
  const failedOutcome = st.doc("supervisor").get()?.outcomes?.[`pr:77:${head}`];
  assert.equal(failedOutcome?.state, "failed");
  assert.equal(failedOutcome?.title, "Add supervisor status");
  assert.match(failedOutcome?.note ?? "", /failed verifier proof/);
  assert.equal(failedOutcome?.code, "verifier-proof", "the failed outcome records the gate code (#2404)");
  const failEv = readEvents(dir).filter((e) => e.kind === "supervisor.approve-failed");
  assert.equal(failEv.length, 1);
  assert.equal(failEv[0].pr, 77);
  assert.equal(failEv[0].head, head);

  // A gate after the proof records its own code; the thrown text does not change.
  const head2 = "e".repeat(40);
  createRun(st, { v: 2, run: "v-77b", role: "verifier", state: "recorded", ref: { issue: 7, pr: 77 }, targetHead: head2, times: { admitted: new Date(T0 + 1050).toISOString() }, result: { status: "pass", head: head2 } }, T0 + 1050);
  const redChecks = (args) => {
    if (args[0] === "api" && args[1] === "user") return "alice";
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify({ state: "OPEN", headRefOid: head2, isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", labels: [], author: { login: "bot" } });
    }
    if (args[0] === "api" && args.includes("--paginate")) return "";
    if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "ci", bucket: "fail", state: "FAILURE" }]);
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 77, head: head2, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: redChecks, now: T0 + 1060 }), /non-green checks: ci\(fail\)/);
  assert.equal(st.doc("supervisor").get()?.outcomes?.[`pr:77:${head2}`]?.code, "checks");
  // Only a conflict is `not-mergeable`: UNKNOWN (GitHub still computing after a push) keeps the general code.
  const withMergeable = (m) => (args) => (args[0] === "pr" && args[1] === "view" ? JSON.stringify({ ...JSON.parse(redChecks(args)), mergeable: m }) : redChecks(args));
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 77, head: head2, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: withMergeable("UNKNOWN"), now: T0 + 1070 }), /not MERGEABLE \(UNKNOWN\)/);
  assert.equal(st.doc("supervisor").get()?.outcomes?.[`pr:77:${head2}`]?.code, "other");
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 77, head: head2, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: withMergeable("CONFLICTING"), now: T0 + 1080 }), /not MERGEABLE \(CONFLICTING\)/);
  assert.equal(st.doc("supervisor").get()?.outcomes?.[`pr:77:${head2}`]?.code, "not-mergeable");

  // Authorized autopilot agent success records handled outcome with PR title from snap.
  createRun(st, { v: 2, run: "v-77", role: "verifier", state: "recorded", ref: { issue: 7, pr: 77 }, targetHead: head, times: { admitted: new Date(T0 + 1100).toISOString() }, result: { status: "pass", head } }, T0 + 1100);
  const ghExec = (args) => {
    if (args[0] === "api" && args[1] === "user") return "alice";
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify({ state: "OPEN", headRefOid: head, baseRefOid: "0".repeat(40), isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", labels: [], author: { login: "bot" }, changedFiles: 0 });
    }
    if (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate")) return "";
    if (args[0] === "api" && String(args[1]).includes("/files")) return "[]";
    if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "ci", bucket: "pass", state: "SUCCESS" }]);
    if (args[0] === "api" && args.includes("POST")) return JSON.stringify({ id: 555 });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  approvePrGated({ dir, root: dir, pr: 77, head, maintainers: ["alice"], reason: "all green", paseoAgentId: auto.agentId, ghExec, now: T0 + 2000 });
  const handledOutcome = st.doc("supervisor").get()?.outcomes?.[`pr:77:${head}`];
  assert.equal(handledOutcome?.state, "handled");
  assert.equal(handledOutcome?.title, "Add supervisor status");
  assert.equal(handledOutcome?.note, "all green");
});

test("approvePrGated approves after a same-head awaiting-approval handover (#2403)", async (t) => {
  const { dir, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  const head = "c".repeat(40);
  const st = stateOf(dir);
  st.snapshot.set({ v: 1, defaultBranch: "main", issues: [], prs: [{ number: 79, title: "Body-only update" }] });
  createRun(st, { v: 2, run: "v-79", role: "verifier", state: "recorded", ref: { issue: 9, pr: 79 }, targetHead: head, times: { admitted: new Date(T0 + 100).toISOString() }, result: { status: "pass", head } }, T0 + 100);
  createRun(st, { v: 2, run: "i-79", role: "implementer", state: "recorded", ref: { issue: 9, pr: 79 }, targetHead: head, times: { admitted: new Date(T0 + 200).toISOString() }, result: { status: "awaiting-approval", head } }, T0 + 200);
  const calls = [];
  const view = (headRefOid) => JSON.stringify({ state: "OPEN", headRefOid, baseRefOid: "0".repeat(40), isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", labels: [], author: { login: "bot" }, changedFiles: 0 });
  const gh = (liveHead) => (args) => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "user") return "alice";
    if (args[0] === "pr" && args[1] === "view") return view(liveHead);
    if (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate")) return "";
    if (args[0] === "api" && String(args[1]).includes("/files")) return "[]";
    if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "ci", bucket: "pass", state: "SUCCESS" }]);
    if (args[0] === "api" && args.includes("POST")) return JSON.stringify({ id: 1 });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  // AC-2: the handover on the verified head does not block the approval.
  const res = approvePrGated({ dir, root: dir, pr: 79, head, maintainers: ["alice"], reason: "green", paseoAgentId: auto.agentId, ghExec: gh(head), now: T0 + 300 });
  assert.equal(res.pr, 79);
  assert.ok(calls.some((a) => a.includes("event=APPROVE") && a.includes(`commit_id=${head}`)));
  // A push after the handover is still refused by the live head check.
  calls.length = 0;
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 79, head, maintainers: ["alice"], reason: "green", paseoAgentId: auto.agentId, ghExec: gh("f".repeat(40)), now: T0 + 400 }));
  assert.ok(!calls.some((a) => a.includes("event=APPROVE")));
});

test("reviewer finding #2 (#1910): a busy supervisor.json write after APPROVE POST succeeds does not record approve-failed or throw", async (t) => {
  const { dir, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  const head = "e".repeat(40);
  const st = stateOf(dir);
  st.snapshot.set({ v: 1, defaultBranch: "main", issues: [], prs: [{ number: 78, title: "Lock busy PR" }] });
  createRun(st, { v: 2, run: "v-78", role: "verifier", state: "recorded", ref: { issue: 8, pr: 78 }, targetHead: head, times: { admitted: new Date(T0 + 100).toISOString() }, result: { status: "pass", head } }, T0 + 100);
  const ghExec = (args) => {
    if (args[0] === "api" && args[1] === "user") return "alice";
    if (args[0] === "pr" && args[1] === "view") {
      return JSON.stringify({ state: "OPEN", headRefOid: head, baseRefOid: "0".repeat(40), isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", labels: [], author: { login: "bot" }, changedFiles: 0 });
    }
    if (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate")) return "";
    if (args[0] === "api" && String(args[1]).includes("/files")) return "[]";
    if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "ci", bucket: "pass", state: "SUCCESS" }]);
    if (args[0] === "api" && args.includes("POST")) return JSON.stringify({ id: 777 });
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const realOpen = fs.openSync;
  t.mock.method(fs, "openSync", (p, ...rest) => {
    if (String(p).includes("supervisor.lock")) throw new Error("EACCES: busy lock");
    return realOpen(p, ...rest);
  });
  const res = approvePrGated({ dir, root: dir, pr: 78, head, maintainers: ["alice"], reason: "green", paseoAgentId: auto.agentId, ghExec, now: T0 + 200 });
  assert.equal(res.pr, 78);
  assert.equal(readEvents(dir).filter((e) => e.kind === "supervisor.approve").length, 1);
  assert.equal(readEvents(dir).filter((e) => e.kind === "supervisor.approve-failed").length, 0);
});

test("dropClaimOf removes only the claim the agent owns (#2594 AC-3)", async () => {
  const { dropClaimOf } = await import("../workflow/lib/supervisor-session.mjs");
  const cur = { id: "c", host: "h", since: "s", seen: "n", paseoAgentId: "a1", agent: { agentId: "a1" }, briefQueue: [] };
  assert.deepEqual(dropClaimOf(cur, "a1"), { agent: { agentId: "a1" }, briefQueue: [] });
  assert.equal(dropClaimOf(cur, "chat"), cur, "another owner: unchanged");
  assert.equal(dropClaimOf({ id: "c", seen: "n" }, "a1").id, "c", "no paseoAgentId: unchanged");
  assert.equal(dropClaimOf(null, "a1"), null);
  assert.equal(dropClaimOf(cur, null), cur);
});

test("claimSession hands an engine agent's fresh claim to the authorized agent only (#2594 AC-3, AC-4)", async (t) => {
  const { claimSession, editSession } = await import("../workflow/lib/supervisor-session.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-claim-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  editSession(dir, () => ({ id: "c", host: "h", since: new Date(now).toISOString(), seen: new Date(now).toISOString(), paseoAgentId: "chat", agent: { agentId: "e1" } }), now);
  assert.equal(claimSession(dir, { now, paseoAgentId: "e2", authorizedAgentId: "e2" }).ok, false, "a maintainer chat's claim is kept");
  editSession(dir, (cur) => ({ ...cur, paseoAgentId: "e1" }), now);
  assert.equal(claimSession(dir, { now, paseoAgentId: "e2", authorizedAgentId: "e3" }).ok, false, "not authorized, not the engine's agent");
  assert.equal(claimSession(dir, { now, paseoAgentId: "e1", authorizedAgentId: "e3", id: "x" }).resumed, true, "the holder resumes");
});

test("approvePrGated evaluates live reviews for changes-requested (#2864 AC-1, AC-2, AC-3, AC-4)", async (t) => {
  const { dir, engine, ask } = authSetup(t);
  ask("stall:a");
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const auto = await briefSupervisor(engine);
  const st = stateOf(dir);
  const oldHead1 = "d50b92a000000000000000000000000000000001";
  const oldHead2 = "26a78eb000000000000000000000000000000002";
  const curHead = "5a68ecc7b0000000000000000000000000000003";
  const tReview1 = new Date(T0 - 60_000).toISOString();
  const tReview2 = new Date(T0 - 40_000).toISOString();
  const tReady = new Date(T0 - 20_000).toISOString();
  const tVerified = new Date(T0 - 10_000).toISOString();
  const tAfterVerified = new Date(T0 - 5_000).toISOString();

  st.snapshot.set({ v: 1, defaultBranch: "main", issues: [], prs: [{ number: 283, title: "Settings page" }] });

  const makeGh = ({ reviewDecision = "CHANGES_REQUESTED", reviews = [], timeline = [], timelineError = null }) => {
    const calls = [];
    const ghExec = (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "user") return "alice";
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({ state: "OPEN", headRefOid: curHead, baseRefOid: "0".repeat(40), isDraft: false, isCrossRepository: false, baseRefName: "main", mergeable: "MERGEABLE", reviewDecision, labels: [], author: { login: "bot" }, changedFiles: 0 });
      }
      if (args[0] === "api" && String(args[1]).endsWith("/reviews") && args.includes("--paginate")) {
        return reviews.map((r) => JSON.stringify(r)).join("\n");
      }
      if (args[0] === "api" && String(args[1]).endsWith("/timeline") && args.includes("--paginate")) {
        if (timelineError) throw timelineError;
        return timeline.map((ev) => JSON.stringify(ev)).join("\n");
      }
      if (args[0] === "api" && String(args[1]).includes("/files")) return "[]";
      if (args[0] === "pr" && args[1] === "checks") return JSON.stringify([{ name: "ci", bucket: "pass", state: "SUCCESS" }]);
      if (args[0] === "api" && args.includes("POST")) return JSON.stringify({ id: 901 });
      throw new Error(`unexpected gh ${args.join(" ")}`);
    };
    return { ghExec, calls };
  };

  let runSeq = 0;
  const setVerifier = (deliveryText, verifiedAt = tVerified) => {
    runSeq += 1;
    createRun(st, {
      v: 2,
      run: `ver-2864-${runSeq}`,
      role: "verifier",
      state: "recorded",
      ref: { issue: 28, pr: 283 },
      targetHead: curHead,
      times: { admitted: new Date(T0 + runSeq * 10).toISOString(), reported: verifiedAt },
      result: { status: "pass", head: curHead },
      delivery: { text: deliveryText },
    }, T0 + runSeq * 10);
  };

  // AC-1: older-head maintainer change requests cleared by verifier pass (matched by SHA / review id / quoted body); timeline not called.
  setVerifier(`### Maintainer comments\n- Review 101 (${oldHead1.slice(0, 7)}): "Fix layout spacing" — respected in ${curHead.slice(0, 7)}.\n- Review 102 (${oldHead2.slice(0, 7)}): "Rename header label" — respected.\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  const ac1Ok = makeGh({
    reviews: [
      { id: 101, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "Fix layout spacing" },
      { id: 102, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead2, submittedAt: tReview2, body: "Rename header label" },
    ],
  });
  const res1 = approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: ac1Ok.ghExec, now: T0 + 1000 });
  assert.equal(res1.pr, 283);
  assert.ok(!ac1Ok.calls.some((a) => String(a[1] || "").endsWith("/timeline")), "timeline is not read when verifier clears all reviews");

  // AC-1 negative: verifier marks review as not respected (or omits it) -> refuses with changes-requested and records { reviewer, head }.
  setVerifier(`### Maintainer comments\n- Review 101 (${oldHead1.slice(0, 7)}): "Fix layout spacing" — not respected.\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  const ac1Neg = makeGh({
    reviews: [{ id: 101, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "Fix layout spacing" }],
    timeline: [],
  });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: ac1Neg.ghExec, now: T0 + 1100 }), /alice.*d50b92a/);
  const failed1 = st.doc("supervisor").get()?.outcomes?.[`pr:283:${curHead}`];
  assert.equal(failed1?.code, "changes-requested");
  assert.deepEqual(failed1?.vars, { reviewer: "alice", head: "d50b92a" });

  // AC-1 negative: review submitted after verifier report time cannot be cleared by that earlier verifier report.
  setVerifier(`### Maintainer comments\n- Review 103 (${oldHead1.slice(0, 7)}): respected.\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``, tVerified);
  const ac1Late = makeGh({
    reviews: [{ id: 103, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tAfterVerified, body: "Late request" }],
    timeline: [],
  });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: ac1Late.ghExec, now: T0 + 1150 }), /alice.*d50b92a/);

  // AC-2: older-head maintainer change request cleared by a strictly later non-bot maintainer ready_for_review event.
  setVerifier(`### Maintainer comments\n- None.\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  const ac2Ok = makeGh({
    reviews: [{ id: 104, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "Design change" }],
    timeline: [{ event: "ready_for_review", actor: "alice", bot: false, createdAt: tReady }],
  });
  const res2 = approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: ac2Ok.ghExec, now: T0 + 1200 });
  assert.equal(res2.pr, 283);

  // AC-2 negatives: ready_for_review predates review, comes from non-maintainer or bot, or timeline read fails.
  for (const [label, timeline, timelineError, match] of [
    ["predates review", [{ event: "ready_for_review", actor: "alice", bot: false, createdAt: new Date(T0 - 90_000).toISOString() }], null, /alice.*d50b92a/],
    ["equal timestamp", [{ event: "ready_for_review", actor: "alice", bot: false, createdAt: tReview1 }], null, /alice.*d50b92a/],
    ["non-maintainer", [{ event: "ready_for_review", actor: "carol", bot: false, createdAt: tReady }], null, /alice.*d50b92a/],
    ["bot actor", [{ event: "ready_for_review", actor: "alice", bot: true, createdAt: tReady }], null, /alice.*d50b92a/],
    ["timeline error", [], new Error("502 bad gateway"), /timeline could not be read/],
  ]) {
    const gh = makeGh({
      reviews: [{ id: 104, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "Design change" }],
      timeline,
      timelineError,
    });
    assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: gh.ghExec, now: T0 + 1300 }), match, label);
  }

  // AC-3: current-head change request always refuses (even if verifier mentions it or design was accepted).
  setVerifier(`### Maintainer comments\n- Review 105 (${curHead.slice(0, 7)}): respected.\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  const ac3Cur = makeGh({
    reviews: [{ id: 105, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: curHead, submittedAt: tReview1, body: "Still broken" }],
    timeline: [{ event: "ready_for_review", actor: "alice", bot: false, createdAt: tReady }],
  });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: ac3Cur.ghExec, now: T0 + 1400 }), /alice.*5a68ecc/);
  const failedCur = st.doc("supervisor").get()?.outcomes?.[`pr:283:${curHead}`];
  assert.equal(failedCur?.code, "changes-requested");
  assert.deepEqual(failedCur?.vars, { reviewer: "alice", head: "5a68ecc" });

  // AC-3: non-maintainer active change request refuses even on an older head.
  const ac3NonMaint = makeGh({
    reviews: [{ id: 106, login: "carol", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "External blocker" }],
    timeline: [{ event: "ready_for_review", actor: "alice", bot: false, createdAt: tReady }],
  });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: ac3NonMaint.ghExec, now: T0 + 1450 }), /carol.*d50b92a/);
  assert.equal(st.doc("supervisor").get()?.outcomes?.[`pr:283:${curHead}`]?.code, "changes-requested");

  // AC-3: reviewDecision === CHANGES_REQUESTED with no matching active review row fails closed without vars.
  const ac3NoRow = makeGh({ reviewDecision: "CHANGES_REQUESTED", reviews: [] });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: ac3NoRow.ghExec, now: T0 + 1500 }), /unresolved change requests/);
  const failedNoRow = st.doc("supervisor").get()?.outcomes?.[`pr:283:${curHead}`];
  assert.equal(failedNoRow?.code, "changes-requested");
  assert.equal(failedNoRow?.vars, undefined);

  // Negated "respected: no" does not clear an older-head review.
  setVerifier(`### Maintainer comments\n- Review 107 (${oldHead1.slice(0, 7)}): respected: no\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  const negatedColon = makeGh({
    reviews: [{ id: 107, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "Fix edge case" }],
    timeline: [],
  });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: negatedColon.ghExec, now: T0 + 1550 }), /alice.*d50b92a/);

  // A later APPROVED review from the same reviewer clears their earlier change request; DISMISSED/COMMENTED are inactive.
  const clearedByApprove = makeGh({
    reviewDecision: "REVIEW_REQUIRED",
    reviews: [
      { id: 108, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "Fix" },
      { id: 109, login: "alice", bot: false, state: "APPROVED", commit: oldHead2, submittedAt: tReview2, body: "LGTM" },
      { id: 110, login: "carol", bot: false, state: "DISMISSED", commit: curHead, submittedAt: tReady, body: "Dismissed" },
      { id: 111, login: "carol", bot: false, state: "COMMENTED", commit: curHead, submittedAt: tReady, body: "Note" },
    ],
  });
  const resCleared = approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: clearedByApprove.ghExec, now: T0 + 1600 });
  assert.equal(resCleared.pr, 283);
  assert.ok(!clearedByApprove.calls.some((a) => String(a[1] || "").endsWith("/timeline")));

  // Two active change requests on the same older commit do not clear via shared commit SHA,
  // and any negated matching entry blocks clearance even when an earlier matching entry says respected.
  setVerifier(`### Maintainer comments\n- ${oldHead1.slice(0, 7)} "rename X": respected\n- ${oldHead1.slice(0, 7)} "drop Y": not respected\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  const sharedCommit = makeGh({
    reviews: [
      { id: 112, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "rename X" },
      { id: 113, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview2, body: "drop Y" },
    ],
    timeline: [],
  });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: sharedCommit.ghExec, now: T0 + 1650 }), /alice.*d50b92a/);

  // Contradictory entries for the same review (positive first, negated second) refuse.
  setVerifier(`### Maintainer comments\n- Review 114: respected\n- Review 114: not respected\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  const contradictory = makeGh({
    reviews: [{ id: 114, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body: "check logic" }],
    timeline: [],
  });
  assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: contradictory.ghExec, now: T0 + 1680 }), /alice.*d50b92a/);

  // Short unquoted review bodies (< 20 chars) and backtick code spans do not falsely clear unrelated reviews.
  setVerifier(`### Maintainer comments\n- "please cover the fallback": respected; tests added in \`supervisor-gates.mjs\`.\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":28,"pr":283,"status":"pass","next":"maintainer","needs":null,"summary":"ok","head":"${curHead}"}\n\`\`\``);
  for (const [label, body] of [
    ["short unquoted body", "tests"],
    ["backtick path in body", "please check supervisor-gates.mjs error path"],
  ]) {
    const gh = makeGh({
      reviews: [{ id: 115, login: "alice", bot: false, state: "CHANGES_REQUESTED", commit: oldHead1, submittedAt: tReview1, body }],
      timeline: [],
    });
    assert.throws(() => approvePrGated({ dir, root: dir, pr: 283, head: curHead, maintainers: ["alice"], paseoAgentId: auto.agentId, ghExec: gh.ghExec, now: T0 + 1700 }), /alice.*d50b92a/, label);
  }
});

test("buildSupervisorPanel: available, guard off, session threshold, weekly threshold, and quota pause/resume (#2875)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-panel-quota-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = T0;
  const resetSession = new Date(now + 30 * 60_000).toISOString();
  const resetWeekly = new Date(now + 24 * 3600_000).toISOString();
  const st = filesState(dir);
  const makeConfig = (quota) => ({
    ...base,
    root: dir,
    dispatch: { ...base.dispatch, provider: "claude", providers: ["claude"], roles: {} },
    quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, ...quota },
  });
  const setClaudeUsage = (windows) => {
    st.doc("usage").set({
      v: 1,
      at: new Date(now).toISOString(),
      providers: { claude: { status: "ok", fetchedAt: new Date(now).toISOString(), windows, error: null } },
    });
  };
  const emptySnap = { issues: [], prs: [] };

  // 1. Available: below session and weekly thresholds.
  setClaudeUsage([
    { id: "session", label: "5h", usedPct: 40, resetsAt: resetSession },
    { id: "weekly", label: "7d", usedPct: 50, resetsAt: resetWeekly },
  ]);
  const engineAvail = { dir, config: makeConfig({}), repo: "acme/widgets", now: () => now };
  const panelAvail = buildSupervisorPanel(engineAvail, emptySnap, now);
  assert.equal(panelAvail.providers.length, 1);
  assert.equal(panelAvail.providers[0].name, "claude");
  assert.equal(panelAvail.providers[0].status.available, true);
  assert.equal(panelAvail.providers[0].status.kind, null);
  assert.equal(panelAvail.providers[0].status.pausePercent, 90);
  assert.deepEqual(
    panelAvail.providers[0].quota.windows.map((w) => ({ usedPercent: w.usedPercent, resetsAt: w.resetsAt })),
    [{ usedPercent: 40, resetsAt: resetSession }, { usedPercent: 50, resetsAt: resetWeekly }],
  );
  assert.equal(selectSupervisorEvents(panelAvail, emptySnap, {}, now, { mode: "autopilot" }).out.some((e) => e.kind === "quota"), false);

  // 2. Guard off: high usage still counts as available and never fires quota pause.
  setClaudeUsage([{ id: "session", label: "5h", usedPct: 99, resetsAt: resetSession }]);
  const engineOff = { dir, config: makeConfig({ enabled: false }), repo: "acme/widgets", now: () => now };
  const panelOff = buildSupervisorPanel(engineOff, emptySnap, now);
  assert.equal(panelOff.providers[0].status.available, true);
  assert.equal(panelOff.providers[0].status.kind, null);
  assert.equal(panelOff.providers[0].status.detail, "guard off");
  assert.equal(selectSupervisorEvents(panelOff, emptySnap, {}, now, { mode: "autopilot" }).out.some((e) => e.kind === "quota"), false);

  // 3. Weekly window between pausePercent (90) and weeklyAskPercent (98): stays available, no false quota pause.
  setClaudeUsage([
    { id: "session", label: "5h", usedPct: 20, resetsAt: resetSession },
    { id: "weekly", label: "7d", usedPct: 95, resetsAt: resetWeekly },
  ]);
  const panelWeeklyMid = buildSupervisorPanel(engineAvail, emptySnap, now);
  assert.equal(panelWeeklyMid.providers[0].status.available, true);
  assert.equal(panelWeeklyMid.providers[0].status.kind, null);
  assert.equal(selectSupervisorEvents(panelWeeklyMid, emptySnap, {}, now, { mode: "autopilot" }).out.some((e) => e.kind === "quota"), false);

  // 4. Weekly window at weeklyAskPercent (98): threshold block and quota pause using weekly reset (not session reset).
  setClaudeUsage([
    { id: "session", label: "5h", usedPct: 20, resetsAt: resetSession },
    { id: "weekly", label: "7d", usedPct: 98, resetsAt: resetWeekly },
  ]);
  const panelWeeklyOver = buildSupervisorPanel(engineAvail, emptySnap, now);
  assert.equal(panelWeeklyOver.providers[0].status.available, false);
  assert.equal(panelWeeklyOver.providers[0].status.kind, "threshold");
  assert.equal(panelWeeklyOver.providers[0].status.resetsAt, resetWeekly);
  const weeklyPaused = selectSupervisorEvents(panelWeeklyOver, emptySnap, {}, now, { mode: "autopilot" });
  assert.equal(weeklyPaused.out[0]?.msg, "quota pause");
  assert.equal(weeklyPaused.quota.until, Math.round(Date.parse(resetWeekly) / 60_000));
  // Rolling the session window during the weekly block keeps `until` on the weekly reset and emits no repeat pause.
  const nextSession = new Date(now + 5 * 3600_000).toISOString();
  setClaudeUsage([
    { id: "session", label: "5h", usedPct: 5, resetsAt: nextSession },
    { id: "weekly", label: "7d", usedPct: 98, resetsAt: resetWeekly },
  ]);
  const panelWeeklyRolled = buildSupervisorPanel(engineAvail, emptySnap, now + 35 * 60_000);
  const weeklyRepeat = selectSupervisorEvents(panelWeeklyRolled, emptySnap, { quota: weeklyPaused.quota }, now + 35 * 60_000, { mode: "autopilot" });
  assert.equal(weeklyRepeat.quota.until, weeklyPaused.quota.until);
  assert.equal(weeklyRepeat.out.some((e) => e.kind === "quota"), false);

  // 5. Session window at pausePercent (90): threshold block -> quota pause, then drop below -> quota resume.
  setClaudeUsage([{ id: "session", label: "5h", usedPct: 90, resetsAt: resetSession }]);
  const panelSessionOver = buildSupervisorPanel(engineAvail, emptySnap, now);
  assert.equal(panelSessionOver.providers[0].status.available, false);
  assert.equal(panelSessionOver.providers[0].status.kind, "threshold");
  assert.equal(panelSessionOver.providers[0].status.resetsAt, resetSession);
  const sessionPaused = selectSupervisorEvents(panelSessionOver, emptySnap, {}, now, { mode: "autopilot" });
  assert.equal(sessionPaused.out[0]?.msg, "quota pause");

  setClaudeUsage([{ id: "session", label: "5h", usedPct: 30, resetsAt: resetSession }]);
  const panelResumed = buildSupervisorPanel(engineAvail, emptySnap, now + 60_000);
  assert.equal(panelResumed.providers[0].status.available, true);
  const sessionResumed = selectSupervisorEvents(panelResumed, emptySnap, { quota: sessionPaused.quota }, now + 60_000, { mode: "autopilot" });
  assert.equal(sessionResumed.out[0]?.msg, "quota resume");

  // 6. Legacy fallback: when status.kind is absent, window percentage fallback still marks the provider exhausted.
  const legacyPanel = {
    providers: [{ name: "claude", quota: { windows: [{ usedPercent: 99, resetsAt: resetSession }] }, status: { available: true } }],
    paused: [], permissions: [], decisions: [], stalls: [], toApprove: [],
  };
  const legacyPaused = selectSupervisorEvents(legacyPanel, emptySnap, {}, now, { mode: "autopilot" });
  assert.equal(legacyPaused.out[0]?.msg, "quota pause");
});

test("buildSupervisorPanel: pooled targets filter usage windows and gate per pool (#2875)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-panel-pool-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = T0;
  const resetA = new Date(now + 40 * 60_000).toISOString();
  const resetB = new Date(now + 80 * 60_000).toISOString();
  const st = filesState(dir);
  const config = {
    ...base,
    root: dir,
    dispatch: { ...base.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "agy:claude-gpt"], roles: {} },
    quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98 },
  };
  const engine = { dir, config, repo: "acme/widgets", now: () => now };
  const emptySnap = { issues: [], prs: [] };

  // One pool over quota (gemini 95%), sibling pool available (claude 20%).
  st.doc("usage").set({
    v: 1,
    at: new Date(now).toISOString(),
    providers: {
      antigravity: {
        status: "ok",
        fetchedAt: new Date(now).toISOString(),
        windows: [
          { id: "gemini-session", label: "Gemini 5h", usedPct: 95, resetsAt: resetA },
          { id: "claude-session", label: "Claude 5h", usedPct: 20, resetsAt: resetB },
        ],
        error: null,
      },
    },
  });
  const partial = buildSupervisorPanel(engine, emptySnap, now);
  const gemini = partial.providers.find((p) => p.name === "agy:gemini");
  const claudeGpt = partial.providers.find((p) => p.name === "agy:claude-gpt");
  assert.equal(gemini.status.available, false);
  assert.equal(gemini.status.kind, "threshold");
  assert.equal(gemini.quota.windows.length, 1);
  assert.equal(gemini.quota.windows[0].usedPercent, 95);
  assert.equal(claudeGpt.status.available, true);
  assert.equal(claudeGpt.status.kind, null);
  assert.equal(claudeGpt.quota.windows.length, 1);
  assert.equal(claudeGpt.quota.windows[0].usedPercent, 20);
  assert.equal(selectSupervisorEvents(partial, emptySnap, {}, now, { mode: "autopilot" }).out.some((e) => e.kind === "quota"), false);

  // Both pools over quota -> quota pause.
  st.doc("usage").set({
    v: 1,
    at: new Date(now).toISOString(),
    providers: {
      antigravity: {
        status: "ok",
        fetchedAt: new Date(now).toISOString(),
        windows: [
          { id: "gemini-session", label: "Gemini 5h", usedPct: 95, resetsAt: resetA },
          { id: "claude-session", label: "Claude 5h", usedPct: 92, resetsAt: resetB },
        ],
        error: null,
      },
    },
  });
  const full = buildSupervisorPanel(engine, emptySnap, now);
  assert.equal(full.providers.every((p) => !p.status.available), true);
  assert.equal(selectSupervisorEvents(full, emptySnap, {}, now, { mode: "autopilot" }).out[0]?.msg, "quota pause");
});

test("buildSupervisorPanel: recovery rejection and recovery probe block availability and trigger quota pause (#2875)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-panel-rec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = T0;
  const retryAt = now + 20 * 60_000;
  const st = filesState(dir);
  const config = {
    ...base,
    root: dir,
    dispatch: { ...base.dispatch, provider: "claude", providers: ["claude"], roles: {} },
    quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98 },
  };
  const engine = { dir, config, repo: "acme/widgets", now: () => now };
  const emptySnap = { issues: [], prs: [] };
  st.doc("usage").set({
    v: 1,
    at: new Date(now - 60_000).toISOString(),
    providers: {
      claude: { status: "ok", fetchedAt: new Date(now - 60_000).toISOString(), windows: [{ id: "session", label: "5h", usedPct: 10, resetsAt: new Date(retryAt).toISOString() }], error: null },
    },
  });

  // 1. Active recovery rejection holds the target unavailable.
  st.doc("quota-rejections").set({ claude: { retryAt, observedAt: new Date(now).toISOString() } });
  const rejected = buildSupervisorPanel(engine, emptySnap, now);
  assert.equal(rejected.providers[0].status.available, false);
  assert.equal(rejected.providers[0].status.kind, "threshold");
  assert.equal(rejected.providers[0].status.resetsAt, new Date(retryAt).toISOString());
  assert.equal(selectSupervisorEvents(rejected, emptySnap, {}, now, { mode: "autopilot" }).out[0]?.msg, "quota pause");

  // 2. Clear rejection and install an active recovery probe -> kind === "probe" and quota pause.
  st.doc("quota-rejections").set({});
  createRun(st, {
    v: 2, run: "probe-run-1", role: "implementer", phase: "implement",
    ref: { issue: 12, pr: null }, provider: "claude", state: "running",
    quotaProbe: "claude", times: { admitted: new Date(now - 5000).toISOString(), updated: new Date(now).toISOString() },
  }, now);
  const probed = buildSupervisorPanel(engine, emptySnap, now);
  assert.equal(probed.providers[0].status.available, false);
  assert.equal(probed.providers[0].status.kind, "probe");
  assert.equal(probed.providers[0].status.probe?.run, "probe-run-1");
  assert.equal(selectSupervisorEvents(probed, emptySnap, {}, now, { mode: "autopilot" }).out[0]?.msg, "quota pause");
});

test("buildSupervisorPanel: recoverableStaleTarget sees real provider availability and blocks when exhausted or held by recovery (#2875)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-panel-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = T0;
  const head = "551807ead57cfd97206e24e630bec1818c44b158";
  const oldRun = { v: 2, run: "7685ab37bf02", ref: { issue: 1, pr: 8 }, times: { admitted: new Date(now - 7000).toISOString() }, role: "verifier", state: "recorded", targetHead: "a".repeat(40), result: { status: "pass", head } };
  const proof = prApprovalProof(8, head, [oldRun]);
  const st = filesState(dir);
  st.doc("merge-queue").set({ v: 1, prs: [], holds: [{ issue: 1, pr: 8, head, stage: "awaiting-approval" }] });
  const snap = {
    defaultBranch: "main",
    prs: [{ number: 8, complete: true, headRefOid: head, baseRefName: "main", isCrossRepository: false, checkState: "SUCCESS", mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED" }],
    issues: [{ number: 1, labels: [] }],
  };
  const config = {
    ...base,
    root: dir,
    dispatch: { ...base.dispatch, provider: "claude", providers: ["claude"], roles: {} },
    quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98 },
  };
  const engine = { dir, config, repo: "acme/widgets", now: () => now };

  // Available target -> recoverableStaleTarget returns true.
  st.doc("usage").set({
    v: 1,
    at: new Date(now).toISOString(),
    providers: { claude: { status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "session", label: "5h", usedPct: 30, resetsAt: new Date(now + 1800_000).toISOString() }], error: null } },
  });
  assert.equal(recoverableStaleTarget(proof, buildSupervisorPanel(engine, snap, now), snap), true);

  // Over quota -> recoverableStaleTarget returns false.
  st.doc("usage").set({
    v: 1,
    at: new Date(now).toISOString(),
    providers: { claude: { status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "session", label: "5h", usedPct: 95, resetsAt: new Date(now + 1800_000).toISOString() }], error: null } },
  });
  assert.equal(recoverableStaleTarget(proof, buildSupervisorPanel(engine, snap, now), snap), false);

  // Under quota but held by recovery rejection -> recoverableStaleTarget returns false.
  st.doc("usage").set({
    v: 1,
    at: new Date(now - 60_000).toISOString(),
    providers: { claude: { status: "ok", fetchedAt: new Date(now - 60_000).toISOString(), windows: [{ id: "session", label: "5h", usedPct: 20, resetsAt: new Date(now + 1800_000).toISOString() }], error: null } },
  });
  st.doc("quota-rejections").set({ claude: { retryAt: now + 1800_000, observedAt: new Date(now).toISOString() } });
  assert.equal(recoverableStaleTarget(proof, buildSupervisorPanel(engine, snap, now), snap), false);

  // Parity check: panelState() provider status matches buildSupervisorPanel's status shape.
  const fullPanel = panelState({ config, dir, now });
  const supPanel = buildSupervisorPanel(engine, snap, now);
  assert.deepEqual(fullPanel.providers[0].status, supPanel.providers[0].status);
});
