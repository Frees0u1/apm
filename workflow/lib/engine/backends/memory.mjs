// An in-memory backend with the launcher interface (../backend.mjs), for tests and the acceptance scenarios. A test
// drives the agents: finish(), fail(), ask(), answer(), remove().
export function memoryBackend({ kind = "memory" } = {}) {
  const agents = new Map();
  const sent = [];
  let seq = 0;
  let turnSeq = 0;
  const byRun = (run) => [...agents.values()].find((a) => a.labels["apm.run"] === run);
  const get = (h) => agents.get(typeof h === "string" ? h : h?.agentId);
  return {
    kind,
    agents,
    sent,
    create(spec) {
      const existing = spec.idempotencyKey ? [...agents.values()].find((a) => a.idempotencyKey === spec.idempotencyKey) : null;
      if (existing) return existing.handle;
      const agentId = `mem-${++seq}`;
      const handle = { kind, agentId };
      agents.set(agentId, { handle, spec, labels: { ...spec.labels }, idempotencyKey: spec.idempotencyKey ?? null, status: "running", pendingPermissions: 0, archived: false, turns: [] });
      return handle;
    },
    list({ labels = {} } = {}) {
      return [...agents.values()]
        .filter((a) => Object.entries(labels).every(([k, v]) => a.labels[k] === v))
        .map((a) => ({ handle: a.handle, labels: a.labels, status: a.status, pendingPermissions: a.pendingPermissions, archived: a.archived }));
    },
    status(h) {
      const a = get(h);
      return a ? { handle: a.handle, labels: a.labels, status: a.status, pendingPermissions: a.pendingPermissions, archived: a.archived } : null;
    },
    respondToPermission(h, requestId, response) {
      const a = get(h);
      if (!a) throw new Error(`no agent ${h?.agentId ?? h}`);
      sent.push({ agentId: a.handle.agentId, permission: requestId, response });
      a.pendingPermissions = Math.max(0, a.pendingPermissions - 1);
    },
    lastTurn(h) {
      const a = get(h);
      return a?.turns.at(-1) ?? null;
    },
    send(h, text) {
      const a = get(h);
      if (!a) throw new Error(`no agent ${h?.agentId ?? h}`);
      sent.push({ agentId: a.handle.agentId, text });
      a.status = "running";
    },
    archive(h) {
      const a = get(h);
      if (a) a.archived = true;
    },
    // Test controls.
    byRun,
    finish(run, text, at = new Date().toISOString()) {
      const a = byRun(run);
      a.turns.push({ id: `turn-${++turnSeq}`, text, at });
      a.status = "idle";
    },
    fail(run) {
      byRun(run).status = "error";
    },
    ask(run) {
      byRun(run).pendingPermissions += 1;
    },
    answer(run) {
      const a = byRun(run);
      a.pendingPermissions = Math.max(0, a.pendingPermissions - 1);
    },
    remove(run) {
      agents.delete(byRun(run).handle.agentId);
    },
  };
}
