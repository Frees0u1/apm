import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { CLI, scratch } from "./engine-cli-helper.mjs";

// `apm-flow start` keeps its real starts: the exit codes, the refusals and the agent-session markers are those of
// bin/apm-flow.mjs and its handler.

test("cli: start queues a job for the engine and starts nothing; usage errors exit 2", (t) => {
  const { dir, run } = scratch(t);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  const r = run("start", "verifier", "30");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^queued verifier for PR #30 \(issue #12\); the engine admits and starts it on its next tick/);
  assert.equal(r.calls, "");
  assert.match(run("start", "verifier", "30").stdout, /^already queued/);
  const queue = JSON.parse(fs.readFileSync(path.join(dir, "queue.json"), "utf8")).jobs;
  assert.equal(queue.length, 1);
  assert.deepEqual([queue[0].job.role, queue[0].job.issue, queue[0].job.pr], ["verifier", 12, 30]);
  const rev = JSON.parse(run("start", "implementer", "12", "--pr", "30", "--provider", "codex", "--json").stdout);
  assert.deepEqual([rev.added, rev.job.phase, rev.job.provider], [true, "revise", "codex"]);
  assert.equal(fs.existsSync(path.join(dir, "runs")), false);
  assert.equal(run("start", "wizard", "1").status, 2);
  assert.equal(run("start", "lander").status, 2);
  assert.equal(run("start", "implementer", "12", "--phase", "land").status, 2);
});

test("cli: start and skills check take the target where the flags are, not the first word after the command (#1739)", (t) => {
  const { dir, run } = scratch(t);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  const forced = JSON.parse(run("start", "verifier", "--force", "30", "--json").stdout);
  assert.deepEqual([forced.job.role, forced.job.pr, forced.job.issue], ["verifier", 30, 12]);
  const rev = JSON.parse(run("start", "implementer", "--pr", "30", "12", "--json").stdout);
  assert.deepEqual([rev.job.role, rev.job.issue, rev.job.pr, rev.job.phase], ["implementer", 12, 30, "revise"]);
  const only = JSON.parse(run("start", "reviewer", "--pr", "30", "--json").stdout);
  assert.deepEqual([only.job.role, only.job.pr], ["reviewer", 30], "the flag is no target");
  const skills = run("skills", "check", "--json", "30");
  assert.doesNotMatch(skills.stderr, /skills check <pr>/);
  assert.match(skills.calls, /\b30\b/, "gh is asked about PR 30");
});

test("cli: start from an agent session queues the job as the agent's own; --force and --model are refused", (t) => {
  const { repo, dir, env } = scratch(t);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  const agent = (...args) => spawnSync(process.execPath, [CLI, "start", ...args], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  const r = agent("verifier", "30");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^queued verifier for PR #30/);
  const queue = JSON.parse(fs.readFileSync(path.join(dir, "queue.json"), "utf8")).jobs;
  assert.match(queue[0].job.cause, /^start:agent:paseo-ag@/, "the cause names the agent");
  assert.equal(agent("implementer", "12", "--pr", "30", "--force").status, 2);
  assert.equal(agent("implementer", "12", "--pr", "30", "--model", "x").status, 2);
});

test("cli: start from an agent session keeps an allowed --provider and refuses one the role does not allow (#1631)", (t) => {
  const { repo, dir, env } = scratch(t);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  const agent = (...args) => spawnSync(process.execPath, [CLI, "start", ...args], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  const ok = agent("implementer", "12", "--pr", "30", "--provider", "claude", "--json");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).job.provider, "claude", "the provider reaches the queued job");
  const bad = agent("implementer", "12", "--pr", "30", "--provider", "nope");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /provider "nope" is not allowed for role implementer/);
});

test("cli: start on a stalled implementer queues nothing from an agent session and lifts the stall for a maintainer (#2470)", async (t) => {
  const { repo, dir, env, run } = scratch(t);
  const { stallBinding } = await import("../workflow/lib/engine/implementers.mjs");
  const { filesState } = await import("../workflow/lib/engine/state/index.mjs");
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [] });
  stallBinding(filesState(dir), 12, "the session stopped");
  const agent = (...args) => spawnSync(process.execPath, [CLI, "start", ...args], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  const r = agent("implementer", "12");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /#12 is stalled \(the session stopped\); nothing was queued\. .*fresh stalled card/);
  const json = JSON.parse(agent("implementer", "12", "--json").stdout);
  assert.deepEqual(json, { added: false, stalled: { reason: "the session stopped", decision: null } });
  assert.equal(fs.existsSync(path.join(dir, "queue.json")), false, "nothing queued");
  const m = run("start", "implementer", "12");
  assert.equal(m.status, 0, m.stderr);
  assert.match(m.stdout, /the start lifts the stall on #12/);
});
