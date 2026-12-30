import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { CLI, scratch } from "./engine-cli-helper.mjs";

// `apm-flow decide` from an agent session and with a gh login: the markers, the exit code 2 and the login lookup are the
// wiring of bin/apm-flow.mjs, so every test here keeps its real starts.

test("cli: decide from an agent session (PASEO_AGENT_ID) cannot answer a maintainer-only decision", (t) => {
  const { repo, dir, run, env } = scratch(t);
  const { decision } = decisions.requestDecision(dir, {
    kind: "implementer-handoff", key: "handoff:7", ref: { issue: 7 }, question: "#7 is pinned to codex, and codex is gone.", maintainerOnly: true,
    options: [{ id: "model-1", label: "Move #7 to claude", effect: "pinned to claude" }, { id: "wait", label: "Keep codex and wait", effect: "nothing changes" }],
  });
  assert.equal(decision.maintainerOnly, true);
  // The wiring under test: bin/apm-flow.mjs computes fromAgent from PASEO_AGENT_ID and refuses before decide().
  const agentEnv = { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" };
  const agent = spawnSync(process.execPath, [CLI, "decide", decision.id, "model-1"], { cwd: repo, encoding: "utf8", env: agentEnv });
  assert.equal(agent.status, 2, agent.stderr);
  assert.match(agent.stderr, /maintainer-only and cannot be answered by an agent/);
  assert.equal(decisions.readDecision(dir, decision.id).status, "open", "the refusal leaves the decision unanswered");
  // It may recommend instead; the recommendation shows in the brief.
  const rec = spawnSync(process.execPath, [CLI, "decide", "recommend", decision.id, "model-1", "--why", "codex is gone for good"], { cwd: repo, encoding: "utf8", env: agentEnv });
  assert.equal(rec.status, 0, rec.stderr);
  assert.match(rec.stdout, /the maintainer confirms it/);
  assert.equal(decisions.readDecision(dir, decision.id).recommendation.by, "supervisor:paseo-ag");
  assert.match(run("decide", "list").stdout, /Decision d-1 \(implementer-handoff, #7\): .*The supervisor recommends model-1: codex is gone for good\. Maintainer only/);
});

test("cli: an agent session recommends an ask but cannot answer it (#573)", (t) => {
  const { repo, dir, env } = scratch(t);
  const { decision } = decisions.requestDecision(dir, {
    kind: "ask", key: "ask:r1", target: "issue-7", ref: { issue: 7, pr: null }, run: "r1", maintainerOnly: true, question: "Rename or keep an alias?",
    options: [{ id: "alias", label: "Keep an alias", effect: "the worker goes on" }, { id: "reply", label: "Reply", needsNote: true, effect: "your note is posted" }],
    context: { role: "implementer", issue: 7 },
  });
  const agentEnv = { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" };
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: agentEnv });
  const answer = cli("decide", decision.id, "alias");
  assert.equal(answer.status, 2, answer.stderr);
  assert.match(answer.stderr, /maintainer-only and cannot be answered by an agent/);
  assert.equal(decisions.readDecision(dir, decision.id).status, "open");
  const rec = cli("decide", "recommend", decision.id, "alias", "--why", "the old callers keep working");
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(decisions.readDecision(dir, decision.id).recommendation.option, "alias");
});

test("cli: decide takes the answering person from gh, never from --by or the OS user (#844)", (t) => {
  const { repo, dir, run, env } = scratch(t);
  const ask = (n) => decisions.requestDecision(dir, {
    kind: "implementer-handoff", key: `handoff:${n}`, ref: { issue: n }, question: `Move #${n}?`, maintainerOnly: true,
    options: [{ id: "model-1", label: "Move", effect: "pinned" }, { id: "wait", label: "Wait", effect: "nothing" }],
  }).decision;
  // Signed in as a maintainer, no --by: the gh login is recorded.
  const first = ask(1);
  assert.equal(run("decide", first.id, "model-1").status, 0);
  assert.equal(decisions.readDecision(dir, first.id).answer.by, "alice");
  // --by names a maintainer but gh is a stranger, a bot, or signed out: refused, still open.
  for (const [login, why] of [["mallory", /"mallory" is not in configured maintainers/], ["apm-bot[bot]", /no GitHub login/], ["", /no GitHub login: sign in with gh/]]) {
    const d = ask(10 + login.length);
    env.STUB_GH_LOGIN = login;
    const r = run("decide", d.id, "model-1", "--by", "alice");
    assert.equal(r.status, 2, `${login}: ${r.stderr}`);
    assert.match(r.stderr, why);
    assert.equal(decisions.readDecision(dir, d.id).status, "open");
  }
  // An agent session that is not Paseo's (Claude Code, Codex) is an agent too, and APM_IDENTITY=human does not undo it.
  env.STUB_GH_LOGIN = "alice";
  const d = ask(30);
  for (const marker of [{ CLAUDECODE: "1" }, { CODEX_THREAD_ID: "t" }, { APM_ROLE: "implementer", APM_IDENTITY: "human" }, { APM_IDENTITY: "app" }]) {
    const r = spawnSync(process.execPath, [CLI, "decide", d.id, "model-1", "--by", "alice"], { cwd: repo, encoding: "utf8", env: { ...env, ...marker } });
    assert.equal(r.status, 2, `${JSON.stringify(marker)}: ${r.stderr}`);
    assert.match(r.stderr, marker.APM_ROLE ? /not by a session with role implementer/ : /cannot be answered by an agent/);
  }
  assert.equal(decisions.readDecision(dir, d.id).status, "open");
  // A signed-out or stranger gh with an unreadable config is not let through: nobody is a maintainer then.
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), "maintainers: [\n");
  for (const login of ["", "mallory"]) {
    env.STUB_GH_LOGIN = login;
    const r = run("decide", d.id, "model-1");
    assert.equal(r.status, 2, `${login}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /maintainer-only: the configured maintainers could not be read/);
    assert.equal(decisions.readDecision(dir, d.id).status, "open");
  }
});
