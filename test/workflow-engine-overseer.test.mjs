// The overseer as a decision agent and the usage-based quota (03 sections 3.5 and 3.7), against the in-memory backend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { briefOverseer, overseerBrief, overseerChoice } from "../workflow/lib/engine/overseer.mjs";
import { formatQuota, normalizeUsage, readUsage, syncQuotaPauses, usageFor, usageProviderStatus } from "../workflow/lib/engine/quota.mjs";
import { pendingSignals } from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { claimOverseer, readOverseer } from "../workflow/lib/overseer.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");
const issue = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [], complete: true });
const ask = (dir, key, now = T0) =>
  decisions.requestDecision(dir, { key, question: `What about ${key}?`, options: [{ id: "A", label: "retry" }, { id: "B", label: "ask the maintainer" }] }, now).decision;

function setup(t, { quota = {}, issues = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ov-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const config = { ...base, root: dir, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, maxImplementers: 1 }, quota: { ...base.quota, ...quota } };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".config"), XDG_STATE_HOME: path.join(dir, ".state") }, now: () => clock });
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs: [] };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, config, store, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: `work on ${job.issue}`, cwd: "/tmp/wt", title: "Fix it" }) },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, store, advance: (ms) => (clock += ms), now: () => clock };
}

const overseers = (mem) => mem.list({ labels: { "apm.role": "overseer" } });

test("overseer: the first open decision starts one overseer agent; later ones are sent to it once, while it is idle", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  assert.equal(await briefOverseer(engine), null, "nothing to send");
  store.addRuntime({ kind: "rule", text: "Never land on Fridays", by: "alice" });
  const d1 = ask(dir, "run:r1:lost");
  const first = await briefOverseer(engine);
  assert.equal(first.created, true);
  assert.deepEqual(first.briefed, [d1.id]);
  const [agent] = overseers(mem);
  assert.deepEqual(agent.labels, { "apm.repo": "acme/widgets", "apm.role": "overseer" });
  const spec = mem.agents.get(agent.handle.agentId).spec;
  assert.equal(spec.provider, overseerChoice(engine.config).paseo.provider);
  assert.equal(spec.cwd, dir);
  assert.match(spec.prompt, /You are the APM overseer for acme\/widgets/);
  assert.match(spec.prompt, /Never land on Fridays/);
  assert.match(spec.prompt, /apm-flow decide d-1 <A\|B>/);
  assert.deepEqual(readOverseer(dir).agent, { kind: "memory", agentId: agent.handle.agentId, provider: "claude", at: new Date(T0).toISOString() });
  assert.equal(decisions.readDecision(dir, d1.id).briefed.agentId, agent.handle.agentId);
  assert.equal(await briefOverseer(engine), null, "a decision is briefed once");

  // A busy overseer gets the next decision on a later pass.
  const d2 = ask(dir, "run:r2:no_report");
  assert.deepEqual(await briefOverseer(engine), { waiting: agent.handle.agentId });
  mem.agents.get(agent.handle.agentId).status = "idle";
  const second = await briefOverseer(engine);
  assert.deepEqual([second.created, second.agentId, second.briefed], [false, agent.handle.agentId, [d2.id]]);
  const sent = mem.sent.filter((s) => s.text);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Decision d-2:/);
  assert.doesNotMatch(sent[0].text, /Decision d-1:/);
  assert.equal(overseers(mem).length, 1, "one overseer agent per repository");
});

test("overseer: a claiming session's own agent gets the brief; a gone engine agent is replaced", async (t) => {
  const { dir, mem, engine, advance, now } = setup(t);
  const session = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "a maintainer's chat" });
  mem.agents.get(session.agentId).status = "idle";
  claimOverseer(dir, { now: now(), paseoAgentId: session.agentId });
  ask(dir, "run:r1:lost");
  const r = await briefOverseer(engine);
  assert.deepEqual([r.created, r.agentId], [false, session.agentId]);
  assert.match(mem.sent.at(-1).text, /Decision d-1:/);
  assert.equal(overseers(mem).length, 0, "no engine overseer while a session answers");

  // The session goes stale, and the engine's earlier agent was archived: a new overseer agent starts.
  advance(2 * 3600_000);
  mem.agents.get(session.agentId).archived = true;
  ask(dir, "run:r2:lost", now());
  const next = await briefOverseer(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, session.agentId);
  assert.deepEqual(next.briefed, ["d-1", "d-2"], "the decision the gone session never answered goes to its replacement");
  const prompt = mem.agents.get(next.agentId).spec.prompt;
  assert.match(prompt, /Decision d-1:/);
  assert.match(prompt, /Decision d-2:/);
  assert.equal(await briefOverseer(engine), null, "both are briefed to the new agent");

  // That agent is archived in turn: the next one is a different agent (a new idempotency key), briefed on both.
  mem.agents.get(next.agentId).archived = true;
  const third = await briefOverseer(engine);
  assert.equal(third.created, true);
  assert.notEqual(third.agentId, next.agentId);
  assert.deepEqual(third.briefed, ["d-1", "d-2"]);
  assert.match(overseerBrief({ repo: "acme/widgets", decisions: decisions.openDecisions(dir) }), /No standing rules/);
});

test("overseer: the engine's overseer agent's requests are brokered under the overseer policy; a maintainer's session is not", async (t) => {
  const { dir, mem, engine } = setup(t);
  ask(dir, "run:r1:lost");
  const { agentId } = await briefOverseer(engine);
  const a = mem.agents.get(agentId);
  a.status = "idle";
  const bash = (id, command) => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
  a.requests.push(bash("q1", "apm-flow decide d-1 A"), bash("q2", "gh pr merge 5 --squash"), bash("q3", "curl https://example.com"));
  ask(dir, "run:r2:lost");
  // q3 stays for the maintainer, so the agent is busy: d-2 waits.
  assert.deepEqual(await briefOverseer(engine), { waiting: agentId });
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["q1", "allow"], ["q2", "deny"]]);
  assert.deepEqual(a.requests.map((q) => q.id), ["q3"]);
  assert.ok(pendingSignals(dir).some((s) => s.kind === "permission" && /curl/.test(s.text)));
  // Decided once: the next pass answers nothing again.
  await briefOverseer(engine);
  assert.equal(mem.sent.filter((s) => s.permission).length, 2);
  a.requests = [];
  assert.deepEqual((await briefOverseer(engine)).briefed, ["d-2"]);

  // A maintainer's claiming session is their chat: its requests are left to them.
  const session = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "chat" });
  const s = mem.agents.get(session.agentId);
  s.status = "idle";
  s.requests.push(bash("m1", "apm-flow decide d-3 A"));
  claimOverseer(dir, { now: T0, paseoAgentId: session.agentId });
  ask(dir, "run:r3:lost");
  assert.deepEqual(await briefOverseer(engine), { waiting: session.agentId });
  assert.equal(mem.sent.filter((x) => x.permission === "m1").length, 0);
});

test("overseer: the tick briefs a decision it raised", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  for (let i = 0; i < 2; i++) {
    const run = (await tick(engine)).started.find((s) => s.job.issue === 12).run;
    mem.remove(run);
    advance(30_000);
  }
  const r = await tick(engine);
  const open = decisions.openDecisions(dir);
  assert.equal(open.length, 1);
  assert.equal(r.overseer.created, true);
  assert.deepEqual(r.overseer.briefed, [open[0].id]);
});

const usage = (claude, { at = T0, resetsAt = "2026-12-06T15:00:00Z" } = {}) => ({
  fetchedAt: new Date(at).toISOString(),
  providers: [
    { providerId: "claude", status: "available", fetchedAt: new Date(at).toISOString(), windows: [{ id: "five_hour", label: "5h", usedPct: claude, resetsAt }, { id: "seven_day", label: "7d", usedPct: 20, resetsAt: "2026-12-10T00:00:00Z" }], error: null },
    { providerId: "antigravity", status: "available", fetchedAt: new Date(at).toISOString(), windows: [{ id: "gemini-5h", label: "Gemini 5h", usedPct: 95, resetsAt }, { id: "claude-gpt-5h", label: "Claude and GPT 5h", remainingPct: 90, resetsAt }], error: null },
    { providerId: "codebuddy-code", status: "unavailable", windows: [], error: null },
  ],
});

test("quota: usage over the threshold pauses the provider (by engine) until the reset; under it again, the pause goes", async (t) => {
  const { dir, mem, engine, store, advance } = setup(t, { quota: { enabled: true, pausePercent: 90 }, issues: [issue(12, ["PendingPick"])] });
  mem.setUsage(usage(95));
  const r = await tick(engine);
  assert.deepEqual(r.quota.pauses, [{ provider: "claude", action: "pause", detail: "5h 95% >= 90%, resets 2026-12-06T15:00:00Z" }]);
  assert.equal(readUsage(dir).providers.claude.windows[0].usedPct, 95);
  const [pause] = store.runtime({ kind: "pause" });
  assert.deepEqual([pause.provider, pause.by, pause.until], ["claude", "engine", "2026-12-06T15:00:00.000Z"]);
  assert.match(pause.reason, /^quota: 5h 95%/);
  assert.equal(r.started.length, 0, "the only implementer provider is paused");
  // The same usage again changes nothing; a drop under the threshold clears the engine's pause and work starts.
  advance(30_000);
  mem.setUsage(usage(96, { at: T0 + 30_000 }));
  assert.deepEqual((await tick(engine)).quota.pauses, []);
  advance(30_000);
  mem.setUsage(usage(40, { at: T0 + 60_000 }));
  const cleared = await tick(engine);
  assert.deepEqual(cleared.quota.pauses.map((p) => [p.provider, p.action]), [["claude", "clear"]]);
  assert.deepEqual(store.runtime({ kind: "pause" }), []);
  assert.equal(cleared.started.length, 1);
  // A backend with no report (a Paseo daemon without the usage RPC) leaves the cache and the pauses alone.
  mem.setUsage(null);
  advance(30_000);
  const none = await tick(engine);
  assert.equal(none.quota, null);
  assert.deepEqual(none.errors ?? [], []);
  assert.equal(readUsage(dir).providers.claude.windows[0].usedPct, 40);
});

test("quota: a maintainer's pause is never touched, unknown usage never clears, the guard off writes nothing", (t) => {
  const { store } = setup(t);
  const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {} }, quota: { ...base.quota, enabled: true, pausePercent: 90 } };
  const mine = store.addRuntime({ kind: "pause", provider: "claude", reason: "trying codex", by: "alice" });
  assert.deepEqual(syncQuotaPauses(config, store, normalizeUsage(usage(95), T0), T0), []);
  store.removeRuntime(mine.id, { by: "alice" });
  syncQuotaPauses(config, store, normalizeUsage(usage(95), T0), T0);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  // A report two hours old is unknown: the pause stays until a fresh report says otherwise.
  assert.deepEqual(syncQuotaPauses(config, store, normalizeUsage(usage(10, { at: T0 }), T0), T0 + 2 * 3600_000), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  // A failed fetch (status error, no windows) is unknown too: it never lifts the pause before the reset.
  const failed = normalizeUsage({ fetchedAt: new Date(T0).toISOString(), providers: [{ providerId: "claude", status: "error", windows: [], error: "fetch failed" }] }, T0);
  assert.equal(usageFor(config, failed, "claude", T0), null);
  assert.deepEqual(syncQuotaPauses(config, store, failed, T0), []);
  const noMeasure = normalizeUsage({ fetchedAt: new Date(T0).toISOString(), providers: [{ providerId: "claude", status: "available", windows: [{ id: "five_hour", label: "5h" }] }] }, T0);
  assert.deepEqual(syncQuotaPauses(config, store, noMeasure, T0), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  const off = { ...config, quota: { ...config.quota, enabled: false } };
  assert.deepEqual(syncQuotaPauses(off, store, normalizeUsage(usage(10), T0), T0).map((p) => p.action), ["clear"]);
  assert.deepEqual(syncQuotaPauses(off, store, normalizeUsage(usage(99), T0), T0), []);
});

test("quota: admission's provider status, start-work threshold, pools and unknown usage", () => {
  const config = { ...base, quota: { ...base.quota, enabled: true, pausePercent: 90, startWorkPercent: 70 } };
  const u = normalizeUsage(usage(80), T0);
  const status = usageProviderStatus(config, u, T0);
  assert.equal(status("claude").available, true);
  assert.deepEqual(status("claude", { startWork: true }), { available: false, detail: "5h 80% >= 70%, resets 2026-12-06T15:00:00Z" });
  // agy pools read only their own windows; remainingPct counts as used = 100 - remaining.
  assert.deepEqual(usageFor(config, u, "agy:gemini", T0).windows.map((w) => w.label), ["Gemini 5h"]);
  assert.deepEqual(usageFor(config, u, "agy:claude-gpt", T0).windows.map((w) => [w.label, w.usedPct]), [["Claude and GPT 5h", 10]]);
  assert.equal(status("agy:gemini").available, false);
  assert.equal(status("agy:claude-gpt").available, true);
  // Paseo has no usage source for CodeBuddy; a stale report and a reset window are unknown or gone.
  assert.equal(usageFor(config, u, "codebuddy", T0), null);
  assert.equal(status("codebuddy").available, true);
  assert.equal(usageFor(config, u, "claude", T0 + 2 * 3600_000), null);
  const later = Date.parse("2026-12-06T16:00:00Z");
  assert.deepEqual(usageFor(config, normalizeUsage(usage(80, { at: later - 60_000 }), later), "claude", later).windows.map((w) => w.label), ["7d"]);
  assert.equal(usageProviderStatus({ ...config, quota: { ...config.quota, enabled: false } }, u, T0)("claude", { startWork: true }).available, true);
  const lines = formatQuota({ ...config, dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {} } }, u, { claude: "quota: 5h, by engine" }, T0);
  assert.deepEqual(lines, ["PAUSED claude         5h 80%, 7d 20% (limit 90%) · paused: quota: 5h, by engine"]);
});

test("overseer: hands off with forkContext when its provider hits quota or is paused and another provider is available", async (t) => {
  const { dir, mem, engine, store } = setup(t, { quota: { enabled: true, pausePercent: 90 } });
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: { planner: ["claude", "codex"] } };
  engine.config.overseer = { provider: "claude", model: "claude-opus-4-6", effort: "high" };

  // Start the overseer on claude.
  const d1 = ask(dir, "run:r1:lost");
  const first = await briefOverseer(engine);
  assert.equal(first.created, true);
  const oldAgent = mem.agents.get(first.agentId);
  assert.equal(oldAgent.spec.provider, "claude");
  assert.equal(oldAgent.spec.model, "claude-opus-4-6");
  oldAgent.turns.push({ id: "t1", text: "Checking run r1 history", at: new Date(T0).toISOString() });

  // Claude is paused for quota while the overseer is still busy: waits rather than interrupting.
  store.addRuntime({ kind: "pause", provider: "claude", reason: "quota: 5h 95% >= 90%", by: "engine" });
  assert.deepEqual(await briefOverseer(engine), { waiting: first.agentId });

  // Once idle, the engine hands off to codex with forkContext attached, drops claude's model, and archives the old agent.
  oldAgent.status = "idle";
  const next = await briefOverseer(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, first.agentId);
  assert.deepEqual(next.briefed, [d1.id]);
  assert.deepEqual(next.handoff, { from: first.agentId, fromProvider: "claude", toProvider: "codex", hasContext: true });
  assert.equal(oldAgent.archived, true);
  const newAgent = mem.agents.get(next.agentId);
  assert.equal(newAgent.spec.provider, "codex");
  assert.equal(newAgent.spec.model, "", "fallback provider does not inherit claude's model");
  assert.equal(newAgent.spec.attachments.length, 1);
  assert.match(newAgent.spec.attachments[0].text, /Checking run r1 history/);
  assert.equal(readOverseer(dir).agent.provider, "codex");

  // If the new overseer dies (error), its replacement also receives forkContext.
  newAgent.status = "error";
  const d2 = ask(dir, "run:r2:lost");
  const recovered = await briefOverseer(engine);
  assert.equal(recovered.created, true);
  assert.notEqual(recovered.agentId, next.agentId);
  assert.deepEqual(recovered.briefed, [d1.id, d2.id]);
  assert.equal(mem.agents.get(recovered.agentId).spec.attachments.length, 1);
});

test("overseer: a maintainer's own claiming session is never replaced on provider pause", async (t) => {
  const { dir, mem, engine, store, now } = setup(t);
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  const session = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "maintainer chat" });
  mem.agents.get(session.agentId).status = "idle";
  claimOverseer(dir, { now: now(), paseoAgentId: session.agentId });
  store.addRuntime({ kind: "pause", provider: "claude", reason: "quota", by: "engine" });
  ask(dir, "run:r1:lost");
  const r = await briefOverseer(engine);
  assert.deepEqual([r.created, r.agentId], [false, session.agentId]);
  assert.equal(overseers(mem).length, 0);
});

test("overseer: brief includes engine draining/off notice and forbids self-resume (#199)", async () => {
  const { overseerBrief } = await import("../workflow/lib/engine/overseer.mjs");
  const draining = overseerBrief({ repo: "acme/widgets", pause: { id: "p1", at: "2026-12-06T12:00:00Z", by: "alice", reason: "release", drain: true }, liveRuns: 2 });
  assert.match(draining, /Engine state: draining \(2 runs left, by alice: release\)\. Never resume the engine yourself/);
  const hard = overseerBrief({ repo: "acme/widgets", pause: { id: "p2", at: "2026-12-06T12:00:00Z", by: "alice", reason: "freeze", hard: true }, liveRuns: 0 });
  assert.match(hard, /Engine state: off \(hard off since 2026-12-06T12:00:00Z by alice: freeze\)\. Never resume the engine yourself/);
});
