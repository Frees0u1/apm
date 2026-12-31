// Regression and parity tests for `apm-flow start` and `apm-flow admit` on a bound, pinned implementer.
// Temp state directories only, no network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { boundStart, repinForStart } from "../workflow/lib/engine/control.mjs";
import { bindAgent, beginTurn, moveImplementer, readBinding } from "../workflow/lib/engine/implementers.mjs";
import { queueStart, startJob } from "../workflow/lib/engine/launcher.mjs";
import { intentReady } from "../workflow/lib/engine/recovery.mjs";
import { fill } from "../workflow/lib/engine/queue.mjs";
import { createRun, newRun, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readQueue } from "../workflow/lib/engine/store.mjs";
import { CLI, scratch } from "./engine-cli-helper.mjs";
import { attachStore, bare, issue, setup } from "./engine-tick-helper.mjs";

const profile = (engine, providers) => (engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: providers[0], providers, roles: {} } });
const snap = (engine) => ({ ...engine.github.refresh(), issues: [issue(12, ["Working"])], prs: [bare(30, 12)] });

function bindIssue(state, issueNum, provider, { model = "old-model", thinking = "low", pr = 30 } = {}) {
  return bindAgent(state, issueNum, {
    agent: { kind: "paseo", agentId: "a-old", sessionKey: "s-old" },
    provider,
    model,
    thinking,
    pr,
  }, "create");
}

function makeRun(dir, stateName, extra = {}) {
  const r = createRun(dir, newRun({ role: "implementer", issue: 12, pr: 30, phase: "revise", provider: "codex", backend: { kind: "paseo", agentId: "a-old" }, ...extra }));
  transition(dir, r.run, "starting");
  if (stateName === "suspended") transition(dir, r.run, "suspended");
  else transition(dir, r.run, "running");
  return r;
}

test("regression (AC-1, AC-6): start --provider B on a bound implementer pinned to paused provider A re-pins and fill() admits on B", async (t) => {
  const ctx = setup(t, { launcher: false, issues: [issue(12, ["Working"])], prs: [bare(30, 12)] });
  profile(ctx.engine, ["claude", "codex"]);
  const store = attachStore(t, ctx.engine);
  const state = filesState(ctx.dir);

  bindIssue(state, 12, "codex");
  store.addRuntime({ kind: "pause", provider: "codex", reason: "maintenance", by: "alice", until: new Date(ctx.engine.now() + 3600_000).toISOString() });

  const repin = repinForStart(ctx.engine, 12, "claude", { by: "alice", pr: 30 });
  assert.equal(repin.from, "codex");
  assert.equal(repin.to, "claude");
  assert.equal(readBinding(state, 12).provider, "claude");

  const [handoff] = state.events.read({ kind: "implementer.handoff" });
  assert.deepEqual([handoff.issue, handoff.from, handoff.to, handoff.by, handoff.via], [12, "codex", "claude", "alice", "start"]);

  const job = startJob({ role: "implementer", target: "12", pr: 30, phase: "revise", provider: "claude", by: "alice" });
  queueStart(ctx.dir, job);

  const out = await fill(ctx.engine, [], snap(ctx.engine));
  assert.equal(out.refused.length, 0, `unexpected refusal: ${JSON.stringify(out.refused)}`);
  assert.equal(out.admitted.length, 1);
  assert.equal(out.admitted[0].job.provider, "claude");
  assert.equal(out.admitted[0].job.pinned, true);
  assert.equal(out.admitted[0].decision.provider, "claude");
});

test("cli (AC-1, AC-5): maintainer start --provider B re-pins, stores --model and --effort, records handoff via start, and prints the re-pin", (t) => {
  const { dir, run } = scratch(t);
  const state = filesState(dir);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  bindIssue(state, 12, "codex", { model: "gpt-5", thinking: "low", pr: 30 });

  const r = run("start", "implementer", "12", "--pr", "30", "--phase", "revise", "--provider", "claude", "--model", "sonnet-4", "--effort", "high");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^re-pinned #12 from codex to claude; queued implementer \(revise\) for PR #30 \(issue #12\) on claude/);

  const b = readBinding(state, 12);
  assert.equal(b.provider, "claude");
  assert.equal(b.model, "sonnet-4");
  assert.equal(b.thinking, "high");

  const [handoff] = state.events.read({ kind: "implementer.handoff" });
  assert.equal(handoff.from, "codex");
  assert.equal(handoff.to, "claude");
  assert.equal(handoff.via, "start");

  const queue = readQueue(dir);
  assert.equal(queue.length, 1);
  assert.equal(queue[0].job.provider, "claude");
});

test("cli (AC-2): maintainer start --provider B refuses with exit 1 and changes neither binding nor queue on active turn, delivering resume, dispatch pause, or invalid provider", (t) => {
  const makeCase = () => {
    const ctx = scratch(t);
    const state = filesState(ctx.dir);
    writeSnapshot(ctx.dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
    bindIssue(state, 12, "codex");
    return { ...ctx, state };
  };

  // 1. Active running turn
  {
    const { dir, run, state } = makeCase();
    const active = makeRun(dir, "running");
    beginTurn(state, 12, { run: active.run, kind: "revise", pr: 30 });
    const r = run("start", "implementer", "12", "--pr", "30", "--provider", "claude");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /active implementer turn/);
    assert.equal(readBinding(state, 12).provider, "codex");
    assert.equal(readQueue(dir).length, 0);
  }

  // 2. Suspended run with suspension.intent (resume may have been delivered)
  {
    const { dir, run, state } = makeCase();
    const susp = makeRun(dir, "suspended");
    updateRun(dir, susp.run, { suspension: { since: new Date().toISOString(), intent: { at: new Date().toISOString() } } });
    const r = run("start", "implementer", "12", "--pr", "30", "--provider", "claude");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /resume message of its suspended run may have been delivered/);
    assert.equal(readBinding(state, 12).provider, "codex");
    assert.equal(readQueue(dir).length, 0);
  }

  // 3. Dispatch-wide pause
  {
    const { dir, run, state, store } = makeCase();
    store.addRuntime({ kind: "pause", reason: "maintenance", by: "alice", until: new Date(Date.now() + 3600_000).toISOString() });
    const r = run("start", "implementer", "12", "--pr", "30", "--provider", "claude");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /dispatch is paused/);
    assert.equal(readBinding(state, 12).provider, "codex");
    assert.equal(readQueue(dir).length, 0);
  }

  // 4. Provider B is not an implementer provider
  {
    const { dir, run, state } = makeCase();
    const r = run("start", "implementer", "12", "--pr", "30", "--provider", "not-a-provider");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /not among implementer's providers/);
    assert.equal(readBinding(state, 12).provider, "codex");
    assert.equal(readQueue(dir).length, 0);
  }
});

test("cli (AC-3): agent session start --provider B on an issue pinned to A queues nothing, exits 1 and names engine handoff", (t) => {
  const { repo, dir, env } = scratch(t);
  const state = filesState(dir);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  bindIssue(state, 12, "codex");

  const agent = (...args) => spawnSync(process.execPath, [CLI, "start", ...args], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  const r = agent("implementer", "12", "--pr", "30", "--provider", "claude");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /#12 is pinned to codex; nothing was queued/);
  assert.match(r.stdout, /apm-flow engine handoff --issue 12 --to claude/);
  assert.equal(readBinding(state, 12).provider, "codex");
  assert.equal(fs.existsSync(path.join(dir, "queue.json")), false);

  const json = agent("implementer", "12", "--pr", "30", "--provider", "claude", "--json");
  assert.equal(json.status, 1);
  assert.deepEqual(JSON.parse(json.stdout), {
    added: false,
    pinned: { issue: 12, from: "codex", to: "claude", command: "apm-flow engine handoff --issue 12 --to claude" },
  });
});

test("cli (AC-4): admit mirrors the real bound path with and without --provider, and refuses in the same cases as AC-2", (t) => {
  const { dir, run, store } = scratch(t);
  const state = filesState(dir);
  bindIssue(state, 12, "codex", { model: "gpt-5", thinking: "low", pr: 30 });
  store.addRuntime({ kind: "pause", provider: "codex", reason: "maintenance", by: "alice", until: new Date(Date.now() + 3600_000).toISOString() });

  // Without --provider: judges the pin (codex, paused) -> exit 3
  const noProv = run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--dry-run");
  assert.equal(noProv.status, 3);
  assert.match(noProv.stdout, /paused: codex/);

  // With --provider matching pin -> exit 3
  const sameProv = run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--provider", "codex", "--dry-run");
  assert.equal(sameProv.status, 3);
  assert.match(sameProv.stdout, /paused: codex/);

  // With --provider claude (and even with a suspended run without intent): admitted on claude + re-pin note
  const susp = makeRun(dir, "suspended");
  const repinAdmit = run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--provider", "claude", "--dry-run");
  assert.equal(repinAdmit.status, 0, repinAdmit.stdout + repinAdmit.stderr);
  assert.match(repinAdmit.stdout, /ok on claude/);
  assert.match(repinAdmit.stdout, /note: start re-pins #12 from codex to claude/);

  const repinJson = JSON.parse(run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--provider", "claude", "--json").stdout);
  assert.equal(repinJson.ok, true);
  assert.equal(repinJson.job.provider, "claude");
  assert.equal(repinJson.job.pinned, true);
  assert.deepEqual(repinJson.repin, { issue: 12, from: "codex", to: "claude" });

  // Refusal parity: invalid provider -> exit 3
  const badProv = run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--provider", "not-a-provider");
  assert.equal(badProv.status, 3);
  assert.match(badProv.stdout, /not among implementer's providers/);

  // Refusal parity: suspended run with suspension.intent -> exit 3
  updateRun(dir, susp.run, { suspension: { since: new Date().toISOString(), intent: { at: new Date().toISOString() } } });
  const delivering = run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--provider", "claude");
  assert.equal(delivering.status, 3);
  assert.match(delivering.stdout, /resume message of its suspended run may have been delivered/);

  // Refusal parity: active running turn -> exit 3
  transition(dir, susp.run, "running");
  beginTurn(state, 12, { run: susp.run, kind: "revise", pr: 30 });
  const running = run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--provider", "claude");
  assert.equal(running.status, 3);
  assert.match(running.stdout, /active implementer turn/);

  // Refusal parity: dispatch-wide pause -> exit 3
  store.addRuntime({ kind: "pause", reason: "all-paused", by: "alice", until: new Date(Date.now() + 3600_000).toISOString() });
  const paused = run("admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", "--provider", "claude");
  assert.equal(paused.status, 3);
  assert.match(paused.stdout, /dispatch is paused/);

  // Verify boundStart leaves split bindings untouched
  assert.equal(boundStart(state, { role: "verifier", pr: 30 }).action, "none");
});

test("cli (AC-4): admit from an agent session refuses a re-pin like start and names engine handoff", (t) => {
  const { repo, dir, env } = scratch(t);
  const state = filesState(dir);
  bindIssue(state, 12, "codex", { pr: 30 });
  const admit = (...args) => spawnSync(process.execPath, [CLI, "admit", "--role", "implementer", "--issue", "12", "--pr", "30", "--phase", "revise", ...args], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  const r = admit("--provider", "claude");
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /apm-flow engine handoff --issue 12 --to claude/);
  assert.equal(readBinding(state, 12).provider, "codex");
});

test("moveImplementer refuses under the run lock when a suspended run holds a resume intent, and re-pins nothing", (t) => {
  const ctx = setup(t, { launcher: false, issues: [issue(12, ["Working"])], prs: [bare(30, 12)] });
  const state = filesState(ctx.dir);
  bindIssue(state, 12, "codex");
  const susp = makeRun(ctx.dir, "suspended");
  updateRun(ctx.dir, susp.run, { suspension: { since: new Date().toISOString(), intent: { at: new Date().toISOString() } } });
  assert.throws(() => moveImplementer({ ...ctx.engine, state }, 12, "claude", { by: "alice", why: "test", pr: 30, guardIntent: true }), { code: "DELIVERING" });
  assert.equal(readBinding(state, 12).provider, "codex");
  assert.equal(readRun(ctx.dir, susp.run).state, "suspended");
});

test("intentReady writes the resume intent only while the run is suspended, so a cancelled run gets no resume message", async (t) => {
  const ctx = setup(t, { launcher: false, issues: [issue(12, ["Working"])], prs: [bare(30, 12)] });
  const agent = { status: "idle", sessionKey: "s-old" };
  const intent = { id: "msg-1", at: new Date().toISOString() };
  const ready = (r) => intentReady({ engine: ctx.engine, run: r, hold: r.suspension ?? {}, giveUp: () => {}, now: Date.now() }, {}, agent, intent);

  // The hand-off cancelled the run after the tick read it: nothing is written and nothing is sent.
  const cancelled = makeRun(ctx.dir, "suspended");
  const stale = readRun(ctx.dir, cancelled.run);
  transition(ctx.dir, cancelled.run, "cancelled");
  assert.equal(await ready(stale), false);
  assert.equal(readRun(ctx.dir, cancelled.run).suspension?.intent, undefined);

  // The run is still suspended: the intent is written and the message may go.
  const live = makeRun(ctx.dir, "suspended");
  assert.equal(await ready(readRun(ctx.dir, live.run)), true);
  assert.deepEqual(readRun(ctx.dir, live.run).suspension.intent, intent);
});

test("regression control (AC-6): without the re-pin, which is the behavior of the base, fill() refuses the start job on the paused pinned provider", async (t) => {
  const ctx = setup(t, { launcher: false, issues: [issue(12, ["Working"])], prs: [bare(30, 12)] });
  profile(ctx.engine, ["claude", "codex"]);
  const store = attachStore(t, ctx.engine);
  const state = filesState(ctx.dir);
  bindIssue(state, 12, "codex");
  store.addRuntime({ kind: "pause", provider: "codex", reason: "maintenance", by: "alice", until: new Date(ctx.engine.now() + 3600_000).toISOString() });
  queueStart(ctx.dir, startJob({ role: "implementer", target: "12", pr: 30, phase: "revise", provider: "claude", by: "alice" }));

  const out = await fill(ctx.engine, [], snap(ctx.engine));
  assert.equal(out.admitted.length, 0);
  assert.match(JSON.stringify(out.refused), /paused: codex/);
});
