import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { releaseRequest, requestIdOf, sweepRequests, type CleanupDeps } from "../server/request-cleanup.ts";

// A fake Paseo (workspaces and projects are plain lists) over a real temporary cache directory.
async function setup() {
  const cache = await mkdtemp(path.join(tmpdir(), "apm-cleanup-"));
  const root = path.join(cache, "requests");
  await mkdir(root, { recursive: true });
  const workspaces: { id: string; workspaceDirectory: string; projectRootPath: string; archivedAt?: string }[] = [];
  const projects: { projectId: string; projectRootPath: string }[] = [];
  const archived: string[] = [];
  const removed: string[] = [];
  const fail = { project: false };
  const deps: CleanupDeps = {
    cache,
    api: {
      workspaces: {
        list: async () => ({ entries: workspaces, pageInfo: { hasMore: false, nextCursor: null } }),
        archive: async (id) => { archived.push(id); },
      },
    },
    client: {
      listProjects: async () => ({ projects }),
      removeProject: async (id) => { if (fail.project) throw new Error("daemon refused"); removed.push(id); },
    },
  };
  const request = async (id: string) => {
    const dir = path.join(root, id);
    await mkdir(dir, { recursive: true });
    await mkdir(path.join(cache, "request-images", id), { recursive: true });
    workspaces.push({ id: `w-${id}`, workspaceDirectory: dir, projectRootPath: dir });
    projects.push({ projectId: `p-${id}`, projectRootPath: dir });
    return dir;
  };
  return { cache, root, deps, workspaces, projects, archived, removed, fail, request };
}

test("requestIdOf: only paths strictly inside a request folder name a request", async () => {
  const s = await setup();
  const outside = await mkdtemp(path.join(tmpdir(), "apm-outside-"));
  await symlink(outside, path.join(s.root, "linked"));
  assert.equal(await requestIdOf(s.root, path.join(s.root, "req-1")), "req-1");
  assert.equal(await requestIdOf(s.root, path.join(s.root, "req-1", "sub", "deeper")), "req-1");
  assert.equal(await requestIdOf(s.root, s.root), null, "the root itself");
  assert.equal(await requestIdOf(s.root, path.join(s.cache, "requests-other", "req-1")), null, "a sibling that shares the prefix");
  assert.equal(await requestIdOf(s.root, path.join(s.root, "..", "elsewhere")), null);
  assert.equal(await requestIdOf(s.root, path.join(s.root, "req-1", "..", "..", "x")), null);
  assert.equal(await requestIdOf(s.root, "/"), null);
  assert.equal(await requestIdOf(s.root, path.join(s.root, "linked")), null, "a symlink to a folder outside");
  assert.equal(await requestIdOf(s.root, path.join(s.root, ".hidden dir")), null, "not shaped like an id");
});

test("releaseRequest: archives the workspace, deletes the project, removes the folder and the images", async () => {
  const s = await setup();
  const dir = await s.request("req-1");
  await s.request("req-2");
  assert.deepEqual(await releaseRequest(s.deps, "req-1"), []);
  assert.deepEqual(s.archived, ["w-req-1"]);
  assert.deepEqual(s.removed, ["p-req-1"]);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(path.join(s.cache, "request-images", "req-1")), false);
  assert.equal(existsSync(path.join(s.root, "req-2")), true, "another request is untouched");
});

test("releaseRequest: nothing outside <cache>/requests/<id> is touched", async () => {
  const s = await setup();
  await s.request("req-1");
  const sibling = path.join(s.cache, "requests-other");
  const outside = await mkdtemp(path.join(tmpdir(), "apm-outside-"));
  await mkdir(sibling, { recursive: true });
  await writeFile(path.join(outside, "keep"), "x");
  await symlink(outside, path.join(s.root, "req-3"));
  for (const [name, dir] of [["root", s.root], ["sibling", sibling], ["outside", outside], ["link", path.join(s.root, "req-3")]] as const) {
    s.workspaces.push({ id: `w-${name}`, workspaceDirectory: dir, projectRootPath: dir });
    s.projects.push({ projectId: `p-${name}`, projectRootPath: dir });
  }
  assert.deepEqual(await releaseRequest(s.deps, "req-1"), []);
  assert.deepEqual(await releaseRequest(s.deps, "req-3"), []);
  assert.deepEqual(await releaseRequest(s.deps, ".."), [`not a request id: ..`]);
  assert.deepEqual(s.archived, ["w-req-1"]);
  assert.deepEqual(s.removed, ["p-req-1"]);
  assert.equal(existsSync(path.join(outside, "keep")), true, "the symlink is removed, not what it points to");
  assert.equal(existsSync(s.root), true);
  assert.equal(existsSync(sibling), true);
});

test("releaseRequest: a failing step is reported, the others still run", async () => {
  const s = await setup();
  const dir = await s.request("req-1");
  s.fail.project = true;
  const left = await releaseRequest(s.deps, "req-1");
  assert.equal(left.length, 1);
  assert.match(left[0], new RegExp(`Paseo project ${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} not deleted: daemon refused`));
  assert.deepEqual(s.archived, ["w-req-1"]);
  assert.equal(existsSync(dir), false);
  // The project is still found by its path, so a later release finishes the job.
  s.fail.project = false;
  assert.deepEqual(await releaseRequest(s.deps, "req-1"), []);
  assert.deepEqual(s.removed, ["p-req-1"]);
});

test("releaseRequest: Paseo unreadable is a leftover, and the files are still removed", async () => {
  const s = await setup();
  const dir = await s.request("req-1");
  s.deps.client.listProjects = async () => { throw new Error("no daemon"); };
  const left = await releaseRequest(s.deps, "req-1");
  assert.deepEqual(left, ["Paseo not read: no daemon"]);
  assert.equal(existsSync(dir), false);
});

test("sweepRequests: releases requests no one claims, keeps live ones and agents still running there", async () => {
  const s = await setup();
  await s.request("orphan");
  await s.request("live");
  const busyDir = await s.request("busy");
  await mkdir(path.join(s.root, "stray-folder"), { recursive: true });
  await mkdir(path.join(s.cache, "request-images", "stray-images"), { recursive: true });
  const left = await sweepRequests(s.deps, (id) => id === "live", [path.join(busyDir, "nested")]);
  assert.equal(left.size, 0);
  assert.deepEqual(s.archived, ["w-orphan"]);
  assert.deepEqual(s.removed, ["p-orphan"]);
  assert.equal(existsSync(path.join(s.root, "orphan")), false);
  assert.equal(existsSync(path.join(s.root, "stray-folder")), false);
  assert.equal(existsSync(path.join(s.cache, "request-images", "stray-images")), false);
  assert.equal(existsSync(path.join(s.root, "live")), true);
  assert.equal(existsSync(path.join(s.root, "busy")), true);
});

test("sweepRequests: reports a failed release per id and throws when Paseo cannot be read", async () => {
  const s = await setup();
  await s.request("orphan");
  s.fail.project = true;
  const left = await sweepRequests(s.deps, () => false);
  assert.match(left.get("orphan")![0], /not deleted: daemon refused/);
  s.deps.api.workspaces.list = async () => { throw new Error("no daemon"); };
  await assert.rejects(sweepRequests(s.deps, () => false), /no daemon/);
  // A request that becomes live while the sweep runs is not taken.
  s.deps.api.workspaces.list = async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } });
  s.fail.project = false;
  await s.request("late");
  assert.equal((await sweepRequests(s.deps, (id) => id === "late")).size, 0);
  assert.equal(existsSync(path.join(s.root, "late")), true);
});
