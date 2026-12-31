// The Paseo backend over a fake PaseoApi: no daemon, no real agents (docs/architecture-v2/02 spikes S1, S3, S4, S5).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ignore } from "../shared/ignore.mjs";
import { assertBackend } from "../workflow/lib/engine/backend.mjs";
import { agentProject, draftRequestWorkspace } from "../workflow/lib/engine/agent-projects.mjs";
import { withBackend as factoryWithBackend } from "../workflow/lib/engine/backends/factory.mjs";
import { agentView, connectEngine, finalTurn, MANUAL_USAGE_REFRESH_MS, markAgentTitle, paseoBackend, pickMode, usageFromMuseCli, withBackend, withPaseo } from "../workflow/lib/engine/backends/test-support.mjs";
import { connectPaseo, ownerSocket, paseoUrl, readCredential } from "../server/paseo-connect.mjs";
import { DRAFT_REQUEST_TITLE, draftRequestSpec, ensureDraftWorkspace } from "../server/paseo-workspace.mjs";

// A fake PaseoApi with the calls the backend makes, recording them.
function fakeApi({ agents = [], workspaces = {}, models = { claude: [{ id: "claude-haiku-5-5" }, { id: "claude-sonnet-5-5", isDefault: true }] }, modes = { claude: [{ id: "default" }, { id: "acceptEdits" }] } } = {}) {
  const calls = [];
  const byKey = new Map();
  const timelineHandlers = new Map();
  const timelineHistory = new Map();
  let seq = 0;
  const newAgent = (opts, workspaceId) => {
    if (opts.idempotencyKey && byKey.has(opts.idempotencyKey)) return byKey.get(opts.idempotencyKey);
    const a = { id: `agent-${++seq}`, title: opts.title ?? null, workspaceId: workspaceId ?? `wks-${seq}`, labels: opts.labels, metadata: opts.metadata, status: "running", pendingPermissions: [], archivedAt: null, updatedAt: `2026-12-06T10:00:0${seq}Z` };
    agents.push(a);
    if (opts.idempotencyKey) byKey.set(opts.idempotencyKey, a);
    return a;
  };
  const ref = (id) => ({
    refresh: async () => (calls.push(["refresh", id]), { agent: agents.find((a) => a.id === id) ?? null }),
    send: async (text) => calls.push(["send", id, text]),
    respondToPermission: async (o) => calls.push(["permit", id, o]),
    archive: async () => calls.push(["archive", id]),
    timeline: {
      subscribe: (handler) => (timelineHandlers.set(id, handler), () => timelineHandlers.delete(id)),
      refetch: async (o) => (calls.push(["timeline", id, o]), timelineHistory.get(id) ?? {
        entries: [
          { turnId: "t1", item: { type: "assistant_message", text: "old" }, timestamp: "T1" },
          { turnId: "t2", item: { type: "user_message", text: "go" }, timestamp: "T2" },
          { turnId: "t2", item: { type: "tool_call", name: "Bash" }, timestamp: "T3" },
          { turnId: "t2", item: { type: "assistant_message", text: "part one" }, timestamp: "T4" },
          { turnId: "t2", item: { type: "assistant_message", text: "part two" }, timestamp: "T5" },
        ],
      }),
    },
  });
  const api = {
    calls,
    records: agents,
    emitTimeline: (id, event) => timelineHandlers.get(id)?.({ agentId: id, event }),
    timelineHandlers,
    setTimeline: (id, entries) => timelineHistory.set(id, { entries }),
    agents: {
      list: async (o) => {
        calls.push(["list", o]);
        const want = Object.entries(o.filter?.labels ?? {});
        return { entries: agents.filter((a) => want.every(([k, v]) => a.labels?.[k] === v)).map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      create: async (o) => (calls.push(["create", o]), { id: newAgent(o).id, workspaceId: agents.at(-1).workspaceId, cwd: "/wt/issue-12" }),
      ref,
    },
    workspaces: {
      archive: async (id) => (calls.push(["archive-workspace", id]), { workspaceId: id }),
      create: async (o) => {
        calls.push(["create-workspace", o]);
        let n = Object.keys(workspaces).length;
        while (workspaces[`wks-${++n}`]) { /* first free id */ }
        const id = `wks-${n}`;
        workspaces[id] = { id, workspaceDirectory: "/wt/issue-12", archivingAt: null };
        return { id, directory: workspaces[id].workspaceDirectory, refresh: async () => workspaces[id] };
      },
      ref: (id) => ({
        setTitle: async (t) => (calls.push(["set-title", id, t]), { title: t }),
        refresh: async () => workspaces[id] ?? null,
        agents: { create: async (o) => (calls.push(["create-in", id, o]), { id: newAgent(o, id).id, workspaceId: id, cwd: null, refresh: async () => ({ agent: { cwd: workspaces[id]?.workspaceDirectory ?? null } }) }) },
      }),
    },
    providers: {
      listModels: async (p) => (calls.push(["models", p]), { models: models[p] ?? [] }),
      listModes: async (p) => ({ modes: modes[p] ?? [] }),
    },
  };
  return api;
}

const spec = (extra = {}) => ({
  run: "r1", title: "[apm:implementer #12] Fix", cwd: "/repo", worktree: { mode: "branch-off", newBranch: "agent/issue-12" }, worktreeKey: "issue-12",
  provider: "claude", model: "", thinking: "medium", mode: "accept-edits", prompt: "do it", outputSchema: { type: "object" },
  labels: { "apm.repo": "acme/widgets", "apm.role": "implementer", "apm.run": "r1", "apm.issue": "12" }, metadata: { "apm.run": "r1" }, idempotencyKey: "r1",
  ...extra,
});

test("paseo: preserves the structured turn_failed signal until the next successful turn", async () => {
  const api = fakeApi();
  const b = paseoBackend(api);
  const handle = await b.create(spec());
  api.emitTimeline(handle.agentId, { type: "turn_failed", provider: "codebuddy-code", code: "-32003", error: "Quota exceeded", diagnostic: '{"statusCode":429,"category":"quota"}', turnId: "t1" });
  const failed = await b.status(handle);
  assert.deepEqual(failed.lastFailure, { provider: "codebuddy-code", code: "-32003", error: "Quota exceeded", diagnostic: '{"statusCode":429,"category":"quota"}', turnId: "t1" });
  api.emitTimeline(handle.agentId, { type: "turn_completed", provider: "codebuddy-code", turnId: "t2" });
  assert.equal((await b.status(handle)).lastFailure, null);
  await b.archive(handle);
  assert.equal(api.timelineHandlers.has(handle.agentId), false);
});

test("paseo: create passes mcpServers in the config only when the map is not empty (#2737)", async () => {
  const servers = { docs: { type: "http", url: "https://mcp.example.test/mcp" } };
  const configOf = async (extra) => {
    const api = fakeApi();
    await paseoBackend(api).create({ ...spec(), ...extra });
    return api.calls.find((c) => c[0] === "create-in" || c[0] === "create").at(-1).config;
  };
  assert.deepEqual((await configOf({ mcpServers: servers })).mcpServers, servers);
  assert.equal("mcpServers" in (await configOf({ mcpServers: {} })), false);
  assert.equal("mcpServers" in (await configOf({})), false);
});

test("paseo: recovers provider error text from the durable timeline after missing the live event", async () => {
  const api = fakeApi();
  const b = paseoBackend(api);
  const handle = await b.create(spec());
  api.records[0].status = "error";
  api.records[0].lastError = "Provider request failed";
  api.setTimeline(handle.agentId, [
    { turnId: "t1", item: { type: "error", message: 'request failed: {"statusCode":429,"category":"quota","message":"insufficient_quota"}' }, timestamp: "T1" },
  ]);
  const failed = await b.status(handle);
  assert.match(failed.lastFailure.error, /insufficient_quota/);
  assert.equal(failed.lastFailure.turnId, "t1");
});

test("paseo: create labels the agent, keys it by run, makes the worktree, never auto-archives; the schema only for Codex", async () => {
  const api = fakeApi();
  const b = assertBackend(paseoBackend(api));
  const h = await b.create(spec());
  assert.deepEqual(h, { kind: "paseo", agentId: "agent-1", workspaceId: "wks-1", cwd: "/wt/issue-12" }, "the cwd is the worktree Paseo made, where the outbox is read");
  const wsCall = api.calls.find((c) => c[0] === "create-workspace")[1];
  assert.deepEqual(wsCall.source, { kind: "worktree", cwd: "/repo", action: "branch-off", branchName: "agent/issue-12" });
  assert.equal(wsCall.idempotencyKey, "r1:workspace", "a retried create reuses the same pre-made worktree");
  const [, , o] = api.calls.find((c) => c[0] === "create-in");
  assert.equal(o.idempotencyKey, "r1");
  assert.deepEqual(o.labels, { "apm.repo": "acme/widgets", "apm.role": "implementer", "apm.run": "r1", "apm.issue": "12", "apm.worktree": "issue-12" });
  assert.deepEqual(o.metadata, { "apm.run": "r1" });
  assert.equal("worktree" in o, false, "the worktree exists before the agent");
  // The catalog's default model, the provider's own mode id, the thinking option.
  assert.deepEqual(o.config, { provider: "claude/claude-sonnet-5-5", modeId: "acceptEdits", thinkingOptionId: "medium" });
  assert.equal("autoArchive" in o, false);
  assert.equal("outputSchema" in o, false);
  // A retried create (same run id) returns the same agent.
  assert.equal((await b.create(spec())).agentId, "agent-1");

  const codex = fakeApi({ models: { codex: [{ id: "gpt-6-luna" }] } });
  await paseoBackend(codex).create(spec({ provider: "codex", model: "gpt-6-luna", mode: "plan", worktreeKey: null }));
  const [, , co] = codex.calls.find((c) => c[0] === "create-in");
  assert.deepEqual(co.outputSchema, { type: "object" });
  assert.deepEqual(co.config, { provider: "codex/gpt-6-luna", thinkingOptionId: "medium" }); // no matching mode: the default
});

test("paseo: a later run of the same issue reuses the live workspace (one worktree per issue, S5)", async () => {
  const api = fakeApi();
  const b = paseoBackend(api);
  await b.create(spec());
  const h = await b.create(spec({ run: "r2", idempotencyKey: "r2", worktree: { mode: "checkout-pr", prNumber: 30 }, labels: { ...spec().labels, "apm.run": "r2", "apm.role": "verifier" } }));
  assert.equal(h.workspaceId, "wks-1");
  assert.equal(h.cwd, "/wt/issue-12", "a handle without a cwd is refreshed once for it");
  const inWs = api.calls.find((c) => c[0] === "create-in");
  assert.equal(inWs[1], "wks-1");
  assert.equal("worktree" in inWs[2], false);
  assert.equal("cwd" in inWs[2], false);
  // An archived workspace is not reused: Paseo makes a new worktree.
  const gone = fakeApi({ workspaces: { "wks-1": { id: "wks-1", workspaceDirectory: "/wt/issue-12", archivingAt: "2026-12-06T11:00:00Z" } } });
  const g = paseoBackend(gone);
  await g.create(spec());
  await g.create(spec({ run: "r2", idempotencyKey: "r2" }));
  assert.equal(gone.calls.filter((c) => c[0] === "create-workspace").length, 1);
  assert.equal(gone.calls.filter((c) => c[0] === "create-in")[0][1], "wks-2", "the archived workspace is refused, the new one is reused");
});

test("paseo: list by label (archived included), status, last turn, send, permission answer, archive", async () => {
  const agents = [
    { id: "a1", workspaceId: "w1", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, status: "running", pendingPermissions: [{ id: "p1" }], archivedAt: null },
    { id: "a2", workspaceId: "w2", labels: { "apm.repo": "acme/widgets", "apm.run": "r2" }, status: "closed", pendingPermissions: [], archivedAt: "2026-12-06T10:00:00Z" },
    { id: "a3", labels: { "apm.repo": "other/repo", "apm.run": "r3" }, status: "idle", pendingPermissions: [] },
  ];
  const api = fakeApi({ agents });
  const b = paseoBackend(api);
  const listed = await b.list({ labels: { "apm.repo": "acme/widgets" } });
  assert.deepEqual(listed.map((a) => [a.handle.agentId, a.status, a.pendingPermissions, a.archived]), [["a1", "running", 1, false], ["a2", "closed", 0, true]]);
  assert.equal(api.timelineHandlers.has("a2"), false, "archived history does not keep live timeline subscriptions");
  assert.deepEqual(api.calls.find((c) => c[0] === "list")[1].filter, { labels: { "apm.repo": "acme/widgets" }, includeArchived: true, includeBackground: true });
  assert.equal((await b.status({ agentId: "a1" })).pendingPermissions, 1);
  assert.equal(await b.status({ agentId: "nope" }), null);
  assert.deepEqual(await b.lastTurn({ agentId: "a1" }), { id: "t2", text: "part one\n\npart two", at: "T5" });
  assert.deepEqual(api.calls.find((c) => c[0] === "timeline")[2], { direction: "tail", limit: 1, wholeTurns: true });
  await b.send({ agentId: "a1" }, "again");
  await b.respondToPermission({ agentId: "a1" }, "p1", { behavior: "allow" });
  await b.archive({ agentId: "a1" });
  assert.deepEqual(api.calls.filter((c) => ["send", "permit", "archive"].includes(c[0])), [
    ["send", "a1", "again"], ["permit", "a1", { requestId: "p1", response: { behavior: "allow" } }], ["archive", "a1"],
  ]);
});

test("paseo: reconcile lists only the live runs' agents, and a list past the page cap fails instead of truncating", async () => {
  const agents = [
    { id: "a1", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, status: "running", pendingPermissions: [] },
    { id: "a2", labels: { "apm.repo": "acme/widgets", "apm.run": "r2" }, status: "idle", pendingPermissions: [] },
  ];
  const api = fakeApi({ agents });
  const b = paseoBackend(api);
  const listed = await b.list({ labels: { "apm.repo": "acme/widgets" }, runs: [{ run: "r2" }] });
  assert.deepEqual(listed.map((a) => a.handle.agentId), ["a2"]);
  assert.deepEqual(api.calls.filter((c) => c[0] === "list").map((c) => c[1].filter.labels), [{ "apm.repo": "acme/widgets", "apm.run": "r2" }]);
  // A daemon that always has another page.
  const endless = { ...api, agents: { ...api.agents, list: async () => ({ entries: [{ agent: agents[0] }], pageInfo: { hasMore: true, nextCursor: "c" } }) } };
  await assert.rejects(paseoBackend(endless).list({ labels: { "apm.repo": "acme/widgets" } }), /more than 5000 agents/);
});

test("paseo: workspaces and projects are listed, a project is deleted and an agent cancelled through the daemon client (#577)", async () => {
  const calls = [];
  const api = {
    workspaces: { list: async () => ({ entries: [{ id: "w1", workspaceDirectory: "/x/w1", projectId: "p1" }], pageInfo: { hasMore: false, nextCursor: null } }) },
    projects: { list: async () => ({ projects: [{ projectId: "p1", projectRootPath: "/x/w1" }] }) },
  };
  const client = { removeProject: async (id) => calls.push(["removeProject", id]), cancelAgent: async (id) => calls.push(["cancelAgent", id]) };
  const b = paseoBackend(api, { client });
  assert.deepEqual(await b.listWorkspaces(), [{ id: "w1", directory: "/x/w1", projectId: "p1" }]);
  assert.deepEqual(await b.listProjects(), [{ id: "p1", path: "/x/w1" }]);
  await b.deleteProject("p1");
  await b.cancel({ agentId: "a1" });
  assert.deepEqual(calls, [["removeProject", "p1"], ["cancelAgent", "a1"]]);
  assert.equal(paseoBackend(api).deleteProject, undefined, "without a daemon client the optional methods are absent");
  const endless = { workspaces: { list: async () => ({ entries: [], pageInfo: { hasMore: true, nextCursor: "c" } }) } };
  await assert.rejects(paseoBackend(endless).listWorkspaces(), /more than 5000 workspaces/);
});

test("paseo: usage is Paseo's report; a daemon without the usage RPC reports nothing, other failures throw", async () => {
  const api = fakeApi();
  api.providers.listUsage = async () => ({ providers: [{ providerId: "claude", status: "available", windows: [] }] });
  assert.deepEqual((await paseoBackend(api).usage()).providers.map((p) => p.providerId), ["claude"]);
  api.providers.listUsage = async () => Promise.reject(new Error("Update the host to list provider usage."));
  assert.equal(await paseoBackend(api).usage(), null);
  api.providers.listUsage = async () => Promise.reject(new Error("socket closed"));
  await assert.rejects(paseoBackend(api).usage(), /socket closed/);
});

const MUSE_USAGE = JSON.stringify({ schemaVersion: 1, allowance: { tier: "pro", window: { usedPercent: 42, resetsAtMs: Date.parse("2026-12-22T05:00:00Z") }, weekly: { usedPercent: 10.5, resetsAtMs: Date.parse("2026-12-28T00:00:00Z") } }, asOfMs: Date.parse("2026-12-22T01:00:00Z"), source: "api" });

test("muse usage: a schema 1 payload maps to a session and a weekly window with ISO resets; other shapes are unknown", () => {
  const e = usageFromMuseCli(MUSE_USAGE);
  assert.deepEqual(e.windows, [
    { id: "session", label: "Session", usedPct: 42, resetsAt: "2026-12-22T05:00:00Z" },
    { id: "weekly", label: "Weekly", usedPct: 10.5, resetsAt: "2026-12-28T00:00:00Z" },
  ]);
  assert.deepEqual([e.providerId, e.status, e.fetchedAt, e.plan], ["muse", "available", "2026-12-22T01:00:00.000Z", "pro"]);
  const onlyWeekly = usageFromMuseCli(JSON.stringify({ schemaVersion: 1, allowance: { window: { resetsAtMs: 1 }, weekly: { usedPercent: 5 } } }));
  assert.deepEqual(onlyWeekly.windows.map((w) => w.id), ["weekly"]);
  for (const bad of ["not json", "{}", JSON.stringify({ schemaVersion: 2, allowance: { window: { usedPercent: 1 } } }), JSON.stringify({ schemaVersion: 1, allowance: null }), JSON.stringify({ schemaVersion: 1, allowance: {} })]) assert.equal(usageFromMuseCli(bad), null);
});

test("paseo: muse CLI usage fills a muse entry only when Paseo has no measured muse window, cached for 5 minutes", async () => {
  const api = fakeApi();
  api.providers.listUsage = async () => ({ providers: [{ providerId: "claude", status: "available", windows: [] }] });
  let t = Date.parse("2026-12-22T01:00:00Z");
  const runs = [];
  const cliUsage = async (command, args) => { runs.push([command, ...args]); return MUSE_USAGE; };
  const b = paseoBackend(api, { cliUsage, now: () => t });
  const muse = (u) => u.providers.find((p) => p.providerId === "muse");
  assert.equal(muse(await b.usage()).windows.length, 2);
  t += 4 * 60_000;
  await b.usage();
  assert.deepEqual(runs, [["muse", "usage", "--json"]], "one run inside 5 minutes");
  t += 61_000;
  await b.usage();
  assert.equal(runs.length, 2, "a new run after 5 minutes");
  // Without a probe runner no CLI starts; a provider filter that leaves muse out skips it.
  assert.equal(muse(await paseoBackend(api).usage()), undefined);
  assert.equal(muse(await paseoBackend(api, { cliUsage }).usage({ providers: ["claude"] })), undefined);
  assert.equal(runs.length, 2);
  // Paseo's own measured window wins.
  api.providers.listUsage = async () => ({ providers: [{ providerId: "muse", status: "available", windows: [{ id: "x", label: "X", usedPct: 7 }] }] });
  const own = muse(await paseoBackend(api, { cliUsage, now: () => t }).usage());
  assert.deepEqual(own.windows.map((w) => w.usedPct), [7]);
  // A daemon without the usage RPC still gets the CLI windows.
  api.providers.listUsage = async () => Promise.reject(new Error("Update the host to list provider usage."));
  assert.equal(muse(await paseoBackend(api, { cliUsage, now: () => t }).usage()).windows.length, 2);
});

test("paseo: the muse CLI TTL survives a new backend (a tick in a new process) through the persisted cliUsage state", async () => {
  const api = fakeApi();
  api.providers.listUsage = async () => ({ providers: [] });
  let t = Date.parse("2026-12-22T01:00:00Z");
  let runs = 0;
  const cliUsage = async () => { runs++; return MUSE_USAGE; };
  const first = await paseoBackend(api, { cliUsage, now: () => t }).usage({});
  assert.equal(runs, 1);
  const persisted = JSON.parse(JSON.stringify(first.cliUsage));
  t += 30_000;
  const second = await paseoBackend(api, { cliUsage, now: () => t }).usage({ cliUsage: persisted });
  assert.equal(runs, 1, "the next tick in a new process reuses the entry");
  assert.equal(second.providers.find((p) => p.providerId === "muse").windows.length, 2);
  t += 5 * 60_000;
  await paseoBackend(api, { cliUsage, now: () => t }).usage({ cliUsage: JSON.parse(JSON.stringify(second.cliUsage)) });
  assert.equal(runs, 2, "a new run after 5 minutes");
  // A persisted failure is kept for the TTL too.
  let failRuns = 0;
  const fail = async () => { failRuns++; throw new Error("boom"); };
  const failed = await paseoBackend(api, { cliUsage: fail, now: () => t, log: () => {} }).usage({});
  t += 30_000;
  await paseoBackend(api, { cliUsage: fail, now: () => t, log: () => {} }).usage({ cliUsage: JSON.parse(JSON.stringify(failed.cliUsage)) });
  assert.equal(failRuns, 1);
});

test("paseo: a muse CLI failure is unknown usage, never a zero window, and the failure is cached too", async () => {
  const api = fakeApi();
  api.providers.listUsage = async () => ({ providers: [] });
  const outputs = [() => { throw Object.assign(new Error("spawn muse ENOENT"), { code: "ENOENT" }); }, () => "not json", () => JSON.stringify({ schemaVersion: 1, allowance: null }), () => JSON.stringify({ schemaVersion: 9 })];
  for (const out of outputs) {
    let runs = 0;
    const b = paseoBackend(api, { cliUsage: async () => { runs++; return out(); }, log: () => {} });
    const u = await b.usage();
    assert.deepEqual(u.providers, []);
    await b.usage();
    assert.equal(runs, 1, "the failure is cached");
  }
});

test("paseo: usage prefers the per-account reports, whose fetchedAt is current, over the legacy list (#400)", async () => {
  const api = fakeApi();
  api.providers.listUsage = async () => ({ providers: [{ providerId: "claude", status: "available", fetchedAt: "2026-12-10T13:26:04Z", windows: [{ id: "five_hour", label: "Session", usedPct: 98 }] }] });
  const win = { id: "five_hour", label: "Session", usedPct: 98, remainingPct: 2, resetsAt: "2026-12-11T04:40:00Z" };
  const client = { listUsageReports: async () => ({ reports: [
    { sourceId: "claude", fetchedAt: "2026-12-11T03:37:43Z", report: { status: "available", windows: [win] } },
    { sourceId: "cursor", fetchedAt: "2026-12-11T03:36:17Z", report: { status: "unavailable" } },
    { sourceId: "antigravity", fetchedAt: "2026-12-11T03:30:00Z", report: { status: "unavailable" }, lastSuccessful: { fetchedAt: "2026-12-10T13:26:04Z", report: { status: "available", windows: [] } } },
  ] }) };
  const u = await paseoBackend(api, { client }).usage();
  assert.deepEqual(u.providers.map((p) => [p.providerId, p.status, p.fetchedAt]), [
    ["claude", "available", "2026-12-11T03:37:43Z"], ["cursor", "unavailable", "2026-12-11T03:36:17Z"], ["antigravity", "available", "2026-12-10T13:26:04Z"],
  ]);
  // A client whose reports call fails falls back to the legacy list.
  const broken = { listUsageReports: async () => { throw new Error("Update the host to see usage."); } };
  assert.equal((await paseoBackend(api, { client: broken }).usage()).providers[0].fetchedAt, "2026-12-10T13:26:04Z");
});

test("paseo: usage force-refreshes stale or past-reset manual reports (antigravity) at most once per 15 minutes", async () => {
  const api = fakeApi();
  let t = Date.parse("2026-12-14T12:00:00Z");
  const calls = [];
  const staleAgy = {
    id: "antigravity:acct1", sourceId: "antigravity", refresh: "manual",
    fetchedAt: "2026-12-14T08:00:00Z", successfulAt: "2026-12-14T08:00:00Z",
    report: { status: "available", windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 100, resetsAt: "2026-12-14T10:00:00Z" }] },
  };
  const freshAgy = {
    id: "antigravity:acct1", sourceId: "antigravity", refresh: "manual",
    fetchedAt: "2026-12-14T12:00:00Z", successfulAt: "2026-12-14T12:00:00Z",
    report: { status: "available", windows: [{ id: "gemini-weekly", label: "Gemini · Weekly", usedPct: 4, resetsAt: "2026-12-21T10:00:00Z" }] },
  };
  const claude = {
    id: "claude:acct1", sourceId: "claude",
    fetchedAt: "2026-12-14T11:59:00Z", successfulAt: "2026-12-14T11:59:00Z",
    report: { status: "available", windows: [{ id: "five_hour", label: "Session", usedPct: 10 }] },
  };
  const client = {
    listUsageReports: async (opts) => {
      calls.push(opts);
      if (opts?.forceRefresh) return { reports: [freshAgy] };
      return { reports: [staleAgy, claude] };
    },
  };
  const b = paseoBackend(api, { client, now: () => t });
  const first = await b.usage();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { forceRefresh: true, reportIds: ["antigravity:acct1"] });
  assert.equal(first.providers.find((p) => p.providerId === "antigravity").windows[0].usedPct, 4);
  // Within 15 minutes, no second forceRefresh is issued even if the cache still looks stale.
  t += 10 * 60_000;
  await b.usage();
  assert.equal(calls.length, 3);
  // After 15 minutes, another forceRefresh is allowed.
  t += 6 * 60_000;
  await b.usage();
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[4], { forceRefresh: true, reportIds: ["antigravity:acct1"] });
  // When providers are scoped (e.g. a claude-only profile), unused manual sources are never force-refreshed.
  const b2 = paseoBackend(api, { client, now: () => t });
  await b2.usage({ providers: ["claude"] });
  assert.equal(calls.length, 6);
  // Persisted lastManualRefreshAt throttles across fresh paseoBackend instances even after a failed refresh.
  const failingCalls = [];
  const failingClient = {
    listUsageReports: async (opts) => {
      failingCalls.push(opts);
      if (opts?.forceRefresh) throw new Error("network blip");
      return { reports: [staleAgy] };
    },
  };
  const r1 = await paseoBackend(api, { client: failingClient, now: () => t }).usage({ providers: ["antigravity"] });
  assert.equal(failingCalls.length, 2);
  assert.equal(r1.manualRefreshAt["antigravity:acct1"], t);
  const r2 = await paseoBackend(api, { client: failingClient, now: () => t + 60_000 }).usage({ providers: ["antigravity"], lastManualRefreshAt: r1.manualRefreshAt });
  assert.equal(failingCalls.length, 3, "fresh backend instance honors persisted cooldown after a failed refresh");
  assert.equal(r2.providers.find((p) => p.providerId === "antigravity").windows[0].usedPct, 100);
});

test("paseo: a missing SDK says so instead of blaming the daemon", async () => {
  const missing = async (name) => { throw Object.assign(new Error(`Cannot find package '${name}'`), { code: "ERR_MODULE_NOT_FOUND" }); };
  await assert.rejects(connectEngine({}, missing), (e) => e.code === "NO_SDK" && /@getpaseo\/client is not installed/.test(e.message));
});

test("paseo: helpers for turns, modes and agent views", () => {
  assert.equal(finalTurn([]), null);
  const error = "failed to construct executor: unknown model key retired: model not found";
  assert.deepEqual(finalTurn([{ turnId: "t", timestamp: "T", item: { type: "error", message: error } }]),
    { id: "t", text: "", at: "T", error });
  assert.equal(finalTurn([{ item: { type: "user_message", text: "x" } }]), null);
  // The delivered text starts at the last message holding the block; a block-only message keeps the details before it.
  const say = (...texts) => texts.map((text, i) => ({ turnId: "t", timestamp: String(i), item: { type: "assistant_message", text } }));
  const blk = "```apm-report\n{}\n```";
  const details = "Findings: ".padEnd(300, "x");
  assert.equal(finalTurn(say("progress line", `${details}\n\n${blk}`)).text, `${details}\n\n${blk}`);
  assert.equal(finalTurn(say("progress line", "more progress", details, blk)).text, `${details}\n\n${blk}`);
  // A short lead-in with the block keeps the details before it.
  assert.equal(finalTurn(say("progress line", details, `Done, verdict below.\n\n${blk}`)).text, `${details}\n\nDone, verdict below.\n\n${blk}`);
  // A plan and its block, in an earlier message than the report, stay.
  const plan = "```apm-plan\n{}\n```";
  assert.equal(finalTurn(say("progress", `The plan.\n\n${plan}`, "tool note", `Nothing changed.\n\n${blk}`)).text, `The plan.\n\n${plan}\n\ntool note\n\nNothing changed.\n\n${blk}`);
  assert.equal(finalTurn(say("one", "two")).text, "one\n\ntwo");
  // A last message that is only a JSON object is the report (Codex under an outputSchema): earlier progress is dropped,
  // an earlier plan stays, and a JSON object that is not the last message does not count.
  const bare = '{"v":1,"role":"planner","status":"planned"}';
  assert.equal(finalTurn(say("progress", "more progress", bare)).text, bare);
  assert.equal(finalTurn(say("progress", `The plan.\n\n${plan}`, "tool note", bare)).text, `The plan.\n\n${plan}\n\ntool note\n\n\`\`\`apm-report\n${bare}\n\`\`\``);
  assert.equal(finalTurn(say(bare, "progress")).text, `${bare}\n\nprogress`);
  assert.equal(pickMode([{ id: "accept-edits" }], "accept-edits"), "accept-edits");
  assert.equal(pickMode([{ id: "plan" }], "auto"), null);
  assert.equal(pickMode([{ id: "plan" }], null), null);
  // Muse modes are approval postures, mapped like OpenCode's build (see MODE_ALIASES in paseo.mjs).
  const museModes = [{ id: "allowAll" }, { id: "promptUnmatched" }, { id: "onRequest" }, { id: "denyUnmatched" }];
  assert.equal(pickMode(museModes, "promptUnmatched"), "promptUnmatched");
  assert.equal(agentView({ id: "a", status: "idle" }).pendingPermissions, 0);
});

test("paseo: accept-edits becomes OpenCode's build mode", async () => {
  const created = [];
  const api = {
    providers: {
      listModels: async () => ({ models: [{ id: "m", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "build" }, { id: "plan" }] }),
    },
    agents: { create: async (o) => (created.push(o.config), { id: "a", cwd: "/w", workspaceId: "w" }), list: async () => ({ entries: [], pageInfo: {} }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
  };
  const b = paseoBackend(api);
  for (const [provider, mode] of [["opencode", "accept-edits"], ["opencode", "plan"]]) await b.create({ provider, mode, prompt: "x", title: "t", labels: {}, metadata: {}, cwd: "/w" }).catch((e) => ignore("the create may be refused; the test checks the recorded call, not the result", e));
  assert.deepEqual(created.map((c) => c.modeId), ["build", "plan"]);
});

test("paseo: muse modes map to its approval postures, so an expected mode exists", async () => {
  const api = {
    providers: {
      listModels: async () => ({ models: [{ id: "muse-spark-1.3", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "allowAll" }, { id: "promptUnmatched" }, { id: "onRequest" }, { id: "denyUnmatched" }] }),
    },
    agents: { create: async () => ({ id: "a", cwd: "/w", workspaceId: "w" }), list: async () => ({ entries: [], pageInfo: {} }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
  };
  const b = paseoBackend(api);
  assert.equal(await b.sessionModeId("muse", "accept-edits"), "promptUnmatched");
  assert.equal(await b.sessionModeId("muse", "plan"), "promptUnmatched");
});

test("paseo connection: the local credential is read on every connect and never required to exist", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-paseo-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(readCredential(home), undefined);
  const token = "A".repeat(43);
  fs.writeFileSync(path.join(home, "local-credential"), `${token}\n`);
  assert.equal(readCredential(home), token);
  assert.equal(paseoUrl({}), "ws://127.0.0.1:6767/ws");
  assert.equal(paseoUrl({ PASEO_LISTEN: "127.0.0.1:7000" }), "ws://127.0.0.1:7000/ws");
  let config;
  const sdk = {
    DaemonClient: class {
      constructor(c) { config = c; }
      async connect() {}
      async close() {}
    },
    createPaseoApi: () => ({ dispose: async () => {} }),
  };
  const c = await connectPaseo(sdk, { env: { PASEO_HOME: home } });
  assert.equal(config.url, "ws://127.0.0.1:6767/ws");
  assert.equal(config.localCredential(), token);
  // The daemon rewrites the credential when it restarts: the next connect reads the new one.
  const next = "B".repeat(43);
  fs.writeFileSync(path.join(home, "local-credential"), next);
  assert.equal(config.localCredential(), next);
  await c.close();
});

test("paseo connection: the owner socket of the daemon is used when it exists, and the credential path when it does not", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-paseo-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const name = `owner-${createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 16)}.sock`;
  const here = (...found) => ({ exists: (f) => found.includes(f) });
  assert.equal(ownerSocket(home, { env: {}, uid: 501, tmp: "/t", ...here() }), null, "an older daemon has no socket");
  assert.equal(ownerSocket(home, { env: {}, uid: 501, tmp: "/t", ...here(`/t/paseo-501/${name}`) }), `/t/paseo-501/${name}`);
  assert.equal(ownerSocket(home, { env: {}, uid: 501, tmp: "/t", ...here(`/tmp/paseo-501/${name}`) }), `/tmp/paseo-501/${name}`, "the short folder the daemon uses for a long path");
  assert.equal(ownerSocket(home, { env: { XDG_RUNTIME_DIR: "/run/u" }, uid: 501, tmp: "/t", ...here(`/run/u/paseo/${name}`, `/t/paseo-501/${name}`) }), `/run/u/paseo/${name}`);
  assert.equal(ownerSocket(home, { env: {}, uid: null, tmp: "/t", ...here(`/t/paseo-501/${name}`) }), null, "no user id (Windows)");
  // The connection: a file stands in for the socket (nothing connects), and the SDK is a fake.
  const run = path.join(home, "run");
  fs.mkdirSync(path.join(run, "paseo"), { recursive: true });
  const made = [];
  const client = { connect: async () => {}, close: async () => {} };
  const sdk = {
    DaemonClient: class { constructor(c) { made.push(["tcp", c.url]); } async connect() {} async close() {} },
    createHostClient: (target, c) => { made.push([target, c.clientId, "localCredential" in c]); return client; },
    createPaseoApi: () => ({ dispose: async () => {} }),
  };
  const env = { PASEO_HOME: home, XDG_RUNTIME_DIR: run };
  await (await connectPaseo(sdk, { env })).close();
  fs.writeFileSync(path.join(run, "paseo", name), "");
  const c = await connectPaseo(sdk, { env });
  await c.reconnect();
  await c.close();
  await (await connectPaseo({ ...sdk, createHostClient: undefined }, { env })).close();
  const unix = `unix://${path.join(run, "paseo", name)}`;
  assert.deepEqual(made, [["tcp", "ws://127.0.0.1:6767/ws"], [unix, "apm-engine", false], [unix, "apm-engine", false], ["tcp", "ws://127.0.0.1:6767/ws"]]);
});

test("paseo: the workspace is named after the issue on every create, a name that fails costs only the name, and a workspace can be archived (#194)", async () => {
  const api = fakeApi();
  const b = paseoBackend(api, { log: () => {} });
  await b.create(spec({ workspaceTitle: "#12 Fix it" }));
  assert.deepEqual(api.calls.filter((c) => c[0] === "set-title"), [["set-title", "wks-1", "#12 Fix it"]]);
  // A later run in the same workspace names it again, so a renamed issue renames it.
  await b.create(spec({ run: "r2", idempotencyKey: "r2", workspaceTitle: "#12 Fix it, renamed" }));
  assert.deepEqual(api.calls.filter((c) => c[0] === "set-title").at(-1), ["set-title", "wks-1", "#12 Fix it, renamed"]);
  // No title asked: the workspace keeps its name.
  const n = api.calls.filter((c) => c[0] === "set-title").length;
  await b.create(spec({ run: "r3", idempotencyKey: "r3" }));
  assert.equal(api.calls.filter((c) => c[0] === "set-title").length, n);
  await b.archiveWorkspace("wks-1");
  assert.deepEqual(api.calls.at(-1), ["archive-workspace", "wks-1"]);
  const broken = fakeApi();
  const bad = paseoBackend({ ...broken, workspaces: { ...broken.workspaces, ref: (id) => ({ ...broken.workspaces.ref(id), setTitle: async () => { throw new Error("no such RPC"); } }) } }, { log: () => {} });
  assert.equal((await bad.create(spec({ workspaceTitle: "x" }))).agentId, "agent-1");
});

test("paseo: forkContext uses client.buildAgentForkContext and create passes attachments through", async () => {
  const api = fakeApi();
  const attachment = { type: "text", mimeType: "text/plain", contextKind: "fork", title: "Handoff", text: "prior turns" };
  const forked = [];
  const client = {
    async buildAgentForkContext(agentId) {
      forked.push(agentId);
      if (agentId === "broken") throw new Error("agent gone");
      return { requestId: "req-1", agentId, attachment };
    },
  };
  const b = paseoBackend(api, { client, log: () => {} });
  assert.deepEqual(await b.forkContext({ kind: "paseo", agentId: "agent-0" }), attachment);
  assert.deepEqual(forked, ["agent-0"]);
  assert.equal(await b.forkContext({ kind: "paseo", agentId: "broken" }), null, "errors fall back to null");
  assert.equal(await paseoBackend(api).forkContext({ kind: "paseo", agentId: "agent-0" }), null, "without client returns null");
  await b.create(spec({ attachments: [attachment] }));
  const created = api.calls.find((c) => c[0] === "create-in");
  assert.deepEqual(created[2].attachments, [attachment]);
});

test("paseo: markAgentTitle marks Archived/Outdated idempotently and never downgrades Archived", () => {
  assert.equal(markAgentTitle("Implementer", "Archived"), "[Archived] Implementer");
  assert.equal(markAgentTitle("[Archived] Implementer", "Archived"), null);
  assert.equal(markAgentTitle("[Outdated] Implementer", "Archived"), "[Archived] Implementer");
  assert.equal(markAgentTitle("Implementer", "Outdated"), "[Outdated] Implementer");
  assert.equal(markAgentTitle("[Outdated] Implementer", "Outdated"), null);
  assert.equal(markAgentTitle("[Archived] Implementer", "Outdated"), null);
  assert.equal(markAgentTitle(null, "Archived"), null);
  assert.equal(markAgentTitle("   ", "Outdated"), null);
});

test("paseo: archive marks title [Archived] before archiving, create marks earlier outdated/archived agents in workspace, and list ranks active first", async () => {
  const agents = [
    { id: "a-arch", title: "Verifier", workspaceId: "wks-1", labels: { "apm.repo": "acme/widgets", "apm.worktree": "issue-12", "apm.run": "r0" }, status: "closed", pendingPermissions: [], archivedAt: "2026-12-06T09:00:00Z", updatedAt: "2026-12-06T09:00:00Z" },
    { id: "a-old", title: "Implementer", workspaceId: "wks-1", labels: { "apm.repo": "acme/widgets", "apm.worktree": "issue-12", "apm.run": "r1" }, status: "idle", pendingPermissions: [], archivedAt: null, updatedAt: "2026-12-06T09:30:00Z" },
    { id: "a-live", title: "Reviewer", workspaceId: "wks-1", labels: { "apm.repo": "acme/widgets", "apm.worktree": "issue-12", "apm.run": "r2" }, status: "running", pendingPermissions: [], archivedAt: null, updatedAt: "2026-12-06T09:45:00Z" },
  ];
  const api = fakeApi({ agents, workspaces: { "wks-1": { id: "wks-1", workspaceDirectory: "/wt/issue-12", archivingAt: null } } });
  const updates = [];
  const client = {
    async updateAgent(agentId, u) {
      updates.push([agentId, u.name]);
      const found = agents.find((a) => a.id === agentId);
      if (found && u.name) found.title = u.name;
    },
  };
  const b = paseoBackend(api, { client, log: () => {} });

  // Creating a new run in wks-1 marks earlier archived/ended agents before creating the new one, leaving running agents untouched.
  const h = await b.create(spec({ run: "r3", idempotencyKey: "r3", title: "Implementer · attempt 2" }));
  assert.equal(h.workspaceId, "wks-1");
  assert.deepEqual(updates, [
    ["a-old", "[Outdated] Implementer"],
    ["a-arch", "[Archived] Verifier"],
  ]);
  const createInIdx = api.calls.findIndex((c) => c[0] === "create-in");
  assert.ok(createInIdx >= 0);

  // Archiving a-old upgrades its [Outdated] marker to [Archived] before calling archive().
  await b.archive({ agentId: "a-old" });
  assert.equal(agents.find((a) => a.id === "a-old").title, "[Archived] Implementer");
  const refreshIdx = api.calls.findIndex((c) => c[0] === "refresh" && c[1] === "a-old");
  const archiveIdx = api.calls.findIndex((c) => c[0] === "archive" && c[1] === "a-old");
  assert.ok(refreshIdx >= 0 && archiveIdx > refreshIdx);

  // list() puts active (running/initializing/pendingPermissions) first, ended non-archived second, archived last.
  const listed = await b.list({ labels: { "apm.repo": "acme/widgets" } });
  assert.deepEqual(
    listed.map((a) => a.handle.agentId),
    ["a-live", "agent-1", "a-old", "a-arch"],
  );

  // Failure in updateAgent never blocks archive().
  const brokenClient = { updateAgent: async () => { throw new Error("rpc failed"); } };
  const b2 = paseoBackend(api, { client: brokenClient, log: () => {} });
  await b2.archive({ agentId: "a-live" });
  assert.equal(api.calls.at(-1)[0], "archive");
  assert.equal(api.calls.at(-1)[1], "a-live");
});

test("paseo: rename sets the agent's name and its workspace's title; a missing client throws (#1942)", async () => {
  const api = fakeApi();
  const updates = [];
  const b = paseoBackend(api, { client: { updateAgent: async (id, u) => updates.push([id, u.name]) }, log: () => {} });
  await b.rename({ agentId: "a1", workspaceId: "wks-1" }, { title: "#12/PR30/impl Fix it", workspaceTitle: "#12/PR30/impl Fix it" });
  assert.deepEqual(updates, [["a1", "#12/PR30/impl Fix it"]]);
  assert.deepEqual(api.calls.filter((c) => c[0] === "set-title").at(-1), ["set-title", "wks-1", "#12/PR30/impl Fix it"]);
  await assert.rejects(() => paseoBackend(api, { log: () => {} }).rename({ agentId: "a1" }, { title: "x" }), /cannot rename/);
  assert.equal(agentView({ id: "a", title: "#12/impl Fix it", status: "idle" }).title, "#12/impl Fix it");
});

test("paseo: recovers tail-turn timeline error even when agent status is idle", async () => {
  const api = fakeApi();
  const b = paseoBackend(api);
  const handle = await b.create(spec());
  api.records[0].status = "idle";
  api.setTimeline(handle.agentId, [
    { turnId: "t1", item: { type: "error", message: "old error from t1" }, timestamp: "T1" },
    { turnId: "t2", item: { type: "error", message: 'request failed: {"statusCode":429,"category":"quota","message":"insufficient_quota"}' }, timestamp: "T2" },
  ]);
  const failed = await b.status(handle);
  assert.match(failed.lastFailure.error, /insufficient_quota/);
  assert.equal(failed.lastFailure.turnId, "t2");
});

test("paseo: an idle agent whose snapshot did not change costs one failure-history read", async () => {
  const api = fakeApi();
  const b = paseoBackend(api);
  const handle = await b.create(spec());
  api.records[0].status = "idle";
  api.records[0].updatedAt = "2026-12-06T10:00:00Z";
  api.setTimeline(handle.agentId, [
    { turnId: "t2", item: { type: "error", message: 'request failed: {"statusCode":429,"category":"quota"}' }, timestamp: "T2" },
  ]);
  const reads = () => api.calls.filter((c) => c[0] === "timeline" && c[1] === handle.agentId).length;
  assert.match((await b.status(handle)).lastFailure.error, /quota/);
  assert.equal(reads(), 1);
  await b.status(handle);
  assert.equal(reads(), 1, "the same snapshot is not read again");
  api.records[0].updatedAt = "2026-12-06T10:05:00Z";
  await b.status(handle);
  assert.equal(reads(), 2, "a new snapshot is read again");
});

test("paseo: an archived agent in error whose snapshot did not change costs one failure-history read on list and status (#1761)", async () => {
  const api = fakeApi({ agents: [{ id: "a-arch", labels: { "apm.repo": "acme/widgets" }, status: "error", archivedAt: "2026-12-06T09:00:00Z", updatedAt: "2026-12-06T10:00:00Z", runtimeInfo: { provider: "claude" } }] });
  const b = paseoBackend(api);
  api.setTimeline("a-arch", [
    { turnId: "t3", item: { type: "error", message: 'request failed: {"statusCode":429,"category":"quota"}' }, timestamp: "T3" },
  ]);
  const reads = () => api.calls.filter((c) => c[0] === "timeline" && c[1] === "a-arch").length;
  const first = (await b.list({ labels: { "apm.repo": "acme/widgets" } })).find((a) => a.handle.agentId === "a-arch");
  assert.equal(first.archived, true);
  assert.match(first.lastFailure.error, /quota/);
  assert.equal(reads(), 1);
  const second = (await b.list({ labels: { "apm.repo": "acme/widgets" } })).find((a) => a.handle.agentId === "a-arch");
  assert.equal(reads(), 1, "the same archived snapshot is not read again on list");
  assert.equal(second.lastFailure.error, first.lastFailure.error);
  const viaStatus = await b.status({ agentId: "a-arch" });
  assert.equal(reads(), 1, "the same archived snapshot is not read again on status");
  assert.equal(viaStatus.lastFailure.error, first.lastFailure.error);
  assert.equal(api.timelineHandlers.has("a-arch"), false, "an archived agent keeps no live timeline subscription");
  api.records[0].updatedAt = "2026-12-06T10:05:00Z";
  await b.list({ labels: { "apm.repo": "acme/widgets" } });
  assert.equal(reads(), 2, "a new archived snapshot is read again exactly once");
});

test("paseo: a failure-history read that throws is not cached, so the next list reads the timeline again (#1761)", async () => {
  const api = fakeApi({ agents: [{ id: "a-arch", labels: { "apm.repo": "acme/widgets" }, status: "error", lastError: "Provider request failed", archivedAt: "2026-12-06T09:00:00Z", updatedAt: "2026-12-06T10:00:00Z", runtimeInfo: { provider: "claude" } }] });
  api.setTimeline("a-arch", [
    { turnId: "t3", item: { type: "error", message: 'request failed: {"statusCode":429,"category":"quota"}' }, timestamp: "T3" },
  ]);
  let throws = 1;
  const ref = api.agents.ref;
  api.agents.ref = (id) => {
    const r = ref(id);
    const refetch = r.timeline.refetch;
    r.timeline.refetch = async (o) => {
      if (throws-- > 0) throw new Error("socket closed");
      return refetch(o);
    };
    return r;
  };
  const b = paseoBackend(api, { log: () => {} });
  const reads = () => api.calls.filter((c) => c[0] === "timeline" && c[1] === "a-arch").length;
  const first = (await b.list({ labels: { "apm.repo": "acme/widgets" } })).find((a) => a.handle.agentId === "a-arch");
  assert.deepEqual(first.lastFailure, { error: "Provider request failed" }, "a failed read falls back to the snapshot error");
  const second = (await b.list({ labels: { "apm.repo": "acme/widgets" } })).find((a) => a.handle.agentId === "a-arch");
  assert.equal(reads(), 1, "the second list reads the timeline again");
  assert.match(second.lastFailure.error, /quota/);
  assert.equal(second.lastFailure.turnId, "t3");
  await b.list({ labels: { "apm.repo": "acme/widgets" } });
  assert.equal(reads(), 1, "a successful read is cached");
});

test("paseo: refuses BYPASS_MODES and pre-confines a new worktree before the first agent", async () => {
  const api = fakeApi({ modes: { claude: [{ id: "bypassPermissions", isDefault: true }] } });
  const b = paseoBackend(api);
  await assert.rejects(b.create(spec({ mode: "plan" })), /bypass permission mode/);

  const order = [];
  const api2 = fakeApi();
  const origCreateWs = api2.workspaces.create;
  api2.workspaces.create = async (o) => {
    order.push("create-workspace");
    return origCreateWs(o);
  };
  const origRef = api2.workspaces.ref;
  api2.workspaces.ref = (id) => {
    const ref = origRef(id);
    const createFn = ref.agents.create;
    ref.agents.create = async (opts) => {
      order.push("create-in");
      return createFn(opts);
    };
    return ref;
  };
  const b2 = paseoBackend(api2);
  const confine = (dir) => order.push(`confine:${dir}`);
  await b2.create(spec({ preConfine: confine }));
  assert.deepEqual(order, ["create-workspace", "confine:/wt/issue-12", "create-in"], "the worktree exists and is confined before the first turn");
  order.length = 0;
  await b2.create(spec({ run: "r2", idempotencyKey: "r2", preConfine: confine }));
  assert.deepEqual(order, ["confine:/wt/issue-12", "create-in"], "a reused workspace is confined before the next turn");
});

test("paseo: a closed agent's quota death is still recovered from the timeline after a restart", async () => {
  // Quota-detection accuracy case: a quota death ending in a closed session must not be missed
  // after a daemon restart.
  const api = fakeApi();
  const b = paseoBackend(api);
  const handle = await b.create(spec());
  api.records[0].status = "closed";
  api.setTimeline(handle.agentId, [
    { turnId: "t1", item: { type: "error", message: 'request failed: {"statusCode":429,"category":"quota","message":"insufficient_quota"}' }, timestamp: "T1" },
  ]);
  const failed = await b.status(handle);
  assert.match(failed.lastFailure.error, /insufficient_quota/);
  assert.equal(failed.lastFailure.turnId, "t1");
});

test("paseo: a mode list that cannot be read refuses launch instead of guessing the default mode", async () => {
  const api = fakeApi();
  api.providers.listModes = async () => { throw new Error("daemon unreachable"); };
  const b = paseoBackend(api);
  await assert.rejects(b.create(spec({ mode: "plan" })), /cannot list modes of claude: daemon unreachable/);
});

test("paseo: a role's checkout is a workspace of the repository's agents project, made on first use, and creates no project of its own", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-projects-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const api = fakeApi();
  const projects = [];
  api.projects = { list: async () => ({ projects: projects.map((p) => ({ ...p })) }) };
  const client = {
    calls: [],
    addProject: async (root) => (client.calls.push(["add", root]), projects.push({ projectId: "p-new", projectDisplayName: "agents", projectRootPath: root }), { project: { projectId: "p-new" }, error: null }),
    renameProject: async (id, name) => (client.calls.push(["rename", id, name]), (projects[0].projectCustomName = name)),
  };
  const b = paseoBackend(api, { client });
  const project = { name: "widgets/agents", root: path.join(state, "projects", "agents") };
  const one = await b.create(spec({ cwd: "/state/checkouts/r1", worktree: null, worktreeKey: null, project }));
  const two = await b.create(spec({ run: "r2", idempotencyKey: "r2", cwd: "/state/checkouts/r2", worktree: null, worktreeKey: null, project }));
  assert.deepEqual(client.calls, [["add", project.root], ["rename", "p-new", "widgets/agents"]], "the project is made once");
  const made = api.calls.filter((c) => c[0] === "create-workspace").map((c) => c[1].source);
  assert.deepEqual(made, [{ kind: "directory", path: "/state/checkouts/r1", projectId: "p-new" }, { kind: "directory", path: "/state/checkouts/r2", projectId: "p-new" }]);
  assert.equal(api.calls.some((c) => c[0] === "create"), false, "no agent is started on a bare directory");
  assert.ok(one.workspaceId && two.workspaceId && one.workspaceId !== two.workspaceId);
});

function agentsProjectApi(state) {
  const api = fakeApi();
  const projects = [{ projectId: "p-main", projectRootPath: "/repo" }];
  api.projects = { list: async () => ({ projects: projects.map((p) => ({ ...p })) }) };
  const client = {
    calls: [],
    addProject: async (root) => (client.calls.push(["add", root]), projects.push({ projectId: "p-agents", projectRootPath: root }), { project: { projectId: "p-agents" }, error: null }),
    renameProject: async (id, name) => client.calls.push(["rename", id, name]),
  };
  return { api, client, project: { name: "widgets/agents", root: path.join(state, "projects", "agents") } };
}

test("paseo: Codex runs in the real path of a detached checkout (#1277)", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-codex-checkout-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const realState = path.join(fs.realpathSync.native(state), "state");
  const checkout = path.join(realState, "checkouts", "verify");
  fs.mkdirSync(checkout, { recursive: true });
  const alias = path.join(state, "state-alias");
  fs.symlinkSync(realState, alias, "dir");
  const { api, client, project } = agentsProjectApi(state);
  const b = paseoBackend(api, { client });
  const confined = [];

  for (const [i, cwd] of [path.join(alias, "checkouts", "verify"), checkout].entries()) {
    const run = `verify-${i}`;
    await b.create(spec({
      run, idempotencyKey: run, provider: "codex", model: "gpt-6.2-sol", mode: "plan",
      cwd, project, worktree: null, worktreeKey: null,
      labels: { "apm.role": "verifier", "apm.run": run },
      preConfine: (dir) => { confined.push(dir); },
    }));
  }

  const directories = api.calls.filter(([action]) => action === "create-workspace").map(([, { source }]) => source.path);
  assert.deepEqual(directories, [checkout, checkout]);
  assert.deepEqual(confined, [checkout, checkout]);
});

test("paseo: the implementer's new worktree, in each mode, is made in the agents project (#931)", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-projects-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const { api, client, project } = agentsProjectApi(state);
  const b = paseoBackend(api, { client });
  const modes = [
    [{ mode: "branch-off", newBranch: "agent/issue-12" }, { action: "branch-off", branchName: "agent/issue-12" }],
    [{ mode: "checkout-branch", branch: "agent/issue-12" }, { action: "checkout", refName: "agent/issue-12" }],
    [{ mode: "checkout-pr", prNumber: 30 }, { action: "checkout", githubPrNumber: 30, checkoutSource: { kind: "change_request", number: 30 } }],
  ];
  for (const [i, [worktree]] of modes.entries()) {
    await b.create(spec({ run: `r${i}`, idempotencyKey: `r${i}`, worktreeKey: `issue-${i}`, worktree, project }));
  }
  const made = api.calls.filter((c) => c[0] === "create-workspace").map((c) => c[1].source);
  assert.deepEqual(made, modes.map(([, want]) => ({ kind: "worktree", cwd: "/repo", projectId: "p-agents", ...want })));
  assert.deepEqual(client.calls, [["add", project.root], ["rename", "p-agents", "widgets/agents"]], "the project is made once");
});

test("paseo: an existing worktree is attached to the agents project, not the primary project (#931)", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-projects-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const { api, client, project } = agentsProjectApi(state);
  const b = paseoBackend(api, { client });
  await b.create(spec({ worktree: { mode: "existing", path: "/wt/issue-12", branch: "agent/issue-12" }, project }));
  assert.deepEqual(api.calls.find((c) => c[0] === "create-workspace")[1].source, { kind: "directory", path: "/wt/issue-12", projectId: "p-agents" });
});

test("paseo: the supervisor's workspace is a directory workspace of the primary project, and no project is made (#931)", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-projects-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const { api, client } = agentsProjectApi(state);
  api.workspaces.list = async () => ({ entries: [], pageInfo: { hasMore: false } });
  const b = paseoBackend(api, { client });
  await b.create(spec({ worktree: null, worktreeKey: "supervisor", primaryProject: true, workspaceTitle: "APM/Supervisor" }));
  assert.deepEqual(api.calls.find((c) => c[0] === "create-workspace")[1].source, { kind: "directory", path: "/repo", projectId: "p-main" });
  assert.deepEqual(client.calls, [], "no project is made or renamed");
  assert.ok(api.calls.some((c) => c[0] === "set-title" && c[2] === "APM/Supervisor"));
});

test("paseo: the supervisor does not rename a workspace Paseo already had on the repository root (#931)", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-projects-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const { api, client } = agentsProjectApi(state);
  // The fake's create returns wks-1: the maintainer's own workspace is already listed on the folder.
  api.workspaces.list = async () => ({ entries: [{ id: "wks-1", workspaceDirectory: "/repo", projectId: "p-main" }], pageInfo: { hasMore: false } });
  const b = paseoBackend(api, { client });
  await b.create(spec({ worktree: null, worktreeKey: "supervisor", primaryProject: true, workspaceTitle: "APM/Supervisor" }));
  assert.equal(api.calls.some((c) => c[0] === "set-title"), false);
});

test("paseo: with no Paseo project on the repository root the supervisor starts in the folder, as before (#931)", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-projects-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const { api, client } = agentsProjectApi(state);
  api.projects = { list: async () => ({ projects: [] }) };
  const b = paseoBackend(api, { client });
  await b.create(spec({ worktree: null, worktreeKey: "supervisor", primaryProject: true, workspaceTitle: "APM/Supervisor" }));
  assert.equal(api.calls.some((c) => c[0] === "create-workspace"), false);
  assert.deepEqual(api.calls.find((c) => c[0] === "create")[1].cwd, "/repo");
});

test("paseo: a new worktree the daemon will not make in the agents project is made without it (#931)", async (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-projects-"));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const { api, client, project } = agentsProjectApi(state);
  const create = api.workspaces.create;
  api.workspaces.create = async (o) => {
    if (o.source.projectId) throw new Error("projectId is not a git repository");
    return create(o);
  };
  const logs = [];
  const b = paseoBackend(api, { client, log: (m) => logs.push(m) });
  const h = await b.create(spec({ project }));
  assert.ok(h.workspaceId);
  const made = api.calls.filter((c) => c[0] === "create-workspace").map((c) => c[1]);
  assert.deepEqual(made[0].source, { kind: "worktree", cwd: "/repo", action: "branch-off", branchName: "agent/issue-12" });
  assert.equal(made[0].idempotencyKey, "r1:workspace:plain");
  assert.ok(logs.some((m) => /made without it/.test(m)));
});

test("paseo: a checkout that must join the agents project is refused when the backend has no daemon client", async () => {
  const b = paseoBackend(fakeApi());
  const project = { name: "widgets/agents", root: "/state/projects/agents" };
  await assert.rejects(b.create(spec({ cwd: "/state/checkouts/r1", worktree: null, worktreeKey: null, project })), /no daemon client/);
});

test("paseo: status is null when the daemon says the agent is not found, and every other error still throws", async () => {
  const fail = (message) => ({ agents: { ref: () => ({ refresh: async () => { throw new Error(message); } }) } });
  assert.equal(await paseoBackend(fail("Agent not found: a1")).status({ agentId: "a1" }), null);
  assert.equal(await paseoBackend(fail("no such agent a1")).status({ agentId: "a1" }), null);
  await assert.rejects(paseoBackend(fail("request timed out")).status({ agentId: "a1" }), /request timed out/);
});

test("paseo skillsLoaded: a Skill call and an agy SKILL.md read are loads; older entries, other reads and duplicates are not (#1026)", async () => {
  const dirs = ["/home/u/.gemini/config/skills", "/repo/.agents/skills"];
  const entries = [
    { turnId: "t0", item: { type: "tool_call", name: "Skill", detail: { type: "unknown", input: { skill: "old-skill" } } }, timestamp: "2026-12-06T09:00:00Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Skill", detail: { type: "unknown", input: { skill: "apm-work-issue" } } }, timestamp: "2026-12-06T10:00:01Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Read", detail: { type: "read", filePath: "/home/u/.gemini/config/skills/asd-ste100/SKILL.md" } }, timestamp: "2026-12-06T10:00:02Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Read", detail: { type: "read", filePath: "/elsewhere/skills/other/SKILL.md" } }, timestamp: "2026-12-06T10:00:03Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Read", detail: { type: "read", filePath: "/repo/README.md" } }, timestamp: "2026-12-06T10:00:04Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Skill", detail: { type: "unknown", input: { skill: "apm-work-issue" } } }, timestamp: "2026-12-06T10:00:05Z" },
  ];
  entries.push(
    { turnId: "t1", item: { type: "tool_call", name: "Skill", status: "failed", detail: { type: "unknown", input: { skill: "wrong-name" } } }, timestamp: "2026-12-06T10:00:06Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Skill", status: "canceled", detail: { type: "unknown", input: { skill: "denied-skill" } } }, timestamp: "2026-12-06T10:00:07Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Read", status: "failed", detail: { type: "read", filePath: "/repo/.agents/skills/missing/SKILL.md" } }, timestamp: "2026-12-06T10:00:08Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "sed -n 1,200p .agents/skills/codex-skill/SKILL.md" } }, timestamp: "2026-12-06T10:00:09Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "cat /home/u/.gemini/config/skills/abs-skill/SKILL.md" } }, timestamp: "2026-12-06T10:00:10Z" },
    { turnId: "t1", item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "cat /elsewhere/skills/other/SKILL.md; ls .agents/skills" } }, timestamp: "2026-12-06T10:00:11Z" },
  );
  const api = fakeApi({ agents: [{ id: "a1", labels: {}, status: "idle", pendingPermissions: [] }] });
  api.setTimeline("a1", entries);
  const got = await paseoBackend(api).skillsLoaded({ agentId: "a1" }, { since: "2026-12-06T10:00:00Z", skillsDirs: dirs });
  assert.deepEqual(got.skills, [
    { name: "apm-work-issue", via: "skill-tool", at: "2026-12-06T10:00:01Z" },
    { name: "asd-ste100", via: "skill-file", at: "2026-12-06T10:00:02Z" },
    { name: "codex-skill", via: "skill-file", at: "2026-12-06T10:00:09Z" },
    { name: "abs-skill", via: "skill-file", at: "2026-12-06T10:00:10Z" },
  ]);
  assert.equal(got.truncated, false);
});

test("paseo skillsLoaded: a Codex shell read through ~/, $HOME/ or a {a,b} list records each skill; other folders do not (#2395)", async () => {
  const sh = (command, at) => ({ turnId: "t1", timestamp: at, item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command } } });
  const saved = process.env.HOME;
  process.env.HOME = "/home/u";
  try {
    const api = fakeApi({ agents: [{ id: "a1", labels: {}, status: "idle", pendingPermissions: [] }] });
    api.setTimeline("a1", [
      sh("cat ~/.agents/skills/apm-work-issue/SKILL.md", "2026-12-28T10:00:01Z"),
      sh("cat $HOME/.agents/skills/ponytail-review/SKILL.md", "2026-12-28T10:00:02Z"),
      sh("head -40 ~/.agents/skills/asd-ste100/SKILL.md", "2026-12-28T10:00:03Z"),
      sh("cat ${HOME}/.agents/skills/braced-home/SKILL.md", "2026-12-28T10:00:04Z"),
      sh("sed -n 1,200p ~/.agents/skills/{brace-a,brace-b}/SKILL.md", "2026-12-28T10:00:05Z"),
      sh("cat ~/.agents/skills/two-a/SKILL.md ~/.agents/skills/two-b/SKILL.md", "2026-12-28T10:00:06Z"),
      sh("cat ~/.agents/skills/*/SKILL.md", "2026-12-28T10:00:07Z"),
      sh("cat ~/other/skills/outside/SKILL.md", "2026-12-28T10:00:08Z"),
      sh("cat /elsewhere/.agents/skills/outside2/SKILL.md", "2026-12-28T10:00:09Z"),
      sh("cat ~/.agents/skills/slash-ok/SKILL.md /.agents/skills/slash-out/SKILL.md", "2026-12-28T10:00:10Z"),
      sh('cat "$HOME/.agents/skills/{quoted-a,quoted-b}/SKILL.md"', "2026-12-28T10:00:11Z"),
    ]);
    const got = await paseoBackend(api).skillsLoaded({ agentId: "a1" }, { since: "2026-12-28T10:00:00Z", skillsDirs: ["~/.agents/skills"], provider: "codex" });
    assert.deepEqual(
      got.skills.map((s) => s.name),
      ["apm-work-issue", "ponytail-review", "asd-ste100", "braced-home", "brace-a", "brace-b", "two-a", "two-b", "slash-ok"],
    );
    assert.ok(got.skills.every((s) => s.via === "skill-file"));
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
});

test("paseo skillsLoaded: a Claude Skill call stores the name in detail.label (plain_text, no input) (#1047)", async () => {
  const plain = (name, label, status, at) => ({
    turnId: "t1",
    item: { type: "tool_call", callId: "c", name, status, error: null, detail: { type: "plain_text", label, icon: "sparkles", text: `Launching skill: ${label}` } },
    timestamp: at,
  });
  const api = fakeApi({ agents: [{ id: "a1", labels: {}, status: "idle", pendingPermissions: [] }] });
  api.setTimeline("a1", [
    plain("Skill", "apm-plan-issue", "completed", "2026-12-06T10:00:01Z"),
    plain("Skill", "figma:figma-use", "completed", "2026-12-06T10:00:02Z"),
    plain("Skill", "failed-skill", "failed", "2026-12-06T10:00:03Z"),
    plain("Skill", "canceled-skill", "canceled", "2026-12-06T10:00:04Z"),
    plain("Bash", "not-a-skill", "completed", "2026-12-06T10:00:05Z"),
  ]);
  const got = await paseoBackend(api).skillsLoaded({ agentId: "a1" }, { since: "2026-12-06T10:00:00Z" });
  assert.deepEqual(got.skills, [
    { name: "apm-plan-issue", via: "skill-tool", at: "2026-12-06T10:00:01Z" },
    { name: "figma:figma-use", via: "skill-tool", at: "2026-12-06T10:00:02Z" },
  ]);
});

test("paseo skillsLoaded: pages backward until an entry older than since, and marks a read that hits the page cap truncated (#1026)", async () => {
  const pages = [
    { entries: [{ item: { type: "tool_call", name: "Skill", detail: { input: { skill: "b" } } }, timestamp: "2026-12-06T10:05:00Z" }], hasOlder: true, startCursor: { seq: 2 } },
    { entries: [{ item: { type: "tool_call", name: "Skill", detail: { input: { skill: "a" } } }, timestamp: "2026-12-06T10:01:00Z" }], hasOlder: true, startCursor: { seq: 1 } },
    { entries: [{ item: { type: "tool_call", name: "Skill", detail: { input: { skill: "too-old" } } }, timestamp: "2026-12-06T08:00:00Z" }], hasOlder: false, startCursor: null },
  ];
  const seen = [];
  const mk = (list) => ({ agents: { ref: () => ({ timeline: { refetch: async (o) => (seen.push(o), list(seen.length - 1)) } }) } });
  const b = paseoBackend({ ...fakeApi(), ...mk((i) => pages[i]) });
  const got = await b.skillsLoaded({ agentId: "a1" }, { since: "2026-12-06T10:03:00Z" });
  assert.deepEqual(got.skills.map((s) => s.name), ["b"]);
  assert.deepEqual(seen.map((o) => [o.direction, o.cursor?.seq ?? null]), [["tail", null], ["before", 2]], "stops at the page whose oldest entry is before since");
  seen.length = 0;
  const endless = paseoBackend({ ...fakeApi(), ...mk(() => ({ entries: [{ item: { type: "assistant_message", text: "x" }, timestamp: "2026-12-06T10:30:00Z" }], hasOlder: true, startCursor: { seq: 1 } })) });
  assert.equal((await endless.skillsLoaded({ agentId: "a1" }, { since: "2026-12-06T10:00:00Z" })).truncated, true);
});

test("paseo skillsLoaded: replays real agy and muse Paseo timeline fixtures and ignores failed/canceled/older entries (#1353)", async () => {
  // Real agy timeline fixture (read_file of SKILL.md under ~/.gemini/skills and ~/.gemini/config/skills).
  const agyDirs = ["/Users/u/.gemini/config/skills", "/repo/.agents/skills", "/Users/u/.gemini/skills", "/Users/u/.agents/skills"];
  const agyEntries = [
    { turnId: "acp:t0", timestamp: "2026-12-21T12:40:00.000Z", item: { type: "tool_call", name: "read_file", status: "completed", detail: { type: "read", filePath: "/Users/u/.gemini/config/skills/too-old/SKILL.md" } } },
    { turnId: "acp:t1", timestamp: "2026-12-21T12:45:57.071Z", item: { type: "tool_call", name: "read_file", status: "completed", detail: { type: "read", filePath: "/Users/u/.gemini/skills/apm-work-issue/SKILL.md" } } },
    { turnId: "acp:t1", timestamp: "2026-12-21T12:45:57.076Z", item: { type: "tool_call", name: "read_file", status: "completed", detail: { type: "read", filePath: "/Users/u/.gemini/config/skills/asd-ste100/SKILL.md" } } },
    { turnId: "acp:t1", timestamp: "2026-12-21T12:46:45.704Z", item: { type: "tool_call", name: "read_file", status: "completed", detail: { type: "read", filePath: "/Users/u/.gemini/config/skills/ponytail-review/SKILL.md" } } },
    { turnId: "acp:t1", timestamp: "2026-12-21T12:46:50.000Z", item: { type: "tool_call", name: "read_file", status: "failed", detail: { type: "read", filePath: "/Users/u/.gemini/config/skills/failed-skill/SKILL.md" } } },
    { turnId: "acp:t1", timestamp: "2026-12-21T12:46:51.000Z", item: { type: "tool_call", name: "read_file", status: "canceled", detail: { type: "read", filePath: "/Users/u/.gemini/config/skills/canceled-skill/SKILL.md" } } },
  ];
  const api = fakeApi({ agents: [{ id: "a-agy", labels: {}, status: "idle", pendingPermissions: [] }, { id: "a-muse", labels: {}, status: "idle", pendingPermissions: [] }] });
  api.setTimeline("a-agy", agyEntries);
  const agyGot = await paseoBackend(api).skillsLoaded({ agentId: "a-agy" }, { since: "2026-12-21T12:45:50.000Z", skillsDirs: agyDirs, provider: "agy:gemini" });
  assert.deepEqual(agyGot, {
    skills: [
      { name: "apm-work-issue", via: "skill-file", at: "2026-12-21T12:45:57.071Z" },
      { name: "asd-ste100", via: "skill-file", at: "2026-12-21T12:45:57.076Z" },
      { name: "ponytail-review", via: "skill-file", at: "2026-12-21T12:46:45.704Z" },
    ],
    truncated: false,
  });

  // Tilde-prefixed skillsDir from a profile (e.g. "~/.gemini/config/skills") still matches absolute file paths.
  const home = process.env.HOME || "/Users/u";
  api.setTimeline("a-agy", [
    { turnId: "acp:t1", timestamp: "2026-12-21T12:45:57.076Z", item: { type: "tool_call", name: "read_file", status: "completed", detail: { type: "read", filePath: `${home}/.gemini/config/skills/asd-ste100/SKILL.md` } } },
  ]);
  const tildeGot = await paseoBackend(api).skillsLoaded({ agentId: "a-agy" }, { since: "2026-12-21T12:45:50.000Z", skillsDirs: ["~/.gemini/config/skills"], provider: "agy:gemini" });
  assert.deepEqual(tildeGot.skills, [{ name: "asd-ste100", via: "skill-file", at: "2026-12-21T12:45:57.076Z" }]);

  // Real muse timeline fixture (read tool call with filePath: "read_skill" and <read-skill-result name="..." status="ok">).
  const museEntry = (name, status, callStatus, at) => ({
    turnId: "t1",
    timestamp: at,
    item: {
      type: "tool_call",
      name: "read",
      status: callStatus,
      metadata: { kind: "read", title: "read_skill" },
      detail: {
        type: "read",
        filePath: "read_skill",
        content: `<read-skill-result name="${name}" status="${status}">\n<metadata>\npath: /Users/u/.agents/skills/${name}/SKILL.md\n</metadata>\n</read-skill-result>`,
      },
    },
  });
  api.setTimeline("a-muse", [
    museEntry("old-skill", "ok", "completed", "2026-12-21T11:00:00.000Z"),
    museEntry("apm-work-issue", "ok", "completed", "2026-12-21T11:31:29.538Z"),
    museEntry("asd-ste100", "ok", "completed", "2026-12-21T11:33:07.626Z"),
    museEntry("missing-skill", "error", "completed", "2026-12-21T11:34:00.000Z"),
    museEntry("failed-skill", "ok", "failed", "2026-12-21T11:35:00.000Z"),
    museEntry("canceled-skill", "ok", "canceled", "2026-12-21T11:36:00.000Z"),
    museEntry("asd-ste100", "ok", "completed", "2026-12-21T11:37:00.000Z"),
  ]);
  const museGot = await paseoBackend(api).skillsLoaded({ agentId: "a-muse" }, { since: "2026-12-21T11:30:00.000Z", provider: "muse" });
  assert.deepEqual(museGot, {
    skills: [
      { name: "apm-work-issue", via: "skill-tool", at: "2026-12-21T11:31:29.538Z" },
      { name: "asd-ste100", via: "skill-tool", at: "2026-12-21T11:33:07.626Z" },
    ],
    truncated: false,
  });
});

test("paseo skillsLoaded: returns null for unsupported/unobservable providers and [] for supported providers with no loads (#1353)", async () => {
  const api = fakeApi({ agents: [{ id: "a1", labels: {}, status: "idle", pendingPermissions: [] }] });
  api.setTimeline("a1", []);
  const b = paseoBackend(api);
  assert.equal(await b.skillsLoaded({ agentId: "a1" }, { since: "2026-12-21T10:00:00Z", provider: "opencode" }), null);
  assert.equal(await b.skillsLoaded({ agentId: "a1" }, { since: "2026-12-21T10:00:00Z", provider: "custom-cli" }), null);
  assert.deepEqual(await b.skillsLoaded({ agentId: "a1" }, { since: "2026-12-21T10:00:00Z", provider: "agy:gemini" }), { skills: [], truncated: false });
  assert.deepEqual(await b.skillsLoaded({ agentId: "a1" }, { since: "2026-12-21T10:00:00Z", provider: "muse" }), { skills: [], truncated: false });
});

test("withPaseo closes the connection on a return and on a throw, and skips close when there is none (#1631)", async () => {
  let closed = 0;
  const connect = async () => ({ close: async () => { closed++; } });
  assert.equal(await withPaseo(connect, async () => "done"), "done");
  assert.equal(closed, 1);
  await assert.rejects(withPaseo(connect, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(closed, 2);
  assert.equal(await withPaseo(async () => null, async (p) => p), null, "no connection, nothing to close");
  await assert.rejects(withPaseo(async () => { throw new Error("no daemon"); }, async () => "never"), /no daemon/);
  assert.equal(closed, 2);
});

test("paseo eviction: status() not-found and archive() forget subscriptions, failures and history (#1666)", async () => {
  let unsubCount = 0;
  let notFound = false;
  const agents = [
    { id: "a1", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, status: "error", pendingPermissions: [], archivedAt: null, updatedAt: "2026-12-23T10:00:00Z" },
    { id: "a2", labels: { "apm.repo": "acme/widgets", "apm.run": "r2" }, status: "error", pendingPermissions: [], archivedAt: null, updatedAt: "2026-12-23T10:00:00Z" },
  ];
  const base = fakeApi({ agents });
  const origRef = base.agents.ref;
  base.agents.ref = (id) => {
    const r = origRef(id);
    return {
      ...r,
      refresh: async () => {
        if (id === "a1" && notFound) throw new Error("Agent not found: a1");
        return r.refresh();
      },
      timeline: {
        ...r.timeline,
        subscribe: (handler) => {
          const off = r.timeline.subscribe(handler);
          return () => { unsubCount++; off(); };
        },
      },
    };
  };
  base.setTimeline("a1", [{ turnId: "t1", item: { type: "error", message: "boom-1" }, timestamp: "T1" }]);
  base.setTimeline("a2", [{ turnId: "t1", item: { type: "error", message: "boom-2" }, timestamp: "T1" }]);
  const b = paseoBackend(base);

  // Populate subscriptions + history for a1 (no live failure yet, so history caches the timeline error).
  assert.equal((await b.status({ agentId: "a1" })).lastFailure.error, "boom-1");
  assert.equal(base.calls.filter((c) => c[0] === "timeline" && c[1] === "a1").length, 1);
  // Second status uses history cache (no new timeline fetch).
  assert.equal((await b.status({ agentId: "a1" })).lastFailure.error, "boom-1");
  assert.equal(base.calls.filter((c) => c[0] === "timeline" && c[1] === "a1").length, 1);
  // Also populate failures map via live turn_failed.
  base.emitTimeline("a1", { type: "turn_failed", provider: "claude", error: "live-err", turnId: "t2" });
  assert.equal((await b.status({ agentId: "a1" })).lastFailure.error, "live-err");

  // Delete a1 -> status() gets not-found -> unsubscribes and forgets failures + history.
  notFound = true;
  assert.equal(await b.status({ agentId: "a1" }), null);
  assert.equal(unsubCount, 1);
  assert.equal(base.timelineHandlers.has("a1"), false);

  // Re-appearing with same updatedAt and clean timeline must re-fetch timeline (history gone) and show no stale live failure.
  notFound = false;
  base.setTimeline("a1", [{ turnId: "t3", item: { type: "assistant_message", text: "ok" }, timestamp: "T3" }]);
  assert.equal((await b.status({ agentId: "a1" })).lastFailure, null);
  assert.equal(base.calls.filter((c) => c[0] === "timeline" && c[1] === "a1").length, 2);

  // archive() also forgets subscriptions, failures and history.
  assert.equal((await b.status({ agentId: "a2" })).lastFailure.error, "boom-2");
  base.emitTimeline("a2", { type: "turn_failed", provider: "claude", error: "live-err-2", turnId: "t2" });
  await b.archive({ agentId: "a2" });
  assert.equal(base.timelineHandlers.has("a2"), false);
  base.setTimeline("a2", [{ turnId: "t3", item: { type: "assistant_message", text: "ok" }, timestamp: "T3" }]);
  assert.equal((await b.status({ agentId: "a2" })).lastFailure, null);
  assert.equal(base.calls.filter((c) => c[0] === "timeline" && c[1] === "a2").length, 2);
});

test("paseo eviction: complete list() forgets missing in-scope agents and keeps out-of-scope or unknown-label agents (#1666)", async () => {
  const agents = [
    { id: "a-in", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, status: "running", pendingPermissions: [], archivedAt: null },
    { id: "a-other-run", labels: { "apm.repo": "acme/widgets", "apm.run": "r2" }, status: "running", pendingPermissions: [], archivedAt: null },
    { id: "a-other-repo", labels: { "apm.repo": "other/repo", "apm.run": "r1" }, status: "running", pendingPermissions: [], archivedAt: null },
  ];
  const api = fakeApi({ agents });
  const b = paseoBackend(api);

  // Watch all three with known labels via list({}).
  await b.list({ labels: {} });
  assert.deepEqual([...api.timelineHandlers.keys()].sort(), ["a-in", "a-other-repo", "a-other-run"]);

  // Watch a fourth agent with unknown labels (status() throws a transient error before view() learns its labels).
  const origRef = api.agents.ref;
  api.agents.ref = (id) => {
    const r = origRef(id);
    if (id !== "a-unknown") return r;
    return { ...r, refresh: async () => { throw new Error("transient timeout"); } };
  };
  await assert.rejects(b.status({ agentId: "a-unknown" }), /transient timeout/);
  assert.equal(api.timelineHandlers.has("a-unknown"), true);

  // Remove a-in, a-other-run, and a-other-repo from the daemon, then list only repo=acme/widgets with runs=[{ session: { originRun: "r1" } }].
  agents.length = 0;
  await b.list({ labels: { "apm.repo": "acme/widgets" }, runs: [{ run: "r1-child", session: { originRun: "r1" } }] });
  assert.equal(api.timelineHandlers.has("a-in"), false, "in-scope missing agent is forgotten");
  assert.equal(api.timelineHandlers.has("a-other-run"), true, "agent from another run stays watched");
  assert.equal(api.timelineHandlers.has("a-other-repo"), true, "agent from another repo stays watched");
  assert.equal(api.timelineHandlers.has("a-unknown"), true, "agent with unknown labels is never forgotten by a list");

  // List repo=acme/widgets without runs -> a-other-run is now in scope and forgotten; a-other-repo stays.
  await b.list({ labels: { "apm.repo": "acme/widgets" } });
  assert.equal(api.timelineHandlers.has("a-other-run"), false);
  assert.equal(api.timelineHandlers.has("a-other-repo"), true);

  // List with empty labels ({}) covers every watched agent with known labels -> a-other-repo is forgotten; a-unknown stays.
  await b.list({ labels: {} });
  assert.equal(api.timelineHandlers.has("a-other-repo"), false);
  assert.equal(api.timelineHandlers.has("a-unknown"), true);
});

test("paseo eviction: failed/partial list forgets nothing, and create() during a list keeps its subscription (#1666)", async () => {
  const agents = [
    { id: "a1", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, status: "running", pendingPermissions: [], archivedAt: null },
  ];
  const api = fakeApi({ agents });
  let mode = "ok";
  let releaseList;
  const origList = api.agents.list;
  api.agents.list = async (o) => {
    if (mode === "transport") throw new Error("socket closed");
    if (mode === "max-pages") return { entries: [], pageInfo: { hasMore: true, nextCursor: "next" } };
    if (mode === "partial-page2") {
      if (!o.page?.cursor) return { entries: [], pageInfo: { hasMore: true, nextCursor: "p2" } };
      throw new Error("page 2 failed");
    }
    if (mode === "pause") {
      await new Promise((resolve) => { releaseList = resolve; });
      return { entries: [], pageInfo: { hasMore: false } };
    }
    return origList(o);
  };
  // Frozen clock proves the list-vs-create guard does not depend on wall-clock ticks.
  const b = paseoBackend(api, { now: () => 1_700_000_000_000 });
  await b.list({ labels: { "apm.repo": "acme/widgets" } });
  api.emitTimeline("a1", { type: "turn_failed", provider: "claude", error: "keep-me", turnId: "t1" });
  agents.length = 0;

  mode = "transport";
  await assert.rejects(b.list({ labels: { "apm.repo": "acme/widgets" } }), /socket closed/);
  assert.equal(api.timelineHandlers.has("a1"), true);

  mode = "max-pages";
  await assert.rejects(b.list({ labels: { "apm.repo": "acme/widgets" } }), /more than 5000 agents/);
  assert.equal(api.timelineHandlers.has("a1"), true);

  mode = "partial-page2";
  await assert.rejects(b.list({ labels: { "apm.repo": "acme/widgets" } }), /page 2 failed/);
  assert.equal(api.timelineHandlers.has("a1"), true);

  // Confirm failure entry survived all failed/partial lists.
  agents.push({ id: "a1", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, status: "idle", pendingPermissions: [], archivedAt: null });
  assert.equal((await b.status({ agentId: "a1" })).lastFailure.error, "keep-me");

  // Start a list(), then create() a new agent while the list is in flight; when the list finishes without the new agent,
  // a1 (subscribed before the list) is forgotten, while the newly created agent keeps its subscription.
  agents.length = 0;
  mode = "pause";
  const pendingList = b.list({ labels: { "apm.repo": "acme/widgets" } });
  // create() calls reusableWorkspace -> listAgents; temporarily let non-paused calls through by switching mode after pause starts.
  mode = "ok";
  const created = await b.create(spec({ run: "r-new", idempotencyKey: "r-new", labels: { "apm.repo": "acme/widgets", "apm.role": "implementer", "apm.run": "r-new" } }));
  releaseList();
  await pendingList;
  assert.equal(api.timelineHandlers.has("a1"), false, "older missing agent is forgotten");
  assert.equal(api.timelineHandlers.has(created.agentId), true, "agent created during list keeps its subscription");
});

test("paseo eviction: manualRefreshAt drops expired and absent report ids while keeping the 15-minute throttle (#1666)", async () => {
  let currentNow = Date.parse("2026-12-23T12:00:00Z");
  const refreshCalls = [];
  let reports = [
    { id: "rep-a", sourceId: "agy", refresh: "manual", fetchedAt: "2026-12-23T11:00:00Z", report: { status: "available", windows: [] } },
    { id: "rep-b", sourceId: "agy", refresh: "manual", fetchedAt: "2026-12-23T11:00:00Z", report: { status: "available", windows: [] } },
  ];
  const client = {
    listUsageReports: async (opts) => {
      if (opts?.forceRefresh) {
        refreshCalls.push(opts.reportIds);
        return { reports };
      }
      return { reports };
    },
  };
  const b = paseoBackend(fakeApi(), { client, now: () => currentNow });

  // First call: both stale reports are force-refreshed and recorded in manualRefreshAt.
  const u1 = await b.usage();
  assert.deepEqual(refreshCalls, [["rep-a", "rep-b"]]);
  assert.deepEqual(u1.manualRefreshAt, { "rep-a": currentNow, "rep-b": currentNow });

  // 5 minutes later: rep-b disappeared from the payload; rep-a is still within the 15-minute throttle window.
  currentNow += 5 * 60_000;
  reports = [
    { id: "rep-a", sourceId: "agy", refresh: "manual", fetchedAt: "2026-12-23T11:00:00Z", report: { status: "available", windows: [] } },
  ];
  const u2 = await b.usage();
  assert.equal(refreshCalls.length, 1, "throttle still blocks force-refreshing rep-a within 15 minutes");
  assert.deepEqual(Object.keys(u2.manualRefreshAt), ["rep-a"], "rep-b absent from payload was evicted");

  // At 15 minutes (MANUAL_USAGE_REFRESH_MS): rep-a is now fresh in the payload, and its expired entry is dropped.
  currentNow = Date.parse("2026-12-23T12:00:00Z") + MANUAL_USAGE_REFRESH_MS;
  reports = [
    { id: "rep-a", sourceId: "agy", refresh: "manual", fetchedAt: new Date(currentNow).toISOString(), report: { status: "available", windows: [] } },
  ];
  const u3 = await b.usage();
  assert.equal(refreshCalls.length, 1, "fresh report needs no force-refresh");
  assert.equal(u3.manualRefreshAt, undefined, "expired entry was evicted, leaving manualRefreshAt empty");

  // A stale report after MANUAL_USAGE_REFRESH_MS is force-refreshed again.
  reports = [
    { id: "rep-a", sourceId: "agy", refresh: "manual", fetchedAt: "2026-12-23T11:00:00Z", report: { status: "available", windows: [] } },
  ];
  const u4 = await b.usage();
  assert.equal(refreshCalls.length, 2);
  assert.deepEqual(u4.manualRefreshAt, { "rep-a": currentNow });
});

test("paseo dispose(): unsubscribes all timelines (ignoring throws), clears every map, and is idempotent (#1666)", async () => {
  const unsubCalls = [];
  let cliRuns = 0;
  let currentNow = Date.parse("2026-12-23T12:00:00Z");
  const agents = [
    { id: "a1", labels: { "apm.repo": "acme/widgets", "apm.run": "r1" }, status: "error", pendingPermissions: [], archivedAt: null, updatedAt: "2026-12-23T10:00:00Z" },
    { id: "a2", labels: { "apm.repo": "acme/widgets", "apm.run": "r2" }, status: "running", pendingPermissions: [], archivedAt: null, updatedAt: "2026-12-23T10:00:00Z" },
  ];
  const api = fakeApi({ agents });
  const origRef = api.agents.ref;
  api.agents.ref = (id) => {
    const r = origRef(id);
    return {
      ...r,
      timeline: {
        ...r.timeline,
        subscribe: (handler) => {
          const off = r.timeline.subscribe(handler);
          return () => {
            unsubCalls.push(id);
            off();
            if (id === "a1") throw new Error("unsubscribe boom");
          };
        },
      },
    };
  };
  let modeListCalls = 0;
  const origListModes = api.providers.listModes;
  api.providers.listModes = async (p) => { modeListCalls++; return origListModes(p); };
  api.setTimeline("a1", [{ turnId: "t1", item: { type: "error", message: "hist-err" }, timestamp: "T1" }]);
  const client = {
    listUsageReports: async () => ({
      reports: [{ id: "rep-1", sourceId: "agy", refresh: "manual", fetchedAt: "2026-12-23T11:00:00Z", report: { status: "available", windows: [] } }],
    }),
  };
  const b = paseoBackend(api, {
    client,
    now: () => currentNow,
    cliUsage: async () => { cliRuns++; return MUSE_USAGE; },
  });

  // Populate subscriptions, history, failures, models, modes, manualRefreshAt, cliCache.
  await b.list({ labels: { "apm.repo": "acme/widgets" } });
  api.emitTimeline("a1", { type: "turn_failed", provider: "claude", error: "live-err", turnId: "t2" });
  await b.create(spec({ run: "r3", idempotencyKey: "r3" }));
  await b.usage();
  assert.equal(api.timelineHandlers.size, 3);
  assert.equal(api.calls.filter((c) => c[0] === "models").length, 1);
  assert.equal(modeListCalls, 1);
  assert.equal(cliRuns, 1);

  // Dispose once: all 3 unsubscribes run even though a1's throws.
  b.dispose();
  assert.deepEqual(unsubCalls.sort(), ["a1", "a2", "agent-1"]);
  assert.equal(api.timelineHandlers.size, 0);

  // Dispose a second time: idempotent, no unsubscribe runs again.
  b.dispose();
  assert.equal(unsubCalls.length, 3);

  // Verify every map was cleared: failures, history, models, modes, manualRefreshAt, cliCache.
  api.setTimeline("a1", [{ turnId: "t3", item: { type: "assistant_message", text: "clean" }, timestamp: "T3" }]);
  assert.equal((await b.status({ agentId: "a1" })).lastFailure, null);
  assert.equal(api.calls.filter((c) => c[0] === "timeline" && c[1] === "a1").length, 2, "history cache was cleared");
  await b.create(spec({ run: "r4", idempotencyKey: "r4" }));
  assert.equal(api.calls.filter((c) => c[0] === "models").length, 2, "models cache was cleared");
  assert.equal(modeListCalls, 2, "modes cache was cleared");
  const uAfter = await b.usage();
  assert.equal(cliRuns, 2, "cliCache was cleared");
  assert.deepEqual(uAfter.manualRefreshAt, { "rep-1": currentNow }, "manualRefreshAt was cleared and re-populated");
});

test("owners call backend.dispose() before paseo.close() on shutdown (#1666)", async () => {
  const { runSupervisorCli } = await import("../workflow/lib/supervisor-cli.mjs");
  const { handbackCli } = await import("../workflow/lib/engine/handback-check.mjs");
  const { runEngineActionCli } = await import("../workflow/lib/engine/cli.mjs");

  // 1. supervisor-cli.mjs: answer
  const supOrder = [];
  await runSupervisorCli({
    sub: "answer",
    rest: ["r1", "req1", "allow", "--reason", "ok"],
    root: "/tmp/no-repo",
    dir: "/tmp/no-dir",
    paseoAgentId: null,
    flag: () => false,
    option: () => "",
    fail: () => 1,
    ctx: () => ({ config: {} }),
    configStore: () => ({}),
    print: () => {},
    errPrint: () => {},
    withBackend: (opts, fn) => factoryWithBackend({
      ...opts,
      connect: async () => ({ api: {}, client: {}, close: async () => supOrder.push("close") }),
      backendOf: () => ({ dispose: () => supOrder.push("dispose") }),
    }, fn),
  });
  assert.deepEqual(supOrder, ["dispose", "close"]);

  // 2. handback-check.mjs: handbackCli
  const hbOrder = [];
  await handbackCli({
    target: "12",
    flag: (k) => k === "--check",
    option: () => null,
    fail: (m) => { throw new Error(m); },
    ctx: () => ({ config: { root: "/tmp/no-repo", maintainers: [] }, gh: {} }),
    dirOf: () => "/tmp/no-dir",
    login: () => "stranger",
    env: {},
    withBackend: (opts, fn) => factoryWithBackend({
      ...opts,
      connect: async () => ({ api: {}, client: {}, close: async () => hbOrder.push("close") }),
      backendOf: () => ({ dispose: () => hbOrder.push("dispose") }),
    }, fn),
    makeEngine: (backend) => ({ config: { root: "/tmp/no-repo", maintainers: [] }, backends: { paseo: backend } }),
    print: () => {},
    errPrint: () => {},
  });
  assert.deepEqual(hbOrder, ["dispose", "close"]);

  // 3. workflow/lib/engine/cli.mjs: runEngineActionCli disposes the backend before close on both withBackend paths.
  const cliOrder = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-paseo-cli-"));
  try {
    const { filesState } = await import("../workflow/lib/engine/state/index.mjs");
    const { createRun } = await import("../workflow/lib/engine/runs.mjs");
    const state = filesState(tmpDir);
    createRun(state, {
      v: 2, run: "r-dispose", role: "implementer", provider: "claude", state: "waiting",
      ref: { issue: 1 }, cwd: tmpDir, backend: { kind: "paseo", agentId: "a-dispose" },
      times: { admitted: "2026-12-23T12:00:00Z" },
      permissions: { req1: "pending" },
      asks: { req1: { subject: "x", rule: "r", at: "2026-12-23T12:00:00Z" } },
    });
    const out = await runEngineActionCli({
      sub: "cancel",
      id: "r-dispose",
      dir: tmpDir,
      root: tmpDir,
      by: "alice",
      option: (_k, def = null) => def,
      flag: () => false,
      fail: (m) => { throw new Error(m); },
      connect: async () => ({ api: {}, client: {}, close: async () => cliOrder.push("close") }),
      backendOf: () => ({ archive: async () => {}, dispose: () => cliOrder.push("dispose") }),
      loadConfig: () => ({ root: tmpDir }),
      store: {},
    });
    assert.match(out, /run r-dispose cancelled/);
    assert.deepEqual(cliOrder, ["dispose", "close"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. withBackend disposes before withPaseo closes on both return and throw, and all 7 direct CLI sites use it.
  const wbOrder = [];
  await withPaseo(async () => ({ close: async () => wbOrder.push("close") }), () => withBackend({ dispose: () => wbOrder.push("dispose") }, async () => "ok"));
  assert.deepEqual(wbOrder, ["dispose", "close"]);
  wbOrder.length = 0;
  await assert.rejects(withPaseo(async () => ({ close: async () => wbOrder.push("close") }), () => withBackend({ dispose: () => wbOrder.push("dispose") }, async () => { throw new Error("fail"); })), /fail/);
  assert.deepEqual(wbOrder, ["dispose", "close"]);
  // The seven CLI sites that open a backend themselves: merge (workflow/lib/cli/work.mjs), broker, tick and project
  // (workflow/lib/cli/engine.mjs), and pause, resume and quota restored (workflow/lib/cli/config.mjs).
  const sites = { "../workflow/lib/cli/work.mjs": 1, "../workflow/lib/cli/engine.mjs": 3, "../workflow/lib/cli/config.mjs": 3 };
  for (const [file, count] of Object.entries(sites)) {
    const src = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal([...src.matchAll(/withBackend\(/g)].length, count, `${file}: every direct backend site opens through withBackend`);
  }
});

test("ensureDraftWorkspace: creates and titles APM/draft-request in <repo>/agents, reuses live workspace, repairs failed title, avoids archived replay, and requires daemon client", async (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-draft-ws-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateDir = path.join(tmp, "state");
  fs.mkdirSync(stateDir);
  const spec = draftRequestWorkspace(stateDir, "acme/widgets");
  assert.deepEqual(spec, draftRequestSpec(stateDir, "acme/widgets"));
  assert.deepEqual(spec.project, agentProject(stateDir, "acme/widgets"));
  assert.equal(spec.project.name, "widgets/agents");
  assert.equal(spec.title, DRAFT_REQUEST_TITLE);
  assert.equal(spec.path, path.join(stateDir, "requests"));
  assert.equal(fs.existsSync(path.join(spec.path, ".git")), false);

  const projects = [];
  const workspaces = [];
  const byKey = new Map();
  const calls = [];
  let wsSeq = 0;
  let failNextTitle = false;
  let hideArchivedInList = false;
  const api = {
    projects: { list: async () => ({ projects }) },
    workspaces: {
      list: async (opts) => ({
        entries: hideArchivedInList || !opts?.filter?.includeArchived
          ? workspaces.filter((w) => !w.archivedAt)
          : workspaces,
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      create: async (opts) => {
        calls.push(["workspaces.create", opts]);
        // Match real Paseo semantics: a repeated idempotencyKey returns the previously stored workspace.
        if (opts.idempotencyKey && byKey.has(opts.idempotencyKey)) return byKey.get(opts.idempotencyKey);
        const ws = { id: `ws-${++wsSeq}`, name: "requests", workspaceDirectory: opts.source.path, projectId: opts.source.projectId, archivedAt: null };
        workspaces.push(ws);
        if (opts.idempotencyKey) byKey.set(opts.idempotencyKey, ws);
        return ws;
      },
      ref: (id) => ({
        setTitle: async (title) => {
          calls.push(["setTitle", id, title]);
          if (failNextTitle) { failNextTitle = false; throw new Error("title rpc failed"); }
          const ws = workspaces.find((w) => w.id === id);
          if (ws) ws.name = title;
        },
      }),
    },
  };
  const client = {
    addProject: async (root) => {
      calls.push(["addProject", root]);
      const p = { projectId: "proj-agents", projectRootPath: root };
      projects.push(p);
      return { project: p };
    },
    renameProject: async (id, name) => { calls.push(["renameProject", id, name]); },
  };

  // Without a daemon client, throws and creates no project or workspace.
  await assert.rejects(ensureDraftWorkspace({ api, client: null }, spec, "acme/widgets"), /no Paseo daemon client/);
  assert.deepEqual(calls, []);

  // First call creates the agents project, creates the workspace with a per-repo idempotency key, and titles it.
  // Simulate a failed initial setTitle: the workspace still returns, and the next reuse repairs its title.
  failNextTitle = true;
  const first = await ensureDraftWorkspace({ api, client }, spec, "acme/widgets");
  assert.deepEqual(first, { workspaceId: "ws-1", cwd: spec.path });
  assert.equal(fs.existsSync(spec.path), true);
  assert.equal(fs.existsSync(path.join(spec.path, ".git")), false);
  assert.equal(workspaces[0].name, "requests");
  assert.deepEqual(calls, [
    ["addProject", spec.project.root],
    ["renameProject", "proj-agents", "widgets/agents"],
    ["workspaces.create", { source: { kind: "directory", path: spec.path, projectId: "proj-agents" }, idempotencyKey: "apm:draft-request:acme/widgets" }],
    ["setTitle", "ws-1", "APM/draft-request"],
  ]);

  // Second call reuses the live workspace and repairs the title because its listed name was still "requests".
  calls.length = 0;
  const second = await ensureDraftWorkspace({ api, client }, spec, "acme/widgets");
  assert.deepEqual(second, { workspaceId: "ws-1", cwd: spec.path });
  assert.equal(workspaces[0].name, "APM/draft-request");
  assert.deepEqual(calls, [["setTitle", "ws-1", "APM/draft-request"]]);

  // Third call reuses the live workspace without calling workspaces.create or setTitle again.
  calls.length = 0;
  const third = await ensureDraftWorkspace({ api, client }, spec, "acme/widgets");
  assert.deepEqual(third, { workspaceId: "ws-1", cwd: spec.path });
  assert.deepEqual(calls, []);

  // Once the workspace is archived, the idempotency key advances so Paseo's key cache does not replay ws-1.
  workspaces[0].archivedAt = "2026-12-25T10:00:00Z";
  calls.length = 0;
  const fourth = await ensureDraftWorkspace({ api, client }, spec, "acme/widgets");
  assert.deepEqual(fourth, { workspaceId: "ws-2", cwd: spec.path });
  const fourthCreate = calls.find((c) => c[0] === "workspaces.create")[1];
  assert.notEqual(fourthCreate.idempotencyKey, "apm:draft-request:acme/widgets");
  assert.ok(calls.some((c) => c[0] === "setTitle" && c[1] === "ws-2" && c[2] === "APM/draft-request"));

  // Even when a daemon omits archived workspaces from workspaces.list and replays the archived workspace for the
  // initial key, ensureDraftWorkspace detects the archived response and retries once with a fresh key.
  workspaces[1].archivedAt = "2026-12-25T11:00:00Z";
  hideArchivedInList = true;
  calls.length = 0;
  const fifth = await ensureDraftWorkspace({ api, client }, spec, "acme/widgets");
  assert.deepEqual(fifth, { workspaceId: "ws-3", cwd: spec.path });
  const fifthCreates = calls.filter((c) => c[0] === "workspaces.create");
  assert.equal(fifthCreates.length, 2);
  assert.notEqual(fifthCreates[0][1].idempotencyKey, fifthCreates[1][1].idempotencyKey);
  assert.ok(calls.some((c) => c[0] === "setTitle" && c[1] === "ws-3" && c[2] === "APM/draft-request"));
});

test("paseo usage({ force }): force-refreshes matching manual reports within MANUAL_USAGE_REFRESH_MS without changing the tick throttle (#2073)", async () => {
  let currentNow = Date.parse("2026-12-26T04:38:00Z");
  const refreshCalls = [];
  let cachedAgyPct = 98;
  const freshAgyPct = 0;
  const makeReports = () => [
    {
      id: "rep-agy",
      sourceId: "agy",
      refresh: "manual",
      fetchedAt: new Date(currentNow - 2 * 60_000).toISOString(),
      report: { status: "available", windows: [{ id: "5h", label: "5h", usedPct: cachedAgyPct, resetsAt: "2026-12-26T09:00:00Z" }] },
    },
    {
      id: "rep-codex",
      sourceId: "codex",
      refresh: "manual",
      fetchedAt: new Date(currentNow - 2 * 60_000).toISOString(),
      report: { status: "available", windows: [{ id: "5h", label: "5h", usedPct: 40, resetsAt: "2026-12-26T09:00:00Z" }] },
    },
  ];
  const client = {
    listUsageReports: async (opts) => {
      if (opts?.forceRefresh) {
        refreshCalls.push(opts.reportIds);
        cachedAgyPct = freshAgyPct;
        return {
          reports: [
            {
              id: "rep-agy",
              sourceId: "agy",
              refresh: "manual",
              fetchedAt: new Date(currentNow).toISOString(),
              report: { status: "available", windows: [{ id: "5h", label: "5h", usedPct: freshAgyPct, resetsAt: "2026-12-26T09:00:00Z" }] },
            },
          ],
        };
      }
      return { reports: makeReports() };
    },
  };
  const b = paseoBackend(fakeApi(), { client, now: () => currentNow });
  const recentRefreshAt = { "rep-agy": currentNow - 2 * 60_000, "rep-codex": currentNow - 2 * 60_000 };

  // Without force: throttle skips both reports within MANUAL_USAGE_REFRESH_MS.
  const throttled = await b.usage({ providers: ["agy", "codex"], lastManualRefreshAt: recentRefreshAt });
  assert.deepEqual(refreshCalls, []);
  assert.equal(throttled.providers.find((p) => p.providerId === "agy").windows[0].usedPct, 98);

  // With force: ["agy"]: force-refreshes rep-agy even within MANUAL_USAGE_REFRESH_MS, leaving rep-codex untouched.
  const forced = await b.usage({ providers: ["agy"], force: ["agy"], lastManualRefreshAt: recentRefreshAt });
  assert.deepEqual(refreshCalls, [["rep-agy"]]);
  assert.equal(forced.providers.find((p) => p.providerId === "agy").windows[0].usedPct, 0);
  assert.equal(forced.manualRefreshAt["rep-agy"], currentNow);
  assert.equal(forced.manualRefreshAt["rep-codex"], recentRefreshAt["rep-codex"]);

  // A targeted read also refreshes automatic reports by ID.
  const automatic = paseoBackend(fakeApi(), { client: {
    listUsageReports: async (opts) => {
      if (opts?.forceRefresh) refreshCalls.push(opts.reportIds);
      return { reports: makeReports().map((report) => ({ ...report, refresh: "automatic" })) };
    },
  } });
  await automatic.usage({ providers: ["codex"], force: ["codex"] });
  assert.deepEqual(refreshCalls.pop(), ["rep-codex"]);

  // Next tick without force still respects MANUAL_USAGE_REFRESH_MS.
  currentNow += 60_000;
  await b.usage({ providers: ["agy", "codex"], lastManualRefreshAt: forced.manualRefreshAt });
  assert.deepEqual(refreshCalls, [["rep-agy"]]);
});

test("paseo usage({ force }): a failed forced refresh reports forced.error and does not stamp manualRefreshAt (#2073)", async () => {
  const currentNow = Date.parse("2026-12-26T04:38:00Z");
  const priorTs = currentNow - 20 * 60_000;
  const cachedReports = [
    {
      id: "rep-agy",
      sourceId: "antigravity",
      refresh: "manual",
      fetchedAt: new Date(priorTs).toISOString(),
      report: { status: "available", windows: [{ id: "5h", label: "5h", usedPct: 98, resetsAt: "2026-12-26T09:00:00Z" }] },
    },
  ];
  const client = {
    listUsageReports: async (opts) => {
      if (opts?.forceRefresh) throw new Error("credentials expired");
      return { reports: cachedReports };
    },
  };
  const b = paseoBackend(fakeApi(), { client, now: () => currentNow });
  const res = await b.usage({ providers: ["antigravity"], force: ["antigravity"], lastManualRefreshAt: { "rep-agy": priorTs } });
  assert.deepEqual(res.forced, { refreshed: [], error: "credentials expired" });
  assert.equal(res.manualRefreshAt["rep-agy"], priorTs, "failed forced refresh does not advance manualRefreshAt");
});

test("paseo usage({ force }): bypasses CLI_USAGE_TTL_MS for forced CLI-probed providers (muse) (#2073)", async () => {
  let currentNow = Date.parse("2026-12-26T04:38:00Z");
  let probeCalls = 0;
  let usedPct = 95;
  const cliUsage = async () => {
    probeCalls++;
    return JSON.stringify({
      schemaVersion: 1,
      allowance: {
        window: { usedPercent: usedPct, resetsAtMs: Date.parse("2026-12-26T09:00:00Z") },
      },
    });
  };
  const b = paseoBackend(fakeApi(), { client: { listUsageReports: async () => ({ reports: [] }) }, cliUsage, now: () => currentNow });

  const first = await b.usage({ providers: ["muse"] });
  assert.equal(probeCalls, 1);
  assert.equal(first.providers.find((p) => p.providerId === "muse").windows[0].usedPct, 95);

  // 2 minutes later (within CLI_USAGE_TTL_MS): without force, cached 95% is returned.
  currentNow += 2 * 60_000;
  usedPct = 0;
  const cached = await b.usage({ providers: ["muse"], cliUsage: first.cliUsage });
  assert.equal(probeCalls, 1);
  assert.equal(cached.providers.find((p) => p.providerId === "muse").windows[0].usedPct, 95);

  // With force: ["muse"], skips both cliCache and prior cliUsage TTL and reads fresh 0%.
  const forced = await b.usage({ providers: ["muse"], force: ["muse"], cliUsage: first.cliUsage });
  assert.equal(probeCalls, 2);
  assert.equal(forced.providers.find((p) => p.providerId === "muse").windows[0].usedPct, 0);
});
