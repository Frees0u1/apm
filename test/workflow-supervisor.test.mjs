// Supervisor modes (idle | copilot | autopilot), runtime switching, event selection, PR approval proof,
// lease-based retry/escalation, and stale-target reverify.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateValue } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { briefSupervisor, supervisorBrief } from "../workflow/lib/engine/overseer.mjs";
import {
  buildSupervisorPanel,
  commitSupervisorDelivery,
  evaluateSupervisor,
  markEventsDelivered,
  permissionFact,
  prApprovalProof,
  reconcileSupervisorEvents,
  recoverableStaleTarget,
  selectSupervisorEvents,
} from "../workflow/lib/engine/supervisor.mjs";
import { runSupervisorCli } from "../workflow/lib/supervisor-cli.mjs";
import { readMode, setMode, supervisorModeOf } from "../workflow/lib/supervisor-mode.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { createRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-15T10:00:00Z");

test("supervisor-mode: runtime switch wins over config, takes effect immediately, and rejects invalid modes", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-mode-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(supervisorModeOf(base, dir), "copilot");
  assert.equal(supervisorModeOf({ ...base, overseer: { mode: "on" } }, dir), "autopilot");
  assert.equal(supervisorModeOf({ ...base, overseer: { mode: "off" } }, dir), "idle");
  assert.equal(supervisorModeOf({ ...base, supervisor: { mode: "autopilot" }, overseer: { mode: "off" } }, dir), "autopilot");

  assert.throws(() => setMode(dir, "turbo"), /idle, copilot, autopilot/);

  const rec = setMode(dir, "idle", { by: "alice", now: T0 });
  assert.equal(rec.mode, "idle");
  assert.equal(readMode(dir).by, "alice");
  assert.equal(supervisorModeOf({ ...base, supervisor: { mode: "autopilot" } }, dir), "idle", "runtime switch beats config");

  setMode(dir, "autopilot", { by: "alice", now: T0 + 1000 });
  assert.equal(supervisorModeOf(base, dir), "autopilot");
  assert.equal(decisions.overseerModeOf(base, dir), "on");

  setMode(dir, "copilot", { by: "alice", now: T0 + 2000 });
  assert.equal(decisions.overseerModeOf(base, dir), "recommend");

  for (const mode of ["idle", "copilot", "autopilot"]) assert.deepEqual(validateValue({ supervisor: { mode } }).errors, []);
  assert.equal(validateValue({ supervisor: { mode: "bogus" } }).errors.length, 1);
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
  assert.equal(mem.list({ labels: { "apm.role": "overseer" } }).length, 0);

  // Switch live to copilot: wakes agent with report.language (zh-CN) and refuses agent decide.
  setMode(dir, "copilot", { by: "alice", now: T0 + 1000 });
  const copilotRun = await briefSupervisor(engine);
  assert.equal(copilotRun.created, true);
  assert.match(mem.agents.get(copilotRun.agentId).spec.prompt, /in zh-CN \(report\.language\)/);
  assert.throws(() => decisions.decide(dir, d.id, "retry", { fromAgent: true, overseerMode: decisions.overseerModeOf(config, dir) }), { code: "OVERSEER_OFF" });
  const rec = decisions.recommend(dir, d.id, "retry", { why: "建议重试", by: "supervisor:1", overseerMode: decisions.overseerModeOf(config, dir) });
  assert.equal(rec.recommendation.why, "建议重试");

  // Switch live back to idle: archives engine agent immediately.
  setMode(dir, "idle", { by: "alice", now: T0 + 2000 });
  const offRes = await briefSupervisor(engine);
  assert.equal(offRes.archived, copilotRun.agentId);

  // Brief text in autopilot mentions unattended gates and report.language.
  assert.match(supervisorBrief({ repo: "a/b", mode: "on", language: "zh-CN" }), /autopilot.*unattended.*zh-CN/s);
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

test("supervisor proof, lease retries, escalation, retirement, and stale-target reverify", (t) => {
  const now = T0;
  const at = new Date(now - 7000).toISOString();
  const head = "551807ead57cfd97206e24e630bec1818c44b158";
  const pass = { v: 2, run: "7685ab37bf02", ref: { issue: 1, pr: 705 }, times: { admitted: at }, role: "verifier", state: "recorded", targetHead: head, result: { status: "pass", head } };
  const newer = { ...pass, times: { admitted: new Date(now).toISOString() } };

  assert.equal(prApprovalProof(705, head, [pass]).verified, true);
  assert.equal(prApprovalProof(705, head, [pass, { ...newer, result: { status: "fail" } }]).verified, false);
  assert.equal(prApprovalProof(705, head, [pass, { ...newer, role: "implementer" }]).verified, false);
  assert.equal(prApprovalProof(705, head, [{ ...pass, targetHead: "0".repeat(40) }]).verified, false);
  assert.equal(prApprovalProof(705, head, [pass, { ...newer, state: "running" }]).verified, false);
  assert.equal(prApprovalProof(705, head, []).verified, false);

  assert.equal(permissionFact({ run: "r1", request: "bad;command" }).request, null);
  assert.equal(permissionFact({ run: "r1", request: "perm-1", ref: { issue: 9 } }).issue, 9);

  // Lease retry cap (2 attempts) then escalate, then retire when gone.
  const events = [
    { key: "k-perm", kind: "permission", msg: "permission", fact: { run: "r1", request: "p1", issue: 9 } },
    { key: "k-rev", kind: "review", msg: "review", fact: { pr: 705, head } },
  ];
  let r = reconcileSupervisorEvents(events, {}, now);
  assert.equal(r.due.length, 2);
  markEventsDelivered(r.items, events, now);
  assert.equal(reconcileSupervisorEvents(events, structuredClone(r.items), now + 30_000).due.length, 0);
  assert.equal(reconcileSupervisorEvents(events, structuredClone(r.items), now + 91_000).due.length, 1);
  r = reconcileSupervisorEvents(events, structuredClone(r.items), now + 151_000);
  assert.equal(r.due.length, 2);
  markEventsDelivered(r.items, r.due, now + 151_000);
  const afterCap = reconcileSupervisorEvents(events, structuredClone(r.items), now + 310_000);
  assert.equal(afterCap.due.length, 0);
  assert.equal(afterCap.alerts.length, 2);
  assert.equal(reconcileSupervisorEvents([], r.items, now + 310_000).retired.length, 2);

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

  // 2. `supervisor status` reads configured mode when no runtime switch exists.
  out.length = 0;
  runSupervisorCli({
    sub: "status", rest: [], root: dir, dir, paseoAgentId: null,
    flag: () => false, option: (_k, d) => d, fail: (m) => { throw new Error(m); },
    ctx: () => ({ config: { ...base, supervisor: { mode: "autopilot" } } }),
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
});
