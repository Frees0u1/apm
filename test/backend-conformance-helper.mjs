// One harness per backend for the conformance suite (backend-conformance.test.mjs). A harness makes a backend over a fake
// (no daemon, no port, no socket, no network, no tokens) and gives the suite the controls it needs to break a read.
// make() returns a fresh context:
//   backend                 the backend under test
//   spec(extra)             a create spec with run "r1" and the idempotency key "r1"
//   plantMissing()          a handle the backend has no agent for
//   failList()              makes list() fail on its read
//   cutList()               makes the backend's read of the full list come up cut off
//   failStatus()            makes status() fail on a generic read error
//   failModes               { name: (handle, turnId) => makes the agent's newest turn fail with that turn id }
//   worktreeSpec(extra)     a create spec whose worktree the backend makes or opens at worktreeDirectory
//   subscriptions()         the number of live timeline subscriptions, or null when the backend has none to count
//   started()               true once the backend has started an agent
//   archives()              the number of agents the backend archived
//   createOptions()         { mcpServers?, preapproved? } as the backend gave them to its newest agent; an empty map or
//                           list counts as absent
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { paseoBackend } from "../workflow/lib/engine/backends/test-support.mjs";

export const baseSpec = (extra = {}) => ({
  run: "r1", title: "[apm:implementer #1] Contract", cwd: "/repo",
  provider: "claude", model: "", thinking: "medium", mode: "accept-edits", prompt: "go",
  labels: { "apm.repo": "acme/widgets", "apm.role": "implementer", "apm.run": "r1", "apm.issue": "1" },
  metadata: { "apm.run": "r1" }, idempotencyKey: "r1",
  ...extra,
});

const WORKTREE_DIR = "/wt/issue-1";

function memoryHarness() {
  const backend = memoryBackend();
  return {
    backend,
    spec: baseSpec,
    // An existing worktree is the agent's folder: preConfine gets it.
    worktreeSpec: (extra = {}) => baseSpec({ worktree: { mode: "existing", path: WORKTREE_DIR }, worktreeKey: "issue-1", ...extra }),
    worktreeDirectory: WORKTREE_DIR,
    subscriptions: () => null,
    plantMissing: () => ({ kind: backend.kind, agentId: "mem-missing" }),
    failList: () => backend.failReads({ list: new Error("daemon unreachable") }),
    cutList: () => backend.failReads({ list: new Error("the list is cut off") }),
    failStatus: () => backend.failReads({ status: new Error("daemon unreachable") }),
    failModes: { "a failed turn": (handle, turnId) => backend.fail("r1", "provider failed", { turnId }) },
    started: () => backend.agents.size > 0,
    archives: () => backend.calls.filter(([name]) => name === "archive").length,
    createOptions: () => {
      const { mcpServers, preapproved } = [...backend.agents.values()].at(-1).spec;
      return pick(mcpServers && Object.keys(mcpServers).length ? mcpServers : undefined, preapproved?.length ? preapproved : undefined);
    },
  };
}

// The create options that are present, as { mcpServers?, preapproved? }.
const pick = (mcpServers, preapproved) => ({ ...(mcpServers ? { mcpServers } : {}), ...(preapproved ? { preapproved } : {}) });

// A fake PaseoApi with the calls the Paseo backend makes. Pages carry `hasMore` and `nextCursor`.
function fakePaseoApi() {
  const records = [];
  const calls = [];
  const byKey = new Map();
  const handlers = new Map();
  const timelines = new Map();
  const faults = { list: null, refresh: null, endless: false };
  const newAgent = (o, workspaceId) => {
    if (o.idempotencyKey && byKey.has(o.idempotencyKey)) return byKey.get(o.idempotencyKey);
    const agent = { id: `agent-${records.length + 1}`, title: o.title ?? null, workspaceId: workspaceId ?? null, labels: o.labels, metadata: o.metadata, status: "running", pendingPermissions: [], archivedAt: null, updatedAt: "2026-12-26T00:00:00Z" };
    records.push(agent);
    if (o.idempotencyKey) byKey.set(o.idempotencyKey, agent);
    return agent;
  };
  const ref = (id) => ({
    // The daemon answers a deleted or unknown agent with an error, not with an empty answer.
    refresh: async () => {
      if (faults.refresh) throw faults.refresh;
      const agent = records.find((a) => a.id === id);
      if (!agent) throw new Error(`Agent not found: ${id}`);
      return { agent };
    },
    archive: async () => calls.push(["archive", id]),
    send: async () => {},
    respondToPermission: async () => {},
    timeline: {
      subscribe: (handler) => (handlers.set(id, handler), () => handlers.delete(id)),
      refetch: async () => ({ entries: timelines.get(id) ?? [] }),
    },
  });
  const api = {
    calls,
    records,
    faults,
    emit: (id, event) => handlers.get(id)?.({ agentId: id, event }),
    timelineSubscriptions: () => handlers.size,
    setTimeline: (id, entries) => timelines.set(id, entries),
    agents: {
      list: async (o) => {
        if (faults.list) throw faults.list;
        const want = Object.entries(o.filter?.labels ?? {});
        const entries = records.filter((a) => want.every(([k, v]) => a.labels?.[k] === v)).map((agent) => ({ agent }));
        // An endless daemon: every page says that more follow.
        if (faults.endless) return { entries: entries.slice(0, 1), pageInfo: { hasMore: true, nextCursor: "next" } };
        return { entries, pageInfo: { hasMore: false } };
      },
      create: async (o) => {
        calls.push(["create", o]);
        return { id: newAgent(o).id, cwd: "/repo" };
      },
      ref,
    },
    // A new worktree: the workspace (and its directory) exists before the agent, which is created inside it.
    workspaces: {
      create: async (o) => {
        calls.push(["create-workspace", o]);
        return { id: "wks-1", directory: WORKTREE_DIR, refresh: async () => ({ workspaceDirectory: WORKTREE_DIR }) };
      },
      ref: (id) => ({
        agents: {
          create: async (o) => {
            calls.push(["create-in", o]);
            return { id: newAgent(o, id).id, workspaceId: id, cwd: WORKTREE_DIR };
          },
        },
      }),
    },
    providers: {
      listModels: async () => ({ models: [{ id: "claude-sonnet-5-5", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "default" }, { id: "acceptEdits" }] }),
    },
  };
  return api;
}

function paseoHarness() {
  const api = fakePaseoApi();
  const backend = paseoBackend(api);
  return {
    backend,
    spec: baseSpec,
    // The backend makes the worktree: preConfine gets the directory it made, before the agent starts.
    worktreeSpec: (extra = {}) => baseSpec({ worktree: { mode: "branch-off", newBranch: "agent/issue-1" }, worktreeKey: "issue-1", ...extra }),
    worktreeDirectory: WORKTREE_DIR,
    subscriptions: () => api.timelineSubscriptions(),
    plantMissing: () => ({ kind: backend.kind, agentId: "agent-missing" }),
    failList: () => { api.faults.list = new Error("daemon unreachable"); },
    // More than MAX_PAGES pages: every page says that more follow.
    cutList: () => { api.faults.endless = true; },
    failStatus: () => { api.faults.refresh = new Error("daemon unreachable"); },
    failModes: {
      // The live `turn_failed` event of the daemon.
      "the live turn_failed event": (handle, turnId) => {
        api.records.find((a) => a.id === handle.agentId).status = "error";
        api.emit(handle.agentId, { type: "turn_failed", provider: "claude", error: "provider failed", turnId });
      },
      // A missed event: the agent reads as errored, and the tail of the timeline holds the error entry.
      "the timeline tail after a missed event": (handle, turnId) => {
        const agent = api.records.find((a) => a.id === handle.agentId);
        agent.status = "error";
        agent.lastError = "generic failure";
        api.setTimeline(handle.agentId, [{ turnId, item: { type: "error", message: "provider failed" }, timestamp: "T1" }]);
      },
      // A daemon restart: the agent reads idle with no error text, and the tail of the timeline holds the error entry.
      "the timeline tail of an idle agent": (handle, turnId) => {
        api.records.find((a) => a.id === handle.agentId).status = "idle";
        api.setTimeline(handle.agentId, [{ turnId, item: { type: "error", message: "provider failed" }, timestamp: "T1" }]);
      },
    },
    started: () => api.calls.some(([name]) => name === "create" || name === "create-in"),
    archives: () => api.calls.filter(([name]) => name === "archive").length,
    createOptions: () => {
      const config = api.calls.filter(([name]) => name === "create" || name === "create-in").at(-1)[1].config;
      return pick(config?.mcpServers, config?.toolPolicy?.preapproved);
    },
  };
}

export const HARNESSES = [
  { name: "memory", make: memoryHarness },
  { name: "paseo (fake PaseoApi)", make: paseoHarness },
];
