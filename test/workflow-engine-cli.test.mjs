import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

// A scratch repository, its own state directory and a gh stub that records calls and answers `[]`.
function scratch(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-bin-"));
  t.after(() => [repo, state, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const log = path.join(bin, "calls.txt");
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\necho '[]'\n`, { mode: 0o755 });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github"));
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), template.replace("[octocat]", "[alice]"));
  const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const store = useLocalProfile(repo, { env });
  delete env.PASEO_AGENT_ID;
  const runWith = (args, input = "") => {
    fs.rmSync(log, { force: true });
    const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env, input });
    return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
  };
  const run = (...args) => runWith(args);
  const dir = run("state").stdout.trim();
  return { repo, dir, run, runWith, store, slug: `local/${path.basename(repo)}`, env };
}

test("cli: admit prints the decision and exits 3 when refused; it writes nothing", (t) => {
  const { dir, run } = scratch(t);
  // A v1 PAUSED_DISPATCH is not read; the runtime layer's pause is.
  fs.writeFileSync(path.join(dir, "PAUSED_DISPATCH"), "maintainer paused");
  const ok = run("admit", "--role", "implementer", "--issue", "12", "--dry-run");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^admit #12 implementer: ok on claude/);
  assert.equal(run("pause", "--reason", "maintainer paused", "--by", "alice").status, 0);
  const no = run("admit", "--role", "verifier", "--issue", "12", "--pr", "30", "--json");
  assert.equal(no.status, 3);
  const d = JSON.parse(no.stdout);
  assert.equal(d.ok, false);
  assert.equal(d.reasons.length, 1);
  assert.match(d.reasons[0], /^paused: maintainer paused, by alice/);
  assert.equal(d.permission.policy, "review");
  assert.equal(run("admit", "--role", "wizard", "--issue", "1").status, 2);
  assert.equal(fs.existsSync(path.join(dir, "runs")), false);
});

test("cli: decide answers an open decision once; decide list shows them", (t) => {
  const { dir, run } = scratch(t);
  assert.match(run("decide", "list").stdout, /no open decision requests/);
  decisions.requestDecision(dir, { key: "run:r1:lost", question: "lander for PR #7 was lost.", options: [{ id: "A", label: "retry" }, { id: "B", label: "ask the maintainer" }], run: "r1" });
  assert.match(run("decide", "list").stdout, /^Decision d-1: lander for PR #7 was lost\./);
  const bad = run("decide", "d-1", "Q");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /offers A, B, not Q/);
  const r = run("decide", "--note", "try once more", "d-1", "a");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^d-1: A \(try once more\); the engine applies it on its next tick/);
  assert.equal(run("decide", "d-1", "B").status, 2);
  assert.match(run("decide", "list", "--all").stdout, /d-1 answered: A \(try once more\)/);
});

test("cli: decide on a sizing decision applies the Size label", (t) => {
  const { dir, run } = scratch(t);
  decisions.requestDecision(dir, { key: "issue:12:size", question: 'Issue #12 ("x") has no Size label. Choose its size.', options: [{ id: "S", label: "Size:S (small)" }, { id: "M", label: "Size:M (medium)" }, { id: "L", label: "Size:L (large, plan first)" }], ref: { issue: 12, pr: null } });
  const r = run("decide", "d-1", "m");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^d-1: M; applied Size:M to #12/);
  assert.equal(decisions.readDecision(dir, "d-1").status, "applied");
  assert.match(r.calls, /issue edit 12 --add-label Size:M/);
});

test("cli: decide from an agent session (PASEO_AGENT_ID) cannot answer a maintainer-only decision", (t) => {
  const { repo, dir, run, env } = scratch(t);
  const { decision } = decisions.requestDecision(dir, { key: "run:r1:lost", question: "lander for PR #7 was lost.", options: [{ id: "A", label: "retry" }, { id: "B", label: "ask the maintainer" }], run: "r1", maintainerOnly: true });
  assert.equal(decision.maintainerOnly, true);
  // The wiring under test: bin/apm-flow.mjs computes fromAgent from PASEO_AGENT_ID and refuses before decide().
  const agent = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "decide", decision.id, "A"], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  assert.equal(agent.status, 2, agent.stderr);
  assert.match(agent.stderr, /maintainer-only and cannot be answered from an agent session/);
  assert.equal(decisions.readDecision(dir, decision.id).status, "open", "the refusal leaves the decision unanswered");
  assert.match(run("decide", "list").stdout, /Decision d-1: lander for PR #7 was lost\./);
});

test("cli: engine status, runs, signals and ack read the registry; engine tick without refresh writes engine.json", (t) => {
  const { dir, run } = scratch(t);
  assert.match(run("engine", "status").stdout, /Engine {7}no tick yet/);
  runs.createRun(dir, runs.newRun({ issue: 5, role: "verifier", pr: 9, run: "v5", provider: "codex" }));
  runs.transition(dir, "v5", "starting");
  runs.transition(dir, "v5", "running", { backend: { kind: "paseo", agentId: "abcdef123456" } });
  runs.transition(dir, "v5", "lost", { note: "backend gone, no end event" });
  signals.enqueue(dir, { key: "run:v5:lost", kind: "run", text: "#5 verifier lost" });
  const listed = run("engine", "runs");
  assert.match(listed.stdout, /^v5 {2}#5 PR #9 verifier lost · codex · agent abcdef12 · attempt 1 · .* · backend gone/);
  assert.match(run("engine", "signals").stdout, /^run:v5:lost {2}#5 verifier lost/);
  assert.match(run("engine", "ack", "run:v5:lost", "--by", "alice").stdout, /acked run:v5:lost/);
  assert.equal(run("engine", "ack", "nope:x").status, 1);
  assert.match(run("engine", "signals").stdout, /no pending signals/);
  const tk = run("engine", "tick", "--no-refresh");
  assert.equal(tk.status, 0, tk.stderr);
  assert.match(tk.stdout, /^tick \d+ ms · snapshot none/);
  assert.equal(tk.calls, "");
  const st = run("engine", "status");
  assert.match(st.stdout, /Engine {7}last tick \d+s ago/);
  assert.match(st.stdout, /Runs {9}1 lost/);
  // The lost run was routed by the tick: retried (budget 1), so it no longer needs attention.
  assert.equal(JSON.parse(run("engine", "status", "--json").stdout).attention.length, 0);
});

test("cli: status reads a fresh snapshot instead of listing GitHub, and lists runs and decisions needing attention", (t) => {
  const { dir, run, slug } = scratch(t);
  writeSnapshot(dir, { v: 1, repo: slug, at: new Date().toISOString(), defaultBranch: "main", issues: [{ number: 4, title: "Ready one", body: "", labels: [{ name: "PendingPick" }], items: [], complete: true }], prs: [] });
  runs.createRun(dir, runs.newRun({ issue: 8, role: "implementer", run: "i8" }));
  runs.transition(dir, "i8", "starting");
  runs.transition(dir, "i8", "running", { backend: { kind: "paseo", agentId: "a8" } });
  runs.transition(dir, "i8", "ended");
  runs.createRun(dir, runs.newRun({ issue: 7, role: "implementer", run: "i7", provider: "claude" }));
  runs.transition(dir, "i7", "starting");
  runs.transition(dir, "i7", "running", { backend: { kind: "paseo", agentId: "a7" } });
  assert.equal(run("pause", "--provider", "codex", "--for", "1h", "--reason", "rate limited", "--by", "alice").status, 0);
  runs.transition(dir, "i8", "no_report", { note: "no apm-report block" });
  decisions.requestDecision(dir, { key: "k", question: "planner for #3 failed again.", options: [{ id: "A", label: "retry" }, { id: "C", label: "drop it" }] });
  const st = run("status", "--fast");
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /Ready {8}1 \(next: issue #4 Ready one\)/);
  assert.match(st.stdout, /Snapshot {5}\d+s old/);
  assert.match(st.stdout, /Overseer {5}offline/);
  assert.match(st.stdout, /Runs:\n {2}i7 {2}#7 implementer running · claude · agent a7/);
  assert.match(st.stdout, /Runs needing attention:\n {2}i8 {2}#8 implementer no_report/);
  assert.match(st.stdout, /Paused:\n {2}codex: rate limited until/);
  assert.doesNotMatch(st.stdout, /#3 implementer|No watch|Ledger healed|\[apm\] You orchestrate/);
  assert.match(st.stdout, /Open decisions:\n {2}Decision d-1: planner for #3 failed again\./);
  assert.doesNotMatch(st.calls, /issues\?state=open/);
  assert.doesNotMatch(st.calls, /pr list/);
  const js = JSON.parse(run("status", "--fast", "--json").stdout);
  assert.deepEqual(js.runs.map((r) => r.run), ["i7"]);
  assert.deepEqual(js.attention.map((r) => r.run), ["i8"]);
  assert.match(js.paused.providers.codex, /rate limited/);
  assert.equal(js.decisions[0].id, "d-1");
  // A stale snapshot is ignored: GitHub is listed again.
  writeSnapshot(dir, { v: 1, repo: slug, at: new Date(Date.now() - 10 * 60_000).toISOString(), defaultBranch: "main", issues: [], prs: [] });
  assert.match(run("status", "--fast").calls, /issues\?state=open/);
});

test("cli: without an active local profile, commands say to run apm-flow migrate", (t) => {
  const { store, run } = scratch(t);
  fs.rmSync(store.activeFile);
  const r = run("status", "--fast");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no active local profile for this repository: run apm-flow migrate/);
  assert.match(run("admit", "--role", "implementer", "--issue", "1").stderr, /apm-flow migrate/);
});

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
