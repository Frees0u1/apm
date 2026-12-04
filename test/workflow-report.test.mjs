import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/hooks/overseer-guard.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { hasGuard, withGuard, withoutGuard } from "../workflow/lib/hooks.mjs";
import { extractReport, formatLine, NEXTS, recordLine, reportComment, reportSchema, ROUTES, routeOf, routingTable, statusOf } from "../workflow/lib/report.mjs";

const PKG = path.join(KIT_ROOT, "..");
const base = { v: 1, role: "implementer", issue: 12, pr: 34, status: "awaiting-approval", next: "verify", needs: null, summary: "Added the export button" };
const msg = (r, before = "Details for the PR.\n\n", after = "") => `${before}\`\`\`apm-report\n${JSON.stringify(r)}\n\`\`\`\n${after}`;

test("report: a valid block at the end parses to one routing line", () => {
  const { report, errors } = extractReport(msg(base));
  assert.deepEqual(errors, []);
  assert.equal(formatLine(report), "#12 implementer awaiting-approval -> verify");
  assert.equal(routeOf(report).next, "verify");
  const needs = { ...base, role: "lander", status: "needs-user", next: "maintainer", needs: "Merge conflict in\nconfig: keep A or B?" };
  assert.equal(formatLine(extractReport(msg(needs)).report), "#12 lander needs-user -> maintainer · needs: Merge conflict in config: keep A or B?");
  assert.equal(formatLine(extractReport(msg({ ...base, role: "setup", issue: null, pr: null, status: "ready", next: "none", summary: "doctor green" })).report), "setup setup ready -> none");
});

test("report: missing, repeated, trailing, malformed and off-enum blocks are rejected with the reason", () => {
  const cases = [
    ["no block", /no ```apm-report block/],
    [msg(base) + msg(base, ""), /2 ```apm-report blocks/],
    [msg(base, "", "PS: one more thing"), /must end the message/],
    ["```apm-report\n{nope}\n```", /not valid JSON/],
    [msg({ ...base, status: "pass" }), /status for implementer must be one of/],
    [msg({ ...base, role: "reviewer" }), /role must be one of/],
    [msg({ ...base, next: "maintainer" }), /next for implementer awaiting-approval must be verify/],
    [msg({ ...base, needs: "question?" }), /needs is the maintainer question/],
    [msg({ ...base, status: "needs-user", next: "maintainer" }), /needs is the maintainer question/],
    [msg({ ...base, summary: "x".repeat(121) }), /summary is one line/],
    [msg({ ...base, issue: null, pr: null }), /issue or pr is required/],
    [msg({ ...base, issue: "12" }), /positive integers or null/],
    [msg({ ...base, extra: 1 }), /unknown keys: extra/],
    [msg({ v: 1, role: "verifier" }), /missing keys/],
  ];
  for (const [text, re] of cases) {
    const { report, errors } = extractReport(text);
    assert.equal(report, null, text);
    assert.match(errors.join("; "), re);
  }
});

test("report: the committed JSON Schema is generated from the routing table", () => {
  const file = JSON.parse(fs.readFileSync(path.join(KIT_ROOT, "spec", "report.schema.json"), "utf8"));
  assert.deepEqual(file, reportSchema());
  for (const routes of Object.values(ROUTES)) for (const r of Object.values(routes)) assert.ok(NEXTS.includes(r.next));
});

test("routing: the overseer skill and the spec carry the exact table from code", () => {
  const table = routingTable();
  for (const rel of ["skills/apm-overseer/SKILL.md", "workflow/spec/report.md"]) assert.ok(fs.readFileSync(path.join(PKG, rel), "utf8").includes(table), `${rel} is out of date; paste routingTable()`);
  // Every status of every role routes somewhere, and roles cover the whole cast.
  assert.deepEqual(Object.keys(ROUTES), ["implementer", "verifier", "lander", "planner", "setup"]);
  assert.equal(ROUTES.verifier.fail.next, "implementer");
  assert.equal(ROUTES.implementer["awaiting-approval"].next, "verify");
});

test("agents.md: one line per agent; invalid twice becomes stuck; the agent id is kept", () => {
  let text = recordLine("", { ref: "#12", role: "implementer", status: "working", next: "none", id: "a1" }, "T1");
  text = recordLine(text, { ref: "#13", role: "implementer", status: "working", next: "none" }, "T1");
  text = recordLine(text, { ref: "#12", role: "implementer", status: "awaiting-approval", next: "verify" }, "T2");
  assert.deepEqual(text.trim().split("\n"), ["#13 implementer working -> none · since T1", "#12 implementer awaiting-approval -> verify · since T2 · id:a1"]);
  assert.equal(statusOf(text, "#12", "implementer"), "awaiting-approval");
  assert.equal(statusOf(text, "#12", "verifier"), null);
  assert.equal(statusOf(recordLine(text, { ref: "#12", role: "verifier", status: "invalid", next: "resend" }), "#12", "verifier"), "invalid");
});

test("report comment: marker first, message after", () => {
  assert.ok(reportComment(msg(base)).startsWith("<!-- apm:report -->\nDetails"));
});

test("overseer guard: denies edits, diffs and transcripts only for the overseer's own calls", () => {
  const env = { APM_ROLE: "overseer" };
  const call = (tool_name, tool_input, extra = {}) => decide({ tool_name, tool_input, ...extra }, env);
  assert.match(call("Edit", { file_path: "src/a.js" }), /orchestrate only/);
  assert.match(call("Bash", { command: "gh pr diff 34" }), /verifier/);
  assert.match(call("Bash", { command: "git -C .worktrees/issue-12 diff main" }), /verifier/);
  assert.match(call("Bash", { command: "git show HEAD" }), /verifier/);
  assert.match(call("Read", { file_path: "/home/u/.claude/projects/x/abc/subagents/agent-1.jsonl" }), /transcripts/);
  assert.match(call("Bash", { command: "tail -50 /tmp/claude/tasks/b1.output" }), /transcripts/);
  assert.match(call("Bash", { command: "cat ~/.local/state/apm/acme-widgets/logs/issue-3.log" }), /transcripts/);
  assert.equal(call("Bash", { command: "apm-flow status" }), null);
  assert.equal(call("Bash", { command: "gh issue view 12 --json labels" }), null);
  assert.equal(call("Read", { file_path: "AGENTS.md" }), null);
  // Subagents (implementers, verifiers) and sessions without the role are untouched.
  assert.equal(call("Edit", { file_path: "a.js" }, { agent_id: "x" }), null);
  assert.equal(decide({ tool_name: "Edit", tool_input: {} }, {}), null);
});

test("overseer guard: settings merge keeps other hooks and is idempotent", () => {
  const other = { matcher: "Bash", hooks: [{ type: "command", command: "my-hook" }] };
  const start = { model: "x", hooks: { PreToolUse: [other], Stop: [] } };
  const once = withGuard(start, "node guard/overseer-guard.mjs");
  assert.deepEqual(withGuard(once, "node guard/overseer-guard.mjs"), once);
  assert.ok(hasGuard(once));
  assert.equal(once.hooks.PreToolUse.length, 2);
  assert.deepEqual(withoutGuard(once), start);
  assert.deepEqual(withoutGuard(withGuard({}, "node overseer-guard.mjs")), {});
});

test("config: report.language", () => {
  const ok = "maintainers: [alice]\nlabels: []\n";
  assert.equal(parseConfig(ok).config.report.language, "en");
  assert.ok(!parseConfig(`${ok}report: {language: zh-CN}\n`).errors.some((e) => e.startsWith("report.language")));
  assert.ok(parseConfig(`${ok}report: {language: "Chinese please"}\n`).errors.some((e) => e.startsWith("report.language")));
});

test("reports: only maintainers, or bots under identity app, can post one", async () => {
  const { latestReport, trustedReport } = await import("../workflow/lib/report.mjs");
  const body = `<!-- apm:report -->\n${msg(base)}`;
  const human = { maintainers: ["alice"], identity: "human" };
  const forged = { body: body.replace("verify", "maintainer"), login: "mallory", bot: false };
  assert.ok(trustedReport({ body, login: "Alice", bot: false }, human));
  assert.ok(!trustedReport(forged, human));
  assert.ok(!trustedReport({ body, login: "some-app[bot]", bot: true }, human));
  assert.ok(trustedReport({ body, login: "agent-app[bot]", bot: true }, { ...human, identity: "app" }));
  assert.ok(!trustedReport({ body: "plain text", login: "alice", bot: false }, human));
  // A stranger's newer forgery does not hide the real report.
  assert.equal(latestReport([{ body, login: "alice", bot: false }, forged], human), body);
  assert.equal(latestReport([forged], human), "");
});

test("dispatcher: a report must come from the role of the phase that ran", async () => {
  const { reportFor } = await import("../workflow/lib/dispatch.mjs");
  assert.ok(reportFor({ phase: "implement" }, msg(base)).report);
  assert.ok(reportFor({ phase: "revise" }, msg(base)).report);
  const r = reportFor({ phase: "land" }, msg(base));
  assert.equal(r.report, null);
  assert.match(r.errors[0], /role implementer does not match the land phase \(expected lander\)/);
  assert.ok(reportFor({ phase: "land" }, msg({ ...base, role: "lander", status: "done", next: "none" })).report);
});

test("rate limits: only real limit lines at the end of the run count", async () => {
  const { isRateLimited } = await import("../workflow/lib/protocol.mjs");
  assert.ok(isRateLimited("working...\nClaude AI usage limit reached|1733300000"));
  assert.ok(isRateLimited("x\nYou've hit your usage limit. Try again at 11:18 PM.\n"));
  assert.ok(isRateLimited("x\nAPI Error: 429 Too Many Requests"));
  assert.ok(isRateLimited('x\n{"type":"error","error":{"type":"rate_limit_error"}}'));
  // Discussing quotas or 429s, or an old limit followed by more work, is not a limit.
  assert.ok(!isRateLimited("Added the quota guard and a test for HTTP 429 handling.\nAll tests pass."));
  assert.ok(!isRateLimited(["usage limit reached", ...Array(20).fill("kept working")].join("\n")));
});

test("providers: the defaults keep permission checks and the sandbox on", async () => {
  const { isUnsandboxed, PROVIDERS } = await import("../workflow/lib/providers.mjs");
  for (const p of Object.values(PROVIDERS)) {
    assert.ok(!isUnsandboxed(p.command));
    assert.ok(!isUnsandboxed(p.review.command));
  }
  assert.ok(isUnsandboxed(["claude", "-p", "x", "--dangerously-skip-permissions"]));
});
