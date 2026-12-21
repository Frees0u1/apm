import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { createRun, holdsSlot, isActive, isPermissionWaiting, newRun, ownsTarget, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { activeBindings, bindingWaits, editBinding, readBinding } from "../workflow/lib/engine/implementers.mjs";
import { requestDecision, decide } from "../workflow/lib/engine/decisions.mjs";
import { answerPermission, brokerRequests } from "../workflow/lib/engine/permissions.mjs";
import { nonBlockingState, nonBlockingStep, parseWaitMinutes, setNonBlocking } from "../workflow/lib/engine/non-blocking.mjs";
import { panelState, livePanelState } from "../workflow/lib/engine/panel.mjs";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "apm-nb-"));

function makeConfig(overrides = {}) {
  return {
    branchPrefix: "agent/issue-",
    dispatch: {
      provider: "claude",
      providers: ["claude"],
      capacity: { implementer: 1, planner: 1, verifier: 1, reviewer: 1, setup: 1 },
      maxOpenIssues: 1,
      nonBlocking: { enabled: false, waitMinutes: 15 },
      ...(overrides.dispatch || {}),
    },
    permissions: { rules: {}, readable: [], policies: {} },
    ...overrides,
  };
}

function makePermissionWaitingRun(state, { run = "run-1", issue = 10, role = "implementer", agentId = "agent-1", askAt, reqId = "req-1", now }) {
  createRun(state, { ...newRun({ role, phase: "implement", ref: { issue, pr: null }, provider: "claude", model: "sonnet" }, now), run }, now);
  transition(state, run, "starting", {}, now);
  updateRun(state, run, { backend: { kind: "paseo", agentId } }, now);
  transition(state, run, "running", {}, now);
  transition(state, run, "waiting", {
    waitReason: "permission",
    permissions: { [reqId]: "pending" },
    asks: { [reqId]: { at: new Date(askAt).toISOString(), subject: "npm test", pattern: "command npm test", rule: "ask" } },
  }, now);
  return readRun(state, run);
}

test("parseWaitMinutes validates 1m..5h and rejects invalid/out-of-range inputs", () => {
  assert.equal(parseWaitMinutes(1), 1);
  assert.equal(parseWaitMinutes(15), 15);
  assert.equal(parseWaitMinutes(300), 300);
  assert.equal(parseWaitMinutes("15"), 15);
  assert.equal(parseWaitMinutes("15m"), 15);
  assert.equal(parseWaitMinutes("1h"), 60);
  assert.equal(parseWaitMinutes("1.5h"), 90);
  assert.equal(parseWaitMinutes("5h"), 300);
  assert.throws(() => parseWaitMinutes(0), { code: "INVALID_WAIT_MINUTES" });
  assert.throws(() => parseWaitMinutes(301), { code: "INVALID_WAIT_MINUTES" });
  assert.throws(() => parseWaitMinutes("6h"), { code: "INVALID_WAIT_MINUTES" });
  assert.throws(() => parseWaitMinutes("0m"), { code: "INVALID_WAIT_MINUTES" });
  assert.throws(() => parseWaitMinutes("30s"), { code: "INVALID_WAIT_MINUTES" });
  assert.throws(() => parseWaitMinutes("abc"), { code: "INVALID_WAIT_MINUTES" });
  assert.throws(() => parseWaitMinutes(1.5), { code: "INVALID_WAIT_MINUTES" });
});

test("nonBlockingState falls back to config defaults and persists runtime overrides", () => {
  const dir = tmpDir();
  const state = filesState(dir);
  const config = makeConfig({ dispatch: { nonBlocking: { enabled: false, waitMinutes: 20 } } });

  const initial = nonBlockingState(state, config);
  assert.equal(initial.enabled, false);
  assert.equal(initial.waitMinutes, 20);
  assert.equal(initial.source, "config");

  const updated = setNonBlocking(state, config, { enabled: true, waitMinutes: "30m", by: "tester", now: 1_700_000_000_000 });
  assert.equal(updated.enabled, true);
  assert.equal(updated.waitMinutes, 30);
  assert.equal(updated.source, "runtime");
  assert.equal(updated.updatedBy, "tester");

  const reloaded = nonBlockingState(filesState(dir), config);
  assert.equal(reloaded.enabled, true);
  assert.equal(reloaded.waitMinutes, 30);
});

test("nonBlockingStep suspends permission-waiting run past threshold and releases holdsSlot without losing ownership", async () => {
  const dir = tmpDir();
  const state = filesState(dir);
  const config = makeConfig({ dispatch: { nonBlocking: { enabled: true, waitMinutes: 15 } } });
  const t0 = 1_700_000_000_000;
  makePermissionWaitingRun(state, { run: "run-1", issue: 10, askAt: t0, now: t0 });

  // Before threshold: still holds slot
  const rBefore = readRun(state, "run-1");
  assert.equal(isPermissionWaiting(rBefore), true);
  assert.equal(holdsSlot(rBefore), true);

  const stepEarly = await nonBlockingStep({ state, config, now: () => t0 + 10 * 60_000 });
  assert.deepEqual(stepEarly.suspendedRuns, []);
  assert.equal(readRun(state, "run-1").userWaitSuspended ?? null, null);

  // Past threshold: marked userWaitSuspended, releases holdsSlot, keeps isActive & ownsTarget
  const stepPast = await nonBlockingStep({ state, config, now: () => t0 + 16 * 60_000 });
  assert.deepEqual(stepPast.suspendedRuns, ["run-1"]);
  const rAfter = readRun(state, "run-1");
  assert.ok(rAfter.userWaitSuspended);
  assert.equal(rAfter.userWaitSuspended.reason, "permission");
  assert.equal(rAfter.userWaitSuspended.thresholdMinutes, 15);
  assert.equal(holdsSlot(rAfter), false);
  assert.equal(isActive(rAfter), true);
  assert.equal(ownsTarget(rAfter), true);
  assert.equal(rAfter.backend.agentId, "agent-1");
});

test("nonBlockingStep suspends standby implementer binding with open decision card and releases maxOpenIssues slot", async () => {
  const dir = tmpDir();
  const state = filesState(dir);
  const config = makeConfig({ dispatch: { nonBlocking: { enabled: true, waitMinutes: 15 } } });
  const t0 = 1_700_000_000_000;

  editBinding(state, 42, (b) => {
    b.agent = { kind: "paseo", agentId: "agent-42", run: "run-42", provider: "claude", model: "sonnet" };
    b.worktree = "/tmp/wt-42";
    b.history.push({ at: new Date(t0).toISOString(), what: "turn.end", outcome: "awaiting-approval" });
    return b;
  }, t0);

  const { decision: d } = requestDecision(state, {
    key: "ask:issue-42",
    kind: "ask",
    target: "issue-42",
    ref: { issue: 42, pr: null },
    question: "Pick A or B?",
    options: [{ id: "A", label: "A", effect: "do A" }, { id: "B", label: "B", effect: "do B" }],
  }, t0);

  assert.equal(activeBindings(state, []).length, 1);

  const stepPast = await nonBlockingStep({ state, config, now: () => t0 + 20 * 60_000 });
  assert.deepEqual(stepPast.suspendedBindings, [42]);
  const bSuspended = readBinding(state, 42);
  assert.ok(bSuspended.userWaitSuspended);
  assert.equal(bSuspended.userWaitSuspended.decisionId, d.id);
  assert.equal(bSuspended.worktree, "/tmp/wt-42");
  assert.equal(bSuspended.agent.agentId, "agent-42");
  assert.equal(bindingWaits(bSuspended), true);
  assert.equal(activeBindings(state, []).length, 0);

  // Answering the decision card clears suspension on the next tick (even if Non-blocking mode is turned off)
  decide(state, d.id, "A", { by: "maintainer", maintainers: ["maintainer"] }, t0 + 21 * 60_000);
  setNonBlocking(state, config, { enabled: false, by: "maintainer", now: t0 + 21 * 60_000 });
  const stepClear = await nonBlockingStep({ state, config, now: () => t0 + 22 * 60_000 });
  assert.deepEqual(stepClear.clearedBindings, [42]);
  assert.equal(readBinding(state, 42).userWaitSuspended ?? null, null);
});

test("answerPermission resumes immediately when a slot is free, or queues pendingResume when full without brokerRequests bypass", async () => {
  const dir = tmpDir();
  const state = filesState(dir);
  const config = makeConfig({
    dispatch: { capacity: { implementer: 1 }, nonBlocking: { enabled: true, waitMinutes: 15 } },
    permissions: { rules: { implementer: [{ match: "command my-custom-tool*", decision: "allow" }] }, readable: [], policies: {} },
  });
  const t0 = 1_700_000_000_000;

  // Run 1 waiting on permission and suspended
  makePermissionWaitingRun(state, { run: "run-1", issue: 10, askAt: t0, reqId: "req-1", now: t0 });
  await nonBlockingStep({ state, config, now: () => t0 + 20 * 60_000 });
  assert.ok(readRun(state, "run-1").userWaitSuspended);

  // Run 2 starts and takes the 1 implementer slot
  createRun(state, { ...newRun({ role: "implementer", phase: "implement", ref: { issue: 11, pr: null }, provider: "claude", model: "sonnet" }, t0 + 21 * 60_000), run: "run-2" }, t0 + 21 * 60_000);
  transition(state, "run-2", "starting", {}, t0 + 21 * 60_000);
  updateRun(state, "run-2", { backend: { kind: "paseo", agentId: "agent-2" } }, t0 + 21 * 60_000);
  transition(state, "run-2", "running", {}, t0 + 21 * 60_000);

  const delivered = [];
  const backend = {
    async respondToPermission(handle, reqId, response) {
      delivered.push({ agentId: handle.agentId, reqId, response });
    },
  };
  const grants = [];
  const store = {
    grants: () => grants,
    addGrant: (g) => {
      const rec = { id: `g-${grants.length + 1}`, ...g };
      grants.push(rec);
      return rec;
    },
    runtime: () => [],
  };
  const engine = { dir, state, config, store, backend, backends: { paseo: backend }, now: () => t0 + 22 * 60_000 };

  // Answer with "always" while slot is full: grant is written immediately, response is queued (not delivered yet)
  const ans = await answerPermission(engine, "run-1", "req-1", "always", { by: "maintainer", backend });
  assert.equal(ans.queued, true);
  assert.equal(grants.length, 1);
  assert.equal(delivered.length, 0);
  const rQueued = readRun(state, "run-1");
  assert.equal(rQueued.permissions["req-1"], "queued");
  assert.equal(rQueued.asks["req-1"], undefined);
  assert.equal(rQueued.userWaitSuspended.pendingResume.requestId, "req-1");

  // brokerRequests must NOT deliver req-1 via the newly written grant while pendingResume is queued
  const left = await brokerRequests(engine, rQueued, {
    requests: [{ id: "req-1", toolName: "Bash", input: { command: "npm test" } }],
  }, backend);
  assert.equal(left, 1);
  assert.equal(delivered.length, 0);

  // nonBlockingStep while run-2 still holds the slot: still queued
  const stepFull = await nonBlockingStep(engine);
  assert.deepEqual(stepFull.resumedRuns, []);
  assert.equal(delivered.length, 0);

  // Run 2 finishes -> slot opens -> nonBlockingStep delivers pendingResume and clears userWaitSuspended
  // Advance clock by >waitMinutes so a stale re-suspend bug in Pass 2a would trigger if not guarded
  transition(state, "run-2", "cancelled", {}, t0 + 23 * 60_000);
  const stepFree = await nonBlockingStep({ ...engine, now: () => t0 + 45 * 60_000 });
  assert.deepEqual(stepFree.resumedRuns, ["run-1"]);
  assert.deepEqual(stepFree.suspendedRuns, []);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].reqId, "req-1");
  assert.deepEqual(delivered[0].response, { behavior: "allow" });
  const rResumed = readRun(state, "run-1");
  assert.equal(rResumed.userWaitSuspended, null);
  assert.equal(rResumed.permissions["req-1"], "approve");
  assert.equal(holdsSlot(rResumed), true);
});

test("brokerRequests queues pendingResume instead of delivering directly when a suspended run matches a new grant while capacity is full", async () => {
  const dir = tmpDir();
  const state = filesState(dir);
  const config = makeConfig({
    dispatch: { capacity: { implementer: 1 }, nonBlocking: { enabled: true, waitMinutes: 15 } },
    permissions: { rules: { implementer: [{ match: "command my-custom-tool*", decision: "allow" }] }, readable: [], policies: {} },
  });
  const t0 = 1_700_000_000_000;

  // Run 1 waiting on permission and suspended (pendingResume is null)
  makePermissionWaitingRun(state, { run: "run-1", issue: 10, askAt: t0, reqId: "req-1", now: t0 });
  await nonBlockingStep({ state, config, now: () => t0 + 20 * 60_000 });
  assert.ok(readRun(state, "run-1").userWaitSuspended);

  // Run 2 holds the only implementer slot
  createRun(state, { ...newRun({ role: "implementer", phase: "implement", ref: { issue: 11, pr: null }, provider: "claude", model: "sonnet" }, t0 + 21 * 60_000), run: "run-2" }, t0 + 21 * 60_000);
  transition(state, "run-2", "starting", {}, t0 + 21 * 60_000);
  updateRun(state, "run-2", { backend: { kind: "paseo", agentId: "agent-2" } }, t0 + 21 * 60_000);
  transition(state, "run-2", "running", {}, t0 + 21 * 60_000);

  const delivered = [];
  const backend = {
    async respondToPermission(handle, reqId, response) {
      delivered.push({ agentId: handle.agentId, reqId, response });
    },
  };
  // A matching grant was added externally (e.g. from another run or CLI)
  const store = {
    grants: () => [{ id: "g-ext", role: "implementer", pattern: "command my-custom-tool*", by: "maintainer", at: new Date(t0 + 22 * 60_000).toISOString() }],
    runtime: () => [],
  };
  const engine = { dir, state, config, store, backend, backends: { paseo: backend }, now: () => t0 + 22 * 60_000 };

  const left = await brokerRequests(engine, readRun(state, "run-1"), {
    requests: [{ id: "req-1", name: "Bash", input: { command: "my-custom-tool --run" } }],
  }, backend);
  assert.equal(left, 1);
  assert.equal(delivered.length, 0);
  const rQueued = readRun(state, "run-1");
  assert.equal(rQueued.permissions["req-1"], "queued");
  assert.equal(rQueued.userWaitSuspended?.pendingResume?.requestId, "req-1");
});

test("panelState and livePanelState expose nonBlocking state and per-run userWaitSuspended", async () => {
  const dir = tmpDir();
  const state = filesState(dir);
  const config = makeConfig({ dispatch: { nonBlocking: { enabled: true, waitMinutes: 15 } } });
  const t0 = 1_700_000_000_000;
  makePermissionWaitingRun(state, { run: "run-1", issue: 10, askAt: t0, now: t0 });
  await nonBlockingStep({ state, config, now: () => t0 + 20 * 60_000 });

  const full = panelState({ config, dir, now: t0 + 21 * 60_000 });
  assert.equal(full.nonBlocking.enabled, true);
  assert.equal(full.nonBlocking.waitMinutes, 15);
  assert.ok(full.runs.find((r) => r.run === "run-1")?.userWaitSuspended);

  const live = livePanelState({ config, dir, now: t0 + 21 * 60_000 });
  assert.equal(live.nonBlocking.enabled, true);
  assert.equal(live.nonBlocking.waitMinutes, 15);
  assert.ok(live.runs.find((r) => r.run === "run-1")?.userWaitSuspended);
});

test("CLI apm-flow engine non-blocking rejects conflicting flags and out-of-range wait", () => {
  const bin = path.resolve("bin/apm-flow.mjs");
  assert.throws(
    () => execFileSync(process.execPath, [bin, "engine", "non-blocking", "--on", "--off"], { encoding: "utf8", stdio: "pipe" }),
    /cannot pass both --on and --off/,
  );
  assert.throws(
    () => execFileSync(process.execPath, [bin, "engine", "non-blocking", "--wait", "6h"], { encoding: "utf8", stdio: "pipe" }),
    /out of range/,
  );
});
