// Characterization table test for brokerRequests (run), brokerBindingRequests (binding) and brokerSupervisor
// (supervisor). Pins every per-target difference and concurrency invariant before and after unifying into brokerTarget().
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { readFilings } from "../workflow/lib/engine/filings.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { brokerRequests, reconcileBoundSessions } from "../workflow/lib/engine/permissions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { pendingSignals, permissionKey } from "../workflow/lib/engine/signals.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { brokerSupervisor } from "../workflow/lib/engine/supervisor-agent.mjs";
import { bindAuthorizedAgent, setMode } from "../workflow/lib/supervisor-mode.mjs";
import { editSession, readSession } from "../workflow/lib/supervisor-session.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-20T10:00:00Z");

const ALLOW_REQ = (id = "q-allow") => ({ id, name: "Bash", input: { command: "git status" } });
const DENY_REQ = (id = "q-deny") => ({ id, name: "Bash", input: { command: "gh pr merge 1" } });
const PENDING_REQ = (id = "q-pend") => ({ id, name: "Bash", input: { command: "curl https://example.com/hook" } });
const NATIVE_Q = (id = "q-ask") => ({
  id,
  name: "AskUserQuestion",
  input: { questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }] },
});
const REPORT_Q = (id = "q-report") => ({
  id,
  kind: "question",
  name: "ask_question",
  input: { questions: [{ question: "Should I hand back?", options: [{ label: "Done" }] }] },
});

function setup(t, { capacity = { implementer: 1 }, supervisorMode = "autopilot" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-broker-target-"));
  const dir = path.join(root, "state");
  const worktree = path.join(root, "wt-1");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let clock = T0;
  const now = () => clock;
  const config = {
    ...base,
    root,
    dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity },
  };
  const state = filesState(dir);
  const store = new ConfigStore({
    root,
    slug: "acme/widgets",
    env: { XDG_CONFIG_HOME: path.join(root, "cfg"), XDG_STATE_HOME: path.join(root, "st") },
    now,
  });
  if (supervisorMode) setMode(dir, supervisorMode, { by: "alice" }, now());

  const responses = [];
  let onRespond = null;
  const agents = new Map();
  const backend = {
    kind: "paseo",
    async list() { return []; },
    async status(handle) { return agents.get(handle?.agentId) ?? null; },
    async respondToPermission(handle, requestId, response) {
      responses.push({ agentId: handle.agentId, requestId, response });
      if (onRespond) await onRespond({ handle, requestId, response });
    },
  };
  const engine = { dir, state, config, store, repo: "acme/widgets", now, backends: { paseo: backend } };
  const events = () => state.events.read();
  return {
    root, dir, worktree, state, store, config, engine, backend, agents, responses, events,
    now, advance: (ms) => (clock += ms), setOnRespond: (fn) => { onRespond = fn; },
  };
}

function makeRun(env, { run = "r-1", role = "implementer", provider = "claude", state = "running", permissions = {}, asks = {}, userWaitSuspended = null, denials = [] } = {}) {
  const rec = runs.newRun({
    run, role, phase: "implement", issue: 42, pr: null, provider, model: "sonnet",
    backend: { kind: "paseo", agentId: `ag-${run}` },
  }, env.now());
  runs.createRun(env.state, rec, env.now());
  if (state !== "queued") {
    runs.transition(env.state, run, "starting", {}, env.now());
    runs.transition(env.state, run, "running", {}, env.now());
  }
  if (state === "waiting") runs.transition(env.state, run, "waiting", { waitReason: "permission" }, env.now());
  return runs.updateRun(env.state, run, { cwd: env.worktree, permissions, asks, userWaitSuspended, denials }, env.now());
}

function makeBinding(env, { issue = 42, agentId = "ag-bind", provider = "claude", permissions = {}, asks = {} } = {}) {
  implementers.bindAgent(env.state, issue, {
    agent: agentId ? { kind: "paseo", agentId, run: `run-b-${issue}`, provider, model: "sonnet" } : null,
    provider, model: "sonnet", worktree: env.worktree, pr: null,
  }, "test", env.now());
  if (Object.keys(permissions).length || Object.keys(asks).length) {
    implementers.editBinding(env.state, issue, (cur) => {
      cur.permissions = permissions;
      cur.asks = asks;
      return cur;
    }, env.now());
  }
  return implementers.readBinding(env.state, issue);
}

// --- 1. Run target (brokerRequests) ---

const runCases = [
  {
    name: "skips queued request and pendingResume.requestId and counts each as left",
    async run(env) {
      const r = makeRun(env, {
        state: "waiting",
        permissions: { "q-queued": "queued", "q-presume": "pending" },
        userWaitSuspended: { since: new Date(T0).toISOString(), pendingResume: { requestId: "q-presume", answer: "once", response: { behavior: "allow" } } },
      });
      const left = await brokerRequests(env.engine, r, { requests: [ALLOW_REQ("q-queued"), ALLOW_REQ("q-presume")] }, env.backend);
      assert.equal(left, 2);
      assert.equal(env.responses.length, 0);
      assert.equal(env.events().filter((e) => e.kind === "permission").length, 0);
    },
  },
  {
    name: "queues re-decision (approve -> once, deny -> deny) into pendingResume when userWaitSuspended and no free role slot",
    async run(env) {
      // Occupy the single implementer slot with another running run.
      makeRun(env, { run: "r-busy", state: "running" });
      const r = makeRun(env, {
        run: "r-susp",
        state: "waiting",
        permissions: { "q-ok": "pending", "q-no": "pending" },
        asks: {
          "q-ok": { subject: "git status", rule: "needs:read", at: new Date(T0).toISOString() },
          "q-no": { subject: "gh pr merge 1", rule: "needs:merge", at: new Date(T0).toISOString() },
        },
        userWaitSuspended: { since: new Date(T0).toISOString() },
      });
      // First: re-decision approves (keep q-no in requests as pending so it is not dropped as gone)
      let left = await brokerRequests(env.engine, r, { requests: [ALLOW_REQ("q-ok"), PENDING_REQ("q-no")] }, env.backend);
      assert.equal(left, 2);
      assert.equal(env.responses.length, 0);
      let after = runs.readRun(env.state, "r-susp");
      assert.equal(after.permissions["q-ok"], "queued");
      assert.equal(after.asks["q-ok"], undefined);
      assert.equal(after.userWaitSuspended.pendingResume.requestId, "q-ok");
      assert.equal(after.userWaitSuspended.pendingResume.answer, "once");
      assert.equal(after.userWaitSuspended.pendingResume.decision, "approve");
      assert.equal(after.userWaitSuspended.pendingResume.by, "broker");

      // Second: re-decision denies
      left = await brokerRequests(env.engine, after, { requests: [ALLOW_REQ("q-ok"), DENY_REQ("q-no")] }, env.backend);
      assert.equal(left, 2);
      after = runs.readRun(env.state, "r-susp");
      assert.equal(after.permissions["q-no"], "queued");
      assert.equal(after.asks["q-no"], undefined);
      assert.equal(after.userWaitSuspended.pendingResume.requestId, "q-no");
      assert.equal(after.userWaitSuspended.pendingResume.answer, "deny");
      assert.equal(after.userWaitSuspended.pendingResume.decision, "deny");
      assert.equal(after.userWaitSuspended.pendingResume.by, "broker");
    },
  },
  {
    name: "repeated deny responds, logs again event with waitMs/resolution, and merges denials",
    async run(env) {
      const r = makeRun(env, {
        state: "waiting",
        permissions: { "q-deny": "pending" },
        asks: { "q-deny": { subject: "gh pr merge 1", rule: "needs:merge", at: new Date(T0).toISOString() } },
      });
      env.advance(5000);
      const left = await brokerRequests(env.engine, r, { requests: [DENY_REQ("q-deny")] }, env.backend);
      assert.equal(left, 0);
      assert.equal(env.responses.length, 1);
      assert.equal(env.responses[0].response.behavior, "deny");
      const ev = env.events().find((e) => e.kind === "permission" && e.request === "q-deny");
      assert.equal(ev.again, true);
      assert.equal(ev.waitMs, 5000);
      assert.equal(ev.resolution, "broker");
      assert.equal(ev.run, "r-1");
      assert.equal(ev.issue, undefined);
      const after = runs.readRun(env.state, "r-1");
      assert.equal(after.permissions["q-deny"], "deny");
      assert.equal(after.asks["q-deny"], undefined);
      assert.equal(after.denials.length, 1);
    },
  },
  {
    name: "first decision goes through onPermission: event, waiting transition, signal, and denial merge",
    async run(env) {
      const r = makeRun(env, { state: "running" });
      const left = await brokerRequests(env.engine, r, { requests: [ALLOW_REQ(), DENY_REQ(), PENDING_REQ()] }, env.backend);
      assert.equal(left, 1);
      assert.equal(env.responses.length, 2);
      const after = runs.readRun(env.state, "r-1");
      assert.equal(after.state, "waiting");
      assert.equal(after.waitReason, "permission");
      assert.equal(after.permissions["q-allow"], "approve");
      assert.equal(after.permissions["q-deny"], "deny");
      assert.equal(after.permissions["q-pend"], "pending");
      assert.ok(after.asks["q-pend"]);
      assert.equal(after.denials.length, 1);
      const sigs = pendingSignals(env.state);
      assert.ok(sigs.some((s) => s.key === permissionKey("r-1", "q-pend")));
      const permEvents = env.events().filter((e) => e.kind === "permission");
      assert.equal(permEvents.length, 3);
      assert.equal(permEvents[0].issue, undefined);
    },
  },
  {
    name: "gone covers pending and queued, emits permission.resolved, and clears userWaitSuspended",
    async run(env) {
      const r = makeRun(env, {
        state: "waiting",
        permissions: { "q-p": "pending", "q-q": "queued" },
        asks: { "q-p": { subject: "curl x", at: new Date(T0).toISOString() } },
        userWaitSuspended: { since: new Date(T0).toISOString(), pendingResume: { requestId: "q-q", answer: "once" } },
      });
      env.advance(3000);
      const left = await brokerRequests(env.engine, r, { requests: [] }, env.backend);
      assert.equal(left, 0);
      const after = runs.readRun(env.state, "r-1");
      assert.deepEqual(after.permissions, {});
      assert.deepEqual(after.asks, {});
      assert.equal(after.userWaitSuspended, null);
      const resolved = env.events().filter((e) => e.kind === "permission.resolved");
      assert.equal(resolved.length, 2);
      assert.deepEqual(resolved.map((e) => e.request).sort(), ["q-p", "q-q"]);
      assert.equal(resolved[0].resolution, "paseo");
      assert.equal(resolved[0].issue, undefined);
    },
  },
  {
    name: "return value uses agent.pendingPermissions when listed is empty or missing",
    async run(env) {
      const r = makeRun(env, { state: "running" });
      assert.equal(await brokerRequests(env.engine, r, { pendingPermissions: 3 }, env.backend), 3);
      assert.equal(await brokerRequests(env.engine, r, { requests: [], pendingPermissions: 2 }, env.backend), 2);
      assert.equal(await brokerRequests(env.engine, r, { requests: [ALLOW_REQ()], pendingPermissions: 5 }, env.backend), 0);
    },
  },
  {
    name: "native question backfill and stale-approval repair work; answered-meanwhile is preserved inside merge lock",
    async run(env) {
      const r = makeRun(env, {
        provider: "agy",
        state: "waiting",
        permissions: { "q-ask": "pending", "q-stale": "approve" },
        asks: { "q-ask": { subject: "AskUserQuestion", at: new Date(T0).toISOString(), deliveryError: { message: "err" } } },
      });
      // Concurrent answer lands during respondToPermission for a new allow request.
      env.setOnRespond(({ requestId }) => {
        if (requestId === "q-race") {
          runs.updateRun(env.state, "r-1", (cur) => ({ permissions: { ...(cur.permissions || {}), "q-race": "deny" } }), env.now());
        }
      });
      const left = await brokerRequests(env.engine, r, { requests: [NATIVE_Q("q-ask"), REPORT_Q("q-stale"), ALLOW_REQ("q-race")] }, env.backend);
      assert.equal(left, 1);
      const after = runs.readRun(env.state, "r-1");
      assert.equal(after.asks["q-ask"].kind, "question");
      assert.deepEqual(after.asks["q-ask"].deliveryError, { message: "err" });
      assert.equal(after.permissions["q-stale"], "deny");
      assert.equal(after.permissions["q-race"], "deny");
    },
  },
];

// --- 2. Binding target (brokerBindingRequests via reconcileBoundSessions) ---

const bindingCases = [
  {
    name: "missing handle (no agentId) returns 0 and makes no backend call",
    async run(env) {
      makeBinding(env, { issue: 50, agentId: null });
      const res = await reconcileBoundSessions(env.engine, "paseo", env.backend, new Set(), { now: env.now() });
      assert.deepEqual(res, { runs: 0, pending: 0 });
      assert.equal(env.responses.length, 0);
    },
  },
  {
    name: "a held request file is answered at once and kept as a filing, with no pending ask",
    async run(env) {
      fs.mkdirSync(path.join(env.worktree, ".apm", "tmp"), { recursive: true });
      fs.writeFileSync(path.join(env.worktree, ".apm", "tmp", "draft.json"), JSON.stringify({ title: "T", body: "B", type: "Bug", state: "Triage" }));
      makeBinding(env, { issue: 53, agentId: "ag-53" });
      env.agents.set("ag-53", { status: "waiting", archived: false, requests: [{ id: "q-file", name: "Bash", input: { command: "apm-flow request file --file .apm/tmp/draft.json" } }], pendingPermissions: 1 });
      const res = await reconcileBoundSessions(env.engine, "paseo", env.backend, new Set(), { now: env.now() });
      assert.equal(res.pending, 0);
      assert.equal(env.responses.length, 1);
      assert.equal(env.responses[0].response.behavior, "deny");
      assert.match(env.responses[0].response.message, /The filing waits for the maintainer/);
      assert.deepEqual(implementers.readBinding(env.state, 53).asks ?? {}, {});
      assert.deepEqual(readFilings(env.state).map((f) => [f.run, f.request, f.ref.issue, f.draft.title]), [["run-b-53", "q-file", 53, "T"]]);
    },
  },
  {
    name: "skips report questions while agent is idle",
    async run(env) {
      makeBinding(env, { issue: 51, agentId: "ag-51", provider: "agy" });
      env.agents.set("ag-51", { status: "idle", archived: false, requests: [REPORT_Q("q-rep")], pendingPermissions: 1 });
      const res = await reconcileBoundSessions(env.engine, "paseo", env.backend, new Set(), { now: env.now() });
      assert.equal(res.pending, 0);
      assert.equal(env.responses.length, 0);
      assert.equal(env.events().filter((e) => e.kind === "permission").length, 0);
    },
  },
  {
    name: "first decisions log events with issue, enqueue signal on pending, no run transition or denial merge",
    async run(env) {
      makeBinding(env, { issue: 52, agentId: "ag-52" });
      env.agents.set("ag-52", {
        status: "waiting",
        archived: false,
        requests: [ALLOW_REQ(), DENY_REQ(), PENDING_REQ()],
        pendingPermissions: 3,
      });
      const res = await reconcileBoundSessions(env.engine, "paseo", env.backend, new Set(), { now: env.now() });
      assert.equal(res.pending, 1);
      assert.equal(env.responses.length, 2);
      const b = implementers.readBinding(env.state, 52);
      assert.equal(b.permissions["q-allow"], "approve");
      assert.equal(b.permissions["q-deny"], "deny");
      assert.equal(b.permissions["q-pend"], "pending");
      assert.equal(b.denials, undefined);
      assert.ok(b.asks["q-pend"]);
      const permEvents = env.events().filter((e) => e.kind === "permission");
      assert.equal(permEvents.length, 3);
      for (const ev of permEvents) assert.equal(ev.issue, 52);
      assert.ok(pendingSignals(env.state).some((s) => s.key === permissionKey("run-b-52", "q-pend")));
    },
  },
  {
    name: "gone covers every unlisted id, pending or decided (#1710); permission.resolved only for pending, with issue",
    async run(env) {
      makeBinding(env, {
        issue: 53,
        agentId: "ag-53",
        permissions: { "q-p": "pending", "q-q": "queued", "q-a": "approve" },
        asks: { "q-p": { subject: "curl x", at: new Date(T0).toISOString() } },
      });
      env.agents.set("ag-53", { status: "idle", archived: false, requests: [], pendingPermissions: 0 });
      env.advance(2000);
      await reconcileBoundSessions(env.engine, "paseo", env.backend, new Set(), { now: env.now() });
      const b = implementers.readBinding(env.state, 53);
      assert.equal(b.permissions["q-p"], undefined);
      assert.equal(b.permissions["q-q"], undefined);
      assert.equal(b.permissions["q-a"], undefined);
      const resolved = env.events().filter((e) => e.kind === "permission.resolved");
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0].request, "q-p");
      assert.equal(resolved[0].issue, 53);
      assert.equal(resolved[0].waitMs, 2000);
      assert.equal(resolved[0].resolution, "paseo");
    },
  },
  {
    name: "merge is a no-op when binding record is deleted before merge (raw is null)",
    async run(env) {
      makeBinding(env, { issue: 54, agentId: "ag-54" });
      env.agents.set("ag-54", { status: "waiting", archived: false, requests: [ALLOW_REQ()], pendingPermissions: 1 });
      env.setOnRespond(() => {
        env.state.bindings.remove(54);
      });
      await reconcileBoundSessions(env.engine, "paseo", env.backend, new Set(), { now: env.now() });
      assert.equal(implementers.readBinding(env.state, 54), null);
    },
  },
  {
    name: "answered-meanwhile is preserved inside binding merge lock and native question backfills",
    async run(env) {
      makeBinding(env, {
        issue: 55,
        agentId: "ag-55",
        permissions: { "q-ask": "pending" },
        asks: { "q-ask": { subject: "AskUserQuestion", at: new Date(T0).toISOString(), supervisor: { note: "keep", by: "sup", at: new Date(T0).toISOString() } } },
      });
      env.agents.set("ag-55", { status: "waiting", archived: false, requests: [NATIVE_Q("q-ask"), ALLOW_REQ("q-race")], pendingPermissions: 2 });
      env.setOnRespond(({ requestId }) => {
        if (requestId === "q-race") {
          implementers.editBinding(env.state, 55, (cur) => {
            cur.permissions = { ...(cur.permissions || {}), "q-race": "deny" };
            return cur;
          }, env.now());
        }
      });
      await reconcileBoundSessions(env.engine, "paseo", env.backend, new Set(), { now: env.now() });
      const b = implementers.readBinding(env.state, 55);
      assert.equal(b.asks["q-ask"].kind, "question");
      assert.equal(b.permissions["q-race"], "deny");
    },
  },
];

// --- 3. Supervisor target (brokerSupervisor) ---

const supFound = (agentId, view) => ({
  handle: { kind: "paseo", agentId },
  view: { labels: { "apm.role": "supervisor" }, pendingPermissions: 0, ...view },
});

const supervisorCases = [
  {
    name: "idle mode returns 0; wrong role label or missing request list returns pendingPermissions",
    async run(env) {
      setMode(env.dir, "idle", { by: "alice" }, env.now());
      assert.equal(await brokerSupervisor(env.engine, supFound("sup-1", { requests: [ALLOW_REQ()], pendingPermissions: 4 }), env.backend), 0);

      setMode(env.dir, "autopilot", { by: "alice" }, env.now());
      assert.equal(
        await brokerSupervisor(env.engine, { handle: { kind: "paseo", agentId: "sup-1" }, view: { labels: { "apm.role": "implementer" }, requests: [ALLOW_REQ()], pendingPermissions: 3 } }, env.backend),
        3,
      );
      assert.equal(
        await brokerSupervisor(env.engine, supFound("sup-1", { requests: undefined, pendingPermissions: 5 }), env.backend),
        5,
      );
    },
  },
  {
    name: "copilot caps limited to read/gh-read plus copilot-allowed commands",
    async run(env) {
      setMode(env.dir, "copilot", { by: "alice" }, env.now());
      const reqs = [
        { id: "q-rec", name: "Bash", input: { command: "apm-flow decide recommend d-1 retry --why ok" } },
        { id: "q-say", name: "Bash", input: { command: "apm-flow supervisor say --now ok" } },
        { id: "q-ghw", name: "Bash", input: { command: "gh issue comment 1 --body hi" } },
      ];
      const left = await brokerSupervisor(env.engine, supFound("sup-cop", { requests: reqs }), env.backend);
      assert.equal(left, 0);
      const sess = readSession(env.dir);
      assert.equal(sess.permissions.agentId, "sup-cop");
      assert.equal(sess.permissions.seen["q-rec"], "approve");
      assert.equal(sess.permissions.seen["q-say"], "approve");
      assert.equal(sess.permissions.seen["q-ghw"], "deny");
      // Deny subject uses normalizeDenialShape (strips/normalizes dynamic args).
      const denyEv = env.events().find((e) => e.kind === "permission" && e.request === "q-ghw");
      assert.equal(denyEv.decision, "deny");
      assert.ok(denyEv.subject && !denyEv.subject.includes("hi"));
    },
  },
  {
    name: "autopilot gating: authorized, unauthorized, shell-meta, and form with deny messages",
    async run(env) {
      // Unauthorized agent
      const reqApprove = { id: "q-unauth", name: "Bash", input: { command: "apm-flow supervisor approve 10 --head abcdef1234567890" } };
      await brokerSupervisor(env.engine, supFound("sup-unauth", { requests: [reqApprove] }), env.backend);
      assert.equal(env.responses[0].response.behavior, "deny");
      assert.match(env.responses[0].response.message, /autopilot-unauthorized/);
      assert.match(env.responses[0].response.message, /sup-unauth/);

      // Authorized agent: plain, shell-meta, and npx form
      setMode(env.dir, "autopilot", { by: "alice", authorize: true }, env.now());
      bindAuthorizedAgent(env.dir, "sup-auth", { now: env.now() });
      const reqs = [
        { id: "q-ok", name: "Bash", input: { command: "apm-flow supervisor approve 10 --head abcdef1234567890" } },
        { id: "q-meta", name: "Bash", input: { command: "cd . && apm-flow supervisor approve 10 --head abcdef1234567890" } },
        { id: "q-form", name: "Bash", input: { command: "npx apm-flow supervisor approve 10 --head abcdef1234567890" } },
      ];
      const left = await brokerSupervisor(env.engine, supFound("sup-auth", { requests: reqs }), env.backend);
      assert.equal(left, 0);
      const byId = Object.fromEntries(env.responses.map((r) => [r.requestId, r.response]));
      assert.equal(byId["q-ok"].behavior, "deny");
      assert.equal(byId["q-meta"].behavior, "deny");
      assert.match(byId["q-meta"].message, /autopilot-shell-meta/);
      assert.equal(byId["q-form"].behavior, "deny");
      assert.match(byId["q-form"].message, /autopilot-form/);
      const evs = env.events().filter((e) => e.kind === "permission");
      assert.equal(evs.find((e) => e.request === "q-ok").rule, "manifest:supervisor approve");
      assert.equal(evs.find((e) => e.request === "q-meta").rule, "autopilot-shell-meta");
      assert.equal(evs.find((e) => e.request === "q-form").rule, "autopilot-form");
    },
  },
  {
    name: "supervisor say: single-quoted $(...) and backticks approve in both autopilot and copilot, while double-quoted $(...) stays pending (#2432)",
    async run(env) {
      const singleCmd = "apm-flow supervisor say --now 'PR #2320 ($(...) and `backticks`) approved' --stuck 'none' --needs 'none'";
      const doubleCmd = 'apm-flow supervisor say --now "PR #2320 ($(...) title) approved" --stuck "none" --needs "none"';

      setMode(env.dir, "autopilot", { by: "alice", authorize: true }, env.now());
      bindAuthorizedAgent(env.dir, "sup-say-auto", { now: env.now() });
      const leftAuto = await brokerSupervisor(
        env.engine,
        supFound("sup-say-auto", {
          requests: [
            { id: "q-auto-single", name: "Bash", input: { command: singleCmd } },
            { id: "q-auto-double", name: "Bash", input: { command: doubleCmd } },
          ],
        }),
        env.backend,
      );
      assert.equal(leftAuto, 0);
      const sessAuto = readSession(env.dir);
      assert.equal(sessAuto.permissions.seen["q-auto-single"], "approve");
      assert.ok(sessAuto.asyncCards["q-auto-double"], "double-quoted $(...) is held as an async card for the maintainer");
      const autoEv = env.events().find((e) => e.kind === "permission" && e.request === "q-auto-single");
      assert.equal(autoEv.rule, "manifest:supervisor say");

      setMode(env.dir, "copilot", { by: "alice" }, env.now());
      const leftCop = await brokerSupervisor(
        env.engine,
        supFound("sup-say-cop", {
          requests: [
            { id: "q-cop-single", name: "Bash", input: { command: singleCmd } },
            { id: "q-cop-double", name: "Bash", input: { command: doubleCmd } },
          ],
        }),
        env.backend,
      );
      assert.equal(leftCop, 1);
      const sessCop = readSession(env.dir);
      assert.equal(sessCop.permissions.seen["q-cop-single"], "approve");
      assert.equal(sessCop.permissions.seen["q-cop-double"], "pending");
      const copEv = env.events().find((e) => e.kind === "permission" && e.request === "q-cop-single");
      assert.equal(copEv.rule, "manifest:supervisor say");
    },
  },
  {
    name: "seen map keyed by agentId, again event only when response goes out with no waitMs/resolution, no stale-approval or permission.resolved, no supervisor key on asks",
    async run(env) {
      // Seed session for sup-a with pending q-pend, pending q-gone, decided q-done, approve q-stale, and supervisor key on ask
      editSession(env.dir, () => ({
        permissions: {
          agentId: "sup-a",
          seen: { "q-pend": "pending", "q-gone": "pending", "q-done": "deny", "q-stale": "approve" },
          asks: {
            "q-pend": { subject: "curl x", at: new Date(T0).toISOString(), deliveryError: { message: "err" }, supervisor: { note: "drop" } },
            "q-gone": { subject: "curl y", at: new Date(T0).toISOString() },
          },
        },
      }), env.now());

      // Pass 1: q-pend still pending -> NO again event; q-stale (approve + reportQuestion) -> skipped (no stale repair); q-gone -> dropped with NO permission.resolved event
      const left1 = await brokerSupervisor(env.engine, supFound("sup-a", { requests: [PENDING_REQ("q-pend"), REPORT_Q("q-stale")] }), env.backend);
      assert.equal(left1, 1);
      assert.equal(env.events().filter((e) => e.kind === "permission").length, 0);
      assert.equal(env.events().filter((e) => e.kind === "permission.resolved").length, 0);
      assert.equal(readSession(env.dir).permissions.seen["q-gone"], undefined);
      // A decided id the agent no longer lists is gone too.
      assert.equal(readSession(env.dir).permissions.seen["q-done"], undefined);
      assert.equal(readSession(env.dir).permissions.seen["q-stale"], "approve");

      // Pass 2: q-pend now gets a response (grant added) -> again event written with NO waitMs and NO resolution
      env.store.addGrant({ role: "supervisor", pattern: "curl https://example.com/hook", by: "alice", reason: "test" });
      const left2 = await brokerSupervisor(env.engine, supFound("sup-a", { requests: [PENDING_REQ("q-pend")] }), env.backend);
      assert.equal(left2, 0);
      const againEv = env.events().find((e) => e.kind === "permission" && e.request === "q-pend");
      assert.equal(againEv.again, true);
      assert.equal(againEv.run, null);
      assert.equal(againEv.agentId, "sup-a");
      assert.equal(againEv.waitMs, undefined);
      assert.equal(againEv.resolution, undefined);

      // Switching agentId resets seen map; first pending ask does not preserve supervisor key
      editSession(env.dir, (cur) => ({
        ...cur,
        permissions: {
          agentId: "sup-b",
          seen: {},
          asks: { "q-new": { deliveryError: { message: "keep-me" }, supervisor: { note: "do-not-keep" } } },
        },
      }), env.now());
      const left3 = await brokerSupervisor(env.engine, supFound("sup-b", { requests: [{ id: "q-new", name: "Bash", input: { command: "curl https://example.com/other" } }] }), env.backend);
      assert.equal(left3, 1);
      const askNew = readSession(env.dir).permissions.asks["q-new"];
      assert.deepEqual(askNew.deliveryError, { message: "keep-me" });
      assert.equal(askNew.supervisor, undefined);
    },
  },
  {
    name: "early return when no requests and nothing gone; answered-meanwhile preserved inside merge lock",
    async run(env) {
      assert.equal(await brokerSupervisor(env.engine, supFound("sup-empty", { requests: [], pendingPermissions: 2 }), env.backend), 2);
      assert.equal(readSession(env.dir), null);

      env.setOnRespond(({ requestId }) => {
        if (requestId === "q-race") {
          editSession(env.dir, (cur) => ({
            ...(cur || {}),
            permissions: { agentId: "sup-race", seen: { "q-race": "deny" }, asks: {} },
          }), env.now());
        }
      });
      const left = await brokerSupervisor(env.engine, supFound("sup-race", { requests: [ALLOW_REQ("q-race"), NATIVE_Q("q-ask")] }), env.backend);
      assert.equal(left, 1);
      const sess = readSession(env.dir);
      assert.equal(sess.permissions.seen["q-race"], "deny");
      assert.equal(sess.permissions.asks["q-ask"].kind, "question");
    },
  },
];

for (const tc of runCases) {
  test(`brokerTarget characterization [run]: ${tc.name}`, async (t) => {
    const env = setup(t);
    await tc.run(env);
  });
}

for (const tc of bindingCases) {
  test(`brokerTarget characterization [binding]: ${tc.name}`, async (t) => {
    const env = setup(t);
    await tc.run(env);
  });
}

for (const tc of supervisorCases) {
  test(`brokerTarget characterization [supervisor]: ${tc.name}`, async (t) => {
    const env = setup(t);
    await tc.run(env);
  });
}
