import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { claudeDirs, claudeRuns, claudeSlug, classify, codexRun, collect, costOf, group, formatPermissionStats, issueFromDir, parseSince, permissionStats as permStats, priceFor, readClaude, registryOf } from "../workflow/lib/stats.mjs";

const user = (t, text, extra = {}) => ({ type: "user", timestamp: t, message: { role: "user", content: text }, ...extra });
const toolResult = (t) => ({ type: "user", timestamp: t, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] } });
const usage = (o = {}) => ({ input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 50 }, ...o });
const assistant = (t, id, model = "claude-opus-5-5", content = [{ type: "text", text: "." }]) => ({ type: "assistant", timestamp: t, message: { id, model, role: "assistant", content, usage: usage() } });

test("stats: prices come from the built-in list, then stats.prices, by exact id, date suffix or prefix", () => {
  assert.equal(priceFor("claude-opus-5-5").input, 4);
  assert.equal(priceFor("claude-opus-5-5").cacheRead, 0.2);
  assert.equal(priceFor("claude-haiku-4-5-20251001").input, 1);
  assert.equal(priceFor("claude-opus-4-8").cacheWrite, 6.25); // 1.25x input when not listed
  assert.equal(priceFor("claude-opus-4-8").cacheWrite1h, 10); // 2x input
  assert.equal(priceFor("gpt-6.1-sol"), null);
  assert.equal(priceFor("gpt-6.1-sol", { "gpt-6.1-sol": { input: 1, output: 8 } }).cacheRead, 0.1);
  assert.equal(priceFor("claude-opus-5-5", { "claude-opus-5-5": { input: 1, output: 1 } }).input, 1);
  const p = priceFor("claude-opus-5-5");
  // 10*4 + 100*20 + 1000*0.2 + 150*5 + 50*8 = 3390 per million
  assert.equal(costOf({ input: 10, output: 100, cacheRead: 1000, cacheWrite: 150, cacheWrite1h: 50 }, p), 0.00339);
});

test("stats: classify reads the role, phase, issue and PR from a prompt", () => {
  assert.deepEqual(classify("Work issue #27 in /repo with the apm-work-issue skill, phase implement."), { role: "implementer", phase: "implement", issue: 27, pr: null });
  assert.deepEqual(classify('Use the apm-work-issue skill and run its "land" phase for PR #14 (issue #6).'), { role: "lander", phase: "land", issue: 6, pr: 14 });
  assert.equal(classify("Revise PR #30 (issue #28)").role, "implementer");
  assert.equal(classify("Verify PR #33 (issue #31)").role, "verifier");
  assert.equal(classify("Run the code-review skill (/code-review) on the changes a...b").role, "reviewer");
  assert.equal(classify("Round 2 code review: docs slice").role, "reviewer");
  assert.equal(classify("Please verify the dashboard loads"), null);
  assert.equal(classify("The verifier passed PR #45 on abc; alice approved. Land it.").role, "lander");
  assert.equal(classify("Implement issue #3; the verifier checks it after.").role, "implementer");
  assert.equal(issueFromDir("/repo/.worktrees/issue-9"), 9);
  assert.equal(issueFromDir("-repo--worktrees-issue-12"), 12);
  assert.equal(classify("Run the apm-supervisor for this repository"), null); // the supervisor is found by what it ran
});

test("stats: one Claude message counts once, and a call-back to land starts a lander run", () => {
  const entries = [
    user("2026-12-04T10:00:00Z", "Work issue #6 with the apm-work-issue skill, phase revise. Its PR is PR #14."),
    assistant("2026-12-04T10:00:10Z", "m1"),
    assistant("2026-12-04T10:00:11Z", "m1"), // the same message, a second content block
    toolResult("2026-12-04T10:00:20Z"),
    assistant("2026-12-04T10:00:30Z", "m2", "claude-sonnet-5-5"),
    assistant("2026-12-04T10:00:31Z", "m3", "<synthetic>"),
    // Idle for three hours, then the supervisor calls it back.
    user("2026-12-04T13:00:00Z", "The coordinator sent a message while you were working:\nalice approved PR #14 (issue #6). Run apm-work-issue, phase land.", { isMeta: true }),
    user("2026-12-04T13:00:00Z", "<system-reminder>Your final report is delivered through SubagentHandback</system-reminder>", { isMeta: true }),
    assistant("2026-12-04T13:01:00Z", "m4"),
  ];
  const runs = claudeRuns(entries, { id: "agent1", role: "implementer", issue: null, pr: null, label: "" });
  assert.equal(runs.length, 2);
  const [revise, land] = runs;
  assert.deepEqual([revise.role, revise.phase, revise.issue, revise.pr], ["implementer", "revise", 6, 14]);
  assert.deepEqual([land.role, land.phase, land.issue], ["lander", "land", 6]);
  assert.equal(revise.messages, 2);
  assert.deepEqual(Object.keys(revise.models).sort(), ["claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.deepEqual(revise.tokens, { input: 20, output: 200, cacheRead: 2000, cacheWrite: 300, cacheWrite1h: 100 });
  assert.equal(revise.activeMs, 31_000);
  assert.equal(land.activeMs, 60_000); // the three idle hours count for neither
  assert.ok(Math.abs(revise.costUsd - (0.00339 + priceSonnet())) < 1e-12);
  assert.deepEqual(revise.unpriced, []);
  // Grouped by run, the two runs of one agent stay apart.
  assert.deepEqual(group(runs, "run").map((r) => r.key).sort(), ["claude:agent1 implementer/revise #6", "claude:agent1 lander/land #6"]);
  // Counting since the call-back: only the landing, though the revise prompt still set the issue.
  const late = claudeRuns(entries, { id: "agent1", role: "implementer", issue: null, pr: null, label: "" }, {}, Date.parse("2026-12-04T12:00:00Z"));
  assert.deepEqual(late.map((r) => [r.role, r.issue, r.messages]), [["lander", 6, 1]]);
});

test("stats: a passing mention of another issue keeps the run; a harness entry first adds no empty run", () => {
  const entries = [
    { type: "queue-operation", timestamp: "2026-12-04T09:59:59Z" },
    user("2026-12-04T10:00:00Z", "Work issue #6, phase implement."),
    assistant("2026-12-04T10:00:10Z", "a"),
    user("2026-12-04T10:01:00Z", "The coordinator sent a message while you were working:\nNote that issue #12 touches the same file; implement issue #6 as planned.", { isMeta: true }),
    assistant("2026-12-04T10:01:10Z", "b"),
  ];
  const runs = claudeRuns(entries, { id: "x", role: "other", issue: null });
  assert.deepEqual(runs.map((r) => [r.role, r.issue, r.messages]), [["implementer", 6, 2]]);
  // A record with 1-hour cache writes only never gives a negative 5-minute count.
  const odd = claudeRuns([{ type: "assistant", timestamp: "2026-12-04T10:00:00Z", message: { id: "o", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 50 } } } }], { id: "y", role: "other" });
  assert.equal(odd[0].tokens.cacheWrite, 0);
});
const priceSonnet = () => costOf({ input: 10, output: 100, cacheRead: 1000, cacheWrite: 150, cacheWrite1h: 50 }, priceFor("claude-sonnet-5-5"));

test("stats: a model without a price leaves the cost partial, or null when nothing is priced", () => {
  const runs = claudeRuns([user("2026-12-04T10:00:00Z", "hi"), assistant("2026-12-04T10:00:01Z", "a", "mystery-1"), assistant("2026-12-04T10:00:02Z", "b")], { id: "s", role: "other" });
  assert.deepEqual(runs[0].unpriced, ["mystery-1"]);
  assert.equal(runs[0].costUsd, 0.00339);
  const none = claudeRuns([assistant("2026-12-04T10:00:01Z", "a", "mystery-1")], { id: "s", role: "other" });
  assert.equal(none[0].costUsd, null);
  const rows = group([...runs, ...none], "role");
  assert.equal(rows[0].runs, 2);
  assert.equal(rows[0].unpriced, true);
});

test("stats: Codex sessions in this repository count once with their last cumulative total", () => {
  const root = "/repo";
  const entries = [
    { type: "session_meta", timestamp: "2026-12-04T10:00:00Z", payload: { id: "c1", cwd: "/repo/.worktrees/issue-9" } },
    { type: "turn_context", timestamp: "2026-12-04T10:00:00Z", payload: { model: "gpt-6.1-sol" } },
    { type: "response_item", timestamp: "2026-12-04T10:00:00Z", payload: { role: "user", content: [{ type: "input_text", text: "<environment_context>…" }] } },
    { type: "response_item", timestamp: "2026-12-04T10:00:00Z", payload: { role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /repo\n\nA reviewer or verifier treats it as blocking." }] } },
    { type: "response_item", timestamp: "2026-12-04T10:00:00Z", payload: { role: "user", content: [{ type: "input_text", text: 'Use the apm-work-issue skill and run its "implement" phase for issue #9.' }] } },
    { type: "event_msg", timestamp: "2026-12-04T10:01:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } } } },
    { type: "event_msg", timestamp: "2026-12-04T10:02:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 20 } } } },
  ];
  const run = codexRun(entries, root, { "gpt-6.1-sol": { input: 1, output: 10, cacheRead: 0.1 } });
  assert.deepEqual([run.provider, run.role, run.issue], ["codex", "implementer", 9]);
  assert.deepEqual(run.tokens, { input: 100, output: 20, cacheRead: 200, cacheWrite: 0, cacheWrite1h: 0 });
  assert.equal(run.costUsd, (100 + 200 + 20) / 1e6);
  assert.equal(run.activeMs, 120_000);
  assert.equal(codexRun([{ type: "session_meta", payload: { cwd: "/repo-other" } }], root), null);
  // Since 10:01:30 only the second total's growth counts.
  const late = codexRun(entries, root, {}, Date.parse("2026-12-04T10:01:30Z"));
  assert.deepEqual(late.tokens, { input: 40, output: 15, cacheRead: 160, cacheWrite: 0, cacheWrite1h: 0 });
  assert.equal(codexRun(entries, root, {}, Date.parse("2026-12-04T11:00:00Z")), null);
  // No issue in the prompt: the worktree's.
  const plain = entries.map((e) => (e.payload?.content?.[0]?.text?.startsWith("Use the") ? { ...e, payload: { ...e.payload, content: [{ type: "input_text", text: "Fix the failing test." }] } } : e));
  assert.deepEqual([codexRun(plain, root).role, codexRun(plain, root).issue], ["other", 9]);
});

test("stats: reads the primary checkout, its worktrees and their subagents, and finds the supervisor", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  const root = "/x/repo";
  const projects = path.join(tmp, "projects");
  const write = (rel, lines) => {
    fs.mkdirSync(path.dirname(path.join(projects, rel)), { recursive: true });
    fs.writeFileSync(path.join(projects, rel), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
  };
  const main = claudeSlug(root);
  write(`${main}/s1.jsonl`, [
    user("2026-12-04T10:00:00Z", "run the supervisor"),
    assistant("2026-12-04T10:00:05Z", "o1", "claude-opus-5-5", [{ type: "tool_use", name: "Bash", input: { command: "apm-flow supervisor claim" } }]),
  ]);
  write(`${main}/s1/subagents/agent-impl.jsonl`, [user("2026-12-04T10:01:00Z", "Work issue #27 with apm-work-issue, phase implement."), assistant("2026-12-04T10:02:00Z", "i1")]);
  write(`${main}/s1/subagents/agent-impl.meta.json`, [{ agentType: "claude", description: "Implement issue #27", spawnDepth: 1 }]);
  write(`${main}/s1/subagents/agent-rev.jsonl`, [user("2026-12-04T10:03:00Z", "Look at these files"), assistant("2026-12-04T10:03:30Z", "r1", "claude-sonnet-5-5"), "not json"]);
  write(`${main}/s1/subagents/agent-rev.meta.json`, [{ agentType: "general-purpose", parentAgentId: "impl", spawnDepth: 2 }]);
  write(`${main}/s1/subagents/agent-ver.jsonl`, [user("2026-12-04T10:05:00Z", "Check it"), assistant("2026-12-04T10:05:30Z", "v1", "claude-sonnet-5-5")]);
  write(`${main}/s1/subagents/agent-ver.meta.json`, [{ agentType: "apm-verifier", description: "Verify PR #32 (issue #27)", spawnDepth: 1 }]);
  write(`${claudeSlug(`${root}/.worktrees/issue-9`)}/d1.jsonl`, [user("2026-12-04T11:00:00Z", 'Use the apm-work-issue skill and run its "implement" phase for issue #9.'), assistant("2026-12-04T11:00:30Z", "d1")]);
  write(`${claudeSlug("/x/repo-other")}/z.jsonl`, [user("2026-12-04T11:00:00Z", "phase implement issue #1"), assistant("2026-12-04T11:00:30Z", "z1")]);
  assert.equal(claudeDirs(root, ".worktrees", projects).length, 2);
  const runs = readClaude(root, ".worktrees", { projects });
  const by = Object.fromEntries(runs.map((r) => [r.id, r]));
  assert.equal(by.s1.role, "supervisor");
  assert.deepEqual([by.impl.role, by.impl.issue], ["implementer", 27]);
  assert.deepEqual([by.rev.role, by.rev.issue], ["reviewer", 27]); // the parent's issue
  assert.deepEqual([by.ver.role, by.ver.issue, by.ver.pr], ["verifier", 27, 32]);
  assert.deepEqual([by.d1.role, by.d1.issue], ["implementer", 9]);
  assert.equal(runs.length, 5);
  const config = { root: `${root}/.worktrees/issue-9`, worktreeDir: ".worktrees", stats: { prices: {} } };
  // Run from a worktree, the caller passes the primary checkout as root.
  assert.equal(collect(config, { projects, sessions: path.join(tmp, "none") }).length, 1);
  assert.equal(collect(config, { root, projects, sessions: path.join(tmp, "none") }).length, 5);
  assert.equal(collect(config, { root, projects, sessions: path.join(tmp, "none"), since: Date.parse("2026-12-04T10:04:00Z") }).length, 2); // runs ending since then: the verifier and issue 9
  assert.deepEqual(group(runs, "role").map((r) => r.key), ["supervisor", "implementer", "verifier", "reviewer"]);
  assert.deepEqual(group(runs, "issue").map((r) => r.key).sort(), ["#27", "#9", "-"].sort());
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Engine runs work in Paseo worktrees outside the repository folder; the run records name them.
const sha = (s) => createHash("sha256").update(s).digest("hex");
const record = (o) => ({ run: "r1", role: "implementer", phase: "implement", ref: { issue: 2399, pr: null }, ...o });
const codexSession = (id, cwd, text, t = "2026-12-04T10:00:00Z") => [
  { type: "session_meta", timestamp: t, payload: { id, cwd } },
  { type: "turn_context", timestamp: t, payload: { model: "gpt-6.1-sol" } },
  { type: "response_item", timestamp: t, payload: { role: "user", content: [{ type: "input_text", text }] } },
  { type: "event_msg", timestamp: "2026-12-04T10:01:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } } } },
];

test("stats: engine runs in Paseo worktrees and archived Codex sessions count, with the registry's role", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  const root = "/x/repo";
  const paseo = "/p/w1/agent-issue-2399"; // a Paseo worktree of this repository: a run record names it
  const other = "/p/w2/agent-issue-5"; // a Paseo worktree of another repository: no record names it
  const projects = path.join(tmp, "projects");
  const sessions = path.join(tmp, "codex", "sessions");
  const archived = path.join(tmp, "codex", "archived_sessions");
  const write = (file, lines) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
  };
  // The prompt reads like a verifier's; the record says implementer, and wins.
  write(path.join(projects, claudeSlug(paseo), "cs1.jsonl"), [user("2026-12-04T10:00:00Z", "Check that the verifier passed it."), assistant("2026-12-04T10:00:30Z", "m1")]);
  write(path.join(projects, claudeSlug(other), "cs2.jsonl"), [user("2026-12-04T10:00:00Z", "phase implement issue #5"), assistant("2026-12-04T10:00:30Z", "m2")]);
  write(path.join(archived, "rollout-a.jsonl"), codexSession("cx1", paseo, "Fix the failing test."));
  write(path.join(archived, "rollout-b.jsonl"), codexSession("cx2", other, "Fix the failing test."));
  // The same session in both folders counts once.
  write(path.join(sessions, "2026", "12", "04", "rollout-a.jsonl"), codexSession("cx1", paseo, "Fix the failing test."));
  // A session with no session-key match, in a folder with exactly one record: that record. A prompt-only session: classify.
  write(path.join(archived, "rollout-c.jsonl"), codexSession("cx3", "/p/w3/agent-issue-7", "Fix the failing test."));
  write(path.join(archived, "rollout-d.jsonl"), codexSession("cx4", `${root}/.worktrees/issue-9`, 'Use the apm-work-issue skill and run its "implement" phase for issue #9.'));
  const runRecords = [
    record({ providerSessionKey: sha("cs1"), cwd: paseo }),
    record({ run: "r2", role: "verifier", phase: "verify", ref: { issue: 7, pr: 70 }, cwd: "/p/w3/agent-issue-7" }),
    record({ run: "r3", role: "setup", phase: "setup", ref: { issue: null, pr: null }, providerSessionKey: sha("cx1"), cwd: paseo }),
  ];
  const config = { root, worktreeDir: ".worktrees", stats: { prices: {} } };
  const none = collect(config, { root, projects, sessions, archived });
  assert.deepEqual(none.map((r) => r.id), ["cx4"]); // without records only the old rules find anything: main's 0 implementer runs from Paseo
  const runs = collect(config, { root, projects, sessions, archived, runRecords });
  const by = Object.fromEntries(runs.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(by).sort(), ["cs1", "cx1", "cx3", "cx4"]); // AC-3: cs2 and cx2 are not counted; cx1 once
  assert.deepEqual([by.cs1.role, by.cs1.issue, by.cs1.provider], ["implementer", 2399, "claude"]); // AC-1
  assert.equal(by.cx1.role, "other"); // the record's role setup is outside the stats roles; AC-2: archived and counted
  assert.deepEqual([by.cx3.role, by.cx3.issue, by.cx3.pr], ["verifier", 7, 70]); // the folder's only record
  assert.deepEqual([by.cx4.role, by.cx4.issue], ["implementer", 9]); // AC-4: no record, so classify
  // AC-5: the engine's implementer run is in both groupings.
  assert.deepEqual(group(runs, "role").map((r) => r.key).sort(), ["implementer", "other", "verifier"]);
  assert.deepEqual(group(runs, "provider").map((r) => r.key).sort(), ["claude", "codex"]);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("stats: a Codex session id that equals a record's key sets the role, and the maintainer's own session in the checkout does not match a record folder", () => {
  const root = "/x/repo";
  const registry = registryOf([record({ providerSessionKey: sha("cx9"), cwd: root }), record({ run: "r9", role: "supervisor", cwd: root })]);
  assert.equal(codexRun(codexSession("cx9", root, "hello"), root, {}, 0, registry).role, "implementer");
  assert.equal(codexRun(codexSession("cx0", root, "hello"), root, {}, 0, registry).role, "other"); // two records in one folder, and the checkout itself
});

test("stats: --since takes a duration, a date or all", () => {
  const now = Date.parse("2026-12-05T00:00:00Z");
  assert.equal(parseSince("7d", now), now - 7 * 86400_000);
  assert.equal(parseSince("12h", now), now - 12 * 3600_000);
  assert.equal(parseSince("2026-12-01", now), Date.parse("2026-12-01"));
  assert.equal(parseSince("all", now), 0);
  assert.throws(() => parseSince("soon", now), /--since/);
});

test("stats: stats.prices is checked in the config", () => {
  const base = `${fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8")}\n`;
  assert.deepEqual(parseConfig(`${base}stats:\n  prices:\n    gpt-6.1-sol: {input: 1.25, output: 10, cacheRead: 0.125}\n`).errors, []);
  assert.match(parseConfig(`${base}stats:\n  prices:\n    gpt-6.1-sol: {input: cheap}\n`).errors.join("\n"), /stats\.prices\.gpt-6\.1-sol/);
  assert.match(parseConfig(`${base}stats:\n  prices:\n    m: {input: 1, output: 1, cachedInput: 1}\n`).errors.join("\n"), /stats\.prices\.m/);
  assert.match(parseConfig(`${base}stats: [1]\n`).errors.join("\n"), /stats: a mapping/);
});

const perm = (at, run, request, decision, rule, subject, extra = {}) => ({ at, kind: "permission", run, role: "implementer", request, decision, rule, subject, ...extra });
const permEvents = [
  perm("2026-12-01T10:00:00Z", "r1", "q1", "approve", "read-only", "git status"),
  perm("2026-12-01T10:01:00Z", "r1", "q2", "deny", "deny-push", "git push origin x"),
  perm("2026-12-01T10:02:00Z", "r1", "q3", "pending", "no-rule", "npm view foo"),
  perm("2026-12-01T10:03:00Z", "r1", "q3", "approve", "grant", "npm view foo", { again: true }), // settled later: still one pending request
  perm("2026-12-02T09:00:00Z", "r2", "q1", "approve", "read-only", "ls", { role: "verifier" }),
  perm("2026-12-02T09:01:00Z", "r2", "q2", "pending", "no-rule", "npm view bar", { role: "verifier" }),
  perm("2026-12-02T09:02:00Z", "r2", "q2", "approve", "unattended-allow", "npm view bar", { role: "verifier", again: true }),
  perm("2026-12-02T09:03:00Z", "r3", "q1", "approve", "unattended-allow", "make build"),
  perm("2026-12-02T09:04:00Z", null, "q1", "pending", "no-rule", "gh api x", { role: "supervisor", agentId: "a1" }),
  perm("2026-12-02T09:05:00Z", null, "q1", "approve", "read-only", "ls", { role: "supervisor", agentId: "a2" }),
];

test("permissionStats: counts per day and role, re-decisions once, unattended as manual", () => {
  const s = permStats(permEvents);
  assert.equal(s.from, "2026-12-01T10:00:00Z");
  const t = s.total;
  assert.deepEqual([t.requests, t.rule, t.denied, t.pending, t.unattended, t.manual], [8, 3, 1, 2, 2, 4]);
  assert.equal(t.manualRate, 0.5);
  assert.deepEqual(s.byDay.map((d) => [d.day, d.requests, d.manual]), [["2026-12-01", 3, 1], ["2026-12-02", 5, 3]]);
  const verifier = s.byRole.find((r) => r.role === "verifier");
  assert.deepEqual([verifier.requests, verifier.unattended, verifier.manualRate], [2, 1, 0.5]);
});

test("permissionStats: a run is manual when any of its requests is; supervisor events count per agent", () => {
  const t = permStats(permEvents).total;
  // r1 (pending), r2 (unattended), r3 (unattended), supervisor a1 (pending), supervisor a2 (rule)
  assert.deepEqual([t.runs, t.manualRuns, t.runRate], [5, 4, 0.8]);
});

test("permissionStats: top asking commands group manual requests by the first two words", () => {
  const s = permStats(permEvents);
  assert.deepEqual(s.top.map((c) => [c.command, c.count]), [["npm view", 2], ["gh api", 1], ["make build", 1]]);
  assert.equal(s.top[0].example, "npm view foo");
  assert.equal(permStats(permEvents, { top: 1 }).top.length, 1);
});

test("permissionStats: no events means no section", () => {
  assert.equal(permStats([]).total.requests, 0);
  assert.equal(formatPermissionStats(permStats([])), "");
  assert.match(formatPermissionStats(permStats(permEvents)), /manual 50%/);
});

// ---- permissionStats flow (docs/design.md 8.3) ----
const ev = (kind, at, extra) => ({ at, kind, ...extra });
const flowEvents = [
  perm("2026-12-05T10:00:00Z", "a", "1", "approve", "read-only", "ls"), // whitelist
  perm("2026-12-05T10:00:01Z", "a", "2", "approve", "read-only", "pwd"), // whitelist
  perm("2026-12-05T10:00:02Z", "a", "3", "deny", "deny-push", "git push"), // blacklist
  // human answers
  perm("2026-12-05T10:01:00Z", "a", "4", "pending", "no-rule", "npm view a"),
  ev("permission.answer", "2026-12-05T10:02:00Z", { run: "a", request: "4", answer: "once", by: "m" }),
  perm("2026-12-05T10:01:01Z", "a", "5", "pending", "no-rule", "npm view b"),
  ev("permission.answer", "2026-12-05T10:02:01Z", { run: "a", request: "5", answer: "always", by: "m" }),
  perm("2026-12-05T10:01:02Z", "a", "6", "pending", "no-rule", "rm x"),
  ev("permission.answer", "2026-12-05T10:02:02Z", { run: "a", request: "6", answer: "deny", by: "m" }),
  perm("2026-12-05T10:01:03Z", "a", "7", "pending", "no-rule", "question"),
  ev("permission.answer", "2026-12-05T10:02:03Z", { run: "a", request: "7", answer: "answer", answers: {}, by: "m" }),
  // a supervisor answer has no run and no agentId; its request id is unique, so it matches
  perm("2026-12-05T10:01:04Z", null, "s1", "pending", "no-rule", "gh api", { role: "supervisor", agentId: "ag" }),
  ev("permission.answer", "2026-12-05T10:02:04Z", { run: null, request: "s1", answer: "once", by: "m" }),
  // autopilot: an allowance a supervisor opened at 09:00 for 6h covers the implementer request
  ev("supervisor.allow", "2026-12-05T09:00:00Z", { role: "implementer", for: "6h", by: "supervisor:abcd1234" }),
  perm("2026-12-05T10:03:00Z", "b", "1", "approve", "unattended-allow", "make"),
  perm("2026-12-05T10:03:01Z", "b", "2", "pending", "no-rule", "npm test"),
  perm("2026-12-05T10:03:02Z", "b", "2", "approve", "unattended-allow", "npm test", { again: true }),
  // the maintainer's own allowance: no supervisor, so allowed in advance; the verifier has none at all
  ev("supervisor.allow", "2026-12-05T09:30:00Z", { role: "verifier", for: "1h", by: "maintainer" }),
  perm("2026-12-05T10:04:00Z", "c", "1", "approve", "unattended-allow", "make", { role: "verifier" }),
  // an allowance that ended before the request does not cover it
  perm("2026-12-05T16:00:00Z", "d", "1", "approve", "unattended-allow", "make"),
  // later broker decisions, re-decided twice: the first wins
  perm("2026-12-05T10:05:00Z", "e", "1", "pending", "no-rule", "x"),
  perm("2026-12-05T10:05:30Z", "e", "1", "approve", "grant", "x", { again: true }),
  perm("2026-12-05T10:05:40Z", "e", "1", "deny", "rule", "x", { again: true }),
  perm("2026-12-05T10:05:01Z", "e", "2", "pending", "no-rule", "y"),
  perm("2026-12-05T10:05:31Z", "e", "2", "deny", "rule", "y", { again: true }),
  // closed in Paseo; and one never settled
  perm("2026-12-05T10:06:00Z", "f", "1", "pending", "no-rule", "z"),
  ev("permission.resolved", "2026-12-05T10:07:00Z", { run: "f", request: "1" }),
  perm("2026-12-05T10:06:01Z", "f", "2", "pending", "no-rule", "w"),
  // answered after a later rule settled it: the earlier settling event wins
  perm("2026-12-05T10:08:00Z", "g", "1", "pending", "no-rule", "v"),
  perm("2026-12-05T10:08:10Z", "g", "1", "approve", "grant", "v", { again: true }),
  ev("permission.answer", "2026-12-05T10:08:20Z", { run: "g", request: "1", answer: "once", by: "m" }),
  // an answer for a request that started before the window finds no request
  ev("permission.answer", "2026-12-05T10:09:00Z", { run: "old", request: "9", answer: "once", by: "m" }),
  // a supervisor answer whose request id two requests share is dropped
  perm("2026-12-05T10:10:00Z", null, "dup", "pending", "no-rule", "p", { role: "supervisor", agentId: "x" }),
  perm("2026-12-05T10:10:01Z", null, "dup", "pending", "no-rule", "q", { role: "supervisor", agentId: "y" }),
  ev("permission.answer", "2026-12-05T10:11:00Z", { run: null, request: "dup", answer: "once", by: "m" }),
];

test("permissionStats flow: every end node, reconciled with the totals", () => {
  const s = permStats(flowEvents);
  assert.deepEqual(s.flow, {
    requests: 19, whitelist: 2, blacklist: 1, escalated: 16, autopilot: 2,
    human: { once: 2, always: 1, denied: 1, answered: 1, advance: 2 },
    later: { allowed: 2, denied: 1 },
    unrecorded: { closed: 1, open: 3 },
  });
  const f = s.flow;
  assert.equal(f.requests, s.total.requests);
  assert.equal(f.requests, f.whitelist + f.blacklist + f.escalated);
  assert.equal(f.escalated, s.total.manual);
  const ends = f.autopilot + Object.values(f.human).reduce((a, b) => a + b) + Object.values(f.later).reduce((a, b) => a + b) + f.unrecorded.closed + f.unrecorded.open;
  assert.equal(ends, f.escalated);
});

test("permissionStats flow: input order does not matter, and no events give an empty flow", () => {
  assert.deepEqual(permStats([...flowEvents].reverse()).flow, permStats(flowEvents).flow);
  assert.equal(permStats([]).flow.requests, 0);
});

test("permissionStats flow: an allowance opened before the window still covers a request in it", () => {
  const s = permStats([
    ev("supervisor.allow", "2026-12-05T05:00:00Z", { role: "implementer", for: "6h", by: "supervisor:abcd1234" }),
    perm("2026-12-05T10:00:00Z", "a", "1", "approve", "unattended-allow", "make"),
  ]);
  assert.equal(s.flow.autopilot, 1);
});

test("permissionStats flow: overlapping supervisor and maintainer allowances count as autopilot", () => {
  const s = permStats([
    ev("supervisor.allow", "2026-12-05T09:00:00Z", { role: "implementer", for: "6h", by: "maintainer" }),
    ev("supervisor.allow", "2026-12-05T09:10:00Z", { role: "implementer", for: "1h", by: "supervisor:abcd1234" }),
    perm("2026-12-05T10:00:00Z", "a", "1", "approve", "unattended-allow", "make"),
  ]);
  assert.deepEqual([s.flow.autopilot, s.flow.human.advance], [1, 0]);
});

test("permissionStats flow: an answer whose run differs from the request's still matches a unique request id", () => {
  const s = permStats([
    perm("2026-12-05T10:00:00Z", "a", "q9", "pending", "no-rule", "x"),
    ev("permission.answer", "2026-12-05T10:01:00Z", { run: "other", request: "q9", answer: "always", by: "m" }),
  ]);
  assert.equal(s.flow.human.always, 1);
});

test("permissionStats flow: only a resolution in Paseo is closed; an archived or vanished session leaves the request open", () => {
  const s = permStats([
    perm("2026-12-05T10:00:00Z", "a", "1", "pending", "no-rule", "x"),
    ev("permission.resolved", "2026-12-05T10:01:00Z", { run: "a", request: "1", resolution: "archived" }),
    perm("2026-12-05T10:00:00Z", "b", "1", "pending", "no-rule", "y"),
    ev("permission.resolved", "2026-12-05T10:01:00Z", { run: "b", request: "1", resolution: "paseo" }),
    perm("2026-12-05T10:00:00Z", "c", "1", "pending", "no-rule", "z"),
    ev("permission.resolved", "2026-12-05T10:01:00Z", { run: "c", request: "1", resolution: "vanished" }),
    ev("permission.answer", "2026-12-05T10:02:00Z", { run: "c", request: "1", answer: "once", by: "m" }),
  ]);
  assert.deepEqual(s.flow.unrecorded, { closed: 1, open: 1 });
  assert.equal(s.flow.human.once, 1);
});
