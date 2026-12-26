// An external session (handle.external: true) is one APM did not create: a stop only cancels its turn, and its workspace
// and worktree stay while it is live (stop.mjs, merge.mjs archiveAgents, cleanup.mjs, work.mjs). Handles without the
// mark behave as before.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { paseoBackend } from "../workflow/lib/engine/backends/test-support.mjs";
import { cancelRun, continuationJobFromStopped, retryRun, stoppedSnapshot } from "../workflow/lib/engine/control.mjs";
import { cleanClosedIssues } from "../workflow/lib/engine/cleanup.mjs";
import { bindAgent } from "../workflow/lib/engine/implementers.mjs";
import { retireBinding } from "../workflow/lib/engine/merge.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { stopAgent } from "../workflow/lib/engine/stop.mjs";
import { allSignals } from "../workflow/lib/engine/signals.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const PREFIX = "agent/issue-";
const NOW = Date.parse("2026-12-12T10:00:00Z");

test("memory backend: archive refuses an external handle, records the refusal and changes nothing", () => {
  const mem = memoryBackend();
  const handle = mem.create({ labels: {} });
  assert.throws(() => mem.archive({ ...handle, external: true }), { code: "EXTERNAL" });
  assert.equal(mem.agents.get(handle.agentId).archived, false);
  assert.deepEqual(mem.calls, [["archive-refused", handle.agentId]]);
  mem.archive(handle);
  assert.equal(mem.agents.get(handle.agentId).archived, true);
});

test("paseo backend: archive refuses an external handle without any API call", async () => {
  const calls = [];
  const api = { agents: { ref: (id) => ({ archive: async () => calls.push(["archive", id]), refresh: async () => ({ agent: null }) }) }, workspaces: {} };
  const b = paseoBackend(api);
  await assert.rejects(b.archive({ kind: "paseo", agentId: "a1", external: true }), { code: "EXTERNAL" });
  assert.deepEqual(calls, []);
  await b.archive({ kind: "paseo", agentId: "a1" });
  assert.deepEqual(calls, [["archive", "a1"]]);
});

test("stopAgent: an external handle is cancelled, never archived; any other handle is archived", async () => {
  const mem = memoryBackend();
  const own = mem.create({ labels: {} });
  const ext = mem.create({ labels: {} });
  await stopAgent(mem, { ...ext, external: true });
  await stopAgent(mem, own);
  assert.deepEqual(mem.calls, [["cancel", ext.agentId], ["archive", own.agentId]]);
  const noCancel = { archive: () => assert.fail("archived") };
  await stopAgent(noCancel, { agentId: "x", external: true });
});

function engineWith(t, backend) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-external-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, backend, state: filesState(dir), config: { ...base, root: dir, branchPrefix: PREFIX }, now: () => NOW, repo: "acme/widgets", backends: { memory: backend } };
}

function startRun(engine, backend, { issue, external }) {
  const r = runs.createRun(engine.dir, runs.newRun({ repo: "acme/widgets", provider: "claude", issue, role: "implementer", backend: { kind: "memory" } }, NOW), NOW);
  runs.transition(engine.dir, r.run, "starting", {}, NOW);
  const handle = backend.create({ labels: { "apm.run": r.run } });
  return runs.transition(engine.dir, r.run, "running", { backend: { ...handle, ...(external ? { external: true } : {}) } }, NOW);
}

test("cancelling a run of an external session cancels the turn only; the mark travels into the retry and the pause snapshot", async (t) => {
  const mem = memoryBackend();
  const engine = engineWith(t, mem);
  const ext = startRun(engine, mem, { issue: 5, external: true });
  const own = startRun(engine, mem, { issue: 6, external: false });
  const snapshot = stoppedSnapshot(ext);
  assert.equal(continuationJobFromStopped(snapshot).handoffFrom.external, true);
  assert.equal(continuationJobFromStopped(stoppedSnapshot(own)).handoffFrom.external, undefined);
  await cancelRun(engine, ext.run, { by: "alice", backend: mem });
  await cancelRun(engine, own.run, { by: "alice", backend: mem });
  assert.deepEqual(mem.calls, [["cancel", ext.backend.agentId], ["archive", own.backend.agentId]]);
  assert.equal(mem.agents.get(ext.backend.agentId).archived, false);
  assert.equal(retryRun(engine.dir, ext.run, { by: "alice", now: NOW }).handoffFrom.external, true);
  assert.equal(retryRun(engine.dir, own.run, { by: "alice", now: NOW }).handoffFrom.external, undefined);
});

test("retireBinding leaves a bound external session unarchived and unbinds it", async (t) => {
  const mem = memoryBackend();
  const engine = engineWith(t, mem);
  const handle = mem.create({ labels: {} });
  bindAgent(engine.state, 7, { agent: { ...handle, external: true, run: "r1" }, provider: "claude", model: "m" }, "create", NOW);
  const res = await retireBinding(engine, 7, null, "merged");
  assert.equal(res.retired, true);
  assert.deepEqual(mem.calls, []);
  assert.equal(mem.agents.get(handle.agentId).archived, false);
});

function cleanupWorld(t, { external, withRun = true, workspaceId = "ws-1", listWorkspaces = null }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-external-clean-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const remote = path.join(tmp, "remote.git");
  const root = path.join(tmp, "root");
  const dir = path.join(tmp, "state");
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, root], { stdio: "ignore" });
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  git(root, "push", "-q", "origin", "HEAD:main");
  const wt = path.join(root, ".worktrees", "issue-1");
  git(root, "worktree", "add", "-q", "-b", `${PREFIX}1`, wt, "main");
  git(wt, "push", "-q", "origin", `${PREFIX}1`);
  const log = { archived: [], spaces: [] };
  const live = { value: true };
  const backend = {
    kind: "memory",
    archive: async (h) => log.archived.push(h.agentId),
    archiveWorkspace: async (id) => log.spaces.push(id),
    status: async (h) => (live.value ? { handle: h, archived: false } : { handle: h, archived: true }),
  };
  const engine = {
    dir, state: filesState(dir), root, repo: "acme/widgets", now: () => NOW, store: null, cleanup: true, backends: { memory: backend },
    config: { ...base, root, branchPrefix: PREFIX },
    gh: { json: (...args) => (args[0] === "api" ? { number: 1, state: "closed", labels: [], repository_url: "https://api.github.com/repos/acme/widgets" } : []) },
  };
  if (listWorkspaces) backend.listWorkspaces = () => listWorkspaces(wt);
  if (!withRun) return { engine, wt, log, live, backend };
  const r = runs.newRun({ repo: "acme/widgets", issue: 1, pr: null, role: "implementer", phase: runs.ROLE_PHASE.implementer, startedBy: { kind: "engine" } }, NOW);
  r.state = "cancelled";
  r.backend = { kind: "memory", agentId: "i1", ...(workspaceId ? { workspaceId } : {}), cwd: wt, ...(external ? { external: true } : {}) };
  runs.createRun(dir, r, NOW);
  return { engine, wt, log, live, backend };
}

test("cleanup keeps the workspace and worktree of a live external session, then cleans them once it is archived", async (t) => {
  const w = cleanupWorld(t, { external: true });
  const snap = { at: new Date(NOW).toISOString(), issues: [], prs: [] };
  await cleanClosedIssues(w.engine, snap);
  assert.deepEqual(w.log, { archived: [], spaces: [] });
  assert.ok(fs.existsSync(w.wt), "the worktree of a live external session stays");
  assert.match(git(w.engine.root, "worktree", "list"), /issue-1/);
  await cleanClosedIssues(w.engine, snap);
  assert.ok(fs.existsSync(w.wt), "still live on the next tick");
  w.live.value = false; // the maintainer archived it
  await cleanClosedIssues(w.engine, snap);
  assert.deepEqual(w.log.archived, [], "an external session is never archived by APM");
  assert.deepEqual(w.log.spaces, ["ws-1"]);
  assert.equal(fs.existsSync(w.wt), false);
});

test("cleanup treats an external session whose status cannot be read as live", async (t) => {
  const w = cleanupWorld(t, { external: true });
  w.backend.status = async () => { throw new Error("websocket disconnected"); };
  await cleanClosedIssues(w.engine, { at: new Date(NOW).toISOString(), issues: [], prs: [] });
  assert.ok(fs.existsSync(w.wt));
  assert.deepEqual(w.log, { archived: [], spaces: [] });
});

test("cleanup without the mark archives the agent and removes the worktree as before", async (t) => {
  const w = cleanupWorld(t, { external: false });
  await cleanClosedIssues(w.engine, { at: new Date(NOW).toISOString(), issues: [], prs: [] });
  assert.deepEqual(w.log.archived, ["i1"]);
  assert.deepEqual(w.log.spaces, ["ws-1"]);
  assert.equal(fs.existsSync(w.wt), false);
});

const SNAP = { at: new Date(NOW).toISOString(), issues: [], prs: [] };

test("a suspended run of an external session is not cancelled: the maintainer's own work runs there", async () => {
  const mem = memoryBackend();
  const h = mem.create({ labels: {} });
  await stopAgent(mem, { ...h, external: true }, { state: "suspended" });
  assert.deepEqual(mem.calls, []);
  await stopAgent(mem, { ...h, external: true }, { state: "running" });
  assert.deepEqual(mem.calls, [["cancel", h.agentId]]);
});

test("cleanup lists a live external session once as kept, not as an agent that could not be archived", async (t) => {
  const w = cleanupWorld(t, { external: true });
  await cleanClosedIssues(w.engine, SNAP);
  const text = allSignals(w.engine.dir).filter((s) => s.key.startsWith("cleanup:")).map((s) => s.text).join("\n");
  assert.match(text, /live external session/);
  assert.doesNotMatch(text, /could not be archived/);
});

test("cleanup keeps the Paseo workspace of a live external session whose handle has no workspace id", async (t) => {
  const archivedSpaces = [];
  const w = cleanupWorld(t, { external: true, workspaceId: null, listWorkspaces: (wt) => [{ id: "ws-live", directory: wt, projectId: null }] });
  w.backend.archiveWorkspace = async (id) => archivedSpaces.push(id);
  await cleanClosedIssues(w.engine, SNAP);
  assert.deepEqual(archivedSpaces, []);
  assert.ok(fs.existsSync(w.wt));
});

test("the cleanup remembers a live external session after its runs are gone, and cleans up once it is archived", async (t) => {
  const w = cleanupWorld(t, { external: true, withRun: false });
  w.engine.state.doc("cleanup").set({ externals: { 1: [{ kind: "memory", agentId: "i1", workspaceId: "ws-1", cwd: w.wt, external: true }] } });
  await cleanClosedIssues(w.engine, SNAP);
  assert.ok(fs.existsSync(w.wt), "kept: no run names the session any more, the record does");
  assert.deepEqual(w.log, { archived: [], spaces: [] });
  w.live.value = false;
  await cleanClosedIssues(w.engine, SNAP);
  assert.equal(fs.existsSync(w.wt), false);
  assert.deepEqual(w.log, { archived: [], spaces: ["ws-1"] });
  assert.equal(w.engine.state.doc("cleanup").get({}).externals?.[1], undefined);
});
