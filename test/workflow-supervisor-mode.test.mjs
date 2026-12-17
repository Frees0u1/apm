// supervisor.mode: on | recommend | off, against the in-memory backend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { validateValue } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { briefSupervisor, supervisorBrief } from "../workflow/lib/engine/supervisor-agent.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { recordStall } from "../workflow/lib/engine/stalls.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { engineHeader } from "../shared/panel.ts";
import { editSession, readSession } from "../workflow/lib/supervisor-session.mjs";
import { setMode, supervisorModeOf } from "../workflow/lib/supervisor-mode.mjs";
import { needsUser, summarize } from "../workflow/lib/status.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");
const ask = (dir, key) =>
  decisions.requestDecision(dir, {
    kind: "stalled", key, target: key, ref: { issue: 12 }, question: `What about ${key}?`,
    options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds the issue" }],
  }, T0).decision;

function setup(t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ov-mode-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mem = memoryBackend();
  setMode(dir, mode, { by: "alice", now: T0, authorize: mode === "autopilot" });
  const config = { ...base, root: dir };
  const engine = { dir, config, repo: "acme/widgets", now: () => T0, backends: { memory: mem }, launcher: { backend: "memory" } };
  return { dir, mem, engine, config };
}

test("config: supervisor accepts provider/model/effort and rejects mode in profile config", () => {
  assert.deepEqual(validateValue({ supervisor: { provider: "claude", model: "sonnet", effort: "medium" } }).errors, []);
  assert.equal(validateValue({ supervisor: { mode: "idle" } }).warnings.length, 1);
  assert.equal(supervisorModeOf(base), "copilot");
});

test("off: no agent is created and nothing is briefed", async (t) => {
  const { dir, mem, engine } = setup(t, "idle");
  const d = ask(dir, "run:r1:lost");
  assert.deepEqual(await briefSupervisor(engine), { off: true });
  assert.equal(mem.list({ labels: { "apm.role": "supervisor" } }).length, 0);
  assert.equal(decisions.readDecision(dir, d.id).briefed, undefined);
});

test("off: the engine's agent is archived once; a claim's agent never", async (t) => {
  const { dir, mem, engine } = setup(t, "autopilot");
  ask(dir, "run:r1:lost");
  const made = await briefSupervisor(engine);
  assert.equal(made.created, true);
  setMode(dir, "idle", { by: "alice", now: T0 });
  const r = await briefSupervisor(engine);
  assert.equal(r.archived, made.agentId);
  assert.equal(readSession(dir).agent, null);
  assert.equal(mem.calls.filter((c) => c[0] === "archive").length, 1);
  assert.deepEqual(await briefSupervisor(engine), { off: true });
  assert.equal(mem.calls.filter((c) => c[0] === "archive").length, 1, "archived once");
  const events = JSON.stringify(readEvents(dir));
  assert.match(events, /supervisor\.off/);

  // A claiming session's agent is the maintainer's chat.
  editSession(dir, (cur) => ({ ...(cur || {}), paseoAgentId: "chat-1" }), T0);
  await briefSupervisor(engine);
  assert.ok(!mem.calls.some((c) => c[1] === "chat-1"));
});

test("off then on again starts a new agent after the archived one", async (t) => {
  const { dir, mem, engine } = setup(t, "autopilot");
  ask(dir, "run:r1:lost");
  const first = await briefSupervisor(engine);
  setMode(dir, "idle", { by: "alice", now: T0 });
  await briefSupervisor(engine);
  assert.equal(readSession(dir).previousAgent.agentId, first.agentId);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const again = await briefSupervisor(engine);
  assert.equal(again.created, true);
  assert.notEqual(again.agentId, first.agentId);
  assert.equal(mem.agents.get(again.agentId).archived, false);
  assert.equal(readSession(dir).agent.agentId, again.agentId);
  assert.equal(readSession(dir).previousAgent, null);
});

test("off: an agent already gone in Paseo is cleared, a live one that cannot be archived is retried", async (t) => {
  const { dir, mem, engine } = setup(t, "autopilot");
  ask(dir, "run:r1:lost");
  const made = await briefSupervisor(engine);
  setMode(dir, "idle", { by: "alice", now: T0 });
  mem.archive = () => { throw new Error("no such agent"); };
  await assert.rejects(briefSupervisor(engine), /no such agent/);
  assert.equal(readSession(dir).agent.agentId, made.agentId, "kept for the next tick");
  mem.agents.get(made.agentId).archived = true;
  assert.equal((await briefSupervisor(engine)).archived, made.agentId);
  assert.equal(readSession(dir).agent, null);
});

test("a reopened decision is briefed again", (t) => {
  const { dir, engine } = setup(t, "autopilot");
  const d = ask(dir, "run:r1:lost");
  decisions.markBriefed(dir, [d.id], "agent-1", T0);
  decisions.decide(dir, d.id, "hold", { fromAgent: true, by: "supervisor:abcd" });
  setMode(dir, "copilot", { by: "alice", now: T0 });
  applyDecision(engine, decisions.readDecision(dir, d.id), { authorized: false });
  assert.equal(decisions.readDecision(dir, d.id).briefed, undefined);
});

test("agent answers: refused unless autopilot, recommend allowed unless idle", (t) => {
  const { dir } = setup(t, "autopilot");
  const d = ask(dir, "run:r1:lost");
  for (const supervisorMode of ["idle", "copilot"]) {
    assert.throws(() => decisions.decide(dir, d.id, "retry", { fromAgent: true, supervisorMode }), { code: "SUPERVISOR_MODE" });
  }
  assert.throws(() => decisions.recommend(dir, d.id, "retry", { why: "x", supervisorMode: "idle" }), { code: "SUPERVISOR_MODE" });
  assert.equal(decisions.recommend(dir, d.id, "retry", { why: "x", supervisorMode: "copilot" }).recommendation.option, "retry");
  assert.equal(decisions.decide(dir, d.id, "retry", { by: "alice", supervisorMode: "idle" }).status, "answered", "the maintainer still answers");
});

test("an agent answer recorded before the switch is reopened, not applied", (t) => {
  const { dir, engine } = setup(t, "autopilot");
  const d = ask(dir, "run:r1:lost");
  decisions.decide(dir, d.id, "hold", { fromAgent: true, by: "supervisor:abcd" });
  setMode(dir, "idle", { by: "alice", now: T0 });
  const jobs = applyDecision(engine, decisions.readDecision(dir, d.id), { authorized: false });
  assert.deepEqual(jobs, []);
  const after = decisions.readDecision(dir, d.id);
  assert.equal(after.status, "open");
  assert.equal(after.answer, null);
  assert.equal(after.voided.answer.option, "hold");
});

test("recommend: the brief tells the supervisor to recommend only", () => {
  assert.match(supervisorBrief({ repo: "a/b", mode: "copilot" }), /copilot.*only advises/);
  assert.doesNotMatch(supervisorBrief({ repo: "a/b" }), /recommend only/);
});

test("off: decisions show as the maintainer's, status needs the user, the header is not supervisor-missing", (t) => {
  const { dir, config } = setup(t, "idle");
  ask(dir, "run:r1:lost");
  const shown = decisions.showDecisions(decisions.openDecisions(dir), "idle");
  assert.equal(shown[0].maintainerOnly, true);
  assert.equal(decisions.readDecision(dir, shown[0].id).maintainerOnly, undefined, "display only, never stored");
  const empty = { prs: [], blocked: [], ready: [], waiting: [], open: [], unanswered: [] };
  const sum = summarize(empty, { decisions: shown, supervisorMode: "idle" });
  assert.equal(needsUser(sum), true);
  assert.equal(sum.supervisorMode, "idle");
  const panel = panelState({ config, dir, now: T0 });
  assert.equal(panel.supervisorMode, "idle");
  assert.equal(panel.decisions[0].maintainerOnly, true);
  const header = engineHeader({ host: { checkout: "x" }, error: null, openDecisions: 1, pauses: [], panel: { ...panel, health: { lastTick: new Date(T0).toISOString() }, stale: false, providers: [], supervisor: null } }, T0);
  assert.notEqual(header.state, "supervisor-missing");
});

test("recommend: unauthorized maintainer-only stall answer reopens and keeps one actionable card (#699 AC-5)", (t) => {
  const { dir, engine } = setup(t, "copilot");
  engine.state = filesState(dir);
  recordStall(engine.state, { key: "verifier:695", kind: "verifier", issue: 664, pr: 695, role: "verifier", reason: "verifier failed", retry: { job: { role: "verifier", issue: 664, pr: 695 } } }, T0);
  openStallDecisions(engine, null, T0);
  const [d] = decisions.openDecisions(dir);
  decisions.decide(dir, d.id, "retry", { by: "localuser", now: T0 + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, d.id), { authorized: false, now: T0 + 200 }), []);
  const reopened = decisions.readDecision(dir, d.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answer, null);
  assert.equal(reopened.rejections.length, 1);
  assert.deepEqual(openStallDecisions(engine, null, T0 + 300), []);
  assert.equal(decisions.openDecisions(dir).length, 1);
  decisions.decide(dir, d.id, "retry", { by: "alice", maintainers: ["alice"], now: T0 + 400 });
  const jobs = applyDecision(engine, decisions.readDecision(dir, d.id), { authorized: true, now: T0 + 500 });
  assert.equal(jobs.length, 1);
});
