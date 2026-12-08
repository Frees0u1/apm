// The overseer as a decision agent and the usage-based quota (03 sections 3.5 and 3.7), against the in-memory backend.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { placeholderValues } from "../workflow/lib/agysettings.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { compile } from "../workflow/lib/policy.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { briefOverseer, OVERSEER_APPROVAL_TTL_MS, overseerBrief, overseerChoice, validCreateApproval } from "../workflow/lib/engine/overseer.mjs";
import { formatQuota, normalizeUsage, readUsage, syncManualQuotaPauses, syncQuotaPauses, usageFor, usageProviderStatus } from "../workflow/lib/engine/quota.mjs";
import { pendingSignals } from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { claimOverseer, editOverseer, readOverseer } from "../workflow/lib/overseer.mjs";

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
const approveOverseer = (dir, now = T0) => {
  const d = decisions.openDecisions(dir).find((x) => x.key === "overseer:create");
  if (d) decisions.decide(dir, d.id, "approve-create-overseer", { by: "alice", now });
};

test("overseer: the engine starts one idle overseer once creation is approved, in the fixed overseer workspace; the next tick reuses it", async (t) => {
  const { dir, mem, engine } = setup(t);
  const gated = await briefOverseer(engine);
  assert.equal(gated.approvalRequired, true);
  assert.equal(overseers(mem).length, 0, "no overseer created without maintainer approval");
  const gateDecision = decisions.openDecisions(dir).find((x) => x.key === "overseer:create");
  assert.equal(gateDecision.maintainerOnly, true);
  assert.equal(gateDecision.notifyOverseer, false);
  assert.throws(() => decisions.decide(dir, gateDecision.id, "approve-create-overseer", { by: "overseer:1", fromAgent: true }), /maintainer-only/);
  approveOverseer(dir, T0);
  const first = await briefOverseer(engine);
  assert.equal(first.created, true);
  assert.deepEqual(first.briefed, []);
  const [agent] = overseers(mem);
  assert.deepEqual(agent.labels, { "apm.repo": "acme/widgets", "apm.role": "overseer" });
  const spec = mem.agents.get(agent.handle.agentId).spec;
  assert.equal(spec.provider, overseerChoice(engine.config).paseo.provider);
  assert.equal(spec.cwd, dir);
  assert.equal(spec.workspaceTitle, "overseer");
  assert.equal(spec.worktreeKey, "overseer");
  assert.match(spec.prompt, /You are the APM overseer for acme\/widgets/);
  assert.match(spec.prompt, /No open decision requests right now\. Idle until the engine sends one/);
  assert.deepEqual(readOverseer(dir).agent, { kind: "memory", agentId: agent.handle.agentId, provider: "claude", at: new Date(T0).toISOString(), state: "idle" });
  // The next tick reuses the live overseer: no second agent.
  mem.agents.get(agent.handle.agentId).status = "idle";
  assert.equal(await briefOverseer(engine), null, "nothing new to send");
  assert.equal(overseers(mem).length, 1, "one overseer agent per repository");
  assert.deepEqual(readOverseer(dir).agent.agentId, agent.handle.agentId);
  assert.equal(readOverseer(dir).agent.state, "idle");
  // A replacement after a loss needs approval again, keeps the workspace name and records the handoff.
  mem.agents.get(agent.handle.agentId).archived = true;
  const missing = await briefOverseer(engine);
  assert.equal(missing.approvalRequired, true);
  assert.equal(missing.overseerMissing, true);
  approveOverseer(dir, T0);
  const next = await briefOverseer(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, agent.handle.agentId);
  assert.equal(mem.agents.get(next.agentId).spec.workspaceTitle, "overseer");
  assert.equal(mem.agents.get(next.agentId).spec.worktreeKey, "overseer");
  assert.equal(readOverseer(dir).agent.handoff.from, agent.handle.agentId);
});

test("overseer: requires maintainer approval to create, then briefs open decisions once while idle", async (t) => {
  const { dir, mem, engine, store } = setup(t);
  assert.equal((await briefOverseer(engine)).approvalRequired, true, "creation needs approval even with nothing to send");
  store.addRuntime({ kind: "rule", text: "Never land on Fridays", by: "alice" });
  const d1 = ask(dir, "run:r1:lost");
  const gated = await briefOverseer(engine);
  assert.equal(gated.approvalRequired, true);
  assert.equal(overseers(mem).length, 0, "no overseer created without maintainer approval");
  approveOverseer(dir, T0);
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
  assert.match(spec.prompt, new RegExp(`apm-flow decide ${d1.id} <A\\|B>`));
  assert.deepEqual(readOverseer(dir).agent, { kind: "memory", agentId: agent.handle.agentId, provider: "claude", at: new Date(T0).toISOString(), state: "busy" });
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
  assert.match(sent[0].text, new RegExp(`Decision ${d2.id}:`));
  assert.doesNotMatch(sent[0].text, new RegExp(`Decision ${d1.id}:`));
  assert.equal(overseers(mem).length, 1, "one overseer agent per repository");
});

test("overseer: creating the overseer confines the repo root before its first turn", async (t) => {
  const { dir, mem, engine } = setup(t);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  ask(dir, "run:r1:lost");
  const gated = await briefOverseer(engine);
  assert.equal(gated.approvalRequired, true);
  assert.equal(overseers(mem).length, 0, "no overseer created without maintainer approval");
  approveOverseer(dir, T0);
  const first = await briefOverseer(engine);
  assert.equal(first.created, true);
  const file = path.join(dir, ".claude", "settings.local.json");
  assert.ok(fs.existsSync(file), "the overseer confinement settings were written into the repo root");
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  const expected = compile(engine.config, "overseer", "claude", placeholderValues(engine.config, dir));
  assert.deepEqual(written.permissions.deny, expected.settings.permissions.deny, "the overseer deny list, before the first turn");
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

  // The session goes stale, and the engine's earlier agent was archived: requires maintainer approval to replace.
  advance(2 * 3600_000);
  mem.agents.get(session.agentId).archived = true;
  ask(dir, "run:r2:lost", now());
  assert.equal((await briefOverseer(engine)).approvalRequired, true);
  approveOverseer(dir, now());
  const next = await briefOverseer(engine);
  assert.equal(next.created, true);
  assert.notEqual(next.agentId, session.agentId);
  assert.deepEqual(next.briefed, ["d-1", "d-2"], "the decision the gone session never answered goes to its replacement");
  const prompt = mem.agents.get(next.agentId).spec.prompt;
  assert.match(prompt, /Decision d-1:/);
  assert.match(prompt, /Decision d-2:/);
  assert.equal(await briefOverseer(engine), null, "both are briefed to the new agent");

  // That agent is archived in turn: sets overseer-missing and requests maintainer approval before replacement.
  mem.agents.get(next.agentId).archived = true;
  const missing = await briefOverseer(engine);
  assert.equal(missing.approvalRequired, true);
  assert.equal(missing.overseerMissing, true);
  assert.equal(readOverseer(dir).state, "overseer-missing");
  approveOverseer(dir, now());
  const third = await briefOverseer(engine);
  assert.equal(third.created, true);
  assert.notEqual(third.agentId, next.agentId);
  assert.deepEqual(third.briefed, ["d-1", "d-2"]);
  assert.match(overseerBrief({ repo: "acme/widgets", decisions: decisions.openDecisions(dir) }), /No standing rules/);
});

test("overseer: the engine's overseer agent's requests are brokered under the overseer policy; a maintainer's session is not", async (t) => {
  const { dir, mem, engine } = setup(t);
  ask(dir, "run:r1:lost");
  await briefOverseer(engine);
  approveOverseer(dir, T0);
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
  assert.deepEqual((await briefOverseer(engine)).briefed, ["d-3"]);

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

test("overseer: the tick starts one idle overseer once creation is approved, and briefs a decision it raised to it", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["PendingPick", "Size:M"])] });
  const t1 = await tick(engine);
  assert.equal(t1.overseer.approvalRequired, true, "the first tick asks for overseer creation");
  assert.equal(mem.list({ labels: { "apm.role": "overseer" } }).length, 0);
  const r1 = t1.started.find((s) => s.job.issue === 12).run;
  approveOverseer(dir, engine.now());
  mem.remove(r1);
  advance(30_000);
  const t2 = await tick(engine);
  assert.equal(t2.overseer.created, true, "the approved overseer starts idle");
  assert.deepEqual(t2.overseer.briefed, []);
  const ovId = mem.list({ labels: { "apm.role": "overseer" } })[0].handle.agentId;
  // The lost run raises an agent-create decision; once approved, its replacement starts and is lost too.
  decisions.decide(dir, decisions.openDecisions(dir).find((d) => d.run === r1).id, "approve-create-agent", { by: "alice" });
  advance(30_000);
  const r2 = (await tick(engine)).started.find((s) => s.job.issue === 12).run;
  mem.remove(r2);
  advance(30_000);
  mem.agents.get(ovId).status = "idle";
  const custom = ask(dir, "run:other:needs-user", engine.now());
  const r = await tick(engine);
  const open = decisions.openDecisions(dir).filter((d) => d.key !== "overseer:create");
  assert.equal(open.length, 2, "the agent-create decision and the custom one");
  assert.equal(r.overseer.created, false, "no second overseer for the decision");
  assert.equal(r.overseer.agentId, ovId);
  assert.deepEqual(r.overseer.briefed, [custom.id], "only the overseer-notified decision is briefed");
  assert.equal(mem.list({ labels: { "apm.role": "overseer" } }).length, 1);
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
  const { dir, mem, engine, store, advance } = setup(t, { quota: { enabled: true, pausePercent: 90 }, issues: [issue(12, ["PendingPick", "Size:M"])] });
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

test("overseer: waits out quota and transient status errors, then replaces only a closed agent", async (t) => {
  const { dir, mem, engine, store } = setup(t, { quota: { enabled: true, pausePercent: 90 } });
  engine.config.dispatch = { ...engine.config.dispatch, provider: "claude", providers: ["claude", "codex"] };
  const d1 = ask(dir, "run:r1:lost");
  await briefOverseer(engine);
  approveOverseer(dir, T0);
  const first = await briefOverseer(engine);
  const old = mem.agents.get(first.agentId);
  old.status = "idle";
  const d2 = ask(dir, "run:r2:lost");
  const pause = store.addRuntime({ kind: "pause", provider: "claude", reason: "quota: 5h 95% >= 90%", by: "engine" });
  assert.deepEqual(await briefOverseer(engine), { waiting: first.agentId });
  assert.equal(overseers(mem).length, 1);
  store.removeRuntime((entry) => entry.id === pause.id);
  const status = mem.status;
  const list = mem.list;
  mem.status = () => { throw new Error("temporary status timeout"); };
  mem.list = () => [];
  await assert.rejects(briefOverseer(engine), /temporary status timeout/);
  assert.equal(mem.agents.size, 1);
  mem.status = status;
  mem.list = list;
  const reused = await briefOverseer(engine);
  assert.equal(reused.agentId, first.agentId);
  assert.deepEqual(reused.briefed, [d2.id]);

  old.status = "closed";
  assert.equal((await briefOverseer(engine)).approvalRequired, true);
  approveOverseer(dir, T0);
  const replacement = await briefOverseer(engine);
  assert.equal(replacement.created, true);
  assert.notEqual(replacement.agentId, first.agentId);
  assert.deepEqual(replacement.briefed, [d1.id, d2.id]);
  assert.equal(replacement.handoff.hasContext, false);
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
  const noNew = overseerBrief({ repo: "acme/widgets", pause: { id: "p3", at: "2026-12-06T12:00:00Z", by: "alice", reason: "wind down", noNew: true }, liveRuns: 1 });
  assert.match(noNew, /Engine state: no new work \(finishing in-flight, 1 run active, by alice: wind down\)\. Never resume the engine yourself/);
});

test("quota: a suspended run waiting on a human does not veto a manual pause auto-lift", async (t) => {
  const { pause } = await import("../workflow/lib/config/commands.mjs");
  const { dir, mem, engine, store } = setup(t, { quota: { enabled: true, pausePercent: 90 } });
  const healthyUsage = normalizeUsage(usage(20), T0);
  const suspendedRun = (id, suspension) => {
    const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", provider: "claude", run: id }, T0), T0);
    const h = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, prompt: "work" });
    runs.transition(dir, r.run, "starting", {}, T0);
    runs.transition(dir, r.run, "running", { backend: h }, T0);
    runs.transition(dir, r.run, "ended", {}, T0);
    runs.transition(dir, r.run, "suspended", { suspension }, T0);
    return r;
  };
  // A run parked behind a maintainer decision (decisionId set) never resumes on its own, so it must not keep
  // the pause up once usage has recovered: the pause lifts.
  suspendedRun("held", { pool: "claude", failures: 1, detail: "claude quota exhausted", autoResume: true, decisionId: "d-1" });
  const { entry } = pause(store, { by: "alice", reason: "quota pause", autoResumeOnQuota: true, quotaTargets: ["claude"], quotaArmed: true });
  assert.deepEqual(syncManualQuotaPauses(engine, healthyUsage, T0), [{ pauseId: entry.id, quotaTargets: ["claude"] }]);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
  // Control: a suspended run with no decisionId still vetoes, so the same pause stays up.
  suspendedRun("waiting", { pool: "claude", failures: 1, detail: "claude quota exhausted", autoResume: true });
  const second = pause(store, { by: "alice", reason: "quota pause", autoResumeOnQuota: true, quotaTargets: ["claude"], quotaArmed: true });
  assert.deepEqual(syncManualQuotaPauses(engine, healthyUsage, T0), []);
  assert.equal(store.runtime({ kind: "pause" }).length, 1);
  assert.equal(store.runtime({ kind: "pause" })[0].id, second.entry.id);
});

test("overseer: a stored creation approval is only good for the same agent within a day", () => {
  const at = new Date(T0).toISOString();
  const lock = { agent: { agentId: "a1" }, createApproved: { decisionId: "d-1", by: "alice", at, priorAgentId: "a1" } };
  assert.equal(validCreateApproval(lock, T0), true);
  assert.equal(validCreateApproval({ ...lock, agent: { agentId: "a2" } }, T0), false, "a different overseer is not covered");
  assert.equal(validCreateApproval(lock, T0 + OVERSEER_APPROVAL_TTL_MS + 1), false, "expired after a day");
  assert.equal(validCreateApproval(lock, T0 + OVERSEER_APPROVAL_TTL_MS - 1_000), true, "still good just before a day");
  assert.equal(validCreateApproval({ agent: { agentId: "a1" }, createApproved: { decisionId: "d-1", by: "alice", at } }, T0), false, "a pre-change record with no priorAgentId fails closed");
  assert.equal(validCreateApproval({ agent: { agentId: "a1" } }, T0), false, "no approval");
  assert.equal(validCreateApproval(null, T0), false, "no lock");
});

test("overseer: a stale creation approval does not authorise a replacement a day later", async (t) => {
  const { dir, mem, engine, advance } = setup(t);
  ask(dir, "run:r1:lost");
  assert.equal((await briefOverseer(engine)).approvalRequired, true);
  approveOverseer(dir, T0);
  const first = await briefOverseer(engine);
  assert.equal(first.created, true);
  const firstId = first.agentId;
  // The overseer dies; a fresh approval creates its replacement.
  mem.agents.get(firstId).status = "closed";
  ask(dir, "run:r2:lost");
  assert.equal((await briefOverseer(engine)).approvalRequired, true);
  approveOverseer(dir, T0);
  const second = await briefOverseer(engine);
  assert.equal(second.created, true);
  const secondId = second.agentId;
  assert.notEqual(secondId, firstId);
  // The replacement dies too, and a stale approval for it is reinstated in the lock; a day later it must not
  // authorise a third overseer.
  mem.agents.get(secondId).status = "closed";
  ask(dir, "run:r3:lost");
  assert.equal(editOverseer(dir, (cur) => ({ ...cur, createApproved: { decisionId: "d-stale", by: "alice", at: new Date(T0).toISOString(), priorAgentId: secondId } }), T0)?.ok, true);
  advance(25 * 3600_000);
  const gated = await briefOverseer(engine);
  assert.equal(gated.approvalRequired, true);
  assert.equal(overseers(mem).length, 2, "no third overseer was created on the stale approval");
  assert.equal(readOverseer(dir).createApproved, null, "the stale approval is cleared");
});

test("overseer: a busy overseer lock defers the approval instead of losing it or creating twice", async (t) => {
  const { dir, mem, engine } = setup(t);
  ask(dir, "run:r1:lost");
  assert.equal((await briefOverseer(engine)).approvalRequired, true);
  approveOverseer(dir, T0);
  // Another writer holds the overseer lock: the approval write fails, the decision stays answered (not applied),
  // and no agent is created.
  fs.writeFileSync(path.join(dir, "overseer.claiming"), `${T0} ${process.pid} test`);
  assert.deepEqual(await briefOverseer(engine), { waiting: null });
  assert.equal(decisions.answeredDecisions(dir).some((d) => d.key === "overseer:create"), true, "the approval is still there to retry");
  assert.equal(overseers(mem).length, 0, "no overseer created while the lock was busy");
  // Once the lock is free, the same approval is applied and exactly one overseer is created.
  fs.rmSync(path.join(dir, "overseer.claiming"));
  const created = await briefOverseer(engine);
  assert.equal(created.created, true);
  assert.equal(overseers(mem).length, 1);
  assert.equal(decisions.answeredDecisions(dir).some((d) => d.key === "overseer:create"), false, "the approval is applied now");
});
