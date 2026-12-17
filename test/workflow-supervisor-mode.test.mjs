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
import { briefOverseer, overseerBrief } from "../workflow/lib/engine/supervisor-agent.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { recordStall } from "../workflow/lib/engine/stalls.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { engineHeader } from "../shared/panel.ts";
import { editOverseer, readOverseer } from "../workflow/lib/supervisor-session.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import { needsUser, summarize } from "../workflow/lib/status.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");
const ask = (dir, key) =>
  decisions.requestDecision(dir, {
    kind: "stalled", key, target: key, ref: { issue: 12 }, question: `What about ${key}?`,
    options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds the issue" }],
  }, T0).decision;

const MODE_MAP = { on: "autopilot", recommend: "copilot", off: "idle" };

function setup(t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ov-mode-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mem = memoryBackend();
  const mapped = MODE_MAP[mode] ?? mode;
  setMode(dir, mapped, { by: "alice", now: T0, authorize: mapped === "autopilot" });
  const config = { ...base, root: dir };
  const engine = { dir, config, repo: "acme/widgets", now: () => T0, backends: { memory: mem }, launcher: { backend: "memory" } };
  return { dir, mem, engine, config };
}

test("config: supervisor accepts provider/model/effort and rejects mode in profile config", () => {
  assert.deepEqual(validateValue({ supervisor: { provider: "claude", model: "sonnet", effort: "medium" } }).errors, []);
  assert.equal(validateValue({ supervisor: { mode: "idle" } }).warnings.length, 1);
  assert.equal(decisions.overseerModeOf(base), "recommend");
});

test("off: no agent is created and nothing is briefed", async (t) => {
  const { dir, mem, engine } = setup(t, "off");
  const d = ask(dir, "run:r1:lost");
  assert.deepEqual(await briefOverseer(engine), { off: true });
  assert.equal(mem.list({ labels: { "apm.role": "supervisor" } }).length, 0);
  assert.equal(decisions.readDecision(dir, d.id).briefed, undefined);
});

test("off: the engine's agent is archived once; a claim's agent never", async (t) => {
  const { dir, mem, engine } = setup(t, "on");
  ask(dir, "run:r1:lost");
  const made = await briefOverseer(engine);
  assert.equal(made.created, true);
  setMode(dir, "idle", { by: "alice", now: T0 });
  const r = await briefOverseer(engine);
  assert.equal(r.archived, made.agentId);
  assert.equal(readOverseer(dir).agent, null);
  assert.equal(mem.calls.filter((c) => c[0] === "archive").length, 1);
  assert.deepEqual(await briefOverseer(engine), { off: true });
  assert.equal(mem.calls.filter((c) => c[0] === "archive").length, 1, "archived once");
  const events = JSON.stringify(readEvents(dir));
  assert.match(events, /supervisor\.off/);

  // A claiming session's agent is the maintainer's chat.
  editOverseer(dir, (cur) => ({ ...(cur || {}), paseoAgentId: "chat-1" }), T0);
  await briefOverseer(engine);
  assert.ok(!mem.calls.some((c) => c[1] === "chat-1"));
});

test("off then on again starts a new agent after the archived one", async (t) => {
  const { dir, mem, engine } = setup(t, "on");
  ask(dir, "run:r1:lost");
  const first = await briefOverseer(engine);
  setMode(dir, "idle", { by: "alice", now: T0 });
  await briefOverseer(engine);
  assert.equal(readOverseer(dir).previousAgent.agentId, first.agentId);
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const again = await briefOverseer(engine);
  assert.equal(again.created, true);
  assert.notEqual(again.agentId, first.agentId);
  assert.equal(mem.agents.get(again.agentId).archived, false);
  assert.equal(readOverseer(dir).agent.agentId, again.agentId);
  assert.equal(readOverseer(dir).previousAgent, null);
});

test("off: an agent already gone in Paseo is cleared, a live one that cannot be archived is retried", async (t) => {
  const { dir, mem, engine } = setup(t, "on");
  ask(dir, "run:r1:lost");
  const made = await briefOverseer(engine);
  setMode(dir, "idle", { by: "alice", now: T0 });
  mem.archive = () => { throw new Error("no such agent"); };
  await assert.rejects(briefOverseer(engine), /no such agent/);
  assert.equal(readOverseer(dir).agent.agentId, made.agentId, "kept for the next tick");
  mem.agents.get(made.agentId).archived = true;
  assert.equal((await briefOverseer(engine)).archived, made.agentId);
  assert.equal(readOverseer(dir).agent, null);
});

test("a reopened decision is briefed again", (t) => {
  const { dir, engine } = setup(t, "on");
  const d = ask(dir, "run:r1:lost");
  decisions.markBriefed(dir, [d.id], "agent-1", T0);
  decisions.decide(dir, d.id, "hold", { fromAgent: true, by: "supervisor:abcd" });
  setMode(dir, "copilot", { by: "alice", now: T0 });
  applyDecision(engine, decisions.readDecision(dir, d.id), { authorized: false });
  assert.equal(decisions.readDecision(dir, d.id).briefed, undefined);
});

test("agent answers: refused when not on, recommend allowed unless off", (t) => {
  const { dir } = setup(t, "on");
  const d = ask(dir, "run:r1:lost");
  for (const overseerMode of ["off", "recommend"]) {
    assert.throws(() => decisions.decide(dir, d.id, "retry", { fromAgent: true, overseerMode }), { code: "OVERSEER_OFF" });
  }
  assert.throws(() => decisions.recommend(dir, d.id, "retry", { why: "x", overseerMode: "off" }), { code: "OVERSEER_OFF" });
  assert.equal(decisions.recommend(dir, d.id, "retry", { why: "x", overseerMode: "recommend" }).recommendation.option, "retry");
  assert.equal(decisions.decide(dir, d.id, "retry", { by: "alice", overseerMode: "off" }).status, "answered", "the maintainer still answers");
});

test("an agent answer recorded before the switch is reopened, not applied", (t) => {
  const { dir, engine } = setup(t, "on");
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

test("recommend: the brief tells the overseer to recommend only", () => {
  assert.match(overseerBrief({ repo: "a/b", mode: "recommend" }), /copilot.*only advises/);
  assert.doesNotMatch(overseerBrief({ repo: "a/b" }), /recommend only/);
});

test("off: decisions show as the maintainer's, status needs the user, the header is not overseer-missing", (t) => {
  const { dir, config } = setup(t, "off");
  ask(dir, "run:r1:lost");
  const shown = decisions.showDecisions(decisions.openDecisions(dir), "off");
  assert.equal(shown[0].maintainerOnly, true);
  assert.equal(decisions.readDecision(dir, shown[0].id).maintainerOnly, undefined, "display only, never stored");
  const empty = { prs: [], blocked: [], ready: [], waiting: [], open: [], unanswered: [] };
  const sum = summarize(empty, { decisions: shown, overseerMode: "off" });
  assert.equal(needsUser(sum), true);
  assert.equal(sum.overseerMode, "off");
  const panel = panelState({ config, dir, now: T0 });
  assert.equal(panel.overseerMode, "off");
  assert.equal(panel.decisions[0].maintainerOnly, true);
  const header = engineHeader({ host: { checkout: "x" }, error: null, openDecisions: 1, pauses: [], panel: { ...panel, health: { lastTick: new Date(T0).toISOString() }, stale: false, providers: [], overseer: null } }, T0);
  assert.notEqual(header.state, "overseer-missing");
});

test("recommend: unauthorized maintainer-only stall answer reopens and keeps one actionable card (#699 AC-5)", (t) => {
  const { dir, engine } = setup(t, "recommend");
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
