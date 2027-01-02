import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { createRun, newRun, updateRun } from "../workflow/lib/engine/runs.mjs";
import { updateActivity } from "../workflow/lib/engine/state/activity.mjs";
import { deliverySource, filesState } from "../workflow/lib/engine/state/files.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { deliveryFrom } from "../workflow/lib/delivery-stats.mjs";
import { askStats } from "../workflow/lib/engine/asktimeout.mjs";
import { KIT_VERSION, openStatsCache, STATS_CACHE_SCHEMA, statsCachePath } from "../workflow/lib/stats-cache.mjs";
import { claudeDirs, claudeRuns, claudeSlug, classify, codexRun, collect, costOf, format as formatStats, group, formatPermissionStats, issueFromDir, parseExplicitBounds, parseSince, parseStatsWindow, permissionStats as permStats, priceFor, readClaude, readPermissionStats, readStatsState, registryOf } from "../workflow/lib/stats.mjs";

function withTempCache(fn) {
  const prev = process.env.XDG_CACHE_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-cache-"));
  process.env.XDG_CACHE_HOME = dir;
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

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

test("stats: built-in OpenAI prices set both cache writes to the input price, and unpriced Codex models stay null", () => {
  const want = { "gpt-6.2-sol": [2, 10, 0.1], "gpt-6.3-astra": [8, 40, 0.4], "gpt-6.2-astra": [8, 40, 0.4] };
  for (const [id, [input, output, cacheRead]] of Object.entries(want)) {
    assert.deepEqual(priceFor(id), { input, output, cacheRead, cacheWrite: input, cacheWrite1h: input });
  }
  for (const id of ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra", "codex-auto-review", "codex"]) assert.equal(priceFor(id), null, id);
  assert.equal(priceFor("gpt-6.2-sol", { "gpt-6.2-sol": { input: 1, output: 1 } }).input, 1);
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

test("stats: the partly priced note names the stats.prices key and no config file", () => {
  const runs = claudeRuns([user("2026-12-04T10:00:00Z", "hi"), assistant("2026-12-04T10:00:01Z", "a", "mystery-1")], { id: "s", role: "other" });
  const text = formatStats(group(runs, "role"), "role", { runs });
  assert.match(text, /stats\.prices/);
  assert.match(text, /apm-flow config explain stats\.prices/);
  assert.doesNotMatch(text, /\.github\/apm\.yml/);
  const priced = claudeRuns([user("2026-12-04T10:00:00Z", "hi"), assistant("2026-12-04T10:00:01Z", "a", "claude-sonnet-5-5")], { id: "p", role: "other" });
  assert.doesNotMatch(formatStats(group(priced, "role"), "role", { runs: priced }), /stats\.prices/);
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

test("stats: reads the primary checkout, its worktrees and their subagents, and finds the supervisor", () => withTempCache(() => {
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
}));

// Engine runs work in Paseo worktrees outside the repository folder; the run records name them.
const sha = (s) => createHash("sha256").update(s).digest("hex");
const record = (o) => ({ run: "r1", role: "implementer", phase: "implement", ref: { issue: 2399, pr: null }, ...o });
const codexSession = (id, cwd, text, t = "2026-12-04T10:00:00Z") => [
  { type: "session_meta", timestamp: t, payload: { id, cwd } },
  { type: "turn_context", timestamp: t, payload: { model: "gpt-6.1-sol" } },
  { type: "response_item", timestamp: t, payload: { role: "user", content: [{ type: "input_text", text }] } },
  { type: "event_msg", timestamp: "2026-12-04T10:01:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } } } },
];

test("stats: engine runs in Paseo worktrees and archived Codex sessions count, with the registry's role", () => withTempCache(() => {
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
}));

test("stats: a valid activity projection keeps the session key and the worktree, so collect() matches the engine run", () => withTempCache(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-proj-"));
  try {
    const dir = path.join(tmp, "state");
    const state = filesState(dir);
    const at = Date.parse("2026-12-04T09:00:00Z");
    const paseo = "/p/w1/agent-issue-2399"; // a Paseo worktree outside the primary checkout
    createRun(state, newRun({ run: "r1", role: "implementer", issue: 2399 }, at), at);
    updateRun(state, "r1", { providerSessionKey: sha("cx1"), cwd: paseo }, at + 1000);
    assert.equal(updateActivity(dir), "published");
    const inventory = () => fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      return [name, stat.isDirectory() ? null : stat.mtimeMs];
    });
    const before = inventory();
    assert.equal(deliverySource(dir).projection, true);
    const { runRecords } = readStatsState(dir, 0);
    assert.deepEqual(inventory(), before); // read only
    const registry = registryOf(runRecords);
    assert.ok(registry.session("cx1"));
    assert.deepEqual(registry.cwds, [paseo]);
    const archived = path.join(tmp, "codex", "archived_sessions");
    fs.mkdirSync(archived, { recursive: true });
    fs.writeFileSync(path.join(archived, "rollout-a.jsonl"), codexSession("cx1", paseo, "Fix the failing test.").map((l) => JSON.stringify(l)).join("\n"));
    const config = { root: "/x/repo", worktreeDir: ".worktrees", stats: { prices: {} } };
    const runs = collect(config, { root: "/x/repo", projects: path.join(tmp, "none"), sessions: path.join(tmp, "none2"), archived, runRecords });
    assert.deepEqual(runs.map((r) => [r.id, r.role, r.issue]), [["cx1", "implementer", 2399]]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

test("stats: a Codex session id that equals a record's key sets the role, and the maintainer's own session in the checkout does not match a record folder", () => {
  const root = "/x/repo";
  const registry = registryOf([record({ providerSessionKey: sha("cx9"), cwd: root }), record({ run: "r9", role: "supervisor", cwd: root })]);
  assert.equal(codexRun(codexSession("cx9", root, "hello"), root, {}, 0, { registry }).role, "implementer");
  assert.equal(codexRun(codexSession("cx0", root, "hello"), root, {}, 0, { registry }).role, "other"); // two records in one folder, and the checkout itself
});

test("stats: the registry gives the engine run ID, and Claude and Codex transcript runs carry it as run", () => {
  const root = "/x/repo";
  const registry = registryOf([record({ run: "r7", providerSessionKey: sha("cx7"), cwd: root })]);
  assert.equal(registry.session("cx7").run, "r7");
  assert.equal(codexRun(codexSession("cx7", root, "hello"), root, {}, 0, { registry }).run, "r7");
  assert.equal(codexRun(codexSession("cx0", root, "hello"), root, {}, 0, { registry }).run, null); // no record, no run ID
  const entries = [user("2026-12-04T10:00:00Z", "hi"), assistant("2026-12-04T10:00:01Z", "a", "claude-sonnet-5-5")];
  assert.equal(claudeRuns(entries, { id: "s", role: "implementer", issue: 1, pr: null, label: "", run: "r8", fixed: true })[0].run, "r8");
  assert.equal(claudeRuns(entries, { id: "s", role: "other", issue: null })[0].run, null);
});

test("stats: a subagent of a session that has a record carries the run ID of the record; one under a session without a record has none", () => withTempCache(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-sub-"));
  try {
    const root = "/x/repo";
    const projects = path.join(tmp, "projects");
    const main = claudeSlug(root);
    const write = (rel, lines) => {
      fs.mkdirSync(path.dirname(path.join(projects, rel)), { recursive: true });
      fs.writeFileSync(path.join(projects, rel), lines.map((l) => JSON.stringify(l)).join("\n"));
    };
    write(`${main}/s2.jsonl`, [user("2026-12-04T10:00:00Z", "hi"), assistant("2026-12-04T10:00:05Z", "o1", "claude-opus-5-5")]);
    write(`${main}/s2/subagents/agent-h.jsonl`, [user("2026-12-04T10:03:00Z", "Look at these files"), assistant("2026-12-04T10:03:30Z", "h1", "claude-sonnet-5-5")]);
    write(`${main}/s2/subagents/agent-h.meta.json`, [{ agentType: "general-purpose", parentAgentId: "p", spawnDepth: 2 }]);
    write(`${main}/s3/subagents/agent-g.jsonl`, [user("2026-12-04T10:03:00Z", "Look at these files"), assistant("2026-12-04T10:03:30Z", "g1", "claude-sonnet-5-5")]);
    write(`${main}/s3/subagents/agent-g.meta.json`, [{ agentType: "general-purpose", parentAgentId: "p", spawnDepth: 2 }]);
    fs.writeFileSync(path.join(projects, main, "s3.jsonl"), "");
    const runs = readClaude(root, ".worktrees", { projects, runRecords: [record({ run: "r5", providerSessionKey: sha("s2") })] });
    const by = Object.fromEntries(runs.map((r) => [r.id, r]));
    assert.deepEqual([by.s2.run, by.h.run, by.h.role], ["r5", "r5", "reviewer"]);
    assert.equal(by.g.run, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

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

// ---- transcript digest cache & single event pass ----
function writeJsonl(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`);
}

function makeTranscriptFixture(tmp) {
  const root = "/x/repo";
  const projects = path.join(tmp, "projects");
  const sessions = path.join(tmp, "codex", "sessions");
  const archived = path.join(tmp, "codex", "archived_sessions");
  const mainSlug = claudeSlug(root);

  const claudeMain = path.join(projects, mainSlug, "s1.jsonl");
  writeJsonl(claudeMain, [
    user("2026-12-04T10:00:00Z", "Work issue #27 with apm-work-issue, phase implement."),
    assistant("2026-12-04T10:01:00Z", "m1"),
    user("2026-12-04T12:00:00Z", "The coordinator sent a message while you were working:\nRun apm-work-issue, phase land for PR #40 (issue #27).", { isMeta: true }),
    assistant("2026-12-04T12:01:00Z", "m2", "claude-sonnet-5-5"),
  ]);
  const claudeSub = path.join(projects, mainSlug, "s1", "subagents", "agent-ver.jsonl");
  writeJsonl(claudeSub, [
    user("2026-12-04T11:00:00Z", "Verify PR #40 (issue #27)"),
    assistant("2026-12-04T11:01:00Z", "v1", "claude-sonnet-5-5"),
  ]);
  writeJsonl(path.join(projects, mainSlug, "s1", "subagents", "agent-ver.meta.json"), [
    { agentType: "apm-verifier", description: "Verify PR #40 (issue #27)", spawnDepth: 1 },
  ]);

  const codexLive = path.join(sessions, "2026", "12", "04", "rollout-live.jsonl");
  writeJsonl(codexLive, [
    { type: "session_meta", timestamp: "2026-12-04T10:00:00Z", payload: { id: "cx-live", cwd: `${root}/.worktrees/issue-9` } },
    { type: "turn_context", timestamp: "2026-12-04T10:00:00Z", payload: { model: "gpt-6.1-sol" } },
    { type: "response_item", timestamp: "2026-12-04T10:00:00Z", payload: { role: "user", content: [{ type: "input_text", text: 'Use the apm-work-issue skill and run its "implement" phase for issue #9.' }] } },
    { type: "event_msg", timestamp: "2026-12-04T10:30:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } } } },
    { type: "event_msg", timestamp: "2026-12-04T12:30:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 350, cached_input_tokens: 200, output_tokens: 35 } } } },
  ]);
  const codexArchived = path.join(archived, "rollout-arch.jsonl");
  writeJsonl(codexArchived, [
    { type: "session_meta", timestamp: "2026-12-04T11:30:00Z", payload: { id: "cx-arch", cwd: `${root}/.worktrees/issue-12` } },
    { type: "turn_context", timestamp: "2026-12-04T11:30:00Z", payload: { model: "gpt-6.1-sol" } },
    { type: "response_item", timestamp: "2026-12-04T11:30:00Z", payload: { role: "user", content: [{ type: "input_text", text: "Verify PR #55 (issue #12)" }] } },
    { type: "event_msg", timestamp: "2026-12-04T11:45:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 20 } } } },
  ]);

  const config = { root, worktreeDir: ".worktrees", stats: { prices: { "gpt-6.1-sol": { input: 1, output: 10, cacheRead: 0.1 } } } };
  return { root, config, projects, sessions, archived, files: { claudeMain, claudeSub, codexLive, codexArchived } };
}

test("stats cache (AC-1): second collect() on unchanged transcripts returns identical runs without re-parsing", () => withTempCache((cacheHome) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  try {
    const { root, config, projects, sessions, archived, files } = makeTranscriptFixture(tmp);
    const parsed1 = [];
    const runs1 = collect(config, { root, projects, sessions, archived, onParse: (f) => parsed1.push(f) });
    assert.equal(parsed1.length, 4);
    const cacheFile = statsCachePath();
    assert.equal(cacheFile, path.join(cacheHome, "apm", "stats", "transcripts.json"));
    assert.ok(fs.existsSync(cacheFile));

    const parsed2 = [];
    const runs2 = collect(config, { root, projects, sessions, archived, onParse: (f) => parsed2.push(f) });
    assert.deepEqual(parsed2, []);
    assert.deepEqual(runs2, runs1);

    // Sentinel check: mutate a cached digest on disk without changing the transcript file's (mtimeMs, size).
    const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    raw.entries[files.codexArchived].digest.promptClass.issue = 9999;
    fs.writeFileSync(cacheFile, JSON.stringify(raw));
    const parsed3 = [];
    const runs3 = collect(config, { root, projects, sessions, archived, onParse: (f) => parsed3.push(f) });
    assert.deepEqual(parsed3, []);
    assert.equal(runs3.find((r) => r.id === "cx-arch").issue, 9999);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

test("stats cache (AC-2): mtime or size change re-parses only that file, and version or schema mismatch ignores the cache", () => withTempCache(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  try {
    const { root, config, projects, sessions, archived, files } = makeTranscriptFixture(tmp);
    collect(config, { root, projects, sessions, archived });

    // 1. Change mtime on one file: only that file re-parses.
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(files.claudeSub, future, future);
    const parsedMtime = [];
    collect(config, { root, projects, sessions, archived, onParse: (f) => parsedMtime.push(f) });
    assert.deepEqual(parsedMtime, [files.claudeSub]);

    // 2. Change size on one file: only that file re-parses, and new message appears.
    fs.appendFileSync(files.claudeMain, `${JSON.stringify(assistant("2026-12-04T12:02:00Z", "m3", "claude-sonnet-5-5"))}\n`);
    const parsedSize = [];
    const runsAfterAppend = collect(config, { root, projects, sessions, archived, onParse: (f) => parsedSize.push(f) });
    assert.deepEqual(parsedSize, [files.claudeMain]);
    assert.equal(runsAfterAppend.find((r) => r.id === "s1" && r.role === "lander").messages, 2);

    // 3. Different kit version invalidates the whole cache.
    const cacheFile = statsCachePath();
    const data = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    fs.writeFileSync(cacheFile, JSON.stringify({ ...data, version: "0.0.0-other" }));
    const parsedVersion = [];
    collect(config, { root, projects, sessions, archived, onParse: (f) => parsedVersion.push(f) });
    assert.equal(parsedVersion.length, 4);
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, "utf8")).version, KIT_VERSION);

    // 4. Different schema number invalidates the whole cache.
    const data2 = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    fs.writeFileSync(cacheFile, JSON.stringify({ ...data2, schema: STATS_CACHE_SCHEMA + 1 }));
    const parsedSchema = [];
    collect(config, { root, projects, sessions, archived, onParse: (f) => parsedSchema.push(f) });
    assert.equal(parsedSchema.length, 4);
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, "utf8")).schema, STATS_CACHE_SCHEMA);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

test("stats cache (AC-3): one warm cache matches uncached collect() for multiple since values", () => withTempCache(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  try {
    const { root, config, projects, sessions, archived } = makeTranscriptFixture(tmp);
    // Warm the cache once.
    collect(config, { root, projects, sessions, archived, since: 0 });

    const windows = [
      0,
      Date.parse("2026-12-04T11:15:00Z"),
      Date.parse("2026-12-04T12:15:00Z"),
    ];
    for (const since of windows) {
      const parsed = [];
      const warm = collect(config, { root, projects, sessions, archived, since, onParse: (f) => parsed.push(f) });
      const uncached = collect(config, { root, projects, sessions, archived, since, cache: false });
      assert.deepEqual(parsed, [], `warm cache should not re-parse for since=${since}`);
      assert.deepEqual(warm, uncached, `warm cache output should match uncached for since=${since}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

test("stats cache (AC-4): bounded, drops missing files, and survives corrupt or unwritable cache", () => withTempCache((cacheHome) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  try {
    const { root, config, projects, sessions, archived } = makeTranscriptFixture(tmp);
    const cacheFile = path.join(cacheHome, "apm", "stats", "transcripts.json");

    // 1. Bounded maxEntries keeps the most recent mtimes and drops missing files.
    const f1 = path.join(tmp, "a.jsonl");
    const f2 = path.join(tmp, "b.jsonl");
    const f3 = path.join(tmp, "c.jsonl");
    fs.writeFileSync(f1, "{}\n");
    fs.writeFileSync(f2, "{}\n");
    fs.writeFileSync(f3, "{}\n");
    const store = openStatsCache({ file: cacheFile, maxEntries: 2 });
    store.set(f1, { mtimeMs: 1000, size: 3 }, { ok: 1 });
    store.set(f2, { mtimeMs: 3000, size: 3 }, { ok: 2 });
    store.set(f3, { mtimeMs: 2000, size: 3 }, { ok: 3 });
    store.save();
    const afterCap = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.deepEqual(Object.keys(afterCap.entries).sort(), [f2, f3].sort());

    fs.rmSync(f3);
    const store2 = openStatsCache({ file: cacheFile, maxEntries: 2 });
    store2.save();
    const afterPrune = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.deepEqual(Object.keys(afterPrune.entries), [f2]);

    // 2. Corrupt cache file or malformed digest entry does not fail stats.
    fs.writeFileSync(cacheFile, "{corrupt json");
    const uncached = collect(config, { root, projects, sessions, archived, cache: false });
    const recovered = collect(config, { root, projects, sessions, archived });
    assert.deepEqual(recovered, uncached);

    const malformed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    for (const key of Object.keys(malformed.entries)) malformed.entries[key].digest = {};
    fs.writeFileSync(cacheFile, JSON.stringify(malformed));
    const recoveredMalformed = collect(config, { root, projects, sessions, archived });
    assert.deepEqual(recoveredMalformed, uncached);

    // 3. Unwritable cache path does not fail stats.
    const blocker = path.join(tmp, "not-a-dir");
    fs.writeFileSync(blocker, "x");
    const prevXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = blocker;
    try {
      const fromUnwritable = collect(config, { root, projects, sessions, archived });
      assert.deepEqual(fromUnwritable, uncached);
    } finally {
      process.env.XDG_CACHE_HOME = prevXdg;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

test("readStatsState (AC-5): calls source.events once for non-null since with permissions, asks, and merged unchanged", () => {
  const since = Date.parse("2026-12-05T10:00:00Z");
  const allEvents = [
    // Outside MAX_ALLOW_MS (6h): 03:00 is 7h before 10:00.
    ev("supervisor.allow", "2026-12-05T03:00:00Z", { role: "verifier", for: "10h", by: "supervisor:old" }),
    // Inside MAX_ALLOW_MS (6h): 06:00 is 4h before 10:00 and lasts 6h (covers 10:00..12:00).
    ev("supervisor.allow", "2026-12-05T06:00:00Z", { role: "implementer", for: "6h", by: "supervisor:abcd1234" }),
    // Before window: must not count in permissions or asks, only in fallback merged reads.
    perm("2026-12-05T09:00:00Z", "r0", "q0", "pending", "no-rule", "npm view old"),
    ev("merged", "2026-12-04T12:00:00Z", { pr: 9, issue: 8 }),
    // In window.
    perm("2026-12-05T10:05:00Z", "r1", "q1", "approve", "unattended-allow", "make build"),
    perm("2026-12-05T10:06:00Z", "r1", "q2", "pending", "no-rule", "npm view foo"),
    ev("permission.answer", "2026-12-05T10:07:00Z", { run: "r1", request: "q2", answer: "once", by: "m", waitMs: 60_000 }),
    ev("merged", "2026-12-05T11:00:00Z", { pr: 14, issue: 6 }),
  ];
  const runRecords = [
    { run: "r1", role: "implementer", phase: "implement", profile: "Top3", ref: { issue: 6, pr: 14 } },
  ];
  const rawRead = ({ since: reqSince = null, kinds } = {}) => {
    const from = reqSince == null ? null : typeof reqSince === "string" ? Date.parse(reqSince) : reqSince;
    return allEvents.filter((e) => (!kinds || kinds.has(e.kind)) && (from == null || Date.parse(e.at) >= from));
  };
  let calls = 0;
  const source = {
    runs: () => runRecords,
    events: (filter) => {
      calls++;
      return rawRead(filter);
    },
    merged: (mSince) => rawRead({ since: mSince, kinds: new Set(["merged"]) }),
  };

  const state = readStatsState("/unused", since, source);
  const inWindowMerged = state.merged(since);
  assert.equal(calls, 1);

  const expectedPermissions = readPermissionStats("/unused", since, rawRead);
  const expectedAsks = askStats("/unused", { since, runRecords: () => runRecords, read: rawRead });
  const expectedMerged = rawRead({ since, kinds: new Set(["merged"]) });
  assert.deepEqual(state.permissions, expectedPermissions);
  assert.deepEqual(state.asks, expectedAsks);
  assert.deepEqual(inWindowMerged, expectedMerged);
  assert.equal(state.permissions.flow.autopilot, 1);

  // Earlier than lowerBound (e.g. delivery previous window) falls back to source.events.
  const earlierMerged = state.merged(Date.parse("2026-12-04T00:00:00Z"));
  assert.equal(calls, 2);
  assert.equal(earlierMerged.length, 2);
});

test("stats cache: failed transcript read is not cached for Claude or Codex", () => withTempCache((cacheHome) => {
  if (process.getuid?.() === 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  const { root, config, projects, sessions, archived, files } = makeTranscriptFixture(tmp);
  const cacheFile = path.join(cacheHome, "apm", "stats", "transcripts.json");
  const claudeStat = fs.statSync(files.claudeMain);
  const codexStat = fs.statSync(files.codexLive);
  try {
    fs.chmodSync(files.claudeMain, 0o000);
    fs.chmodSync(files.codexLive, 0o000);
    collect(config, { root, projects, sessions, archived });
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.equal(cached.entries[files.claudeMain], undefined);
    assert.equal(cached.entries[files.codexLive], undefined);

    fs.chmodSync(files.claudeMain, 0o644);
    fs.chmodSync(files.codexLive, 0o644);
    fs.utimesSync(files.claudeMain, claudeStat.atime, claudeStat.mtime);
    fs.utimesSync(files.codexLive, codexStat.atime, codexStat.mtime);

    const recovered = collect(config, { root, projects, sessions, archived });
    const uncached = collect(config, { root, projects, sessions, archived, cache: false });
    assert.deepEqual(recovered, uncached);
    assert.ok(recovered.some((r) => r.id === "s1"));
    assert.ok(recovered.some((r) => r.id === "cx-live"));
  } finally {
    if (fs.existsSync(files.claudeMain)) fs.chmodSync(files.claudeMain, 0o644);
    if (fs.existsSync(files.codexLive)) fs.chmodSync(files.codexLive, 0o644);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

test("stats cache: malformed Claude entries and Codex counts rows recover as cache misses", () => withTempCache((cacheHome) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  try {
    const { root, config, projects, sessions, archived, files } = makeTranscriptFixture(tmp);
    const cacheFile = path.join(cacheHome, "apm", "stats", "transcripts.json");
    const uncached = collect(config, { root, projects, sessions, archived, cache: false });
    collect(config, { root, projects, sessions, archived });

    const data = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    data.entries[files.claudeMain].digest = { isSupervisor: false, entries: [null] };
    data.entries[files.codexLive].digest = {
      cwd: `${root}/.worktrees/issue-9`,
      id: "cx-live",
      promptClass: { role: "other", phase: null, issue: null, pr: null },
      model: "gpt-6.1-sol",
      counts: [null],
      times: [],
    };
    fs.writeFileSync(cacheFile, JSON.stringify(data));

    const reparsed = [];
    const recovered = collect(config, { root, projects, sessions, archived, onParse: (f) => reparsed.push(f) });
    assert.deepEqual(recovered, uncached);
    assert.deepEqual(reparsed.sort(), [files.claudeMain, files.codexLive].sort());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}));

// --since yesterday: the previous full calendar day in the zone as [since, until).

test("stats: yesterday is the previous calendar day at midnight, also across a 23-hour DST day", () => {
  // A normal 24-hour day in America/New_York (EST, UTC-5).
  const winter = parseStatsWindow("yesterday", Date.parse("2026-01-15T12:00:00Z"), "America/New_York");
  assert.equal(new Date(winter.since).toISOString(), "2026-01-14T05:00:00.000Z");
  assert.equal(new Date(winter.until).toISOString(), "2026-01-15T05:00:00.000Z");
  assert.equal(new Date(winter.previous.since).toISOString(), "2026-01-13T05:00:00.000Z");
  assert.equal(winter.until - winter.since, 86400_000);
  // 2026-03-08 is a 23-hour day in America/New_York (spring forward 02:00 to 03:00).
  const dst = parseStatsWindow("yesterday", Date.parse("2026-03-09T12:00:00Z"), "America/New_York");
  assert.equal(new Date(dst.since).toISOString(), "2026-03-08T05:00:00.000Z");
  assert.equal(new Date(dst.until).toISOString(), "2026-03-09T04:00:00.000Z");
  assert.equal(dst.until - dst.since, 23 * 3600_000);
  assert.equal(new Date(dst.previous.until).toISOString(), new Date(dst.since).toISOString());
  assert.equal(dst.previous.until - dst.previous.since, 86400_000);
  // Other inputs delegate to parseSince with a null upper bound.
  const plain = parseStatsWindow("7d", Date.parse("2026-01-15T12:00:00Z"), "America/New_York");
  assert.deepEqual([plain.until, plain.yesterday], [null, false]);
  assert.equal(plain.since, Date.parse("2026-01-15T12:00:00Z") - 7 * 86400_000);
  // An invalid zone falls back to the host zone.
  const host = parseStatsWindow("yesterday", Date.parse("2026-01-15T12:00:00Z"), "Bad/Zone");
  const unset = parseStatsWindow("yesterday", Date.parse("2026-01-15T12:00:00Z"));
  assert.deepEqual([host.since, host.until], [unset.since, unset.until]);
});

test("stats: yesterday counts only activity in [since, until), also for sessions that span both limits", () => {
  const prompt = user("2026-03-08T04:30:00Z", "Work issue #6 with the apm-work-issue skill, phase implement.");
  const before = assistant("2026-03-08T04:59:00Z", "m0");
  const inside = assistant("2026-03-08T05:30:00Z", "m1");
  const after = assistant("2026-03-09T04:30:00Z", "m2");
  const win = parseStatsWindow("yesterday", Date.parse("2026-03-09T12:00:00Z"), "America/New_York");
  const runs = claudeRuns([prompt, before, inside, after], { id: "s", role: "other", issue: null }, {}, win.since, win.until);
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].role, runs[0].issue, runs[0].messages], ["implementer", 6, 1]);
  assert.deepEqual(runs[0].tokens, { input: 10, output: 100, cacheRead: 1000, cacheWrite: 150, cacheWrite1h: 50 });
  // A window from `until` holds only the late entry.
  const late = claudeRuns([prompt, before, inside, after], { id: "s", role: "other", issue: null }, {}, win.until);
  assert.deepEqual([late.length, late[0].messages], [1, 1]);
});

test("stats: yesterday subtracts the last Codex total before since from the last total before until", () => {
  const root = "/repo";
  const win = parseStatsWindow("yesterday", Date.parse("2026-03-09T12:00:00Z"), "America/New_York");
  const entries = [
    { type: "session_meta", timestamp: "2026-03-08T04:00:00Z", payload: { id: "c1", cwd: "/repo/.worktrees/issue-9" } },
    { type: "turn_context", timestamp: "2026-03-08T04:00:00Z", payload: { model: "gpt-6.1-sol" } },
    { type: "response_item", timestamp: "2026-03-08T04:00:00Z", payload: { role: "user", content: [{ type: "input_text", text: 'Use the apm-work-issue skill and run its "implement" phase for issue #9.' }] } },
    { type: "event_msg", timestamp: "2026-03-08T04:30:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } } } },
    { type: "event_msg", timestamp: "2026-03-08T06:00:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 20 } } } },
    { type: "event_msg", timestamp: "2026-03-09T05:00:00Z", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 50 } } } },
  ];
  const run = codexRun(entries, root, {}, win.since, { until: win.until });
  assert.deepEqual(run.tokens, { input: 40, output: 15, cacheRead: 160, cacheWrite: 0, cacheWrite1h: 0 });
  // An open window still counts the last total.
  const open = codexRun(entries, root, {}, win.since);
  assert.deepEqual(open.tokens, { input: 140, output: 45, cacheRead: 260, cacheWrite: 0, cacheWrite1h: 0 });
  // Nothing in the window is no run.
  assert.equal(codexRun(entries, root, {}, Date.parse("2026-03-10T00:00:00Z")), null);
});

test("stats: yesterday filters permission, ask and merge events to [since, until)", () => {
  const win = parseStatsWindow("yesterday", Date.parse("2026-03-09T12:00:00Z"), "America/New_York");
  const atSince = new Date(win.since).toISOString();
  const atUntil = new Date(win.until).toISOString();
  const ev = (kind, at, extra = {}) => ({ kind, at, ...extra });
  const allEvents = [
    ev("supervisor.allow", "2026-03-07T12:00:00Z", { role: "implementer", by: "supervisor:x", for: "1h" }),
    perm("2026-03-08T04:59:00Z", "r0", "q0", "pending", "no-rule", "npm view old"),
    ev("merged", "2026-03-08T04:59:00Z", { pr: 9, issue: 8 }),
    perm(atSince, "r1", "q1", "pending", "no-rule", "npm view foo"),
    ev("permission.answer", "2026-03-08T06:00:00Z", { run: "r1", request: "q1", answer: "once", by: "m", waitMs: 60_000 }),
    ev("merged", "2026-03-08T06:00:00Z", { pr: 14, issue: 6 }),
    perm(atUntil, "r2", "q2", "pending", "no-rule", "npm view late"),
    ev("merged", atUntil, { pr: 15, issue: 7 }),
  ];
  const runRecords = [{ run: "r1", role: "implementer", phase: "implement", profile: "Top3", ref: { issue: 6, pr: 14 } }];
  const rawRead = ({ since: reqSince = null, kinds } = {}) => {
    const from = reqSince == null ? null : typeof reqSince === "string" ? Date.parse(reqSince) : reqSince;
    return allEvents.filter((e) => (!kinds || kinds.has(e.kind)) && (from == null || Date.parse(e.at) >= from));
  };
  const source = { runs: () => runRecords, events: rawRead, merged: (mSince) => rawRead({ since: mSince, kinds: new Set(["merged"]) }) };
  const state = readStatsState("/unused", win.since, win.until, source);
  // The boundary at since counts; the boundary at until does not.
  assert.equal(state.permissions.total.requests, 1);
  assert.deepEqual(state.merged(win.since).map((e) => e.pr), [14]);
  assert.deepEqual(state.merged(win.previous.since).map((e) => e.pr).sort((a, b) => a - b), [9, 14]);
  assert.equal(state.asks.filter((r) => r.profile === "Top3")[0]?.asks ?? 0, 1);
  // An allowance that started before since still covers a request in the window.
  const allowEvents = [
    { kind: "supervisor.allow", at: new Date(win.since - 3600_000).toISOString(), role: "implementer", by: "supervisor:x", for: "6h" },
    perm(new Date(win.since + 1000).toISOString(), "r8", "q8", "approve", "unattended-allow", "npm view x"),
  ];
  const allowSource = { runs: () => [], events: ({ since: s = null, kinds } = {}) => allowEvents.filter((e) => (!kinds || kinds.has(e.kind)) && (s == null || Date.parse(e.at) >= (typeof s === "string" ? Date.parse(s) : s))), merged: () => [] };
  const allowState = readStatsState("/unused", win.since, win.until, allowSource);
  assert.equal(allowState.permissions.flow.autopilot, 1);
});

test("stats CLI: --json carries until, and --since yesterday rejects the incompatible views", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-quality-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  t.after(() => {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
  useLocalProfile(repo);
  const stats = (...args) =>
    spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "stats", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const plain = stats("--since", "7d", "--json");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).until, null);
  const dated = stats("--since", "2026-12-01", "--json");
  assert.equal(dated.status, 0, dated.stderr);
  assert.equal(JSON.parse(dated.stdout).until, null);
  const all = stats("--since", "all", "--json");
  assert.equal(all.status, 0, all.stderr);
  assert.equal(JSON.parse(all.stdout).until, null);
  const yesterday = stats("--since", "yesterday", "--json");
  assert.equal(yesterday.status, 0, yesterday.stderr);
  assert.match(JSON.parse(yesterday.stdout).until, /^\d{4}-\d{2}-\d{2}T/);
  for (const flag of ["--flow", "--tabs", "--slow-rpc", "--quality"]) {
    const r = stats("--since", "yesterday", flag);
    assert.equal(r.status, 2, `${flag}: ${r.stderr}`);
    assert.match(r.stderr + r.stdout, new RegExp(flag));
  }
});

test("parseExplicitBounds: reads [since, until) and the previous window, with the defaults and every refusal", () => {
  const now = Date.parse("2026-12-20T00:00:00Z");
  assert.equal(parseExplicitBounds({ since: "7d" }, now), null, "no new flag: the old window rules");
  const full = parseExplicitBounds({ since: "2026-12-10T00:00:00Z", until: "2026-12-17T00:00:00Z", previousSince: "2026-12-01T00:00:00Z" }, now);
  assert.deepEqual(full, { since: Date.parse("2026-12-10T00:00:00Z"), until: Date.parse("2026-12-17T00:00:00Z"), previous: { since: Date.parse("2026-12-01T00:00:00Z"), until: Date.parse("2026-12-10T00:00:00Z") } });
  // until defaults to the one clock reading, previousSince to an equal span.
  const open = parseExplicitBounds({ since: "2026-12-10T00:00:00+08:00", previousSince: "2026-12-01T00:00:00Z" }, now);
  assert.equal(open.until, now);
  const dflt = parseExplicitBounds({ since: "2026-12-10T00:00:00Z", until: "2026-12-12T00:00:00Z" }, now);
  assert.equal(dflt.previous.since, Date.parse("2026-12-08T00:00:00Z"));
  const bad = (o, re) => assert.throws(() => parseExplicitBounds(o, now), re);
  bad({ since: "2026-12-10T00:00:00Z", until: "2026-12-10T00:00:00Z" }, /--until must be after --since/);
  bad({ since: "2026-12-10T00:00:00Z", until: "2026-12-09T00:00:00Z" }, /--until must be after/);
  bad({ since: "2026-12-10T00:00:00Z", until: "2026-12-12T00:00:00Z", previousSince: "2026-12-10T00:00:00Z" }, /--previous-since must be before/);
  bad({ since: "7d", until: "2026-12-12T00:00:00Z" }, /--since: an ISO instant/);
  bad({ since: "yesterday", previousSince: "2026-12-12T00:00:00Z" }, /--since: an ISO instant/);
  bad({ since: "2026-12-10", until: "2026-12-12T00:00:00Z" }, /--since: an ISO instant/);
  bad({ since: "2026-12-10T00:00:00Z", until: "2026-12-12" }, /--until: an ISO instant/);
});

test("stats CLI: explicit bounds fix the window, refuse bad bounds with exit 2, and leave the old windows as they were", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-quality-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  t.after(() => {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
  useLocalProfile(repo);
  const stats = (...args) =>
    spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "stats", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const bounded = stats("--since", "2026-12-10T00:00:00Z", "--until", "2026-12-17T00:00:00Z", "--previous-since", "2026-12-01T00:00:00Z", "--json");
  assert.equal(bounded.status, 0, bounded.stderr);
  const out = JSON.parse(bounded.stdout);
  assert.equal(out.since, "2026-12-10T00:00:00.000Z");
  assert.equal(out.until, "2026-12-17T00:00:00.000Z");
  assert.deepEqual([out.delivery.window.since, out.delivery.window.until, out.delivery.previous.since, out.delivery.previous.until], ["2026-12-10T00:00:00.000Z", "2026-12-17T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "2026-12-10T00:00:00.000Z"]);
  assert.ok(out.delivery.days.timeZone);
  // The zone is the host zone here: 7 calendar days, or 8 when the zone's midnight does not fall on the window start.
  assert.ok([7, 8].includes(out.delivery.days.rows.length), String(out.delivery.days.rows.length));
  // The old windows keep their output shape: an open window for 30d and no delivery for all.
  const plain = JSON.parse(stats("--since", "30d", "--json").stdout);
  assert.equal(plain.until, null);
  assert.ok(plain.delivery.days.rows.length >= 30);
  assert.equal(JSON.parse(stats("--since", "all", "--json").stdout).delivery, null);
  const refused = [
    ["--since", "2026-12-10T00:00:00Z", "--until", "2026-12-10T00:00:00Z"],
    ["--since", "2026-12-10T00:00:00Z", "--previous-since", "2026-12-10T00:00:00Z"],
    ["--since", "7d", "--until", "2026-12-17T00:00:00Z"],
    ["--until", "2026-12-17T00:00:00Z"],
    ["--since", "yesterday", "--until", "2026-12-17T00:00:00Z"],
    ...["--flow", "--tabs", "--slow-rpc", "--quality"].map((f) => ["--since", "2026-12-10T00:00:00Z", "--until", "2026-12-17T00:00:00Z", f]),
  ];
  for (const args of refused) {
    const r = stats(...args);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /apm-flow stats:/);
  }
});

test("stats bounds: permissions, asks and merges use [since, until), and deliveryFrom reads no clock for until", () => {
  const b = parseExplicitBounds({ since: "2026-12-10T00:00:00Z", until: "2026-12-12T00:00:00Z", previousSince: "2026-12-08T00:00:00Z" }, Date.parse("2030-01-01T00:00:00Z"));
  const at = (t) => new Date(t).toISOString();
  const ev = (kind, t, extra = {}) => ({ kind, at: at(t), ...extra });
  const all = [
    perm(at(b.since), "r1", "q1", "pending", "no-rule", "npm view a"),
    ev("merged", b.since, { pr: 1, issue: 1 }),
    perm(at(b.until - 1), "r2", "q2", "pending", "no-rule", "npm view b"),
    perm(at(b.until), "r3", "q3", "pending", "no-rule", "npm view c"),
    ev("merged", b.until, { pr: 2, issue: 2 }),
    ev("merged", b.previous.since, { pr: 3, issue: 3 }),
  ];
  const read = ({ since = null, kinds } = {}) => all.filter((e) => (!kinds || kinds.has(e.kind)) && (since == null || Date.parse(e.at) >= (typeof since === "string" ? Date.parse(since) : since)));
  const source = { runs: () => [], events: read, merged: (s) => read({ since: s, kinds: new Set(["merged"]) }) };
  const state = readStatsState("/unused", b.since, b.until, source);
  assert.equal(state.permissions.total.requests, 2, "the request at until is out");
  const d = deliveryFrom([], state.merged, b.since, b.until, { previous: b.previous, timeZone: "UTC" });
  assert.equal(d.window.until, at(b.until));
  assert.equal(d.merged, 1, "the merge at until is out");
  assert.equal(d.previous.merged, 1);
  assert.equal(d.days.rows.length, 2);
});
