import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide, isNativeQuestion, patternFor } from "../workflow/lib/broker.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { kitDefaults } from "../shared/config-schema.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { createRun, newRun, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { alwaysAllow, answerPermission, brokerRequests } from "../workflow/lib/engine/permissions.mjs";
import { answerSupervisorPermission, brokerSupervisor } from "../workflow/lib/engine/supervisor-agent.mjs";
import { editSession, readSession } from "../workflow/lib/supervisor-session.mjs";
import { pendingPermissions } from "../workflow/lib/engine/panel.mjs";
import { formatAsks } from "../workflow/lib/engine/cli.mjs";
import { allSignals } from "../workflow/lib/engine/signals.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-15T12:00:00Z");

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-q-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-q-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  let now = T0;
  const store = new ConfigStore({ root: dir, slug: "o/r", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now: () => now });
  const config = { ...kitDefaults(), root: dir, supervisor: { ...kitDefaults().supervisor, mode: "copilot", provider: "claude" } };
  const backend = memoryBackend();
  const engine = { dir, state: filesState(dir), repo: "o/r", config, store, now: () => now };
  const start = ({ issue = 690, role = "implementer", provider = "claude" } = {}) => {
    const r = createRun(dir, newRun({ repo: "o/r", role, provider, model: "claude-sonnet", issue, cwd: dir, backend: { kind: "memory" } }, now), now);
    transition(dir, r.run, "starting", {}, now);
    const handle = backend.create({ labels: { "apm.run": r.run }, idempotencyKey: r.run });
    return transition(dir, r.run, "running", { backend: handle }, now);
  };
  return { root: dir, dir, store, config, engine, backend, start, tick: (ms = 1000) => { now += ms; return now; } };
}

const ask690 = (id = "req-690") => ({
  id,
  kind: "question",
  name: "AskUserQuestion",
  input: {
    questions: [
      {
        header: "Approach",
        question: "Which rollout path should we take for #690?",
        multiSelect: false,
        options: [
          { label: "Patch in place", description: "Update the existing handler directly" },
          { label: "Add migration", description: "Backfill old records on startup" },
        ],
      },
    ],
  },
});

const askMulti = (id = "req-multi") => ({
  id,
  kind: "question",
  name: "AskUserQuestion",
  input: {
    questions: [
      {
        header: "Targets",
        question: "Which surfaces should show the warning?",
        multiSelect: true,
        options: [
          { label: "Board", description: "NeedsYou card banner" },
          { label: "CLI", description: "engine asks output" },
        ],
      },
    ],
  },
});

test("broker: native AskUserQuestion stays pending under unattended-allow, returns null patternFor, and refuses grants", (t) => {
  const { engine, start } = setup(t);
  const q = ask690();
  assert.equal(isNativeQuestion(q), true);
  assert.equal(patternFor(q, "claude"), null);

  const d = decide({
    run: { role: "implementer", provider: "claude" },
    policy: rolePolicy({}, "implementer"),
    grants: [],
    request: q,
    ctx: { unattended: true },
  });
  assert.equal(d.decision, "pending");
  assert.equal(d.rule, "question");
  assert.equal(d.response, null);

  const r = start();
  assert.throws(() => alwaysAllow(engine, { run: r.run }, q, { by: "alice" }), (e) => e.code === "INVALID_ANSWER");
});

test("permissions: #690 two-choice question preserves metadata, rejects generic answers, and delivers updatedInput once", async (t) => {
  const { dir, engine, backend, start } = setup(t);
  const r = start({ issue: 690, role: "implementer", provider: "claude" });
  const q = ask690();
  backend.ask(r.run, q);

  assert.equal(await brokerRequests(engine, readRun(dir, r.run), backend.status(r.backend), backend), 1);
  const after = readRun(dir, r.run);
  assert.equal(after.permissions["req-690"], "pending");
  const ask = after.asks["req-690"];
  assert.equal(ask.kind, "question");
  assert.equal(ask.pattern, null);
  assert.equal(ask.question.questions.length, 1);
  assert.equal(ask.question.questions[0].header, "Approach");
  assert.equal(ask.question.questions[0].options.length, 2);
  assert.equal(ask.question.questions[0].options[1].description, "Backfill old records on startup");
  assert.equal(ask.question.questions[0].allowFreeText, true);

  // Signal text is question-appropriate, not "approve once or always".
  const sigs = allSignals(dir);
  assert.match(sigs[0].text, /asks a question/);
  assert.doesNotMatch(sigs[0].text, /approve once or always/);

  // formatAsks exposes prompt, choices, descriptions, mode, and free-text.
  const asks = pendingPermissions([after], null, []);
  const formatted = formatAsks(asks);
  assert.match(formatted, /Which rollout path should we take for #690\?/);
  assert.match(formatted, /Patch in place \(Update the existing handler directly\)/);
  assert.match(formatted, /single-select, free-text/);

  // Generic permission answers are rejected.
  for (const bad of ["deny", "once", "always"]) {
    await assert.rejects(
      answerPermission(engine, r.run, "req-690", bad, { by: "alice", backend }),
      (e) => e.code === "INVALID_ANSWER",
      bad,
    );
  }
  assert.equal(backend.sent.length, 0);

  // Structured answer is delivered with { behavior: "allow", updatedInput: { ...input, answers } } exactly once.
  const answers = { "Which rollout path should we take for #690?": "Add migration" };
  const res = await answerPermission(engine, r.run, "req-690", "answer", { by: "alice", backend, answers });
  assert.equal(res.answer, "answer");
  assert.equal(res.grant, null);
  assert.equal(backend.sent.length, 1);
  assert.deepEqual(backend.sent[0].response, {
    behavior: "allow",
    updatedInput: { ...q.input, answers },
  });

  const settled = readRun(dir, r.run);
  assert.equal(settled.permissions["req-690"], "approve");
  assert.equal(settled.asks["req-690"], undefined);

  // Answering a second time fails (exactly once).
  await assert.rejects(
    answerPermission(engine, r.run, "req-690", "answer", { by: "alice", backend, answers }),
    (e) => e.code === "NOT_PENDING",
  );
  assert.equal(backend.sent.length, 1);
});

test("permissions: multi-select and free-text structured replies deliver accurately", async (t) => {
  const { dir, engine, backend, start } = setup(t);
  const r = start({ issue: 775 });
  const q = askMulti();
  backend.ask(r.run, q);
  await brokerRequests(engine, readRun(dir, r.run), backend.status(r.backend), backend);

  const answers = { "Which surfaces should show the warning?": "Board, CLI, Custom note" };
  await answerPermission(engine, r.run, "req-multi", "answer", { by: "alice", backend, answers });
  assert.deepEqual(backend.sent[0].response, {
    behavior: "allow",
    updatedInput: { ...q.input, answers },
  });
});

test("permissions: upgrade backfill populates missing question metadata without losing timestamp", async (t) => {
  const { dir, engine, backend, start, tick } = setup(t);
  const r = start({ issue: 690 });
  const q = ask690("req-old");
  const oldAt = new Date(T0 - 60_000).toISOString();
  // Simulate pre-upgrade run state: pending permission without kind/question fields.
  updateRun(dir, r.run, {
    permissions: { "req-old": "pending" },
    asks: { "req-old": { subject: "AskUserQuestion", rule: "question", pattern: "AskUserQuestion", at: oldAt } },
  }, T0);
  backend.ask(r.run, q);
  tick(5_000);

  assert.equal(await brokerRequests(engine, readRun(dir, r.run), backend.status(r.backend), backend), 1);
  const after = readRun(dir, r.run);
  assert.equal(after.asks["req-old"].kind, "question");
  assert.equal(after.asks["req-old"].pattern, null);
  assert.equal(after.asks["req-old"].at, oldAt);
  assert.equal(after.asks["req-old"].question.questions[0].options.length, 2);
});

test("permissions: retryable delivery failure persists across restarts and clears only after confirmed delivery", async (t) => {
  const { dir, engine, backend, start, tick } = setup(t);
  const r = start({ issue: 775 });
  const q = ask690("req-retry");
  backend.ask(r.run, q);
  await brokerRequests(engine, readRun(dir, r.run), backend.status(r.backend), backend);

  const answers = { "Which rollout path should we take for #690?": "Patch in place" };
  let shouldFail = true;
  const flakyBackend = {
    ...backend,
    respondToPermission(h, id, response) {
      if (shouldFail) throw new Error("Paseo socket closed");
      return backend.respondToPermission(h, id, response);
    },
  };

  await assert.rejects(
    answerPermission(engine, r.run, "req-retry", "answer", { by: "alice", backend: flakyBackend, answers }),
    /Paseo socket closed/,
  );

  // Persisted on disk: ask stays pending with deliveryError.
  const failed = readRun(dir, r.run);
  assert.equal(failed.permissions["req-retry"], "pending");
  assert.equal(failed.asks["req-retry"].deliveryError.message, "Paseo socket closed");

  // Subsequent broker tick preserves deliveryError.
  tick(5_000);
  await brokerRequests(engine, readRun(dir, r.run), backend.status(r.backend), backend);
  assert.equal(readRun(dir, r.run).asks["req-retry"].deliveryError.message, "Paseo socket closed");

  // Retry succeeds and clears ask + deliveryError.
  shouldFail = false;
  tick(5_000);
  await answerPermission(engine, r.run, "req-retry", "answer", { by: "alice", backend: flakyBackend, answers });
  const cleared = readRun(dir, r.run);
  assert.equal(cleared.permissions["req-retry"], "approve");
  assert.equal(cleared.asks["req-retry"], undefined);
  assert.equal(backend.sent.length, 1);
});

test("supervisor: native question metadata, grant exemption, and structured delivery work consistently", async (t) => {
  const { dir, engine, backend } = setup(t);
  const handle = backend.create({ labels: { "apm.role": "supervisor" }, idempotencyKey: "sup-1" });
  editSession(dir, () => ({ agent: { agentId: handle.agentId, provider: "claude" } }), T0);
  const q = ask690("req-sup");
  const found = {
    handle,
    view: { labels: { "apm.role": "supervisor" }, requests: [q] },
  };

  assert.equal(await brokerSupervisor(engine, found, backend), 1);
  const lock = readSession(dir);
  assert.equal(lock.permissions.asks["req-sup"].kind, "question");
  assert.equal(lock.permissions.asks["req-sup"].pattern, null);

  await assert.rejects(
    answerSupervisorPermission(engine, "req-sup", "always", { by: "alice", backend }),
    (e) => e.code === "INVALID_ANSWER",
  );
  const answers = { "Which rollout path should we take for #690?": "Patch in place" };
  const res = await answerSupervisorPermission(engine, "req-sup", "answer", { by: "alice", backend, answers });
  assert.equal(res.answer, "answer");
  assert.equal(res.grant, null);
  assert.deepEqual(backend.sent.at(-1).response, { behavior: "allow", updatedInput: { ...q.input, answers } });
});

test("supervisor: a maintainer Deny of a request no rule matched names the capability", async (t) => {
  const { dir, engine, backend } = setup(t);
  const handle = backend.create({ labels: { "apm.role": "supervisor" }, idempotencyKey: "sup-2" });
  editSession(dir, () => ({ agent: { agentId: handle.agentId, provider: "claude" } }), T0);
  const q = { id: "req-yarn", kind: "tool", name: "Bash", input: { command: "yarn add react" } };
  assert.equal(await brokerSupervisor(engine, { handle, view: { labels: { "apm.role": "supervisor" }, requests: [q] } }, backend), 1);
  assert.equal(readSession(dir).permissions.asks["req-yarn"].rule, "needs:command/yarn");
  await answerSupervisorPermission(engine, "req-yarn", "deny", { by: "alice", backend });
  assert.match(backend.sent.at(-1).response.message, /capability `command\/yarn`.*pattern `yarn add \*`.*do not send a similar request/);
});

test("permissions: ordinary tool permissions still support deny/once/always and reject answer", async (t) => {
  const { dir, store, engine, backend, start } = setup(t);
  const r = start({ issue: 775 });
  backend.ask(r.run, { id: "req-bash", kind: "tool", name: "Bash", input: { command: "npm pack lodash version" } });
  await brokerRequests(engine, readRun(dir, r.run), backend.status(r.backend), backend);

  await assert.rejects(
    answerPermission(engine, r.run, "req-bash", "answer", { by: "alice", backend, answers: { q: "a" } }),
    (e) => e.code === "INVALID_ANSWER",
  );

  const res = await answerPermission(engine, r.run, "req-bash", "always", { by: "alice", backend });
  assert.equal(res.answer, "always");
  assert.ok(res.grant);
  assert.equal(store.grants().length, 1);
  assert.deepEqual(backend.sent.at(-1).response, { behavior: "allow" });
});

test("permissions: pre-upgrade pending question (rule: question without kind/question) rejects generic answers before backfill", async (t) => {
  const { dir, engine, backend, start } = setup(t);
  const r = start({ issue: 690 });
  updateRun(dir, r.run, {
    permissions: { "req-pre": "pending" },
    asks: { "req-pre": { subject: "AskUserQuestion", rule: "question", pattern: "AskUserQuestion", at: new Date(T0).toISOString() } },
  }, T0);
  for (const bad of ["deny", "once", "always"]) {
    await assert.rejects(
      answerPermission(engine, r.run, "req-pre", bad, { by: "alice", backend }),
      (e) => e.code === "INVALID_ANSWER",
      bad,
    );
  }
  assert.equal(backend.sent.length, 0);
});

test("supervisor: brokerSupervisor merges against live cur.permissions so concurrent answerSupervisorPermission is not overwritten", async (t) => {
  const { dir, engine, backend } = setup(t);
  const handle = backend.create({ labels: { "apm.role": "supervisor" }, idempotencyKey: "sup-race" });
  const q = ask690("req-race-q");
  const autoReq = { id: "req-race-auto", kind: "tool", name: "Bash", input: { command: "git status" } };
  editSession(dir, () => ({
    agent: { agentId: handle.agentId, provider: "claude" },
    permissions: {
      agentId: handle.agentId,
      seen: { "req-race-q": "pending" },
      asks: { "req-race-q": { subject: "AskUserQuestion", rule: "question", pattern: null, kind: "question", question: { questions: q.input.questions, input: q.input }, at: new Date(T0).toISOString() } },
    },
  }), T0);

  // While brokerSupervisor awaits respondToPermission for autoReq, answerSupervisorPermission settles req-race-q.
  const racingBackend = {
    ...backend,
    async respondToPermission(h, id, response) {
      if (id === "req-race-auto") {
        await answerSupervisorPermission(engine, "req-race-q", "answer", {
          by: "alice",
          backend,
          answers: { "Which rollout path should we take for #690?": "Patch in place" },
        });
      }
      return backend.respondToPermission(h, id, response);
    },
  };
  const found = {
    handle,
    view: { labels: { "apm.role": "supervisor" }, requests: [q, autoReq] },
  };
  await brokerSupervisor(engine, found, racingBackend);
  const lock = readSession(dir);
  assert.equal(lock.permissions.seen["req-race-q"], "approve");
  assert.equal(lock.permissions.asks["req-race-q"], undefined);
});

test("NeedsYou: native question branch never falls through to generic permission buttons and avoids remounting TextInput on typing", () => {
  const src = fs.readFileSync(path.join(process.cwd(), "client", "NeedsYou.tsx"), "utf8");
  // The server category picks the card; the classifier counts a question as isQuestionAsk does.
  assert.match(src, /if \(it\.category === "question"\) return <QuestionCard/);
  const classifier = fs.readFileSync(path.join(process.cwd(), "shared", "for-you.mjs"), "utf8");
  assert.match(classifier, /ask\.kind === "question" \|\| ask\.rule === "question" \|\| Boolean\(ask\.question\)/);
  assert.match(src, /resets\[item\.question\] \?\? 0/);
  assert.doesNotMatch(src, /picked\.join/);
});
