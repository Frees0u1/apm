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

// Every key that CreateSpec declares, and no other. `satisfies` makes `npm run typecheck` fail on a missing or an extra key.
type DeclaredKeys<T> = { [K in keyof T as string extends K ? never : K]: T[K] };
const CREATE_SPEC_KEYS = {
  run: true, title: true, workspaceTitle: true, cwd: true, worktree: true, worktreeKey: true, provider: true, model: true,
  thinking: true, mode: true, prompt: true, attachments: true, outputSchema: true, labels: true, metadata: true,
  idempotencyKey: true, project: true, primaryProject: true, preConfine: true, mcpServers: true, preapproved: true,
} satisfies Record<keyof DeclaredKeys<CreateSpec>, true>;

// launch.mjs is plain JavaScript: the compiler cannot see the keys it sends, so a run records them.
const load = async (file: string) => import(file);

test("the create spec that launch.mjs sends holds only keys that CreateSpec declares", async (t) => {
  const { setup, issue } = await load("./engine-tick-helper.mjs");
  const { tick } = await load("../workflow/lib/engine/tick.mjs");
  const SECRET = "test-secret";
  const old = process.env.APM_TEST_CONTRACT_TOKEN;
  process.env.APM_TEST_CONTRACT_TOKEN = SECRET;
  t.after(() => {
    if (old === undefined) delete process.env.APM_TEST_CONTRACT_TOKEN;
    else process.env.APM_TEST_CONTRACT_TOKEN = old;
  });
  const { mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...engine.config, mcp: { servers: { tracker: { type: "stdio", command: "tracker-mcp", env: ["APM_TEST_CONTRACT_TOKEN"] } } } };
  assert.equal((await tick(engine)).started.length, 1);
  const [agent] = [...mem.agents.values()];
  assert.ok("mcpServers" in agent.spec && "preapproved" in agent.spec, "the run sends both options");
  const undeclared = Object.keys(agent.spec).filter((k) => !(k in CREATE_SPEC_KEYS));
  assert.deepEqual(undeclared, [], "declare each create option in CreateSpec (backend.d.mts) and CREATE_SPEC_KEYS");
});

test("the backend contract types load", () => {
  assert.equal(assertBackend(minimal), minimal);
  assert.ok(spec && missingArchive && noFailure);
});
