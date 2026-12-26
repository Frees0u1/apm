// Makes `npm run typecheck` read workflow/lib/engine/backend.d.mts: a break in the type file fails here.
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentView, Backend, BackendHandle, CreateSpec, LastTurn } from "../workflow/lib/engine/backend.mjs";
import { assertBackend } from "../workflow/lib/engine/backend.mjs";

const handle: BackendHandle = { kind: "x", agentId: "a1", external: true };
const view: AgentView = { handle, labels: {}, status: "idle", pendingPermissions: 0, requests: [], archived: false, lastFailure: { error: "e", turnId: "t1" } };
const turn: LastTurn = { text: "done", at: "now" };
const spec: CreateSpec = { run: "r", title: "t", cwd: "/x", provider: "claude", model: "", prompt: "p", labels: {}, metadata: {}, idempotencyKey: "r", preConfine: () => null, primaryProject: true, project: { name: "n", root: "/x" } };

// A backend with the required members and none of the optional ones conforms.
const minimal: Backend = {
  kind: "x",
  create: () => handle,
  list: () => [view],
  status: () => null,
  lastTurn: () => turn,
  send: () => {},
  respondToPermission: () => {},
  archive: () => {},
};

// @ts-expect-error a backend without `archive` does not conform
const missingArchive: Backend = { kind: "x", create: () => handle, list: () => [], status: () => null, lastTurn: () => null, send: () => {}, respondToPermission: () => {} };

// @ts-expect-error a view needs `lastFailure`
const noFailure: AgentView = { handle, labels: {}, status: "idle", pendingPermissions: 0, requests: [], archived: false };

test("the backend contract types load", () => {
  assert.equal(assertBackend(minimal), minimal);
  assert.ok(spec && missingArchive && noFailure);
});
