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
import { appendEvent } from "../workflow/lib/engine/store.mjs";
import { readOnlyState } from "../workflow/lib/engine/state/files.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { formatEngineStatus, formatQueuedJob, formatStatusSections, normalizeQueued, runEngineActionCli } from "../workflow/lib/engine/cli.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { stateDirFrom } from "./state-dir-helper.mjs";

// A scratch repository, its own state directory and a gh stub that records calls and answers `[]`.
function scratch(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-bin-"));
  t.after(() => [repo, state, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const log = path.join(bin, "calls.txt");
  // `gh api user` answers STUB_GH_LOGIN (fails when it is unset: not signed in); anything else answers `[]`.
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nif [ "$1 $2" = "api user" ]; then\n  [ -n "$STUB_GH_LOGIN" ] && echo "$STUB_GH_LOGIN" && exit 0\n  exit 1\nfi\necho '[]'\n`, { mode: 0o755 });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github"));
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), template.replace("[octocat]", "[alice]"));
  const env = { ...process.env, XDG_STATE_HOME: state, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const store = useLocalProfile(repo, { env });
  // A person at a terminal: no agent-session marker (npm test may itself run inside one), gh signed in as a maintainer.
  for (const k of ["PASEO_AGENT_ID", "APM_ROLE", "ANTIGRAVITY_AGENT", "CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "APM_IDENTITY"]) delete env[k];
  env.STUB_GH_LOGIN = "alice";
  const runWith = (args, input = "") => {
    fs.rmSync(log, { force: true });
    const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env, input });
    return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
  };
  const run = (...args) => runWith(args);
  const dir = stateDirFrom(run("state"));
  return { repo, dir, run, runWith, store, slug: `local/${path.basename(repo)}`, env };
}

test("cli: stats reads legacy delivery and permission events without changing state", (t) => {
  const { dir, run } = scratch(t);
  fs.rmdirSync(path.join(dir, "logs"));
  fs.rmSync(path.join(dir, "events"), { recursive: true, force: true });
  const at = new Date(Date.now() - 60_000).toISOString();
  const legacy = [
    { at, kind: "permission", role: "implementer", request: "req1", decision: "pending", run: "r1" },
    { at, kind: "merged", pr: 10 },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n";
  const file = path.join(dir, "events.jsonl");
  fs.writeFileSync(file, legacy);
  const result = run("stats", "--json");
  assert.equal(result.status, 0, result.stderr);
  const stats = JSON.parse(result.stdout);
  assert.equal(stats.delivery.merged, 1);
  assert.equal(stats.asks[0].merged, 1);
  assert.equal(stats.asks[0].asks, 1);
  assert.equal(stats.permissions.total.requests, 1);
  assert.deepEqual(fs.readdirSync(dir), ["events.jsonl"]);
  assert.equal(fs.readFileSync(file, "utf8"), legacy);
});

test("cli: engine merge-queue reads the local record alone, changes nothing and calls no GitHub (#1301)", (t) => {
  const { dir, run } = scratch(t);
  // A repository whose engine never ran has no state folder: the read creates none (not even logs/).
  fs.rmSync(dir, { recursive: true, force: true });
  const none = run("engine", "merge-queue", "--json");
  assert.equal(none.status, 0, none.stderr);
  assert.equal(JSON.parse(none.stdout), null);
  assert.match(run("engine", "merge-queue").stdout, /no merge queue record/);
  assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const entry = (pr, position) => ({ pr, position, stage: pr === 5 ? "merging" : "next", why: "w", head: `h${pr}`, enqueuedAt: new Date(now - 1000).toISOString() });
  fs.writeFileSync(path.join(dir, "merge-queue.json"), JSON.stringify({ v: 2, at: new Date(now).toISOString(), snapshotAt: null, paused: null, prs: [entry(5, 1), entry(6, 2), entry(7, 3)], holds: [], recent: [], recentMerged: [{ pr: 5, issue: 1, title: null, sha: "a".repeat(40), at: new Date(now - 30_000).toISOString() }] }));
  // A merge in a legacy event log is not read: the view takes its merges from the record's `recentMerged` alone.
  const legacy = `${JSON.stringify({ at: new Date(now - 20_000).toISOString(), kind: "merged", pr: 9, issue: 3, sha: "c".repeat(40) })}\n`;
  fs.writeFileSync(path.join(dir, "events.jsonl"), legacy);
  const before = fs.readdirSync(dir).sort();
  const got = run("engine", "merge-queue", "--json");
  assert.equal(got.status, 0, got.stderr);
  const view = JSON.parse(got.stdout);
  assert.deepEqual(view.prs.map((e) => [e.pr, e.position]), [[6, 1], [7, 2]]);
  assert.deepEqual(view.merged.map((m) => m.pr), [5]);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.equal(fs.readFileSync(path.join(dir, "events.jsonl"), "utf8"), legacy);
  assert.equal(got.calls, "", "the queue read calls no GitHub");
  assert.equal(view.merged[0].sha, "a".repeat(40));
  assert.equal("recentMerged" in view, false);
  // A later event does not change the view either: only a new record does.
  appendEvent(dir, { kind: "merged", pr: 8, issue: 2, sha: "b".repeat(40) }, now - 10_000);
  assert.equal(run("engine", "rebuild-line").status, 0);
  assert.equal(readOnlyState(dir).projection, true);
  const projected = JSON.parse(run("engine", "merge-queue", "--json").stdout);
  assert.deepEqual(projected.merged.map((m) => [m.pr, m.sha]), [[5, "a".repeat(40)]]);
  // The status output keeps its own view of the same record.
  assert.deepEqual(JSON.parse(run("status", "--json").stdout).mergeQueue.prs.map((e) => e.pr), [6, 7]);
});

test("cli: engine panel --live reads the live set with no run history; engine runs --rows --attention lists attention rows (#1303)", (t) => {
  const { run } = scratch(t);
  const live = run("engine", "panel", "--live", "--json");
  assert.equal(live.status, 0, live.stderr);
  const p = JSON.parse(live.stdout);
  assert.equal(p.live, true);
  assert.deepEqual([p.runs, p.runsMore, p.runsCursor], [[], 0, null]);
  const full = run("engine", "panel", "--json");
  assert.equal(full.status, 0, full.stderr);
  assert.equal(JSON.parse(full.stdout).live, undefined);
  const attention = run("engine", "runs", "--rows", "--attention", "--json");
  assert.equal(attention.status, 0, attention.stderr);
  assert.deepEqual(JSON.parse(attention.stdout), { runs: [], more: 0, cursor: null, restarted: false });
  const restarted = run("engine", "runs", "--rows", "--before", "nope", "--json");
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(JSON.parse(restarted.stdout).restarted, true);
  // A lone --attention without --rows is a usage error, not the normal runs list.
  const lone = run("engine", "runs", "--attention", "--json");
  assert.equal(lone.status, 2, lone.stderr);
});

test("cli: admit prints the decision and exits 3 when refused; it writes nothing", (t) => {
  const { dir, run } = scratch(t);
  // A v1 PAUSED_DISPATCH is not read; the runtime layer's pause is.
  fs.writeFileSync(path.join(dir, "PAUSED_DISPATCH"), "maintainer paused");
  // A new implementer needs the issue's plan (the plan gate); a continuation of work in flight does not.
  const unplanned = run("admit", "--role", "implementer", "--issue", "12", "--json");
  assert.equal(unplanned.status, 3);
  assert.match(JSON.parse(unplanned.stdout).reasons.join("\n"), /^plan: /m);
  const ok = run("admit", "--role", "implementer", "--issue", "12", "--continue", "--dry-run");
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

test("cli: admit and status read the host start budget the engine host wrote; a person's start and a pause are apart from it", (t) => {
  const { dir, run } = scratch(t);
  const reason = "host: CPU 78% busy (limit 85%), one new start per 5 minutes";
  stateOf(dir).doc("host-load").set({ throttle: { at: new Date().toISOString(), cpuPercent: 78, limit: 85 }, starts: [Date.now()] });
  const engineJob = JSON.parse(run("admit", "--role", "planner", "--issue", "12", "--json").stdout);
  assert.ok(engineJob.reasons.includes(reason), "the engine's own start waits for the budget, as fill() would refuse it");
  const personStart = JSON.parse(run("admit", "--role", "planner", "--issue", "12", "--start", "--json").stdout);
  assert.equal(personStart.reasons.includes(reason), false, "--start checks a person's apm-flow start: no budget");
  const continued = JSON.parse(run("admit", "--role", "implementer", "--issue", "12", "--continue", "--json").stdout);
  assert.equal(continued.reasons.includes(reason), false, "work in flight is not new work");
  assert.equal(JSON.parse(run("status", "--fast", "--json").stdout).hostThrottle.left, 0);
  assert.match(run("status", "--fast").stdout, /host: CPU 78% busy \(limit 85%\), one new start per 5 minutes \(0 left\)/);
  assert.equal(run("pause", "--no-new", "--reason", "host: CPU 93% busy (limit 85%)", "--by", "alice").status, 0);
  assert.equal(JSON.parse(run("status", "--fast", "--json").stdout).hostThrottle, null, "a dispatch-wide pause holds all new work: no budget line");
  assert.doesNotMatch(run("status", "--fast").stdout, /one new start per 5 minutes/);
});

const stalled = (dir, key, question, extra = {}) => decisions.requestDecision(dir, {
  kind: "stalled", key, ref: { pr: 7 }, question,
  facts: { original: "codex/gpt-5", proposed: "the profile's choice when the run starts", quota: "codex available" },
  options: [{ id: "retry", label: "Run the verifier again", effect: "a fresh verifier run starts" }, { id: "hold", label: "Hold PR #7", effect: "a runtime hold" }],
  run: "r1", ...extra,
});

test("cli: decide answers an open decision once; decide list shows them with facts and effects", (t) => {
  const { dir, run } = scratch(t);
  assert.match(run("decide", "list").stdout, /no open decision requests/);
  stalled(dir, "stall:a", "PR #7 stalled: the verifier was lost twice.");
  const listed = run("decide", "list").stdout;
  assert.match(listed, /^Decision d-1 \(stalled, PR #7\): PR #7 stalled: the verifier was lost twice\. Facts: original model codex\/gpt-5; proposed model the profile's choice when the run starts; quota now: codex available\./);
  assert.match(listed, /retry \(Run the verifier again\): a fresh verifier run starts \| hold \(Hold PR #7\): a runtime hold/);
  const bad = run("decide", "d-1", "Q");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /offers retry, hold, not Q/);
  const r = run("decide", "--note", "try once more", "d-1", "RETRY");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^d-1: retry \(try once more\); the engine applies it on its next tick/);
  assert.equal(run("decide", "d-1", "hold").status, 2);
  assert.match(run("decide", "list", "--all").stdout, /d-1 answered: retry \(try once more\)/);
});

test("cli: history commands keep their JSON arrays; --range opts into the range envelope, the text names the range", (t) => {
  const { dir, run } = scratch(t);
  stalled(dir, "stall:a", "PR #7 stalled: the verifier was lost twice.");
  runs.createRun(dir, runs.newRun({ issue: 5, role: "implementer", run: "i5" }));
  runs.transition(dir, "i5", "starting");
  runs.transition(dir, "i5", "running", { backend: { kind: "paseo", agentId: "a5" } });
  runs.transition(dir, "i5", "ended");
  runs.transition(dir, "i5", "reported");
  runs.transition(dir, "i5", "published");
  runs.transition(dir, "i5", "recorded");
  const arr = JSON.parse(run("decide", "list", "--all", "--json").stdout);
  assert.ok(Array.isArray(arr));
  assert.equal(arr[0].id, "d-1");
  const env = JSON.parse(run("decide", "list", "--all", "--json", "--range").stdout);
  assert.equal(env.decisions[0].id, "d-1");
  assert.match(env.range.to, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(run("decide", "list", "--all").stdout, /\nhistory: \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\n?$/);
  const runsArr = JSON.parse(run("engine", "runs", "--all", "--json").stdout);
  assert.ok(Array.isArray(runsArr));
  assert.equal(runsArr[0].run, "i5");
  const runsEnv = JSON.parse(run("engine", "runs", "--all", "--json", "--range").stdout);
  assert.deepEqual(Object.keys(runsEnv), ["range", "runs"]);
  assert.equal(runsEnv.runs[0].run, "i5");
  assert.match(run("engine", "runs", "--all").stdout, /\nhistory: \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\n?$/);
});

test("cli: decide show prints one decision, open or answered; an unknown id fails (#442)", (t) => {
  const { dir, run } = scratch(t);
  stalled(dir, "stall:a", "PR #7 stalled: the verifier was lost twice.");
  assert.match(run("decide", "show", "d-1").stdout, /^Decision d-1 \(stalled, PR #7\)/);
  assert.equal(JSON.parse(run("decide", "show", "d-1", "--json").stdout).id, "d-1");
  run("decide", "--note", "again", "d-1", "retry");
  assert.match(run("decide", "show", "d-1").stdout, /d-1 answered: retry \(again\)/);
  const none = run("decide", "show", "d-9");
  assert.equal(none.status, 1);
  assert.match(none.stderr, /no decision d-9/);
});

test("cli: engine asks lists pending permission requests of the active runs (#442)", (t) => {
  const { dir, run } = scratch(t);
  assert.match(run("engine", "asks").stdout, /no pending permission requests/);
  runs.createRun(dir, runs.newRun({ issue: 5, role: "implementer", run: "i5" }));
  runs.transition(dir, "i5", "starting");
  runs.transition(dir, "i5", "running", { backend: { kind: "paseo", agentId: "a5" }, permissions: { p1: "pending" }, asks: { p1: { subject: "node -e x", rule: "rule:inline-script", pattern: null, at: "2026-12-11T10:00:00.000Z" } } });
  const asks = JSON.parse(run("engine", "asks", "--json").stdout);
  assert.deepEqual(asks.map((a) => [a.run, a.request, a.role, a.subject]), [["i5", "p1", "implementer", "node -e x"]]);
  assert.match(run("engine", "asks").stdout, /^i5 p1 implementer · node -e x · rule rule:inline-script · since 2026-12-11/);
});

test("cli: decide recommend stores the supervisor's recommendation; a newer decision supersedes the older one", (t) => {
  const { dir, run } = scratch(t);
  stalled(dir, "stall:a", "PR #7 stalled once.");
  const r = run("decide", "recommend", "d-1", "hold", "--why", "CI is down today");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^d-1: recommended hold; answer it with apm-flow decide/);
  assert.equal(run("decide", "recommend", "d-1", "hold").status, 2, "a recommendation needs --why");
  assert.equal(run("decide", "recommend", "d-1", "nope", "--why", "x").status, 2);
  assert.match(run("decide", "list").stdout, /The supervisor recommends hold: CI is down today\./);
  assert.equal(decisions.readDecision(dir, "d-1").status, "open", "a recommendation answers nothing");
  stalled(dir, "stall:b", "PR #7 stalled again.");
  const all = run("decide", "list", "--all").stdout;
  assert.match(all, /d-1 superseded by d-2/);
  assert.equal(decisions.openDecisions(dir).length, 1);
});

test("cli: decide from an agent session (PASEO_AGENT_ID) cannot answer a maintainer-only decision", (t) => {
  const { repo, dir, run, env } = scratch(t);
  const { decision } = decisions.requestDecision(dir, {
    kind: "implementer-handoff", key: "handoff:7", ref: { issue: 7 }, question: "#7 is pinned to codex, and codex is gone.", maintainerOnly: true,
    options: [{ id: "model-1", label: "Move #7 to claude", effect: "pinned to claude" }, { id: "wait", label: "Keep codex and wait", effect: "nothing changes" }],
  });
  assert.equal(decision.maintainerOnly, true);
  // The wiring under test: bin/apm-flow.mjs computes fromAgent from PASEO_AGENT_ID and refuses before decide().
  const agentEnv = { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" };
  const agent = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "decide", decision.id, "model-1"], { cwd: repo, encoding: "utf8", env: agentEnv });
  assert.equal(agent.status, 2, agent.stderr);
  assert.match(agent.stderr, /maintainer-only and cannot be answered by an agent/);
  assert.equal(decisions.readDecision(dir, decision.id).status, "open", "the refusal leaves the decision unanswered");
  // It may recommend instead; the recommendation shows in the brief.
  const rec = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "decide", "recommend", decision.id, "model-1", "--why", "codex is gone for good"], { cwd: repo, encoding: "utf8", env: agentEnv });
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
  const cli = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env: agentEnv });
  const answer = cli("decide", decision.id, "alias");
  assert.equal(answer.status, 2, answer.stderr);
  assert.match(answer.stderr, /maintainer-only and cannot be answered by an agent/);
  assert.equal(decisions.readDecision(dir, decision.id).status, "open");
  const rec = cli("decide", "recommend", decision.id, "alias", "--why", "the old callers keep working");
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(decisions.readDecision(dir, decision.id).recommendation.option, "alias");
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
  assert.match(run("engine", "runs", "--state", "lost,failed").stdout, /^v5 /);
  assert.match(run("engine", "runs", "--state", "running").stdout, /no runs/);
  // The panel prints compact JSON; --rows pages the runs the panel leaves out (a lost run is the panel's, not a page row).
  const panelOut = run("engine", "panel", "--json").stdout;
  assert.equal(panelOut.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(panelOut).runs.map((r) => r.run), ["v5"]);
  assert.deepEqual(JSON.parse(run("engine", "runs", "--all", "--since", "24h", "--limit", "50", "--json", "--rows").stdout), { runs: [], more: 0, cursor: null, restarted: false });
  assert.equal(JSON.parse(run("engine", "runs", "--json").stdout)[0].run, "v5", "without the new flags the output keeps its shape");
  // --rows reads every run, with or without --all: an ended run is a row and a valid cursor.
  runs.createRun(dir, runs.newRun({ issue: 6, role: "verifier", pr: 10, run: "v6" }));
  runs.transition(dir, "v6", "cancelled");
  assert.deepEqual(JSON.parse(run("engine", "runs", "--rows", "--json").stdout).runs.map((r) => r.run), ["v6"]);
  assert.equal(run("engine", "runs", "--rows", "--before", "v6").status, 0);
  assert.equal(run("engine", "runs", "--rows", "--limit", "x").status, 1);
  const badState = run("engine", "runs", "--state", "nope");
  assert.equal(badState.status, 1);
  assert.match(badState.stderr, /unknown run state nope; valid: queued, .*cancelled/);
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
  writeSnapshot(dir, { v: 1, repo: slug, at: new Date().toISOString(), defaultBranch: "main", issues: [{ number: 4, title: "Ready one", body: "", labels: [{ name: "Ready" }], items: [], complete: true }], prs: [] });
  runs.createRun(dir, runs.newRun({ issue: 8, role: "implementer", run: "i8" }));
  runs.transition(dir, "i8", "starting");
  runs.transition(dir, "i8", "running", { backend: { kind: "paseo", agentId: "a8" } });
  runs.transition(dir, "i8", "ended");
  runs.createRun(dir, runs.newRun({ issue: 7, role: "implementer", run: "i7", provider: "claude" }));
  runs.transition(dir, "i7", "starting");
  runs.transition(dir, "i7", "running", { backend: { kind: "paseo", agentId: "a7" } });
  assert.equal(run("pause", "--provider", "codex", "--for", "1h", "--reason", "rate limited", "--by", "alice").status, 0);
  runs.transition(dir, "i8", "no_report", { note: "no apm-report block" });
  decisions.requestDecision(dir, { kind: "stalled", key: "k", ref: { issue: 3 }, question: "planner for #3 failed again.", options: [{ id: "retry", label: "Run the planner again", effect: "a fresh run" }, { id: "hold", label: "Hold #3", effect: "a runtime hold" }] });
  const st = run("status", "--fast");
  // A stalled card is the supervisor's to answer: it is listed once, on the Decisions line, and does not make the exit code 1.
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /^Decisions {4}issue #3 d-1 \(stalled\): planner for #3 failed again\.$/m);
  assert.equal(st.stdout.match(/failed again/g).length, 1);
  assert.match(st.stdout, /Ready {8}1 \(next: issue #4 Ready one\)/);
  assert.match(st.stdout, /Snapshot {5}\d+s old/);
  assert.match(st.stdout, /Runs:\n {2}i7 {2}#7 implementer running · claude · agent a7/);
  assert.match(st.stdout, /Runs needing attention:\n {2}i8 {2}#8 implementer no_report/);
  assert.match(st.stdout, /Paused:\n {2}codex: rate limited until/);
  assert.doesNotMatch(st.stdout, /#3 implementer|No watch|Ledger healed|\[apm\] You orchestrate/);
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

test("cli: start from an agent session queues the job as the agent's own; --force and --model are refused", (t) => {
  const { repo, dir, env } = scratch(t);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  const agent = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "start", ...args], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  const r = agent("verifier", "30");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^queued verifier for PR #30/);
  const queue = JSON.parse(fs.readFileSync(path.join(dir, "queue.json"), "utf8")).jobs;
  assert.match(queue[0].job.cause, /^start:agent:paseo-ag@/, "the cause names the agent");
  assert.equal(agent("implementer", "12", "--pr", "30", "--force").status, 2);
  assert.equal(agent("implementer", "12", "--pr", "30", "--model", "x").status, 2);
});

test("cli: engine permission with invalid --answers closes the Paseo connection and ends as a usage error (exit 2) (#1631)", async () => {
  let closed = 0;
  const fail = (m) => { throw Object.assign(new Error(m), { exitCode: 2 }); };
  await assert.rejects(
    runEngineActionCli({
      sub: "permission", id: "supervisor", request: "q1", answer: "answer", dir: "/unused", root: "/unused", by: "alice",
      option: (name, d) => d, flag: () => false, fail, loadConfig: () => ({}), store: null,
      connect: async () => ({ api: {}, client: null, close: async () => { closed++; } }),
    }),
    (e) => e.exitCode === 2 && /requires --answers/.test(e.message),
  );
  assert.equal(closed, 1, "the connection is closed although the command refused");
});

test("cli: start from an agent session keeps an allowed --provider and refuses one the role does not allow (#1631)", (t) => {
  const { repo, dir, env } = scratch(t);
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date().toISOString(), defaultBranch: "main", issues: [], prs: [{ number: 30, headRefName: "agent/issue-12", labels: [] }] });
  const agent = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "start", ...args], { cwd: repo, encoding: "utf8", env: { ...env, PASEO_AGENT_ID: "paseo-agent-12345678" } });
  const ok = agent("implementer", "12", "--pr", "30", "--provider", "claude", "--json");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).job.provider, "claude", "the provider reaches the queued job");
  const bad = agent("implementer", "12", "--pr", "30", "--provider", "nope");
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /provider "nope" is not allowed for role implementer/);
});

test("cli: decide enforces option-level maintainerOnly and --on authorization, surfaces NOTE_REQUIRED, and shows rejection history (#699)", (t) => {
  const { dir, run, env } = scratch(t);
  env.STUB_GH_LOGIN = "localuser";
  const { decision: stall } = decisions.requestDecision(dir, {
    kind: "stalled", key: "stall:verifier:695@1", target: "pr-695", ref: { issue: 664, pr: 695 },
    question: "PR #695 stalled: verifier failed.",
    options: [
      { id: "retry", label: "Run the verifier again", effect: "starts a fresh verifier", maintainerOnly: true },
      { id: "hold", label: "Hold PR #695", effect: "holds PR #695", subscribable: true },
    ],
  });
  // gh signed in as a non-maintainer (maintainers: ["alice"]) is refused for option-level maintainerOnly and --on,
  // whatever --by claims.
  const badRetry = run("decide", stall.id, "retry", "--by", "alice");
  assert.equal(badRetry.status, 2, badRetry.stderr);
  assert.match(badRetry.stderr, /option retry of decision d-1 is maintainer-only: "localuser" is not in configured maintainers/);
  assert.equal(decisions.readDecision(dir, stall.id).status, "open");

  const badOn = run("decide", stall.id, "hold", "--on", "main-green", "--by", "alice");
  assert.equal(badOn.status, 2, badOn.stderr);
  assert.match(badOn.stderr, /--on releases the hold into a maintainer-only retry: "localuser" is not in configured maintainers/);
  assert.equal(decisions.readDecision(dir, stall.id).status, "open");

  // NOTE_REQUIRED surfaces cleanly with exit 2.
  const { decision: ask } = decisions.requestDecision(dir, {
    kind: "ask", key: "ask:r9", target: "issue-9", ref: { issue: 9, pr: null }, maintainerOnly: true,
    question: "Need input?",
    options: [
      { id: "reply", label: "Reply", needsNote: true, effect: "posts your note" },
      { id: "drop", label: "Give up", effect: "closes work" },
    ],
  });
  env.STUB_GH_LOGIN = "alice";
  const noNote = run("decide", ask.id, "reply");
  assert.equal(noNote.status, 2, noNote.stderr);
  assert.match(noNote.stderr, /needs the answer in --note/);
  assert.equal(decisions.readDecision(dir, ask.id).status, "open");

  // When an open decision has rejection history, decide list surfaces it.
  decisions.decide(dir, stall.id, "retry", { by: "localuser" });
  decisions.reopenDecision(dir, stall.id, "rejected-unauthorized", 2000);
  assert.match(run("decide", "list").stdout, /Last rejected: "retry" by localuser \(rejected-unauthorized\)\./);
});

test("cli: engine status and status surface queued job reasons and version drift in text and --json", (t) => {
  const { dir, run } = scratch(t);
  const now = Date.now();
  fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify({
    v: 1, host: "mac-mini", pid: 42, lastTick: new Date(now - 5000).toISOString(), durationMs: 12,
    error: null, runs: {}, snapshotAt: new Date(now - 5000).toISOString(), intervalSeconds: 30,
    cliVersion: "0.0.1-old", skillsDrift: ["agy: built for 0.7.1-ci.1, CLI is 0.0.1-old"],
  }));
  fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify({
    v: 1,
    jobs: [
      { at: new Date(now - 4000).toISOString(), job: { role: "implementer", phase: "implement", issue: 795, pr: null, attempt: 1 }, reasons: ["skills drift: agy: built for 0.7.1-ci.1, CLI is 0.0.1-old"], selfClearing: false },
      { at: new Date(now - 2000).toISOString(), job: { role: "verifier", phase: null, issue: null, pr: 800, attempt: 1 }, reasons: [], selfClearing: false },
    ],
  }));
  writeSnapshot(dir, { at: new Date(now - 5000).toISOString(), repo: "acme/widgets", issues: [], prs: [] });

  assert.equal(formatQueuedJob({ role: "verifier", pr: 800, reasons: [] }), "verifier PR #800: waiting for a tick");
  const engStatusText = formatEngineStatus(dir, [], now, { currentVersion: "0.7.1" });
  assert.match(engStatusText, /Version\s+running engine is 0\.0\.1-old, on-disk CLI is 0\.7\.1; skills drift: .*paseo plugin reload apm/);
  assert.match(engStatusText, /Queue\s+2 job\(s\) waiting to start/);
  assert.match(engStatusText, /implementer \(implement\) #795: skills drift:/);
  assert.match(engStatusText, /verifier PR #800: waiting for a tick/);

  const engJson = run("engine", "status", "--json");
  assert.equal(engJson.status, 0, engJson.stderr);
  const parsedEng = JSON.parse(engJson.stdout);
  assert.equal(parsedEng.queued.length, 2);
  assert.equal(parsedEng.queued[0].issue, 795);
  assert.deepEqual(parsedEng.queued[0].reasons, ["skills drift: agy: built for 0.7.1-ci.1, CLI is 0.0.1-old"]);

  const sections = formatStatusSections({ dir, live: [], attention: [], queued: normalizeQueued(JSON.parse(fs.readFileSync(path.join(dir, "queue.json"), "utf8")).jobs), pauses: [], stoppedRuns: [], held: [], promotions: [], currentVersion: "0.7.1" });
  assert.match(sections.driftText, /Engine version drift:/);
  assert.match(sections.driftText, /paseo plugin reload apm/);
  assert.match(sections.queuedText, /Queued:\n\s+implementer \(implement\) #795: skills drift:/);

  const statusJson = run("status", "--json", "--fast");
  assert.equal(statusJson.status, 0, statusJson.stderr);
  const parsedStatus = JSON.parse(statusJson.stdout);
  assert.equal(parsedStatus.queued.length, 2);
  assert.equal(parsedStatus.queued[1].pr, 800);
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
    const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "decide", d.id, "model-1", "--by", "alice"], { cwd: repo, encoding: "utf8", env: { ...env, ...marker } });
    assert.equal(r.status, 2, `${JSON.stringify(marker)}: ${r.stderr}`);
    assert.match(r.stderr, marker.APM_ROLE ? /not by a session with role implementer/ : /cannot be answered by an agent/);
  }
  assert.equal(decisions.readDecision(dir, d.id).status, "open");
  // A signed-out or stranger gh with an unreadable config is not let through: nobody is a maintainer then.
  fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), "maintainers: [\n");
  for (const login of ["", "mallory"]) {
    env.STUB_GH_LOGIN = login;
    const r = run("decide", d.id, "model-1");
    assert.equal(r.status, 2, `${login}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /maintainer-only: the configured maintainers could not be read/);
    assert.equal(decisions.readDecision(dir, d.id).status, "open");
  }
});

test("cli: engine quiesce writes the marker, --wait returns when no tick holds the lease, --off removes it", (t) => {
  const { run } = scratch(t);
  const on = run("engine", "quiesce", "--for", "5m", "--reason", "hot-update", "--wait");
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /quiesced until .* \(hot-update\)\nno tick is running/);
  assert.match(run("engine", "status").stdout, /Quiesced {5}until .*hot-update/);
  const tick = run("engine", "tick", "--no-refresh");
  assert.match(tick.stdout, /tick skipped: the engine is quiesced/);
  assert.equal(tick.status, 0);
  assert.match(run("engine", "quiesce", "--off").stdout, /quiesce marker removed/);
  assert.match(run("engine", "quiesce", "--off").stdout, /no quiesce marker/);
  assert.doesNotMatch(run("engine", "status").stdout, /Quiesced/);
  assert.notEqual(run("engine", "quiesce", "--for", "soon").status, 0);
});

test("cli: engine quiesce --wait exits non-zero and removes the marker when a tick holds the lease past --timeout", (t) => {
  const { dir, run } = scratch(t);
  fs.writeFileSync(path.join(dir, "engine.lease"), `${JSON.stringify({ v: 1, host: "other", pid: 1, at: new Date().toISOString(), token: "other:1:1" })}\n`);
  const r = run("engine", "quiesce", "--wait", "--timeout", "1s");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /still held an engine lease/);
  assert.match(run("engine", "quiesce", "--off").stdout, /no quiesce marker/);
});
