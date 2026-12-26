// Backend factory (workflow/lib/engine/backends/factory.mjs) lifecycle, error handling, CLI action paths,
// and usageProviderId key compatibility tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { DEFAULT_BACKEND_KIND, isBackendKind, withBackend } from "../workflow/lib/engine/backends/factory.mjs";
import { runEngineActionCli } from "../workflow/lib/engine/cli.mjs";
import { usageProviderId } from "../workflow/lib/engine/models.mjs";
import { normalizeUsage, providerFetchedAt, readUsageHistory, recordUsageHistory, usageFor } from "../workflow/lib/engine/quota.mjs";
import { createRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const baseConfig = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root: "/r" };

const fakeApi = () => ({
  providers: {
    listModels: async () => ({ models: [{ id: "m1", isDefault: true }] }),
    listModes: async () => ({ modes: [{ id: "default" }] }),
    listUsage: async () => ({ providers: [] }),
  },
  agents: {
    list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    ref: () => ({ timeline: { subscribe: () => () => {} } }),
  },
});

test("AC-1: factory selects paseo by default or by kind and rejects unknown kinds before connecting", async () => {
  assert.equal(DEFAULT_BACKEND_KIND, "paseo");
  assert.equal(isBackendKind("paseo"), true);
  assert.equal(isBackendKind("unknown"), false);

  const seenKinds = [];
  const connect = async () => ({ api: fakeApi(), client: null, close: async () => {} });
  await withBackend({ connect }, (backend) => { seenKinds.push(backend.kind); });
  await withBackend({ kind: "paseo", connect }, (backend) => { seenKinds.push(backend.kind); });
  assert.deepEqual(seenKinds, ["paseo", "paseo"]);

  let connectCalls = 0;
  const failConnect = async () => { connectCalls++; throw new Error("must not connect"); };
  for (const bad of ["other", "", null]) {
    await assert.rejects(withBackend({ kind: bad, connect: failConnect }, () => {}), /unknown backend kind/);
  }
  assert.equal(connectCalls, 0, "unknown kind fails before connecting");
});

test("AC-3: kit check runs after connecting and before backend creation/use; errors close connection without leaking", async () => {
  const order = [];
  const connect = async () => {
    order.push("connect");
    return { api: fakeApi(), client: null, close: async () => { order.push("close"); } };
  };
  await withBackend({
    connect,
    checkKit: () => { order.push("checkKit"); },
    backendOf: () => { order.push("createBackend"); return { dispose: () => { order.push("dispose"); } }; },
  }, () => { order.push("fn"); return "done"; });
  assert.deepEqual(order, ["connect", "checkKit", "createBackend", "fn", "dispose", "close"]);

  // Failed kit check closes the connection and never creates or runs the callback.
  const kitOrder = [];
  await assert.rejects(withBackend({
    connect: async () => {
      kitOrder.push("connect");
      return { api: fakeApi(), client: null, close: async () => { kitOrder.push("close"); } };
    },
    checkKit: () => { kitOrder.push("checkKit"); throw new Error("kit replaced"); },
    backendOf: () => { kitOrder.push("createBackend"); return { dispose: () => { kitOrder.push("dispose"); } }; },
  }, () => { kitOrder.push("fn"); }), /kit replaced/);
  assert.deepEqual(kitOrder, ["connect", "checkKit", "close"]);

  // Failed backend constructor closes the connection and never runs the callback.
  const ctorOrder = [];
  await assert.rejects(withBackend({
    connect: async () => {
      ctorOrder.push("connect");
      return { api: fakeApi(), client: null, close: async () => { ctorOrder.push("close"); } };
    },
    checkKit: () => { ctorOrder.push("checkKit"); },
    backendOf: () => { ctorOrder.push("createBackend"); throw new Error("ctor boom"); },
  }, () => { ctorOrder.push("fn"); }), /ctor boom/);
  assert.deepEqual(ctorOrder, ["connect", "checkKit", "createBackend", "close"]);

  // Failed callback disposes once before closing.
  const fnOrder = [];
  await assert.rejects(withBackend({
    connect: async () => {
      fnOrder.push("connect");
      return { api: fakeApi(), client: null, close: async () => { fnOrder.push("close"); } };
    },
    backendOf: () => ({ dispose: () => { fnOrder.push("dispose"); } }),
  }, () => { fnOrder.push("fn"); throw new Error("fn boom"); }), /fn boom/);
  assert.deepEqual(fnOrder, ["connect", "fn", "dispose", "close"]);
});

test("AC-3 & AC-4: null connection, offline enabled:false, and optional connect errors need no cleanup", async () => {
  let connectCalls = 0;
  let kitCalls = 0;
  const neverConnect = async () => { connectCalls++; throw new Error("must not connect"); };

  // enabled: false (offline commands like tick/merge without --paseo)
  const offline = await withBackend({ enabled: false, connect: neverConnect, checkKit: () => { kitCalls++; } }, (b) => b);
  assert.equal(offline, null);
  assert.equal(connectCalls, 0);
  assert.equal(kitCalls, 0);

  // connect returning null
  const nullConn = await withBackend({ connect: async () => null, checkKit: () => { kitCalls++; } }, (b) => b);
  assert.equal(nullConn, null);
  assert.equal(kitCalls, 0);

  // optional: true swallows connection errors and calls onOptionalError
  const errors = [];
  const opt = await withBackend({
    optional: true,
    onOptionalError: (e) => errors.push(e.message),
    connect: async () => { throw new Error("ECONNREFUSED"); },
    checkKit: () => { kitCalls++; },
  }, (b) => b);
  assert.equal(opt, null);
  assert.deepEqual(errors, ["ECONNREFUSED"]);
  assert.equal(kitCalls, 0);

  // Required connection preserves NO_SDK and daemon error messages via fail.
  const fail = (m) => { throw Object.assign(new Error(m), { exitCode: 2 }); };
  await assert.rejects(
    withBackend({ connect: async () => { throw Object.assign(new Error("sdk missing"), { code: "NO_SDK" }); }, fail }, () => {}),
    (e) => e.exitCode === 2 && e.message === "sdk missing",
  );
  await assert.rejects(
    withBackend({ connect: async () => { throw new Error("socket closed\nmore details"); }, fail }, () => {}),
    (e) => e.exitCode === 2 && e.message === "could not connect to the Paseo daemon: socket closed",
  );
});

test("AC-4: tick reconnect and cliUsage options are forwarded through the factory", async () => {
  let reconnectCalls = 0;
  let listCalls = 0;
  const api = {
    ...fakeApi(),
    agents: {
      list: async () => {
        listCalls++;
        if (listCalls === 1) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
        return { entries: [], pageInfo: { hasMore: false } };
      },
      ref: () => ({ timeline: { subscribe: () => () => {} } }),
    },
  };
  let cliCalls = 0;
  const res = await withBackend({
    reconnect: true,
    cliUsage: async () => {
      cliCalls++;
      return JSON.stringify({
        schemaVersion: 1,
        asOfMs: Date.parse("2026-12-26T00:00:00Z"),
        allowance: { window: { usedPercent: 42 }, weekly: { usedPercent: 10 } },
      });
    },
    connect: async () => ({
      api,
      client: null,
      reconnect: async () => { reconnectCalls++; return { api, client: null }; },
      close: async () => {},
    }),
  }, async (backend) => {
    await backend.list();
    const usage = await backend.usage();
    return usage;
  });
  assert.equal(reconnectCalls, 1, "reconnect was forwarded to paseoBackend");
  assert.equal(cliCalls, 1, "cliUsage was forwarded to paseoBackend");
  assert.ok(res.providers.some((p) => p.providerId === "muse" && p.windows[0].usedPct === 42));
});

test("AC-4: runEngineActionCli keeps optional cancel/handoff and required permission behavior", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-factory-action-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const state = filesState(tmpDir);
  createRun(state, {
    v: 2, run: "r-opt", role: "implementer", provider: "claude", state: "waiting",
    ref: { issue: 1 }, cwd: tmpDir, backend: { kind: "paseo", agentId: "a-opt" },
    times: { admitted: "2026-12-26T00:00:00Z" },
    permissions: { q1: "pending" },
    asks: { q1: { subject: "x", rule: "r", at: "2026-12-26T00:00:00Z" } },
  });
  const fail = (m) => { throw Object.assign(new Error(m), { exitCode: 2 }); };
  const brokenConnect = async () => { throw new Error("daemon offline"); };

  // permission requires a connection.
  await assert.rejects(
    runEngineActionCli({
      sub: "permission", id: "r-opt", request: "q1", answer: "once",
      dir: tmpDir, root: tmpDir, by: "alice",
      option: (_k, d = null) => d, flag: () => false, fail,
      connect: brokenConnect, loadConfig: () => ({ root: tmpDir }), store: {},
    }),
    /could not connect to the Paseo daemon: daemon offline/,
  );

  // cancel succeeds when the daemon is unreachable (optional connection).
  const out = await runEngineActionCli({
    sub: "cancel", id: "r-opt",
    dir: tmpDir, root: tmpDir, by: "alice",
    option: (_k, d = null) => d, flag: () => false, fail,
    connect: brokenConnect, loadConfig: () => ({ root: tmpDir }), store: {},
  });
  assert.match(out, /run r-opt cancelled/);
});

test("AC-5: usageProviderId preserves usage.json and usage-history.json keys for antigravity, codebuddy-code and custom providers", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-usage-keys-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-26T12:00:00Z");
  const fetchedAt = "2026-12-26T11:55:00Z";

  assert.equal(usageProviderId("agy"), "antigravity");
  assert.equal(usageProviderId("codebuddy"), "codebuddy-code");
  assert.equal(usageProviderId("my-custom-agent"), "my-custom-agent");

  const usage = normalizeUsage({
    providers: [
      { providerId: "antigravity", status: "available", fetchedAt, windows: [{ id: "gemini", label: "Gemini", usedPct: 35 }] },
      { providerId: "codebuddy-code", status: "available", fetchedAt, windows: [{ id: "session", label: "Session", usedPct: 50 }] },
      { providerId: "my-custom-agent", status: "available", fetchedAt, windows: [{ id: "session", label: "Session", usedPct: 20 }] },
    ],
  }, now);

  assert.equal(providerFetchedAt(usage, "agy:gemini"), fetchedAt);
  assert.equal(providerFetchedAt(usage, "codebuddy"), fetchedAt);
  assert.equal(providerFetchedAt(usage, "my-custom-agent"), fetchedAt);
  assert.equal(usageFor(baseConfig, usage, "agy:gemini", now)?.windows[0].usedPct, 35);
  assert.equal(usageFor(baseConfig, usage, "codebuddy", now)?.windows[0].usedPct, 50);
  assert.equal(usageFor(baseConfig, usage, "my-custom-agent", now)?.windows[0].usedPct, 20);

  const state = filesState(tmpDir);
  recordUsageHistory(state, usage, now);
  const history = readUsageHistory(state).providers;
  assert.equal(history[usageProviderId("agy")]?.windows?.gemini?.[0]?.usedPercent, 35);
  assert.equal(history[usageProviderId("codebuddy")]?.windows?.session?.[0]?.usedPercent, 50);
  assert.equal(history[usageProviderId("my-custom-agent")]?.windows?.session?.[0]?.usedPercent, 20);
});
