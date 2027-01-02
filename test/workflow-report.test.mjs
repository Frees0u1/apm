import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/hooks/supervisor-guard.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { hasGuard, withGuard, withoutGuard } from "../workflow/lib/hooks.mjs";
import { completeReport, isReportComment, extractReport, formatLine, HEAD_PLACEHOLDER, needsHead, NEXTS, reportComment, reportDetails, reportSchema, reportTemplate, ROUTES, routeOf, routingTable, selectReport, selectReportItem, validateReport } from "../workflow/lib/report.mjs";

const PKG = path.join(KIT_ROOT, "..");
const base = { v: 1, role: "implementer", issue: 12, pr: 34, status: "awaiting-approval", next: "verify", needs: null, summary: "Added the export button" };
const msg = (r, before = "Details for the PR.\n\n", after = "") => `${before}\`\`\`apm-report\n${JSON.stringify(r)}\n\`\`\`\n${after}`;

test("report: a valid block at the end parses to one routing line", () => {
  const { report, errors } = extractReport(msg(base));
  assert.deepEqual(errors, []);
  assert.equal(formatLine(report), "#12 implementer awaiting-approval -> verify");
  assert.equal(routeOf(report).next, "verify");
  const needs = { ...base, role: "verifier", status: "needs-user", next: "maintainer", needs: "Merge conflict in\nconfig: keep A or B?", head: "a".repeat(40) };
  assert.equal(formatLine(extractReport(msg(needs)).report), "#12 verifier needs-user -> maintainer · needs: Merge conflict in config: keep A or B?");
  assert.equal(formatLine(extractReport(msg({ ...base, role: "setup", issue: null, pr: null, status: "ready", next: "none", summary: "doctor green" })).report), "setup setup ready -> none");
});

test("report: missing, malformed and off-enum blocks are rejected with the reason", () => {
  const cases = [
    ["no block", /no ```apm-report block/],
    ["```apm-report\n{nope}\n```", /not valid JSON/],
    [msg({ ...base, status: "pass" }), /status for implementer must be one of/],
    [msg({ ...base, role: "boss" }), /role must be one of/],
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

const opts = [{ id: "A", label: "CSV", does: "Exports CSV." }, { id: "B", label: "JSON", does: "Exports JSON." }];
const ask = (role, extra) => ({ ...base, role, status: "needs-user", next: "maintainer", needs: "Which?", ...(role === "verifier" ? { head: "a".repeat(40) } : {}), ...extra });

test("report: options and recommend are valid on needs-user of implementer, planner and verifier", () => {
  for (const role of ["implementer", "planner", "verifier"]) {
    const { report, errors } = extractReport(msg(ask(role, { options: opts, recommend: "B" })));
    assert.deepEqual(errors, [], role);
    assert.equal(report.recommend, "B");
  }
  assert.deepEqual(extractReport(msg(ask("implementer", { options: opts }))).errors, []);
  assert.deepEqual(extractReport(msg(ask("implementer", {}))).errors, []);
});

test("report: an implementer's option may carry subscribe; nobody else's, and only well-formed (#639)", () => {
  const withSub = (subscribe, role = "implementer") => ask(role, { options: [{ ...opts[0], subscribe }, opts[1]] });
  for (const s of [{ signal: "main-green", target: null }, { signal: "main-green" }, { signal: "issue-closed", target: 5 }, { signal: "pr-merged", target: 6 }, { signal: "pr-closed", target: 6 }, { signal: "pr-ci-finished", target: 7 }]) {
    assert.deepEqual(extractReport(msg(withSub(s))).errors, [], JSON.stringify(s));
  }
  for (const s of [{ signal: "nope" }, { signal: "pr-merged" }, { signal: "pr-merged", target: 1.5 }, { signal: "main-green", target: 3 }, { signal: "issue-closed", target: 0 }, "main-green", { signal: "main-green", x: 1 }]) {
    assert.match(extractReport(msg(withSub(s))).errors.join("; "), /subscribe/, JSON.stringify(s));
  }
  for (const role of ["planner", "verifier"]) assert.deepEqual(extractReport(msg(withSub({ signal: "main-green" }, role))).errors, [], role);
  const done = completeReport({ ...ask("implementer"), options: [{ ...opts[0], subscribe: null }, { ...opts[1], subscribe: { signal: "main-green", target: null } }] });
  assert.equal("subscribe" in done.options[0], false);
  assert.deepEqual(done.options[1].subscribe, { signal: "main-green", target: null });
});

test("report: a failed planner, reviewer or verifier report may subscribe; nothing else may (#635)", () => {
  const failed = (role, extra = {}) => ({ v: 1, role, issue: role === "planner" ? 5 : 12, pr: role === "planner" ? null : 30, status: "failed", next: role === "reviewer" ? "review" : "retry", needs: null, summary: "s", ...extra });
  for (const s of [{ signal: "main-green", target: null }, { signal: "main-green" }, { signal: "pr-merged", target: 6 }, { signal: "pr-ci-finished", target: 7 }, { signal: "issue-closed", target: 5 }]) {
    for (const role of ["planner", "reviewer", "verifier"]) assert.deepEqual(validateReport(failed(role, { subscribe: s })), [], `${role} ${JSON.stringify(s)}`);
  }
  for (const s of [{ signal: "nope" }, { signal: "pr-merged" }, { signal: "pr-merged", target: 1.5 }, { signal: "main-green", target: 3 }, "main-green", { signal: "main-green", x: 1 }]) {
    assert.match(validateReport(failed("verifier", { subscribe: s })).join("; "), /subscribe/, JSON.stringify(s));
  }
  // Not on another status, and not on an implementer's report.
  assert.match(validateReport({ ...failed("verifier", { subscribe: { signal: "main-green" } }), status: "needs-user", next: "maintainer", needs: "q" }).join("; "), /subscribe is only on a failed/);
  assert.match(validateReport(failed("implementer", { subscribe: { signal: "main-green" }, next: "retry" })).join("; "), /subscribe is only on a failed/);
  // A null subscribe (Codex's strict schema) is none.
  assert.equal("subscribe" in completeReport(failed("planner", { subscribe: null })), false);
  assert.deepEqual(completeReport(failed("planner", { subscribe: { signal: "main-green", target: null } })).subscribe, { signal: "main-green", target: null });
});

test("report: options and recommend are rejected elsewhere and when malformed", () => {
  const six = "ABCDEF".split("").map((id) => ({ id, label: id, does: id }));
  const cases = [
    [{ ...base, options: opts }, /only on a needs-user report/],
    [{ ...base, recommend: "A" }, /only on a needs-user report/],
    [ask("reviewer", { options: opts }), /status for reviewer|only on a needs-user/],
    [ask("setup", { options: opts }), /only on a needs-user report/],
    [ask("implementer", { options: opts.slice(0, 1) }), /2-6/],
    [ask("implementer", { options: [...six, { id: "A", label: "x", does: "y" }] }), /2-6/],
    [ask("implementer", { options: "A" }), /2-6/],
    [ask("implementer", { options: [opts[0], { id: "B", label: "JSON" }] }), /options\[1\]/],
    [ask("implementer", { options: [opts[0], { ...opts[1], extra: 1 }] }), /options\[1\]/],
    [ask("implementer", { options: [opts[0], { ...opts[1], label: " " }] }), /options\[1\]/],
    [ask("implementer", { options: [opts[0], { ...opts[1], id: "G" }] }), /options\[1\]/],
    [ask("implementer", { options: [opts[0], { ...opts[1], id: "A" }] }), /repeats id A/],
    [ask("implementer", { recommend: "A" }), /recommend needs options/],
    [ask("implementer", { options: opts, recommend: "C" }), /recommend is the id/],
    [ask("implementer", { options: opts, recommend: null }), /recommend is the id/],
  ];
  for (const [r, re] of cases) {
    const { report, errors } = extractReport(msg(r));
    assert.equal(report, null, JSON.stringify(r));
    assert.match(errors.join("; "), re);
  }
});

test("report: a lenient read drops null options and recommend", () => {
  const nulls = JSON.stringify({ ...ask("planner", {}), options: null, recommend: null, head: null });
  const { report, errors } = extractReport(nulls, { lenient: true });
  assert.deepEqual(errors, []);
  assert.equal("options" in report, false);
  assert.equal("recommend" in report, false);
  const empty = JSON.stringify({ ...base, head: null, options: [], recommend: "" });
  const r2 = extractReport(empty, { lenient: true });
  assert.deepEqual(r2.errors, []);
  assert.equal("options" in r2.report || "recommend" in r2.report, false);
});

test("report: the JSON Schema links recommend to options and recommendWhy to recommend", () => {
  assert.deepEqual(reportSchema().dependentRequired, { recommend: ["options"], recommendWhy: ["recommend"] });
});

test("report: option pros, cons and recommendWhy are accepted on a needs-user report", () => {
  const rich = [{ ...opts[0], pros: ["fast"], cons: ["flat", "lossy", "old"] }, { ...opts[1], pros: ["full"] }];
  const { report, errors } = extractReport(msg(ask("implementer", { options: rich, recommend: "B", recommendWhy: "Keeps all data." })));
  assert.deepEqual(errors, []);
  assert.deepEqual(report.options[0].cons, ["flat", "lossy", "old"]);
  assert.equal(report.recommendWhy, "Keeps all data.");
  // A report without the new fields stays valid.
  assert.deepEqual(extractReport(msg(ask("implementer", { options: opts, recommend: "A" }))).errors, []);
});

test("report: pros, cons and recommendWhy are rejected when malformed or elsewhere", () => {
  const cases = [
    [ask("implementer", { options: [{ ...opts[0], pros: [] }, opts[1]] }), /pros and \.cons/],
    [ask("implementer", { options: [{ ...opts[0], cons: ["a", "b", "c", "d"] }, opts[1]] }), /pros and \.cons/],
    [ask("implementer", { options: [{ ...opts[0], pros: [" "] }, opts[1]] }), /pros and \.cons/],
    [ask("implementer", { options: [{ ...opts[0], pros: "fast" }, opts[1]] }), /pros and \.cons/],
    [ask("implementer", { options: opts, recommendWhy: "x" }), /recommendWhy needs recommend/],
    [ask("implementer", { options: opts, recommend: "A", recommendWhy: "" }), /recommendWhy is a non-empty/],
    [{ ...base, recommendWhy: "x" }, /only on a needs-user report/],
    [{ ...base, options: opts }, /only on a needs-user report/],
  ];
  for (const [r, re] of cases) {
    const { report, errors } = extractReport(msg(r));
    assert.equal(report, null, JSON.stringify(r));
    assert.match(errors.join("; "), re);
  }
});

test("report: a lenient read treats null or empty pros, cons and recommendWhy as absent", () => {
  const raw = JSON.stringify({ ...ask("implementer", { options: [{ ...opts[0], pros: null, cons: [] }, { ...opts[1], pros: ["full"], cons: null, subscribe: null }], recommend: "B", recommendWhy: "" }) });
  const { report, errors } = extractReport(raw, { lenient: true });
  assert.deepEqual(errors, []);
  assert.equal("recommendWhy" in report, false);
  assert.equal("pros" in report.options[0] || "cons" in report.options[0], false);
  assert.deepEqual(report.options[1].pros, ["full"]);
  assert.equal("cons" in report.options[1] || "subscribe" in report.options[1], false);
  const nul = extractReport(JSON.stringify(ask("planner", { options: opts, recommend: "A", recommendWhy: null })), { lenient: true });
  assert.deepEqual(nul.errors, []);
  assert.equal("recommendWhy" in nul.report, false);
});

test("report: findingResults on an implementer handover (#2916 AC-1)", () => {
  const ok = (r) => validateReport(r);
  const fr = (findingResults, extra = {}) => ({ ...base, findingResults, ...extra });
  assert.deepEqual(ok(base), [], "absent is valid");
  assert.deepEqual(ok(fr([{ id: "r1:f1", status: "fixed" }, { id: "run:with:colons:b2", status: "rejected", reason: "the scenario is wrong" }])), []);
  assert.deepEqual(ok(fr([{ id: "r1:f1", status: "fixed", reason: "done" }])), []);
  assert.deepEqual(ok(fr([], { status: "design-review", next: "maintainer" })), []);
  assert.match(ok(fr([{ id: "r1:f1", status: "rejected" }])).join(), /needs a non-empty reason/);
  assert.match(ok(fr([{ id: "r1:f1", status: "rejected", reason: "  " }])).join(), /needs a non-empty reason/);
  assert.match(ok(fr([{ id: "r1:f1", status: "fixed" }, { id: "r1:f1", status: "fixed" }])).join(), /repeats id r1:f1/);
  for (const bad of [{ id: "r1:x1", status: "fixed" }, { id: "r1:f0", status: "fixed" }, { id: "f1", status: "fixed" }, { id: "r1:f1", status: "open" }, { id: "r1:f1", status: "fixed", reason: 3 }, { id: "r1:f1", status: "fixed", extra: 1 }, "r1:f1"]) assert.equal(ok(fr([bad])).length, 1, JSON.stringify(bad));
  assert.match(ok(fr("x")).join(), /findingResults is a list/);
  // Only an implementer awaiting-approval or design-review report carries it.
  assert.match(ok(fr([], { status: "needs-user", next: "maintainer", needs: "Which?" })).join(), /only on an awaiting-approval or design-review/);
  assert.match(ok({ ...base, role: "verifier", status: "pass", next: "maintainer", head: "a".repeat(40), findingResults: [] }).join(), /only on an awaiting-approval or design-review/);
  // completeReport: Codex's strict schema sends nulls.
  const done = completeReport({ ...fr(null) });
  assert.equal("findingResults" in done, false);
  assert.equal("findingResults" in completeReport(fr([])), false);
  const raw = JSON.stringify(fr([{ id: "r1:f1", status: "fixed", reason: null }, { id: "r1:f2", status: "rejected", reason: "no" }]));
  const { report, errors } = extractReport(raw, { lenient: true });
  assert.deepEqual(errors, []);
  assert.deepEqual(report.findingResults, [{ id: "r1:f1", status: "fixed" }, { id: "r1:f2", status: "rejected", reason: "no" }]);
});

test("report: the committed JSON Schema is generated from the routing table", () => {
  const file = JSON.parse(fs.readFileSync(path.join(KIT_ROOT, "spec", "report.schema.json"), "utf8"));
  assert.deepEqual(file, reportSchema());
  for (const routes of Object.values(ROUTES)) for (const r of Object.values(routes)) assert.ok(NEXTS.includes(r.next));
});

test("routing: the spec carries the exact table from code", () => {
  const table = routingTable();
  for (const rel of ["workflow/spec/report.md"]) assert.ok(fs.readFileSync(path.join(PKG, rel), "utf8").includes(table), `${rel} is out of date; paste routingTable()`);
  // Every status of every role routes somewhere, and roles cover the whole cast.
  // No lander: the engine merges (merge.mjs), so no role reports a merge and nothing routes to an escalation.
  assert.deepEqual(Object.keys(ROUTES), ["implementer", "verifier", "planner", "reviewer", "setup"]);
  assert.equal(ROUTES.verifier.fail.next, "implementer");
  assert.equal(ROUTES.implementer["awaiting-approval"].next, "verify");
  assert.ok(!NEXTS.includes("escalate"));
});

test("report comment: marker first, message after", () => {
  assert.ok(reportComment(msg(base)).startsWith("<!-- apm:report -->\nDetails"));
});

test("supervisor guard: denies edits, diffs and transcripts only for the supervisor's own calls", () => {
  const env = { APM_ROLE: "supervisor" };
  const call = (tool_name, tool_input, extra = {}) => decide({ tool_name, tool_input, ...extra }, env);
  assert.match(call("Edit", { file_path: "src/a.js" }), /supervise only/);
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

test("supervisor guard: settings merge keeps other hooks and is idempotent", () => {
  const other = { matcher: "Bash", hooks: [{ type: "command", command: "my-hook" }] };
  const start = { model: "x", hooks: { PreToolUse: [other], Stop: [] } };
  const once = withGuard(start, "node guard/supervisor-guard.mjs");
  assert.deepEqual(withGuard(once, "node guard/supervisor-guard.mjs"), once);
  assert.ok(hasGuard(once));
  assert.equal(once.hooks.PreToolUse.length, 2);
  assert.deepEqual(withoutGuard(once), start);
  assert.deepEqual(withoutGuard(withGuard({}, "node supervisor-guard.mjs")), {});
});

test("config: report.language", () => {
  const ok = "maintainers: [alice]\nlabels: []\n";
  assert.equal(parseConfig(ok).config.report.language, "en");
  assert.ok(!parseConfig(`${ok}report: {language: zh-CN}\n`).errors.some((e) => e.startsWith("report.language")));
  assert.ok(parseConfig(`${ok}report: {language: "Chinese please"}\n`).errors.some((e) => e.startsWith("report.language")));
});

test("reports: only maintainers, or the App under identity app, can post one", async () => {
  const { trustedReport } = await import("../workflow/lib/report.mjs");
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
  assert.equal(selectReport([{ body, login: "alice", bot: false }, forged], human), body);
  assert.equal(selectReportItem([{ body, login: "alice", bot: false }, forged], human)?.body, body);
  assert.equal(selectReport([forged], human), "");
  assert.equal(selectReportItem([forged], human), null);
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

test("blocker (d): the newest report wins across the issue and its PR", () => {
  const config = { maintainers: ["alice"], identity: "human" };
  const at = (s) => `2026-12-04T10:00:${s}Z`;
  const issueThread = [{ body: `<!-- apm:report -->\n${msg({ ...base, pr: null, status: "needs-user", next: "maintainer", needs: "A or B?" })}`, login: "alice", bot: false, at: at("10") }];
  const prThread = [{ body: `<!-- apm:report -->\n${msg(base)}`, login: "alice", bot: false, at: at("20") }];
  assert.equal(extractReport(selectReport([...prThread, ...issueThread], config)).report.status, "awaiting-approval");
  assert.equal(extractReport(selectReport(issueThread, config)).report.status, "needs-user");
  assert.equal(selectReportItem([...prThread, ...issueThread], config)?.at, at("20"));
});

test("reportDetails: returns only text before the last apm-report block", () => {
  const text = `First\n${msg(base, "Middle\n", "After\n")}`;
  assert.equal(reportDetails(text), "First\nMiddle\n");
  assert.equal(reportDetails(JSON.stringify(base)), "");
});

test("guard: diffs through git global options and log -p are denied too", () => {
  const env = { APM_ROLE: "supervisor" };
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
  // A verifier's needs-user holds only the head it names: the template asks for one too.
  assert.ok(reportTemplate("verifier", "needs-user", { pr: 4 }).includes(HEAD_PLACEHOLDER));
  assert.ok(reportTemplate("verifier", "needs-user", { pr: 4, head: "d".repeat(40) }).includes("d".repeat(40)));
  assert.ok(reportTemplate("implementer", "awaiting-approval", { issue: 1, head: "c".repeat(40) }).includes("c".repeat(40)), "the implementer may name its handover head");
  assert.throws(() => reportTemplate("planner", "planned", { issue: 1, head: "c".repeat(40) }), /only for the verifier, the implementer and the reviewer/);
});

test("report head: required on a verifier's pass and fail, optional for the implementer, a full lowercase SHA, never for other roles", () => {
  const block = (r) => "```apm-report\n" + JSON.stringify(r) + "\n```";
  const v = { v: 1, role: "verifier", issue: null, pr: 4, next: "maintainer", needs: null, summary: "ok" };
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(extractReport(block({ ...v, status: "pass", head: sha })).errors, []);
  assert.deepEqual(extractReport(block({ ...v, status: "fail", next: "implementer", head: sha })).errors, []);
  assert.match(extractReport(block({ ...v, status: "pass" })).errors.join(), /head is the full SHA/);
  assert.match(extractReport(block({ ...v, status: "fail", next: "implementer" })).errors.join(), /head is the full SHA/);
  for (const bad of [sha.slice(0, 7), sha.toUpperCase(), `${sha}0`, 42, null]) assert.match(extractReport(block({ ...v, status: "pass", head: bad })).errors.join(), /head is the full SHA/, String(bad));
  // Required on a verifier's needs-user too: without it the question would hold every later head.
  assert.deepEqual(extractReport(block({ ...v, status: "needs-user", needs: "which?", head: sha })).errors, []);
  assert.match(extractReport(block({ ...v, status: "needs-user", needs: "which?" })).errors.join(), /head is the full SHA/);
  // Optional on the verifier's failed status; never on another role.
  assert.deepEqual(extractReport(block({ ...v, status: "failed", next: "retry" })).errors, []);
  const impl = { v: 1, role: "implementer", issue: 1, pr: 4, status: "awaiting-approval", next: "verify", needs: null, summary: "ok" };
  assert.deepEqual(extractReport(block({ ...impl, head: sha })).errors, [], "the implementer's handover head");
  assert.deepEqual(extractReport(block(impl)).errors, [], "optional for the implementer");
  const plan = { v: 1, role: "planner", issue: 1, pr: null, status: "planned", next: "none", needs: null, summary: "ok" };
  assert.match(extractReport(block({ ...plan, head: sha })).errors.join(), /head is only for the verifier, the implementer and the reviewer/);
});

test("isReportComment: apm:report among the leading marker lines, not further down", () => {
  assert.equal(isReportComment(reportComment("x")), true);
  assert.equal(isReportComment("<!-- apm:design-review -->\n<!-- apm:report -->\nx"), true);
  assert.equal(isReportComment("x\n<!-- apm:report -->"), false);
});

// Report correlation: a new run never reads an older run's report; runId separates same-role runs.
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

test("selectReport: a malformed block of another role or run is not this agent's, so its own report is missing", async () => {
  const { selectReport } = await import("../workflow/lib/report.mjs");
  const config = { maintainers: ["alice"], identity: "human" };
  const broken = (role, run) => ({ body: `<!-- apm:report -->\n\`\`\`apm-report\n{"role":"${role}"${run ? `,"run":"${run}"` : ""},\n\`\`\``, login: "alice", bot: false, at: "2026-12-05T12:00:00Z" });
  const o = { role: "verifier", since: "2026-12-05T11:00:00Z", run: "rv" };
  assert.equal(selectReport([broken("implementer")], config, o), "");
  assert.equal(selectReport([broken("verifier", "other")], config, o), "");
  assert.notEqual(selectReport([broken("verifier", "rv")], config, o), "");
});
