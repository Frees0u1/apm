// The board's APM status panel on the engine side (docs/architecture-v2/06): the read model `engine panel` prints, the
// maintainer's answer to a permission request, run cancel and retry, multi-key profile edits and runtime extend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { panelSchema, providerSchema, providerTiles } from "../shared/panel.ts";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { kitDefaults } from "../shared/config-schema.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { cancelRun, retryRun } from "../workflow/lib/engine/control.mjs";
import { recommend, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { LIVE_PARTS, liveInboxPart, livePanelState, liveRunsPart, liveRunSet, liveRuntimePart, liveSidebarPart, liveStatusPart, panelState, slimRun } from "../workflow/lib/engine/panel.mjs";
import { compactRun } from "../workflow/lib/engine/card-facts.mjs";
import { quotaSettingsFor, usageProviderStatus } from "../workflow/lib/engine/quota.mjs";
import { answerPermission, brokerRequests } from "../workflow/lib/engine/permissions.mjs";
import { allSignals, permissionKey } from "../workflow/lib/engine/signals.mjs";
import { createRun, listRuns, newRun, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { markOpened, writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { attentionRunRows, readQueueView, readRunRows, runRows } from "../workflow/lib/engine/reads.mjs";
import { formatPromotion, recentPromotions } from "../workflow/lib/engine/cli.mjs";
import { appendEvent, readEvents, writeJson } from "../workflow/lib/engine/store.mjs";
import { readQueue } from "../workflow/lib/engine/tick.mjs";
import { queueView } from "../workflow/lib/engine/merge-queue.mjs";
import { editBinding, postEvent, setRefusal, stallBinding } from "../workflow/lib/engine/implementers.mjs";
import { filesState, memoryState } from "../workflow/lib/engine/state/index.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";

const T0 = Date.parse("2026-12-06T10:00:00Z");
const bash = (command, id) => ({ id, provider: "codebuddy", name: "Bash", kind: "tool", input: { command } });

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-panel-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-panel-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  let clock = T0;
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now: () => clock });
  const config = { ...kitDefaults(), root: dir, dispatch: { ...kitDefaults().dispatch, provider: "codebuddy", capacity: { implementer: 3 } } };
  const backend = memoryBackend();
  const engine = { dir, state: filesState(dir), config, store, now: () => clock, repo: "acme/widgets" };
  const start = (fields) => {
    const r = createRun(dir, newRun({ repo: "acme/widgets", provider: "codebuddy", backend: { kind: "memory" }, ...fields }, clock), clock);
    transition(dir, r.run, "starting", {}, clock);
    const handle = backend.create({ labels: { "apm.run": r.run }, idempotencyKey: r.run });
    return transition(dir, r.run, "running", { backend: handle }, clock);
  };
  return { dir, store, config, backend, engine, start, tick: (ms) => (clock += ms) };
}

test("panel and live status show the profile selected for this repository (#2474)", (t) => {
  const { dir, store, config } = setup(t);
  const input = { dir, store, config, now: T0 };
  const settings = path.join(store.env.APM_CONFIG_HOME, "settings.yml");
  for (const [yaml, name] of [
    ["profiles: { default: fast }", "fast"],
    ["profiles: { default: fast, repos: { acme/widgets: slow } }", "slow"],
    ["profiles: {}", null],
    ["profiles: [", null],
  ]) {
    fs.writeFileSync(settings, yaml);
    assert.equal(panelState(input).profile.name, name);
    assert.equal(liveStatusPart(input).profile.name, name);
  }
});

test("panel: supervisorDeadLetters counts the dead, unacked ledger entries of the log; retired or acked records stay history (#1155, #1294)", (t) => {
  const { dir, store, config, engine } = setup(t);
  assert.equal(panelState({ config, dir, store, now: T0 }).supervisorDeadLetters, 0);
  const at = new Date(T0).toISOString();
  for (const id of ["a", "b", "c"]) engine.state.deadLetters.append({ id, kind: "blocked", subject: null, deliveries: [], deadAt: at, lastError: "e" });
  // "a" is dead in the ledger, "b" was acked afterwards, "c" is no longer in the ledger (a retired event).
  engine.state.doc("supervisor").update(() => ({ ledger: { a: { id: "a", dead: { at }, acked: null }, b: { id: "b", dead: { at }, acked: { at, by: "supervisor", reason: "done" } } } }));
  assert.equal(panelState({ config, dir, store, now: T0 }).supervisorDeadLetters, 1);
  assert.equal(engine.state.deadLetters.list().length, 3, "the log keeps every record");
});

test("panel: a pending request is a Waits-on-you item; Always allow writes a grant for every profile and answers it", async (t) => {
  const { dir, store, config, backend, engine, start } = setup(t);
  const r = start({ issue: 98, role: "implementer" });
  backend.ask(r.run, bash("npm pack puppeteer version", "req-1"));
  const left = await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  assert.equal(left, 1);
  const p = panelState({ config, dir, store, now: T0 });
  assert.equal(p.permissions.length, 1);
  assert.deepEqual([p.permissions[0].run, p.permissions[0].request, p.permissions[0].subject, p.permissions[0].pattern], [r.run, "req-1", "npm pack puppeteer version", "npm pack *"]);
  assert.equal(p.runs.find((x) => x.run === r.run).state, "waiting");

  await assert.rejects(answerPermission(engine, r.run, "nope", "once", { by: "alice", backend }), /no pending request nope/);
  const res = await answerPermission(engine, r.run, "req-1", "always", { by: "alice", backend });
  assert.deepEqual([res.grant.role, res.grant.pattern, res.grant.by], ["implementer", "npm pack *", "alice"]);
  assert.equal(store.grants().length, 1);
  assert.deepEqual(backend.sent.at(-1), { agentId: readRun(dir, r.run).backend.agentId, permission: "req-1", response: { behavior: "allow" } });
  assert.equal(readRun(dir, r.run).permissions["req-1"], "approve");
  assert.equal(panelState({ config, dir, store, now: T0 }).permissions.length, 0);
  assert.equal(readEvents(dir, { kind: "permission.answer" }).at(-1).by, "alice");
  // A second request denied: the agent gets a deny naming the maintainer.
  backend.ask(r.run, bash("curl example.com", "req-2"));
  await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  await answerPermission(engine, r.run, "req-2", "deny", { by: "alice", backend });
  assert.equal(backend.sent.at(-1).response.behavior, "deny");
  assert.match(backend.sent.at(-1).response.message, /alice/);
  // A request no rule matches: the signal and the ask carry the capability, and the Deny text names it.
  backend.ask(r.run, bash("yarn add react", "req-3"));
  await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  assert.equal(readRun(dir, r.run).asks["req-3"].rule, "needs:command/yarn");
  assert.match(allSignals(dir).find((s) => s.key === permissionKey(r.run, "req-3")).text, /needs:command\/yarn/);
  await answerPermission(engine, r.run, "req-3", "deny", { by: "alice", backend });
  assert.match(backend.sent.at(-1).response.message, /capability `command\/yarn`.*pattern `yarn add \*`.*do not send a similar request/);
});

test("panel: a pending request whose permission signal expired is queued again on the next broker pass (#637)", async (t) => {
  const { dir, backend, engine, start } = setup(t);
  const r = start({ issue: 98, role: "implementer" });
  backend.ask(r.run, bash("npm pack puppeteer version", "req-1"));
  const pass = () => brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  await pass();
  const key = permissionKey(r.run, "req-1");
  assert.ok(allSignals(dir).some((s) => s.key === key));
  fs.rmSync(path.join(dir, "signals"), { recursive: true, force: true });
  await pass();
  assert.ok(allSignals(dir).some((s) => s.key === key));
});

test("panel: Always allow on a script-like command answers once and writes no grant (#356)", async (t) => {
  const { dir, store, backend, engine, start } = setup(t);
  const r = start({ issue: 98, role: "implementer" });
  const script = "curl -s example.com | sort <<'EOF'\nline one\nline two\nEOF";
  backend.ask(r.run, bash(script, "req-9"));
  await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  assert.equal(readRun(dir, r.run).asks["req-9"].pattern, null);
  const res = await answerPermission(engine, r.run, "req-9", "always", { by: "alice", backend });
  assert.equal(res.grant, null);
  assert.equal(store.grants().length, 0);
  assert.deepEqual(backend.sent.at(-1).response, { behavior: "allow" });
  assert.equal(readRun(dir, r.run).permissions["req-9"], "approve");
});

test("permissions: a pending request the agent no longer lists leaves Waits on you, also when the list is empty", async (t) => {
  const { dir, config, store, backend, engine, start } = setup(t);
  const r = start({ issue: 98, role: "implementer" });
  backend.ask(r.run, bash("npm pack a version", "req-1"));
  backend.ask(r.run, bash("npm pack b version", "req-2"));
  const broker = () => brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  assert.equal(await broker(), 2);
  // The maintainer answers req-1 in Paseo itself: the agent lists only req-2.
  backend.answer(r.run, "req-1");
  assert.equal(await broker(), 1);
  assert.deepEqual(Object.keys(readRun(dir, r.run).permissions), ["req-2"]);
  assert.deepEqual(Object.keys(readRun(dir, r.run).asks), ["req-2"]);
  // The turn is cancelled: the agent lists nothing.
  backend.answer(r.run, "req-2");
  assert.equal(await broker(), 0);
  assert.deepEqual(readRun(dir, r.run).permissions, {});
  assert.deepEqual(readRun(dir, r.run).asks, {});
  assert.equal(panelState({ config, dir, store, now: T0 }).permissions.length, 0);
});

test("permissions: an answer that lands between the broker's read and its write is kept", async (t) => {
  const { dir, backend, engine, start } = setup(t);
  const r = start({ issue: 98, role: "implementer" });
  backend.ask(r.run, bash("npm pack a version", "req-1"));
  await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  // The tick reads the run and the agent's list, then the board answers req-1, then the tick decides req-2 and writes.
  const stale = readRun(dir, r.run);
  backend.ask(r.run, bash("npm pack b version", "req-2"));
  const agent = backend.status(stale.backend);
  await answerPermission(engine, r.run, "req-1", "once", { by: "alice", backend });
  await brokerRequests(engine, stale, agent, backend);
  const after = readRun(dir, r.run);
  assert.equal(after.permissions["req-1"], "approve");
  assert.equal(after.permissions["req-2"], "pending");
  assert.deepEqual(Object.keys(after.asks), ["req-2"]);
});

test("panel: header facts, decisions, runtime with recently expired entries, capacity and runs", (t) => {
  const { dir, store, config, start, tick } = setup(t);
  writeJson(path.join(dir, "engine.json"), { v: 1, host: "mira", lastTick: new Date(T0).toISOString(), durationMs: 900, error: null, intervalSeconds: 30 });
  writeJson(path.join(dir, "supervisor-session.json"), { id: "abc", host: "mira", since: new Date(T0).toISOString(), seen: new Date(T0).toISOString(), paseoAgentId: "agent-o" });
  writeJson(path.join(dir, "preflight.json"), {
    at: new Date(T0).toISOString(),
    results: [
      { id: "hooks.paths", ok: false, level: "error", detail: "missing hook", fix: "edit or remove those hooks" },
      { id: "engine", ok: false, level: "error", detail: "stale", fix: "paseo plugin reload apm", command: "paseo plugin reload apm" },
      { id: "policies", ok: true },
    ],
  });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("fast"), "dispatch:\n  capacity:\n    implementer: 2\n");
  store.use("fast", "alice");
  store.addRuntime({ kind: "override", key: "dispatch.capacity.implementer", value: 1, until: new Date(T0 + 3600_000).toISOString(), reason: "one at a time", by: "alice" });
  store.addRuntime({ kind: "rule", text: "S first", until: new Date(T0 - 5 * 60_000).toISOString(), by: "alice" });
  store.addRuntime({ kind: "rule", text: "old", until: new Date(T0 - 60 * 60_000).toISOString(), by: "alice" });
  start({ issue: 1, role: "implementer" });
  const lost = start({ issue: 2, role: "implementer" });
  transition(dir, lost.run, "lost", { note: "backend gone" }, T0);
  requestDecision(dir, { kind: "stalled", key: "k1", question: "PR #137 stalled.", facts: { original: "codex", proposed: null, quota: "codex available" }, options: [{ id: "retry", label: "Retry the merge", effect: "the back-off starts over" }, { id: "hold", label: "Hold PR #137", effect: "a runtime hold" }], ref: { pr: 137 } }, T0);
  recommend(dir, "d-1", "retry", { why: "GitHub is back", by: "supervisor:1", now: T0 });
  tick(0);
  const p = panelState({ config, dir, store, now: T0 + 1000 });
  assert.equal(p.stale, false);
  assert.deepEqual([p.supervisor.agentId, p.supervisor.online], ["agent-o", true]);
  // The cached engine check stays out: the live header and alerts show engine health.
  assert.deepEqual(p.preflight.failed.map((c) => [c.id, c.command]), [["hooks.paths", null]]);
  assert.deepEqual(p.profile, { name: "fast", overrides: 1 });
  // The rule expired 5 minutes ago is still shown (struck through on the board); the hour-old one is gone.
  assert.deepEqual(p.runtime.map((e) => [e.kind, e.expired]), [["override", false], ["rule", true]]);
  assert.deepEqual(p.decisions, [{
    id: "d-1", kind: "stalled", key: "k1", target: "pr-137", title: null, question: "PR #137 stalled.", refused: null, facts: { original: "codex", proposed: null, quota: "codex available" },
    options: [{ id: "retry", label: "Retry the merge", effect: "the back-off starts over" }, { id: "hold", label: "Hold PR #137", effect: "a runtime hold" }],
    ref: { pr: 137 }, run: null, at: new Date(T0).toISOString(), agentId: null, maintainerOnly: false, notifySupervisor: true, context: { role: null },
    recommendation: { option: "retry", why: "GitHub is back", by: "supervisor:1", at: p.decisions[0].recommendation.at },
  }]);
  // A worker's ask carries its role and each option's needsNote.
  requestDecision(dir, { kind: "ask", key: "ask:r9", target: "issue-5", ref: { issue: 5, pr: null }, maintainerOnly: true, question: "Which way?", options: [{ id: "reply", label: "Reply", needsNote: true, effect: "your note is posted" }, { id: "drop", label: "Give up", effect: "the work is given up" }], context: { role: "implementer", issue: 5 } }, T0);
  const ask = panelState({ config, dir, store, now: T0 + 1000 }).decisions.find((d) => d.kind === "ask");
  assert.equal(ask.key, "ask:r9");
  assert.equal(ask.target, "issue-5");
  assert.equal(ask.context.role, "implementer");
  assert.equal(ask.options[0].needsNote, true);
  assert.equal(ask.maintainerOnly, true);
  assert.equal(ask.notifySupervisor, true);
  requestDecision(dir, {
    kind: "follow-up-missing", key: "follow-up-missing:fu-1", target: "follow-up-missing:fu-1",
    question: "Allow?", options: [{ id: "ignore", label: "Ignore", effect: "Ignore items" }, { id: "allow", label: "Allow", effect: "Allow items" }],
    context: { followUp: "fu-1", items: [{ key: "git status" }] },
  }, T0);
  const input = { config, dir, store, now: T0 + 1000 };
  for (const panel of [panelState(input), liveInboxPart(input)]) {
    assert.deepEqual(panel.decisions.find((d) => d.kind === "follow-up-missing").context, { role: null, followUp: "fu-1" });
  }
  // A decision the engine never briefs (the weekly-quota prompt) reports notifySupervisor false.
  requestDecision(dir, { kind: "quota", key: "quota:weekly", target: "quota", ref: null, maintainerOnly: true, notifySupervisor: false, question: "Quota?", options: [{ id: "wait", label: "Wait", effect: "waits" }, { id: "go", label: "Go", effect: "goes" }], context: { role: null } }, T0);
  const quotaDecision = panelState({ config, dir, store, now: T0 + 1000 }).decisions.find((d) => d.kind === "quota");
  assert.equal(quotaDecision.notifySupervisor, false);
  assert.equal(p.attention, 1);
  assert.deepEqual(p.capacity.find((c) => c.role === "implementer"), { role: "implementer", active: 1, max: 3 });
  assert.deepEqual(p.runs.map((r) => r.state).sort(), ["lost", "running"]);
  assert.ok(p.providers.some((x) => x.name === "codebuddy" && x.running.length === 1));
});

test("panel: a provider over its quota gate reports what admission sees, from Paseo's usage (usage.json)", (t) => {
  const { dir, store, config } = setup(t);
  const cfg = { ...config, quota: { ...config.quota, enabled: true, pausePercent: 90 } };
  const resetsAt = new Date(T0 + 3600_000).toISOString();
  const usage = (usedPct) => ({ v: 1, at: new Date(T0).toISOString(), providers: { "codebuddy-code": { status: "ok", fetchedAt: new Date(T0).toISOString(), windows: [{ id: "5h", label: "5h", usedPct, resetsAt }], error: null } } });
  writeJson(path.join(dir, "usage.json"), usage(92));
  const p = panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy");
  assert.deepEqual([p.status.available, p.status.kind, p.status.pausePercent, p.status.resetsAt], [false, "threshold", 90, resetsAt]);
  assert.deepEqual(p.quota, { error: null, windows: [{ id: "5h", name: "5h", usedPercent: 92, resetsAt, pool: null, blocked: true, history: [] }] });
  // The window carries the engine's usage history, joined by the Paseo provider id and the window id.
  const history = [{ at: T0 - 300_000, usedPercent: 88 }, { at: T0, usedPercent: 92 }];
  writeJson(path.join(dir, "usage-history.json"), { v: 1, providers: { "codebuddy-code": { fetchedAt: new Date(T0).toISOString(), windows: { "5h": history, other: [{ at: T0, usedPercent: 1 }] } } } });
  const withHistory = panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy");
  assert.deepEqual(withHistory.quota.windows[0].history, history);
  // A malformed sample or window is dropped, so the panel still parses (server/apm.ts parses it whole).
  writeJson(path.join(dir, "usage-history.json"), { v: 1, providers: { "codebuddy-code": { fetchedAt: null, windows: { "5h": [history[1], { at: "2026-12-06T10:00:00Z", usedPercent: 5 }, { at: T0, usedPercent: null }, null], other: { at: T0 } } } } });
  const malformed = panelState({ config: cfg, dir, store, now: T0 });
  assert.deepEqual(malformed.providers.find((x) => x.name === "codebuddy").quota.windows[0].history, [history[1]]);
  assert.doesNotThrow(() => providerSchema.parse(malformed.providers.find((x) => x.name === "codebuddy")));
  // A corrupt history reads as empty.
  fs.writeFileSync(path.join(dir, "usage-history.json"), "{not json");
  assert.deepEqual(panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy").quota.windows[0].history, []);
  fs.rmSync(path.join(dir, "usage-history.json"));
  // The engine gates admission on the same report.
  assert.equal(usageProviderStatus(cfg, usage(92), T0)("codebuddy").available, false);
  // Under the threshold (or with the guard off, the kit default) it is available.
  writeJson(path.join(dir, "usage.json"), usage(41));
  assert.equal(panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy").status.available, true);
  assert.equal(panelState({ config, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy").status.detail, "guard off");
});

test("panel: each provider block carries the thresholds of its base key and of each target, equal to quotaSettingsFor (#2681)", (t) => {
  const { dir, store, config } = setup(t);
  const cfg = { ...config, quota: { ...config.quota, enabled: true, pausePercent: 85, weeklyAskPercent: 97, providers: { codebuddy: { pausePercent: 70 } } } };
  const p = panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy");
  const s = quotaSettingsFor(cfg, "codebuddy");
  assert.deepEqual(p.thresholds.codebuddy, { enabled: true, pausePercent: s.pausePercent, weeklyAskPercent: s.weeklyAskPercent, source: { pausePercent: { kind: "own" }, weeklyAskPercent: { kind: "kit" } } });
  assert.deepEqual([p.thresholds.codebuddy.pausePercent, p.thresholds.codebuddy.weeklyAskPercent], [70, 97]);
  assert.doesNotThrow(() => providerSchema.parse(p));
});

test("panel: each quota window carries its agy pool and whether the gate treats it as unusable (#956)", (t) => {
  const { dir, store, config } = setup(t);
  const cfg = { ...config, dispatch: { ...config.dispatch, providers: ["agy:gemini", "agy:claude-gpt"] }, quota: { ...config.quota, enabled: true, pausePercent: 90 } };
  const resetsAt = new Date(T0 + 3600_000).toISOString();
  const w = (id, label, usedPct) => ({ id, label, usedPct, resetsAt });
  const at = new Date(T0).toISOString();
  const windows = [w("g5", "Gemini · Session", 95), w("gw", "Gemini · Weekly", 97), w("c5", "Claude and GPT · Session", 10), w("cw", "Claude and GPT · Weekly", 98)];
  writeJson(path.join(dir, "usage.json"), { v: 1, at, providers: { antigravity: { status: "ok", fetchedAt: at, windows, error: null } } });
  const agy = panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "agy");
  assert.deepEqual(providerSchema.parse(agy).targets, ["agy:gemini", "agy:claude-gpt"]);
  assert.deepEqual(agy.quota.windows.map((x) => [x.name, x.pool, x.blocked]), [
    ["Gemini · Session", "gemini", true], ["Gemini · Weekly", "gemini", false],
    ["Claude and GPT · Session", "claude-gpt", false], ["Claude and GPT · Weekly", "claude-gpt", true],
  ]);
  // A provider without pools has pool null; a window below its threshold is not blocked.
  writeJson(path.join(dir, "usage.json"), { v: 1, at, providers: { "codebuddy-code": { status: "ok", fetchedAt: at, windows: [w("5h", "5h", 40)], error: null } } });
  assert.deepEqual(panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy")?.quota?.windows, [{ id: "5h", name: "5h", usedPercent: 40, resetsAt, pool: null, blocked: false, history: [] }]);
});

test("panel: Antigravity tiles use the same quota windows as the gate for matching and unmatched pools", (t) => {
  const { dir, store, config } = setup(t);
  const cfg = {
    ...config,
    dispatch: { ...config.dispatch, providers: ["agy:gemini", "agy:custom", "agy:retired"] },
    providers: { ...config.providers, agy: { pools: { custom: { quotaGroup: "unknown" }, retired: { quotaGroup: "retired" } } } },
  };
  const at = new Date(T0).toISOString();
  const windows = [
    { id: "gemini_session", label: "Gemini · Session", usedPct: 30 },
    { id: "claude_gpt_session", label: "Claude and GPT · Session", usedPct: 60 },
    { id: "retired_session", label: "Retired · Session", usedPct: 90, resetsAt: at },
  ];
  const report = (windows) => ({ v: 1, at, providers: { antigravity: { status: "ok", fetchedAt: at, windows, error: null } } });
  const providerFor = (config) => providerSchema.parse(panelState({ config, dir, store, now: T0 }).providers.find((x) => x.name === "agy"));
  writeJson(path.join(dir, "usage.json"), report(windows));
  const provider = providerFor(cfg);
  assert.deepEqual(provider.quota.windows.map(({ pool }) => pool), ["gemini", "claude-gpt"]);
  const tiles = providerTiles([provider], new Map());
  assert.deepEqual(tiles.map(({ key, block }) => [key, block.quota.windows.map(({ id }) => id)]), [
    ["agy:gemini", ["gemini_session"]],
    ["agy:custom", ["gemini_session", "claude_gpt_session"]],
    ["agy:retired", []],
  ]);
  writeJson(path.join(dir, "usage.json"), report([...windows, { id: "overall", label: "Overall", usedPct: null }]));
  const baseUnavailable = providerFor({ ...cfg, providers: { ...cfg.providers, agy: { ...cfg.providers.agy, quotaGroup: "overall" } } });
  assert.deepEqual(baseUnavailable.quota.windows, []);
  assert.deepEqual(baseUnavailable.quota.poolWindows["agy:custom"].map(({ id }) => id), ["gemini_session", "claude_gpt_session"]);
});

test("panel: blocked follows the targets the gate checks: guard off blocks nothing, a window no target sees is not blocked (#956)", (t) => {
  const { dir, store, config } = setup(t);
  const base = { ...config, dispatch: { ...config.dispatch, providers: ["agy:gemini", "agy:claude-gpt"] } };
  const at = new Date(T0).toISOString();
  const w = (id, label, usedPct) => ({ id, label, usedPct, resetsAt: new Date(T0 + 3600_000).toISOString() });
  const windows = [w("gw", "Gemini · Weekly", 100), w("o5", "Overall · Session", 92), w("g5", "Gemini · Session", 95)];
  writeJson(path.join(dir, "usage.json"), { v: 1, at, providers: { antigravity: { status: "ok", fetchedAt: at, windows, error: null } } });
  const blocked = (cfg) => panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === "agy").quota.windows.map((x) => [x.name, x.blocked]);
  // Guard off (the kit default): the gate lets everything through, so no ring is red, weekly included.
  assert.deepEqual(blocked(base), [["Gemini · Weekly", false], ["Overall · Session", false], ["Gemini · Session", false]]);
  // Guard on for one pool only: that pool's windows are checked; "Overall" belongs to no pool target the gate uses.
  const on = { ...base, quota: { ...base.quota, enabled: false, providers: { "agy:gemini": { enabled: true, pausePercent: 90 } } } };
  assert.deepEqual(blocked(on), [["Gemini · Weekly", true], ["Overall · Session", false], ["Gemini · Session", true]]);
});

test("panel: without a fresh claim, the supervisor is the agent the engine created (supervisor-session.json agent)", (t) => {
  const { dir, store, config } = setup(t);
  writeJson(path.join(dir, "supervisor-session.json"), { id: "abc", host: "mira", since: new Date(T0 - 3 * 3600_000).toISOString(), seen: new Date(T0 - 2 * 3600_000).toISOString(), paseoAgentId: "old-session", agent: { kind: "paseo", agentId: "engine-o", at: new Date(T0).toISOString() } });
  assert.deepEqual(((o) => [o.agentId, o.online])(panelState({ config, dir, store, now: T0 }).supervisor), ["engine-o", true]);
  writeJson(path.join(dir, "supervisor-session.json"), { id: "abc", host: "mira", since: new Date(T0).toISOString(), seen: new Date(T0 - 2 * 3600_000).toISOString(), previousAgent: { agentId: "prev-o" } });
  assert.deepEqual(((o) => [o.agentId, o.online, o.previousAgentId])(panelState({ config, dir, store, now: T0 }).supervisor), [null, false, "prev-o"]);
  // When all supervisor candidate providers are paused, panel.supervisor surfaces waiting: "quota".
  store.addRuntime({ kind: "pause", provider: "codebuddy", reason: "quota", by: "engine" });
  const cfg = { ...config, dispatch: { ...config.dispatch, provider: "codebuddy", providers: ["codebuddy"], roles: { planner: ["codebuddy"], implementer: ["codebuddy"], verifier: ["codebuddy"], reviewer: ["codebuddy"] } } };
  assert.equal(panelState({ config: cfg, dir, store, now: T0 }).supervisor.waiting, "quota");
});

test("runs: a run id from the board cannot name a file outside runs/", (t) => {
  const { dir } = setup(t);
  fs.writeFileSync(path.join(dir, "x.json"), "{}");
  assert.equal(readRun(dir, "../x"), null);
  assert.equal(readRun(dir, "../../etc/passwd"), null);
});

test("panel: a PR with a pass verdict waits for approval; a PendingReview PR without a verdict or verifier is listed", (t) => {
  const { dir, store, config } = setup(t);
  writeJson(path.join(dir, "snapshot.json"), {
    v: 1, at: new Date(T0).toISOString(), issues: [],
    prs: [
      { number: 166, title: "Split deploy", isDraft: false, headRefName: "agent/issue-1", headRefOid: "a3f9c1e00", labels: [{ name: "Verdict:Pass" }], reviewDecision: "", comments: [], complete: false, checkState: "SUCCESS" },
      { number: 144, title: "Lanes", isDraft: false, headRefName: "x", headRefOid: "b".repeat(40), labels: [{ name: "PendingReview" }], reviewDecision: "", comments: [], updated_at: new Date(T0).toISOString() },
    ],
  });
  const p = panelState({ config, dir, store, now: T0 });
  assert.deepEqual(p.toApprove, [{ pr: 166, title: "Split deploy", head: "a3f9c1e" }]);
  assert.deepEqual(p.noVerdict.map((x) => x.pr), [144]);
});

test("panel: a hold entry carries the title of its issue or PR from the snapshot (#963)", (t) => {
  const { dir, store, config } = setup(t);
  writeJson(path.join(dir, "snapshot.json"), { v: 1, at: new Date(T0).toISOString(), issues: [{ number: 5, title: "An issue" }], prs: [{ number: 9, title: "A PR" }] });
  store.addRuntime({ kind: "hold", issue: 5, by: "alice", reason: "wait" });
  store.addRuntime({ kind: "hold", issue: 9, by: "alice", reason: "wait" });
  store.addRuntime({ kind: "hold", pr: 77, by: "alice", reason: "wait" });
  store.addRuntime({ kind: "rule", text: "S first", by: "alice" });
  const p = panelState({ config, dir, store, now: T0 + 1000 });
  assert.deepEqual(p.runtime.map((e) => [e.kind, e.title]), [["hold", "An issue"], ["hold", "A PR"], ["hold", null], ["rule", undefined]]);
});

test("panel: with a merge queue record, toApprove lists only the PRs the maintainer's approval holds back", (t) => {
  const { dir, store, config } = setup(t);
  const pr = (number, labels) => ({ number, title: `P${number}`, isDraft: false, headRefName: "x", headRefOid: "c".repeat(40), labels: labels.map((name) => ({ name })), reviewDecision: "", comments: [], complete: false, checkState: "SUCCESS" });
  const approved = { ...pr(3, ["PendingReview"]), reviewDecision: "APPROVED" };
  writeJson(path.join(dir, "snapshot.json"), { v: 1, at: new Date(T0).toISOString(), issues: [], prs: [pr(1, ["Verdict:Pass"]), pr(2, ["Verdict:Pass"]), approved, pr(4, ["Verdict:Pass"]), pr(5, ["Verdict:Pass"])] });
  const h = "c".repeat(40);
  // The v2 record lists the PRs outside the queue in `holds`; a v1 record listed them in `prs`: both are read.
  writeJson(path.join(dir, "merge-queue.json"), { v: 2, at: new Date(T0).toISOString(), prs: [], holds: [
    { pr: 1, head: h, stage: "awaiting-approval" }, { pr: 2, head: h, stage: "waiting" }, { pr: 3, head: h, stage: "stale-approval" },
    { pr: 4, head: "d".repeat(40), stage: "waiting" }, { pr: 5, head: h, stage: "unknown" },
  ] });
  // 3: GitHub's APPROVED (a stale approval) does not hide it; 4: an entry for another head and 5: an unknown one fall back to the verdict label.
  assert.deepEqual(panelState({ config, dir, store, now: T0 }).toApprove.map((x) => x.pr), [1, 3, 4, 5]);
  writeJson(path.join(dir, "merge-queue.json"), { v: 1, at: new Date(T0).toISOString(), prs: [{ pr: 1, head: h, stage: "awaiting-approval" }, { pr: 2, head: h, stage: "waiting" }] });
  assert.deepEqual(panelState({ config, dir, store, now: T0 }).toApprove.map((x) => x.pr), [1, 4, 5], "a v1 record still reads");
});

test("panel: with no usable entry, a Verdict:Pass PR with red CI, a conflict or pending CI is not in toApprove", (t) => {
  const { dir, store, config } = setup(t);
  const pr = (number, extra) => ({ number, title: `P${number}`, isDraft: false, headRefName: "x", headRefOid: "c".repeat(40), labels: [{ name: "Verdict:Pass" }], reviewDecision: "", comments: [], complete: false, checkState: "SUCCESS", ...extra });
  writeJson(path.join(dir, "snapshot.json"), { v: 1, at: new Date(T0).toISOString(), issues: [], prs: [pr(1), pr(2, { checkState: "FAILURE" }), pr(3, { mergeable: "CONFLICTING" }), pr(4, { checkState: "PENDING" }), pr(5, { labels: [] })] });
  assert.deepEqual(panelState({ config, dir, store, now: T0 }).toApprove.map((x) => x.pr), [1]);
  // An approval counts only for the current head and only from a maintainer (the engine's approvalOf); a PR still
  // labeled Working is the agent's.
  const cfg = { ...config, maintainers: ["alice"] };
  const approval = (commit, login = "alice") => [{ approved: true, commit, login, at: "2026-12-05T00:00:00Z", body: "" }];
  writeJson(path.join(dir, "snapshot.json"), { v: 1, at: new Date(T0).toISOString(), issues: [], prs: [pr(6, { reviewItems: approval("c".repeat(40)) }), pr(7, { reviewDecision: "APPROVED", reviewItems: approval("d".repeat(40)) }), pr(8, { labels: [{ name: "Verdict:Pass" }, { name: "Working" }] }), pr(9, { reviewItems: approval("c".repeat(40), "bob") })] });
  assert.deepEqual(panelState({ config: cfg, dir, store, now: T0 }).toApprove.map((x) => x.pr), [7, 9]);
  // A maintainer's approval of the head wins over a hold that still says awaiting-approval (the hold lags a tick);
  // another reviewer's approval does not.
  const h = "c".repeat(40);
  writeJson(path.join(dir, "merge-queue.json"), { v: 2, at: new Date(T0).toISOString(), prs: [], holds: [{ pr: 6, head: h, stage: "awaiting-approval" }, { pr: 9, head: h, stage: "awaiting-approval" }] });
  assert.deepEqual(panelState({ config: cfg, dir, store, now: T0 }).toApprove.map((x) => x.pr), [7, 9]);
});

test("panel: reviewers running, findings not sent or a review fix pending clear by themselves: no Needs you card", (t) => {
  const { dir, store, config } = setup(t);
  writeJson(path.join(dir, "snapshot.json"), {
    v: 1, at: new Date(T0).toISOString(), issues: [],
    prs: [{ number: 144, title: "Lanes", isDraft: false, headRefName: "x", headRefOid: "b".repeat(40), labels: [{ name: "PendingReview" }], reviewDecision: "", comments: [] }],
  });
  fs.mkdirSync(path.join(dir, "reviews"));
  const review = (sent, status) => writeJson(path.join(dir, "reviews", "pr-144.json"), { v: 1, pr: 144, issue: 12, h0: "b".repeat(40), planned: 1, sent, released: null, slots: [{ i: 0, status, run: "r1" }] });
  for (const [sent, status] of [[false, "running"], [false, "returned"]]) {
    review(sent, status);
    const [held] = panelState({ config, dir, store, now: T0 }).noVerdict;
    assert.equal(held.selfClearing, true, `${status} sent=${sent}`);
  }
});

test("panel: queued lists every queue.json job with its refusal reasons, or none before the first try (#251)", (t) => {
  const { dir, store, config } = setup(t);
  const at = new Date(T0).toISOString();
  writeJson(path.join(dir, "queue.json"), { v: 1, jobs: [
    { key: "a", job: { role: "implementer", issue: 246, pr: 246, phase: "revise", attempt: 2 }, at, reasons: ["capacity: 1 of 1 implementer slots busy"], selfClearing: false },
    { key: "b", job: { role: "verifier", issue: null, pr: 144 }, at },
  ] });
  const p = panelState({ config, dir, store, now: T0 });
  assert.equal(p.queue, 2);
  assert.deepEqual(p.queued, [
    { role: "implementer", phase: "revise", issue: 246, pr: 246, followUp: null, attempt: 2, at, reasons: ["capacity: 1 of 1 implementer slots busy"], selfClearing: false },
    { role: "verifier", phase: null, issue: null, pr: 144, followUp: null, attempt: 1, at, reasons: [], selfClearing: false },
  ]);
  // A job a maintainer start replaced keeps its old selfClearing but has no reasons yet: not self-clearing until admission refuses it again.
  writeJson(path.join(dir, "queue.json"), { v: 1, jobs: [{ key: "a", job: { role: "implementer", issue: 246, phase: "revise" }, at, reasons: [], selfClearing: true }] });
  assert.equal(panelState({ config, dir, store, now: T0 }).queued[0].selfClearing, false);
});

test("panel: queued also lists a bound implementer whose waiting events were refused, not a stalled one, and queue stays the job count (#940)", (t) => {
  const { dir, store, config } = setup(t);
  const state = filesState(dir);
  postEvent(state, 12, { key: "r1", kind: "revise", head: "a".repeat(40), source: "verifier", pr: 30, text: "fix" }, T0);
  setRefusal(state, 12, { kind: "revise", reasons: ["capacity: 2 of 2 implementer slots busy"], selfClearing: false }, T0);
  const p = panelState({ config, dir, store, now: T0 });
  assert.equal(p.queue, 0);
  assert.deepEqual(p.queued, [{ role: "implementer", phase: "revise", issue: 12, pr: 30, attempt: 1, at: new Date(T0).toISOString(), reasons: ["capacity: 2 of 2 implementer slots busy"], selfClearing: false }]);
  stallBinding(state, 12, "needs a decision", T0);
  assert.deepEqual(panelState({ config, dir, store, now: T0 }).queued, []);
});

test("panel: refused bound implementer carries provider, resetsAt and handoff targets when its pinned provider cannot take work (#2647)", (t) => {
  const { dir, store, config } = setup(t);
  const multi = { ...config, dispatch: { ...config.dispatch, provider: "claude", providers: ["claude", "codex", "agy:gemini"], roles: {} } };
  const state = filesState(dir);
  const resetAt = T0 + 45 * 60_000;
  // Bind issue 12 to claude with a queued revise event refused for quota (reset < 60m away, before any quota-handoff card).
  postEvent(state, 12, { key: "r1", kind: "revise", head: "a".repeat(40), source: "verifier", pr: 30, text: "fix" }, T0);
  editBinding(state, 12, (b) => ({ ...b, provider: "claude" }), T0);
  setRefusal(state, 12, { kind: "revise", reasons: ["quota: claude unavailable"], selfClearing: true, pinWait: "claude" }, T0);
  state.doc("quota-rejections").set({ claude: { retryAt: resetAt, observedAt: new Date(T0).toISOString() } });
  // Pause agy:gemini so it is marked unavailable while codex stays available.
  const agyPause = store.addRuntime({ kind: "pause", provider: "agy:gemini", reason: "maintenance", by: "alice", until: new Date(T0 + 3600_000).toISOString() });

  const input = { config: multi, dir, store, now: T0 };
  const full = panelState(input);
  const live = livePanelState(input);
  const runsPart = liveRunsPart(input);
  for (const [name, q] of [["panelState", full.queued], ["livePanelState", live.queued], ["liveRunsPart", runsPart.queued]]) {
    assert.equal(q.length, 1, name);
    assert.equal(q[0].provider, "claude", name);
    assert.equal(q[0].resetsAt, new Date(resetAt).toISOString(), name);
    assert.deepEqual(q[0].handoff, [
      { target: "codex", available: true, detail: null },
      { target: "agy:gemini", available: false, detail: `paused: maintenance until ${new Date(T0 + 3600_000).toISOString()}, by alice` },
    ], name);
  }

  // Dispatch-wide pause omits handoff.
  const allPause = store.addRuntime({ kind: "pause", reason: "freeze", by: "alice", until: new Date(T0 + 3600_000).toISOString() });
  assert.equal("handoff" in panelState(input).queued[0], false);
  store.removeRuntime((e) => e.id === allPause.id, { by: "alice", reason: "done" });
  store.removeRuntime((e) => e.id === agyPause.id, { by: "alice", reason: "done" });

  // A suspended implementer run for the same issue omits queued handoff (the run row owns Hand off).
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", phase: "revise", issue: 12, pr: 30, provider: "claude", run: "run-s1", backend: { kind: "memory", agentId: "a1" } }, T0), T0);
  transition(dir, "run-s1", "starting", {}, T0);
  transition(dir, "run-s1", "running", {}, T0);
  transition(dir, "run-s1", "ended", {}, T0);
  transition(dir, "run-s1", "suspended", {}, T0);
  assert.equal("handoff" in panelState(input).queued[0], false);
});

test("panel: a provider lists the work that waits for its quota: suspended runs and refused bound implementers (#2876)", (t) => {
  const { dir, store, config } = setup(t);
  const multi = { ...config, dispatch: { ...config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {} } };
  const state = filesState(dir);
  const input = { config: multi, dir, store, now: T0 };
  const claudeOf = (p) => p.providers.find((x) => x.name === "claude");
  // No waiting work: no field, so an older board reads the block as before.
  assert.equal("waiting" in claudeOf(panelState(input)), false);
  postEvent(state, 12, { key: "r1", kind: "revise", head: "a".repeat(40), source: "verifier", pr: 30, text: "fix" }, T0);
  editBinding(state, 12, (b) => ({ ...b, provider: "claude" }), T0);
  setRefusal(state, 12, { kind: "revise", reasons: ["quota: claude unavailable"], selfClearing: true, pinWait: "claude" }, T0);
  state.doc("quota-rejections").set({ claude: { retryAt: T0 + 45 * 60_000, observedAt: new Date(T0).toISOString() } });
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", phase: "implement", issue: 40, pr: null, provider: "claude", run: "run-w1", backend: { kind: "memory", agentId: "a2" } }, T0), T0);
  transition(dir, "run-w1", "starting", {}, T0);
  transition(dir, "run-w1", "running", {}, T0);
  transition(dir, "run-w1", "ended", {}, T0);
  transition(dir, "run-w1", "suspended", {}, T0);
  const expected = [{ run: "run-w1", provider: "claude" }, { run: "queue:#12", provider: "claude" }];
  for (const [name, p] of [["panelState", panelState(input)], ["liveStatusPart", LIVE_PARTS.status(input)]]) {
    const claude = claudeOf(p);
    assert.deepEqual(claude.waiting, expected, name);
    assert.equal(claude.running.some((r) => r.run === "run-w1"), false, `${name}: a suspended run does not run`);
    assert.equal("waiting" in p.providers.find((x) => x.name === "codex"), false, name);
  }
});

test("panel: capacity-only refusal on a bound implementer whose pinned provider can take work omits handoff and provider (#2647)", (t) => {
  const { dir, store, config } = setup(t);
  const multi = { ...config, dispatch: { ...config.dispatch, provider: "claude", providers: ["claude", "codex"], roles: {} } };
  const state = filesState(dir);
  postEvent(state, 12, { key: "r1", kind: "revise", head: "a".repeat(40), source: "verifier", pr: 30, text: "fix" }, T0);
  editBinding(state, 12, (b) => ({ ...b, provider: "claude" }), T0);
  setRefusal(state, 12, { kind: "revise", reasons: ["capacity: 2 of 2 implementer slots busy"], selfClearing: false }, T0);
  const input = { config: multi, dir, store, now: T0 };
  for (const [name, q] of [["panelState", panelState(input).queued], ["livePanelState", livePanelState(input).queued], ["liveRunsPart", liveRunsPart(input).queued]]) {
    assert.equal(q.length, 1, name);
    assert.equal("handoff" in q[0], false, name);
    assert.equal("provider" in q[0], false, name);
    assert.equal("resetsAt" in q[0], false, name);
  }
});

test("panel: a PR whose verifier job is queued stays listed with the queue reason", (t) => {
  const { dir, store, config } = setup(t);
  writeJson(path.join(dir, "snapshot.json"), {
    v: 1, at: new Date(T0).toISOString(), issues: [],
    prs: [{ number: 144, title: "Lanes", isDraft: false, headRefName: "x", headRefOid: "b".repeat(40), labels: [{ name: "PendingReview" }], reviewDecision: "", comments: [] }],
  });
  writeJson(path.join(dir, "queue.json"), { v: 1, jobs: [{ key: "verifier:-:144:-:1", job: { role: "verifier", issue: null, pr: 144 }, at: new Date(T0).toISOString(), reasons: ["claude paused (quota)"] }] });
  const p = panelState({ config, dir, store, now: T0 });
  assert.deepEqual(p.noVerdict.map((x) => [x.pr, x.waiting, x.selfClearing]), [[144, "verifier not started: claude paused (quota)", false]]);
  writeJson(path.join(dir, "queue.json"), { v: 1, jobs: [{ key: "verifier:-:144:-:1", job: { role: "verifier", issue: null, pr: 144 }, at: new Date(T0).toISOString(), reasons: ["no verifier provider available (claude paused (quota: 95% until 09:30))"], selfClearing: true }] });
  assert.deepEqual(panelState({ config, dir, store, now: T0 }).noVerdict.map((x) => [x.waiting, x.selfClearing]), [["verifier not started: no verifier provider available (claude paused (quota: 95% until 09:30)); resumes by itself", true]]);
});

test("panel: a PR whose reviewer waits on a quota pause carries admit's reason, no approval hint and selfClearing; another refusal keeps the hint (#543)", (t) => {
  const { dir, store, config } = setup(t);
  writeJson(path.join(dir, "snapshot.json"), {
    v: 1, at: new Date(T0).toISOString(), issues: [],
    prs: [{ number: 144, title: "Lanes", isDraft: false, headRefName: "x", headRefOid: "b".repeat(40), labels: [{ name: "PendingReview" }], reviewDecision: "", comments: [] }],
  });
  fs.mkdirSync(path.join(dir, "reviews"));
  writeJson(path.join(dir, "reviews", "pr-144.json"), { v: 1, pr: 144, issue: 12, h0: "b".repeat(40), planned: 1, sent: false, released: null, slots: [{ i: 0, status: "queued", run: null }] });
  const refusal = (reasons, selfClearing) => writeJson(path.join(dir, "queue.json"), { v: 1, jobs: [{ key: "reviewer:12:144:-:1:slot-0", job: { role: "reviewer", issue: 12, pr: 144, review: { slot: 0 } }, at: new Date(T0).toISOString(), reasons, selfClearing }] });
  const quota = "no reviewer provider available (claude paused (quota: Session 95% >= 90% until 2026-12-12T01:29:59Z, by engine))";
  refusal([quota], true);
  const [held] = panelState({ config, dir, store, now: T0 }).noVerdict;
  assert.deepEqual([held.waiting, held.selfClearing], [`reviewer not started: ${quota}; resumes by itself`, true]);
  assert.doesNotMatch(held.waiting, /approval/);
  refusal(["capacity: 4 of 4 reviewer slots busy"], false);
  const [busy] = panelState({ config, dir, store, now: T0 }).noVerdict;
  assert.deepEqual([busy.waiting, busy.selfClearing], ["reviewer not started: capacity: 4 of 4 reviewer slots busy; a maintainer approval of the current head skips them", false]);
});

test("control: cancel archives the agent and ends the run; retry queues the next attempt once", async (t) => {
  const { dir, backend, engine, start } = setup(t);
  const r = start({ issue: 5, role: "implementer" });
  const done = await cancelRun(engine, r.run, { by: "alice", backend });
  assert.equal(done.state, "cancelled");
  assert.equal(backend.agents.get(r.backend.agentId).archived, true);
  await assert.rejects(cancelRun(engine, r.run, { by: "alice", backend }), /is cancelled; only a queued, starting, running, waiting run/);
  const job = retryRun(dir, r.run, { by: "alice", now: T0 });
  assert.deepEqual([job.role, job.issue, job.attempt], ["implementer", 5, 2]);
  assert.equal(readQueue(dir).length, 1);
  retryRun(dir, r.run, { by: "alice", now: T0 });
  assert.equal(readQueue(dir).length, 1, "the same attempt is queued once");
  assert.deepEqual(readEvents(dir).filter((e) => e.kind === "run.cancel" || e.kind === "run.retry").map((e) => [e.kind, e.by]), [["run.cancel", "alice"], ["run.retry", "alice"], ["run.retry", "alice"]]);
  const live = start({ issue: 6, role: "implementer" });
  assert.throws(() => retryRun(dir, live.run, { by: "alice" }), /only a failed, lost, no_report, cancelled run/);
  updateRun(dir, live.run, { note: "x" }, T0);
});

test("config store: several profile keys in one validated write; runtime extend moves the expiry", (t) => {
  const { store } = setup(t);
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("p"), "# mine\ndispatch:\n  capacity:\n    implementer: 2\nquota:\n  enabled: true\n");
  store.editProfileMany("p", { "dispatch.capacity.implementer": 4, "quota.enabled": null, "engine.intervalSeconds": 60 }, { by: "alice" });
  const text = fs.readFileSync(store.profileFile("p"), "utf8");
  assert.match(text, /# mine/);
  assert.match(text, /implementer: 4/);
  assert.doesNotMatch(text, /enabled/);
  assert.match(text, /intervalSeconds: 60/);
  // An invalid value anywhere: nothing is written.
  assert.throws(() => store.editProfileMany("p", { "dispatch.capacity.implementer": 1, "engine.intervalSeconds": 1 }, { by: "alice" }), /not written/);
  assert.match(fs.readFileSync(store.profileFile("p"), "utf8"), /implementer: 4/);
  assert.throws(() => store.editProfileMany("p", { "no.such": 1 }), /not a config key/);
  const e = store.addRuntime({ kind: "pause", until: new Date(T0 + 60_000).toISOString(), by: "alice" });
  const later = new Date(T0 + 3600_000).toISOString();
  assert.equal(store.extendRuntime(e.id, later, { by: "alice" }).until, later);
  assert.equal(store.runtime({ kind: "pause" })[0].until, later);
  assert.throws(() => store.extendRuntime("nope", later), /no runtime entry nope/);
});

test("runtime extend refuses an end earlier than the stored one and leaves the entry unchanged; a later end still extends (#2253 AC-4)", (t) => {
  const { store } = setup(t);
  const stored = new Date(T0 + 3600_000).toISOString();
  const e = store.addRuntime({ kind: "pause", until: stored, by: "alice" });
  const earlier = new Date(T0 + 1800_000).toISOString();
  assert.throws(() => store.extendRuntime(e.id, earlier, { by: "alice" }), (err) => err.message.includes(stored) && err.message.includes(`runtime rm ${e.id}`));
  assert.equal(store.runtime({ kind: "pause" })[0].until, stored, "the refused extend changes nothing");
  assert.equal(store.extendRuntime(e.id, stored, { by: "alice" }).until, stored, "the same end is no shortening");
  const later = new Date(T0 + 7200_000).toISOString();
  assert.equal(store.extendRuntime(e.id, later, { by: "engine" }).until, later, "the engine's host-load extend always moves the end later");
});

test("permissions: a pending request is decided again each tick; a grant added since settles it without the maintainer (live acceptance)", async (t) => {
  const { dir, store, config, backend, engine, start } = setup(t);
  const r = start({ issue: 171, role: "implementer" });
  backend.ask(r.run, bash("npm pack puppeteer version", "req-9"));
  assert.equal(await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend), 1);
  assert.equal(readRun(dir, r.run).permissions["req-9"], "pending");
  // Still pending on the next tick: no second answer, no second ask.
  assert.equal(await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend), 1);
  store.addGrant({ role: "implementer", pattern: "npm pack *", by: "alice", reason: "test" });
  assert.equal(await brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend), 0);
  assert.deepEqual(backend.sent.at(-1).response, { behavior: "allow" });
  assert.equal(readRun(dir, r.run).permissions["req-9"], "approve");
  assert.equal(readRun(dir, r.run).asks?.["req-9"], undefined);
  assert.equal(panelState({ config, dir, store, now: T0 }).permissions.length, 0);
});

test("panel: recent Backlog promotions appear in panelState and formatPromotion (24 h window)", (t) => {
  const { dir, store, config } = setup(t);
  appendEvent(dir, { kind: "backlog.promote", issue: 100, title: "Old", why: "Priority:P2", quota: "claude: guard off", by: "engine" }, T0 - 25 * 3600_000);
  appendEvent(dir, { kind: "backlog.promote", issue: 152, title: "Add export", why: "Priority:P1, Bug, Size:S", quota: "claude: 5h 42%, below 70% for Backlog work", by: "engine" }, T0 - 60_000);
  const p = panelState({ config, dir, store, now: T0 });
  assert.equal(p.promotions.length, 1);
  assert.deepEqual(p.promotions[0], {
    at: new Date(T0 - 60_000).toISOString(),
    issue: 152,
    title: "Add export",
    why: "Priority:P1, Bug, Size:S",
    quota: "claude: 5h 42%, below 70% for Backlog work",
  });
  const recent = recentPromotions(dir, T0);
  assert.equal(recent.length, 1);
  assert.match(formatPromotion(recent[0], T0), /#152 Add export · Priority:P1, Bug, Size:S · claude: 5h 42%/);
});

test("panel: relays are the relayed implementer events of the last 24 h, newest first (#499)", (t) => {
  const { dir, store, config } = setup(t);
  const relayed = (issue, text, at) => postEvent(filesState(dir), issue, { key: `relay:${issue}@${at}`, kind: "revise", source: "maintainer", relayed: true, relayedBy: "maintainer:ann", origin: "maintainer", text }, at);
  postEvent(filesState(dir), 7, { key: "seed", kind: "implement", source: "engine", text: "go" }, T0 - 3600_000);
  relayed(8, "too old", T0 - 25 * 3600_000);
  relayed(7, "first", T0 - 120_000);
  relayed(9, "line one\nline two", T0 - 60_000);
  const p = panelState({ config, dir, store, now: T0 });
  assert.deepEqual(p.relays.map((r) => r.issue), [9, 7]);
  assert.deepEqual(p.relays[0], { at: new Date(T0 - 60_000).toISOString(), issue: 9, relayedBy: "maintainer:ann", origin: "maintainer", text: "line one line two" });
});

test("panel: mergeQueue is the record plus the 2 most recent merges; null without a record (#409)", (t) => {
  const { dir, store, config } = setup(t);
  assert.equal(panelState({ config, dir, store, now: T0 }).mergeQueue, null);
  const merged = (pr, issue, at) => ({ pr, issue, title: null, sha: "d".repeat(40), at: new Date(at).toISOString() });
  writeJson(path.join(dir, "merge-queue.json"), { v: 2, at: new Date(T0).toISOString(), snapshotAt: new Date(T0 - 5000).toISOString(), paused: null, prs: [{ pr: 30, stage: "next" }], recentMerged: [merged(28, 10, T0 - 60_000), merged(27, 9, T0 - 30 * 60_000)] });
  const q = panelState({ config, dir, store, now: T0 }).mergeQueue;
  assert.equal("recentMerged" in q, false, "recentMerged stays internal to merge-queue.json");
  assert.equal(q.snapshotAt, new Date(T0 - 5000).toISOString());
  assert.deepEqual(q.prs.map((e) => e.pr), [30]);
  assert.deepEqual(q.merged.map((m) => [m.pr, m.issue]), [[28, 10], [27, 9]], "the 2 newest merges, newest first, even past 15 minutes");
  assert.deepEqual(panelState({ config, dir, store, now: T0 }).mergeQueue.merged.map((m) => m.pr), [28, 27]);
});

test("panel: day carries the times of the issues opened and the PRs merged in the last 26 h, in epoch ms (a 25 h local day fits)", (t) => {
  const { dir, store, config } = setup(t);
  assert.deepEqual(panelState({ config, dir, store, now: T0 }).day, { opened: [], merged: [] });
  const H = 3600_000;
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date(T0).toISOString(), issues: [], prs: [], opened: { 1: T0 - H, 2: T0 - 25 * H, 3: T0 - 27 * H } });
  appendEvent(dir, { kind: "merged", pr: 28, issue: 10, sha: "d".repeat(40) }, T0 - 2 * H);
  appendEvent(dir, { kind: "merged", pr: 26, issue: 8, sha: "f".repeat(40) }, T0 - 25 * H);
  appendEvent(dir, { kind: "merged", pr: 27, issue: 9, sha: "e".repeat(40) }, T0 - 30 * H);
  const day = panelState({ config, dir, store, now: T0 }).day;
  assert.deepEqual(day.opened.sort(), [T0 - 25 * H, T0 - H]);
  assert.deepEqual(day.merged.sort(), [T0 - 25 * H, T0 - 2 * H]);
});

test("snapshot: opened keeps an issue that closed since, drops old ones and starts over for another repository", () => {
  const H = 3600_000;
  const snap = (ms, issues, repo = "acme/widgets") => ({ repo, at: new Date(ms).toISOString(), issues: issues.map(([number, at]) => ({ number, created_at: new Date(at).toISOString() })) });
  const first = markOpened(snap(T0, [[1, T0 - H], [2, T0 - 30 * H]]), null);
  assert.deepEqual(first.opened, { 1: T0 - H });
  const second = markOpened(snap(T0 + H, [[3, T0]]), first);
  assert.deepEqual(second.opened, { 1: T0 - H, 3: T0 });
  assert.deepEqual(markOpened(snap(T0 + 26 * H, []), second).opened, { 3: T0 });
  assert.deepEqual(markOpened(snap(T0 + H, [], "acme/other"), second).opened, {});
});

// Finished runs (cancelled) admitted i seconds before T0: f0 is the newest.
function finishedRuns(dir, n) {
  for (let i = 0; i < n; i++) {
    const at = T0 - i * 1000;
    createRun(dir, newRun({ repo: "acme/widgets", role: "verifier", pr: 1000 + i, run: `f${i}` }, at), at);
    transition(dir, `f${i}`, "cancelled", {}, at);
  }
}
// A run that is lost (needs attention) or live, admitted at `at`.
function startedRun(dir, run, at, to) {
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: Number(run.replace(/\D/g, "")) || 1, run }, at), at);
  transition(dir, run, "starting", {}, at);
  if (to) transition(dir, run, to, to === "running" ? { backend: { kind: "memory", agentId: `agent-${run}` } } : {}, at);
}

test("panel: the runs list holds the live and attention runs and the newest 50 others, with the window's size and the rest (#656)", (t) => {
  const { dir, store, config } = setup(t);
  finishedRuns(dir, 500);
  for (let i = 1; i <= 3; i++) startedRun(dir, `live${i}`, T0 - 400_000, "running");
  for (let i = 1; i <= 2; i++) startedRun(dir, `lost${i}`, T0 - 400_000, "lost");
  const p = panelState({ config, dir, store, now: T0 + 1000 });
  assert.deepEqual(p.runs.filter((r) => r.run.startsWith("f")).map((r) => r.run), Array.from({ length: 50 }, (_, i) => `f${i}`));
  assert.equal(p.runs.length, 55);
  assert.equal(p.runs.filter((r) => r.state === "running").length, 3);
  assert.equal(p.runs.filter((r) => r.state === "lost").length, 2);
  assert.equal(p.runsTotal, 505);
  assert.equal(p.runsMore, 450);
  assert.equal(p.runsCursor, "f49");
});

test("panel: a live run and an attention run older than every finished run stay in the runs list (#656)", (t) => {
  const { dir, store, config } = setup(t);
  finishedRuns(dir, 80);
  startedRun(dir, "oldlive", T0 - 20 * 3600_000, "running");
  startedRun(dir, "oldlost", T0 - 20 * 3600_000, "lost");
  const p = panelState({ config, dir, store, now: T0 + 1000 });
  assert.ok(p.runs.some((r) => r.run === "oldlive"));
  assert.ok(p.runs.some((r) => r.run === "oldlost"));
  assert.equal(p.runsMore, 30);
});

test("panel: a finished run older than 24 h is outside the window and not counted (#656)", (t) => {
  const { dir, store, config } = setup(t);
  finishedRuns(dir, 3);
  const old = T0 - 30 * 3600_000;
  createRun(dir, newRun({ repo: "acme/widgets", role: "verifier", pr: 5, run: "ancient" }, old), old);
  transition(dir, "ancient", "cancelled", {}, old);
  const p = panelState({ config, dir, store, now: T0 + 1000 });
  assert.equal(p.runsTotal, 3);
  assert.equal(p.runsMore, 0);
  assert.equal(p.runsCursor, null);
});

test("runs: --rows pages the window's other runs, newest first, from a cursor (#656)", (t) => {
  const { dir } = setup(t);
  finishedRuns(dir, 120);
  startedRun(dir, "live1", T0 - 400_000, "running");
  const first = runRows(listRuns(dir), { since: "24h", before: "f49", limit: "50", now: T0 + 1000 });
  assert.deepEqual(first.runs.map((r) => r.run), Array.from({ length: 50 }, (_, i) => `f${50 + i}`));
  assert.equal(first.more, 20);
  assert.equal(first.cursor, "f99");
  const next = runRows(listRuns(dir), { since: "24h", before: first.cursor, limit: "50", now: T0 + 1000 });
  assert.equal(next.runs.length, 20);
  assert.equal(next.more, 0);
  const all = runRows(listRuns(dir), { since: null, before: null, limit: null, now: T0 });
  assert.equal(all.runs.length, 50);
  assert.ok(!all.runs.some((r) => r.run === "live1"), "a live run is the panel's, not a page row");
  // A cursor that went live since the last page still pages on from its place.
  startedRun(dir, "f60x", T0 - 60_500, "running");
  assert.equal(runRows(listRuns(dir), { since: "24h", before: "f60x", limit: "50", now: T0 + 1000 }).runs[0].run, "f61");
  assert.throws(() => runRows(listRuns(dir), { since: "yesterday", before: null, limit: null, now: T0 }), /--since/);
  assert.throws(() => runRows(listRuns(dir), { since: null, before: null, limit: "0", now: T0 }), /--limit/);
  // A cursor that names no stored run restarts at the first page instead of failing.
  const restarted = runRows(listRuns(dir), { since: "24h", before: "nope", limit: "50", now: T0 + 1000 });
  assert.equal(restarted.restarted, true);
  assert.deepEqual(restarted.runs.map((r) => r.run), Array.from({ length: 50 }, (_, i) => `f${i}`));
  // The first history page reads with no cursor: 50 non-pinned rows with more and cursor.
  const page1 = runRows(listRuns(dir), { since: "24h", before: null, limit: null, now: T0 });
  assert.equal(page1.restarted, false);
  assert.equal(page1.runs.length, 50);
  assert.equal(page1.more, 70);
  assert.equal(page1.cursor, "f49");
});

test("runs: pages hold no gap and no duplicate across page boundaries and run state transitions (#1303)", (t) => {
  const { dir } = setup(t);
  finishedRuns(dir, 120);
  startedRun(dir, "live1", T0 - 400_000, "running");
  const p1 = runRows(listRuns(dir), { since: "24h", before: "f49", limit: "50", now: T0 + 1000 });
  assert.deepEqual(p1.runs.map((r) => r.run), Array.from({ length: 50 }, (_, i) => `f${50 + i}`));
  // live1 ends (recorded, routed) between pages: it joins the page set at its admitted slot, last.
  transition(dir, "live1", "ended", {}, T0 + 1000);
  transition(dir, "live1", "reported", {}, T0 + 1000);
  transition(dir, "live1", "recorded", { routed: { next: "none" } }, T0 + 1000);
  // f60 moves into the attention set between pages: it leaves the page set (pinned now).
  updateRun(dir, "f60", { state: "lost" }, T0 + 1000);
  const p2 = runRows(listRuns(dir), { since: "24h", before: p1.cursor, limit: "50", now: T0 + 1000 });
  const ids = [...p1.runs, ...p2.runs].map((r) => r.run);
  assert.equal(new Set(ids).size, ids.length, "no duplicate run across pages");
  assert.deepEqual(ids, [...Array.from({ length: 50 }, (_, i) => `f${50 + i}`), ...Array.from({ length: 20 }, (_, i) => `f${100 + i}`), "live1"]);
  assert.equal(p2.more, 0);
});

test("runs: a run that leaves attention between pages is missed by the next page but returns on a first-page re-read (#1303)", (t) => {
  const { dir } = setup(t);
  finishedRuns(dir, 120);
  // fail1 is attention (failed, unrouted: pinned) when page 1 reads, and sorts before the page-1 cursor.
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 9, run: "fail1" }, T0 - 500), T0 - 500);
  transition(dir, "fail1", "starting", {}, T0 - 500);
  transition(dir, "fail1", "failed", {}, T0 - 500);
  const p1 = runRows(listRuns(dir), { since: "24h", before: "f49", limit: "50", now: T0 });
  assert.ok(!p1.runs.some((r) => r.run === "fail1"), "an attention run is pinned, not a page row");
  // Its attention clears between pages: once routed, a failed run is a normal history row sorted before the cursor.
  updateRun(dir, "fail1", { routed: { next: "none" } }, T0 + 1000);
  const p2 = runRows(listRuns(dir), { since: "24h", before: p1.cursor, limit: "50", now: T0 + 1000 });
  assert.ok(!p2.runs.some((r) => r.run === "fail1"), "the next page starts after it: the gap the client cannot detect");
  // The prescribed recovery is a re-read from the first page, which returns the run.
  const fresh = runRows(listRuns(dir), { since: "24h", before: null, limit: "50", now: T0 + 1000 });
  assert.deepEqual(fresh.runs.map((r) => r.run).slice(0, 3), ["f0", "fail1", "f1"]);
});

test("readRunRows: full scan by default preserves recently routed runs from older admission days; recentDays narrows with --since, widens for an older --before cursor, and restarts on missing cursor (#2450)", (t) => {
  const { dir } = setup(t);
  const oldAt = T0 - 5 * 24 * 3600_000;
  const recentAt = T0 - 3600_000;
  // Admitted 5 days ago, cancelled and routed today: leaves active.json and stays in its admission-day folder.
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 1, run: "old1" }, oldAt), oldAt);
  transition(dir, "old1", "cancelled", { routed: { next: "none" } }, recentAt);
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 2, run: "new1" }, recentAt), recentAt);
  transition(dir, "new1", "cancelled", { routed: { next: "none" } }, recentAt);
  // Spy on state.runs.list calls via a wrapper state.
  const real = filesState(dir);
  const listFilters = [];
  const spied = {
    ...real,
    runs: {
      ...real.runs,
      list: (filter = {}) => {
        listFilters.push(filter);
        return real.runs.list(filter);
      },
    },
  };
  // Default CLI form (recentDays: false) scans the full registry and includes the recently routed run from 5 days ago.
  const full = readRunRows(spied, { since: "24h", before: null, limit: "50", now: T0 });
  assert.deepEqual(full.runs.map((r) => r.run), ["new1", "old1"]);
  assert.equal(full.restarted, false);
  assert.equal(listFilters.length, 1);
  assert.equal(listFilters[0].since, undefined);
  // Explicit recentDays: true narrows the disk scan with `{ since }` (omitting older admission-day folders).
  listFilters.length = 0;
  const narrowed = readRunRows(spied, { since: "24h", before: null, limit: "50", recentDays: true, now: T0 });
  assert.deepEqual(narrowed.runs.map((r) => r.run), ["new1"]);
  assert.equal(narrowed.restarted, false);
  assert.equal(listFilters.length, 1);
  assert.equal(listFilters[0].since, T0 - 24 * 3600_000);
  // A --before cursor naming a run in an older day folder widens to the full registry and preserves anchor (`restarted: false`).
  listFilters.length = 0;
  const afterOld = readRunRows(spied, { since: "24h", before: "old1", limit: "50", recentDays: true, now: T0 });
  assert.equal(afterOld.restarted, false);
  assert.deepEqual(afterOld.runs.map((r) => r.run), []);
  assert.equal(listFilters.length, 2, "narrowed first, then widened when cursor was outside the window");
  // A --before cursor that does not exist anywhere restarts at the first page with `restarted: true`.
  listFilters.length = 0;
  const missing = readRunRows(spied, { since: "24h", before: "nope", limit: "50", recentDays: true, now: T0 });
  assert.equal(missing.restarted, true);
  assert.deepEqual(missing.runs.map((r) => r.run), ["new1", "old1"]);
  assert.equal(listFilters.length, 2);
});

test("liveRunSet: merges the index with the card facts, newer updated wins, a tie keeps the indexed record (#1303)", (t) => {
  const { dir, engine } = setup(t);
  startedRun(dir, "live1", T0 - 2000, "running");
  const st = engine.state;
  const rec = st.runs.get("live1");
  const iso = (ms) => new Date(ms).toISOString();
  // A facts row older than the record loses; a tie keeps the indexed record.
  st.doc("card-facts").set({ v: 1, at: iso(T0), runs: [{ ...compactRun(rec), times: { ...rec.times, updated: iso(T0 - 5000) } }] });
  assert.equal(liveRunSet(st, T0).find((r) => r.run === "live1").backend.kind, "memory");
  st.doc("card-facts").set({ v: 1, at: iso(T0), runs: [{ ...compactRun(rec), times: { ...rec.times, updated: rec.times.updated } }] });
  assert.equal(liveRunSet(st, T0).find((r) => r.run === "live1").backend.kind, "memory");
  // A newer facts row wins, and a facts-only run joins the set.
  const newer = iso(T0 + 500);
  st.doc("card-facts").set({ v: 1, at: iso(T0 + 600), runs: [{ ...compactRun(rec), times: { ...rec.times, updated: newer } }, { ...compactRun({ ...rec, run: "ghost1" }), run: "ghost1" }] });
  const merged = liveRunSet(st, T0 + 600);
  assert.equal(merged.find((r) => r.run === "live1").times.updated, newer);
  assert.ok(merged.some((r) => r.run === "ghost1"), "a facts-only run joins the set");
  // A stale, versioned or version-mismatched facts file leaves the indexed records only.
  st.doc("card-facts").set({ v: 1, at: iso(T0 - 16 * 60_000), runs: [{ ...compactRun(rec), run: "ghost2" }] });
  assert.ok(!liveRunSet(st, T0).some((r) => r.run === "ghost2"), "stale facts are ignored");
  st.doc("card-facts").set({ v: 99, at: iso(T0), runs: [{ ...compactRun(rec), run: "ghost3" }] });
  assert.ok(!liveRunSet(st, T0).some((r) => r.run === "ghost3"), "another version is ignored");
});

test("live panel: the read succeeds with an unreadable finished non-indexed record and holds no finished non-indexed run (#1303)", (t) => {
  const { dir, store, config } = setup(t);
  startedRun(dir, "live1", T0 - 1000, "running");
  const at = T0 - 3600_000;
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 7, run: "old1" }, at), at);
  transition(dir, "old1", "starting", {}, at);
  transition(dir, "old1", "cancelled", { routed: { next: "none" } }, at);
  const dayDir = path.join(dir, "runs", new Date(at).toISOString().slice(0, 10));
  const file = fs.readdirSync(dayDir).find((n) => n.includes("old1"));
  assert.ok(file, "the finished run has a day file");
  fs.writeFileSync(path.join(dayDir, file), "{corrupt");
  const p = livePanelState({ config, dir, store, now: T0 });
  assert.equal(p.live, true);
  assert.ok(p.runs.some((r) => r.run === "live1"));
  assert.ok(!p.runs.some((r) => r.run === "old1"), "no finished non-indexed run");
  assert.equal(p.runsTotal, p.runs.length);
  assert.equal(p.runsMore, 0);
  assert.equal(p.runsCursor, null);
});

test("live panel: the live set holds terminal-but-unrouted runs older than the card-facts window (#1303)", (t) => {
  const { dir, store, config, engine } = setup(t);
  startedRun(dir, "live1", T0 - 1000, "running");
  // An implementer run admitted three days ago fails tonight without routing: the full panel counts it in attention
  // (indexed, pinned), so the live set must hold it even with no card-facts row for it.
  const at = T0 - 3 * 86_400_000;
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 7, run: "oldfail" }, at), at);
  transition(dir, "oldfail", "starting", {}, at);
  transition(dir, "oldfail", "failed", {}, at + 1000);
  const set = liveRunSet(engine.state, T0);
  assert.ok(set.some((r) => r.run === "oldfail"), "the index seed covers terminal-but-unrouted runs");
  const p = livePanelState({ config, dir, store, now: T0 });
  assert.ok(p.runs.some((r) => r.run === "oldfail"));
  assert.deepEqual(attentionRunRows(set, { before: null, limit: null }).runs.map((r) => r.run), ["oldfail"]);
  const full = panelState({ config, dir, store, now: T0 });
  assert.equal(p.attention, full.attention);
});

test("live panel: the read uses the index and the card facts, never a run day folder (#1303)", (t) => {
  const { dir, store, config } = setup(t);
  startedRun(dir, "live1", T0 - 1000, "running");
  const at = T0 - 3 * 86_400_000;
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 7, run: "old1" }, at), at);
  transition(dir, "old1", "starting", {}, at);
  transition(dir, "old1", "cancelled", { routed: { next: "none" } }, at);
  fs.rmSync(path.join(dir, "runs", new Date(at).toISOString().slice(0, 10)), { recursive: true, force: true });
  const p = livePanelState({ config, dir, store, now: T0 });
  assert.ok(p.runs.some((r) => r.run === "live1"));
  assert.ok(!p.runs.some((r) => r.run === "old1"));
});

test("live panel: live rows, capacity, queue, queued, attention, decisions, permissions and provider running rows agree with the full panel (#1303)", (t) => {
  const { dir, store, config, engine } = setup(t);
  startedRun(dir, "live1", T0 - 1000, "running");
  startedRun(dir, "lost1", T0 - 2000, "lost");
  const at = T0 - 3600_000;
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 7, run: "fin1" }, at), at);
  transition(dir, "fin1", "starting", {}, at);
  transition(dir, "fin1", "cancelled", { routed: { next: "none" } }, at);
  const st = engine.state;
  const iso = (ms) => new Date(ms).toISOString();
  st.doc("card-facts").set({ v: 1, at: iso(T0), runs: [compactRun(st.runs.get("live1")), compactRun(st.runs.get("lost1"))] });
  const live = livePanelState({ config, dir, store, now: T0 });
  const full = panelState({ config, dir, store, now: T0 });
  assert.equal(full.live, undefined, "the full panel output stays unchanged");
  const ids = new Set(live.runs.map((r) => r.run));
  assert.deepEqual(live.runs.map((r) => r.run).sort(), ["live1", "lost1"]);
  const fullLive = full.runs.filter((r) => ids.has(r.run));
  assert.deepEqual(fullLive.map((r) => r.run), live.runs.map((r) => r.run));
  assert.deepEqual(fullLive.map((r) => [r.run, r.state, r.role, r.provider]), live.runs.map((r) => [r.run, r.state, r.role, r.provider]));
  assert.deepEqual(live.capacity, full.capacity);
  assert.deepEqual([live.queue, live.queued], [full.queue, full.queued]);
  assert.deepEqual([live.attention, live.decisions, live.permissions], [full.attention, full.decisions, full.permissions]);
  assert.deepEqual(live.noVerdict, full.noVerdict);
  assert.deepEqual(live.toApprove, full.toApprove);
  assert.deepEqual(live.providers.map((p) => p.running), full.providers.map((p) => p.running));
});

// A live panel with runs, a pause and a decision: the parts read from it.
function partsFixture(t) {
  const fx = setup(t);
  const { dir, store, config, engine } = fx;
  startedRun(dir, "live1", T0 - 1000, "running");
  startedRun(dir, "live2", T0 - 2000, "running");
  startedRun(dir, "lost3", T0 - 3000, "lost");
  engine.state.doc("card-facts").set({ v: 1, at: new Date(T0).toISOString(), runs: [compactRun(engine.state.runs.get("lost3"))] });
  store.addRuntime({ kind: "pause", reason: "test", by: "alice" });
  requestDecision(dir, { kind: "stalled", key: "k1", question: "PR #137 stalled.", options: [{ id: "retry", label: "Retry the merge", effect: "the back-off starts over" }, { id: "hold", label: "Hold PR #137", effect: "a runtime hold" }], ref: { pr: 137 } }, T0);
  return { ...fx, input: { config, dir, store, now: T0 } };
}

test("live panel parts: each part equals its slice of the whole live panel, and the whole panel keeps its fields (#1559)", (t) => {
  const { input } = partsFixture(t);
  const whole = livePanelState(input);
  const strip = (v) => JSON.parse(JSON.stringify(v));
  const slice = (keys) => Object.fromEntries(keys.map((k) => [k, whole[k]]));
  const head = { v: 1, live: true, at: whole.at };
  const statusKeys = ["health", "stale", "alerts", "supervisorMode", "supervisorDeadLetters", "supervisor", "preflight", "nonBlocking", "hostThrottle", "hostFseventsd", "profile", "runtime", "narrative", "outbox", "watch", "models", "decisions", "permissions", "mergeQueue", "attention", "capacity", "providers", "queue"];
  assert.deepEqual(strip(liveStatusPart(input)), strip({ ...head, ...slice(statusKeys), liveRuns: 2 }));
  assert.deepEqual(strip(liveInboxPart(input)), strip({ ...head, ...slice(["followUps", "decisions", "permissions", "noVerdict", "mergeQueue", "supervisorMode", "supervisorInbox"]) }));
  assert.deepEqual(strip(liveRunsPart(input)), strip({ ...head, ...slice(["runs", "runsTotal", "runsMore", "runsCursor", "queued"]) }));
  assert.deepEqual(strip(liveRuntimePart(input)), strip({ ...head, ...slice(["runtime", "runtimeError"]) }));
  assert.deepEqual(strip(liveSidebarPart(input)), strip({
    ...head, stale: whole.stale, paused: whole.runtime.some((e) => e.kind === "pause" && !e.provider && !e.expired), supervisorMode: whole.supervisorMode, supervisorOnline: Boolean(whole.supervisor?.online),
    decisions: whole.decisions.length, supervisorDecisions: whole.decisions.filter((d) => d.notifySupervisor).length, toApprove: whole.toApprove.length, runs: 2, day: whole.day,
  }));
  assert.equal(liveSidebarPart(input).paused, true, "the fixture's all-provider pause shows");
  assert.equal(whole.decisions.length, 1);
  assert.deepEqual(Object.keys(whole), ["v", "live", "at", "health", "stale", "alerts", "supervisorMode", "supervisorDeadLetters", "supervisorInbox", "followUps", "supervisor", "preflight", "nonBlocking", "hostThrottle", "hostFseventsd", "profile", "runtime", "runtimeError", "paused", "narrative", "outbox", "watch", "stalls", "models", "decisions", "permissions", "noVerdict", "toApprove", "mergeQueue", "runs", "day", "runsTotal", "runsMore", "runsCursor", "attention", "capacity", "providers", "queue", "queued", "signals", "promotions", "relays"], "the whole live panel keeps its fields in their order");
});

test("live panel parts: the sidebar and inbox parts read no provider usage and the sidebar builds no run rows, no runtime list and no models (#1559)", (t) => {
  const { dir, input } = partsFixture(t);
  writeJson(path.join(dir, "usage.json"), { v: 1, at: new Date(T0).toISOString(), providers: {} });
  writeJson(path.join(dir, "usage-history.json"), { v: 1, providers: {} });
  const read = fs.readFileSync;
  const usageReads = [];
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (/usage(-history)?\.json$/.test(String(file))) usageReads.push(path.basename(String(file)));
    return read(file, ...rest);
  });
  const side = liveSidebarPart(input);
  liveInboxPart(input);
  liveRunsPart(input);
  liveRuntimePart(input);
  assert.deepEqual(usageReads, [], "no usage read: providers are not computed");
  assert.deepEqual(Object.keys(side).filter((k) => ["runs", "runtime", "models", "providers"].includes(k)), ["runs"]);
  assert.equal(typeof side.runs, "number", "the sidebar counts the live runs and holds no row");
  liveStatusPart(input);
  assert.ok(usageReads.includes("usage.json"), "the status part computes the providers");
  assert.equal(LIVE_PARTS.sidebar, liveSidebarPart);
});

test("live panel parts: the sidebar part reads the pause entries alone, and builds no runtime entry list or hold title", (t) => {
  const { input } = partsFixture(t);
  // A hold whose `issue` counts its reads: the runtime list reads it for the entry copy and for the hold title.
  let holdReads = 0;
  const hold = { id: "h1", kind: "hold", by: "alice", get issue() { holdReads++; return 5; } };
  const pause = (over) => ({ id: "p1", kind: "pause", by: "alice", ...over });
  const withEntries = (entries) => ({ ...input, store: { active: () => null, runtime: () => entries } });
  assert.equal(liveSidebarPart(withEntries([hold, pause({})])).paused, true);
  assert.equal(liveSidebarPart(withEntries([hold, pause({ provider: "claude" })])).paused, false, "one provider paused is not off");
  assert.equal(liveSidebarPart(withEntries([hold, pause({ until: new Date(T0 - 1000).toISOString() })])).paused, false, "an expired pause is over");
  assert.equal(liveSidebarPart({ ...input, store: null }).paused, false);
  assert.equal(liveSidebarPart({ ...input, store: { runtime: () => { throw new Error("corrupt"); } } }).paused, false);
  assert.equal(holdReads, 0, "no runtime entry list and no hold title");
  liveRuntimePart(withEntries([hold]));
  assert.ok(holdReads > 0, "the runtime part builds the list");
});

test("attention rows: only attention runs, admitted then run id order, with restart on an unknown cursor (#1303)", (t) => {
  const { dir, engine } = setup(t);
  startedRun(dir, "live1", T0 - 1000, "running");
  const waitState = (run) => (run.startsWith("wait") ? "waiting" : "lost");
  for (const [run, at] of [["wait2", T0 - 2000], ["wait1", T0 - 2000], ["lost1", T0 - 3000]]) {
    createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 9, run }, at), at);
    transition(dir, run, "starting", {}, at);
    transition(dir, run, "running", { backend: { kind: "memory", agentId: `agent-${run}` } }, at);
    transition(dir, run, waitState(run), {}, at);
  }
  // lost1 is unrouted, so only the card facts bring it into the live set.
  engine.state.doc("card-facts").set({ v: 1, at: new Date(T0).toISOString(), runs: [compactRun(engine.state.runs.get("lost1"))] });
  const set = liveRunSet(engine.state, T0);
  const page = attentionRunRows(set, { before: null, limit: null, now: T0 });
  assert.deepEqual(page.runs.map((r) => r.run), ["wait2", "wait1", "lost1"]);
  assert.deepEqual([page.more, page.cursor, page.restarted], [0, "lost1", false]);
  const next = attentionRunRows(set, { before: "wait2", limit: "1", now: T0 });
  assert.deepEqual([next.runs.map((r) => r.run), next.more, next.cursor], [["wait1"], 1, "wait1"]);
  const restarted = attentionRunRows(set, { before: "nope", limit: null, now: T0 });
  assert.equal(restarted.restarted, true);
  assert.deepEqual(restarted.runs.map((r) => r.run), ["wait2", "wait1", "lost1"]);
  assert.throws(() => attentionRunRows(set, { before: null, limit: "0", now: T0 }), /--limit/);
});

test("panel: an active run on a provider dropped from the active profile renders with null status without crashing (#754)", (t) => {
  const { dir, store, config } = setup(t);
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 550, pr: 722, provider: "muse", run: "r-muse" }, T0), T0);
  transition(dir, "r-muse", "starting", {}, T0);
  transition(dir, "r-muse", "running", { backend: { kind: "memory", agentId: "agent-muse" } }, T0);
  const p = panelState({ config, dir, store, now: T0 + 1000 });
  const muse = p.providers.find((x) => x.name === "muse");
  assert.ok(muse, "dropped provider with an active run is still listed");
  assert.equal(muse.allowed, false);
  assert.deepEqual(muse.targets, []);
  assert.equal(muse.status, null);
  assert.equal(muse.pause, null);
  assert.equal(muse.running.length, 1);
  assert.equal(muse.running[0].run, "r-muse");
});

test("panel: permission-waiting live run keeps its capacity slot across answer-to-reconcile without double counting (#700)", async (t) => {
  const { dir, store, config, backend, engine, start } = setup(t);
  const cfg = { ...config, dispatch: { ...config.dispatch, capacity: { implementer: 1 } } };
  engine.config = cfg;
  const r = start({ issue: 665, pr: 693, role: "implementer" });
  backend.ask(r.run, bash("npm pack a version", "req-1"));
  backend.ask(r.run, bash("npm pack b version", "req-2"));
  const broker = () => brokerRequests(engine, readRun(dir, r.run), backend.status(readRun(dir, r.run).backend), backend);
  assert.equal(await broker(), 2);
  assert.equal(readRun(dir, r.run).state, "waiting");
  assert.equal(readRun(dir, r.run).waitReason, "permission");
  const implCap = (now) => panelState({ config: cfg, dir, store, now }).capacity.find((c) => c.role === "implementer");
  // Multiple outstanding requests count as a single occupied slot.
  assert.deepEqual(implCap(T0), { role: "implementer", active: 1, max: 1 });

  // Resolving via answerPermission() (board) keeps the slot reserved until reconcile transitions out of waiting.
  await answerPermission(engine, r.run, "req-1", "once", { by: "alice", backend });
  await answerPermission(engine, r.run, "req-2", "once", { by: "alice", backend });
  assert.equal(readRun(dir, r.run).state, "waiting");
  assert.equal(readRun(dir, r.run).waitReason, "permission");
  assert.deepEqual(implCap(T0), { role: "implementer", active: 1, max: 1 });

  // Resuming to running does not double count and clears waitReason.
  transition(dir, r.run, "running", {}, T0 + 1000);
  assert.equal(readRun(dir, r.run).waitReason, undefined);
  assert.deepEqual(implCap(T0 + 1000), { role: "implementer", active: 1, max: 1 });

  // Resolving directly on the backend (Paseo) also keeps the slot reserved across the broker pass until reconcile.
  backend.ask(r.run, bash("npm pack c version", "req-3"));
  assert.equal(await broker(), 1);
  backend.answer(r.run, "req-3");
  assert.equal(await broker(), 0);
  assert.equal(readRun(dir, r.run).state, "waiting");
  assert.equal(readRun(dir, r.run).waitReason, "permission");
  assert.deepEqual(implCap(T0 + 2000), { role: "implementer", active: 1, max: 1 });

  // Cancelling releases the slot.
  await cancelRun(engine, r.run, { by: "alice", backend });
  assert.deepEqual(implCap(T0 + 3000), { role: "implementer", active: 0, max: 1 });

  // Non-permission waiting runs and suspended runs take 0 slots.
  const other = start({ issue: 666, role: "implementer" });
  transition(dir, other.run, "waiting", { waitReason: "question" }, T0 + 4000);
  const susp = start({ issue: 667, role: "implementer" });
  transition(dir, susp.run, "ended", {}, T0 + 4001);
  transition(dir, susp.run, "suspended", {}, T0 + 4002);
  assert.deepEqual(implCap(T0 + 4003), { role: "implementer", active: 0, max: 1 });
});

test("panel: toApprove excludes approved red CI, queued ci-fix, and fresh-pass PR with active revise run", (t) => {
  const { dir, store, config, start } = setup(t);
  const H1 = "bdb9585d00000000000000000000000000000001";
  const H2 = "10bd02ea00000000000000000000000000000002";
  const H3 = "cf2f95af00000000000000000000000000000003";
  writeJson(path.join(dir, "snapshot.json"), {
    v: 1, at: new Date(T0).toISOString(), issues: [],
    prs: [
      { number: 681, title: "Red CI approved", isDraft: false, headRefName: "agent/issue-680", headRefOid: H1, labels: [{ name: "PendingReview" }, { name: "Verdict:Pass" }], reviewItems: [{ approved: true, commit: H1, at: new Date(T0).toISOString(), body: "" }], comments: [], complete: false, checkState: "FAILURE" },
      { number: 687, title: "Queued ci-fix", isDraft: false, headRefName: "agent/issue-686", headRefOid: H2, labels: [{ name: "PendingReview" }], reviewItems: [], comments: [], complete: false, checkState: "FAILURE" },
      { number: 716, title: "Active revise", isDraft: false, headRefName: "agent/issue-715", headRefOid: H3, labels: [{ name: "PendingReview" }, { name: "Verdict:Pass" }], reviewItems: [], comments: [], complete: false, checkState: "SUCCESS" },
      { number: 720, title: "Ready PR", isDraft: false, headRefName: "agent/issue-719", headRefOid: H3, labels: [{ name: "PendingReview" }, { name: "Verdict:Pass" }], reviewItems: [], comments: [], complete: false, checkState: "SUCCESS" },
    ],
  });
  start({ issue: 715, pr: 716, role: "implementer" });
  writeJson(path.join(dir, "queue.json"), { jobs: [{ role: "implementer", phase: "ci-fix", pr: 687, issue: 686 }] });
  writeJson(path.join(dir, "merge-queue.json"), {
    v: 2, at: new Date(T0).toISOString(), prs: [],
    holds: [
      { pr: 681, head: H1, stage: "waiting", why: "CI failed", needsYou: false },
      { pr: 716, head: H3, stage: "awaiting-approval", why: "awaiting approval", needsYou: false },
    ],
  });
  const p = panelState({ config, dir, store, now: T0 + 200 });
  assert.deepEqual(p.toApprove.map((x) => x.pr), [720]);
});

test("panel: toApprove omits a PendingReview PR with no verdict label and no head-matched merge-queue entry (#2729)", (t) => {
  const { dir, store, config } = setup(t);
  const H1 = "bdb9585d00000000000000000000000000000001";
  const H2 = "10bd02ea00000000000000000000000000000002";
  writeJson(path.join(dir, "snapshot.json"), {
    v: 1, at: new Date(T0).toISOString(), issues: [],
    prs: [
      { number: 730, title: "Handover window", isDraft: false, headRefName: "agent/issue-729", headRefOid: H2, labels: [{ name: "PendingReview" }], reviewItems: [], comments: [], complete: false, checkState: "SUCCESS" },
    ],
  });
  writeJson(path.join(dir, "merge-queue.json"), {
    v: 2, at: new Date(T0).toISOString(), prs: [{ pr: 730, head: H1, stage: "next" }], holds: [],
  });
  const p = panelState({ config, dir, store, now: T0 + 200 });
  assert.deepEqual(p.toApprove.map((x) => x.pr), []);
});

test("slimRun: slot is true for the runs the capacity count counts, and title comes from the snapshot", () => {
  const live = { backend: { kind: "memory", agentId: "a1" } };
  const rows = {
    running: { run: "r1", role: "implementer", ref: { issue: 7, pr: null }, state: "running", times: {} },
    permission: { run: "r2", role: "verifier", ref: { issue: null, pr: 8 }, state: "waiting", waitReason: "permission", ...live, times: {} },
    plain: { run: "r3", role: "verifier", ref: { issue: null, pr: 8 }, state: "waiting", waitReason: "quota", ...live, times: {} },
    suspended: { run: "r4", role: "implementer", ref: { issue: 7, pr: null }, state: "suspended", times: {} },
  };
  const snap = { issues: [{ number: 7, title: "Issue seven" }], prs: [{ number: 8, title: "PR eight" }] };
  const slim = Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, slimRun(r, null, snap)]));
  assert.deepEqual(Object.values(slim).map((r) => r.slot), [true, true, false, false]);
  assert.deepEqual([slim.running.title, slim.permission.title], ["Issue seven", "PR eight"]);
  assert.equal(slimRun(rows.running, null).title, null);
});

test("panel: supervisorDeadLetters reads the ledger and the log from the supplied state, not from disk (#1294)", (t) => {
  const { dir, store, config } = setup(t);
  const at = new Date(T0).toISOString();
  const state = memoryState({ now: () => T0 });
  state.deadLetters.append({ id: "a", kind: "review", subject: null, deliveries: [], deadAt: at, lastError: "e" });
  state.doc("supervisor").update(() => ({ ledger: { a: { id: "a", dead: { at }, acked: null } } }));
  assert.equal(panelState({ config, dir, store, state, now: T0 }).supervisorDeadLetters, 1);
  assert.equal(panelState({ config, dir, store, now: T0 }).supervisorDeadLetters, 0, "the disk state holds nothing");
});

test("panel: supervisor.stale marks queued briefs older than 30 minutes with no recent delivery (#1311)", (t) => {
  const { dir, store, config } = setup(t);
  const old = T0 - 45 * 60_000;
  const delivered = new Date(T0 - 60 * 60_000).toISOString();
  writeJson(path.join(dir, "supervisor-session.json"), {
    id: "s1", host: "mira", since: new Date(T0).toISOString(), seen: new Date(T0).toISOString(),
    briefQueue: [
      { id: "b1", agentId: "a1", createdAt: old, attempts: 1, lastError: "boom" },
      { id: "b2", agentId: "a1", createdAt: old + 60_000, attempts: 0 },
    ],
    lastDeliveredAt: delivered,
  });
  const expected = { pending: 2, oldestAt: new Date(old).toISOString(), lastDeliveredAt: delivered };
  for (const read of [panelState, livePanelState]) {
    assert.deepEqual(read({ config, dir, store, now: T0 }).supervisor?.stale, expected);
  }
  const parsed = panelSchema.parse(panelState({ config, dir, store, now: T0 }));
  assert.deepEqual(parsed.supervisor?.stale, expected);
  // A numeric lastDeliveredAt is normalized to an ISO string so the schema keeps it.
  writeJson(path.join(dir, "supervisor-session.json"), {
    id: "s1", host: "mira", since: new Date(T0).toISOString(), seen: new Date(T0).toISOString(),
    briefQueue: [{ id: "b1", agentId: "a1", createdAt: old, attempts: 0 }],
    lastDeliveredAt: T0 - 60 * 60_000,
  });
  const numeric = panelState({ config, dir, store, now: T0 }).supervisor?.stale;
  assert.deepEqual(numeric, { pending: 1, oldestAt: new Date(old).toISOString(), lastDeliveredAt: delivered });
  assert.deepEqual(panelSchema.parse(panelState({ config, dir, store, now: T0 })).supervisor?.stale, numeric);
});

test("panel: supervisor.stale stays absent in idle mode, in a quiet period, with an empty or fresh queue, and clears after a delivery (#1311)", (t) => {
  const { dir, store, config, engine } = setup(t);
  const old = T0 - 45 * 60_000;
  const writeSession = (session) => writeJson(path.join(dir, "supervisor-session.json"), {
    id: "s1", host: "mira", since: new Date(T0).toISOString(), seen: new Date(T0).toISOString(), ...session,
  });
  const staleOf = () => panelState({ config, dir, store, now: T0 }).supervisor?.stale ?? null;
  writeSession({ briefQueue: [{ id: "b1", agentId: "a1", createdAt: old, attempts: 1 }], lastDeliveredAt: null });
  assert.ok(staleOf(), "a stale queue marks stale by default");
  assert.ok(livePanelState({ config, dir, store, now: T0 }).supervisor?.stale, "the live panel marks it too");
  writeJson(path.join(dir, "supervisor-mode.json"), { mode: "idle", by: "test", at: new Date(T0).toISOString() });
  assert.equal(staleOf(), null, "idle mode marks nothing");
  fs.rmSync(path.join(dir, "supervisor-mode.json"));
  engine.state.doc("supervisor").update(() => ({ quiet: { until: new Date(T0 + 3600_000).toISOString(), reason: "exhausted" } }));
  assert.equal(staleOf(), null, "a quiet period marks nothing");
  engine.state.doc("supervisor").update(() => ({}));
  writeSession({ briefQueue: [] });
  assert.equal(staleOf(), null, "an empty queue marks nothing");
  writeSession({ briefQueue: [{ id: "b1", agentId: "a1", createdAt: T0 - 10 * 60_000, attempts: 0 }] });
  assert.equal(staleOf(), null, "a fresh queue marks nothing");
  writeSession({ briefQueue: [{ id: "b1", agentId: "a1", createdAt: T0 - 30 * 60_000, attempts: 0 }] });
  assert.equal(staleOf(), null, "a brief exactly 30 minutes old marks nothing");
  writeSession({ briefQueue: [{ id: "b1", agentId: "a1", createdAt: "nope", attempts: 0 }] });
  assert.equal(staleOf(), null, "a queue with no valid time marks nothing");
  writeSession({ briefQueue: [{ id: "b1", agentId: "a1", createdAt: old, attempts: 0 }], lastDeliveredAt: new Date(T0).toISOString() });
  assert.equal(staleOf(), null, "a recent delivery clears the marker");
});

test("live panel: day.merged comes from merge-queue.json dayMerged without reading events (#1342)", (t) => {
  const { dir, store, config, engine } = setup(t);
  const st = engine.state;
  const fresh = T0 - 3600_000;
  const stale = T0 - 27 * 3600_000;
  assert.deepEqual(livePanelState({ config, dir, store, now: T0 }).day.merged, [], "missing merge-queue.json gives []");
  st.doc("merge-queue").set({ v: 2, at: new Date(T0).toISOString(), snapshotAt: null, paused: null, prs: [], holds: [] });
  assert.deepEqual(livePanelState({ config, dir, store, now: T0 }).day.merged, [], "merge-queue.json without dayMerged gives []");
  st.doc("merge-queue").set({ v: 2, at: new Date(T0).toISOString(), snapshotAt: null, paused: null, prs: [], holds: [], dayMerged: [stale, fresh, Number.NaN, "bad"] });
  const p = livePanelState({ config, dir, store, now: T0 });
  assert.deepEqual(p.day.merged, [fresh], "only finite timestamps within LOCAL_DAY_MS are returned");
  assert.equal("dayMerged" in (p.mergeQueue ?? {}), false, "dayMerged stays internal to merge-queue.json");
});

test("live panel: mergeQueue carries the merged tail and the filtered prs of queueView, without dayMerged or recentMerged (#1882)", (t) => {
  const { dir, store, config, engine } = setup(t);
  const merged = (pr, at) => ({ pr, issue: null, title: `PR ${pr}`, sha: "d".repeat(40), at: new Date(at).toISOString() });
  engine.state.doc("merge-queue").set({
    v: 2, at: new Date(T0).toISOString(), snapshotAt: null, paused: null, holds: [],
    prs: [{ pr: 30, stage: "next" }, { pr: 28, stage: "merging" }],
    dayMerged: [T0 - 1000],
    recentMerged: [merged(28, T0 - 60_000), merged(27, T0 - 40 * 60_000), merged(26, T0 - 50 * 60_000)],
  });
  const live = livePanelState({ config, dir, store, now: T0 }).mergeQueue;
  assert.deepEqual(live.merged.map((m) => m.pr), [28, 27], "the 2 newest merges, newest first");
  assert.deepEqual(live.prs.map((e) => e.pr), [30], "a PR merged in the last 15 minutes leaves prs");
  assert.equal("recentMerged" in live, false);
  assert.equal("dayMerged" in live, false);
  const full = { ...queueView(engine.state, T0) };
  delete full.dayMerged;
  assert.deepEqual(JSON.parse(JSON.stringify(live)), JSON.parse(JSON.stringify(full)), "the live view is queueView without dayMerged");
  assert.deepEqual(livePanelState({ config, dir, store, now: T0 }).mergeQueue, liveInboxPart({ config, dir, store, now: T0 }).mergeQueue, "the inbox part carries the same view");
});

test("live panel and merge-queue read: no run archive, no ended-run day folder and no event log is opened (#1558)", (t) => {
  const { dir, store, config, engine } = setup(t);
  startedRun(dir, "live1", T0 - 1000, "running");
  const old = T0 - 5 * 86_400_000;
  for (let i = 0; i < 20; i++) {
    const id = `old${i}`;
    createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 100 + i, run: id }, old), old);
    transition(dir, id, "starting", {}, old);
    transition(dir, id, "cancelled", { routed: { next: "none" } }, old);
  }
  for (let i = 0; i < 200; i++) appendEvent(dir, { kind: "merged", pr: 1000 + i, issue: 1, sha: "a".repeat(40) }, T0 - i * 3_600_000);
  engine.state.doc("merge-queue").set({ v: 2, at: new Date(T0).toISOString(), snapshotAt: null, paused: null, prs: [], holds: [], recentMerged: [] });
  const opened = [];
  for (const name of ["readFileSync", "openSync", "readdirSync", "statSync"]) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => {
      opened.push(String(args[0]));
      return real.apply(fs, args);
    });
  }
  livePanelState({ config, dir, store, now: T0 });
  readQueueView(dir, T0);
  assert.ok(opened.some((p) => p.endsWith("merge-queue.json")), "the spy sees the record read");
  const forbidden = opened.filter((p) => !p.endsWith("live1.json") && /[\\/](events|archive)[\\/]|events\.jsonl|[\\/]runs[\\/]\d{4}-\d\d-\d\d/.test(p));
  assert.deepEqual(forbidden, []);
});

test("live panel in autopilot: supervisorInbox is populated without reading event logs, run archives, ended-run day folders, or usage files (#1910)", (t) => {
  const { dir, store, config, engine } = setup(t);
  startedRun(dir, "live1", T0 - 1000, "running");
  const old = T0 - 5 * 86_400_000;
  createRun(dir, newRun({ repo: "acme/widgets", role: "implementer", issue: 200, run: "old200" }, old), old);
  transition(dir, "old200", "starting", {}, old);
  transition(dir, "old200", "cancelled", { routed: { next: "none" } }, old);
  appendEvent(dir, { kind: "merged", pr: 999, issue: 1, sha: "a".repeat(40) }, T0 - 3_600_000);
  writeJson(path.join(dir, "usage.json"), { v: 1, at: new Date(T0).toISOString(), providers: {} });
  writeJson(path.join(dir, "usage-history.json"), { v: 1, providers: {} });
  setMode(dir, "autopilot", { by: "alice", now: T0 });
  engine.state.doc("supervisor").set({
    outcomes: { "p:live1:perm1": { kind: "permission", state: "handled", run: "live1", request: "perm1", title: "npm test", summary: "Allowed once", note: "safe", at: new Date(T0 - 10_000).toISOString() } },
  });

  const opened = [];
  for (const name of ["readFileSync", "openSync", "readdirSync", "statSync"]) {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => {
      opened.push(String(args[0]));
      return real.apply(fs, args);
    });
  }
  const inbox = liveInboxPart({ config, dir, store, now: T0 });
  assert.equal(inbox.supervisorMode, "autopilot");
  assert.equal(inbox.supervisorInbox?.handled.length, 1);
  assert.equal(inbox.supervisorInbox?.handled[0].key, "p:live1:perm1");
  const forbiddenInbox = opened.filter((p) => !p.endsWith("live1.json") && (/[\\/](events|archive)[\\/]|events\.jsonl|[\\/]runs[\\/]\d{4}-\d\d-\d\d/.test(p) || /usage(-history)?\.json$/.test(p)));
  assert.deepEqual(forbiddenInbox, []);

  opened.length = 0;
  const panel = livePanelState({ config, dir, store, now: T0 });
  assert.deepEqual(panel.supervisorInbox, inbox.supervisorInbox);
  const forbiddenPanel = opened.filter((p) => !p.endsWith("live1.json") && /[\\/](events|archive)[\\/]|events\.jsonl|[\\/]runs[\\/]\d{4}-\d\d-\d\d/.test(p));
  assert.deepEqual(forbiddenPanel, []);

  setMode(dir, "copilot", { by: "alice", now: T0 + 1 });
  assert.equal(liveInboxPart({ config, dir, store, now: T0 + 1 }).supervisorInbox, null);
  setMode(dir, "idle", { by: "alice", now: T0 + 2 });
  assert.equal(liveInboxPart({ config, dir, store, now: T0 + 2 }).supervisorInbox, null);
});

test("the inbox part and the live panel carry the follow-up rows without question and hints, and the schemas accept a panel without them (#2146 AC-3)", async (t) => {
  const { addFollowUp, markFollowUpSeen, recordFollowUpReport } = await import("../workflow/lib/engine/follow-ups.mjs");
  const { liveInboxSchema } = await import("../shared/panel.ts");
  const { input, engine } = partsFixture(t);
  assert.deepEqual(liveInboxPart(input).followUps, [], "no record gives an empty list");
  addFollowUp(engine.state, { title: "Does #12 land?", question: "private question", hints: ["private hint"], subject: "12", schedule: { time: "22:00", days: "mon,thu" } }, { now: T0 });
  recordFollowUpReport(engine.state, "fu-1", { status: "needs-attention", summary: "CI is red", changes: ["a"], action: "fix it" }, { run: "r1", now: T0 });
  markFollowUpSeen(engine.state, "fu-1", { now: T0 + 1000 });
  const rows = liveInboxPart(input).followUps;
  assert.deepEqual(livePanelState(input).followUps, rows);
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]), ["id", "title", "subject", "schedule", "scheduleOn", "nextReportAt", "lastSkip", "seenAt", "reports"]);
  assert.deepEqual([rows[0].id, rows[0].subject, rows[0].schedule, rows[0].scheduleOn, rows[0].seenAt], ["fu-1", 12, { time: "22:00", days: ["mon", "thu"] }, true, new Date(T0 + 1000).toISOString()]);
  assert.equal(rows[0].reports[0].status, "needs-attention");
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  const inbox = JSON.parse(JSON.stringify(liveInboxPart(input)));
  assert.doesNotThrow(() => liveInboxSchema.parse(inbox));
  const { followUps, ...old } = inbox;
  assert.ok(followUps);
  assert.doesNotThrow(() => liveInboxSchema.parse(old), "a panel from an older engine has no followUps");
  const whole = JSON.parse(JSON.stringify(livePanelState(input)));
  delete whole.followUps;
  assert.doesNotThrow(() => panelSchema.parse(whole));
});

test("a stored record without lastSkip or seenAt reads both as null, and both panel schemas accept it (#2146)", async (t) => {
  const { liveInboxSchema } = await import("../shared/panel.ts");
  const { input, engine } = partsFixture(t);
  // The shape before lastSkip and seenAt: JSON drops an absent field.
  engine.state.doc("follow-ups").set({ v: 1, seq: 1, followUps: [{ id: "fu-1", title: "old", question: "q", subject: null, hints: [], schedule: null, scheduleOn: false, until: null, createdBy: null, createdAt: new Date(T0).toISOString(), lastReportAt: null, nextReportAt: null, reports: [] }] });
  const [row] = liveInboxPart(input).followUps;
  assert.deepEqual([row.lastSkip, row.seenAt], [null, null]);
  assert.doesNotThrow(() => liveInboxSchema.parse(JSON.parse(JSON.stringify(liveInboxPart(input)))));
  assert.doesNotThrow(() => panelSchema.parse(JSON.parse(JSON.stringify(livePanelState(input)))));
});

test("both panel builders pass the quiet provider and the schema accepts a record without it (#2543)", (t) => {
  const { dir, store, config, engine } = setup(t);
  const until = new Date(T0 + 3600_000).toISOString();
  engine.state.doc("supervisor").update(() => ({ quiet: { since: T0, until, reason: "exhausted", provider: "claude" } }));
  assert.equal(panelState({ config, dir, store, now: T0 }).supervisor?.quiet?.provider, "claude");
  assert.equal(livePanelState({ config, dir, store, now: T0 }).supervisor?.quiet?.provider, "claude");
  engine.state.doc("supervisor").update(() => ({ quiet: { since: T0, until, reason: "exhausted" } }));
  const oldFull = panelState({ config, dir, store, now: T0 });
  assert.equal(oldFull.supervisor?.quiet?.provider ?? null, null, "an old panel has no provider field");
  assert.doesNotThrow(() => panelSchema.parse(JSON.parse(JSON.stringify(oldFull))));
  assert.doesNotThrow(() => panelSchema.parse(JSON.parse(JSON.stringify(livePanelState({ config, dir, store, now: T0 })))));
});

test("panel: a recovery probe on the only allowed provider gives status kind probe, not threshold (#2690)", (t) => {
  const { dir, store, config, start } = setup(t);
  const status = () => panelState({ config, dir, store, now: T0 }).providers.find((x) => x.name === "codebuddy").status;
  assert.equal(status().available, true, "the provider is open without a probe");
  const run = start({ issue: 7, role: "implementer" });
  updateRun(dir, run.run, { quotaProbe: "codebuddy" }, T0);
  const held = status();
  assert.deepEqual([held.available, held.kind, held.detail], [false, "probe", "waiting for the quota recovery probe"]);
  assert.deepEqual(held.probe, { provider: "codebuddy", run: run.run, issue: 7, role: "implementer", awaiting: null, usage: "unknown" });
  assert.doesNotThrow(() => panelSchema.parse(JSON.parse(JSON.stringify(panelState({ config, dir, store, now: T0 })))));
  // The fact clears on the next snapshot after the probe ends.
  updateRun(dir, run.run, { quotaProbe: null }, T0);
  assert.deepEqual([status().available, status().kind, status().probe], [true, null, undefined], "the probe fact is gone");
});

test("panel: a real threshold block keeps kind threshold, and mixed providers keep their own kind (#2690)", (t) => {
  const { dir, store, config, start } = setup(t);
  const cfg = { ...config, quota: { ...config.quota, enabled: true, pausePercent: 90 }, dispatch: { ...config.dispatch, provider: "codebuddy", providers: ["codebuddy", "claude"], roles: {} } };
  const resetsAt = new Date(T0 + 3600_000).toISOString();
  writeJson(path.join(dir, "usage.json"), { v: 1, at: new Date(T0).toISOString(), providers: { "codebuddy-code": { status: "ok", fetchedAt: new Date(T0).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt }], error: null } } });
  const of = (name) => panelState({ config: cfg, dir, store, now: T0 }).providers.find((x) => x.name === name)?.status;
  assert.equal(of("codebuddy").kind, "threshold", "a real threshold block");
  assert.equal(of("codebuddy").probe, undefined);
  // A probe holds codebuddy, which wins over the threshold (the legacy order); claude has no block.
  const run = start({ issue: 8, role: "implementer" });
  updateRun(dir, run.run, { quotaProbe: "codebuddy" }, T0);
  assert.equal(of("codebuddy").kind, "probe");
  assert.notEqual(of("claude")?.kind, "probe", "another provider is not held by this probe");
});

test("panel: the supervisor quiet block adds cause probe when a probe holds every candidate (#2690)", (t) => {
  const { dir, store, config, engine, start } = setup(t);
  const until = new Date(T0 + 3600_000).toISOString();
  const quiet = () => panelState({ config, dir, store, now: T0 }).supervisor?.quiet;
  engine.state.doc("supervisor").update(() => ({ quiet: { since: T0, until, reason: "exhausted", provider: "codebuddy" } }));
  assert.equal(quiet().cause, undefined, "no probe: the block keeps its shape");
  const run = start({ issue: 9, role: "implementer" });
  updateRun(dir, run.run, { quotaProbe: "codebuddy" }, T0);
  const probe = quiet();
  assert.equal(probe.cause, "probe");
  assert.equal(probe.probe.run, run.run);
  assert.equal(livePanelState({ config, dir, store, now: T0 }).supervisor.quiet.cause, "probe", "the live builder agrees");
  engine.state.doc("supervisor").update(() => ({ quiet: { since: T0, until, reason: "paused", provider: "codebuddy" } }));
  assert.equal(quiet().cause, undefined, "a pause is not a probe");
  assert.doesNotThrow(() => panelSchema.parse(JSON.parse(JSON.stringify(panelState({ config, dir, store, now: T0 })))));
});

test("the Quiet row renders through quietRow and keeps no dead engine.quiet key (#2543)", () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const row = fs.readFileSync(path.join(root, "client/EnginePanel.tsx"), "utf8");
  assert.ok(row.includes("quietRow(quiet, t, timeZone)"), "the row renders through the quietRow helper; the JSX wiring itself has no unit test");
  assert.ok(!row.includes("label: quiet.reason"), "the row never renders the raw reason word");
  const en = fs.readFileSync(path.join(root, "client/i18n/catalogs/en.ts"), "utf8");
  const zh = fs.readFileSync(path.join(root, "client/i18n/zh-CN/apm.ts"), "utf8");
  assert.ok(!/"engine\.quiet":/.test(en) && !/"engine\.quiet":/.test(zh), "no dead engine.quiet key stays in either catalog");
});
