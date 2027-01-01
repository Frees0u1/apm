// The backend contract (workflow/lib/engine/backend.d.mts) as rules, run against every backend over a fake (no real
// port, socket or network, no tokens). A new backend adds a harness to HARNESSES and must pass every rule.
import assert from "node:assert/strict";
import test from "node:test";
import { assertBackend, BACKEND_METHODS } from "../workflow/lib/engine/backend.mjs";
import { HARNESSES } from "./backend-conformance-helper.mjs";

const VIEW_KEYS = ["handle", "labels", "status", "pendingPermissions", "requests", "archived", "lastFailure"];

for (const { name, make } of HARNESSES) {
  test(`${name}: assertBackend accepts the backend and the required methods exist`, () => {
    const { backend } = make();
    assert.equal(assertBackend(backend), backend);
    for (const method of BACKEND_METHODS) assert.equal(typeof backend[method], "function", method);
  });

  test(`${name}: create returns a handle and status returns the view shape`, async () => {
    const { backend, spec } = make();
    const handle = await backend.create(spec());
    assert.equal(handle.kind, backend.kind);
    assert.equal(typeof handle.agentId, "string");
    const view = await backend.status(handle);
    for (const key of VIEW_KEYS) assert.ok(key in view, `status() lacks ${key}`);
    assert.deepEqual(view.handle.agentId, handle.agentId);
    assert.ok(["initializing", "running", "idle", "error", "closed"].includes(view.status));
    assert.equal(view.lastFailure, null);
    const listed = await backend.list({ labels: { "apm.run": "r1" } });
    assert.equal(listed.length, 1);
    for (const key of VIEW_KEYS) assert.ok(key in listed[0], `list() lacks ${key}`);
  });

  test(`${name}: list throws when it cannot read the list`, async () => {
    const h = make();
    await h.backend.create(h.spec());
    h.failList();
    await assert.rejects(async () => h.backend.list({ labels: { "apm.run": "r1" } }));
  });

  test(`${name}: list throws on a cut-off read and never returns a short list`, async () => {
    const h = make();
    await h.backend.create(h.spec());
    h.cutList();
    await assert.rejects(async () => h.backend.list({ labels: { "apm.run": "r1" } }));
  });

  test(`${name}: status returns null for a missing agent`, async () => {
    const h = make();
    assert.equal(await h.backend.status(h.plantMissing()), null);
  });

  test(`${name}: status throws for any other read error`, async () => {
    const h = make();
    const handle = await h.backend.create(h.spec());
    h.failStatus();
    await assert.rejects(async () => h.backend.status(handle));
  });

  const h0 = make();
  for (const mode of Object.keys(h0.failModes)) {
    test(`${name}: lastFailure.turnId names the failed turn (${mode})`, async () => {
      const h = make();
      const handle = await h.backend.create(h.spec());
      h.failModes[mode](handle, "turn-7");
      const view = await h.backend.status(handle);
      assert.equal(view.lastFailure?.turnId, "turn-7");
    });
  }

  test(`${name}: create with the same idempotencyKey returns the same handle`, async () => {
    const h = make();
    const first = await h.backend.create(h.spec());
    const second = await h.backend.create(h.spec());
    assert.equal(second.agentId, first.agentId);
    assert.equal((await h.backend.list({ labels: { "apm.run": "r1" } })).length, 1);
  });

  test(`${name}: create calls preConfine before the agent starts`, async () => {
    const h = make();
    const seen = [];
    const handle = await h.backend.create(h.spec({ preConfine: (directory) => { seen.push({ directory, started: h.started() }); return null; } }));
    assert.equal(seen.length, 1, "preConfine runs once");
    assert.equal(seen[0].started, false, "the agent had not started when preConfine ran");
    assert.equal(typeof seen[0].directory, "string");
    assert.equal(h.started(), true);
    assert.ok(handle.agentId);
  });

  test(`${name}: create calls preConfine with the worktree directory before the agent starts`, async () => {
    const h = make();
    const seen = [];
    await h.backend.create(h.worktreeSpec({ preConfine: (directory) => { seen.push({ directory, started: h.started() }); return null; } }));
    assert.deepEqual(seen, [{ directory: h.worktreeDirectory, started: false }]);
    assert.equal(h.started(), true);
  });

  // Fake secret values only: a failure prints the spec.
  test(`${name}: create keeps mcpServers and preapproved`, async () => {
    const h = make();
    const mcpServers = {
      tracker: { type: "stdio", command: "tracker-mcp", args: ["--quiet"], env: { TRACKER_TOKEN: "test-secret" } },
      docs: { type: "http", url: "https://mcp.example.test/mcp", headers: { Authorization: "Bearer test-secret" } },
    };
    const preapproved = [{ kind: "mcp", server: "docs", tool: "search" }];
    await h.backend.create(h.spec({ mcpServers, preapproved }));
    assert.deepEqual(h.createOptions(), { mcpServers, preapproved });
  });

  test(`${name}: create without mcpServers or with an empty preapproved list records neither`, async () => {
    const h = make();
    await h.backend.create(h.spec({ preapproved: [] }));
    assert.deepEqual(h.createOptions(), {});
  });

  test(`${name}: archive refuses a handle with external: true`, async () => {
    const h = make();
    const handle = await h.backend.create(h.spec());
    await assert.rejects(async () => h.backend.archive({ ...handle, external: true }), (e) => e.code === "EXTERNAL");
    assert.equal(h.archives(), 0, "nothing was archived");
    await h.backend.archive(handle);
    assert.equal(h.archives(), 1, "an own handle is archived");
  });

  // The engine finds the optional methods with typeof, so a backend without dispose skips the rule.
  const hasDispose = typeof h0.backend.dispose === "function";
  test(`${name}: dispose can run two times without an error`, { skip: hasDispose ? false : "the backend has no dispose (optional)" }, async () => {
    const h = make();
    await h.backend.create(h.spec());
    const live = h.subscriptions();
    if (live !== null) assert.ok(live > 0, "the agent has a live timeline subscription");
    h.backend.dispose();
    if (live !== null) assert.equal(h.subscriptions(), 0, "dispose unsubscribes every live timeline subscription");
    h.backend.dispose();
  });
}
