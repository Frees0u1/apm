// Machine-level decision classifier, deduplication, state aggregation, feed, and cross-repo machine RPCs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { aggregateMachineState, isMachineDecision, isMachinePreflight, machineBadgeCount, machineDecisionKey } from "../shared/machine.mjs";
import { machineFeedSchema } from "../shared/machine-rpc.ts";
import { decisionSchema, type Decision, type ProviderBlock, type RuntimeEntry } from "../shared/panel.ts";
import { createMachine, type MachineDeps, type MachinePanelRead } from "../server/machine.ts";
import { parseSettings } from "../server/settings.mjs";

const AT = "2026-12-30T10:00:00.000Z";
const AT_LATER = "2026-12-30T10:05:00.000Z";
const NOW = Date.parse(AT);

function makeDecision(over: Partial<Decision> & { id: string }): Decision {
  return decisionSchema.parse({
    kind: "ask",
    question: "Question?",
    options: [{ id: "ok", label: "OK", effect: "does ok" }],
    ref: null,
    run: null,
    at: AT,
    ...over,
  });
}

function makePause(provider: string, over: Partial<RuntimeEntry> = {}): RuntimeEntry {
  return {
    id: `pause:${provider}`,
    kind: "pause",
    provider,
    by: "alice",
    at: AT,
    ...over,
  };
}

function makeProvider(name: string, over: Partial<ProviderBlock> = {}): ProviderBlock {
  return {
    name,
    allowed: true,
    running: [],
    pause: null,
    quota: {
      error: null,
      windows: [{ id: "w1", name: "5h", usedPercent: 40, resetsAt: "2026-12-30T15:00:00.000Z", history: [{ at: NOW - 60_000, usedPercent: 39 }, { at: NOW, usedPercent: 40 }] }],
    },
    status: { available: true, kind: null, detail: "ok", pausePercent: 90, resetsAt: null },
    ...over,
  };
}

function tempConfigHome(t: test.TestContext, files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-machine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return { ...process.env, APM_CONFIG_HOME: dir };
}

function makeDeps(over: Partial<MachineDeps> = {}): MachineDeps {
  return {
    repos: async () => [],
    checkoutOf: async () => null,
    host: () => null,
    readStatus: async () => ({ checkout: null, panel: null, error: null }),
    readInbox: async () => ({ checkout: null, panel: null, error: null }),
    decide: async () => ({ ok: true, message: "answered" }),
    pause: async () => ({ ok: true, message: "paused" }),
    cli: async () => "ok",
    login: async () => "alice",
    changed: () => {},
    nudge: () => {},
    hostname: () => "test-host.local",
    pluginVersion: "0.7.5",
    onDiskPluginVersion: () => "0.7.5",
    cliVersion: async () => "0.7.5",
    now: () => NOW,
    setTimer: () => 1,
    clearTimer: () => {},
    ...over,
  };
}

test("isMachineDecision classifies provider, host, machine, legacy quota/host-fault, and repository targets", () => {
  assert.equal(isMachineDecision({ kind: "quota", target: "provider-claude", ref: null }), true);
  assert.equal(isMachineDecision({ kind: "host-fault", target: "host", ref: null }), true);
  assert.equal(isMachineDecision({ kind: "custom", target: "machine", ref: null }), true);
  assert.equal(isMachineDecision({ kind: "custom", target: "machine:disk", ref: null }), true);

  // Legacy fallback: older engine builds omitted target or emitted target: "repo" on host-fault.
  assert.equal(isMachineDecision({ kind: "quota", ref: null }), true);
  assert.equal(isMachineDecision({ kind: "host-fault", ref: null }), true);
  assert.equal(isMachineDecision({ kind: "host-fault", target: "repo", ref: null }), true);

  // Repository-scoped targets and work references return false.
  assert.equal(isMachineDecision({ kind: "quota", target: "repo", ref: null }), false);
  assert.equal(isMachineDecision({ kind: "quota", ref: { issue: 42, pr: null } }), false);
  assert.equal(isMachineDecision({ kind: "host-fault", target: "repo", ref: { issue: null, pr: 9 } }), false);
  assert.equal(isMachineDecision({ kind: "stalled", target: "issue-12", ref: { issue: 12, pr: null } }), false);
  assert.equal(isMachineDecision({ kind: "ask", target: "pr-7", ref: { issue: null, pr: 7 } }), false);
  assert.equal(isMachineDecision({ kind: "quota-handoff", target: "run-r1", ref: { issue: 5, pr: null } }), false);
  assert.equal(isMachineDecision(null), false);
});

test("machineDecisionKey collapses identical quota cards and host-fault cards across repositories", () => {
  const q1 = makeDecision({ id: "d-1", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude" });
  const q2 = makeDecision({ id: "d-9", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude" });
  const qLegacy = makeDecision({
    id: "d-3",
    kind: "quota",
    question: "claude is at Weekly 98% of its weekly quota, reset 2026-12-31T00:00:00Z. Pause it until the reset?",
    questionMsg: { key: "kit.decision.quota.questionUntil", vars: { provider: "claude", quota: "Weekly 98%", until: "2026-12-31T00:00:00Z" } },
  });
  const qOther = makeDecision({ id: "d-4", kind: "quota", key: "quota:codex@2026-12-31T00:00:00Z", target: "provider-codex" });

  assert.equal(machineDecisionKey(q1), "quota:claude@2026-12-31T00:00:00Z");
  assert.equal(machineDecisionKey(q1), machineDecisionKey(q2));
  assert.equal(machineDecisionKey(q1), machineDecisionKey(qLegacy));
  assert.notEqual(machineDecisionKey(q1), machineDecisionKey(qOther));

  // Host-fault cards with different @<since> timestamps collapse by cause.
  const hf1 = makeDecision({ id: "d-10", kind: "host-fault", key: "host-fault:paseo-transport@2026-12-30T10:00:00Z", target: "host", title: "Paseo connection" });
  const hf2 = makeDecision({ id: "d-20", kind: "host-fault", key: "host-fault:paseo-transport@2026-12-30T10:02:00Z", target: "host", title: "Paseo connection" });
  const hfLegacy = makeDecision({ id: "d-30", kind: "host-fault", target: "repo", title: "Paseo connection" });
  assert.equal(machineDecisionKey(hf1), "host-fault:paseo-transport");
  assert.equal(machineDecisionKey(hf1), machineDecisionKey(hf2));
  assert.equal(machineDecisionKey(hf1), machineDecisionKey(hfLegacy));

  // Generic machine-scoped cards with the same key but different targets stay distinct.
  const g1 = makeDecision({ id: "d-40", kind: "custom", key: "alert:disk", target: "host-a" });
  const g2 = makeDecision({ id: "d-41", kind: "custom", key: "alert:disk", target: "host-b" });
  const gPrefixed = makeDecision({ id: "d-42", kind: "custom", key: "host-a:alert:disk", target: "host-a" });
  assert.equal(machineDecisionKey(g1), "host-a:alert:disk");
  assert.equal(machineDecisionKey(g2), "host-b:alert:disk");
  assert.notEqual(machineDecisionKey(g1), machineDecisionKey(g2));
  assert.equal(machineDecisionKey(gPrefixed), "host-a:alert:disk");
});

test("aggregateMachineState deduplicates decisions, health, stale ticks, version drift, and computes machineBadgeCount", () => {
  const quotaA = makeDecision({ id: "d-1", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude", at: AT });
  const quotaB = makeDecision({ id: "d-7", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude", at: AT_LATER });
  const hfA = makeDecision({ id: "d-2", kind: "host-fault", key: "host-fault:paseo-transport@2026-12-30T10:00:00Z", target: "host", at: AT });
  const hfB = makeDecision({ id: "d-8", kind: "host-fault", key: "host-fault:paseo-transport@2026-12-30T10:01:00Z", target: "host", at: AT_LATER });
  const repoAsk = makeDecision({ id: "d-3", kind: "ask", key: "ask:r1", target: "issue-5", ref: { issue: 5, pr: null } });

  const state = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.4", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default", "fast"], legacy: false },
    repos: [
      {
        repo: "acme/one",
        host: { checkout: "/src/one", running: true, lastTick: NOW, error: null },
        panel: {
          stale: true,
          alerts: [{ kind: "stale", text: "no tick for 3 intervals" }],
          hostThrottle: { at: AT, cpuPercent: 92, limit: 85, left: 0, reason: "CPU high" },
          hostFseventsd: { at: AT, rssMB: 1200, limitMB: 1024 },
          preflight: { at: AT, failed: [{ id: "skills.claude", level: "warn", detail: "skills drift", fix: "apm-flow skills install" }] },
          profile: { name: "default", overrides: 1 },
          providers: [makeProvider("claude")],
          runtime: [],
        },
        decisions: [quotaA, hfA, repoAsk],
        error: null,
      },
      {
        repo: "acme/two",
        host: { checkout: "/src/two", running: false, lastTick: NOW - 60_000, error: null },
        panel: {
          stale: true,
          alerts: [{ kind: "stale", text: "no tick for 3 intervals" }],
          hostFseventsd: { at: AT_LATER, rssMB: 1400, limitMB: 1024 },
          preflight: { at: AT_LATER, failed: [{ id: "skills.claude", level: "fail", detail: "skills drift fail", fix: "apm-flow skills install" }] },
          profile: { name: "fast", overrides: 0 },
          providers: [makeProvider("claude")],
          runtime: [],
        },
        decisions: [quotaB, hfB],
        error: null,
      },
    ],
  });

  assert.equal(state.versions.pluginDrift, true);
  assert.equal(state.decisions.length, 2, "identical quota and host-fault decisions collapse; repo ask is excluded");
  assert.deepEqual(state.decisions.map((d) => d.key).sort(), ["host-fault:paseo-transport", "quota:claude@2026-12-31T00:00:00Z"]);
  assert.deepEqual(state.decisions.find((d) => d.key === "quota:claude@2026-12-31T00:00:00Z")?.repos, [
    { repo: "acme/one", id: "d-1" },
    { repo: "acme/two", id: "d-7" },
  ]);

  // Stale ticks are aggregated into one health item with both repos.
  assert.deepEqual(state.health.staleRepos, ["acme/one", "acme/two"]);
  assert.equal(state.engines.summary.stale, 2);
  const staleItem = state.health.items.find((i) => i.kind === "stale-ticks");
  assert.ok(staleItem && staleItem.actionable);
  assert.deepEqual(staleItem.repos, ["acme/one", "acme/two"]);

  // Newer hostFseventsd wins; preflight deduplicates and promotes severity.
  assert.equal(state.health.hostFseventsd?.rssMB, 1400);
  assert.equal(state.health.preflight.length, 1);
  assert.equal(state.health.preflight[0].level, "fail");
  assert.deepEqual(state.health.preflight[0].repos, ["acme/one", "acme/two"]);

  // Actionable health items: plugin-drift, host-fseventsd, stale-ticks, preflight:skills.claude (host-throttle is non-actionable).
  assert.equal(state.health.items.filter((i) => i.actionable).length, 4);
  assert.equal(state.badgeCount, 6);
  assert.equal(machineBadgeCount(state), 6);
});

test("createMachine.read works with zero configured repositories", async (t) => {
  const env = tempConfigHome(t, {
    "settings.yml": "profiles:\n  default: work\n",
    "profiles/work.yml": "providers: {}\n",
    "profiles/home.yml": "providers: {}\n",
  });
  const machine = createMachine(makeDeps({
    env,
    repos: async () => [],
    hostname: () => "zero-repo-box.local",
    pluginVersion: "0.7.5",
    onDiskPluginVersion: () => "0.7.6",
    cliVersion: async () => "0.7.5",
  }));
  const feed = await machine.read();
  assert.equal(feed.hostname, "zero-repo-box.local");
  assert.equal(feed.versions.pluginRunning, "0.7.5");
  assert.equal(feed.versions.pluginOnDisk, "0.7.6");
  assert.equal(feed.versions.cli, "0.7.5");
  assert.equal(feed.versions.pluginDrift, true);
  assert.equal(feed.profile.default, "work");
  assert.deepEqual(feed.profile.profiles, ["home", "work"]);
  assert.equal(feed.profile.legacy, false);
  assert.equal(feed.engines.summary.total, 0);
  assert.deepEqual(feed.decisions, []);
  assert.deepEqual(feed.providers, []);
  assert.equal(feed.badgeCount, 1, "version drift counts as 1 actionable health item");
});

test("createMachine.decisionOf returns the first matching decision and every repository that holds it, and skips an unreadable inbox", async () => {
  const q1 = makeDecision({ id: "d-1", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude" });
  const q2 = makeDecision({ id: "d-5", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude" });
  const inboxes: Record<string, MachinePanelRead> = {
    "acme/one": { checkout: null, panel: null, error: "boom" },
    "acme/two": { checkout: "/src/two", panel: { decisions: [q1] }, error: null },
    "acme/three": { checkout: "/src/three", panel: { decisions: [q2] }, error: null },
  };
  const machine = createMachine(makeDeps({
    repos: async () => ["acme/one", "acme/two", "acme/three", "acme/four"],
    readInbox: async (repo) => { if (repo === "acme/four") throw new Error("down"); return inboxes[repo]; },
  }));
  const held = await machine.decisionOf("quota:claude@2026-12-31T00:00:00Z");
  assert.equal(held?.decision.id, "d-1");
  assert.deepEqual(held?.repos, [{ repo: "acme/two", id: "d-1" }, { repo: "acme/three", id: "d-5" }]);
  // A key that no inbox holds, while an inbox failed, is not "closed": the failure is reported.
  await assert.rejects(() => machine.decisionOf("quota:codex@2026-12-31T00:00:00Z"), /acme\/one: boom/);
});

test("createMachine.decisionOf throws the read error when no match is found and an inbox failed, and returns null when every read worked", async () => {
  const failing = createMachine(makeDeps({
    repos: async () => ["acme/one"],
    readInbox: async () => ({ checkout: null, panel: null, error: "boom" }),
  }));
  await assert.rejects(() => failing.decisionOf("quota:claude@no-reset"), /acme\/one: boom/);
  const throwing = createMachine(makeDeps({
    repos: async () => ["acme/one"],
    readInbox: async () => { throw new Error("down"); },
  }));
  await assert.rejects(() => throwing.decisionOf("quota:claude@no-reset"), /acme\/one: down/);
  const empty = createMachine(makeDeps({
    repos: async () => ["acme/one"],
    readInbox: async () => ({ checkout: null, panel: { decisions: [] }, error: null }),
  }));
  assert.equal(await empty.decisionOf("quota:claude@no-reset"), null);
});

test("createMachine.decide settles matching machine decisions across all repos and pauses provider on quota pause", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const decided: { repo: string; id: string; option: string }[] = [];
  const paused: { repo: string; provider?: string; pause: boolean }[] = [];
  const q1 = makeDecision({ id: "d-1", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude" });
  const q2 = makeDecision({ id: "d-5", kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude" });

  const inboxes: Record<string, MachinePanelRead> = {
    "acme/one": { checkout: "/src/one", panel: { decisions: [q1] }, error: null },
    "acme/two": { checkout: "/src/two", panel: { decisions: [q2] }, error: null },
    "acme/three": { checkout: "/src/three", panel: { decisions: [] }, error: null },
  };
  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one", "acme/two", "acme/three"],
    checkoutOf: async (repo) => `/src/${repo.split("/")[1]}`,
    readInbox: async (repo) => inboxes[repo],
    decide: async (repo, id, option) => {
      if (repo === "acme/two") throw new Error("repo two locked");
      decided.push({ repo, id, option });
      return { ok: true, message: "ok" };
    },
    pause: async (repo, opts) => {
      paused.push({ repo, provider: opts.provider, pause: opts.pause });
      return { ok: true, message: "paused" };
    },
  }));

  const res = await machine.decide({ key: "quota:claude@2026-12-31T00:00:00Z", option: "pause" });
  assert.equal(res.matched, true);
  assert.deepEqual(res.settled, [{ repo: "acme/one", id: "d-1" }]);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].repo, "acme/two");
  assert.deepEqual(res.paused, ["acme/one", "acme/two", "acme/three"], "quota pause pauses provider across all repos with a checkout");
  assert.deepEqual(paused.map((p) => `${p.repo}:${p.provider}:${p.pause}`), [
    "acme/one:claude:true",
    "acme/two:claude:true",
    "acme/three:claude:true",
  ]);

  // A quota-like key matching no open card reports matched: false and pauses no provider.
  paused.length = 0;
  const noMatch = await machine.decide({ key: "quota:codex@2026-12-31T00:00:00Z", option: "pause" });
  assert.equal(noMatch.matched, false);
  assert.deepEqual(noMatch.settled, []);
  assert.equal(noMatch.paused, undefined);
  assert.equal(paused.length, 0);
});

test("createMachine.pause pauses and resumes across configured repos and skips repos without a checkout", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const calls: string[] = [];
  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one", "acme/two", "acme/three"],
    checkoutOf: async (repo) => (repo === "acme/two" ? null : `/src/${repo.split("/")[1]}`),
    pause: async (repo, opts) => {
      calls.push(`${repo}:${opts.provider}:${opts.pause}`);
      return { ok: true, message: "ok" };
    },
  }));
  const res = await machine.pause({ provider: "codex", pause: true });
  assert.deepEqual(res.applied, ["acme/one", "acme/three"]);
  assert.deepEqual(res.skipped, ["acme/two"]);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(calls, ["acme/one:codex:true", "acme/three:codex:true"]);
});

test("createMachine.pause Off pauses with no expiry, no auto resume and never --now (#2663)", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const calls: unknown[] = [];
  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one", "acme/two"],
    checkoutOf: async (repo) => (repo === "acme/two" ? null : "/src/one"),
    pause: async (repo, opts) => { calls.push([repo, opts]); return { ok: true, message: "ok" }; },
  }));
  const res = await machine.pause({ provider: "codex", pause: true, mode: "off", now: true, noNew: true });
  assert.deepEqual(res.applied, ["acme/one"]);
  assert.deepEqual(res.skipped, ["acme/two"]);
  assert.deepEqual(calls, [["acme/one", { provider: "codex", pause: true, autoResumeOnQuota: false }]]);
});

test("createMachine.pause Auto removes only a person's active pauses on the provider, in every repository with a checkout (#2663)", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const at = "2026-12-19T09:00:00Z";
  const runtime = [
    { id: "manual", kind: "pause", provider: "codex", by: "ann", at },
    { id: "timed", kind: "pause", provider: "codex", by: "ann", at, until: "2026-12-20T09:00:00Z" },
    { id: "quota", kind: "pause", provider: "codex", by: "engine", reason: "quota: 5h 95%", at },
    { id: "expired", kind: "pause", provider: "codex", by: "ann", at, expired: true },
    { id: "other", kind: "pause", provider: "claude", by: "ann", at },
    { id: "pool", kind: "pause", provider: "codex:fast", by: "ann", at },
  ];
  const released: string[] = [];
  let paused = 0;
  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one", "acme/two", "acme/three"],
    checkoutOf: async (repo) => (repo === "acme/three" ? null : `/src/${repo}`),
    readRuntime: async () => ({ checkout: "/src", panel: { runtime } as never, error: null }),
    release: async (repo, id) => { released.push(`${repo}:${id}`); },
    pause: async () => { paused++; return { ok: true, message: "ok" }; },
  }));
  const res = await machine.pause({ provider: "codex", pause: false, mode: "auto" });
  assert.deepEqual(res.applied, ["acme/one", "acme/two"]);
  assert.deepEqual(res.skipped, ["acme/three"]);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(released, ["acme/one:manual", "acme/one:timed", "acme/two:manual", "acme/two:timed"]);
  assert.equal(paused, 0, "Auto never calls resume, which would delete the quota pause and fail over pausePercent");
});

test("createMachine.pause Auto treats an entry that expired meanwhile as cleared, and reports a real release error (#2663)", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const runtime = [{ id: "timed", kind: "pause", provider: "codex", by: "ann", at: "" }];
  const failWith = (message: string) => createMachine(makeDeps({
    env,
    repos: async () => ["acme/one"],
    checkoutOf: async () => "/src/one",
    readRuntime: async () => ({ checkout: "/src", panel: { runtime } as never, error: null }),
    release: async () => { throw new Error(message); },
  }));
  const gone = await failWith("no runtime entry timed").pause({ provider: "codex", pause: false, mode: "auto" });
  assert.deepEqual(gone.applied, ["acme/one"]);
  assert.deepEqual(gone.errors, []);
  const locked = await failWith("state lock is held").pause({ provider: "codex", pause: false, mode: "auto" });
  assert.deepEqual(locked.applied, []);
  assert.deepEqual(locked.errors, [{ repo: "acme/one", error: "state lock is held" }]);
});

test("createMachine.pause Auto on a pool also lifts the base's person pause, and fails when the runtime store is unreadable (#2663)", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const at = "2026-12-19T09:00:00Z";
  const runtime = [
    { id: "pool", kind: "pause", provider: "agy:gemini", by: "ann", at },
    { id: "base", kind: "pause", provider: "agy", by: "ann", at },
    { id: "base-quota", kind: "pause", provider: "agy", by: "engine", reason: "quota: x", at },
    { id: "sibling", kind: "pause", provider: "agy:claude-gpt", by: "ann", at },
  ];
  const released: string[] = [];
  const make = (panel: object) => createMachine(makeDeps({
    env,
    repos: async () => ["acme/one"],
    checkoutOf: async () => "/src/one",
    readRuntime: async () => ({ checkout: "/src", panel: panel as never, error: null }),
    release: async (_repo, id) => { released.push(id); },
  }));
  const ok = await make({ runtime }).pause({ provider: "agy:gemini", pause: false, mode: "auto" });
  assert.deepEqual(ok.applied, ["acme/one"]);
  assert.deepEqual(released, ["pool", "base"]);
  released.length = 0;
  const bad = await make({ runtime: [], runtimeError: "cannot read the runtime store" }).pause({ provider: "agy:gemini", pause: false, mode: "auto" });
  assert.deepEqual(bad.applied, []);
  assert.deepEqual(bad.errors, [{ repo: "acme/one", error: "cannot read the runtime store" }]);
  assert.deepEqual(released, []);
});

test("createMachine.pause without a mode keeps the old pause contract (#2663)", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const calls: unknown[] = [];
  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one"],
    checkoutOf: async () => "/src/one",
    pause: async (_repo, opts) => { calls.push(opts); return { ok: true, message: "ok" }; },
  }));
  await machine.pause({ provider: "codex", pause: false, restartStopped: true });
  assert.deepEqual(calls, [{ provider: "codex", pause: false, restartStopped: true }]);
});

test("createMachine.profileUse handles zero checkouts, new machine layout, and legacy per-repo layout", async (t) => {
  // 1. Zero checkouts: updates settings.yml directly via server/settings.mjs.
  const envZero = tempConfigHome(t, {
    "settings.yml": "profiles:\n  default: work\n",
    "profiles/work.yml": "providers: {}\n",
    "profiles/home.yml": "providers: {}\n",
  });
  const mZero = createMachine(makeDeps({ env: envZero, repos: async () => [] }));
  await assert.rejects(mZero.profileUse({ name: "missing" }), /not found/);
  await assert.rejects(mZero.profileUse({ name: "../settings" }), /Invalid profile name/);
  const rZero = await mZero.profileUse({ name: "home" });
  assert.equal(rZero.ok, true);
  assert.equal((parseSettings(envZero).raw?.profiles as { default?: string })?.default, "home");

  // 2. New machine layout with checkouts: runs `profile use <name>` without `--repo` once.
  const cliCalls: { checkout: string; args: string[] }[] = [];
  const nudged: string[] = [];
  const mNew = createMachine(makeDeps({
    env: envZero,
    repos: async () => ["acme/one", "acme/two"],
    checkoutOf: async (repo) => `/src/${repo.split("/")[1]}`,
    cli: async (checkout, args) => {
      cliCalls.push({ checkout, args });
      return "switched to work";
    },
    nudge: (repo) => { if (repo) nudged.push(repo); },
  }));
  const rNew = await mNew.profileUse({ name: "work", drain: true });
  assert.deepEqual(rNew.applied, ["acme/one"]);
  assert.equal(cliCalls.length, 1);
  assert.deepEqual(cliCalls[0].args, ["profile", "use", "work", "--drain", "--by", "alice"]);
  assert.deepEqual(nudged, ["acme/one", "acme/two"]);

  // 2b. New machine layout: if the first checkout fails, falls back to the next checkout and records the failure.
  const fallbackCalls: string[] = [];
  const mFallback = createMachine(makeDeps({
    env: envZero,
    repos: async () => ["acme/one", "acme/two"],
    checkoutOf: async (repo) => `/src/${repo.split("/")[1]}`,
    cli: async (checkout) => {
      fallbackCalls.push(checkout);
      if (checkout === "/src/one") throw new Error("stale checkout CLI");
      return "switched to work";
    },
  }));
  const rFallback = await mFallback.profileUse({ name: "work" });
  assert.deepEqual(fallbackCalls, ["/src/one", "/src/two"]);
  assert.deepEqual(rFallback.applied, ["acme/two"]);
  assert.deepEqual(rFallback.errors, [{ repo: "acme/one", error: "stale checkout CLI" }]);

  // 3. Legacy layout (no settings.yml, no machine profiles dir): runs across every checkout.
  const envLegacy = tempConfigHome(t, {});
  const legacyCalls: string[] = [];
  const mLegacy = createMachine(makeDeps({
    env: envLegacy,
    repos: async () => ["acme/one", "acme/two"],
    checkoutOf: async (repo) => `/src/${repo.split("/")[1]}`,
    cli: async (checkout, args) => {
      legacyCalls.push(`${checkout}:${args.join(" ")}`);
      return "switched";
    },
  }));
  const rLegacy = await mLegacy.profileUse({ name: "default" });
  assert.deepEqual(rLegacy.applied, ["acme/one", "acme/two"]);
  assert.equal(legacyCalls.length, 2);
});

test("createMachine.quotaHistory resolves provider history without repo", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one", "acme/two"],
    readStatus: async (repo) => ({
      checkout: `/src/${repo}`,
      panel: { providers: repo === "acme/two" ? [makeProvider("claude")] : [] },
      error: null,
    }),
  }));
  const res = await machine.quotaHistory("claude");
  assert.equal(res.windows.length, 1);
  assert.equal(res.windows[0].name, "5h");
  assert.equal(res.windows[0].history.length, 2);
});

// Two repositories: acme/one knows claude and its pool claude:fast; acme/two knows only claude (docs/design.md 14.6).
function quotaMachine(t: test.TestContext, settings: string, over: Partial<MachineDeps> = {}) {
  const env = tempConfigHome(t, { "settings.yml": settings, "profiles/work.yml": "providers: {}\n" });
  const nudged: string[] = [];
  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one", "acme/two"],
    readStatus: async (repo) => ({
      checkout: `/src/${repo}`,
      panel: { providers: [makeProvider("claude", { targets: repo === "acme/one" ? ["claude", "claude:fast"] : ["claude"] })] },
      error: null,
    }),
    nudge: (repo) => { if (repo) nudged.push(repo); },
    ...over,
  }));
  const file = path.join(env.APM_CONFIG_HOME!, "settings.yml");
  return { machine, env, nudged, file };
}

test("createMachine.quotaSet writes only the changed values of the card key at the top level of settings.yml (#2681)", async (t) => {
  const settings = "profiles:\n  default: work\nquota:\n  providers:\n    codex:\n      pausePercent: 75\n";
  const { machine, env, nudged } = quotaMachine(t, settings);
  // A pool that only one registered repository knows is accepted, and only the pool key changes.
  const r = await machine.quotaSet({ provider: "claude:fast", pausePercent: 92 });
  assert.equal(r.ok, true);
  const raw = parseSettings(env).raw as { quota: { providers: Record<string, Record<string, number>> }; repos?: unknown };
  assert.deepEqual(raw.quota.providers, { codex: { pausePercent: 75 }, "claude:fast": { pausePercent: 92 } });
  assert.equal(raw.repos, undefined);
  assert.deepEqual(nudged, ["acme/one", "acme/two"]);
  // A base card writes the base key; the week value alone changes only that field.
  await machine.quotaSet({ provider: "claude", weeklyAskPercent: 95 });
  const next = parseSettings(env).raw as { quota: { providers: Record<string, Record<string, number>> } };
  assert.deepEqual(next.quota.providers, { codex: { pausePercent: 75 }, "claude:fast": { pausePercent: 92 }, claude: { weeklyAskPercent: 95 } });
});

test("createMachine.quotaSet refuses an unknown provider, a dotted name, a value outside 1 to 100 and the legacy layout, and writes nothing (#2681)", async (t) => {
  const settings = "profiles:\n  default: work\n";
  const { machine, file } = quotaMachine(t, settings);
  await assert.rejects(machine.quotaSet({ provider: "gemini", pausePercent: 80 }), /no registered repository knows the provider gemini/);
  await assert.rejects(machine.quotaSet({ provider: "claude.pausePercent", pausePercent: 80 }), /is not a provider name/);
  for (const v of [0, 101, 90.5]) await assert.rejects(machine.quotaSet({ provider: "claude", pausePercent: v }), /pausePercent must be a whole number from 1 to 100/);
  await assert.rejects(machine.quotaSet({ provider: "claude", weeklyAskPercent: -1 }), /weeklyAskPercent must be a whole number/);
  await assert.rejects(machine.quotaSet({ provider: "claude" }), /no value to change/);
  assert.equal(fs.readFileSync(file, "utf8"), settings);
  // Legacy per-repository layout: no settings.yml and no machine profiles.
  const legacyEnv = tempConfigHome(t, {});
  const legacy = createMachine(makeDeps({ env: legacyEnv, repos: async () => ["acme/one"], readStatus: async () => ({ checkout: "/src/one", panel: { providers: [makeProvider("claude")] }, error: null }) }));
  await assert.rejects(legacy.quotaSet({ provider: "claude", pausePercent: 80 }), /apm-flow migrate/);
  assert.equal(fs.existsSync(path.join(legacyEnv.APM_CONFIG_HOME!, "settings.yml")), false);
});

test("isMachinePreflight keeps machine checks and drops repository-only checks (#2634)", () => {
  assert.equal(isMachinePreflight("engine.version"), true);
  assert.equal(isMachinePreflight("paseo.version"), true);
  assert.equal(isMachinePreflight("hooks.paths"), true);
  assert.equal(isMachinePreflight("skills.claude"), true);
  assert.equal(isMachinePreflight("skills:codex"), false);
  assert.equal(isMachinePreflight("policies"), false);
  assert.equal(isMachinePreflight("engine"), false);
  assert.equal(isMachinePreflight("state.version"), false);
  assert.equal(isMachinePreflight("orphans"), false);
  assert.equal(isMachinePreflight("github.quota"), false);
  assert.equal(isMachinePreflight("preflight.identity"), false);
  assert.equal(isMachinePreflight(null), false);
  assert.equal(isMachinePreflight(""), false);
});

test("aggregateMachineState aggregates rate limit, deduplicates slow ticks, and carries fix commands (#2634)", () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const state = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.4", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [
      {
        repo: "acme/one",
        host: { checkout: "/src/one", running: true, lastTick: NOW, error: null },
        panel: {
          health: { rateLimit: { remaining: 10, limit: 50 }, rateLimitBackoff: { attempts: 1, until: future } },
          alerts: [{ kind: "slow-tick", text: "last tick took 41 s", msg: { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 30 } } }],
          preflight: {
            at: AT,
            failed: [
              { id: "engine.version", level: "error", detail: "engine drift", fix: "paseo plugin reload apm", command: "paseo plugin reload apm" },
              { id: "policies", level: "fail", detail: "repo policy", fix: "fix me" },
            ],
          },
          profile: { name: "default", overrides: 0 },
          providers: [],
          runtime: [],
        },
        decisions: [],
        error: null,
      },
      {
        repo: "acme/two",
        host: { checkout: "/src/two", running: true, lastTick: NOW, error: null },
        panel: {
          health: { rateLimit: { remaining: 40, limit: 50 } },
          alerts: [{ kind: "slow-tick", text: "last tick took 42 s" }],
          preflight: { at: AT, failed: [{ id: "skills.claude", level: "warn", detail: "skills drift", fix: "apm-flow skills install" }] },
          profile: { name: "default", overrides: 0 },
          providers: [],
          runtime: [],
        },
        decisions: [],
        error: null,
      },
    ],
  });
  assert.deepEqual(state.health.rateLimit, { remaining: 10, limit: 50 });
  assert.deepEqual(state.health.rateLimitBackoff, { attempts: 1, until: future });
  const slow = state.health.items.find((i) => i.kind === "slow-tick");
  assert.ok(slow, "one deduplicated slow-tick item");
  assert.equal(slow.actionable, false);
  assert.deepEqual(slow.repos, ["acme/one", "acme/two"]);
  assert.deepEqual(slow.msg, { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 30 } });
  const machineIds = state.health.preflight.map((p) => p.id).sort();
  assert.deepEqual(machineIds, ["engine.version", "skills.claude"]);
  const pluginDrift = state.health.items.find((i) => i.kind === "plugin-drift");
  assert.equal(pluginDrift?.command, "paseo plugin reload apm");
  const fseventsdNone = state.health.items.find((i) => i.kind === "host-fseventsd");
  assert.equal(fseventsdNone, undefined);
  const preflightEngine = state.health.items.find((i) => i.id === "preflight:engine.version");
  assert.equal(preflightEngine?.command, "paseo plugin reload apm");
});

test("mergePreflightCheck carries the error fix and command when a later repo upgrades the level", () => {
  const repo = (level: string, fix: string | null, command: string | null) => ({
    repo: level === "error" ? "acme/blocked" : "acme/updating",
    host: { checkout: "/src/x", running: true, lastTick: NOW, error: null },
    panel: {
      health: {},
      preflight: { at: AT, failed: [{ id: "engine.version", level, detail: `${level} detail`, fix, command }] },
      profile: { name: "default", overrides: 0 },
      providers: [],
      runtime: [],
    },
    decisions: [],
    error: null,
  });
  const warnFirst = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [repo("warn", "wait for the hot update to finish", null), repo("error", "align text", "paseo plugin reload apm")],
  });
  const merged = warnFirst.health.items.find((i) => i.id === "preflight:engine.version");
  assert.equal(merged?.severity, "error");
  assert.equal(merged?.detail, "error detail");
  assert.equal(merged?.fix, "align text");
  assert.equal(merged?.command, "paseo plugin reload apm");
  const errorFirst = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [repo("error", "align text", "paseo plugin reload apm"), repo("warn", "wait for the hot update to finish", null)],
  });
  const kept = errorFirst.health.items.find((i) => i.id === "preflight:engine.version");
  assert.equal(kept?.severity, "error");
  assert.equal(kept?.fix, "align text");
  assert.equal(kept?.command, "paseo plugin reload apm");
});

test("aggregateMachineState skips stale and expired GitHub readings before comparing ratios", () => {
  const past = new Date(Date.now() - 3_600_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();
  const repo = (name: string, stale: boolean, rateLimit: { remaining: number; limit: number; resetAt?: string }) => ({
    repo: name,
    host: { checkout: `/src/${name}`, running: true, lastTick: NOW, error: null },
    panel: {
      health: { rateLimit },
      stale,
      profile: { name: "default", overrides: 0 },
      providers: [],
      runtime: [],
    },
    decisions: [],
    error: null,
  });
  const state = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [
      repo("acme/stale", true, { remaining: 3, limit: 5000, resetAt: future }),
      repo("acme/expired", false, { remaining: 2, limit: 5000, resetAt: past }),
      repo("acme/fresh", false, { remaining: 40, limit: 50 }),
    ],
  });
  assert.deepEqual(state.health.rateLimit, { remaining: 40, limit: 50 });
  const onlyStale = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [repo("acme/stale", true, { remaining: 3, limit: 5000, resetAt: future })],
  });
  assert.equal(onlyStale.health.rateLimit, null);
  assert.equal(onlyStale.health.rateLimitBackoff, null);
});

test("aggregateMachineState with no repositories keeps null rate limit and no health items", () => {
  const state = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [],
  });
  assert.equal(state.health.rateLimit, null);
  assert.equal(state.health.rateLimitBackoff, null);
  assert.deepEqual(state.health.items, []);
  assert.deepEqual(state.health.staleRepos, []);
  assert.deepEqual(state.engines.summary, { total: 0, running: 0, healthy: 0, stale: 0, error: 0, noCheckout: 0 });
});

test("machineFeedSchema parses a base-shape feed without the new optional fields", () => {
  const feed = machineFeedSchema.parse({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5", pluginDrift: false },
    profile: { default: "default", profiles: ["default"], legacy: false, byRepo: [] },
    engines: { repos: [], summary: { total: 0, running: 0, healthy: 0, stale: 0, error: 0, noCheckout: 0 } },
    health: {
      hostThrottle: null,
      hostFseventsd: null,
      staleRepos: [],
      preflight: [],
      items: [{ id: "host-throttle", kind: "host-throttle", severity: "warn", actionable: false, title: "t", detail: "d", fix: null, repos: [] }],
    },
    providers: [],
    decisions: [],
    badgeCount: 0,
  });
  assert.equal(feed.health.rateLimit, null);
  assert.equal(feed.health.rateLimitBackoff, null);
  assert.equal(feed.health.items[0].command, null);
  assert.equal(feed.health.items[0].msg, null);
  assert.ok("rateLimit" in feed.health, "the key stays present as null for older readers");
  assert.ok("rateLimitBackoff" in feed.health, "the key stays present as null for older readers");
  assert.ok("command" in feed.health.items[0], "the key stays present as null for older readers");
  assert.ok("msg" in feed.health.items[0], "the key stays present as null for older readers");
});

test("aggregateMachineState merges multi-pool, dropped-pool, expired, and cross-repo pauses deterministically", () => {
  const geminiPause = makePause("agy:gemini", { reason: "gemini quota" });
  const gptPause = makePause("agy:claude-gpt", { reason: "gpt quota" });
  const basePause = makePause("agy", { reason: "base pause" });
  const expiredPause = makePause("codex", { expired: true });
  const orphanPause = makePause("muse:spark", { reason: "not in panel.providers" });
  const nonPause: RuntimeEntry = { id: "hold:1", kind: "hold", provider: "claude", by: "alice", at: AT };

  const state = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [
      {
        repo: "acme/one",
        host: { checkout: "/src/one", running: true, lastTick: NOW, error: null },
        panel: {
          providers: [
            makeProvider("agy", { targets: ["agy:gemini"] }),
            makeProvider("codex", { pause: expiredPause }),
          ],
          runtime: [],
        },
        runtime: [geminiPause, expiredPause, nonPause, orphanPause],
      },
      {
        repo: "acme/two",
        host: { checkout: "/src/two", running: true, lastTick: NOW, error: null },
        panel: {
          providers: [
            makeProvider("agy", { targets: ["agy:gemini", "agy:claude-gpt"] }),
            makeProvider("codex"),
          ],
          runtime: [],
        },
        runtime: [gptPause, basePause],
      },
    ],
  });

  // Top-level pauses are deduplicated and sorted by provider name; expired and non-pause entries are excluded.
  assert.deepEqual(
    state.pauses.map((p) => p.provider),
    ["agy", "agy:claude-gpt", "agy:gemini", "muse:spark"],
  );
  // No synthetic provider block is created for base providers absent from every repository's panel.providers.
  assert.deepEqual(state.providers.map((p) => p.name), ["agy", "codex"]);

  const agy = state.providers.find((p) => p.name === "agy");
  assert.ok(agy);
  // Base pause comes first, then sorted pool pauses; pause keeps the base pause for backward compatibility.
  assert.deepEqual(agy.pauses.map((p) => p.provider), ["agy", "agy:claude-gpt", "agy:gemini"]);
  assert.equal(agy.pause?.provider, "agy");
  assert.deepEqual(agy.pausedRepos, ["acme/one", "acme/two"]);
  assert.equal(agy.allPaused, true);

  const codex = state.providers.find((p) => p.name === "codex");
  assert.ok(codex);
  assert.deepEqual(codex.pauses, []);
  assert.equal(codex.pause, null);
  assert.deepEqual(codex.pausedRepos, []);
  assert.equal(codex.allPaused, false);

  // When only pool pauses exist (no base pause), pause falls back to the first sorted pool pause.
  const poolOnly = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [{
      repo: "acme/one",
      host: { checkout: "/src/one", running: true, lastTick: NOW, error: null },
      panel: { providers: [makeProvider("agy", { targets: ["agy:gemini"] })] },
      runtime: [geminiPause, gptPause],
    }],
  });
  assert.deepEqual(poolOnly.providers[0].pauses.map((p) => p.provider), ["agy:claude-gpt", "agy:gemini"]);
  assert.equal(poolOnly.providers[0].pause?.provider, "agy:claude-gpt");

  // A repository with a runtime-only pause (provider absent from its panel.providers) is still recorded in pausedRepos without falsely setting allPaused.
  const runtimeOnlyRepo = aggregateMachineState({
    at: AT,
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "default", profiles: ["default"], legacy: false },
    repos: [
      {
        repo: "acme/one",
        host: { checkout: "/src/one", running: true, lastTick: NOW, error: null },
        panel: { providers: [makeProvider("agy", { targets: ["agy:gemini"] })], runtime: [] },
        runtime: [],
      },
      {
        repo: "acme/two",
        host: { checkout: "/src/two", running: true, lastTick: NOW, error: null },
        panel: null,
        runtime: [geminiPause],
      },
    ],
  });
  assert.deepEqual(runtimeOnlyRepo.providers[0].pauses.map((p) => p.provider), ["agy:gemini"]);
  assert.deepEqual(runtimeOnlyRepo.providers[0].repos, ["acme/one"]);
  assert.deepEqual(runtimeOnlyRepo.providers[0].pausedRepos, ["acme/two"]);
  assert.equal(runtimeOnlyRepo.providers[0].allPaused, false);
});

test("createMachine.read reads runtime in parallel, treats authoritative runtime as source of truth, and falls back on error", async (t) => {
  const env = tempConfigHome(t, { "settings.yml": "profiles:\n  default: work\n" });
  const stalePause = makePause("claude", { reason: "stale status pause" });
  const geminiPause = makePause("agy:gemini", { reason: "runtime-only gemini pause" });
  const gptPause = makePause("agy:claude-gpt", { reason: "runtime-only gpt pause" });
  const fallbackPause = makePause("codex", { reason: "status fallback pause" });
  const runtimeCalls: { repo: string; fresh?: boolean }[] = [];

  const machine = createMachine(makeDeps({
    env,
    repos: async () => ["acme/one", "acme/two"],
    readStatus: async (repo) => ({
      checkout: `/src/${repo}`,
      panel: {
        providers: repo === "acme/one"
          ? [makeProvider("agy", { targets: ["agy:gemini", "agy:claude-gpt"] }), makeProvider("claude", { pause: stalePause })]
          : [makeProvider("codex", { pause: fallbackPause })],
        runtime: [],
      },
      error: null,
    }),
    readRuntime: async (repo, fresh) => {
      runtimeCalls.push({ repo, fresh });
      if (repo === "acme/one") {
        // Authoritative runtime has both agy pools paused and does not contain claude's stale status pause.
        return { checkout: `/src/${repo}`, panel: { runtime: [geminiPause, gptPause], runtimeError: null }, error: null };
      }
      // Error in runtime read causes fallback to status panel runtime and p.pause.
      return { checkout: `/src/${repo}`, panel: { runtime: [], runtimeError: "runtime unavailable" }, error: null };
    },
  }));

  const feed = await machine.read(true);
  assert.deepEqual(runtimeCalls, [
    { repo: "acme/one", fresh: true },
    { repo: "acme/two", fresh: true },
  ]);
  assert.deepEqual(feed.pauses.map((p) => p.provider), ["agy:claude-gpt", "agy:gemini", "codex"]);

  const agy = feed.providers.find((p) => p.name === "agy");
  assert.deepEqual(agy?.pauses.map((p) => p.provider), ["agy:claude-gpt", "agy:gemini"]);
  assert.equal(agy?.pause?.provider, "agy:claude-gpt");

  // Authoritative runtime without claude overrides stale p.pause on acme/one.
  const claude = feed.providers.find((p) => p.name === "claude");
  assert.deepEqual(claude?.pauses, []);
  assert.equal(claude?.pause, null);
  assert.deepEqual(claude?.pausedRepos, []);

  // Fallback on runtimeError preserves codex's status pause.
  const codex = feed.providers.find((p) => p.name === "codex");
  assert.deepEqual(codex?.pauses.map((p) => p.provider), ["codex"]);
  assert.equal(codex?.pause?.provider, "codex");
});

test("machineFeedSchema parses older payloads without pauses by defaulting pauses to []", () => {
  const legacyPayload = {
    at: AT,
    hostname: "legacy.local",
    versions: { pluginRunning: "0.7.4", pluginOnDisk: "0.7.4", cli: "0.7.4", pluginDrift: false },
    profile: { default: "work", profiles: ["work"], legacy: false, byRepo: [] },
    engines: { repos: [], summary: { total: 0, running: 0, healthy: 0, stale: 0, error: 0, noCheckout: 0 } },
    health: { hostThrottle: null, hostFseventsd: null, staleRepos: [], preflight: [], items: [] },
    providers: [{ ...makeProvider("claude"), repos: ["acme/one"], pausedRepos: [], allPaused: false }],
    decisions: [],
    badgeCount: 0,
  };
  const parsed = machineFeedSchema.parse(legacyPayload);
  assert.deepEqual(parsed.pauses, []);
  assert.deepEqual(parsed.providers[0].pauses, []);
});
