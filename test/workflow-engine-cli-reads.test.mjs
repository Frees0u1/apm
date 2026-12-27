import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { appendEvent } from "../workflow/lib/engine/store.mjs";
import { buildAskRecord, permissionSignalText } from "../workflow/lib/engine/permissions.mjs";
import { readOnlyState } from "../workflow/lib/engine/state/files.mjs";
import { formatEngineStatus, formatQueuedJob, formatStatusSections, normalizeQueued } from "../workflow/lib/engine/cli.mjs";
import { engineView, printedStateDir, readOut, scratch, stalled } from "./engine-cli-helper.mjs";

// Most reads here call the library entry of the command inside the test process (engineView); a few keep a real start of
// bin/apm-flow.mjs for what only the CLI does: the exit code, the flag parsing and the calls to GitHub.

test("cli: the state folder of a scratch repository is the one apm-flow state prints", (t) => {
  const { dir, run } = scratch(t);
  assert.equal(printedStateDir(run("state")), dir);
});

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
  assert.equal(none.calls, "", "the queue read calls no GitHub");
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
  const view = JSON.parse(readOut("merge-queue", dir, { flags: ["--json"] }));
  const viaCli = run("engine", "merge-queue", "--json");
  assert.equal(viaCli.status, 0, viaCli.stderr);
  assert.deepEqual(JSON.parse(viaCli.stdout), view, "the CLI prints the view the library returns");
  assert.equal(viaCli.calls, "", "the queue read calls no GitHub");
  assert.deepEqual(view.prs.map((e) => [e.pr, e.position]), [[6, 1], [7, 2]]);
  assert.deepEqual(view.merged.map((m) => m.pr), [5]);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  assert.equal(fs.readFileSync(path.join(dir, "events.jsonl"), "utf8"), legacy);
  assert.equal(view.merged[0].sha, "a".repeat(40));
  assert.equal("recentMerged" in view, false);
  // A later event does not change the view either: only a new record does.
  appendEvent(dir, { kind: "merged", pr: 8, issue: 2, sha: "b".repeat(40) }, now - 10_000);
  assert.match(readOut("rebuild-line", dir), /Rebuilt line\/activity\.json/);
  assert.equal(readOnlyState(dir).projection, true);
  const projected = JSON.parse(readOut("merge-queue", dir, { flags: ["--json"] }));
  assert.deepEqual(projected.merged.map((m) => [m.pr, m.sha]), [[5, "a".repeat(40)]]);
  // The status output keeps its own view of the same record.
  assert.deepEqual(JSON.parse(run("status", "--json").stdout).mergeQueue.prs.map((e) => e.pr), [6, 7]);
});

test("cli: engine panel --live reads the live set with no run history; engine runs --rows --attention lists attention rows (#1303)", (t) => {
  const { dir, run } = scratch(t);
  const live = run("engine", "panel", "--live", "--json");
  assert.equal(live.status, 0, live.stderr);
  const p = JSON.parse(live.stdout);
  assert.equal(p.live, true);
  assert.deepEqual([p.runs, p.runsMore, p.runsCursor], [[], 0, null]);
  const full = run("engine", "panel", "--json");
  assert.equal(full.status, 0, full.stderr);
  assert.equal(JSON.parse(full.stdout).live, undefined);
  // The flag parsing of --rows --attention is the CLI's: one real start with the same arguments.
  const attentionCli = run("engine", "runs", "--rows", "--attention", "--json");
  assert.equal(attentionCli.status, 0, attentionCli.stderr);
  assert.deepEqual(JSON.parse(attentionCli.stdout), { runs: [], more: 0, cursor: null, restarted: false });
  const rows = (options = {}, flags = []) => JSON.parse(readOut("runs", dir, { flags: ["--rows", "--json", ...flags], options }));
  assert.deepEqual(rows({}, ["--attention"]), { runs: [], more: 0, cursor: null, restarted: false });
  assert.equal(rows({ "--before": "nope" }).restarted, true);
  // A lone --attention without --rows is a usage error (exit 2), not the normal runs list.
  assert.throws(() => engineView("runs", dir, { flags: ["--attention", "--json"] }), (e) => e.usage === true);
  assert.equal(run("engine", "runs", "--attention", "--json").status, 2);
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
  const runsArr = JSON.parse(readOut("runs", dir, { flags: ["--all", "--json"] }));
  assert.ok(Array.isArray(runsArr));
  assert.equal(runsArr[0].run, "i5");
  const runsEnv = JSON.parse(readOut("runs", dir, { flags: ["--all", "--json", "--range"] }));
  assert.deepEqual(Object.keys(runsEnv), ["range", "runs"]);
  assert.equal(runsEnv.runs[0].run, "i5");
  assert.match(readOut("runs", dir, { flags: ["--all"] }), /\nhistory: \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\n?$/);
});

test("cli: engine asks lists pending permission requests of the active runs (#442)", (t) => {
  const { dir } = scratch(t);
  assert.match(readOut("asks", dir), /no pending permission requests/);
  runs.createRun(dir, runs.newRun({ issue: 5, role: "implementer", run: "i5" }));
  runs.transition(dir, "i5", "starting");
  runs.transition(dir, "i5", "running", { backend: { kind: "paseo", agentId: "a5" }, permissions: { p1: "pending" }, asks: { p1: { subject: "node -e x", rule: "rule:inline-script", pattern: null, at: "2026-12-11T10:00:00.000Z" } } });
  const asks = JSON.parse(readOut("asks", dir, { flags: ["--json"] }));
  assert.deepEqual(asks.map((a) => [a.run, a.request, a.role, a.subject]), [["i5", "p1", "implementer", "node -e x"]]);
  assert.match(readOut("asks", dir), /^i5 p1 implementer · node -e x · rule rule:inline-script · since 2026-12-11/);
});

test("#2218: engine asks gives held and heldWhy on every row, and the held signal does not offer approval", (t) => {
  const { dir } = scratch(t);
  runs.createRun(dir, runs.newRun({ issue: 5, role: "implementer", run: "i5" }));
  runs.transition(dir, "i5", "starting");
  const at = "2026-12-11T10:00:00.000Z";
  const asks = {
    p1: { subject: "node x.mjs", rule: "needs:net", pattern: null, at },
    p2: { subject: "for k in $(ls); do :; done", rule: "needs:x", pattern: null, at, held: "unreadable", heldWhy: "a for loop over a command substitution" },
    p3: { subject: "touch /elsewhere", rule: "needs:x", pattern: null, at, held: "escapes-worktree" },
  };
  runs.transition(dir, "i5", "running", { backend: { kind: "paseo", agentId: "a5" }, permissions: { p1: "pending", p2: "pending", p3: "pending" }, asks });
  const rows = JSON.parse(readOut("asks", dir, { flags: ["--json"] }));
  const by = Object.fromEntries(rows.map((a) => [a.request, [a.held, a.heldWhy]]));
  assert.deepEqual(by, { p1: [null, null], p2: ["unreadable", "a for loop over a command substitution"], p3: ["escapes-worktree", null] });
  const text = readOut("asks", dir);
  assert.match(text, /i5 p2 implementer .* · held unreadable: a for loop over a command substitution/);
  assert.match(text, /i5 p3 implementer .* · held escapes-worktree$/m);
  assert.doesNotMatch(text.split("\n").find((l) => l.includes(" p1 ")), /held/);
});

test("#2218: buildAskRecord keeps heldWhy; the held signal says only the maintainer can allow, a wait that is not held keeps its text", () => {
  const q = { id: "p", name: "Bash", input: { command: "x" } };
  const held = { subject: "x", rule: "needs:x", held: "unreadable", heldWhy: "a heredoc" };
  const rec = buildAskRecord(q, held, "claude", Date.now());
  assert.equal(rec.held, "unreadable");
  assert.equal(rec.heldWhy, "a heredoc");
  assert.equal("heldWhy" in buildAskRecord(q, { ...held, heldWhy: undefined }, "claude", Date.now()), false);
  const text = permissionSignalText("the implementer", q, held);
  assert.match(text, /held \(unreadable: a heredoc\): only the maintainer can allow/);
  assert.doesNotMatch(text, /approve once or always/);
  assert.equal(permissionSignalText("the implementer", q, { subject: "x", rule: "needs:x" }), "the implementer asks to run `x` (needs:x); approve once or always");
});

test("cli: engine status, runs, signals and ack read the registry; engine tick without refresh writes engine.json", (t) => {
  const { dir, run } = scratch(t);
  assert.match(readOut("status", dir), /Engine {7}no tick yet/);
  runs.createRun(dir, runs.newRun({ issue: 5, role: "verifier", pr: 9, run: "v5", provider: "codex" }));
  runs.transition(dir, "v5", "starting");
  runs.transition(dir, "v5", "running", { backend: { kind: "paseo", agentId: "abcdef123456" } });
  runs.transition(dir, "v5", "lost", { note: "backend gone, no end event" });
  signals.enqueue(dir, { key: "run:v5:lost", kind: "run", text: "#5 verifier lost" });
  const listed = readOut("runs", dir);
  assert.match(listed, /^v5 {2}#5 PR #9 verifier lost · codex · agent abcdef12 · attempt 1 · .* · backend gone/);
  assert.match(readOut("runs", dir, { options: { "--state": "lost,failed" } }), /^v5 /);
  assert.match(readOut("runs", dir, { options: { "--state": "running" } }), /no runs/);
  // The panel prints compact JSON; --rows pages the runs the panel leaves out (a lost run is the panel's, not a page row).
  const panelOut = run("engine", "panel", "--json").stdout;
  assert.equal(panelOut.trim().split("\n").length, 1);
  assert.deepEqual(JSON.parse(panelOut).runs.map((r) => r.run), ["v5"]);
  const page = (options, flags = []) => JSON.parse(readOut("runs", dir, { flags: ["--json", "--rows", ...flags], options }));
  assert.deepEqual(page({ "--since": "24h", "--limit": "50" }, ["--all"]), { runs: [], more: 0, cursor: null, restarted: false });
  assert.equal(JSON.parse(readOut("runs", dir, { flags: ["--json"] }))[0].run, "v5", "without the new flags the output keeps its shape");
  // --rows reads every run, with or without --all: an ended run is a row and a valid cursor.
  runs.createRun(dir, runs.newRun({ issue: 6, role: "verifier", pr: 10, run: "v6" }));
  runs.transition(dir, "v6", "cancelled");
  assert.deepEqual(page({}).runs.map((r) => r.run), ["v6"]);
  assert.doesNotThrow(() => engineView("runs", dir, { flags: ["--rows"], options: { "--before": "v6" } }));
  // An error that is no usage error exits 1: the in-process reads say so with !e.usage, and one real start each checks the exit code
  // and that the value-taking options reach the handler through the flag table of the CLI.
  assert.throws(() => engineView("runs", dir, { flags: ["--rows"], options: { "--limit": "x" } }), (e) => /not a positive integer/.test(e.message) && !e.usage);
  assert.throws(() => engineView("runs", dir, { options: { "--state": "nope" } }), (e) => /unknown run state nope; valid: queued, .*cancelled/.test(e.message) && !e.usage);
  assert.match(run("engine", "runs", "--state", "running").stdout, /no runs/);
  assert.match(run("engine", "runs", "--state", "lost,failed").stdout, /^v5 /);
  assert.match(run("engine", "runs", "--rows", "--before", "v6", "--since", "24h", "--json").stdout, /"runs"/);
  assert.equal(run("engine", "runs", "--rows", "--limit", "x").status, 1);
  const badState = run("engine", "runs", "--state", "nope");
  assert.equal(badState.status, 1);
  assert.match(badState.stderr, /unknown run state nope; valid: queued, .*cancelled/);
  assert.match(readOut("signals", dir), /^run:v5:lost {2}#5 verifier lost/);
  // The exit codes of ack and tick are the CLI's: these keep their real starts.
  assert.match(run("engine", "ack", "run:v5:lost", "--by", "alice").stdout, /acked run:v5:lost/);
  assert.equal(run("engine", "ack", "nope:x").status, 1);
  assert.match(readOut("signals", dir), /no pending signals/);
  const tk = run("engine", "tick", "--no-refresh");
  assert.equal(tk.status, 0, tk.stderr);
  assert.match(tk.stdout, /^tick \d+ ms · snapshot none/);
  assert.equal(tk.calls, "");
  const st = readOut("status", dir);
  assert.match(st, /Engine {7}last tick \d+s ago/);
  assert.match(st, /Runs {9}1 lost/);
  // The lost run was routed by the tick: retried (budget 1), so it no longer needs attention.
  assert.equal(JSON.parse(readOut("status", dir, { flags: ["--json"] })).attention.length, 0);
});

test("cli: engine status and status surface queued job reasons and version drift in text and --json", (t) => {
  const { dir, run } = scratch(t);
  const now = Date.now();
  fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify({
    v: 1, host: "mac-mini", pid: 42, lastTick: new Date(now - 5000).toISOString(), durationMs: 12,
    error: null, runs: {}, snapshotAt: new Date(now - 5000).toISOString(), intervalSeconds: 30,
    cliVersion: "9.0.1-new", skillsDrift: ["agy: built for 0.7.1-ci.1, CLI is 9.0.1-new"],
  }));
  fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify({
    v: 1,
    jobs: [
      { at: new Date(now - 4000).toISOString(), job: { role: "implementer", phase: "implement", issue: 795, pr: null, attempt: 1 }, reasons: ["skills drift: agy: built for 0.7.1-ci.1, CLI is 9.0.1-new"], selfClearing: false },
      { at: new Date(now - 2000).toISOString(), job: { role: "verifier", phase: null, issue: null, pr: 800, attempt: 1 }, reasons: [], selfClearing: false },
    ],
  }));
  writeSnapshot(dir, { at: new Date(now - 5000).toISOString(), repo: "acme/widgets", issues: [], prs: [] });

  assert.equal(formatQueuedJob({ role: "verifier", pr: 800, reasons: [] }), "verifier PR #800: waiting for a tick");
  const engStatusText = formatEngineStatus(dir, [], now, { currentVersion: "0.7.1" });
  assert.match(engStatusText, /Version\s+running engine is 9\.0\.1-new, on-disk CLI is 0\.7\.1; skills drift: .*paseo plugin reload apm/);
  assert.match(engStatusText, /Queue\s+2 job\(s\) waiting to start/);
  assert.match(engStatusText, /implementer \(implement\) #795: skills drift:/);
  assert.match(engStatusText, /verifier PR #800: waiting for a tick/);

  const parsedEng = JSON.parse(readOut("status", dir, { flags: ["--json"] }));
  assert.equal(parsedEng.queued.length, 2);
  assert.equal(parsedEng.queued[0].issue, 795);
  assert.deepEqual(parsedEng.queued[0].reasons, ["skills drift: agy: built for 0.7.1-ci.1, CLI is 9.0.1-new"]);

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

test("cli: engine quiesce writes the marker, --wait returns when no tick holds the lease, --off removes it", (t) => {
  const { dir, run } = scratch(t);
  const on = readOut("quiesce", dir, { flags: ["--wait"], options: { "--for": "5m", "--reason": "hot-update" } });
  assert.match(on, /quiesced until .* \(hot-update\)\nno tick is running/);
  assert.match(readOut("status", dir), /Quiesced {5}until .*hot-update/);
  // A tick and a bad --for are the CLI's: these keep their real starts.
  const tick = run("engine", "tick", "--no-refresh");
  assert.match(tick.stdout, /tick skipped: the engine is quiesced/);
  assert.equal(tick.status, 0);
  // --off and --reason reach the handler through the flag table of the CLI: one real start each.
  assert.match(run("engine", "quiesce", "--off").stdout, /quiesce marker removed/);
  assert.match(readOut("quiesce", dir, { flags: ["--off"] }), /no quiesce marker/);
  const reasoned = run("engine", "quiesce", "--for", "5m", "--reason", "hot-update");
  assert.equal(reasoned.status, 0, reasoned.stderr);
  assert.match(reasoned.stdout, /quiesced until .* \(hot-update\)/);
  assert.match(run("engine", "quiesce", "--off").stdout, /quiesce marker removed/);
  assert.doesNotMatch(readOut("status", dir), /Quiesced/);
  assert.notEqual(run("engine", "quiesce", "--for", "soon").status, 0);
  assert.throws(() => engineView("quiesce", dir, { options: { "--for": "soon" } }), (e) => e.usage === true);
});

test("cli: engine quiesce --wait exits non-zero and removes the marker when a tick holds the lease past --timeout", (t) => {
  const { dir, run } = scratch(t);
  fs.writeFileSync(path.join(dir, "engine.lease"), `${JSON.stringify({ v: 1, host: "other", pid: 1, at: new Date().toISOString(), token: "other:1:1" })}\n`);
  const r = run("engine", "quiesce", "--wait", "--timeout", "1s");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /still held an engine lease/);
  assert.match(readOut("quiesce", dir, { flags: ["--off"] }), /no quiesce marker/);
});
