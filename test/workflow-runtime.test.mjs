import YAML from "yaml";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { parseConfig, resolveMaintainers } from "../workflow/lib/config.mjs";
import { afterNoReport, ensureLandWorktree, nextJob, prompt, strandedLandNote } from "../workflow/lib/dispatch.mjs";
import { atLeast, evaluateSkills, parseVersion } from "../workflow/lib/doctor.mjs";
import { CLI_COMMANDS, lintAll, lintText } from "../workflow/lib/lint.mjs";
import { nativeStatusFor } from "../workflow/lib/ops.mjs";
import { marker } from "../workflow/lib/protocol.mjs";
import { effectiveUsed, expandCommand, parseClaudeQuota, parseCodexQuota, quotaExceeded, resolveProvider } from "../workflow/lib/providers.mjs";
import { jobPath, renderCron, renderLaunchd, renderSystemd, unitName } from "../workflow/lib/schedule.mjs";
import * as skills from "../workflow/lib/skills.mjs";
import { isBuried, isUnanswered, prSignal, scan, summarize } from "../workflow/lib/status.mjs";
import { freshSignals } from "../workflow/lib/watch.mjs";

const template = fs.readFileSync(path.join(skills.PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
const config = parseConfig(template.replace("[octocat]", "[alice]")).config;
const opts = { maintainers: ["alice"], agents: ["claude", "codex"] };
const c = (at, body, login = "alice", extra = {}) => ({ at: `2026-12-01T00:00:${String(at).padStart(2, "0")}Z`, body, login, ...extra });

test("maintainers: @owner is the repository owner", () => {
  assert.deepEqual(resolveMaintainers(["@owner", "bob", "acme"], "acme/widgets"), ["acme", "bob"]);
});

test("providers: adapter table, config overrides, future providers by command only", () => {
  const claude = resolveProvider(config, "claude");
  assert.equal(claude.prefix, "[claude]");
  assert.equal(claude.tiers[claude.models.S], "sonnet");
  assert.equal(resolveProvider({ providers: { codex: { models: { S: "mini" } } } }, "codex").models.S, "mini");
  assert.deepEqual(resolveProvider({ providers: { other: { command: ["o", "{prompt}"] } } }, "other").command, ["o", "{prompt}"]);
  assert.throws(() => resolveProvider({ providers: {} }, "nobody"), /Unknown provider/);
});

test("expandCommand: fills placeholders and drops arguments that expand to nothing", () => {
  assert.deepEqual(expandCommand(["claude", "-p", "{prompt}", "--model={model}"], { prompt: "do it", model: "" }), ["claude", "-p", "do it"]);
  assert.deepEqual(expandCommand(["codex", "exec", "-C", "{cwd}", "--model={model}", "{prompt}"], { prompt: "x", model: "m", cwd: "/w" }), ["codex", "exec", "-C", "/w", "--model=m", "x"]);
  assert.deepEqual(expandCommand(["notify-send", "{title}", "{message}"], { title: "T", message: "a {b} c" }), ["notify-send", "T", "a {b} c"]);
});

test("expandCommand: the template's macOS notify example keeps title and message as data", () => {
  const line = template.split("\n").find((l) => l.startsWith("#  macOS: ["));
  assert.ok(line, "the template must keep a commented macOS notify example");
  const example = YAML.parse(line.replace(/^#\s*macOS:\s*/, ""));
  assert.ok(!example.some((a) => /do shell script|run script/.test(a)), "the script must not shell out");
  const evil = 'x" & (do shell script "touch /tmp/probe") & "';
  const out = expandCommand(example, { title: "APM needs you", message: evil });
  assert.deepEqual(out.slice(-2), ["APM needs you", evil]);
  assert.ok(!out.slice(0, -2).some((a) => a.includes(evil)));
  assert.deepEqual(expandCommand(example, { title: "T", message: "" }).slice(-1), ["T"]);
});

test("quota: claude stream and codex session parsing; reset windows count as zero", () => {
  const stream = `{"type":"system"}\n{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":0.42,"resetsAt":100},"seven_day":{"utilization":0.95,"resetsAt":200}}}}`;
  const q = parseClaudeQuota(stream);
  assert.deepEqual(q.windows.map((w) => w.usedPercent), [42, 95]);
  assert.ok(quotaExceeded(q, 90, 50_000));
  assert.ok(!quotaExceeded(q, 90, 300_000)); // both windows already reset
  assert.equal(effectiveUsed({ usedPercent: 50, resetsAt: null }), 50);
  const codex = ['{"payload":{"rate_limits":{"primary":{"used_percent":12,"resets_at":9}}}}', '{"payload":{"rate_limits":{"primary":null,"secondary":null}}}'].join("\n");
  assert.equal(parseCodexQuota(codex).windows[0].usedPercent, 12);
  assert.ok(quotaExceeded({ windows: [], error: "hit your limit" }, 90));
});

test("schedule: units carry an explicit PATH and absolute program", () => {
  const spec = { name: unitName("acme/widgets", "dispatch"), program: ["/opt/node", "/opt/apm/bin/apm-flow.mjs", "dispatch"], cwd: "/src/widgets", pathEnv: "/opt/bin:/usr/bin", intervalMinutes: 10, logFile: "/state/logs/dispatch.log" };
  assert.equal(spec.name, "apm-flow.acme-widgets.dispatch");
  const plist = renderLaunchd(spec);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/opt\/bin:\/usr\/bin<\/string>/);
  assert.match(plist, /<integer>600<\/integer>/);
  const { service, timer } = renderSystemd({ ...spec, cwd: "/src/my widgets" });
  assert.match(service, /^Environment=PATH=\/opt\/bin:\/usr\/bin$/m);
  assert.match(service, /^ExecStart=\/opt\/node \/opt\/apm\/bin\/apm-flow.mjs dispatch$/m);
  assert.match(timer, /OnUnitActiveSec=10min/);
  assert.equal(renderCron(spec), "*/10 * * * * cd '/src/widgets' && PATH='/opt/bin:/usr/bin' '/opt/node' '/opt/apm/bin/apm-flow.mjs' 'dispatch' >> '/state/logs/dispatch.log' 2>&1");
  assert.equal(jobPath(["gh", "missing", "node"], (t) => ({ gh: "/opt/homebrew/bin/gh", node: "/opt/homebrew/bin/node" })[t] || ""), "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
});

test("skills: install binds the agent, stamps the version, translates agents per provider; uninstall only removes ours", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-skills-"));
  try {
    const claude = skills.install(config, "claude", "project", root);
    const work = fs.readFileSync(path.join(root, ".claude/skills/apm-work-issue/SKILL.md"), "utf8");
    assert.equal(skills.stampOf(work), skills.VERSION);
    assert.match(work, /means `\[claude\]`/);
    assert.ok(fs.existsSync(path.join(root, ".claude/agents/apm-verifier.md")));
    assert.equal(claude.length, skills.sourceSkills().length + 1);

    skills.install(config, "codex", "project", root);
    const toml = fs.readFileSync(path.join(root, ".codex/agents/apm-verifier.toml"), "utf8");
    assert.match(toml, /^name = "apm-verifier"$/m);
    assert.match(toml, /^developer_instructions = ".*\[codex\]/m);
    assert.equal(skills.stampOf(toml), skills.VERSION);
    assert.ok(fs.existsSync(path.join(root, ".agents/skills/apm-overseer/SKILL.md")));

    // CodeBuddy Code keeps the Markdown agent but drops the Claude model alias from its frontmatter.
    skills.install(config, "codebuddy", "project", root);
    const cb = fs.readFileSync(path.join(root, ".codebuddy/agents/apm-verifier.md"), "utf8");
    assert.match(cb, /means `\[codebuddy\]`/);
    assert.equal(skills.stampOf(cb), skills.VERSION);
    assert.doesNotMatch(cb, /^model:/m, "a codebuddy agent must not carry the Claude model alias");
    assert.match(fs.readFileSync(path.join(root, ".claude/agents/apm-verifier.md"), "utf8"), /^model: sonnet$/m, "claude keeps its model alias");

    // A provider without an agent format gets the agent as a skill with portable frontmatter only.
    const other = { ...config, providers: { other: { command: ["o"], skillsDir: { project: ".other/skills" } } } };
    skills.install(other, "other", "project", root);
    const asSkill = fs.readFileSync(path.join(root, ".other/skills/apm-verifier/SKILL.md"), "utf8");
    assert.doesNotMatch(asSkill, /^tools:/m);

    // Someone else's folder with the same name is left alone unless forced.
    fs.rmSync(path.join(root, ".claude/skills/apm-setup"), { recursive: true });
    fs.mkdirSync(path.join(root, ".claude/skills/apm-setup"));
    fs.writeFileSync(path.join(root, ".claude/skills/apm-setup/SKILL.md"), "---\nname: apm-setup\ndescription: mine\n---\n");
    assert.throws(() => skills.install(config, "claude", "project", root), /Not installed by apm-flow/);
    const removed = skills.uninstall(config, "claude", "project", root);
    assert.ok(!removed.some((r) => r.endsWith("apm-setup")));
    assert.ok(fs.existsSync(path.join(root, ".claude/skills/apm-setup/SKILL.md")));
    assert.ok(!fs.existsSync(path.join(root, ".claude/agents/apm-verifier.md")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor: versions and skill drift evaluation", () => {
  assert.deepEqual(parseVersion("gh version 2.69.0 (2025-03-19)"), [2, 69, 0]);
  assert.ok(atLeast([2, 69, 0], [2, 48, 0]) && !atLeast([2, 47, 9], [2, 48, 0]) && atLeast([22, 0, 0], [22, 0, 0]));
  const u = (version) => ({ entry: "x", version });
  const ok = evaluateSkills("claude", [{ scope: "user", units: [u("0.2.0"), u("0.2.0")] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", true);
  assert.ok(ok.ok);
  const drift = evaluateSkills("claude", [{ scope: "user", units: [u("0.1.0"), u("0.1.0")] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", true);
  assert.ok(!drift.ok && drift.fix === "apm-flow skills update --provider claude --scope user");
  assert.equal(evaluateSkills("codex", [{ scope: "user", units: [u(null)] }, { scope: "project", units: [u(null)] }], "0.2.0", false), null);
  const missing = evaluateSkills("claude", [{ scope: "user", units: [u(null)] }, { scope: "project", units: [u(null)] }], "0.2.0", true);
  assert.match(missing.fix, /skills install --provider claude/);
  const partial = evaluateSkills("codex", [{ scope: "user", units: [u("0.2.0"), u(null)] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", false);
  assert.equal(partial.detail, "partly installed");
});

test("status: design accepted, buried replies, unanswered comments", () => {
  const items = [c(1, `${marker("design-review")}\ndraft`)];
  assert.equal(prSignal(items, { isDraft: true, author: "agent" }, opts), null);
  assert.equal(prSignal(items, { isDraft: false, author: "agent" }, opts).action, "design-ok");
  assert.ok(isBuried([c(1, "here is the answer"), c(2, `${marker("needs-user")}\nwaiting`)], opts));
  assert.ok(!isBuried([c(1, `${marker("needs-user")}\nwaiting`), c(2, "answer")], opts));
  assert.ok(isUnanswered([c(1, `${marker("done")}\ndone`), c(2, "no posters at all, check again")], opts));
  assert.ok(!isUnanswered([c(1, "question"), c(2, `${marker("note")}\nanswer`)], opts));
});

const scanOf = (over = {}) => ({ prs: [], blocked: [], ready: [], waiting: [], unanswered: [], ...over });

test("dispatch: a land run that stopped after pushing its rebase asks for approval of the new head", () => {
  const s = scanOf({ prs: [{ number: 11, issue: 2, headSha: "aaaaaaa1", signal: { action: "land", at: "c", by: "octo" } }, { number: 12, issue: 3, headSha: "ccc", signal: { action: "revise", at: "d" } }] });
  const job = nextJob(s, {}, config);
  assert.equal(job.headSha, "aaaaaaa1");
  assert.equal(job.approvedBy, "octo");
  assert.match(prompt(job, config, "/w"), /octo approved PR #11 at aaaaaaa1; that approval authorizes you to merge it/);
  assert.equal(nextJob(s, { pr11: "c" }, config).headSha, undefined); // only land jobs carry it
  const note = strandedLandNote(job, { state: "OPEN", headRefOid: "bbbbbbb2" }, "[claude] ");
  assert.match(note, /^<!-- apm:awaiting-approval -->\n\[claude\] .*aaaaaaa to bbbbbbb.*approve the current head/);
  assert.equal(strandedLandNote(job, { state: "OPEN", headRefOid: "aaaaaaa1" }), null); // stopped before pushing: the approval still holds
  assert.equal(strandedLandNote(job, { state: "MERGED", headRefOid: "bbbbbbb2" }), null);
  assert.equal(strandedLandNote({ ...job, phase: "revise" }, { state: "OPEN", headRefOid: "bbbbbbb2" }), null);
  assert.equal(strandedLandNote({ ...job, headSha: undefined }, { state: "OPEN", headRefOid: "bbbbbbb2" }), null);
});

test("dispatch: a run without a report: retry after a limit, approval for a moved head, no state on a merged issue", () => {
  const land = { phase: "land", issue: 2, pr: 11, headSha: "aaa" };
  const open = (headRefOid) => ({ state: "OPEN", headRefOid });
  // Stopped before pushing: a limit retries the same approval later; anything else blocks with the log.
  assert.deepEqual(afterNoReport(land, { limited: true, closed: false, pr: open("aaa") }), { state: "PendingReview", stranded: false, blocker: false, removeWorktree: false });
  assert.deepEqual(afterNoReport(land, { limited: false, closed: false, pr: open("aaa") }), { state: "Blocked", stranded: false, blocker: true, removeWorktree: false });
  // Stopped after pushing the rebase (limit or timeout): the old approval is stale, so ask for a new one.
  for (const limited of [true, false]) assert.deepEqual(afterNoReport(land, { limited, closed: false, pr: open("bbb") }), { state: "PendingReview", stranded: true, blocker: false, removeWorktree: false });
  // Stopped after the merge closed the issue: nothing retries it, so it gets no state, always the comment, and the worktree goes.
  for (const limited of [true, false]) assert.deepEqual(afterNoReport(land, { limited, closed: true, pr: null }), { state: null, stranded: false, blocker: true, removeWorktree: true });
  // Stopped after merging a /verify issue, which stays open in Verifying: keep it there, always the comment, and the worktree goes.
  for (const limited of [true, false]) assert.deepEqual(afterNoReport(land, { limited, closed: false, pr: { state: "MERGED", headRefOid: "aaa" }, verifying: true }), { state: "Verifying", stranded: false, blocker: true, removeWorktree: true });
  // Other phases keep their old outcomes.
  assert.equal(afterNoReport({ phase: "implement", issue: 3 }, { limited: true, closed: false, pr: null }).state, "PendingPick");
  assert.equal(afterNoReport({ phase: "revise", issue: 3, pr: 12 }, { limited: true, closed: false, pr: null }).state, "PendingReview");
  assert.equal(afterNoReport({ phase: "revise", issue: 3, pr: 12 }, { limited: false, closed: false, pr: null }).state, "Blocked");
});

test("dispatch: approvals first, then other PR signals, answered blocks, new work", () => {
  const s = scanOf({
    prs: [
      { number: 10, issue: 1, signal: { action: "revise", at: "b" } },
      { number: 11, issue: 2, signal: { action: "land", at: "c" } },
      { number: 12, issue: 3, signal: { action: "design-ok", at: "d" } },
    ],
    blocked: [{ number: 4, pr: null, signal: null, reply: "e" }, { number: 5, pr: 13, signal: null, reply: "f" }],
    ready: [{ number: 6, labels: [{ name: "Size:S" }] }],
  });
  assert.deepEqual(nextJob(s, {}, config), { phase: "land", issue: 2, pr: 11, key: "pr11", at: "c" });
  assert.equal(nextJob(s, { pr11: "c" }, config).phase, "revise");
  assert.deepEqual(nextJob(s, { pr11: "c", pr10: "b" }, config), { phase: "implement", issue: 3, pr: 12, key: "pr12", at: "d" });
  const noPrs = { ...s, prs: [] };
  assert.equal(nextJob(noPrs, {}, config).phase, "requeue");
  assert.deepEqual(nextJob(noPrs, { issue4: "e" }, config), { phase: "revise", issue: 5, pr: 13, key: "issue5", at: "f" });
  assert.deepEqual(nextJob({ ...noPrs, blocked: [] }, {}, config), { phase: "implement", issue: 6, model: "sonnet" });
  assert.equal(nextJob(scanOf(), {}, config), null);
  assert.match(prompt({ phase: "revise", issue: 5, pr: 13 }, config, "/w"), /apm-work-issue.*"revise".*PR #13 \(issue #5\)[\s\S]*agent\/issue-5/);
  assert.match(prompt({ phase: "revise", issue: 5, pr: 13 }, config, "/w"), /one shell call|its own shell call/);
  assert.doesNotMatch(prompt({ phase: "revise", issue: 5, pr: 13 }, config, "/w"), /authorizes/);
  assert.match(prompt({ phase: "land", issue: 5, pr: 13, approvedBy: "octo", headSha: "0123456789abcdef" }, config, "/w"), /octo approved PR #13 at 0123456789abcdef; that approval authorizes you to merge it/);
});

test("dispatch: only eligible standalone approvals become PR-only landing jobs", () => {
  const base = { headRefName: "fix/example", headRefOid: "current", baseRefName: "main", author: { login: "alice" }, isCrossRepository: false };
  const prs = [
    { ...base, number: 53 },
    { ...base, number: 54, isDraft: true },
    { ...base, number: 55, isCrossRepository: true },
    { ...base, number: 56, reviewDecision: "CHANGES_REQUESTED" },
    { ...base, number: 57, headRefOid: "other" },
    { ...base, number: 58, author: { login: "builder" } },
    { ...base, number: 59, headRefName: "main", baseRefName: "release" },
    { ...base, number: 60, baseRefName: "release" },
  ];
  const s = scan(config, {
    openIssues: () => [], openPrs: () => prs, headAt: () => c(4, "").at, defaultBranch: () => "main",
    prItems: (n) => [n === 57 || n === 58 ? c(8, "", "alice", { approved: true, commit: "current" }) : c(8, "/approve")],
  });
  assert.deepEqual(s.prs.map((p) => p.number), [53, 58]);
  assert.deepEqual(freshSignals(summarize(s), []), ["PR #53 land (ack 53:land)", "PR #58 land (ack 58:land)"]);
  const job = nextJob(s, {}, config);
  assert.equal(job.pr, 53);
  assert.equal(job.headBranch, "fix/example");
  assert.ok(!job.issue);
  assert.match(prompt(job, config, "/w"), /issue null/);
});

test("dispatch: standalone landing uses the exact approved head and does not detach the primary checkout", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-standalone-land-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  git(tmp, "init", "-b", "main", "origin");
  const origin = path.join(tmp, "origin");
  git(origin, "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Start");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/53/head", head);
  git(tmp, "clone", origin, "repo");
  const repo = path.join(tmp, "repo");
  const work = path.join(repo, ".worktrees", "pr-53");
  const opts = { worktreeDir: ".worktrees", commands: {} };
  const job = { pr: 53, headSha: head };
  fs.mkdirSync(work, { recursive: true });
  assert.throws(() => ensureLandWorktree(opts, repo, job), /not a detached landing worktree/);
  fs.rmdirSync(work);
  assert.throws(() => ensureLandWorktree(opts, repo, { ...job, headSha: "stale" }), /moved after approval/);
  assert.equal(ensureLandWorktree(opts, repo, job), work);
  assert.equal(ensureLandWorktree(opts, repo, job), work);
  assert.equal(git(repo, "branch", "--show-current"), "main");
  assert.equal(git(work, "rev-parse", "HEAD"), head);
  assert.equal(git(work, "branch", "--show-current"), "");
});

test("scheduled dispatch takes over an expired claim and prevents a returning overseer from racing it", async (t) => {
  const o = await import("../workflow/lib/overseer.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-dispatch-owner-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const id = o.claimOverseer(dir, { now }).lock.id;
  assert.equal(o.claimDispatcher(dir, { now }).overseer.id, id);
  assert.equal(o.claimDispatcher(dir, { now: now + o.STALE_MS }).ok, true);
  assert.equal(o.claimDispatcher(dir).dispatcher, process.pid);
  assert.equal(o.claimOverseer(dir, { mine: id, force: true }).dispatcher, process.pid);
  assert.equal(o.touchOverseer(dir, id), false);
  fs.unlinkSync(path.join(dir, o.DISPATCH_LOCK));
  assert.equal(o.claimOverseer(dir, { mine: id }).resumed, true);
});
test("watch: excludes exactly number:signal, so a newer signal on the same PR still wakes", () => {
  const sum = summarize(scanOf({ prs: [{ number: 420, issue: 1, signal: { action: "land", at: "t" } }], unanswered: [{ number: 7, title: "x", at: "2026-12-04T22:50:00Z" }] }));
  assert.deepEqual(freshSignals(sum, ["420:land", "7:comment@2026-12-04T22:50:00Z"]), []);
  assert.equal(freshSignals(sum, ["420:revise"]).length, 2);
});

test("a PR still labeled Working (CI gate running) is not awaiting the maintainer's review", () => {
  const sum = summarize(scanOf({ prs: [{ number: 30, issue: 3, signal: null, working: true }, { number: 31, issue: 4, signal: null }, { number: 32, issue: 5, signal: { action: "revise", at: "t" }, working: true }] }));
  assert.deepEqual(sum.awaitingReview.map((p) => p.number), [31]);
  // A maintainer signal on it still counts.
  assert.deepEqual(sum.toAct.map((a) => a.number), [32]);
});

test("native Status from labels and agent PRs", () => {
  assert.equal(nativeStatusFor(["Triage"], []), "Backlog");
  assert.equal(nativeStatusFor(["PendingPick"], []), "Todo");
  assert.equal(nativeStatusFor(["Blocked"], ["MERGED"]), "In progress");
  assert.equal(nativeStatusFor(["PendingReview"], ["MERGED"]), "In review");
  assert.equal(nativeStatusFor(["PendingReview"], ["MERGED", "OPEN"]), "In progress");
  assert.equal(nativeStatusFor([], []), null);
});

test("lint: format rules, links and command references", () => {
  const ok = "---\nname: my-skill\ndescription: Does a thing. Use when asked.\n---\nRun `apm-flow doctor`. See [ref](references/a.md).\n";
  assert.deepEqual(lintText(ok, { kind: "skill", dirName: "my-skill", commands: CLI_COMMANDS }), []);
  const bad = "---\nname: My_Skill\ndescription: ''\nmodel: opus\nmetadata: {version: '1'}\n---\nRun `apm-flow upgrade`. [x](missing.md)\n";
  const p = lintText(bad, { kind: "skill", dirName: "other", exists: () => false, commands: CLI_COMMANDS }).join("\n");
  for (const want of ["name:", "folder name", "description", "portable set: model", "stamped at install", "broken link: missing.md", "unknown command: apm-flow upgrade"]) assert.ok(p.includes(want), want);
  assert.deepEqual(lintText("no frontmatter", { kind: "skill", dirName: "x" }), ["frontmatter must start on line 1 with ---"]);
  assert.deepEqual(lintAll(skills.SKILLS_SRC, skills.AGENTS_SRC, CLI_COMMANDS), []);
});

test("overseer: one at a time; only the holder refreshes or releases; a fresh claim starts from its own records", async () => {
  const fs = (await import("node:fs")).default;
  const os = (await import("node:os")).default;
  const path = (await import("node:path")).default;
  const o = await import("../workflow/lib/overseer.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-overseer-"));
  fs.writeFileSync(path.join(dir, "agents.md"), "#6 implementer failed -> retry\n");
  fs.writeFileSync(path.join(dir, "deferred.txt"), "7 # waits on a decision\n");
  const t0 = Date.parse("2026-12-04T10:00:00Z");
  const min = 60_000;
  const a = o.claimOverseer(dir, { now: t0, id: "aaaa", host: "h" });
  assert.equal(a.ok, true);
  assert.equal(a.archived.length, 1, "the previous overseer's agents.md moved aside");
  assert.ok(!fs.existsSync(path.join(dir, "agents.md")));
  assert.ok(fs.existsSync(path.join(dir, "deferred.txt")), "deferral decisions stay");
  // A second overseer is refused while the first is fresh.
  const b = o.claimOverseer(dir, { now: t0 + 30 * min, id: "bbbb" });
  assert.equal(b.ok, false);
  assert.match(o.describe(b.other, t0 + 30 * min), /overseer aaaa on h, since .*last seen 30 min ago/);
  // Only the holder's id refreshes it: a refused overseer (or anyone else) cannot keep a dead one alive.
  assert.equal(o.touchOverseer(dir, "bbbb", t0 + 50 * min), false);
  assert.equal(o.activeOverseer(dir, t0 + o.STALE_MS), null, "not refreshed by a stranger, so stale after the window");
  assert.equal(o.touchOverseer(dir, "aaaa", t0 + 50 * min), true);
  assert.ok(o.activeOverseer(dir, t0 + 100 * min));
  // The holder re-claims with its id (also after going stale, as nobody took over): kept, records stay.
  fs.writeFileSync(path.join(dir, "agents.md"), "#8 implementer running\n");
  const again = o.claimOverseer(dir, { now: t0 + 200 * min, mine: "aaaa", id: "zzzz" });
  assert.equal(again.resumed, true);
  assert.equal(again.lock.id, "aaaa");
  assert.ok(fs.existsSync(path.join(dir, "agents.md")), "its own records stay");
  assert.equal(o.claimOverseer(dir, { now: t0 + 201 * min, mine: "nope", id: "bbbb" }).ok, false, "a wrong id is no claim");
  // --force takes over and reports whom it replaced; the old holder can then neither refresh nor release.
  const c = o.claimOverseer(dir, { now: t0 + 202 * min, id: "cccc", force: true });
  assert.equal(c.ok, true);
  assert.equal(c.other.id, "aaaa");
  assert.equal(o.touchOverseer(dir, "aaaa", t0 + 203 * min), false);
  assert.match(o.releaseOverseer(dir, "aaaa"), /belongs to overseer cccc/);
  assert.equal(o.releaseOverseer(dir, "cccc"), null);
  assert.equal(o.activeOverseer(dir), null);
  assert.equal(o.releaseOverseer(dir, "cccc"), "no overseer is online");
  // Two claims at the same moment: the second sees the claim in progress; an interrupted one expires.
  fs.writeFileSync(path.join(dir, "overseer.claiming"), String(t0 + 300 * min));
  assert.equal(o.claimOverseer(dir, { now: t0 + 300 * min + 1000, id: "dddd" }).busy, true);
  assert.equal(o.claimOverseer(dir, { now: t0 + 301 * min, id: "dddd" }).ok, true);
  // Inside Paseo, the claim records the session's agent id; a refresh without one keeps it, a refresh with one replaces it.
  const p1 = o.claimOverseer(dir, { now: t0 + 400 * min, id: "eeee", force: true, paseoAgentId: "pa1" });
  assert.equal(p1.lock.paseoAgentId, "pa1");
  assert.equal(o.claimOverseer(dir, { now: t0 + 401 * min, mine: "eeee" }).lock.paseoAgentId, "pa1");
  assert.equal(o.claimOverseer(dir, { now: t0 + 402 * min, mine: "eeee", paseoAgentId: "pa2" }).lock.paseoAgentId, "pa2");
  assert.equal(o.claimOverseer(dir, { now: t0 + 403 * min, id: "ffff", force: true }).lock.paseoAgentId, undefined, "a new claim outside Paseo has none");
  assert.ok(!fs.existsSync(path.join(dir, "overseer.claiming")), "the mutex is removed after a claim");
});

test("acks: recorded on disk, skipped by every watch, deleted once the signal leaves GitHub", async () => {
  const a = await import("../workflow/lib/acks.mjs");
  const { signalKeys } = await import("../workflow/lib/watch.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-acks-"));
  assert.equal(a.parseAck("#27:comment@2026-12-04T10:00:00Z"), "27:comment@2026-12-04T10:00:00Z");
  assert.equal(a.parseAck("420:land"), "420:land");
  for (const bad of ["27", "27:", "x:land", "27:Land", "27:comment@"]) assert.equal(a.parseAck(bad), null, bad);
  const sum = summarize(scanOf({ prs: [{ number: 420, issue: 1, signal: { action: "land", at: "t" } }], unanswered: [{ number: 7, title: "x", at: "2026-12-04T22:50:00Z" }] }));
  assert.equal(freshSignals(sum, [...a.readAcks(dir)]).length, 2, "no acks yet");
  a.addAcks(dir, ["420:land", "7:comment@2026-12-04T22:50:00Z", "9:revise"], { id: "aaaa" });
  assert.deepEqual(freshSignals(sum, [...a.readAcks(dir)]), []);
  // A signal no longer on GitHub loses its ack, so the same signal returning later wakes again.
  assert.deepEqual(a.pruneAcks(dir, new Set(signalKeys(sum).map((k) => k.key)), Date.now() + 1000), ["9:revise"]);
  assert.deepEqual([...a.readAcks(dir)].sort(), ["420:land", "7:comment@2026-12-04T22:50:00Z"]);
  // A new overseer starts from its own records: the acks move aside with agents.md and handled.txt.
  const o = await import("../workflow/lib/overseer.mjs");
  const c = o.claimOverseer(dir, { id: "bbbb" });
  assert.ok(c.archived.some((f) => f.endsWith("acks")));
  assert.equal(a.readAcks(dir).size, 0);
});

test("watch lock: one per repository; a dead, stale or replaced watch is taken over; only its holder refreshes or releases", async () => {
  const w = await import("../workflow/lib/watchlock.mjs");
  const o = await import("../workflow/lib/overseer.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-watch-"));
  const t0 = Date.parse("2026-12-04T10:00:00Z");
  const min = 60_000;
  const alive = new Set([100, 200]);
  const opts = (extra) => ({ host: "h", alive: (pid) => alive.has(pid), ...extra });
  o.claimOverseer(dir, { now: t0, id: "aaaa", host: "h" });
  const a = w.takeWatch(dir, opts({ pid: 100, id: "aaaa", now: t0, token: "ta" }));
  assert.equal(a.ok, true);
  // A second watch is refused while the first is live, whoever starts it.
  const b = w.takeWatch(dir, opts({ pid: 200, id: "aaaa", now: t0 + min, token: "tb" }));
  assert.equal(b.ok, false);
  assert.match(w.describeWatch(b.other), /pid 100 on h since 2026-12-04T10:00:00.000Z \(overseer aaaa\)/);
  // Only the holder's token refreshes; a refresh keeps it live past the window.
  assert.equal(w.refreshWatch(dir, "ta", t0 + 20 * min), "ok");
  assert.equal(w.takeWatch(dir, opts({ pid: 200, now: t0 + 40 * min, token: "tb" })).ok, false);
  assert.equal(w.refreshWatch(dir, "tb", t0 + 41 * min).other.token, "ta", "a refused watch learns it holds nothing");
  // Stale: not refreshed within the window (at least 30 min, or 3 intervals).
  assert.equal(w.lockGone(dir, { pid: 100, id: "aaaa", host: "h", seen: new Date(t0).toISOString(), intervalMs: 20 * min }, opts({ now: t0 + 50 * min })), null);
  const stale = w.takeWatch(dir, opts({ pid: 200, now: t0 + 51 * min, token: "tb" }));
  assert.equal(stale.ok, true);
  assert.match(stale.replaced.why, /last refreshed at 2026-12-04T10:20:00/);
  // The replaced watch sees it lost the lock on its next pass, and its release leaves the new lock alone.
  assert.equal(w.refreshWatch(dir, "ta", t0 + 52 * min).other.token, "tb");
  w.releaseWatch(dir, "ta");
  assert.ok(fs.existsSync(path.join(dir, w.WATCH_LOCK)));
  w.releaseWatch(dir, "tb");
  assert.ok(!fs.existsSync(path.join(dir, w.WATCH_LOCK)));
  // Dead pid: a crashed watch does not block a new one (checked on the same host only).
  w.takeWatch(dir, opts({ pid: 300, now: t0 + 60 * min, token: "tc" }));
  const crashed = w.takeWatch(dir, opts({ pid: 100, now: t0 + 61 * min, token: "td" }));
  assert.equal(crashed.ok, true);
  assert.match(crashed.replaced.why, /pid 300 is not running/);
  assert.equal(w.lockGone(dir, { pid: 300, id: "aaaa", host: "other", seen: new Date(t0 + 61 * min).toISOString() }, opts({ now: t0 + 62 * min })), null, "another host's pid is not checked");
  // A watch without an overseer id gives way once an overseer is online.
  assert.match(w.lockGone(dir, { pid: 100, id: null, host: "h", seen: new Date(t0 + 55 * min).toISOString() }, opts({ now: t0 + 56 * min })), /no overseer id, and an overseer is online/);
  // Replaced overseer: a watch whose overseer id no longer holds the claim is taken over at once.
  w.releaseWatch(dir, "td");
  w.takeWatch(dir, opts({ pid: 100, id: "aaaa", now: t0 + 70 * min, token: "te" }));
  o.claimOverseer(dir, { now: t0 + 70 * min, id: "cccc", force: true });
  const next = w.takeWatch(dir, opts({ pid: 200, id: "cccc", now: t0 + 71 * min, token: "tf" }));
  assert.equal(next.ok, true);
  assert.match(next.replaced.why, /overseer aaaa no longer holds the claim/);
  // A watch starting while another is taking the lock is refused as busy.
  fs.writeFileSync(path.join(dir, "watch.claiming"), String(t0 + 80 * min));
  assert.equal(w.takeWatch(dir, opts({ pid: 300, now: t0 + 80 * min + 1000 })).busy, true);
  assert.equal(w.refreshWatch(dir, "tf", t0 + 80 * min + 1000), "busy");
});

test("watch: stays quiet while the fleet is held, then reports the release once", async () => {
  const { KIT_ROOT, parseConfig } = await import("../workflow/lib/config.mjs");
  const { stateDir } = await import("../workflow/lib/state.mjs");
  const { watch } = await import("../workflow/lib/watch.mjs");
  const ml = await import("../workflow/lib/mergelock.mjs");
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
    const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
    const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root };
    const gh = { openIssues: () => [{ number: 27, title: "t", labels: [] }], openPrs: () => [], issueItems: () => [{ body: "please look", at: "2026-12-04T10:00:00Z", login: "alice", bot: false }] };
    const dir = stateDir(root);
    ml.takeLock(dir, { pr: 77, fleet: true });
    let passes = 0;
    const guard = () => {
      if (++passes === 3) ml.releaseLock(dir, 77);
    };
    // The unanswered comment is not reported during the hold (passes 1-2); the release is, once.
    assert.match(await watch(config, gh, [], { intervalMs: 1, guard }), /^fleet hold released \(PR #77 is landing an upgrade/);
    assert.equal(passes, 3);
    // After the release the next watch reports the signal as usual.
    assert.match(await watch(config, gh, [], { intervalMs: 1, guard }), /issue #27 unanswered maintainer comment/);
  } finally {
    process.env.XDG_STATE_HOME = saved;
  }
});

test("watch: rereads the acks on every pass; an ack written during a scan survives that scan's pruning", async () => {
  const { KIT_ROOT, parseConfig } = await import("../workflow/lib/config.mjs");
  const { stateDir } = await import("../workflow/lib/state.mjs");
  const { watch } = await import("../workflow/lib/watch.mjs");
  const a = await import("../workflow/lib/acks.mjs");
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
    const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
    const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root };
    const at = "2026-12-04T10:00:00Z";
    // One open issue whose newest comment is the maintainer's: an unanswered comment, signal 27:comment@<at>.
    const gh = { openIssues: () => [{ number: 27, title: "t", labels: [] }], openPrs: () => [], issueItems: () => [{ body: "please look", at, login: "alice", bot: false }] };
    const dir = stateDir(root);
    a.addAcks(dir, [`27:comment@${at}`]);
    // Pass 1 skips the acked comment; before pass 2 the ack is removed, and the running watch reports it.
    let passes = 0;
    const guard = () => {
      if (++passes === 2) fs.rmSync(path.join(dir, a.ACKS), { recursive: true });
    };
    assert.match(await watch(config, gh, [], { intervalMs: 1, guard }), /issue #27 unanswered maintainer comment/);
    assert.equal(passes, 2);
    // An ack newer than the scan start is kept even though that scan did not see its signal.
    a.addAcks(dir, ["28:land"], { now: Date.now() + 60_000 });
    assert.deepEqual(a.pruneAcks(dir, new Set(), Date.now()), []);
    assert.deepEqual(a.pruneAcks(dir, new Set(), Date.now() + 120_000), ["28:land"]);
  } finally {
    process.env.XDG_STATE_HOME = saved;
  }
});
