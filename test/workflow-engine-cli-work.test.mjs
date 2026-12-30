import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { scratch } from "./engine-cli-helper.mjs";
import { run as runCli } from "../bin/cli.mjs";

// admit and status keep their real starts: the exit codes, the refusals and the calls to GitHub are those of
// bin/apm-flow.mjs and its handlers. The start tests are in workflow-engine-cli-start.test.mjs.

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
  fs.rmSync(path.join(store.env.APM_CONFIG_HOME, "settings.yml"));
  const r = run("status", "--fast");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no active local profile for this repository: run apm-flow migrate/);
  assert.match(run("admit", "--role", "implementer", "--issue", "1").stderr, /apm-flow migrate/);
});

test("cli: status reports live, suspended, unrouted attention, waiting runs, and open decisions without reading unindexed run history or reading decisions twice (#2448)", async (t) => {
  const { repo, dir, slug, env } = scratch(t);
  const NOW = Date.now();
  const OLD = Date.parse("2026-11-01T10:00:00Z");
  const UNINDEXED = Date.parse("2026-10-20T10:00:00Z");
  const handle = { kind: "paseo", agentId: "agent-1" };

  writeSnapshot(dir, {
    v: 1,
    repo: slug,
    at: new Date(NOW).toISOString(),
    defaultBranch: "main",
    issues: [{ number: 4, title: "Ready one", body: "", labels: [{ name: "Ready" }], items: [], complete: true }],
    prs: [],
  });

  // Live running run.
  runs.createRun(dir, runs.newRun({ issue: 11, role: "implementer", run: "r-live", provider: "claude" }, NOW), NOW);
  runs.transition(dir, "r-live", "starting", {}, NOW + 1);
  runs.transition(dir, "r-live", "running", { backend: handle }, NOW + 2);

  // Suspended run from an earlier day.
  runs.createRun(dir, runs.newRun({ issue: 12, role: "implementer", run: "r-susp", provider: "codex" }, OLD), OLD);
  runs.transition(dir, "r-susp", "starting", {}, OLD + 1);
  runs.transition(dir, "r-susp", "suspended", {}, OLD + 2);

  // Waiting-state run from an earlier day.
  runs.createRun(dir, runs.newRun({ issue: 13, role: "implementer", run: "r-wait", provider: "claude" }, OLD), OLD);
  runs.transition(dir, "r-wait", "starting", {}, OLD + 1);
  runs.transition(dir, "r-wait", "waiting", { backend: handle }, OLD + 2);

  // Unrouted terminal attention runs from an earlier day.
  runs.createRun(dir, runs.newRun({ issue: 14, role: "implementer", run: "r-lost" }, OLD), OLD);
  runs.transition(dir, "r-lost", "starting", {}, OLD + 1);
  runs.transition(dir, "r-lost", "lost", { note: "backend gone" }, OLD + 2);

  runs.createRun(dir, runs.newRun({ issue: 15, role: "implementer", run: "r-norep" }, OLD), OLD);
  runs.transition(dir, "r-norep", "starting", {}, OLD + 1);
  runs.transition(dir, "r-norep", "ended", {}, OLD + 2);
  runs.transition(dir, "r-norep", "no_report", { note: "missing block" }, OLD + 3);

  runs.createRun(dir, runs.newRun({ issue: 16, role: "implementer", run: "r-fail" }, OLD), OLD);
  runs.transition(dir, "r-fail", "starting", {}, OLD + 1);
  runs.transition(dir, "r-fail", "failed", { note: "start error" }, OLD + 2);

  // Waiting planner, reviewer, and verifier runs (routed terminal runs with wait).
  for (const [id, role, issueNo, prNo] of [
    ["r-plan-w", "planner", 21, null],
    ["r-rev-w", "reviewer", 22, 122],
    ["r-ver-w", "verifier", 23, 123],
  ]) {
    runs.createRun(dir, runs.newRun({ issue: issueNo, pr: prNo, role, run: id }, OLD), OLD);
    runs.transition(dir, id, "starting", {}, OLD + 1);
    runs.transition(dir, id, "ended", {}, OLD + 2);
    runs.transition(dir, id, "reported", {}, OLD + 3);
    runs.transition(dir, id, "recorded", { routed: true, wait: { signal: "main-green", target: null, since: new Date(OLD + 3).toISOString(), by: role, why: "main red" } }, OLD + 4);
  }

  // Unindexed routed terminal run and archive file that status must not open.
  runs.createRun(dir, runs.newRun({ issue: 98, role: "implementer", run: "r-old-done" }, UNINDEXED), UNINDEXED);
  runs.transition(dir, "r-old-done", "starting", {}, UNINDEXED + 1);
  runs.transition(dir, "r-old-done", "ended", {}, UNINDEXED + 2);
  runs.transition(dir, "r-old-done", "reported", {}, UNINDEXED + 3);
  runs.transition(dir, "r-old-done", "recorded", { routed: true }, UNINDEXED + 4);

  const archiveDir = path.join(dir, "runs", "archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  fs.writeFileSync(path.join(archiveDir, "2026-10-01.json"), JSON.stringify({
    v: 1,
    day: "2026-10-01",
    runs: { "r-arch": { ...runs.newRun({ issue: 99, role: "implementer", run: "r-arch" }, Date.parse("2026-10-01T10:00:00Z")), state: "recorded", routed: true } },
  }));

  // Two open decisions in decisions/.
  decisions.requestDecision(dir, { kind: "stalled", key: "k1", ref: { issue: 31 }, question: "planner for #31 stalled.", options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }] });
  decisions.requestDecision(dir, { kind: "stalled", key: "k2", ref: { issue: 32 }, question: "verifier for #32 stalled.", options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }] });

  const invoke = async (argv) => {
    let out = "";
    let err = "";
    const code = await runCli({
      argv,
      env,
      cwd: repo,
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    });
    return { code, out, err };
  };

  const readCounts = new Map();
  const touchedPaths = [];
  const origRead = fs.readFileSync;
  const origReaddir = fs.readdirSync;
  t.mock.method(fs, "readFileSync", (p, ...rest) => {
    const s = String(p);
    touchedPaths.push(s);
    readCounts.set(s, (readCounts.get(s) ?? 0) + 1);
    return origRead.call(fs, p, ...rest);
  });
  t.mock.method(fs, "readdirSync", (p, ...rest) => {
    touchedPaths.push(String(p));
    return origReaddir.call(fs, p, ...rest);
  });

  const jsonRes = await invoke(["status", "--fast", "--json"]);
  assert.equal(jsonRes.code, 0, jsonRes.err);
  const js = JSON.parse(jsonRes.out);
  assert.deepEqual(js.runs.map((r) => r.run).sort(), ["r-live", "r-susp", "r-wait"]);
  assert.deepEqual(js.attention.map((r) => r.run).sort(), ["r-fail", "r-lost", "r-norep", "r-wait"]);
  assert.deepEqual(js.waitingOn.map((w) => [w.role, w.issue, w.pr]).sort(), [["planner", 21, null], ["reviewer", 22, 122], ["verifier", 23, 123]]);
  assert.deepEqual(js.decisions.map((d) => d.id).sort(), ["d-1", "d-2"]);

  // Zero reads of unindexed day folders or runs/archive/*.json.
  assert.equal(touchedPaths.some((p) => p.includes("2026-10-20") || p.includes(`${path.sep}archive`)), false, `unexpected run history reads: ${touchedPaths.join(", ")}`);

  // Each file in decisions/ is read only once.
  const decisionsPrefix = `${path.join(dir, "decisions")}${path.sep}`;
  const decisionReads = [...readCounts.entries()].filter(([p]) => p.startsWith(decisionsPrefix));
  assert.equal(decisionReads.length, 2, `expected 2 decision files read, got: ${JSON.stringify(decisionReads)}`);
  for (const [file, count] of decisionReads) assert.equal(count, 1, `decision file ${file} read ${count} times`);

  // Text output also includes the waiting roles, runs, attention runs, and decisions.
  const textRes = await invoke(["status", "--fast"]);
  assert.equal(textRes.code, 0, textRes.err);
  assert.match(textRes.out, /r-live/);
  assert.match(textRes.out, /r-susp/);
  assert.match(textRes.out, /r-lost/);
  assert.match(textRes.out, /r-norep/);
  assert.match(textRes.out, /r-fail/);
  assert.match(textRes.out, /planner of issue #21/);
  assert.match(textRes.out, /reviewer of PR #122/);
  assert.match(textRes.out, /verifier of PR #123/);
  assert.match(textRes.out, /d-1/);
  assert.match(textRes.out, /d-2/);
});
