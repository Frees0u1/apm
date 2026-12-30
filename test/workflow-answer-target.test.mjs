// One answerTarget() for runs, bound implementers and the supervisor, and one pendingAsks() iterator.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { kitDefaults } from "../shared/config-schema.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { permissionMatch } from "../workflow/lib/explain.mjs";
import { normalize, requestFromSubject } from "../workflow/lib/broker-request.mjs";
import { coversEntry } from "../workflow/lib/broker.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { pendingPermissions } from "../workflow/lib/engine/panel.mjs";
import { answerPermission, brokerRequests, formatPermissionAnswer, pendingAsks } from "../workflow/lib/engine/permissions.mjs";
import { runEngineActionCli } from "../workflow/lib/engine/cli.mjs";
import { createRun, newRun, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { buildSupervisorPanel } from "../workflow/lib/engine/supervisor.mjs";
import { answerSupervisorPermission } from "../workflow/lib/engine/supervisor-agent.mjs";
import { computeWatch } from "../workflow/lib/engine/watch.mjs";
import { editSession, readSession } from "../workflow/lib/supervisor-session.mjs";

const T0 = Date.parse("2026-12-24T08:00:00Z");
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const ANSWERS = ["deny", "once", "always"];
const command = (answer) => `curl https://example.com/${answer}`;
const askOf = (answer) => ({ subject: command(answer), rule: "needs:fetch", pattern: `curl https://example.com/${answer}*`, at: iso(T0) });
const pendingSet = () => ({
  permissions: Object.fromEntries(ANSWERS.map((a) => [`req-${a}`, "pending"])),
  asks: Object.fromEntries(ANSWERS.map((a) => [`req-${a}`, askOf(a)])),
});

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-answer-"));
  const dir = path.join(root, "state");
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = T0;
  const store = new ConfigStore({ root, slug: "o/r", env: { APM_CONFIG_HOME: path.join(root, "cfg"), XDG_STATE_HOME: path.join(root, "st"), HOME: "/nonexistent" }, now: () => now });
  const config = { ...kitDefaults(), root };
  const engine = { dir, state: filesState(dir), repo: "o/r", config, store, now: () => now };
  // A backend whose send fails while `fail` is set; a good send is recorded in `sent`.
  const backend = {
    kind: "memory",
    fail: true,
    sent: [],
    async respondToPermission(handle, requestId, response) {
      if (this.fail) throw new Error("Paseo socket closed");
      this.sent.push({ agentId: handle.agentId, requestId, response });
    },
  };
  const startRun = ({ issue = 1670, agentId = "agent-run" } = {}) => {
    const r = createRun(dir, newRun({ repo: "o/r", role: "implementer", provider: "claude", model: "claude-sonnet", issue, cwd: root, backend: { kind: "memory" } }, now), now);
    transition(dir, r.run, "starting", {}, now);
    return transition(dir, r.run, "running", { backend: { kind: "memory", agentId } }, now);
  };
  const bind = (issue, agent) => implementers.bindAgent(engine.state, issue, { agent: { kind: "memory", provider: "claude", model: "sonnet", ...agent }, provider: "claude", model: "sonnet", worktree: root, pr: null }, "test", now);
  return { root, dir, engine, backend, store, startRun, bind, tick: (ms) => { now += ms; return now; } };
}

// Each answer of a target: the failed send rethrows, keeps the request pending with deliveryError { message, at }, and
// logs no answer; a second answer through a working backend settles it and removes the ask.
async function failThenAnswer({ engine, backend, tick }, { answer, read, send }) {
  backend.fail = true;
  const id = `req-${answer}`;
  const events = () => answerEvents(engine);
  const before = events().length;
  await assert.rejects(send(id, answer), /Paseo socket closed/);
  const failed = read();
  assert.equal(failed.permissions[id], "pending", `${answer}: stays pending`);
  assert.deepEqual(failed.asks[id].deliveryError, { message: "Paseo socket closed", at: iso(engine.now()) }, `${answer}: deliveryError`);
  assert.equal(failed.asks[id].subject, command(answer), `${answer}: the ask is kept`);
  assert.equal(events().length, before, `${answer}: a failed send logs no answer`);
  tick(5_000);
  backend.fail = false;
  const res = await send(id, answer);
  assert.equal(res.answer, answer);
  assert.equal(events().length, before + 1, `${answer}: the good send logs one answer`);
  const settled = read();
  assert.equal(settled.permissions[id], answer === "deny" ? "deny" : "approve", `${answer}: settled`);
  assert.equal(settled.asks?.[id], undefined, `${answer}: the ask and its deliveryError are removed`);
  assert.equal(backend.sent.at(-1).requestId, id);
  return res;
}

const answerEvents = (engine) => readEvents(engine.dir, { kind: "permission.answer" });

test("#2173 subject reconstruction preserves the broker's tool kinds", () => {
  for (const [name, input] of [
    ["Bash", { command: "git status" }], ["Read", { file_path: "a" }], ["Edit", { file_path: "b" }],
    ["WebFetch", { url: "https://example.com/" }], ["Skill", { skill: "review" }],
    ["Task", { subagent_type: "reviewer" }], ["mcp__server__tool", {}],
  ]) {
    const req = normalize({ name, input }, "claude");
    const rebuilt = requestFromSubject(req.subject, { provider: "claude" });
    assert.equal(rebuilt.kind, req.kind, name);
    const entry = { role: "*", pattern: req.kind === "fetch" ? "fetch example.com" : req.subject };
    assert.equal(coversEntry(entry, {}, rebuilt), coversEntry(entry, {}, req), name);
  }
  assert.equal(requestFromSubject("Unknown", { rule: "needs:tool" }).kind, "other");
  // An unlisted skill waits as needs:tool/Skill, and the broker still covers it as kind `skill`.
  const skill = normalize({ name: "Skill", input: { skill: "review" } }, "claude");
  const rebuiltSkill = requestFromSubject(skill.subject, { provider: "claude", rule: "needs:tool/Skill" });
  assert.equal(rebuiltSkill.kind, "skill");
  assert.equal(coversEntry({ role: "*", pattern: "Skill review" }, {}, rebuiltSkill), true);
  // A fetch with two different URLs has no URL: no `fetch <host>` entry covers it.
  const two = normalize({ name: "WebFetch", input: { url: "https://a.com/", Url: "https://b.com/" } }, "claude");
  const rebuiltTwo = requestFromSubject(two.subject, { provider: "claude" });
  assert.equal(rebuiltTwo.url, null);
  assert.equal(coversEntry({ role: "*", pattern: "fetch a.com" }, {}, rebuiltTwo), coversEntry({ role: "*", pattern: "fetch a.com" }, {}, two));
  assert.equal(coversEntry({ role: "*", pattern: "fetch a.com" }, {}, rebuiltTwo), false);
  // A second URL with no scheme (`Url: "b.com"`) is ambiguous too.
  const bare = normalize({ name: "WebFetch", input: { url: "https://a.com/", Url: "b.com" } }, "claude");
  assert.equal(requestFromSubject(bare.subject, { provider: "claude" }).url, null);
  // A fetch with a query keeps its URL.
  const asked = normalize({ name: "WebFetch", input: { url: "https://a.com/", query: "the page title" } }, "claude");
  assert.equal(coversEntry({ role: "*", pattern: "fetch a.com" }, {}, requestFromSubject(asked.subject, { provider: "claude" })), true);
});

test("#2173 entry flags reject other answers before delivery", async (t) => {
  const { dir, engine, backend, startRun } = setup(t);
  const { run } = startRun();
  const pending = pendingSet();
  pending.asks["req-once"].kind = "question";
  pending.asks["req-deny"].held = "intake-file";
  updateRun(dir, run, pending, T0);
  const opts = { by: "alice", backend, entry: { pattern: "curl *" } };
  for (const id of ["req-once", "req-deny"]) {
    await assert.rejects(answerPermission(engine, run, id, "always", opts), { code: "INVALID_ANSWER" });
  }
  for (const [id, answer] of [[run, "once"], ["supervisor", "always"]]) {
    await assert.rejects(runEngineActionCli({
      sub: "permission", id, request: "req-always", answer, dir,
      option: (key) => key === "--role" ? "*" : null,
    }), { code: "INVALID_ANSWER" });
  }
  assert.equal(backend.sent.length, 0);
  assert.equal(fs.existsSync(engine.store.permissionsFile), false);
});

test("#2173 match counts each request once and checks the pending subject", (t) => {
  const { dir, engine, startRun } = setup(t);
  const { run, role, provider } = startRun();
  updateRun(dir, run, pendingSet(), T0);
  const event = { kind: "permission", run, role, provider, request: "a", subject: "git status && npm test" };
  for (const at of [T0 - 1, T0]) engine.state.events.append(event, at);
  engine.state.events.append({ ...event, request: "b" }, T0 - 8 * 24 * HOUR);
  const entry = { role, pattern: "npm *", decision: "deny" };
  assert.ok(coversEntry(entry, event, requestFromSubject(event.subject)));
  assert.deepEqual(permissionMatch(dir, entry, T0), { count: 1, window: "7d", coversRequest: null });
  assert.deepEqual(permissionMatch(dir, { ...entry, run, request: "req-once" }, T0), { count: 1, window: "7d", coversRequest: false });
  assert.equal(permissionMatch(dir, { role, pattern: "curl *", run, request: "req-once" }, T0).coversRequest, true);
  assert.equal(permissionMatch(dir, { ...entry, decision: "allow" }, T0).count, 0);
});

test("#2173 repo rules require one role and a command", async (t) => {
  const { root, dir, engine, backend, startRun } = setup(t);
  fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github/apm/config.yml"), "permissions: {}\n");
  const { run } = startRun();
  updateRun(dir, run, pendingSet(), T0);
  backend.fail = false;
  const send = (fields) => answerPermission(engine, run, "req-always", "always", { backend, by: "alice", entry: { scope: "repo", pattern: "curl *", ...fields } });
  for (const fields of [{ role: "*" }, { until: iso(T0 + HOUR) }, { pattern: "Read *" }]) {
    await assert.rejects(send(fields), { code: "INVALID_ANSWER" });
  }
  // A request that is not a command: a pattern that covers it is still refused for the repository.
  const pending = pendingSet();
  pending.asks["req-once"].subject = "Read a.txt";
  updateRun(dir, run, pending, T0);
  await assert.rejects(answerPermission(engine, run, "req-once", "always", { backend, by: "alice", entry: { scope: "repo", pattern: "Read *" } }), { code: "INVALID_ANSWER" });
  assert.equal(backend.sent.length, 0);
  await send({});
  assert.match(fs.readFileSync(path.join(root, ".github/apm/config.yml"), "utf8"), /command curl \*/);
});

test("#2173 edited entries settle live and bound requests by decision", async (t) => {
  for (const bound of [false, true]) {
    const { engine, backend, bind, startRun, dir } = setup(t);
    backend.fail = false;
    const run = bound ? "run-gone" : startRun().run;
    if (bound) {
      bind(1670, { agentId: "agent-bound", run });
      implementers.editBinding(engine.state, 1670, (cur) => ({ ...cur, ...pendingSet() }), T0);
    } else updateRun(dir, run, pendingSet(), T0);
    const send = (id, entry) => answerPermission(engine, run, id, "always", { by: "alice", backend, entry });
    await assert.rejects(send("req-deny", { pattern: "git *" }), { code: "INVALID_ANSWER" });
    assert.equal(backend.sent.length, 0);
    for (const [index, decision] of ["deny", "ask", "allow"].entries()) {
      const id = `req-${ANSWERS[index]}`;
      const res = await send(id, { decision, pattern: "curl *" });
      assert.equal(res.grant.decision, decision);
      // The log and the result name what the answer did, so stats do not count a deny entry as an always-allow.
      const effective = { deny: "deny", ask: "once", allow: "always" }[decision];
      assert.equal(res.answer, effective);
      assert.equal(answerEvents(engine).findLast((e) => e.request === id).answer, effective);
      assert.match(formatPermissionAnswer(res, run), decision === "deny" ? /^denied / : /^allowed /);
      const rec = bound ? implementers.readBinding(engine.state, 1670) : readRun(dir, run);
      assert.equal(rec.permissions[id], decision === "deny" ? "deny" : "approve");
      assert.equal(backend.sent.at(-1).response.behavior, decision === "deny" ? "deny" : "allow");
    }
  }
});

test("#1670 AC-1/AC-2: a run's ordinary answer that cannot be sent keeps deliveryError, survives a broker tick, and settles on retry", async (t) => {
  const ctx = setup(t);
  const { dir, engine, backend, store, startRun } = ctx;
  const r = startRun();
  updateRun(dir, r.run, pendingSet(), T0);
  const read = () => readRun(dir, r.run);

  // The deny fails first; a broker tick (the agent still lists the request) keeps its deliveryError.
  backend.fail = true;
  await assert.rejects(answerPermission(engine, r.run, "req-deny", "deny", { by: "alice", backend }), /Paseo socket closed/);
  const listed = { requests: ANSWERS.map((a) => ({ id: `req-${a}`, kind: "tool", name: "Bash", input: { command: command(a) } })) };
  assert.equal(await brokerRequests(engine, read(), listed, backend), 3);
  assert.equal(read().asks["req-deny"].deliveryError.message, "Paseo socket closed", "a broker tick keeps deliveryError");

  for (const answer of ANSWERS) {
    await failThenAnswer(ctx, { answer, read, send: (id, a) => answerPermission(engine, r.run, id, a, { by: "alice", backend }) });
  }
  assert.ok(store.grants().some((g) => g.role === "implementer" && g.pattern === askOf("always").pattern), "always wrote its grant");
  const last = answerEvents(engine).at(-1);
  assert.equal(last.run, r.run);
  assert.equal(last.resolution, "maintainer:always");
  assert.equal(last.role, r.role);
  assert.equal(last.provider, r.provider);
  assert.equal(last.rule, askOf("always").rule);
  assert.equal(last.tier, null);
  assert.equal(last.held, null);
});

test("#1670 review: a run answer whose send fails after another answer settled the request writes nothing to the run", async (t) => {
  const ctx = setup(t);
  const { dir, engine, startRun, tick } = ctx;
  const r = startRun();
  updateRun(dir, r.run, pendingSet(), T0);
  const runUpdates = () => readEvents(dir, { kind: "run.update" }).length;
  let settledAt = null;
  let updatesAfterSettle = null;
  // The board's answer settles the request while this answer's send is still in flight; then this send fails.
  const racing = {
    kind: "memory",
    async respondToPermission() {
      updateRun(dir, r.run, (cur) => ({ permissions: { ...cur.permissions, "req-once": "approve" }, asks: Object.fromEntries(Object.entries(cur.asks).filter(([id]) => id !== "req-once")) }), tick(1_000));
      settledAt = readRun(dir, r.run).times.updated;
      updatesAfterSettle = runUpdates();
      tick(1_000);
      throw new Error("Paseo socket closed");
    },
  };
  await assert.rejects(answerPermission(engine, r.run, "req-once", "once", { by: "alice", backend: racing }), /Paseo socket closed/);
  const after = readRun(dir, r.run);
  assert.equal(after.permissions["req-once"], "approve");
  assert.equal(after.asks["req-once"], undefined, "no deliveryError on a settled request");
  assert.equal(after.times.updated, settledAt, "times.updated does not move");
  assert.equal(runUpdates(), updatesAfterSettle, "no empty run.update event");
});

test("#1670 AC-1/AC-2: a bound implementer's ordinary answer that cannot be sent keeps deliveryError and settles on retry", async (t) => {
  const ctx = setup(t);
  const { engine, backend, bind } = ctx;
  bind(1670, { agentId: "agent-bound", run: "run-gone" });
  implementers.editBinding(engine.state, 1670, (cur) => ({ ...cur, ...pendingSet() }), T0);
  const read = () => implementers.readBinding(engine.state, 1670);
  for (const answer of ANSWERS) {
    const res = await failThenAnswer(ctx, { answer, read, send: (id, a) => answerPermission(engine, "run-gone", id, a, { by: "alice", backend }) });
    assert.equal(res.issue, 1670);
  }
  assert.equal(backend.sent.at(-1).agentId, "agent-bound");
  const last = answerEvents(engine).at(-1);
  assert.deepEqual([last.run, last.issue, last.resolution], ["run-gone", 1670, "maintainer:always"]);
});

test("#1670 AC-1/AC-2: the supervisor's ordinary answer that cannot be sent keeps deliveryError and settles on retry", async (t) => {
  const ctx = setup(t);
  const { dir, engine, backend, store } = ctx;
  const { permissions: seen, asks } = pendingSet();
  editSession(dir, () => ({ agent: { agentId: "agent-sup", provider: "claude" }, permissions: { agentId: "agent-sup", seen, asks } }), T0);
  const read = () => {
    const p = readSession(dir).permissions;
    return { permissions: p.seen, asks: p.asks };
  };
  for (const answer of ANSWERS) {
    // "always" writes the supervisor's grant only after a good send: none after the failed one.
    if (answer === "always") {
      backend.fail = true;
      await assert.rejects(answerSupervisorPermission(engine, "req-always", "always", { by: "alice", backend }), /Paseo socket closed/);
      assert.equal(store.grants().length, 0, "no supervisor grant before a good send");
    }
    await failThenAnswer(ctx, { answer, read, send: (id, a) => answerSupervisorPermission(engine, id, a, { by: "alice", backend }) });
  }
  assert.equal(store.grants().filter((g) => g.role === "supervisor").length, 1);
  const last = answerEvents(engine).at(-1);
  assert.deepEqual([last.run, last.role, "waitMs" in last, "resolution" in last], [null, "supervisor", false, false]);
});

// Runs, bindings and duplicates: R1 (agent A1) waits on q1 and q5. Binding 11 (agent A1) repeats q1 and adds q3. Binding 12
// (agent A2) carries R1's run id and repeats q5 under another agent, and adds q4. Binding 13 has no agent.
function fixture(ctx) {
  const { dir, engine, startRun, bind } = ctx;
  const r1 = startRun({ issue: 10, agentId: "A1" });
  const old = iso(T0 - 2 * HOUR);
  updateRun(dir, r1.run, { permissions: { q1: "pending", q2: "approve", q5: "pending" }, asks: { q1: { subject: "curl q1", at: old }, q5: { subject: "curl q5", at: old } } }, T0);
  bind(11, { agentId: "A1", run: "run-11" });
  bind(12, { agentId: "A2", run: r1.run });
  bind(13, { agentId: null, run: "run-13" });
  const pend = (ids) => ({ permissions: Object.fromEntries(ids.map((id) => [id, "pending"])), asks: Object.fromEntries(ids.map((id) => [id, { subject: `curl ${id}`, at: old }])) });
  implementers.editBinding(engine.state, 11, (cur) => ({ ...cur, ...pend(["q1", "q3"]) }), T0);
  implementers.editBinding(engine.state, 12, (cur) => ({ ...cur, ...pend(["q5", "q4"]) }), T0);
  implementers.editBinding(engine.state, 13, (cur) => ({ ...cur, ...pend(["q6"]) }), T0);
  return { r1: readRun(dir, r1.run), bindings: implementers.listBindings(engine.state) };
}

test("#1670 AC-6: pendingAsks lists run requests, then binding requests no run or earlier binding shows", (t) => {
  const ctx = setup(t);
  const { r1, bindings } = fixture(ctx);
  const ids = (list) => list.map((a) => `${a.r ? "run" : `b${a.b.issue}`}:${a.run}:${a.request}`);
  assert.deepEqual(ids(pendingAsks([r1], bindings)), [`run:${r1.run}:q1`, `run:${r1.run}:q5`, "b11:run-11:q3", `b12:${r1.run}:q5`, `b12:${r1.run}:q4`]);
  // byRun also drops binding 12's q5: R1 has the same run id and request.
  assert.deepEqual(ids(pendingAsks([r1], bindings, { byRun: true })), [`run:${r1.run}:q1`, `run:${r1.run}:q5`, "b11:run-11:q3", `b12:${r1.run}:q4`]);
});

test("#1670 AC-6: the panel, the supervisor panel and the watch keep their permission outputs", (t) => {
  const ctx = setup(t);
  const { engine } = ctx;
  const { r1, bindings } = fixture(ctx);
  const old = iso(T0 - 2 * HOUR);

  const panel = pendingPermissions([r1], null, bindings).map((p) => [p.run, p.request, p.role, p.agentId, p.ref?.issue, p.subject]);
  assert.deepEqual(panel, [
    [r1.run, "q1", "implementer", "A1", 10, "curl q1"],
    [r1.run, "q5", "implementer", "A1", 10, "curl q5"],
    ["run-11", "q3", "implementer", "A1", 11, "curl q3"],
    [r1.run, "q4", "implementer", "A2", 12, "curl q4"],
  ]);

  const sup = buildSupervisorPanel(engine, { issues: [], prs: [] }, T0).permissions;
  assert.deepEqual(sup, [
    { run: r1.run, request: "q1", ref: r1.ref, at: old },
    { run: r1.run, request: "q5", ref: r1.ref, at: old },
    { run: "run-11", request: "q3", ref: { issue: 11, pr: null }, at: old },
    { run: r1.run, request: "q5", ref: { issue: 12, pr: null }, at: old },
    { run: r1.run, request: "q4", ref: { issue: 12, pr: null }, at: old },
  ]);

  const facts = computeWatch(engine, null, T0).filter((f) => f.kind === "permission" || f.kind === "orphaned-session").map((f) => f.key);
  assert.deepEqual(facts, [`permission:${r1.run}:q1`, `permission:${r1.run}:q5`, "permission:run-11:q3", `permission:${r1.run}:q5`, `permission:${r1.run}:q4`]);
});

test("#2122 AC-7: always on a request held by a user ask is answered once and writes no grant", async (t) => {
  const { dir, engine, backend, store, startRun } = setup(t);
  backend.fail = false;
  const r = startRun();
  const ask = { ...askOf("always"), held: "user-ask", rule: "entry:perm-1" };
  updateRun(dir, r.run, { permissions: { "req-held": "pending", "req-plain": "pending" }, asks: { "req-held": ask, "req-plain": askOf("always") } }, T0);
  const held = await answerPermission(engine, r.run, "req-held", "always", { by: "alice", backend });
  assert.equal(held.grant, null);
  assert.match(held.notice, /no grant was written/);
  // The CLI line (the last line the board shows) ends with the notice, so the maintainer is not told an entry exists.
  assert.match(formatPermissionAnswer(held, "run"), /^allowed request req-held of run .*no grant was written/);
  assert.equal(store.grants().length, 0);
  assert.equal(backend.sent.at(-1).response.behavior, "allow");
  // A user ask that is held for another reason too (`held` names that reason) carries the `userAsk` flag.
  const now = readRun(dir, r.run);
  updateRun(dir, r.run, { permissions: { ...now.permissions, "req-flag": "pending" }, asks: { ...now.asks, "req-flag": { ...askOf("always"), held: "escapes-worktree", userAsk: true } } }, T0);
  const edited = await answerPermission(engine, r.run, "req-flag", "always", { by: "alice", backend, entry: { decision: "allow" } });
  assert.equal(edited.grant, null);
  assert.match(edited.notice, /no grant was written/);
  assert.equal(store.grants().length, 0);
  // An ordinary request still writes its grant.
  const plain = await answerPermission(engine, r.run, "req-plain", "always", { by: "alice", backend });
  assert.ok(plain.grant);
  assert.match(plain.grant.id, /^grant-/);
  assert.equal(formatPermissionAnswer(plain, "run"), `allowed request req-plain of run; grant ${plain.grant.id} (implementer: ${ask.pattern}) applies under every profile`);
  assert.equal(store.grants().length, 1);
});

test("#2460: admin-ask accepts once or deny, never saves a persistent grant or entry", async (t) => {
  const { dir, engine, backend, store, startRun } = setup(t);
  backend.fail = false;
  const r = startRun();
  const makeAsk = (pattern = null) => ({
    subject: "apm-flow profile set Top3 providers.codex.tiers.light gpt-6.2-sol",
    rule: "manifest:profile set",
    held: "admin-ask",
    pattern,
    at: iso(T0),
  });
  updateRun(dir, r.run, {
    permissions: { "req-once": "pending", "req-deny": "pending", "req-always": "pending", "req-entry": "pending" },
    asks: {
      "req-once": makeAsk(null),
      "req-deny": makeAsk(null),
      "req-always": makeAsk("apm-flow profile set *"),
      "req-entry": makeAsk("apm-flow profile set *"),
    },
  }, T0);
  const once = await answerPermission(engine, r.run, "req-once", "once", { by: "alice", backend });
  assert.equal(once.answer, "once");
  assert.equal(once.grant, null);
  assert.equal(backend.sent.at(-1).response.behavior, "allow");

  const denied = await answerPermission(engine, r.run, "req-deny", "deny", { by: "alice", backend });
  assert.equal(denied.answer, "deny");
  assert.equal(denied.grant, null);
  assert.equal(backend.sent.at(-1).response.behavior, "deny");

  const always = await answerPermission(engine, r.run, "req-always", "always", { by: "alice", backend });
  assert.equal(always.grant, null);
  assert.match(always.notice, /no grant was written/);
  assert.equal(backend.sent.at(-1).response.behavior, "allow");

  await assert.rejects(
    answerPermission(engine, r.run, "req-entry", "always", { by: "alice", backend, entry: { pattern: "apm-flow profile set *", decision: "allow" } }),
    { code: "INVALID_ANSWER" },
  );
  assert.equal(store.grants().length, 0);
  assert.equal(fs.existsSync(engine.store.permissionsFile), false);
});
