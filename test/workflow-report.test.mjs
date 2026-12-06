import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/hooks/overseer-guard.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { hasGuard, withGuard, withoutGuard } from "../workflow/lib/hooks.mjs";
import { isReportComment, extractReport, formatLine, HEAD_PLACEHOLDER, latestReport, missEntry, needsHead, NEXTS, recordLine, reportComment, reportSchema, reportTemplate, ROUTES, routeOf, routingTable, statusOf } from "../workflow/lib/report.mjs";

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
  assert.equal(formatLine(extractReport(msg({ ...base, role: "deployer", issue: null, pr: null, status: "succeeded", next: "none", summary: "deployed v0.6.1" })).report), "deployer deployer succeeded -> none");
  assert.equal(formatLine(extractReport(msg({ ...base, role: "deployer", issue: null, pr: null, status: "succeeded", next: "none", deploy: "dep-2026-01", summary: "deployed v0.6.1" })).report), "deploy:dep-2026-01 deployer succeeded -> none");
  assert.equal(formatLine(extractReport(msg({ ...base, role: "deployer", issue: null, pr: null, status: "failed", next: "retry", summary: "healthcheck timed out" })).report), "deployer deployer failed -> retry");
  assert.equal(formatLine(extractReport(msg({ ...base, role: "deployer", issue: null, pr: null, status: "needs-user", next: "maintainer", needs: "Approve rollback?", summary: "smoke check failed" })).report), "deployer deployer needs-user -> maintainer · needs: Approve rollback?");
  assert.ok(extractReport(reportTemplate("deployer", "succeeded")).report);
  assert.equal(extractReport(reportTemplate("deployer", "succeeded", { deploy: "dep-42" })).report.deploy, "dep-42");
  assert.throws(() => reportTemplate("implementer", "awaiting-approval", { issue: 1, deploy: "dep-42" }), /--deploy is only for the deployer/);
});

test("report: missing, malformed and off-enum blocks are rejected with the reason", () => {
  const cases = [
    ["no block", /no ```apm-report block/],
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
    [msg({ ...base, deploy: "dep-1" }), /deploy is only for the deployer/],
    [msg({ ...base, role: "deployer", issue: null, pr: null, status: "succeeded", next: "none", deploy: "bad id!" }), /deploy is the deployment id/],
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
  const implRule = file.allOf.find((r) => r.if.properties.role.const === "implementer");
  assert.deepEqual(implRule.then.not, { anyOf: [{ required: ["head"] }, { required: ["deploy"] }] });
  const depRule = file.allOf.find((r) => r.if.properties.role.const === "deployer");
  assert.deepEqual(depRule.then.not, { required: ["head"] });
  const verRule = file.allOf.find((r) => r.if.properties.role.const === "verifier");
  assert.deepEqual(verRule.then.not, { required: ["deploy"] });
  for (const routes of Object.values(ROUTES)) for (const r of Object.values(routes)) assert.ok(NEXTS.includes(r.next));
});

test("routing: the overseer skill and the spec carry the exact table from code", () => {
  const table = routingTable();
  for (const rel of ["skills/apm-overseer/SKILL.md", "workflow/spec/report.md"]) assert.ok(fs.readFileSync(path.join(PKG, rel), "utf8").includes(table), `${rel} is out of date; paste routingTable()`);
  // Every status of every role routes somewhere, and roles cover the whole cast.
  assert.deepEqual(Object.keys(ROUTES), ["implementer", "verifier", "lander", "planner", "deployer", "setup"]);
  assert.equal(ROUTES.verifier.fail.next, "implementer");
  assert.equal(ROUTES.implementer["awaiting-approval"].next, "verify");
  // A lander that changed the PR after approval sends it back through verification and approval.
  assert.equal(ROUTES.lander["awaiting-approval"].next, "verify");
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

test("agents.md: the provider is written once and kept, like the id", () => {
  let text = recordLine("", { ref: "#12", role: "implementer", status: "working", next: "none", id: "a1", provider: "agy:gemini" }, "T1");
  text = recordLine(text, { ref: "#12", role: "implementer", status: "awaiting-approval", next: "verify" }, "T2");
  assert.equal(text, "#12 implementer awaiting-approval -> verify · since T2 · id:a1 · provider:agy:gemini\n");
  text = recordLine(text, { ref: "#12", role: "implementer", status: "done", next: "none", provider: "claude" }, "T3");
  assert.match(text, / · provider:claude\n$/);
  // A new agent on the same line does not inherit the old agent's provider.
  assert.equal(recordLine(text, { ref: "#12", role: "implementer", status: "running", next: "report", id: "a2" }, "T4"), "#12 implementer running -> report · since T4 · id:a2\n");
  assert.deepEqual(missEntry("invalid", "#12", "verifier", "v1", "codex"), { ref: "#12", role: "verifier", status: "stuck", next: "maintainer", id: "v1", provider: "codex" });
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

test("reports: only maintainers, or the App under identity app, can post one", async () => {
  const { latestReport, trustedReport } = await import("../workflow/lib/report.mjs");
  const body = `<!-- apm:report -->\n${msg(base)}`;
  const human = { maintainers: ["alice"], identity: "human" };
  const forged = { body: body.replace("verify", "maintainer"), login: "mallory", bot: false };
  assert.ok(trustedReport({ body, login: "Alice", bot: false }, human));
  assert.ok(!trustedReport(forged, human));
  assert.ok(!trustedReport({ body, login: "some-app[bot]", bot: true }, human));
  const app = { ...human, identity: "app", appSlug: "agent-app" };
  assert.ok(trustedReport({ body, login: "agent-app[bot]", bot: true }, app));
  assert.ok(!trustedReport({ body, login: "other-app[bot]", bot: true }, app)); // another bot is not the App
  assert.ok(!trustedReport({ body, login: "agent-app[bot]", bot: false }, app)); // a user named like the bot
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
  const standalone = { phase: "land", issue: null, pr: 53 };
  const done = { ...base, role: "lander", status: "done", next: "none", issue: null, pr: 53 };
  assert.ok(reportFor(standalone, msg(done)).report);
  assert.equal(reportFor(standalone, msg({ ...done, pr: 54 })).report, null);
});

test("dispatcher: a lander that changed the PR after approval hands it back for approval", async () => {
  const { reportFor } = await import("../workflow/lib/dispatch.mjs");
  const { stateAfter } = await import("../workflow/lib/protocol.mjs");
  const back = reportFor({ phase: "land" }, msg({ ...base, role: "lander", status: "awaiting-approval", next: "verify" })).report;
  assert.ok(back);
  assert.equal(stateAfter(back.status), "PendingReview");
  assert.equal(formatLine(back), "#12 lander awaiting-approval -> verify");
  assert.match(reportTemplate("lander", "awaiting-approval", { pr: 34 }), /"next": "verify"/);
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

test("blocker (c): the last block counts, after quoted examples and before trailing Codex output, with CRLF", () => {
  const example = { ...base, issue: 1, summary: "an example quoted from the skill" };
  const out = [msg(example, "skill text\n"), "working...\n", msg(base, ""), "tokens used: 12,345\n", "[2026-12-04T10:00:00] codex exited\n"].join("");
  assert.equal(formatLine(extractReport(out).report), "#12 implementer awaiting-approval -> verify");
  assert.equal(extractReport(out.replace(/\n/g, "\r\n")).report?.issue, 12);
  assert.match(extractReport(msg(base) + "```apm-report\n{oops}\n```").errors[0], /not valid JSON/);
});

test("blocker (b): misses are per agent; stuck stays stuck", () => {
  assert.equal(missEntry(null, "#7", "implementer").status, "invalid");
  assert.equal(missEntry("awaiting-approval", "#7", "implementer").status, "invalid");
  assert.equal(missEntry("invalid", "#7", "implementer").status, "stuck");
  assert.equal(missEntry("stuck", "#7", "implementer").status, "stuck");
  let ledger = recordLine("", missEntry(null, "#7", "implementer"), "T1");
  ledger = recordLine(ledger, missEntry(statusOf(ledger, "#8", "implementer"), "#8", "implementer"), "T2");
  assert.equal(statusOf(ledger, "#7", "implementer"), "invalid");
  assert.equal(statusOf(ledger, "#8", "implementer"), "invalid");
});

test("blocker (d): the newest report wins across the issue and its PR", () => {
  const config = { maintainers: ["alice"], identity: "human" };
  const at = (s) => `2026-12-04T10:00:${s}Z`;
  const issueThread = [{ body: `<!-- apm:report -->\n${msg({ ...base, pr: null, status: "needs-user", next: "maintainer", needs: "A or B?" })}`, login: "alice", bot: false, at: at("10") }];
  const prThread = [{ body: `<!-- apm:report -->\n${msg(base)}`, login: "alice", bot: false, at: at("20") }];
  assert.equal(extractReport(latestReport([...prThread, ...issueThread], config)).report.status, "awaiting-approval");
  assert.equal(extractReport(latestReport(issueThread, config)).report.status, "needs-user");
});

test("blocker (a): a failed or needs-user run gets a blocker comment that a reply resumes", async () => {
  const { blockerFor, needsBlocker } = await import("../workflow/lib/dispatch.mjs");
  const { resumeSignal } = await import("../workflow/lib/protocol.mjs");
  const failed = { ...base, status: "failed", next: "retry", summary: "tests would not start" };
  assert.ok(needsBlocker(failed, []));
  assert.ok(needsBlocker({ ...base, status: "needs-user", next: "maintainer", needs: "A or B?" }, []));
  assert.ok(!needsBlocker(base, []));
  const comment = blockerFor(failed, "[claude] ");
  assert.ok(!needsBlocker(failed, [{ body: comment }]));
  assert.match(comment, /^<!-- apm:needs-user -->\n\[claude\] tests would not start\n\n\*\*Reason\*\*[\s\S]*\*\*Needed\*\*/);
  const items = [{ body: comment, login: "alice", bot: false, at: "2026-12-04T10:00:00Z" }, { body: "fixed the runner, try again", login: "alice", bot: false, at: "2026-12-04T11:00:00Z" }];
  assert.equal(resumeSignal(items, { maintainers: ["alice"], agents: ["claude"] })?.action, "revise");
});

test("blocker (e): watch excludes work as one quoted argument or several", async () => {
  const { freshSignals } = await import("../workflow/lib/watch.mjs");
  const sum = { toAct: [{ number: 420, signal: "land", kind: "pr" }, { number: 421, signal: "revise", kind: "pr" }], unanswered: [], ready: [] };
  const left = (ex) => freshSignals(sum, ex).filter((l) => /#42\d/.test(l));
  assert.deepEqual(left(["420:land 421:revise"]), []);
  assert.deepEqual(left(["420:land", "421:revise"]), []);
  assert.deepEqual(left(["420:land"]).length, 1);
});

test("guard: diffs through git global options and log -p are denied too", () => {
  const env = { APM_ROLE: "overseer" };
  for (const command of ["git --no-pager diff", "git -C x --no-pager show HEAD", "git log -p -3", "git log --patch main..x"]) assert.ok(decide({ tool_name: "Bash", tool_input: { command } }, env), command);
  for (const command of ["git log --oneline -5", "git status", "git push"]) assert.equal(decide({ tool_name: "Bash", tool_input: { command } }, env), null, command);
});

test("report parse fills in v and next; post stays strict", () => {
  const block = (r) => "```apm-report\n" + JSON.stringify(r) + "\n```";
  const bare = { role: "verifier", issue: 3, pr: 4, status: "pass", needs: null, summary: "ok", head: "a".repeat(40) };
  assert.match(extractReport(block(bare)).errors.join(), /missing keys: v, next/);
  assert.deepEqual(extractReport(block(bare), { lenient: true }).report, { v: 1, next: "maintainer", ...bare });
  assert.match(extractReport(block({ ...bare, next: "implementer" }), { lenient: true }).errors.join(), /next for verifier pass must be maintainer/);
  assert.match(extractReport(block({ ...bare, v: 2 }), { lenient: true }).errors.join(), /v must be 1/);
});

test("report template prints a valid block for every role and status", () => {
  for (const [role, statuses] of Object.entries(ROUTES))
    for (const status of Object.keys(statuses)) {
      const head = needsHead({ role, status }) ? { head: "b".repeat(40) } : {};
      const out = extractReport(reportTemplate(role, status, role === "setup" ? {} : { issue: 7, ...head }));
      assert.deepEqual(out.errors, [], `${role} ${status}`);
      assert.equal(out.report.next, statuses[status].next);
    }
  assert.throws(() => reportTemplate("implementer", "pass", { issue: 1 }), /status for implementer/);
  assert.throws(() => reportTemplate("boss", "done"), /role must be one of/);
  assert.throws(() => reportTemplate("implementer", "failed"), /issue or pr is required/);
  // Without --head a verifier's pass or fail gets a placeholder to replace, which is not a valid block yet.
  const filled = reportTemplate("verifier", "fail", { pr: 4 });
  assert.ok(filled.includes(HEAD_PLACEHOLDER));
  assert.match(extractReport(filled).errors.join(), /head is the full SHA/);
  assert.ok(!reportTemplate("verifier", "needs-user", { pr: 4 }).includes('"head"'));
  assert.throws(() => reportTemplate("implementer", "awaiting-approval", { issue: 1, head: "c".repeat(40) }), /only for the verifier/);
});

test("report head: required on a verifier's pass and fail, a full lowercase SHA, and only for the verifier", () => {
  const block = (r) => "```apm-report\n" + JSON.stringify(r) + "\n```";
  const v = { v: 1, role: "verifier", issue: null, pr: 4, next: "maintainer", needs: null, summary: "ok" };
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(extractReport(block({ ...v, status: "pass", head: sha })).errors, []);
  assert.deepEqual(extractReport(block({ ...v, status: "fail", next: "implementer", head: sha })).errors, []);
  assert.match(extractReport(block({ ...v, status: "pass" })).errors.join(), /head is the full SHA/);
  assert.match(extractReport(block({ ...v, status: "fail", next: "implementer" })).errors.join(), /head is the full SHA/);
  for (const bad of [sha.slice(0, 7), sha.toUpperCase(), `${sha}0`, 42, null]) assert.match(extractReport(block({ ...v, status: "pass", head: bad })).errors.join(), /head is the full SHA/, String(bad));
  // Optional on the verifier's other statuses; never on another role.
  assert.deepEqual(extractReport(block({ ...v, status: "needs-user", needs: "which?", head: sha })).errors, []);
  assert.deepEqual(extractReport(block({ ...v, status: "failed", next: "retry" })).errors, []);
  const impl = { v: 1, role: "implementer", issue: 1, pr: 4, status: "awaiting-approval", next: "verify", needs: null, summary: "ok" };
  assert.match(extractReport(block({ ...impl, head: sha })).errors.join(), /head is only for the verifier/);
});

test("isReportComment: apm:report among the leading marker lines, not further down", () => {
  assert.equal(isReportComment(reportComment("x")), true);
  assert.equal(isReportComment("<!-- apm:design-review -->\n<!-- apm:report -->\nx"), true);
  assert.equal(isReportComment("x\n<!-- apm:report -->"), false);
});

// Report correlation (issue #115): a new run never reads an older run's report; runId separates same-role runs.
test("selectReport: a report older than the run's start is stale, so a worker that posted nothing is missing", async () => {
  const { selectReport } = await import("../workflow/lib/report.mjs");
  const config = { maintainers: ["alice"], identity: "human" };
  const item = (r, at, run) => ({ body: `<!-- apm:report -->\n${msg(run ? { ...r, run } : r)}`, login: "alice", bot: false, at });
  const old = item(base, "2026-12-05T10:00:00Z");
  assert.equal(selectReport([old], config, { role: "implementer", since: "2026-12-05T11:00:00Z" }), "");
  assert.equal(selectReport([old], config, { role: "implementer", since: "2026-12-05T11:00:00Z", run: "r2" }), "");
  assert.equal(selectReport([old], config, { role: "implementer", since: "2026-12-05T09:00:00Z" }), old.body);
  // another role's newer report does not stand in for this role's
  const ver = item({ ...base, role: "verifier", status: "pass", next: "maintainer", head: "a".repeat(40) }, "2026-12-05T12:00:00Z");
  assert.equal(selectReport([old, ver], config, { role: "implementer", since: "2026-12-05T09:00:00Z" }), old.body);
  assert.equal(selectReport([old, ver], config, { role: "implementer", since: "2026-12-05T11:00:00Z" }), "");
  // no filters: the newest, as before
  assert.equal(selectReport([old, ver], config), ver.body);
});

test("selectReport: the run id picks each run's own report, back-to-back or overlapping", async () => {
  const { selectReport } = await import("../workflow/lib/report.mjs");
  const config = { maintainers: ["alice"], identity: "human" };
  const item = (summary, at, run) => ({ body: `<!-- apm:report -->\n${msg({ ...base, summary, ...(run ? { run } : {}) })}`, login: "alice", bot: false, at });
  const a = item("run a", "2026-12-05T12:00:00Z", "ra");
  const b = item("run b", "2026-12-05T12:05:00Z", "rb");
  const since = "2026-12-05T11:00:00Z";
  assert.equal(selectReport([a, b], config, { role: "implementer", since, run: "ra" }), a.body); // b is newer, but not a's
  assert.equal(selectReport([a, b], config, { role: "implementer", since, run: "rb" }), b.body);
  assert.equal(selectReport([a], config, { role: "implementer", since, run: "rb" }), ""); // b has posted nothing
  // a report naming this run beats a legacy one posted later
  const legacy = item("legacy", "2026-12-05T12:10:00Z");
  assert.equal(selectReport([a, legacy], config, { role: "implementer", since, run: "ra" }), a.body);
});

test("selectReport: legacy reports without a run parse by time and role; a malformed block in the window is invalid, not missing", async () => {
  const { selectReport } = await import("../workflow/lib/report.mjs");
  const config = { maintainers: ["alice"], identity: "human" };
  const legacy = { body: `<!-- apm:report -->\n${msg(base)}`, login: "alice", bot: false, at: "2026-12-05T12:00:00Z" };
  assert.equal(extractReport(legacy.body).report.run, undefined);
  assert.equal(selectReport([legacy], config, { role: "implementer", since: "2026-12-05T11:00:00Z", run: "r1" }), legacy.body);
  const broken = { body: "<!-- apm:report -->\n```apm-report\n{nope\n```", login: "alice", bot: false, at: "2026-12-05T12:01:00Z" };
  assert.equal(selectReport([broken], config, { role: "implementer", since: "2026-12-05T11:00:00Z" }), broken.body);
  assert.equal(selectReport([legacy, broken], config, { role: "implementer", since: "2026-12-05T11:00:00Z" }), legacy.body);
  // a forged report from a stranger never counts
  assert.equal(selectReport([{ ...legacy, login: "mallory" }], config, { role: "implementer" }), "");
});

test("report run: optional in the block, validated, set by withRun and refused when it names another run", async () => {
  const { withRun, validateReport } = await import("../workflow/lib/report.mjs");
  assert.deepEqual(validateReport({ ...base, run: "abc123" }), []);
  assert.ok(validateReport({ ...base, run: "bad run!" }).length);
  assert.ok(validateReport({ ...base, run: 5 }).length);
  const posted = withRun(msg(base), "r-9");
  assert.equal(extractReport(posted).report.run, "r-9");
  assert.match(posted, /^Details for the PR\./);
  assert.equal(withRun(msg({ ...base, run: "r-9" }), "r-9").includes('"run": "r-9"'), true);
  assert.throws(() => withRun(msg({ ...base, run: "other" }), "r-9"), /names run other/);
  assert.equal(withRun("no block", "r-9"), "no block");
});

test("agents.md: the run id is written on the running line and dropped by the recorded report; a missed report keeps it", () => {
  const running = recordLine("", { ref: "#5", role: "implementer", status: "running", next: "report", id: "a1", run: "ra", pid: 9 }, "2026-12-05T12:00:00Z");
  assert.equal(running, "#5 implementer running -> report · since 2026-12-05T12:00:00Z · id:a1 · run:ra · pid:9\n");
  const done = recordLine(running, { ref: "#5", role: "implementer", status: "awaiting-approval", next: "verify" }, "2026-12-05T13:00:00Z");
  assert.ok(!done.includes("run:"));
  assert.equal(missEntry(null, "#5", "implementer", "a1", undefined, "ra").run, "ra");
  assert.ok(!("run" in missEntry(null, "#5", "implementer", "a1", undefined, undefined)));
});

test("selectReport: a malformed block of another role or run is not this agent's, so its own report is missing", async () => {
  const { selectReport } = await import("../workflow/lib/report.mjs");
  const config = { maintainers: ["alice"], identity: "human" };
  const broken = (role, run) => ({ body: `<!-- apm:report -->\n\`\`\`apm-report\n{"role":"${role}"${run ? `,"run":"${run}"` : ""},\n\`\`\``, login: "alice", bot: false, at: "2026-12-05T12:00:00Z" });
  const o = { role: "verifier", since: "2026-12-05T11:00:00Z", run: "rv" };
  assert.equal(selectReport([broken("implementer")], config, o), "");
  assert.equal(selectReport([broken("verifier", "other")], config, o), "");
  assert.notEqual(selectReport([broken("verifier", "rv")], config, o), "");
});
