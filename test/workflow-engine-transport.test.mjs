// A broken connection inside a tick is classified once, and the daemon reads reconnect with a capped backoff.
// A fake PaseoApi and a fake reconnect: no sockets.
import assert from "node:assert/strict";
import test from "node:test";
import { paseoBackend, RECONNECT_BACKOFF_MS } from "../workflow/lib/engine/backends/test-support.mjs";
import { isTransientStartError } from "../workflow/lib/engine/launch.mjs";
import { isTransportError } from "../shared/transport.mjs";

function fakeApi({ agents = [] } = {}) {
  const calls = [];
  const handlers = new Map();
  return {
    calls,
    handlers,
    agents: {
      list: async (o) => {
        calls.push("list");
        const want = Object.entries(o.filter?.labels ?? {});
        return { entries: agents.filter((a) => want.every(([k, v]) => a.labels?.[k] === v)).map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      create: async () => (calls.push("create"), { id: "agent-1", workspaceId: null, cwd: "/repo" }),
      ref: (id) => ({
        refresh: async () => ({ agent: agents.find((a) => a.id === id) ?? null }),
        timeline: { subscribe: (h) => (handlers.set(id, h), () => handlers.delete(id)), refetch: async () => ({ entries: [] }) },
      }),
    },
    providers: {
      listModels: async () => ({ models: [{ id: "m1", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "default" }, { id: "acceptEdits" }] }),
    },
  };
}

const agent = (id, run) => ({ id, labels: { "apm.run": run }, status: "running", pendingPermissions: [], archivedAt: null });
const spec = (extra = {}) => ({ run: "r1", title: "t", cwd: "/repo", provider: "claude", model: "", mode: "accept-edits", prompt: "go", labels: { "apm.run": "r1" }, metadata: {}, idempotencyKey: "r1", ...extra });
const fail = (message) => async () => { throw new Error(message); };

test("isTransportError: the three transport messages and the wrapped mode-list error match, other errors do not (AC-1)", () => {
  for (const m of ["Transport not connected", "Transport closed", "closed (code 1006)", "cannot list modes of claude: Transport not connected"]) assert.equal(isTransportError(new Error(m)), true, m);
  for (const m of ["Paseo lists no model for x", "usage limit reached", 'refusing to launch claude in bypass permission mode "bypassPermissions"']) assert.equal(isTransportError(new Error(m)), false, m);
  assert.equal(isTransientStartError, isTransportError, "launch uses the same classifier");
});

test("a transport error on the mode list reconnects, and the create succeeds on the new connection (AC-2)", async () => {
  const stale = fakeApi();
  stale.providers.listModes = fail("Transport not connected");
  const fresh = fakeApi();
  const waits = [];
  let reconnects = 0;
  const b = paseoBackend(stale, { reconnect: async (ms) => (reconnects++, waits.push(ms), { api: fresh }) });
  const handle = await b.create(spec());
  assert.equal(handle.agentId, "agent-1");
  assert.equal(reconnects, 1);
  assert.deepEqual(waits, [RECONNECT_BACKOFF_MS[0]]);
  assert.deepEqual(fresh.calls, ["create"]);
  assert.deepEqual(stale.calls, []);
});

test("when the reconnect never helps the tries stop at the bound, nothing is created and the mode refusal holds (AC-3)", async () => {
  const api = fakeApi();
  let reads = 0;
  api.providers.listModes = async () => { reads++; throw new Error("Transport closed"); };
  let reconnects = 0;
  const b = paseoBackend(api, { reconnect: async () => (reconnects++, { api }) });
  await assert.rejects(b.create(spec()), /^Error: cannot list modes of claude: Transport closed/);
  assert.equal(reconnects, RECONNECT_BACKOFF_MS.length);
  assert.equal(reads, RECONNECT_BACKOFF_MS.length + 1);
  assert.deepEqual(api.calls, [], "no agent starts in the provider's default mode");
});

test("a failing reconnect uses up a try, and an error that is no transport error never reconnects", async () => {
  const api = fakeApi();
  api.providers.listModes = fail("Transport closed");
  let reconnects = 0;
  const b = paseoBackend(api, { reconnect: async () => { reconnects++; throw new Error("ECONNREFUSED"); } });
  await assert.rejects(b.create(spec()), /cannot list modes of claude: Transport closed/);
  assert.equal(reconnects, RECONNECT_BACKOFF_MS.length);
  const other = fakeApi();
  other.agents.list = fail("bad filter");
  let more = 0;
  await assert.rejects(paseoBackend(other, { reconnect: async () => (more++, { api: other }) }).list({ labels: {} }), /bad filter/);
  assert.equal(more, 0);
});

test("a transport error from list reconnects once for parallel reads, finishes the list, and subscribes again (AC-4)", async () => {
  const stale = fakeApi();
  stale.agents.list = fail("Transport closed");
  const fresh = fakeApi({ agents: [agent("a1", "r1"), agent("a2", "r2")] });
  let reconnects = 0;
  const b = paseoBackend(stale, { reconnect: async () => (reconnects++, { api: fresh }) });
  const views = await b.list({ runs: [{ run: "r1" }, { run: "r2" }] });
  assert.equal(reconnects, 1);
  assert.deepEqual(views.map((v) => v.handle.agentId).sort(), ["a1", "a2"]);
  assert.equal(fresh.handlers.size, 2);
  assert.equal((await b.status({ agentId: "a1" })).status, "running");
});

test("after a reconnect, a complete list still forgets an agent the daemon dropped, failure entry included (#1666)", async () => {
  const a1 = agent("a1", "r1");
  const stale = fakeApi({ agents: [a1, agent("a2", "r1")] });
  const freshAgents = [agent("a2", "r1")];
  const fresh = fakeApi({ agents: freshAgents });
  const b = paseoBackend(stale, { reconnect: async () => ({ api: fresh }) });
  await b.list({ runs: [{ run: "r1" }] });
  stale.handlers.get("a1")({ event: { type: "turn_failed", provider: "claude", error: "live-err", turnId: "t1" } });
  assert.equal((await b.status({ agentId: "a1" })).lastFailure.error, "live-err");
  // The connection breaks, and the daemon deleted a1 meanwhile: the list reconnects and does not return a1.
  stale.agents.list = fail("Transport closed");
  const views = await b.list({ runs: [{ run: "r1" }] });
  assert.deepEqual(views.map((v) => v.handle.agentId), ["a2"]);
  assert.equal(stale.handlers.size, 0, "the old connection's subscriptions are gone");
  assert.deepEqual([...fresh.handlers.keys()], ["a2"], "a2 subscribes again on the new connection; a1 does not");
  // a1's failure entry was forgotten with it: an agent that comes back under that id shows no stale live failure.
  freshAgents.push(a1);
  assert.equal((await b.status({ agentId: "a1" })).lastFailure?.error, undefined);
  b.dispose();
  assert.equal(fresh.handlers.size, 0, "dispose unsubscribes the entries made again after the reconnect");
});

test("connectPaseo.reconnect closes a client that failed to connect and keeps the old pair, and closes the old pair after a swap", async () => {
  const { connectPaseo } = await import("../server/paseo-connect.mjs");
  const made = [];
  let failNext = false;
  class DaemonClient {
    constructor() { this.closed = false; made.push(this); }
    async connect() { if (failNext) throw new Error("Transport closed"); }
    async close() { this.closed = true; }
  }
  const sdk = { DaemonClient, createPaseoApi: () => ({ dispose: async () => {} }) };
  const conn = await connectPaseo(sdk, { env: { PASEO_HOME: "/nonexistent" } });
  const first = conn.client;
  failNext = true;
  await assert.rejects(conn.reconnect(), /Transport closed/);
  assert.equal(made[1].closed, true, "the client that never connected is closed");
  assert.equal(first.closed, false);
  assert.equal(conn.client, first);
  failNext = false;
  await conn.reconnect();
  assert.equal(first.closed, true, "the old pair is closed after a swap");
  assert.notEqual(conn.client, first);
});
