// An in-memory backend with the launcher interface (../backend.mjs), for tests and the acceptance scenarios. A test
// drives the agents: say(), finish(), fail(), ask(), answer(), remove().
export function memoryBackend({ kind = "memory", restartProvider } = {}) {
  const agents = new Map();
  const sent = [];
  const archivedWorkspaces = [];
  const workspaces = [];
  const projects = [];
  const deletedProjects = [];
  const calls = []; // [method, id] in call order: archive, cancel, archiveWorkspace, deleteProject
  const readFailures = { list: null, status: null };
  let seq = 0;
  let turnSeq = 0;
  let usageReport = { fetchedAt: new Date(0).toISOString(), providers: [] };
  const byRun = (run) => [...agents.values()].find((a) => a.labels["apm.run"] === run);
  const get = (h) => agents.get(typeof h === "string" ? h : h?.agentId);
  const view = (a) => ({ handle: a.handle, title: a.title ?? a.spec?.title ?? null, labels: a.labels, metadata: a.metadata ?? {}, provider: a.provider ?? null, model: a.model ?? null, status: a.status, pendingPermissions: a.pendingPermissions + a.requests.length, requests: [...a.requests], archived: a.archived, modeId: a.modeId ?? null, sessionKey: a.sessionKey ?? null, lastError: a.lastError ?? null, lastFailure: a.lastFailure ?? null });
  return {
    kind,
    ...(restartProvider ? { restartProvider } : {}),
    agents,
    sent,
    archivedWorkspaces,
    deletedProjects,
    calls,
    create(spec) {
      const existing = spec.idempotencyKey ? [...agents.values()].find((a) => a.idempotencyKey === spec.idempotencyKey) : null;
      if (existing) return existing.handle;
      // The create() contract: confine the worktree before the agent starts, so its first turn is already confined.
      // An existing worktree is the agent's folder (as the Paseo backend opens it as a workspace).
      const folder = spec.worktree?.mode === "existing" ? spec.worktree.path : null;
      const launch = typeof spec.preConfine === "function" ? spec.preConfine(folder ?? spec.cwd ?? null) ?? null : null;
      const agentId = `mem-${++seq}`;
      // One workspace per worktree key, as the Paseo backend reuses it.
      const handle = { kind, agentId, ...(spec.worktreeKey ? { workspaceId: `ws-${spec.worktreeKey}` } : {}), ...(folder ? { cwd: folder } : {}) };
      agents.set(agentId, { handle, spec, launch, provider: spec.provider ?? null, model: spec.model ?? null, metadata: { ...spec.metadata }, labels: { ...spec.labels }, idempotencyKey: spec.idempotencyKey ?? null, status: "running", pendingPermissions: 0, requests: [], archived: false, turns: [], modeId: spec.mode ?? null });
      return handle;
    },
    list({ labels = {} } = {}) {
      if (readFailures.list) throw readFailures.list;
      return [...agents.values()]
        .filter((a) => Object.entries(labels).every(([k, v]) => a.labels[k] === v))
        .map(view);
    },
    status(h) {
      if (readFailures.status) throw readFailures.status;
      const a = get(h);
      return a ? view(a) : null;
    },
    respondToPermission(h, requestId, response) {
      const a = get(h);
      if (!a) throw new Error(`no agent ${h?.agentId ?? h}`);
      sent.push({ agentId: a.handle.agentId, permission: requestId, response });
      a.requests = a.requests.filter((q) => q.id !== requestId);
    },
    lastTurn(h) {
      const a = get(h);
      return a?.turns.at(-1) ?? null;
    },
    // The skills a test planted with setSkills(run, skills) ({ name, via, at }); a failSkills(run) makes the read throw.
    skillsLoaded(h) {
      const a = get(h);
      if (a?.skillsError) throw new Error(a.skillsError);
      return { skills: [...(a?.skills ?? [])], truncated: false };
    },
    hasMessage(h, id) {
      return sent.some((message) => message.agentId === h.agentId && message.messageId === id);
    },
    send(h, text, { messageId } = {}) {
      const a = get(h);
      if (!a) throw new Error(`no agent ${h?.agentId ?? h}`);
      if (messageId && sent.some((m) => m.agentId === a.handle.agentId && m.messageId === messageId)) return;
      sent.push({ agentId: a.handle.agentId, text, ...(messageId ? { messageId } : {}) });
      a.status = "running";
      a.lastError = null;
      a.lastFailure = null;
    },
    archive(h) {
      const a = get(h);
      if (h?.external === true) {
        calls.push(["archive-refused", a?.handle.agentId ?? h?.agentId]);
        throw Object.assign(new Error(`agent ${h.agentId} is an external session: APM never archives it`), { code: "EXTERNAL" });
      }
      calls.push(["archive", a?.handle.agentId ?? h?.agentId]);
      if (a) a.archived = true;
    },
    // Sets the agent's name and its workspace's name; `failRename` (a test control) makes it throw.
    rename(h, { title, workspaceTitle } = {}) {
      const a = get(h);
      calls.push(["rename", a?.handle.agentId ?? h?.agentId, title, workspaceTitle]);
      if (this.failRename) throw new Error("rename failed");
      if (a) Object.assign(a, { title, workspaceTitle });
    },
    cancel(h) {
      const a = get(h);
      calls.push(["cancel", a?.handle.agentId ?? h?.agentId]);
      if (a) a.status = "idle";
    },
    // Paseo workspaces and projects, planted by a test (plantWorkspace / plantProject): { id, directory, projectId } and { id, path }.
    listWorkspaces() {
      return workspaces.filter((w) => !archivedWorkspaces.includes(w.id)).map((w) => ({ ...w }));
    },
    listProjects() {
      return projects.filter((p) => !deletedProjects.includes(p.id)).map((p) => ({ ...p }));
    },
    deleteProject(id) {
      calls.push(["deleteProject", id]);
      deletedProjects.push(id);
    },
    // The mode id for an APM permission mode: the memory backend uses the mode name itself.
    sessionModeId(target, mode) {
      return mode ?? null;
    },
    setMode(h, modeId) {
      const a = get(h);
      if (a) a.modeId = modeId;
      return a ? view(a) : null;
    },
    forkContext(h) {
      const a = get(h);
      if (!a) return null;
      const summary = a.turns.map((t) => t.text).join("\n\n") || a.spec?.prompt || "";
      return { type: "text", mimeType: "text/plain", contextKind: "fork", title: `Handoff from ${a.handle.agentId}`, text: summary };
    },
    archiveWorkspace(id) {
      calls.push(["archiveWorkspace", id]);
      archivedWorkspaces.push(id);
    },
    // The provider usage report (Paseo's listUsage payload); a test sets it with setUsage().
    usage() {
      return usageReport;
    },
    // Test controls.
    // Makes list() and status() throw, as a backend does that cannot read the daemon: failReads({ list: new Error("..."),
    // status: new Error("...") }); failReads({}) clears both. A backend never answers a failed read with a short list.
    failReads({ list = null, status = null } = {}) {
      readFailures.list = list;
      readFailures.status = status;
    },
    setUsage(report) {
      usageReport = report;
    },
    byRun,
    // An agent that no run record names, as the daemon would list it: labels, status, cwd and workspace.
    plantAgent({ labels = {}, status = "idle", cwd = null, workspaceId = null, archived = false, provider = null, model = null, metadata = {}, modeId = null }) {
      const agentId = `mem-${++seq}`;
      const handle = { kind, agentId, workspaceId, cwd };
      agents.set(agentId, { handle, spec: {}, launch: null, provider, model, metadata: { ...metadata }, labels: { ...labels }, idempotencyKey: null, status, pendingPermissions: 0, requests: [], archived, turns: [], modeId });
      return handle;
    },
    plantWorkspace(w) {
      workspaces.push(w);
    },
    plantProject(p) {
      projects.push(p);
    },
    finish(run, text, at = new Date().toISOString()) {
      const a = byRun(run);
      a.turns.push({ id: `turn-${++turnSeq}`, text, at });
      a.status = "idle";
      a.lastError = null;
      a.lastFailure = null;
    },
    // An assistant reply in a turn that still runs: the agent stays `running`.
    say(run, text, at = new Date().toISOString()) {
      byRun(run).turns.push({ id: `turn-${++turnSeq}`, text, at });
    },
    setSkills(run, skills) {
      byRun(run).skills = skills;
    },
    failSkills(run, error = "timeline unavailable") {
      byRun(run).skillsError = error;
    },
    fail(run, error = "backend failure", details = {}) {
      const a = byRun(run);
      a.status = "error";
      a.lastError = error;
      a.lastFailure = { error, ...details };
    },
    // ask(run): a request the backend cannot describe (counted only); ask(run, request): a Paseo permission request
    // the broker decides. answer(run[, id]): the maintainer answers one in Paseo.
    ask(run, request = null) {
      if (request) byRun(run).requests.push(request);
      else byRun(run).pendingPermissions += 1;
    },
    answer(run, id = null) {
      const a = byRun(run);
      if (id) a.requests = a.requests.filter((q) => q.id !== id);
      else a.pendingPermissions = Math.max(0, a.pendingPermissions - 1);
    },
    remove(run) {
      agents.delete(byRun(run).handle.agentId);
    },
  };
}
