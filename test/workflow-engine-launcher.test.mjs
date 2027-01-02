// The launcher (prompt, worktree, report contract), `apm-flow start` jobs and the engine starting them, against the
// in-memory backend (docs/architecture-v2/03 section 3.3).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { cliEngine } from "../workflow/lib/engine/cli.mjs";
import { recordVersion } from "../workflow/lib/engine/recovery.mjs";
import { skillsReport } from "../workflow/lib/skill-check.mjs";
import { bindAgent as implementersBind } from "../workflow/lib/engine/implementers.mjs";
import { codexOutputSchema, createLauncher, issueOfPr, kitStamp, promptHashes, queueStart, rolePrompt, startJob, verifierRules, worktreeFor } from "../workflow/lib/engine/launcher.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { reask, readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { extractReport, reportSchema } from "../workflow/lib/report.mjs";
import { PLAN, planItem } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { experimentVersion, PREFLIGHT_LINES } from "../workflow/lib/handover-experiment.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, root: "/repo", dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } } };
const snap = (extra = {}) => ({
  v: 1, repo: "acme/widgets", at: "2026-12-06T10:00:00Z", defaultBranch: "main",
  issues: [{ number: 12, title: "Export button", body: "", labels: [{ name: "Working" }, { name: "Size:S" }], items: [planItem()], complete: true }],
  prs: [{ number: 30, title: "Add export", headRefName: "agent/issue-12", headRefOid: "a".repeat(40), labels: [], comments: [], complete: true }],
  ...extra,
});

test("start: <n> is the issue or the PR by role; a PR's issue comes from its branch; usage errors", () => {
  const s = snap();
  assert.deepEqual(startJob({ role: "implementer", target: "12", by: "alice", now: 0 }), { role: "implementer", issue: 12, pr: null, phase: "implement", provider: null, model: null, effort: null, force: false, cause: "start:alice@1970-01-01T00:00:00.000Z" });
  assert.equal(startJob({ role: "implementer", target: "#12", pr: 30 }).phase, "revise");
  const v = startJob({ role: "verifier", target: "30", snapshot: s });
  assert.deepEqual([v.issue, v.pr, v.phase], [12, 30, undefined]);
  assert.equal(startJob({ role: "verifier", target: "31", snapshot: s }).issue, null);
  assert.throws(() => startJob({ role: "lander", target: "30" }), /role is one of implementer, planner, verifier, reviewer$/);
  assert.equal(issueOfPr(s, 30), 12);
  assert.throws(() => startJob({ role: "wizard", target: "1" }), { code: "USAGE" });
  // A reviewer works on a PR, like the verifier (started by hand it reviews the whole change).
  const rv = startJob({ role: "reviewer", target: "30", snapshot: s });
  assert.deepEqual([rv.role, rv.issue, rv.pr], ["reviewer", 12, 30]);
  assert.throws(() => startJob({ role: "verifier" }), /verifier works on a PR/);
  assert.throws(() => startJob({ role: "implementer", target: "12", phase: "revise" }), /a revise needs --pr/);
  assert.throws(() => startJob({ role: "planner", target: "x" }), /is a number/);
});

test("launcher: one worktree per issue; checkout-pr for PR roles, checkout-branch or branch-off for an issue", () => {
  assert.deepEqual(worktreeFor({ role: "implementer", issue: 12 }, config), { key: "issue-12", spec: { mode: "branch-off", newBranch: "agent/issue-12" } });
  assert.deepEqual(worktreeFor({ role: "implementer", issue: 12 }, config, { branchExists: () => true }), { key: "issue-12", spec: { mode: "checkout-branch", branch: "agent/issue-12" } });
  assert.deepEqual(worktreeFor({ role: "verifier", issue: 12, pr: 30 }, config), { key: "issue-12", spec: { mode: "checkout-pr", prNumber: 30 } });
  assert.deepEqual(worktreeFor({ role: "verifier", issue: null, pr: 31 }, config), { key: "pr-31", spec: { mode: "checkout-pr", prNumber: 31 } });
});

test("launcher: the implementer prompt names the declared loopback ports and the curl -q form; no ports, no line; other roles never (#2229)", () => {
  const withPorts = { ...config, permissions: { loopbackPorts: [8080, 6767, 8080] } };
  for (const phase of ["implement", "revise"]) {
    const lines = rolePrompt({ role: "implementer", issue: 12, pr: phase === "revise" ? 30 : null, phase }, "run-1", withPorts).split("\n").filter((l) => l.includes("loopback port"));
    assert.equal(lines.length, 1, phase);
    assert.match(lines[0], /port 8080, put `-q` first: `curl -q -s http:\/\/127\.0\.0\.1:8080\/…`/);
    assert.doesNotMatch(lines[0], /6767/);
  }
  for (const c of [config, { ...config, permissions: { loopbackPorts: [] } }, { ...config, permissions: { loopbackPorts: [6767] } }]) {
    assert.doesNotMatch(rolePrompt({ role: "implementer", issue: 12, pr: null, phase: "implement" }, "run-1", c), /loopback port/);
  }
  assert.doesNotMatch(rolePrompt({ role: "verifier", issue: 12, pr: 30, verify: { head: "b".repeat(40) } }, "run-2", withPorts), /loopback port/);
});

test("launcher: the implementer turn and the verifier brief list the open worker questions with their ids and the sameAs rule", () => {
  const asks = [{ id: "d-7", role: "verifier", head: "c".repeat(40), question: "Which machine?" }];
  const i = rolePrompt({ role: "implementer", issue: 12, pr: 30, phase: "revise", openAsks: asks }, "run-1", config);
  assert.match(i, /Open maintainer questions on this PR or issue:\n- d-7 \(the verifier asked on head ccccccc.*\): Which machine\?/);
  assert.match(i, /set `sameAs` to its id/);
  const v = rolePrompt({ role: "verifier", issue: 12, pr: 30, verify: { head: "b".repeat(40), asks: [{ ...asks[0], role: "implementer" }] } }, "run-2", config);
  assert.match(v, /- d-7 \(the implementer asked on head ccccccc.*\): Which machine\?/);
  assert.doesNotMatch(rolePrompt({ role: "implementer", issue: 12, pr: 30, phase: "revise", openAsks: [] }, "run-1", config), /Open maintainer questions/);
});

test("launcher: the prompt names the role's work and carries the report contract with the run id (S3)", () => {
  const p = rolePrompt({ role: "implementer", issue: 12, pr: null, phase: "implement" }, "run-1", config);
  assert.match(p, /apm-work-issue skill and run its "implement" phase for issue #12/);
  assert.match(p, /branch agent\/issue-12/);
  assert.match(p, /"run": "run-1", "role": "implementer", "issue": 12, "pr": null/);
  assert.match(p, /Do not post your report on GitHub/);
  assert.ok(p.includes(JSON.stringify(reportSchema())));
  assert.match(p, /needs-user report.*Do not also open a native question/);
  const v = rolePrompt({ role: "verifier", issue: 12, pr: 30, verify: { head: "b".repeat(40) } }, "run-2", config);
  assert.ok(v.startsWith(verifierRules().split("\n")[0]));
  assert.match(v, /Verify PR #30 \(issue #12\) at expected commit `b{40}`/);
  assert.match(v, /status is one of pass, fail, needs-user, failed/);
  assert.match(v, /prepared this detached checkout.*git rev-parse HEAD.*gh pr view 30 --json headRefOid/);
  assert.doesNotMatch(v, /git fetch|git checkout|\.apm\/outbox\//);
  assert.match(rolePrompt({ role: "planner", issue: 12 }, "r", config), /apm-plan-issue skill to plan issue #12/);
  assert.match(rolePrompt({ role: "planner", issue: 12 }, "r", config), /"role": "planner".*status is one of planned, needs-user, failed/);
  // Codex sends only the bare JSON report as its final message, so its planner prompt says to write the plan to the outbox; claude's does not change.
  const outboxLine = /final message is only the bare JSON report/;
  for (const provider of ["codex", "claude"]) {
    const prompt = rolePrompt({ role: "planner", issue: 12, provider }, "r", config);
    assert.match(prompt, /For a split, list each child in apm-plan\.children/);
    assert.match(prompt, /Never create child issues manually/);
    assert.match(prompt, /Only the engine files split children\. It uses only apm-plan\.children when it publishes the plan/);
    assert.doesNotMatch(prompt, /you create the child issues yourself/);
  }
  assert.match(rolePrompt({ role: "planner", issue: 12, provider: "codex" }, "r", config), outboxLine);
  assert.doesNotMatch(rolePrompt({ role: "planner", issue: 12, provider: "claude" }, "r", config), outboxLine);
  // Roles without a report envelope get no prompt: their report could never be collected.
  const rv = rolePrompt({ role: "reviewer", issue: 12, pr: 30, review: { focus: "lease handling", paths: ["src/x.mjs"], head: "a".repeat(40), slot: 0 } }, "r", config);
  assert.match(rv, /Your focus: lease handling \(files: src\/x\.mjs/);
  assert.match(rv, /Review head a{40} exactly/);
  assert.match(rv, /Read only/);
  assert.match(rv, /"role": "reviewer"/);
  // Rules 1 and 2 of the process rules: a guard PR needs the two tests, a speed figure names the load and the runs.
  assert.match(rv, /Rule 1:.*guard that pauses, holds or limits work on a measured host or runtime reading.*lifts by itself.*source of the realistic values.*A fixed cap or a mutex is no trigger/);
  // The trigger of rule 2 is a measured figure in the diff or the PR body, never a set value, and the PR body is named as a place to read.
  assert.match(rv, /Rule 2: a measured time or speed-up.*in the diff.*gh pr view <pr> --json body.*host load and the number of runs.*same load.*timeout or an interval, is no trigger/);
  // Rule 4 is the backward-compatibility rule (CONTRIBUTING numbers it 4): the old form needs the warning, the old-input test and the PR record, or a safe fail-closed.
  assert.match(rv, /Check three rules/);
  assert.match(rv, /Rule 4: a diff that changes an existing config key, state layout, CLI flag, marker or skill contract.*warning that names the migration, a test with the old input, and a record of the break in the PR body.*fail closed with the reason and the fix.*A missing item is a finding/);
  // A problem outside the PR is filed inline (a reviewer writes no file) and a decline is no failure.
  assert.match(rv, /apm-flow request file.*--title.*--body.*--type.*--state Triage.*Write no draft file/);
  assert.match(rv, /single quotes/);
  assert.match(rv, /A decline is not a failure/);
  assert.throws(() => rolePrompt({ role: "setup" }, "r", config), /no report envelope for the setup role/);
});

test("launcher: Codex's schema is the role's flat envelope; a bare JSON answer is read as the report", () => {
  const s = codexOutputSchema({ role: "verifier", issue: 12, pr: 30 }, "run-2");
  assert.equal(s.additionalProperties, false);
  assert.deepEqual(s.required, Object.keys(s.properties));
  assert.deepEqual(s.properties.run, { type: "string", enum: ["run-2"] });
  assert.ok(s.properties.head);
  assert.ok(codexOutputSchema({ role: "implementer", issue: 1 }, "r").properties.head, "the implementer's handover head");
  assert.equal(codexOutputSchema({ role: "planner", issue: 1 }, "r").properties.head, undefined);
  for (const role of ["implementer", "planner", "verifier"]) {
    const p = codexOutputSchema({ role, issue: 1 }, "r").properties;
    assert.deepEqual(p.options.type, ["array", "null"], role);
    assert.deepEqual(p.recommend.type, ["string", "null"], role);
    assert.deepEqual(p.recommend.enum, ["A", "B", "C", "D", "E", "F", null], role);
    assert.deepEqual(p.options.items.properties.id.enum, ["A", "B", "C", "D", "E", "F"], role);
  }
  const sub = codexOutputSchema({ role: "implementer", issue: 1 }, "r").properties.options.items;
  assert.ok(sub.required.includes("subscribe"), "required for strict mode");
  assert.deepEqual(sub.properties.subscribe.type, ["object", "null"]);
  for (const k of ["pros", "cons"]) {
    assert.ok(sub.required.includes(k), `${k} is required for strict mode`);
    assert.deepEqual(sub.properties[k], { type: ["array", "null"], items: { type: "string" } });
  }
  for (const role of ["implementer", "planner", "verifier"]) {
    const o = codexOutputSchema({ role, issue: 1 }, "r");
    assert.deepEqual(o.properties.recommendWhy, { type: ["string", "null"] }, role);
    assert.ok(o.required.includes("recommendWhy"), role);
  }
  assert.equal(codexOutputSchema({ role: "reviewer", issue: 1 }, "r").properties.recommendWhy, undefined);
  assert.deepEqual(sub.properties.subscribe.properties.signal.enum, ["main-green", "issue-closed", "pr-merged", "pr-closed", "pr-ci-finished"]);
  for (const role of ["planner", "verifier"]) assert.deepEqual(codexOutputSchema({ role, issue: 1 }, "r").properties.options.items.properties.subscribe.type, ["object", "null"], role);
  for (const role of ["reviewer"]) assert.equal(codexOutputSchema({ role, issue: 1 }, "r").properties.options, undefined);
  // A planner, reviewer or verifier's failed report may subscribe (object or null, required for strict mode); an implementer's cannot.
  for (const role of ["planner", "reviewer", "verifier"]) {
    const o = codexOutputSchema({ role, issue: 1 }, "r");
    assert.deepEqual(o.properties.subscribe.type, ["object", "null"], role);
    assert.ok(o.required.includes("subscribe"), role);
  }
  assert.equal(codexOutputSchema({ role: "implementer", issue: 1 }, "r").properties.subscribe, undefined);
  const bare = JSON.stringify({ v: 1, role: "verifier", issue: 12, pr: 30, status: "needs-user", next: "maintainer", needs: "Which?", summary: "s", run: "run-2", head: "a".repeat(40), options: null, recommend: null });
  assert.equal(extractReport(bare, { lenient: true }).report.status, "needs-user");
  assert.equal(extractReport(bare).report, null); // strict readers still want the block
});

test("launcher: build gives the backend the prompt, worktree, title and, for Codex only, the schema", () => {
  const made = [];
  const checkout = (root, dir, run, ref) => (made.push({ root, dir, run, ref }), `/state/checkouts/${run}`);
  const l = createLauncher(config, "/state", { backend: "paseo", branchExists: () => false, snapshot: () => snap(), checkout });
  const run = { run: "run-1" };
  const b = l.build({ role: "verifier", issue: 12, pr: 30 }, { provider: "claude", paseo: { provider: "claude" }, job: { phase: "verify" } }, run);
  assert.equal(l.backend, "paseo");
  // A verifier reads in its own detached checkout at the PR's head, never in the issue's worktree.
  assert.equal(b.cwd, "/state/checkouts/run-1");
  assert.equal(b.title, "Export button", "the agent's name carries the issue's title, not the PR's");
  assert.equal(b.worktree, null);
  assert.equal(b.worktreeKey, null);
  assert.deepEqual(made[0].ref, { pr: 30, head: "a".repeat(40), base: "main" });
  // ...and is attached to the repository's agents project, never made a project of its own (agent-projects.mjs).
  assert.deepEqual(b.project, { name: "widgets/agents", root: "/state/projects/agents" });
  assert.equal(b.workspaceTitle, "#12/PR30/verify Add export"); // one project for every role: the title names the role
  const rv = l.build({ role: "reviewer", issue: 12, pr: 30, review: { head: "b".repeat(40) } }, { job: {} }, { run: "run-r" });
  assert.deepEqual([rv.worktree, rv.worktreeKey], [null, null]);
  assert.deepEqual(made[1].ref, { pr: 30, head: "b".repeat(40), base: "main" });
  const pl = l.build({ role: "planner", issue: 12 }, { job: {} }, { run: "run-p" });
  assert.deepEqual([pl.cwd, pl.worktree, pl.worktreeKey], ["/state/checkouts/run-p", null, null]);
  assert.deepEqual(made[2].ref, { branch: "main" });
  // The role's envelope always; the backend passes it on for Codex only (paseo.mjs).
  assert.equal(b.outputSchema.properties.role.enum[0], "verifier");
  const c = l.build({ role: "implementer", issue: 12 }, { provider: "codex", paseo: { provider: "codex" }, job: { phase: "implement" } }, run);
  assert.deepEqual(c.project, { name: "widgets/agents", root: "/state/projects/agents" }, "the implementer's workspace joins the agents project too (#931)");
  assert.deepEqual(c.worktree, { mode: "branch-off", newBranch: "agent/issue-12" });
  assert.equal(c.title, "Export button");
  assert.equal(l.build({ role: "verifier", pr: 30 }, { provider: "claude", paseo: { provider: "claude" }, job: { phase: "verify" } }, { run: "run-2" }).title, "Add export", "a PR without an issue: the PR's title");
  assert.equal(c.outputSchema.properties.role.enum[0], "implementer");
});

function engineFor(t, { backend = memoryBackend(), cfg = config } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-launch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeSnapshot(dir, snap());
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const engine = { ...cliEngine(cfg, null, dir, { refresh: false, backend, launcherDeps: { branchExists: () => false, checkout: (root, dir, run) => `/tmp/checkout-${run}` } }), repo: "acme/widgets", now: () => clock };
  return { dir, engine, backend, advance: (ms) => (clock += ms) };
}

test("handover preflight rolls out to all eligible implementer turns and promptLayoutExperiment is a retired no-op", async (t) => {
  for (const enabled of [false, true]) {
    const { dir, engine, backend } = engineFor(t, { cfg: { ...config, handoverPreflight: enabled, promptLayoutExperiment: true } });
    queueStart(dir, startJob({ role: "implementer", target: "12" }));
    const started = (await tick(engine)).started[0].run;
    const run = runs.readRun(dir, started);
    assert.equal(run.handoverExperiment, undefined);
    assert.equal(run.promptLayoutExperiment, undefined);
    assert.ok(backend.byRun(started).spec.prompt.startsWith("Use the apm-work-issue skill"), "original layout is always used");
    assert.equal(backend.byRun(started).spec.prompt.includes("Run `apm-flow artifacts <pr>`"), enabled);
    assert.doesNotMatch(backend.byRun(started).spec.prompt, /each one has a row/);
    const job = { role: "implementer", issue: 12, pr: 30 };
    const buildPrompt = (phase) => engine.launcher.build(job, { job: { phase } }, { ...run, phase }).prompt;
    assert.equal(buildPrompt("review-fix").includes("advisory preflight"), enabled);
    assert.doesNotMatch(buildPrompt("revise"), /advisory preflight/);
    const bundled = {
      ...job, turn: { kind: "sync-main", events: [{ kind: "sync-main" }, { kind: "review-fix", source: "reviewer" }] },
    };
    const sync = engine.launcher.build(bundled, { job: { phase: "sync-main" } }, { ...run, phase: "sync-main" }).prompt;
    assert.equal(sync.includes("advisory preflight"), enabled);
    assert.equal(sync.includes("each one has a row"), enabled);
    assert.doesNotMatch(buildPrompt("sync-main"), /advisory preflight/);
  }
});

test("stable-prefix layout moves the same instructions and report data behind a shared prefix", () => {
  const job = { role: "implementer", issue: 12, pr: 30, provider: "claude", phase: "review-fix", handoverPreflight: true };
  const original = rolePrompt(job, "abcabcabcabc", config);
  const treatment = rolePrompt({ ...job, stablePromptPrefix: true }, "abcabcabcabc", config);
  const anotherIssue = rolePrompt({ ...job, stablePromptPrefix: true, issue: 13, pr: 31, handoverPreflight: false }, "defdefdefdef", config);
  assert.ok(original.startsWith("Use the apm-work-issue skill"));
  assert.ok(treatment.startsWith("Run every git"));
  assert.deepEqual(treatment.split("\n").filter(Boolean).sort(), original.split("\n").filter(Boolean).sort());
  assert.equal(treatment.split("Set \"run\":")[0], anotherIssue.split("Set \"run\":")[0]);
  assert.match(treatment, /Set "run": "abcabcabcabc", "role": "implementer", "issue": 12, "pr": 30/);
});

test("a continued turn's prompt has the short report contract in both layouts; a first turn and build() keep the schema", () => {
  const schema = JSON.stringify(reportSchema());
  const job = { role: "implementer", issue: 12, pr: 30, provider: "claude", phase: "revise" };
  for (const stablePromptPrefix of [false, true]) {
    const first = rolePrompt({ ...job, stablePromptPrefix }, "run-c1", config);
    const continued = rolePrompt({ ...job, stablePromptPrefix, continued: true }, "run-c1", config);
    assert.ok(first.includes(schema), "a first turn carries the full schema");
    assert.ok(!continued.includes(schema), "a continued turn has no schema block");
    assert.match(continued, /Set "run": "run-c1", "role": "implementer", "issue": 12, "pr": 30; status is one of awaiting-approval/);
    assert.match(continued, /\.apm\/outbox\/run-c1\/report\.md/);
    assert.match(continued, /apm-flow report template --role implementer --status <status>/);
    assert.ok(first.length - continued.length > 5000, "the schema text is gone");
  }
  // build() without the flag (a first turn, a new or replacement session, a retried create) keeps the schema; the
  // Codex outputSchema is the same with or without the flag.
  const l = createLauncher(config, "/state", { backend: "paseo", branchExists: () => false, snapshot: () => snap(), checkout: () => "/tmp/c" });
  const decision = { provider: "claude", paseo: { provider: "claude" }, job: { phase: "revise" } };
  const fresh = l.build(job, decision, { run: "run-c2" });
  const cont = l.build({ ...job, continued: true }, decision, { run: "run-c2" });
  assert.ok(fresh.prompt.includes(schema));
  assert.ok(!cont.prompt.includes(schema));
  assert.deepEqual(cont.outputSchema, fresh.outputSchema);
  assert.deepEqual(codexOutputSchema({ ...job, continued: true }, "run-c2"), codexOutputSchema(job, "run-c2"));
  assert.deepEqual(cont.experimentVersion, fresh.experimentVersion, "the experiment hashes use the first-turn prompt");
});

test("the prompt hashes ignore task content and differ between the arms (AC-2)", () => {
  const base = promptHashes(config);
  assert.match(base.template, /^[0-9a-f]{16}$/);
  assert.deepEqual(promptHashes(config), base);
  assert.notEqual(promptHashes(config, { stablePromptPrefix: true }).layout, base.layout);
  const preflight = promptHashes(config, { handoverPreflight: true });
  assert.notEqual(preflight.template, base.template);
  assert.equal(preflight.layout, base.layout, "the layout hash leaves the preflight out");
});

test("skillPreflight off keeps the prompt hashes and experimentVersion at their pinned values", () => {
  // Literals taken from main before the switch existed (the experiment's freeze rule). They moved once when the report
  // schema in the prompt gained option pros/cons and recommendWhy, once more when a verifier's needs-user began to require
  // head, once more when the preflight gained the ponytail-review and remerge-diff lines, and once more when the prompt gained the
  // output-language rule, and once more when the report schema in the prompt gained the option `allows`; the switch itself
  // still changes nothing, and once more when the report schema in the prompt gained `sameAs`.
  // The time zone rule changes the prompt again. Fix the zone so the hashes are independent of the host.
  // The handover evidence rules moved into the implementer prompt, so template, layout and preflightTemplate moved
  // once more; the preflight hash did not.
  // Shipped text then cited kit files as <kit>/workflow/...: the report-spec line, the language rule and the merge line moved all four.
  // The implementer report schema and contract then gained `findingResults` (#2916): template, layout and preflightTemplate moved.
  const PINNED = { template: "eafbf69e19ebd74d", layout: "eafbf69e19ebd74d", preflightTemplate: "de8a5f3362398769", preflight: "4912ad49589c9ea6" };
  const cfg = { ...config, report: { ...config.report, timeZone: "UTC" }, skillPreflight: false, selfReview: { enabled: true } };
  const got = {
    template: promptHashes(cfg).template, layout: promptHashes(cfg).layout,
    preflightTemplate: promptHashes(cfg, { handoverPreflight: true }).template,
    preflight: experimentVersion({ ...promptHashes(cfg), selfReview: true }).preflight,
  };
  assert.deepEqual(got, PINNED);
  assert.deepEqual(experimentVersion({ ...promptHashes(cfg), skillPreflight: false, selfReview: true }), experimentVersion({ ...promptHashes(cfg), selfReview: true }));
});

test("the preflight hash and both variants use the selected review skill", () => {
  const options = { skill: "team-review" };
  for (const findings of [true, false]) {
    assert.match(PREFLIGHT_LINES(findings, options).join("\n"), /team-review/);
    assert.doesNotMatch(PREFLIGHT_LINES(findings, { ...options, selfReview: false }).join("\n"), /team-review/);
  }
  assert.notEqual(experimentVersion(options).preflight, experimentVersion({}).preflight);
});

test("the preflight checks the ponytail-review run and the remerge-diff result only with selfReview on (#1799)", () => {
  const ponytail = /`ponytail-review` ran on the range of the latest Self-review entry.*names the tool, the range and the head.*run it in this turn/;
  const remerge = /Self-review range holds a merge commit.*`git show --remerge-diff <merge commit>` result.*`<kit>\/workflow\/spec\/merge\.md`, section 2/;
  for (const findings of [false, true]) {
    const on = PREFLIGHT_LINES(findings, { selfReview: true }).join("\n");
    assert.match(on, ponytail);
    assert.match(on, remerge);
    const off = PREFLIGHT_LINES(findings, { selfReview: false }).join("\n");
    assert.doesNotMatch(off, /ponytail-review|remerge-diff/);
  }
  // The lines are in the hashed text, so the preflight hash moves with selfReview.
  assert.notEqual(experimentVersion({ selfReview: true }).preflight, experimentVersion({ selfReview: false }).preflight);
  const job = { role: "implementer", issue: 12, pr: 30, provider: "claude", phase: "implement", handoverPreflight: true };
  assert.match(rolePrompt(job, "abcabcabcabc", { ...config, selfReview: { enabled: true } }), /ponytail-review/);
  assert.doesNotMatch(rolePrompt(job, "abcabcabcabc", { ...config, selfReview: { enabled: false } }), /ponytail-review|remerge-diff/);
});

test("skillPreflight is a boolean that defaults to true and follows handoverPreflight", () => {
  const withKey = (line) => parseConfig(template.replace("[octocat]", "[alice]") + `\n${line}\n`);
  assert.equal(base.skillPreflight, true);
  assert.equal(base.handoverPreflight, true);
  // handoverPreflight: false alone is valid and turns the default skill check off.
  const preflightOff = withKey("handoverPreflight: false");
  assert.deepEqual(preflightOff.errors, []);
  assert.equal(preflightOff.config.skillPreflight, false);
  assert.match(withKey("handoverPreflight: false\nskillPreflight: true").errors.join("\n"), /skillPreflight: has no effect without handoverPreflight/);
  assert.deepEqual(withKey("handoverPreflight: false\nskillPreflight: false").errors, []);
  assert.equal(withKey("skillPreflight: false").config.skillPreflight, false);
  assert.equal(withKey("handoverPreflight: true\nskillPreflight: true").config.skillPreflight, true);
  assert.match(withKey("skillPreflight: maybe").errors.join("\n"), /skillPreflight: use true or false/);
  // When selfReview is disabled and skillPreflight is enabled, the skills preflight line refers to handover details, not Self-review.
  const skillsOff = PREFLIGHT_LINES(false, { skills: true, selfReview: false }).join("\n");
  assert.match(skillsOff, /in your handover details/);
  assert.doesNotMatch(skillsOff, /Self-review/);
  const skillsOn = PREFLIGHT_LINES(false, { skills: true, selfReview: true }).join("\n");
  assert.match(skillsOn, /in the latest Self-review entry/);
});

test("skillPreflight on adds the skill pre-check to the preflight arm only and moves the hashes", () => {
  const on = { ...config, skillPreflight: true };
  const off = { ...config, skillPreflight: false };
  const job = { role: "implementer", issue: 12, pr: 30, provider: "claude", phase: "implement" };
  const check = "apm-flow skills check <pr>";
  assert.ok(rolePrompt({ ...job, handoverPreflight: true }, "abcabcabcabc", on).includes(check));
  assert.ok(!rolePrompt({ ...job, handoverPreflight: true }, "abcabcabcabc", off).includes(check));
  assert.ok(!rolePrompt({ ...job, handoverPreflight: false }, "abcabcabcabc", on).includes(check), "control arm");
  assert.ok(!rolePrompt({ ...job, phase: "revise", handoverPreflight: true }, "abcabcabcabc", on).includes(check), "no preflight on a plain revise");
  const findings = { ...job, phase: "review-fix", handoverPreflight: true };
  assert.ok(rolePrompt(findings, "abcabcabcabc", on).includes(check), "reviewer-findings turn");
  assert.notEqual(promptHashes(on, { handoverPreflight: true }).template, promptHashes(off, { handoverPreflight: true }).template);
  assert.equal(promptHashes(on, { handoverPreflight: false }).template, promptHashes(off).template, "control template");
  assert.equal(promptHashes(on).layout, promptHashes(off).layout);
  const hashes = promptHashes(off);
  assert.notEqual(experimentVersion({ ...hashes, skillPreflight: true }).preflight, experimentVersion(hashes).preflight);
});

test("a new implementer run records the engine and prompt version, and no prompt text (AC-1)", async (t) => {
  const { dir, engine } = engineFor(t);
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  const started = (await tick(engine)).started[0].run;
  const { experimentVersion } = runs.readRun(dir, started);
  assert.deepEqual(Object.keys(experimentVersion).sort(), ["commit", "layout", "preflight", "template", "version"]);
  for (const key of ["template", "layout", "preflight"]) assert.match(experimentVersion[key], /^[0-9a-f]{16}$/);
  assert.doesNotMatch(JSON.stringify(experimentVersion), /apm-work-issue|issue #12|\//);
});

test("a prompt rebuilt later (a held or resumed run) records the version it was built from", async (t) => {
  const { dir, engine } = engineFor(t);
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  const started = (await tick(engine)).started[0].run;
  const run = runs.readRun(dir, started);
  assert.equal(recordVersion(engine, run, { prompt: "x" }, 1), run, "a build without a version leaves the record alone");
  const newer = { ...run.experimentVersion, commit: "newer00", template: "0123456789abcdef" };
  recordVersion(engine, run, { experimentVersion: newer }, 2);
  assert.deepEqual(runs.readRun(dir, started).experimentVersion, newer);
});

test("engine: a queued start is admitted and launched on the next tick, with labels, title and the run's prompt", async (t) => {
  const { dir, engine, backend } = engineFor(t);
  const q = queueStart(dir, startJob({ role: "verifier", target: "30", snapshot: snap(), by: "alice" }));
  assert.equal(q.added, true);
  assert.equal(queueStart(dir, startJob({ role: "verifier", target: "30", snapshot: snap() })).added, false);
  assert.equal(runs.listRuns(dir).length, 0); // start itself starts nothing
  const r = await tick(engine);
  assert.deepEqual(r.errors, []);
  assert.equal(r.started.length, 1);
  assert.equal(readQueue(dir).length, 0);
  const run = runs.readRun(dir, r.started[0].run);
  assert.equal(run.state, "running");
  assert.match(run.startedBy.cause, /^start:alice@/);
  const agent = backend.byRun(run.run);
  assert.equal(agent.spec.title, "#12/PR30/verify Export button");
  assert.equal(agent.spec.workspaceTitle, "#12/PR30/verify Add export");
  assert.equal(agent.spec.worktreeKey, null, "a verifier never shares the issue's workspace");
  assert.equal(agent.spec.worktree, null);
  assert.equal(agent.spec.cwd, `/tmp/checkout-${run.run}`);
  assert.match(agent.spec.prompt, new RegExp(`"run": "${run.run}"`));
  assert.deepEqual(agent.spec.metadata, { "apm.run": run.run, "apm.repo": run.repo });
  assert.equal(agent.spec.idempotencyKey, run.run);
});

test("engine: a run's cwd is the worktree the backend made (where the outbox is read), never the main checkout", async (t) => {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "apm-wt-"));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const mem = memoryBackend();
  const create = mem.create.bind(mem);
  const { dir, engine } = engineFor(t, { backend: { ...mem, create: (spec) => ({ ...create(spec), cwd: wt }) } });
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  const started = (await tick(engine)).started[0].run;
  assert.equal(runs.readRun(dir, started).cwd, wt);
  // A backend that returns no cwd for a worktree it made leaves the run without one, not the launcher's checkout.
  const plain = engineFor(t);
  queueStart(plain.dir, startJob({ role: "implementer", target: "12" }));
  const other = (await tick(plain.engine)).started[0].run;
  assert.equal(runs.readRun(plain.dir, other).cwd, null);
});

test("engine: a re-asked agent still showing the failed turn is not re-asked again until a newer turn arrives", async (t) => {
  const { dir, engine, backend, advance } = engineFor(t);
  queueStart(dir, startJob({ role: "implementer", target: "12" }));
  const run = (await tick(engine)).started[0].run;
  backend.finish(run, "Done, no block.");
  advance(30_000);
  await tick(engine);
  assert.equal(backend.sent.filter((s) => s.text === reask(run)).length, 1);
  // A real backend may still list the agent idle with the same turn on the next tick.
  backend.byRun(run).status = "idle";
  advance(30_000);
  await tick(engine);
  assert.equal(backend.sent.filter((s) => s.text === reask(run)).length, 1);
  assert.equal(runs.readRun(dir, run).state, "ended");
  // The answer: a newer turn with a valid report.
  backend.finish(run, "```apm-report\n" + JSON.stringify({ v: 1, role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", needs: null, summary: "ok", run }) + "\n```");
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "reported");
});

test("engine: a run left starting without a handle (the tick died after create) adopts its listed agent's", async (t) => {
  const { dir, engine, backend, advance } = engineFor(t);
  const rec = runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", backend: { kind: "memory" } }, engine.now());
  runs.createRun(dir, rec, engine.now());
  runs.transition(dir, rec.run, "starting", {}, engine.now());
  backend.create({ labels: { "apm.repo": "acme/widgets", "apm.run": rec.run }, idempotencyKey: rec.run });
  advance(1_000);
  await tick(engine);
  const after = runs.readRun(dir, rec.run);
  assert.equal(after.state, "running");
  assert.equal(after.backend.agentId, backend.byRun(rec.run).handle.agentId);
  // Collect can now address it.
  backend.finish(rec.run, "```apm-report\n" + JSON.stringify({ v: 1, role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", needs: null, summary: "ok", run: rec.run }) + "\n```");
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, rec.run).state, "reported");
});

test("verifier prompt: the engine's facts name the handover range and the reviewers planned against returned", async () => {
  const { bindAgent, recordHandover, handoverRange } = await import("../workflow/lib/engine/implementers.mjs");
  const { writeJson } = await import("../workflow/lib/engine/store.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-verify-"));
  const a = "a".repeat(40), b = "b".repeat(40);
  assert.deepEqual(handoverRange(null), { current: null, previous: null, handovers: 0 });
  bindAgent(filesState(dir), 12, { agent: { agentId: "ag" }, provider: "claude", model: "sonnet" }, "new", Date.parse("2026-12-10T10:00:00Z"));
  recordHandover(filesState(dir), 12, a, Date.parse("2026-12-10T10:10:00Z"));
  const l = createLauncher({ ...config, selfReview: { enabled: true, skill: "team-review" } }, dir, { backend: "paseo", branchExists: () => true, snapshot: () => snap(), checkout: () => "/tmp/checkout" });
  const job = { role: "verifier", issue: 12, pr: 30 };
  let p = l.build(job, { job }, { run: "v1" }).prompt;
  assert.match(p, /team-review verdict and skill trace/);
  assert.match(p, new RegExp(`Handover head ${a}; this is the first handover`));
  // No review record is not "no reviewer planned".
  assert.match(p, /The engine has no reviewer record for this PR/);
  assert.doesNotMatch(p, /The plan asks for no independent reviewer/);
  fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
  writeJson(path.join(dir, "reviews", "pr-30.json"), { v: 1, pr: 30, issue: 12, planned: 0, h0: a, sent: true, slots: [] });
  p = l.build(job, { job }, { run: "v1b" }).prompt;
  assert.match(p, /The plan asks for no independent reviewer/);
  recordHandover(filesState(dir), 12, b, Date.parse("2026-12-10T11:00:00Z"));
  fs.mkdirSync(path.join(dir, "reviews"), { recursive: true });
  writeJson(path.join(dir, "reviews", "pr-30.json"), { v: 1, pr: 30, issue: 12, planned: 2, h0: a, sent: true, slots: [{ status: "returned" }, { status: "skipped" }] });
  p = l.build(job, { job }, { run: "v2" }).prompt;
  assert.match(p, new RegExp(`the latest self-review covers ${a}\\.\\.${b}`));
  assert.match(p, /Reviewers: 1\/2 returned, 1 skipped by a maintainer approval/);
  // When selfReview.enabled is false, the verifier is told not to require a Self-review entry or ponytail-review trace.
  const lOff = createLauncher({ ...config, selfReview: { enabled: false } }, dir, { backend: "paseo", branchExists: () => true, snapshot: () => snap(), checkout: () => "/tmp/checkout" });
  const pOff = lOff.build(job, { job }, { run: "v3" }).prompt;
  assert.match(pOff, /Self-review is disabled/);
  // Other roles get no engine facts.
  assert.doesNotMatch(l.build({ role: "implementer", issue: 12 }, { job: {} }, { run: "i" }).prompt, /Engine facts/);
});

test("verifier prompt: lists the maintainer-answered ask decisions of the PR, not agent, dismissed or foreign ones", async () => {
  const { requestDecision, decide, dismissDecisions } = await import("../workflow/lib/engine/decisions.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-verify-dec-"));
  const st = filesState(dir);
  const x = "x".repeat(40);
  const ask = (key, pr, issue, extra = {}) => requestDecision(st, {
    kind: "ask", key, target: `pr-${pr}-${key}`, ref: { issue, pr }, maintainerOnly: false,
    question: `Question ${key}?`, options: [{ id: "A", label: "Keep it", effect: "keeps" }, { id: "B", label: "Drop it", effect: "drops" }],
    context: { role: "verifier", pr, issue, head: x }, ...extra,
  }).decision.id;
  const mine = ask("mine", 30, 12);
  decide(st, mine, "A", { note: "the design stays", by: "maint", maintainers: ["maint"] });
  const agent = ask("agent", 30, 12);
  decide(st, agent, "A", { by: "bot", fromAgent: true });
  const gone = ask("gone", 30, 12);
  dismissDecisions(st, (d) => d.id === gone, "settled");
  const other = ask("other", 31, 13);
  decide(st, other, "A", { by: "maint", maintainers: ["maint"] });
  // Same issue, an earlier PR (closed and replaced): not this PR's decision.
  const earlierPr = ask("earlier-pr", 29, 12);
  decide(st, earlierPr, "A", { by: "maint", maintainers: ["maint"] });
  // An engine card (the verifier-loop's "Approve anyway") answers one head, not a question to the verifier.
  const card = ask("card", 30, 12, { context: { role: "verifier-loop", pr: 30, issue: 12, head: x } });
  decide(st, card, "A", { by: "maint", maintainers: ["maint"] });
  // A long question is shown whole: its last words tell two questions apart.
  const long = ask("long", 30, 12, { question: `${"q".repeat(300)} which skill?` });
  decide(st, long, "B", { by: "maint", maintainers: ["maint"] });
  const l = createLauncher({ ...config, maintainers: ["maint"] }, dir, { backend: "paseo", branchExists: () => true, snapshot: () => snap(), checkout: () => "/tmp/checkout" });
  const job = { role: "verifier", issue: 12, pr: 30 };
  const p = l.build(job, { job }, { run: "v1" }).prompt;
  assert.match(p, new RegExp(`${mine} by maint on PR #30 on head ${x.slice(0, 7)} \\(the verifier asked: Question mine\\?\\): A "Keep it"; note: the design stays`));
  assert.match(p, /Do not report `needs-user` for a question that one of them covers/);
  for (const id of [agent, gone, other, earlierPr, card]) assert.doesNotMatch(p, new RegExp(`${id} by`));
  assert.match(p, /which skill\?\): B "Drop it"/);
  // With no qualifying decision the prompt has no decisions line.
  const none = fs.mkdtempSync(path.join(os.tmpdir(), "apm-verify-none-"));
  const q = createLauncher({ ...config, maintainers: ["maint"] }, none, { backend: "paseo", branchExists: () => true, snapshot: () => snap(), checkout: () => "/tmp/checkout" }).build(job, { job }, { run: "v2" }).prompt;
  assert.doesNotMatch(q, /Answered maintainer decisions/);
});

test("verifier rolePrompt includes repository-rules-over-non-goals guidance", () => {
  const prompt = rolePrompt({ role: "verifier", issue: 12, pr: 30 }, "run-v", config);
  assert.match(prompt, /independently of plan non-goals/);
  assert.match(prompt, /Deviations from the plan/);
});

test("launcher: rolePrompt and build() include per-session [<provider>] prefix when agentPrefix is enabled", () => {
  const withCodex = rolePrompt({ role: "implementer", issue: 12, pr: null, phase: "implement", provider: "codex" }, "run-1", config);
  assert.match(withCodex, /provider attribution prefix for this session is `\[codex\]`/);
  const withPool = rolePrompt({ role: "planner", issue: 12, provider: "agy:gemini" }, "run-2", config);
  assert.match(withPool, /provider attribution prefix for this session is `\[agy\]`/);
  const disabled = rolePrompt({ role: "implementer", issue: 12, pr: null, phase: "implement", provider: "codex" }, "run-3", { ...config, agentPrefix: false });
  assert.doesNotMatch(disabled, /provider attribution prefix/);
  const l = createLauncher(config, "/state", { backend: "paseo", branchExists: () => false, snapshot: () => snap(), checkout: () => "/tmp/c" });
  const built = l.build({ role: "implementer", issue: 12 }, { provider: "muse", paseo: { provider: "muse" }, job: { phase: "implement" } }, { run: "run-4" });
  assert.match(built.prompt, /provider attribution prefix for this session is `\[muse\]`/);
});

test("launcher: build prepares detached checkout before building verifier prompt and names expected head without outbox or fetch instructions", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-launcher-774-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const targetHead = "a".repeat(40);
  const snapHead = "b".repeat(40);
  const calls = [];
  const snap = { defaultBranch: "main", issues: [{ number: 12, title: "T" }], prs: [{ number: 30, title: "T", headRefName: "agent/issue-12", headRefOid: snapHead }] };
  const l = createLauncher({ branchPrefix: "agent/issue-", root: dir, dispatch: {} }, dir, {
    branchExists: () => true,
    snapshot: () => snap,
    checkout: (_root, _dir, run, opts) => {
      calls.push({ run, opts });
      return path.join(dir, "checkouts", run);
    },
  });
  const built = l.build({ role: "verifier", issue: 12, pr: 30 }, { job: {} }, { run: "v-1", targetHead });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.head, targetHead, "prefers run.targetHead over snapshot headRefOid");
  assert.match(built.prompt, new RegExp(targetHead));
  assert.doesNotMatch(built.prompt, /git fetch|git checkout|\.apm\/outbox\//);
  // Failing checkout throws before returning a prompt.
  const failing = createLauncher({ branchPrefix: "agent/issue-", root: dir, dispatch: {} }, dir, {
    branchExists: () => true,
    snapshot: () => snap,
    checkout: () => { throw new Error("checkout failed"); },
  });
  assert.throws(() => failing.build({ role: "verifier", issue: 12, pr: 30 }, { job: {} }, { run: "v-2", targetHead }), /checkout failed/);
});

function skillRoot(t, names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-skills-1027-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const n of names) {
    fs.mkdirSync(path.join(root, ".claude", "skills", n), { recursive: true });
    fs.writeFileSync(path.join(root, ".claude", "skills", n, "SKILL.md"), "---\nname: x\n---\n");
  }
  return root;
}

test("implementer prompt: the skill line names only configured and installed skills (AC-1)", (t) => {
  const root = skillRoot(t, ["zz-design-1027", "zz-doc-1027"]);
  const cfg = { ...config, root, designSkills: { primary: "zz-design-1027", secondary: [] }, docSkills: { en: "zz-doc-1027" } };
  const build = (c, issueLabels, job, decisionJob = { phase: "implement" }) => createLauncher(c, "/state", { backend: "paseo", branchExists: () => false, snapshot: () => snap({ issues: [{ number: 12, title: "T", body: "", labels: issueLabels.map((name) => ({ name })), items: [], complete: true }] }), checkout: () => "/tmp/c" })
    .build({ role: "implementer", issue: 12, ...job }, { provider: "claude", job: decisionJob }, { run: "r1" }).prompt;
  const plain = build(cfg, ["Working"], {});
  assert.match(plain, /Load before the first edit: for a repository document .* in en, the `zz-doc-1027` skill/);
  assert.doesNotMatch(plain, /design work,/);
  const design = build(cfg, ["Working", "Design"], {});
  assert.match(design, /for design work, the `zz-design-1027` skill; for a repository document/);
  // A skill that is not installed or not configured gives no line.
  assert.doesNotMatch(build({ ...cfg, docSkills: { en: "zz-missing-1027" }, designSkills: { primary: "zz-missing-1027" } }, ["Design"], {}), /Load before the first edit/);
  assert.doesNotMatch(build({ ...cfg, docSkills: {}, designSkills: { primary: "" } }, ["Design"], {}), /Load before the first edit/);
  // A revise turn of a non-Design issue gives no line; a Design issue's revise turn does.
  const revise = { pr: 30, phase: "revise", turn: { kind: "revise", events: [] } };
  assert.doesNotMatch(build(cfg, ["Working"], revise, { phase: "revise" }), /Load before the first edit/);
  assert.match(build(cfg, ["Working", "Design"], revise, { phase: "revise" }), /Load before the first edit/);
});

test("implementer prompt: skill line names effective docPaths for default, custom and empty lists (AC-3)", (t) => {
  const root = skillRoot(t, ["zz-design-2837", "zz-doc-2837"]);
  const baseCfg = { ...config, root, designSkills: { primary: "zz-design-2837", secondary: [] }, docSkills: { en: "zz-doc-2837" } };
  const build = (c, issueLabels = ["Working"]) => createLauncher(c, "/state", { backend: "paseo", branchExists: () => false, snapshot: () => snap({ issues: [{ number: 12, title: "T", body: "", labels: issueLabels.map((name) => ({ name })), items: [], complete: true }] }), checkout: () => "/tmp/c" })
    .build({ role: "implementer", issue: 12 }, { provider: "claude", job: { phase: "implement" } }, { run: "r1" }).prompt;
  // Default docPaths.
  assert.match(build(baseCfg), /for a repository document \(docs\/\*\*, README\*, CONTRIBUTING\*\) in en, the `zz-doc-2837` skill/);
  // Custom docPaths.
  assert.match(build({ ...baseCfg, docPaths: ["handbook/**", "guides/*.md"] }), /for a repository document \(handbook\/\*\*, guides\/\*\.md\) in en, the `zz-doc-2837` skill/);
  // Empty docPaths omits document skills (and omits the line altogether for non-Design work).
  assert.doesNotMatch(build({ ...baseCfg, docPaths: [] }), /Load before the first edit/);
  const designEmpty = build({ ...baseCfg, docPaths: [] }, ["Working", "Design"]);
  assert.match(designEmpty, /for design work, the `zz-design-2837` skill/);
  assert.doesNotMatch(designEmpty, /for a repository document/);
});

test("promptHashes do not change with configured skills (AC-4)", (t) => {
  const root = skillRoot(t, ["zz-design-1027", "zz-doc-1027"]);
  const cfg = { ...config, root, designSkills: { primary: "zz-design-1027", secondary: [] }, docSkills: { en: "zz-doc-1027" } };
  assert.deepEqual(promptHashes(cfg), promptHashes({ ...config, designSkills: { primary: "", secondary: [] }, docSkills: {} }));
});

// The implementer prompt of issue 12 on `provider`, from a launcher on a temp state dir. opts: plan, kit, binding (a kitVersion the
// session saw), previous (the experimentVersion of the session's previous run), turn (a continued turn).
function implPrompt(t, cfg, provider, { plan, kit = "kit-2", binding, previous, continued = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-kit-2479-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const st = filesState(dir);
  if (binding !== undefined || previous) {
    const at = Date.parse("2026-12-10T10:00:00Z");
    implementersBind(st, 12, { agent: { agentId: "ag", ...(binding ? { kitVersion: binding } : {}) }, provider, model: "m" }, "new", at);
  }
  if (previous) runs.createRun(st, { ...runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: "prev-1", backend: { kind: "memory" } }), experimentVersion: previous });
  const issue = { number: 12, title: "T", body: "", labels: [{ name: "Working" }], items: plan ? [planItem({ plan })] : [], complete: true };
  const launcher = createLauncher(cfg, dir, { state: st, backend: "paseo", branchExists: () => false, snapshot: () => snap({ issues: [issue] }), checkout: () => "/tmp/c", kitVersion: kit });
  const run = { run: "r1", ...(continued ? { session: { previousRun: "prev-1", originRun: "prev-1" } } : {}) };
  return launcher.build({ role: "implementer", issue: 12, ...(continued ? { continued: true } : {}) }, { provider, job: { phase: "implement" } }, run);
}

test("implementer prompt: a reused session is told to read the skill again only when the kit version changed (#2479 AC-1, AC-4)", (t) => {
  const cfg = { ...config, docSkills: {}, designSkills: { primary: "" } };
  const changed = implPrompt(t, cfg, "claude", { binding: "kit-1", continued: true });
  assert.match(changed.prompt, /The kit version changed from kit-1 to kit-2 since your last turn\. Read the apm-work-issue skill again before any work/);
  assert.equal(changed.kitVersion, "kit-2");
  assert.doesNotMatch(implPrompt(t, cfg, "claude", { binding: "kit-2", continued: true }).prompt, /kit version changed/, "same version: no line");
  assert.doesNotMatch(implPrompt(t, cfg, "claude", { continued: true }).prompt, /kit version changed/, "no prior version recorded: no line");
  assert.doesNotMatch(implPrompt(t, cfg, "claude", { binding: "kit-1" }).prompt, /kit version changed/, "a new session reads the skill fresh: no line");
  // A legacy binding has no kitVersion: the previous run's experimentVersion gives it.
  const legacy = implPrompt(t, cfg, "claude", { binding: null, previous: { version: "1.0.0", commit: "abc1234" }, continued: true });
  assert.match(legacy.prompt, /The kit version changed from 1\.0\.0 \(abc1234\) to kit-2 since/);
  assert.doesNotMatch(implPrompt(t, cfg, "claude", { binding: null, previous: { version: "kit-2" }, continued: true }).prompt, /kit version changed/);
});

test("kitStamp names the version, with the commit when the version does not carry it", () => {
  assert.equal(kitStamp({ version: "1.2.3", commit: "abc1234" }), "1.2.3 (abc1234)");
  assert.equal(kitStamp({ version: "1.2.3-12.abc1234", commit: "abc1234" }), "1.2.3-12.abc1234");
  assert.equal(kitStamp({ version: "1.2.3", commit: null }), "1.2.3");
  assert.equal(kitStamp({}), null);
});

test("implementer prompt: a Codex run whose plan needs a browser gets the sandbox escalation step on every turn (#2479 AC-2)", (t) => {
  const cfg = { ...config, docSkills: {}, designSkills: { primary: "" } };
  const browserPlan = { ...PLAN, browser: true };
  const escalation = /run the same browser command of the plan again outside the sandbox: request `sandbox_permissions: "require_escalated"`.*Do not report `failed` for that sandbox error/;
  assert.match(implPrompt(t, cfg, "codex", { plan: browserPlan }).prompt, escalation);
  assert.match(implPrompt(t, cfg, "codex", { plan: browserPlan, binding: "kit-2", continued: true }).prompt, escalation, "also a continued turn");
  assert.doesNotMatch(implPrompt(t, cfg, "claude", { plan: browserPlan }).prompt, /require_escalated/, "another provider");
  assert.doesNotMatch(implPrompt(t, cfg, "codex", { plan: PLAN }).prompt, /require_escalated/, "a plan with no browser");
  const verification = { ...cfg, verification: [{ name: "ui", paths: ["web/**"], command: "npm run shots", artifact: "x", browser: true }] };
  assert.match(implPrompt(t, verification, "codex", { plan: { ...PLAN, paths: ["web/app.js"] } }).prompt, escalation, "paths of a browser verification entry");
});

test("implementer prompt: a codex turn for an unmarked plan whose AC names a browser command gets the escalation and design skill lines (#2478 AC-3)", (t) => {
  const root = skillRoot(t, ["zz-design-2478", "zz-doc-2478"]);
  const cfg = { ...config, root, designSkills: { primary: "zz-design-2478", secondary: [] }, docSkills: { en: "zz-doc-2478" }, verification: [{ name: "shots", paths: ["client/**"], command: "npm run screenshots", artifact: "x", browser: true }] };
  const unmarked = { ...PLAN, paths: ["docs/reports/board-ui-audit.md"], ac: ["AC-1 the report exists", "AC-2 `npm run screenshots` ran"] };
  assert.equal(unmarked.browser, undefined);
  const prompt = implPrompt(t, cfg, "codex", { plan: unmarked }).prompt;
  assert.match(prompt, /run the same browser command of the plan again outside the sandbox/);
  // The skill folder of the test is the claude one, so the design line is read on a claude turn for the same plan.
  assert.match(implPrompt(t, cfg, "claude", { plan: unmarked }).prompt, /for design work, the `zz-design-2478` skill/);
  const plain = { ...unmarked, ac: ["AC-1 the report exists"] };
  assert.doesNotMatch(implPrompt(t, cfg, "codex", { plan: plain }).prompt, /require_escalated/);
  assert.doesNotMatch(implPrompt(t, cfg, "claude", { plan: plain }).prompt, /design work,/);
});

test("implementer prompt: a browser or UI plan names the design skill next to the writing skill (#2479 AC-3)", (t) => {
  const root = skillRoot(t, ["zz-design-2479", "zz-doc-2479"]);
  const cfg = { ...config, root, designSkills: { primary: "zz-design-2479", secondary: [] }, docSkills: { en: "zz-doc-2479" } };
  const design = /Load each skill by name\. Load before the first edit: for design work, the `zz-design-2479` skill; for a repository document .* in en, the `zz-doc-2479` skill/;
  assert.match(implPrompt(t, cfg, "claude", { plan: { ...PLAN, browser: true } }).prompt, design);
  assert.match(implPrompt(t, cfg, "claude", { plan: { ...PLAN, paths: ["web/board.css"] } }).prompt, design, "a path of the frontend review domain");
  assert.doesNotMatch(implPrompt(t, cfg, "claude", { plan: PLAN }).prompt, /design work,/, "a plan with no UI");
});

test("promptHashes stay the same with the kit lines in the build (#2479 AC-4)", () => {
  const base = promptHashes(config);
  assert.deepEqual(promptHashes({ ...config, verification: [{ name: "ui", paths: ["web/**"], command: "x", artifact: "x", browser: true }] }), base);
  assert.equal(rolePrompt({ role: "implementer", issue: 1, phase: "implement", provider: "claude" }, "run", config).includes("kit version"), false);
});

test("the pre-check (skillsReport) reports what the verifier prompt carries for the same files, labels and runs", (t) => {
  const root = skillRoot(t, ["zz-doc-1027"]);
  const cfg = { ...config, root, submit: { language: "en" }, designSkills: { primary: "", secondary: [] }, docSkills: { en: "zz-doc-1027" } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-parity-skills-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ["docs/workflow.md"];
  const names = (text) => (text === "none" ? [] : text.split(", ").map((s) => s.replace(/`/g, "")));
  for (const skills of [[], ["zz-doc-1027"]]) {
    const runs = [{ run: "i1", provider: "claude", role: "implementer", ref: { issue: 12 }, skills: { skills } }];
    const gh = {
      json: (...args) => (args[0] === "pr" ? { headRefName: "agent/issue-12" } : { labels: [] }),
      list: () => files.map((filename) => ({ filename })),
    };
    const report = JSON.parse(skillsReport({ config: cfg, gh, pr: "30", json: true, runsOf: () => runs }));
    const job = { role: "verifier", issue: 12, pr: 30 };
    const prompt = createLauncher(cfg, dir, { backend: "paseo", branchExists: () => true, snapshot: () => snap(), checkout: () => "/tmp/c", changedFiles: () => files, runsOf: () => runs }).build(job, { job }, { run: "v1" }).prompt;
    const [, required, loaded, missing] = prompt.match(/- Skills: required (.+?); loaded (.+?); missing (.+?)\./);
    assert.deepEqual([names(required), names(loaded), names(missing)], [report.required, report.loaded, report.missing]);
  }
});

test("verifier prompt: carries the skill check; a failed read still starts the verifier (AC-2)", (t) => {
  const root = skillRoot(t, ["zz-doc-1027"]);
  const cfg = { ...config, root, submit: { language: "en" }, designSkills: { primary: "", secondary: [] }, docSkills: { en: "zz-doc-1027" } };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-verify-skills-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (changedFiles, runsOf) => createLauncher(cfg, dir, { backend: "paseo", branchExists: () => true, snapshot: () => snap(), checkout: () => "/tmp/c", changedFiles, runsOf });
  const job = { role: "verifier", issue: 12, pr: 30 };
  const run = { run: "v1" };
  const seen = [];
  const withDoc = make((cwd, base, head) => { seen.push([base, head]); return ["docs/workflow.md"]; }, () => [{ run: "i1", provider: "claude", role: "implementer", skills: { skills: [] } }]).build(job, { job }, run).prompt;
  assert.deepEqual(seen, [["origin/main", "a".repeat(40)]]);
  assert.match(withDoc, /- Skills: required `zz-doc-1027`; loaded none; missing `zz-doc-1027`\./);
  const loaded = make(() => ["docs/workflow.md"], () => [{ run: "i1", provider: "claude", role: "implementer", skills: { skills: ["zz-doc-1027"] } }]).build(job, { job }, run).prompt;
  assert.match(loaded, /loaded `zz-doc-1027`; missing none/);
  const none = make(() => ["workflow/lib/x.mjs"], () => []).build(job, { job }, run).prompt;
  assert.match(none, /required none; loaded none; missing none/);
  const broken = make(() => { throw new Error("no base"); }, () => []).build(job, { job }, run).prompt;
  assert.match(broken, /Skill check unavailable; run `apm-flow skills check <pr>`/);
  // With no expected head the detached checkout's HEAD is the commit verified.
  const heads = [];
  const noHead = snap();
  noHead.prs[0].headRefOid = null;
  createLauncher(cfg, dir, { backend: "paseo", branchExists: () => true, snapshot: () => noHead, checkout: () => "/tmp/c", changedFiles: (c, b, head) => { heads.push(head); return []; }, runsOf: () => [] }).build(job, { job }, run);
  assert.deepEqual(heads, ["HEAD"]);
});

test("handover rules: the implementer prompt carries the rules with the key off and in the treatment arm, not in the control arm", async () => {
  const { rulesAssignment } = await import("../workflow/lib/handover-experiment.mjs");
  const find = (arm) => Array.from({ length: 60 }, (_, i) => i + 1).find((i) => rulesAssignment("acme/widgets", i).arm === arm);
  const rules = fs.readFileSync(path.join(KIT_ROOT, "..", "skills", "apm-work-issue", "references", "handover-evidence.md"), "utf8").trim();
  const marker = "Handover evidence rules";
  const prompt = (job, cfg = config) => rolePrompt({ role: "implementer", pr: null, phase: "implement", ...job }, "run-1", cfg);
  // Key off (and no flag on the job): every phase has the rules.
  for (const phase of ["implement", "revise", "review-fix"]) assert.ok(prompt({ issue: 12, phase }).includes(rules), phase);
  assert.ok(rules.startsWith(`# ${marker}`));
  // A control job (the launcher sets handoverRules: false only for the control arm) has no rules; a treatment job has them.
  assert.ok(!prompt({ issue: find("control"), handoverRules: false }).includes(marker));
  assert.ok(prompt({ issue: find("treatment"), handoverRules: true }).includes(rules));
  // Other roles never get them.
  assert.ok(!rolePrompt({ role: "verifier", issue: 12, pr: 30, verify: { head: "b".repeat(40) } }, "run-2", config).includes(marker));
  // The reference file holds the moved rules and SKILL.md and design.md no longer do.
  for (const phrase of ["failed before the fix", "Use a hook to reproduce", "Include all planned images", "read by hand"]) assert.ok(rules.includes(phrase), phrase);
  const skill = fs.readFileSync(path.join(KIT_ROOT, "..", "skills", "apm-work-issue", "SKILL.md"), "utf8");
  assert.match(skill, /Inside the engine, do not open that file/);
  for (const file of ["SKILL.md", "references/design.md"]) {
    const text = fs.readFileSync(path.join(KIT_ROOT, "..", "skills", "apm-work-issue", file), "utf8");
    for (const phrase of ["failed before the fix", "Use a hook to reproduce", "Include all planned images", "read by hand"]) assert.ok(!text.includes(phrase), `${file}: ${phrase}`);
  }
});

test("handover rules: a missing reference file falls back to one short line, and the gate follows the arm", async () => {
  const { handoverRules } = await import("../workflow/lib/engine/launcher.mjs");
  const { rulesAssignment, rulesIncluded, experimentVersion, hashText } = await import("../workflow/lib/handover-experiment.mjs");
  assert.match(handoverRules("/nonexistent/handover-evidence.md"), /failed before the fix/);
  const on = { ...config, handoverRulesExperiment: true };
  const control = Array.from({ length: 60 }, (_, i) => i + 1).find((i) => rulesAssignment("acme/widgets", i).arm === "control");
  assert.equal(rulesIncluded(on, "acme/widgets", control), false);
  assert.equal(rulesIncluded(config, "acme/widgets", control), true);
  assert.equal(experimentVersion({ template: "t", layout: "l", rules: hashText(handoverRules()) }).rules, hashText(handoverRules()));
});

test("handover rules: prepareImplementerTurn records the arm on the run only with the key on, and never writes more than that field", async (t) => {
  const { prepareImplementerTurn } = await import("../workflow/lib/engine/implementers.mjs");
  const { rulesAssignment } = await import("../workflow/lib/handover-experiment.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-rules-record-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const st = filesState(dir);
  const prepare = (issue, cfg, run) => {
    const rec = runs.newRun({ repo: "Acme/Widgets", issue, role: "implementer", run, backend: { kind: "memory" } }, 1);
    runs.createRun(st, rec, 1);
    const out = prepareImplementerTurn(st, { role: "implementer", issue, pr: null }, rec, "implement", null, cfg, 1);
    return { out, stored: runs.readRun(st, run) };
  };
  const off = prepare(12, config, "off-1");
  assert.equal("handoverRulesExperiment" in off.out.record, false);
  assert.equal("handoverRulesExperiment" in off.stored, false);
  assert.ok(!runs.readRun(st, "off-1").experimentVersion);
  const on = { ...config, handoverRulesExperiment: true };
  const a = prepare(12, on, "on-1");
  assert.deepEqual(a.stored.handoverRulesExperiment, rulesAssignment("acme/widgets", 12));
  assert.deepEqual(a.out.record.handoverRulesExperiment, a.stored.handoverRulesExperiment);
  // The same issue in a later turn (a new run) gets the same arm.
  assert.deepEqual(prepare(12, on, "on-2").stored.handoverRulesExperiment, a.stored.handoverRulesExperiment);
});

test("handover rules: build() gives the control arm no rules, records the rules hash only with the key on, and the key off gives every issue the rules", async (t) => {
  const { rulesAssignment, hashText } = await import("../workflow/lib/handover-experiment.mjs");
  const { handoverRules } = await import("../workflow/lib/engine/launcher.mjs");
  const find = (arm) => Array.from({ length: 60 }, (_, i) => i + 1).find((i) => rulesAssignment("acme/widgets", i).arm === arm);
  const buildFor = (cfg, issue) => {
    const { engine } = engineFor(t, { cfg });
    return engine.launcher.build({ role: "implementer", issue, pr: null }, { job: { phase: "implement" } }, { run: "r1", repo: "acme/widgets", phase: "implement" });
  };
  const marker = handoverRules().split("\n")[0];
  const on = { ...config, handoverRulesExperiment: true };
  const control = await buildFor(on, find("control"));
  const treatment = await buildFor(on, find("treatment"));
  assert.ok(!control.prompt.includes(marker));
  assert.ok(treatment.prompt.includes(marker));
  assert.equal(control.experimentVersion.rules, hashText(handoverRules()));
  assert.equal(treatment.experimentVersion.rules, control.experimentVersion.rules);
  const off = await buildFor(config, find("control"));
  assert.ok(off.prompt.includes(marker));
  assert.equal("rules" in off.experimentVersion, false);
});
