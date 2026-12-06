import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { claudeDirs, claudeRuns, claudeSlug, classify, codexRun, collect, costOf, group, issueFromDir, parseSince, priceFor, readClaude, readRunLog, recordRun } from "../workflow/lib/stats.mjs";
import { agentResult, usageRecord } from "../workflow/lib/dispatch.mjs";
import { parseAgyResult, requestsResult, resolveProvider, withResultFormat } from "../workflow/lib/providers.mjs";
import { isRateLimited } from "../workflow/lib/protocol.mjs";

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
  assert.equal(classify("Run deployer for commit abc1234").role, "deployer");
  assert.equal(issueFromDir("/repo/.worktrees/issue-9"), 9);
  assert.equal(issueFromDir("-repo--worktrees-issue-12"), 12);
  assert.equal(classify("Run the apm-overseer for this repository"), null); // the overseer is found by what it ran
});

test("stats: one Claude message counts once, and a call-back to land starts a lander run", () => {
  const entries = [
    user("2026-12-04T10:00:00Z", "Work issue #6 with the apm-work-issue skill, phase revise. Its PR is PR #14."),
    assistant("2026-12-04T10:00:10Z", "m1"),
    assistant("2026-12-04T10:00:11Z", "m1"), // the same message, a second content block
    toolResult("2026-12-04T10:00:20Z"),
    assistant("2026-12-04T10:00:30Z", "m2", "claude-sonnet-5-5"),
    assistant("2026-12-04T10:00:31Z", "m3", "<synthetic>"),
    // Idle for three hours, then the overseer calls it back.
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

test("stats: reads the primary checkout, its worktrees and their subagents, and finds the overseer", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  const root = "/x/repo";
  const projects = path.join(tmp, "projects");
  const write = (rel, lines) => {
    fs.mkdirSync(path.dirname(path.join(projects, rel)), { recursive: true });
    fs.writeFileSync(path.join(projects, rel), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n"));
  };
  const main = claudeSlug(root);
  write(`${main}/s1.jsonl`, [
    user("2026-12-04T10:00:00Z", "run the overseer"),
    assistant("2026-12-04T10:00:05Z", "o1", "claude-opus-5-5", [{ type: "tool_use", name: "Bash", input: { command: "apm-flow overseer claim" } }]),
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
  assert.equal(by.s1.role, "overseer");
  assert.deepEqual([by.impl.role, by.impl.issue], ["implementer", 27]);
  assert.deepEqual([by.rev.role, by.rev.issue], ["reviewer", 27]); // the parent's issue
  assert.deepEqual([by.ver.role, by.ver.issue, by.ver.pr], ["verifier", 27, 32]);
  assert.deepEqual([by.d1.role, by.d1.issue], ["implementer", 9]);
  assert.equal(runs.length, 5);
  const config = { root: `${root}/.worktrees/issue-9`, worktreeDir: ".worktrees", stats: { prices: {} } };
  // Run from a worktree, the caller passes the primary checkout as root.
  assert.equal(collect(config, { projects, sessions: path.join(tmp, "none"), runLog: path.join(tmp, "none.jsonl") }).length, 1);
  assert.equal(collect(config, { root, projects, sessions: path.join(tmp, "none"), runLog: path.join(tmp, "none.jsonl") }).length, 5);
  assert.equal(collect(config, { root, projects, sessions: path.join(tmp, "none"), runLog: path.join(tmp, "none.jsonl"), since: Date.parse("2026-12-04T10:04:00Z") }).length, 2); // runs ending since then: the verifier and #9
  assert.deepEqual(group(runs, "role").map((r) => r.key), ["overseer", "implementer", "verifier", "reviewer"]);
  assert.deepEqual(group(runs, "issue").map((r) => r.key).sort(), ["#27", "#9", "-"].sort());
  fs.rmSync(tmp, { recursive: true, force: true });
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

const agyLine = (response, usage = { input_tokens: 20000, output_tokens: 300, thinking_tokens: 50, cache_read_tokens: 16000, total_tokens: 20350 }) =>
  JSON.stringify({ conversation_id: "c-1", status: "SUCCESS", response, duration_seconds: 125.5, num_turns: 7, usage });

test("stats: agy's JSON result gives the agent's text and its usage", () => {
  const report = 'Done.\n```apm-report\n{"v":1}\n```';
  const r = parseAgyResult(`warming up\n${agyLine(report)}\n`);
  assert.equal(r.text, `warming up\n${report}`); // the response last, for the blocker snippet
  assert.equal(r.notes, "warming up");
  assert.deepEqual(r.run.tokens, { input: 4000, output: 350, cacheRead: 16000, cacheWrite: 0, cacheWrite1h: 0 }); // cache reads are inside input_tokens
  assert.deepEqual([r.run.id, r.run.status, r.run.durationSeconds, r.run.turns], ["c-1", "SUCCESS", 125.5, 7]);
  assert.equal(parseAgyResult("killed by the timeout\n{not json").run, null);
  assert.equal(parseAgyResult('{"other": 1}').run, null);
  assert.equal(parseAgyResult(`${agyLine(report)}\n{"usage": {"input_tokens": 1}}`).run.id, "c-1"); // a stray JSON line after the result is not it
  // A failed run: the status and error come last, where the rate-limit check looks.
  const limited = parseAgyResult(JSON.stringify({ status: "ERROR", response: "", error: "Quota exceeded, try again at 11:18 PM", usage: {} }));
  assert.equal(limited.text, "agy status ERROR: Quota exceeded, try again at 11:18 PM");
  assert.ok(isRateLimited(limited.text));
  // A result printed over several lines.
  const pretty = parseAgyResult(`note\n${JSON.stringify({ status: "SUCCESS", response: report, usage: { input_tokens: 5, output_tokens: 1 } }, null, 2)}`);
  assert.equal(pretty.text, `note\n${report}`);
  // A result after a stderr message without a newline, and a pretty result followed by more output.
  assert.equal(parseAgyResult(`Working...\r${agyLine(report)}`).run.id, "c-1");
  assert.equal(parseAgyResult(`warn: config {x} ignored${agyLine(report)}`).text, `warn: config {x} ignored\n${report}`);
  const trailing = parseAgyResult(`${JSON.stringify({ status: "SUCCESS", response: report, usage: {} }, null, 2)}\nbye`);
  assert.equal(trailing.text, `bye\n${report}`);
  assert.equal(pretty.run.tokens.input, 5);
  // The flag is added once, and not over a command that already sets it.
  const agy = resolveProvider({ providers: {} }, "agy:gemini");
  assert.deepEqual(withResultFormat(["agy", "-p", "x"], agy), ["agy", "-p", "x", "--output-format", "json"]);
  assert.deepEqual(withResultFormat(["agy", "-p", "x", "--output-format=text"], agy), ["agy", "-p", "x", "--output-format=text"]);
  assert.deepEqual(withResultFormat(["agy", "-o", "text", "-p", "x"], agy), ["agy", "-o", "text", "-p", "x"]);
  assert.deepEqual(withResultFormat(["agy", "-otext", "-p", "x"], agy), ["agy", "-otext", "-p", "x"]);
  assert.deepEqual(withResultFormat(["/opt/bin/agy", "-p", "x"], agy), ["/opt/bin/agy", "-p", "x", "--output-format", "json"]);
  assert.deepEqual(withResultFormat(["my-agy-wrapper", "x"], agy), ["my-agy-wrapper", "x"]); // a wrapper script is left alone
  assert.deepEqual(withResultFormat(["agy.cmd", "x"], agy), ["agy.cmd", "x", "--output-format", "json"]);
  assert.ok(requestsResult(["agy", "--output-format", "json"], agy) && requestsResult(["agy", "-o=json"], agy));
  assert.ok(!requestsResult(["agy", "-o", "text"], agy) && !requestsResult(["my-agy-wrapper", "x"], agy));
  assert.deepEqual(withResultFormat(["agy", "-p", "--", "x"], agy), ["agy", "-p", "--output-format", "json", "--", "x"]);
  assert.deepEqual(withResultFormat(["claude", "-p", "x"], resolveProvider({ providers: {} }, "claude")), ["claude", "-p", "x"]);
  // A user's command override keeps the built-in result format.
  assert.ok(resolveProvider({ providers: { agy: { command: ["agy", "-p", "{prompt}"] } } }, "agy").result.parse);
});

test("stats: the dispatcher records an agy run in runs.jsonl, and stats counts it once", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stats-"));
  const logFile = path.join(tmp, "run.log");
  const report = '```apm-report\n{"v":1,"role":"implementer"}\n```';
  // The result line is longer than the 40000-character tail runAgent returns, so it is read from the whole log.
  fs.writeFileSync(logFile, `${agyLine(`${"x".repeat(50000)}\n${report}`)}\n`);
  const agy = resolveProvider({ providers: {} }, "agy:gemini");
  const asked = ["agy", "-p", "x", "--output-format", "json"];
  const { output, run } = agentResult(agy, logFile, "tail only", asked);
  assert.ok(output.endsWith(report));
  assert.equal(agentResult(resolveProvider({ providers: {} }, "claude"), logFile, "plain", ["claude"]).output, "plain");
  assert.match(fs.readFileSync(logFile, "utf8"), /--- agy response ---\n/); // the log reads as text too
  const killed = path.join(tmp, "killed.log");
  fs.writeFileSync(killed, "working\n");
  assert.deepEqual(agentResult(agy, killed, "working", asked), { output: "working\nagy printed no JSON result (killed by the timeout, or it crashed); its usage is not recorded.", notes: "", run: null });
  assert.deepEqual(agentResult(agy, killed, "working", ["my-agy-wrapper", "x"]), { output: "working", notes: "", run: null }); // a text-mode command is read as text
  const job = { phase: "implement", issue: 51, model: "gemini-4-neon-high" };
  const rec = usageRecord(job, agy, run, { start: "2026-12-05T10:00:00.000Z", end: "2026-12-05T10:03:00.000Z", pr: 60 });
  assert.deepEqual([rec.provider, rec.pool, rec.model, rec.role, rec.phase, rec.issue, rec.pr], ["agy", "gemini", "gemini-4-neon-high", "implementer", "implement", 51, 60]);
  const runLog = path.join(tmp, "state", "runs.jsonl");
  recordRun(runLog, rec);
  recordRun(runLog, { ...rec, phase: "land", role: "lander", model: null, start: "2026-11-01T10:00:00.000Z", end: "2026-11-01T10:10:00.000Z", durationSeconds: null });
  recordRun(runLog, { ...rec, phase: null, role: "deployer", issue: null, pr: null, start: "2026-12-05T11:00:00.000Z", end: "2026-12-05T11:02:00.000Z" });
  recordRun(runLog, { ...rec, provider: "claude" }); // read from its transcripts instead
  fs.appendFileSync(runLog, "not json\n");
  const prices = { "gemini-4-neon": { input: 2, output: 12, cacheRead: 0.2 } };
  const runs = readRunLog(runLog, { prices });
  assert.equal(runs.length, 3);
  const [impl, land, dep] = runs;
  assert.equal(dep.role, "deployer");
  assert.ok(group(runs, "role").some((r) => r.key === "deployer" && r.runs === 1));
  assert.deepEqual([impl.provider, impl.role, impl.issue, impl.pr, impl.label, impl.messages, impl.activeMs], ["agy", "implementer", 51, 60, "agy:gemini", 7, 125500]);
  // input 4000 at 2, output 350 at 12, cache read 16000 at 0.2: 8000 + 4200 + 3200 per million
  assert.equal(impl.costUsd, 0.0154);
  assert.deepEqual([land.role, land.activeMs, land.costUsd, land.unpriced], ["lander", 600_000, null, ["agy"]]); // no model: unpriced, time from start and end
  assert.equal(readRunLog(runLog, { since: Date.parse("2026-12-01") }).length, 2);
  assert.equal(readRunLog(path.join(tmp, "missing.jsonl")).length, 0);
  const config = { root: "/x/repo", worktreeDir: ".worktrees", stats: { prices } };
  const all = collect(config, { projects: path.join(tmp, "none"), sessions: path.join(tmp, "none"), runLog });
  assert.deepEqual(group(all, "provider").map((r) => [r.key, r.runs]), [["agy", 3]]);
  assert.deepEqual(group(all, "role").map((r) => [r.key, r.runs]), [["implementer", 1], ["lander", 1], ["deployer", 1]]);
  fs.rmSync(tmp, { recursive: true, force: true });
});
