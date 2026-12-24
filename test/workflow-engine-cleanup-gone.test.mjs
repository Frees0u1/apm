// Cleanup of gone agents, v1 short ids, and the archive limits and failures of the sweep.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { cleanClosedIssues, cleanMerged } from "../workflow/lib/engine/cleanup.mjs";
import { archiveAgents } from "../workflow/lib/engine/merge.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { NOW, world } from "./engine-cleanup-helper.mjs";

// A run whose agent the backend no longer has counts as archived; a real failure stays a leftover.
function goneWorld(t, n, kind, agentId, backend) {
  const w = world(t, { gh: { closed: [n] } });
  const rid = w.run(n, "planner", { agentId, workspaceId: `ws-${n}` });
  runs.updateRun(w.dir, rid, { backend: { ...runs.readRun(w.dir, rid).backend, kind } }, NOW);
  w.engine.backends = { [kind === "v1" ? "paseo" : kind]: backend };
  return { w, rid };
}
const archivedAt = (w, rid) => runs.readRun(w.dir, rid).archived;
const missing = async () => { throw new Error("agent not found"); };

test("a run whose agent the backend does not list counts as archived (archive throws, list has no such id)", async (t) => {
  const { w, rid } = goneWorld(t, 80, "memory", "ghost", { archive: missing, list: async () => [{ handle: { agentId: "other" }, archived: false }] });
  assert.deepEqual(await archiveAgents(w.engine, { issue: 80 }), [rid]);
  assert.ok(archivedAt(w, rid));
  assert.match(runs.readRun(w.dir, rid).archiveNote, /no such agent/);
});

test("a v1-imported run is looked up in Paseo by its short id: nothing listed counts as archived", async (t) => {
  const { w, rid } = goneWorld(t, 81, "v1", "50914660", { archive: async () => { throw new Error("must not archive"); }, list: async () => [{ handle: { agentId: "aaaa1111-x" }, archived: false }] });
  assert.deepEqual(await archiveAgents(w.engine, { issue: 81 }), [rid]);
  assert.ok(archivedAt(w, rid));
});

test("a v1-imported run whose agent Paseo still lists gets that agent archived", async (t) => {
  const calls = [];
  const { w, rid } = goneWorld(t, 82, "v1", "50914660", { archive: async (h) => calls.push(h.agentId), list: async () => [{ handle: { agentId: "50914660-full" }, archived: false }] });
  assert.deepEqual(await archiveAgents(w.engine, { issue: 82 }), [rid]);
  assert.deepEqual(calls, ["50914660-full"]);
});

test("a v1 short id archives only one safe match: too short, several, running or owned matches stay leftovers", async (t) => {
  const view = (agentId, status = "idle") => ({ handle: { agentId }, status, archived: false });
  const calls = [];
  const archive = async (h) => calls.push(h.agentId);
  const cases = [
    [86, "5", [view("5aaaaaaa-1")]],
    [87, "50914660", [view("50914660-a"), view("50914660-b")]],
    [88, "50914660", [view("50914660-a", "running")]],
    [89, "50914660", [view("50914660-a", "initializing")]],
  ];
  for (const [n, id, views] of cases) {
    const c = goneWorld(t, n, "v1", id, { archive, list: async () => views });
    assert.deepEqual(await archiveAgents(c.w.engine, { issue: n }), [], `issue ${n}`);
    assert.equal(archivedAt(c.w, c.rid), undefined);
  }
  // An agent a run that owns work records by its full id is never archived through a short id.
  const owned = goneWorld(t, 90, "v1", "50914660", { archive, list: async () => [view("50914660-a")] });
  const impl = runs.newRun({ repo: "acme/widgets", issue: 90, pr: null, role: "implementer", phase: runs.ROLE_PHASE.implementer, startedBy: { kind: "engine" } }, NOW);
  impl.state = "running";
  impl.backend = { kind: "paseo", agentId: "50914660-a" };
  runs.createRun(owned.w.dir, impl, NOW);
  await archiveAgents(owned.w.engine, { issue: 90 });
  assert.equal(archivedAt(owned.w, owned.rid), undefined);
  assert.deepEqual(calls, []);
});

test("the gone check lists the repository's agents by label, once for all runs of the issue", async (t) => {
  const seen = [];
  const list = async (q) => { seen.push(q); return [{ handle: { agentId: "other" }, archived: false }]; };
  const w = world(t, { gh: { closed: [91] } });
  const a = w.run(91, "planner", { agentId: "g1", workspaceId: "ws-a" });
  const b = w.run(91, "verifier", { agentId: "g2", workspaceId: "ws-b" });
  w.engine.backends = { memory: { archive: missing, list } };
  assert.deepEqual((await archiveAgents(w.engine, { issue: 91 })).sort(), [a, b].sort());
  assert.deepEqual(seen, [{ labels: { "apm.repo": "acme/widgets" } }]);
});

test("a real archive failure stays a leftover: the agent exists, the list fails, or no backend serves the kind", async (t) => {
  const exists = goneWorld(t, 83, "memory", "live", { archive: missing, list: async () => [{ handle: { agentId: "live" }, archived: false }] });
  assert.deepEqual(await archiveAgents(exists.w.engine, { issue: 83 }), []);
  assert.equal(archivedAt(exists.w, exists.rid), undefined);
  const down = goneWorld(t, 84, "memory", "x", { archive: missing, list: async () => { throw new Error("daemon down"); } });
  assert.deepEqual(await archiveAgents(down.w.engine, { issue: 84 }), []);
  assert.equal(archivedAt(down.w, down.rid), undefined);
  const v1down = goneWorld(t, 85, "v1", "5091", { archive: missing, list: async () => { throw new Error("daemon down"); } });
  assert.deepEqual(await archiveAgents(v1down.w.engine, { issue: 85 }), []);
  const none = goneWorld(t, 86, "memory", "y", { archive: missing });
  none.w.engine.backends = {};
  assert.deepEqual(await archiveAgents(none.w.engine, { issue: 86 }), []);
});

test("one sweep archives at most engine.cleanupArchivesPerTick workspaces; an issue with a deferred one stays unclean", async (t) => {
  const issues = Array.from({ length: 10 }, (_, i) => 100 + i);
  const w = world(t, { gh: { closed: issues } });
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 3 } };
  for (const n of issues) {
    const wt = w.tree(n);
    mem.plantWorkspace({ id: `ws-${n}`, directory: path.join(wt, "sub"), projectId: `p-${n}` });
  }
  const sweep = async () => {
    const before = mem.archivedWorkspaces.length;
    const out = await cleanClosedIssues(w.engine, w.snap());
    return { out, archived: mem.archivedWorkspaces.length - before };
  };
  const first = await sweep();
  assert.equal(first.archived, 3);
  assert.equal(first.out.deferred, 7);
  assert.deepEqual(first.out.map((x) => x.issue), [100, 101, 102], "only the issues whose workspaces were all archived are cleaned");
  assert.equal(readEvents(w.dir, { kind: "issue.cleaned" }).length, 3);
  assert.deepEqual(readEvents(w.dir, { kind: "cleanup.deferred" }).map((e) => [e.archived, e.deferred]), [[3, 7]]);
  assert.equal((await sweep()).archived, 3);
  assert.equal((await sweep()).archived, 3);
  const last = await sweep();
  assert.equal(last.archived, 1);
  assert.equal(last.out.deferred, 0);
  assert.equal(readEvents(w.dir, { kind: "issue.cleaned" }).length, 10);
  assert.equal(readEvents(w.dir, { kind: "cleanup.deferred" }).length, 3, "no event once nothing is deferred");
  assert.equal(new Set(mem.archivedWorkspaces).size, 10);
});

test("the merge pass archives all of its issue's workspaces with no per-tick limit", async (t) => {
  const w = world(t);
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 1 } };
  const wt = w.tree(120);
  for (const k of [1, 2, 3]) mem.plantWorkspace({ id: `ws-m${k}`, directory: path.join(wt, `s${k}`), projectId: `p-m${k}` });
  const out = await cleanMerged(w.engine, 120, {});
  assert.ok(out.done);
  assert.deepEqual([...new Set(mem.archivedWorkspaces)].sort(), ["ws-m1", "ws-m2", "ws-m3"]);
});

test("a workspace whose archive call fails uses no slot on later ticks, and the issue ends clean with every archived id (#1166)", async (t) => {
  const w = world(t, { gh: { closed: [130, 131] } });
  const mem = memoryBackend();
  const failing = new Set(["bad-1", "bad-2", "bad-3"]);
  const attempts = [];
  const archive = mem.archiveWorkspace;
  mem.archiveWorkspace = (id) => {
    attempts.push(id);
    if (failing.has(id)) throw new Error("daemon refused");
    return archive(id);
  };
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 3 } };
  const wt = w.tree(130);
  const wt2 = w.tree(131);
  for (const id of ["bad-1", "bad-2", "bad-3", "ok-4", "ok-5"]) mem.plantWorkspace({ id, directory: path.join(wt, id), projectId: `p-${id}` });
  mem.plantWorkspace({ id: "ok-131", directory: path.join(wt2, "x"), projectId: "p-131" });
  const first = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(first.deferred, 3, "ok-4, ok-5 and issue 131's workspace wait");
  assert.deepEqual(readEvents(w.dir, { kind: "cleanup.deferred" }).map((e) => [e.archived, e.deferred]), [[0, 3]], "failed calls are not counted as archived");
  const second = await cleanClosedIssues(w.engine, w.snap());
  assert.equal(second.deferred, 0);
  assert.deepEqual(attempts.filter((id) => failing.has(id)).sort(), ["bad-1", "bad-2", "bad-3"], "each failing id is tried once");
  assert.deepEqual(second.map((x) => x.issue), [130, 131]);
  assert.deepEqual([...second[0].workspaces].sort(), ["ok-4", "ok-5"]);
});

test("the ids archived on earlier ticks are part of the issue.cleaned record (#1166)", async (t) => {
  const w = world(t, { gh: { closed: [140] } });
  const mem = memoryBackend();
  w.engine.backends = { memory: mem };
  w.engine.config = { ...w.engine.config, engine: { ...w.engine.config.engine, cleanupArchivesPerTick: 3 } };
  const wt = w.tree(140);
  for (const k of [1, 2, 3, 4, 5]) mem.plantWorkspace({ id: `w${k}`, directory: path.join(wt, `s${k}`), projectId: `p${k}` });
  assert.deepEqual(await cleanClosedIssues(w.engine, w.snap()), []);
  const out = await cleanClosedIssues(w.engine, w.snap());
  assert.deepEqual([...out[0].workspaces].sort(), ["w1", "w2", "w3", "w4", "w5"]);
});
