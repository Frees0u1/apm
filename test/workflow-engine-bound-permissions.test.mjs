// Bound, unarchived implementer session permission reconciliation, brokering, surfacing, answering, and retention.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { panelState, pendingPermissions } from "../workflow/lib/engine/panel.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { hasFreeRoleSlot } from "../workflow/lib/engine/non-blocking.mjs";
import { ORPHAN_STOP_MS, answerPermission, resolvePermissionTarget } from "../workflow/lib/engine/permissions.mjs";
import { engineRead } from "../workflow/lib/engine/reads.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { settleSignals } from "../workflow/lib/engine/signal-expiry.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { brokerPass, reconcile } from "../workflow/lib/engine/tick.mjs";
import { computeWatch } from "../workflow/lib/engine/watch.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-bound-perm-"));
  const dir = path.join(root, "state");
  const worktree = path.join(root, "wt-660");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-14T00:39:00Z");
  const now = () => clock;
  const config = { ...base, root, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } } };
  const state = filesState(dir);
  const store = new ConfigStore({ root, slug: "acme/widgets", env: { XDG_CONFIG_HOME: path.join(root, "cfg"), XDG_STATE_HOME: path.join(root, "st") }, now });

  const agents = new Map();
  const responses = [];
  const backend = {
    kind: "paseo",
    // Simulates Paseo list() returning empty (e.g. no LIVE runs passed, or global list omits agent)
    async list() {
      return [];
    },
    async status(handle) {
      return agents.get(handle?.agentId) ?? null;
    },
    async respondToPermission(handle, requestId, response) {
      responses.push({ agentId: handle.agentId, requestId, response });
      const a = agents.get(handle.agentId);
      if (a && Array.isArray(a.requests)) {
        a.requests = a.requests.filter((q) => q.id !== requestId);
        a.pendingPermissions = a.requests.length;
      }
    },
  };

  const engine = { dir, state, config, store, repo: "acme/widgets", now, backends: { paseo: backend } };
  return { root, dir, worktree, state, store, config, engine, agents, responses, backend, advance: (ms) => (clock += ms) };
}

test("AC-1 & AC-2: bound unarchived implementer with missing run reconciles via status() and brokers under implementer policy", async (t) => {
  const { worktree, state, engine, agents, responses } = setup(t);
  // Bind issue 660 to agent 9e73a8cf with original run c4c1ef71a6ca, but NO live run record exists in state.
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", engine.now());

  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "waiting",
    archived: false,
    pendingPermissions: 3,
    requests: [
      // Authorized routine worktree command -> should auto-approve
      { id: "perm-routine", name: "Bash", input: { command: "git status" } },
      // Tier 0 forbidden command -> should auto-deny
      { id: "perm-forbidden", name: "Bash", input: { command: "gh pr merge 1" } },
      // Human-only / unclassified command -> should stay pending
      { id: "perm-human", name: "Bash", input: { command: "curl https://example.com/hook" } },
    ],
  });

  const res = await brokerPass(engine);
  assert.equal(res.runs, 1);
  assert.equal(res.pending, 1);

  const routineResp = responses.find((r) => r.requestId === "perm-routine");
  assert.equal(routineResp?.response?.behavior, "allow");
  const forbiddenResp = responses.find((r) => r.requestId === "perm-forbidden");
  assert.equal(forbiddenResp?.response?.behavior, "deny");
  assert.equal(responses.find((r) => r.requestId === "perm-human"), undefined);

  const b = implementers.readBinding(state, 660);
  assert.equal(b.permissions["perm-routine"], "approve");
  assert.equal(b.permissions["perm-forbidden"], "deny");
  assert.equal(b.permissions["perm-human"], "pending");
  assert.equal(b.orphanLive?.agentId, "9e73a8cf");
  assert.equal(b.orphanLive?.pendingPermissions, 1);
});

test("#1668 AC-5: a decided id the backend no longer lists leaves the binding; one it still lists stays", async (t) => {
  const { worktree, state, engine, agents } = setup(t);
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", engine.now());
  const routine = { id: "perm-routine", name: "Bash", input: { command: "git status" } };
  const forbidden = { id: "perm-forbidden", name: "Bash", input: { command: "gh pr merge 1" } };
  const human = { id: "perm-human", name: "Bash", input: { command: "curl https://example.com/hook" } };
  agents.set("9e73a8cf", { handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree }, status: "waiting", archived: false, pendingPermissions: 3, requests: [routine, forbidden, human] });
  await brokerPass(engine);
  assert.deepEqual(Object.keys(implementers.readBinding(state, 660).permissions).sort(), ["perm-forbidden", "perm-human", "perm-routine"]);
  // The backend answered two of them and no longer lists them; it still lists the routine one (and the human one).
  agents.get("9e73a8cf").requests = [routine, human];
  await brokerPass(engine);
  const b = implementers.readBinding(state, 660);
  assert.deepEqual(Object.keys(b.permissions).sort(), ["perm-human", "perm-routine"], "the unlisted decided id is pruned");
  assert.equal(b.permissions["perm-routine"], "approve", "a listed decided id keeps its answer");
});

test("#1668 review: a binding id another pass decided after this pass read its list is not pruned", async (t) => {
  const { worktree, state, engine, agents, backend } = setup(t);
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", engine.now());
  const routine = { id: "perm-routine", name: "Bash", input: { command: "git status" } };
  agents.set("9e73a8cf", { handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree }, status: "waiting", archived: false, pendingPermissions: 1, requests: [routine] });
  // While this pass answers the listed request, a concurrent pass decides another one this pass's list does not hold.
  const respond = backend.respondToPermission;
  backend.respondToPermission = async (...args) => {
    await respond(...args);
    implementers.editBinding(state, 660, (cur) => ({ ...cur, permissions: { ...cur.permissions, "perm-other": "approve" } }), engine.now());
  };
  await brokerPass(engine);
  assert.deepEqual(Object.keys(implementers.readBinding(state, 660).permissions).sort(), ["perm-other", "perm-routine"]);
});

test("AC-3: pending requests and orphaned-live sessions surface in asks, panel, watch, and signal-expiry with deduplication", async (t) => {
  const { dir, worktree, state, config, store, engine, agents, advance } = setup(t);
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: 661,
  }, "test", engine.now());

  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "waiting",
    archived: false,
    pendingPermissions: 1,
    requests: [{ id: "permission-014fc36b", name: "Bash", input: { command: "curl https://example.com/hook" } }],
  });

  await reconcile(engine, []);

  // engine asks (JSON and text)
  const asksJson = JSON.parse(engineRead("asks", dir, { flag: (f) => f === "--json", option: () => null, positional: () => [] }, "").out);
  assert.equal(asksJson.length, 1);
  assert.equal(asksJson[0].run, "c4c1ef71a6ca");
  assert.equal(asksJson[0].request, "permission-014fc36b");
  assert.equal(asksJson[0].agentId, "9e73a8cf");

  const asksText = engineRead("asks", dir, { flag: () => false, option: () => null, positional: () => [] }, "").out;
  assert.match(asksText, /c4c1ef71a6ca/);
  assert.match(asksText, /permission-014fc36b/);
  assert.match(asksText, /9e73a8cf/);

  // panelState
  const panel = panelState({ config, dir, state, store, now: engine.now() });
  assert.equal(panel.permissions.length, 1);
  assert.equal(panel.permissions[0].agentId, "9e73a8cf");
  assert.equal(panel.permissions[0].request, "permission-014fc36b");

  // Deduplication against a live run with the same (agentId, request)
  const fakeLiveRun = {
    run: "live-run-1", role: "implementer", state: "waiting", provider: "claude", model: "sonnet",
    ref: { issue: 660, pr: 661 }, backend: { kind: "paseo", agentId: "9e73a8cf" },
    permissions: { "permission-014fc36b": "pending" },
    asks: { "permission-014fc36b": { subject: "curl https://example.com/hook", rule: "unclassified", pattern: null, at: new Date(engine.now()).toISOString() } },
  };
  const deduped = pendingPermissions([fakeLiveRun], null, implementers.listBindings(state));
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].run, "live-run-1");

  // signal-expiry keeps the permission signal while pending
  const beforeSettle = signals.pendingSignals(state).filter((s) => s.kind === "permission");
  assert.equal(beforeSettle.length, 1);
  settleSignals(engine, null, [], engine.now() + 1000);
  assert.equal(signals.pendingSignals(state).filter((s) => s.kind === "permission").length, 1);

  // watch facts surface orphaned-session immediately and permission after 1h
  const watchNow = computeWatch(engine, null, engine.now());
  assert.ok(watchNow.some((f) => f.kind === "orphaned-session" && f.issue === 660));
  advance(3_600_000 + 1000);
  const watchLater = computeWatch(engine, null, engine.now());
  assert.ok(watchLater.some((f) => f.kind === "permission" && f.issue === 660));
});

test("AC-4: answerPermission and resolvePermissionTarget answer pending requests on bound sessions with missing run", async (t) => {
  const { dir, worktree, state, store, engine, agents, responses, backend } = setup(t);
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", engine.now());

  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "waiting",
    archived: false,
    pendingPermissions: 1,
    requests: [{ id: "permission-014fc36b", name: "Bash", input: { command: "curl https://example.com/hook" } }],
  });

  await brokerPass(engine);
  const target = resolvePermissionTarget(dir, "c4c1ef71a6ca", "permission-014fc36b");
  assert.equal(target?.backend?.agentId, "9e73a8cf");

  const ans = await answerPermission(engine, "c4c1ef71a6ca", "permission-014fc36b", "always", { by: "alice", backend });
  assert.equal(ans.answer, "always");
  assert.equal(ans.issue, 660);
  assert.ok(ans.grant?.id);
  assert.equal(store.grants().some((g) => g.id === ans.grant.id && g.role === "implementer"), true);
  assert.equal(responses.at(-1)?.response?.behavior, "allow");

  const b = implementers.readBinding(state, 660);
  assert.equal(b.permissions["permission-014fc36b"], "approve");
  assert.equal(b.asks["permission-014fc36b"], undefined);
});

test("a maintainer Deny on a bound session names the capability a request no rule matched needs", async (t) => {
  const { worktree, state, engine, agents, responses, backend } = setup(t);
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", engine.now());
  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "waiting", archived: false, pendingPermissions: 1,
    requests: [{ id: "permission-yarn", name: "Bash", input: { command: "yarn add react" } }],
  });
  await brokerPass(engine);
  assert.equal(implementers.readBinding(state, 660).asks["permission-yarn"].rule, "needs:command/yarn");
  await answerPermission(engine, "c4c1ef71a6ca", "permission-yarn", "deny", { by: "alice", backend });
  assert.match(responses.at(-1).response.message, /capability `command\/yarn`.*pattern `yarn add \*`.*do not send a similar request/);
});

test("AC-5: state.prune preserves runs referenced by active bindings; vanished/archived/resolved sessions clear stale state", async (t) => {
  const { worktree, state, engine, agents } = setup(t);
  const oldMs = Date.parse("2026-10-01T00:00:00Z");
  // Create two old recorded runs: one referenced by binding 660, one unreferenced.
  const kept = runs.newRun({ repo: "acme/widgets", issue: 660, role: "implementer", phase: "implement" }, oldMs);
  kept.state = "recorded";
  kept.routed = { at: new Date(oldMs).toISOString(), next: "none" };
  runs.createRun(state, kept, oldMs);

  const pruned = runs.newRun({ repo: "acme/widgets", issue: 661, role: "implementer", phase: "implement" }, oldMs);
  pruned.state = "recorded";
  pruned.routed = { at: new Date(oldMs).toISOString(), next: "none" };
  runs.createRun(state, pruned, oldMs);

  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: kept.run, provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", oldMs);

  const result = state.prune({ keepDays: 30, at: engine.now() });
  assert.equal(result.runs, 1);
  assert.ok(runs.readRun(state, kept.run), "run referenced by active binding must be preserved");
  assert.equal(runs.readRun(state, pruned.run), null, "unreferenced old run should be pruned");

  // Pending request cleared when resolved in Paseo
  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "waiting", archived: false, pendingPermissions: 1,
    requests: [{ id: "perm-1", name: "Bash", input: { command: "curl https://example.com" } }],
  });
  await brokerPass(engine);
  assert.equal(implementers.readBinding(state, 660).permissions["perm-1"], "pending");

  // Resolved in Paseo -> idle with no requests
  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "idle", archived: false, pendingPermissions: 0, requests: [],
  });
  await brokerPass(engine);
  assert.equal(implementers.readBinding(state, 660).permissions["perm-1"], undefined);
  assert.equal(implementers.readBinding(state, 660).orphanLive, undefined);

  // Vanished session clears stale pending permissions
  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "waiting", archived: false, pendingPermissions: 1,
    requests: [{ id: "perm-2", name: "Bash", input: { command: "curl https://example.com" } }],
  });
  await brokerPass(engine);
  assert.equal(implementers.readBinding(state, 660).permissions["perm-2"], "pending");

  agents.delete("9e73a8cf");
  await brokerPass(engine);
  assert.equal(implementers.readBinding(state, 660).permissions, undefined);
  assert.equal(implementers.readBinding(state, 660).orphanLive, undefined);
});

test("review-fix: covered live run clears stale binding permissions; queued inbox event does not skip reconciliation", async (t) => {
  const { worktree, state, engine, agents } = setup(t);
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", engine.now());

  // Queue a follow-up inbox event before permissions/orphanLive are populated.
  implementers.postEvent(state, 660, { key: "m1", kind: "implement", source: "maintainer", text: "Continue." }, engine.now());
  agents.set("9e73a8cf", {
    handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree },
    status: "waiting", archived: false, pendingPermissions: 1,
    requests: [{ id: "req-1", name: "Bash", input: { command: "curl https://example.com" } }],
  });

  // Finding 2: must reconcile despite queued inbox event.
  const res = await brokerPass(engine);
  assert.equal(res.runs, 1);
  assert.equal(res.pending, 1);
  assert.equal(implementers.readBinding(state, 660).permissions["req-1"], "pending");
  assert.equal(implementers.readBinding(state, 660).orphanLive?.agentId, "9e73a8cf");

  // Finding 1: once a LIVE run covers the agent/issue, stale binding permissions/asks/orphanLive are all cleared.
  const liveRun = runs.newRun({ repo: "acme/widgets", issue: 660, role: "implementer", phase: "implement" }, engine.now());
  liveRun.state = "running";
  liveRun.backend = { kind: "paseo", agentId: "9e73a8cf" };
  runs.createRun(state, liveRun, engine.now());

  await brokerPass(engine);
  const b = implementers.readBinding(state, 660);
  assert.equal(b.permissions, undefined);
  assert.equal(b.asks, undefined);
  assert.equal(b.orphanLive, undefined);
  assert.equal(pendingPermissions([liveRun], null, implementers.listBindings(state)).length, 0);
});

// A bound session that runs in the backend with no live engine run.
function orphanSession(ctx, { inbox = false } = {}) {
  const { worktree, state, engine, agents } = ctx;
  implementers.bindAgent(state, 660, {
    agent: { kind: "paseo", agentId: "9e73a8cf", run: "c4c1ef71a6ca", provider: "claude", model: "sonnet" },
    provider: "claude", model: "sonnet", worktree, pr: null,
  }, "test", engine.now());
  if (inbox) implementers.postEvent(state, 660, { key: "retry:1", kind: "implement", source: "maintainer", text: "Continue." }, engine.now());
  agents.set("9e73a8cf", { handle: { kind: "paseo", agentId: "9e73a8cf", cwd: worktree }, status: "running", archived: false, pendingPermissions: 0, requests: [] });
}

function liveRun(ctx, issue) {
  const r = runs.newRun({ repo: "acme/widgets", issue, role: "implementer", phase: "implement" }, ctx.engine.now());
  r.state = "running";
  runs.createRun(ctx.state, r, ctx.engine.now());
}

const turnJob = { role: "implementer", issue: 660, phase: "revise", turn: { kind: "revise", head: null, events: [] }, provider: "claude", model: "sonnet", pinned: true };
const admitCtx = (c, job) => gatherAdmitContext(c.config, c.dir, { state: c.state, store: c.store, job, now: c.engine.now(), issue: null, openIssues: new Set() });

test("#1985 AC-1, AC-6: the turn of an orphan-live binding is admitted although every implementer slot is busy", async (t) => {
  const c = setup(t);
  orphanSession(c, { inbox: true });
  liveRun(c, 1);
  liveRun(c, 2);
  await brokerPass(c.engine);
  assert.equal(implementers.readBinding(c.state, 660).orphanLive?.agentId, "9e73a8cf");
  const d = admit(turnJob, admitCtx(c, turnJob));
  assert.equal(d.ok, true, d.reasons.join("; "));
  // The turn of a binding with no live session waits for a slot.
  const other = { ...turnJob, issue: 661 };
  assert.match(admit(other, admitCtx(c, other)).reasons.join(), /capacity: 3 of 2 implementer/);
});

test("#1985 review: a turn that starts a new agent (fresh session, approved replacement) takes a slot like any start", async (t) => {
  for (const flag of ["freshSession", "replaceApproved"]) {
    const c = setup(t);
    orphanSession(c, { inbox: true });
    liveRun(c, 1);
    liveRun(c, 2);
    await brokerPass(c.engine);
    implementers.editBinding(c.state, 660, (cur) => ({ ...cur, [flag]: { by: "alice", at: "2026-12-14T00:39:00.000Z" } }), c.engine.now());
    assert.match(admit(turnJob, admitCtx(c, turnJob)).reasons.join(), /capacity:/, flag);
  }
});

test("#1985 review: the non-blocking resume and the slot count see an orphan session as a busy slot", async (t) => {
  const c = setup(t);
  orphanSession(c);
  liveRun(c, 1);
  assert.equal(hasFreeRoleSlot(runs.listRuns(c.state), "implementer", c.config, c.state), true);
  await brokerPass(c.engine);
  assert.equal(hasFreeRoleSlot(runs.listRuns(c.state), "implementer", c.config, c.state), false);
  assert.equal(hasFreeRoleSlot(runs.listRuns(c.state), "implementer", c.config), true, "no state: runs only");
});

test("#1985 review: an inbox event that dispatchTurns would not send does not keep an orphan alive", async (t) => {
  for (const hold of [(cur) => ({ ...cur, stall: { reason: "x", at: "2026-12-14T00:39:00.000Z" } }), (cur) => ({ ...cur, paused: { by: "alice" } }), (cur) => ({ ...cur, refusal: { kind: "revise", reasons: ["held: #660 (maintainer)"], at: "2026-12-14T00:39:00.000Z" } })]) {
    const c = setup(t);
    orphanSession(c, { inbox: true });
    const calls = [];
    c.backend.cancel = async (h) => calls.push(h.agentId);
    await brokerPass(c.engine);
    implementers.editBinding(c.state, 660, hold, c.engine.now());
    c.advance(ORPHAN_STOP_MS + 1000);
    await brokerPass(c.engine);
    assert.deepEqual(calls, ["9e73a8cf"]);
  }
});

test("#1985 AC-2: once a live run covers the session, the binding is no longer an orphan and takes no second slot", async (t) => {
  const c = setup(t);
  orphanSession(c, { inbox: true });
  await brokerPass(c.engine);
  const r = runs.newRun({ repo: "acme/widgets", issue: 660, role: "implementer", phase: "revise" }, c.engine.now());
  r.state = "running";
  r.backend = { kind: "paseo", agentId: "9e73a8cf" };
  runs.createRun(c.state, r, c.engine.now());
  await brokerPass(c.engine);
  assert.equal(implementers.readBinding(c.state, 660).orphanLive, undefined);
  assert.equal(admitCtx(c, { role: "implementer", issue: 9, pr: 5 }).active.implementer, 1);
});

test("#1985 AC-4: a live orphan session counts as a busy implementer slot for other jobs", async (t) => {
  const c = setup(t);
  orphanSession(c);
  liveRun(c, 1);
  await brokerPass(c.engine);
  const job = { role: "implementer", issue: 9, pr: 5 };
  const ctx = admitCtx(c, job);
  assert.equal(ctx.active.implementer, 2);
  assert.match(admit(job, ctx).reasons.join(), /capacity: 2 of 2 implementer/);
});

test("#1985 AC-5: the orphaned-session fact names the reason that refuses the waiting turn", async (t) => {
  const c = setup(t);
  orphanSession(c, { inbox: true });
  await brokerPass(c.engine);
  implementers.setRefusal(c.state, 660, { kind: "revise", reasons: ["paused: claude (rate limit)"], selfClearing: true }, c.engine.now());
  const fact = computeWatch(c.engine, null, c.engine.now()).find((f) => f.kind === "orphaned-session");
  assert.match(fact.text, /refused: paused: claude \(rate limit\)/);
});

test("#1985 AC-3: an orphan with no queued turn is cancelled, never archived, after the limit; a dry run does nothing", async (t) => {
  const c = setup(t);
  orphanSession(c);
  const calls = [];
  c.backend.cancel = async (h) => calls.push(["cancel", h.agentId]);
  c.backend.archive = async (h) => calls.push(["archive", h.agentId]);
  await brokerPass(c.engine);
  c.advance(ORPHAN_STOP_MS - 1000);
  await brokerPass(c.engine);
  assert.deepEqual(calls, []);
  c.advance(2000);
  await brokerPass({ ...c.engine, dryRun: true });
  assert.deepEqual(calls, []);
  assert.equal(implementers.readBinding(c.state, 660).orphanLive?.agentId, "9e73a8cf");
  await brokerPass(c.engine);
  assert.deepEqual(calls, [["cancel", "9e73a8cf"]]);
  assert.equal(implementers.readBinding(c.state, 660).orphanLive, undefined);
  assert.equal(c.state.events.read({ kind: "implementer.orphan-stopped" }).length, 1);
});

test("#1985 AC-3: a queued turn or a failed cancel keeps the orphan", async (t) => {
  const c = setup(t);
  orphanSession(c, { inbox: true });
  c.backend.cancel = async () => { throw new Error("down"); };
  await brokerPass(c.engine);
  c.advance(ORPHAN_STOP_MS + 1000);
  await brokerPass(c.engine);
  assert.ok(implementers.readBinding(c.state, 660).orphanLive, "a queued turn will claim it");
  implementers.editBinding(c.state, 660, (cur) => ({ ...cur, inbox: [] }), c.engine.now());
  await brokerPass(c.engine);
  assert.ok(implementers.readBinding(c.state, 660).orphanLive, "a failed cancel is tried again on the next tick");
});
