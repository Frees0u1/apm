import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryCheck } from "../workflow/lib/doctor.mjs";
import { cronTimes, renderCron } from "../workflow/lib/schedule.mjs";
import { SKIP_LINE } from "../workflow/lib/test-slot.mjs";
import { resolveWorkflow } from "../server/workflow.ts";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
// The template with the given keys replaced (board keys merged into its board mapping).
const withKeys = (yaml) => {
  const doc = YAML.parse(template);
  const over = YAML.parse(yaml);
  return YAML.stringify({ ...doc, ...over, board: { ...doc.board, ...(over.board || {}) }, dispatch: { ...doc.dispatch, ...(over.dispatch || {}) } });
};

test("config: the CLI and the board agree on asset branch names", () => {
  for (const name of ["ci/images", "pr-assets", "HEAD", "a..b", "a.lock", "-main", "a?b", ""]) {
    const text = withKeys(`assetBranch: "${name}"`);
    const cli = parseConfig(text).errors.filter((e) => e.startsWith("assetBranch:"));
    const board = resolveWorkflow(text);
    assert.deepEqual(board.error?.match(/assetBranch: [^;]*/g) ?? [], cli);
    assert.equal(board.workflow.assetBranch, cli.length ? "" : name);
  }
});

test("config: the CLI and the board accept and reject the same board keys", () => {
  const cases = [
    ["approveCommand: \"\"", true],
    ["approveCommand: /ship", false],
    ["approveCommand: \"lgtm please\"", true],
    ["board: {unblockTo: Blocked}", true],
    ["board: {unblockTo: Nowhere}", true],
    ["board: {unblockTo: Backlog}", false],
    ["board: {blockedTemplate: \"<!-- apm:needs-user -->\\n{reason} {needed}\"}", true],
    ["board: {blockedTemplate: 42}", true],
    ["board: {blockedTemplate: \"<!-- apm:blocked -->\\n{reason} {needed}\"}", false],
    ["board: {verdictPattern: \"(\"}", true],
  ];
  for (const [yaml, bad] of cases) {
    const text = withKeys(yaml);
    const cli = parseConfig(text).errors.some((e) => /^(approveCommand|board\.)/.test(e));
    const board = !!resolveWorkflow(text).error;
    assert.equal(cli, bad, `CLI on ${yaml}`);
    assert.equal(board, bad, `board on ${yaml}`);
  }
});

test("config: the CLI and the board accept and reject the same guidance", () => {
  const cases = [
    ["guidance: \"\"", false],
    ["guidance: \"Prefer small PRs.\\nKeep tests close.\\tThanks.\"", false],
    ["guidance: 42", true],
    ["guidance: [a]", true],
    ["guidance: \"a\\u0000b\"", true],
    ["guidance: \"a\\rb\"", true],
    ["guidance: \"a\\u0085b\"", true],
    [`guidance: "${"x".repeat(4000)}"`, false],
    [`guidance: "${"x".repeat(4001)}"`, true],
    [`guidance: "${"😀".repeat(3000)}"`, false],
    [`guidance: "${"😀".repeat(4001)}"`, true],
  ];
  for (const [yaml, bad] of cases) {
    const text = withKeys(yaml);
    const cli = parseConfig(text).errors.filter((e) => e.startsWith("guidance:"));
    const board = (resolveWorkflow(text).error ?? "").match(/guidance: [^;]*/g) ?? [];
    assert.equal(cli.length > 0, bad, `CLI on ${yaml.slice(0, 40)}`);
    assert.deepEqual(board, cli, `board on ${yaml.slice(0, 40)}`);
    // The board keeps a valid value and falls back to "" for a bad one.
    assert.equal(resolveWorkflow(text).workflow.guidance, bad ? "" : YAML.parse(text).guidance, `board value on ${yaml.slice(0, 40)}`);
  }
  assert.equal(resolveWorkflow(null).workflow.guidance, "");
  assert.equal(resolveWorkflow(withKeys("guidance: \"Prefer small PRs.\"")).workflow.guidance, "Prefer small PRs.");
});

test("config: the CLI and the board accept and reject the same intake, issueTypes and label groups", () => {
  const cases = [
    ["intake: {state: Triage}", false],
    ["intake: {state: Backlog, guidance: \"Name the screen.\"}", false],
    ["intake: {duplicateTitle: warn}", false],
    ["intake: {duplicateTitle: error}", false],
    ["intake: {duplicateTitle: off}", false],
    ["intake: {duplicateTitle: strict}", true],
    ["intake: {duplicateTitle: 42}", true],
    ["intake: {state: Ready}", true],
    ["intake: {state: Working}", true],
    ["intake: {language: zh-CN}\nsubmit: null", false],
    ["intake: {language: \"\"}\nsubmit: null", false],
    ["intake: {language: English}\nsubmit: null", true],
    ["submit: {language: zh-CN}", false],
    ["submit: {language: en-US}", false],
    ["submit: {language: \"\"}", true],
    ["submit: {language: English}", true],
    ["submit: {language: 42}", true],
    ["submit: en", true],
    ["intake: {guidance: 42}", true],
    ["intake: Triage", true],
    ["issueTypes: [Bug, Feature]", false],
    ["issueTypes: []", false],
    ["issueTypes: Bug", true],
    ["issueTypes: [1, 2]", true],
  ];
  for (const [yaml, bad] of cases) {
    const text = withKeys(yaml);
    const cli = parseConfig(text).errors.some((e) => /^(intake|submit|issueTypes)/.test(e));
    const board = !!resolveWorkflow(text).error;
    assert.equal(cli, bad, `CLI on ${yaml}`);
    assert.equal(board, bad, `board on ${yaml}`);
  }
  // A bad intake never hides a bad submit: both report both errors in one pass.
  const both = withKeys("intake: text\nsubmit: {language: Chinese}");
  const cliBoth = parseConfig(both).errors.filter((e) => /^(intake|submit)/.test(e));
  assert.equal(cliBoth.length, 2, cliBoth.join(" | "));
  const boardBoth = resolveWorkflow(both).error;
  for (const e of cliBoth) assert.ok(boardBoth.includes(e), `the board gives "${e}"`);
  // intake.language is renamed: both warn with the same words, which name the migration, and both use its value.
  const stale = withKeys("intake: {state: Triage, language: zh-CN}\nsubmit: null");
  const cliStale = parseConfig(stale);
  assert.deepEqual(cliStale.errors.filter((e) => /^(intake|submit)/.test(e)), []);
  assert.match(cliStale.warnings[0], /^intake\.language: renamed to submit\.language; .*apm-flow migrate/);
  assert.equal(cliStale.config.submit.language, "zh-CN");
  const boardStale = resolveWorkflow(stale);
  assert.equal(boardStale.error, null);
  assert.ok(boardStale.warning.includes(cliStale.warnings[0]), "the board gives the CLI's message");
  assert.equal(boardStale.workflow.submit.language, "zh-CN");
  // Both keys set: the new key wins on both sides.
  const conflict = withKeys("intake: {language: zh-CN}\nsubmit: {language: en}");
  assert.equal(parseConfig(conflict).config.submit.language, "en");
  assert.equal(resolveWorkflow(conflict).workflow.submit.language, "en");
  assert.match(resolveWorkflow(conflict).warning, /submit\.language is set too/);
  // An empty old value is dropped with a warning: the default stays.
  assert.equal(parseConfig(withKeys("intake: {language: \"\"}\nsubmit: null")).config.submit.language, "en");
  assert.equal(resolveWorkflow(withKeys("intake: {language: \"\"}\nsubmit: null")).workflow.submit.language, "en");
  // A label in no known group: both name it, and the board keeps the other labels.
  const doc = YAML.parse(template);
  doc.labels.push({ name: "Odd", group: "nope", color: "000000" });
  const text = YAML.stringify(doc);
  assert.ok(parseConfig(text).errors.some((e) => /^labels\[\d+\] \(Odd\): group must be one of/.test(e)));
  const { workflow, error } = resolveWorkflow(text);
  assert.match(error, /labels\[\d+\] \(Odd\): group must be one of/);
  assert.ok(workflow.labels.some((l) => l.name === "Priority:P1" && l.group === "priority"));
  assert.ok(!workflow.labels.some((l) => l.name === "Odd"));
  // Without a Backlog state label, intake.state: Backlog is refused by both.
  const noBacklog = YAML.parse(template);
  noBacklog.labels = noBacklog.labels.filter((l) => l.name !== "Backlog");
  noBacklog.intake = { state: "Backlog" };
  const t2 = YAML.stringify(noBacklog);
  assert.ok(parseConfig(t2).errors.some((e) => e.startsWith("intake.state")));
  assert.match(resolveWorkflow(t2).error, /intake\.state/);
  // The template's own values resolve on the board.
  assert.deepEqual(resolveWorkflow(template).workflow.intake, { state: "Triage", guidance: "", duplicateTitle: "warn" });
  assert.deepEqual(resolveWorkflow(template).workflow.submit, { language: "en" });
  // An invalid intake.duplicateTitle reports the same error on both sides and falls back to "warn" on the board.
  const badDup = withKeys("intake: {duplicateTitle: strict}");
  const cliBadDup = parseConfig(badDup).errors.find((e) => e.startsWith("intake.duplicateTitle:"));
  const boardBadDup = resolveWorkflow(badDup);
  assert.equal(cliBadDup, "intake.duplicateTitle: one of warn, error, off");
  assert.ok(boardBadDup.error.includes(cliBadDup));
  assert.equal(boardBadDup.workflow.intake.duplicateTitle, "warn");
});

test("config: the CLI and the board accept and reject the same maintainers", () => {
  const cases = [
    ["maintainers: [alice]", false],
    ["maintainers: [alice, \"@owner\"]", false],
    ["maintainers: alice", true],
    ["maintainers: []", true],
    ["maintainers: [alice, 42]", true],
    ["maintainers: {alice: true}", true],
    ["maintainers: null", true],
  ];
  for (const [yaml, bad] of cases) {
    const text = withKeys(yaml);
    const cli = parseConfig(text).errors.some((e) => e.startsWith("maintainers"));
    const { workflow, error } = resolveWorkflow(text);
    assert.equal(cli, bad, `CLI on ${yaml}`);
    assert.equal(!!error, bad, `board on ${yaml}`);
    if (bad) {
      assert.match(error, /maintainers: list at least one GitHub login/);
      assert.deepEqual(workflow.maintainers, [], `board falls back to no maintainers on ${yaml}`);
    }
  }
});

test("config: types of the template and memory path are checked without throwing", () => {
  const errs = (yaml) => parseConfig(withKeys(yaml)).errors;
  assert.ok(errs("verifierMemory: ../outside.md").some((e) => e.startsWith("verifierMemory")));
  assert.ok(errs("verifierMemory: docs/../../x.md").some((e) => e.startsWith("verifierMemory")));
  assert.deepEqual(errs("verifierMemory: docs/verifier.md"), []);
});

test("cron: only intervals cron can express", () => {
  assert.equal(cronTimes(10), "*/10 * * * *");
  assert.equal(cronTimes(120), "0 */2 * * *");
  assert.equal(cronTimes(1440), "0 0 * * *");
  for (const n of [7, 90, 100, 300]) assert.throws(() => cronTimes(n), /cron cannot run every/);
  assert.match(renderCron({ intervalMinutes: 15, cwd: "/r", pathEnv: "/bin", program: ["node", "x"], logFile: "/l" }), /^\*\/15 \* \* \* \* cd/);
});

test("doctor: an oversize memory file warns, a missing section fails", () => {
  const big = `# Verifier memory\n\n## Invariants\n\n## Always check\n\n## Recurring pitfalls\n\n## Intentional (not bugs)\n${"- x\n".repeat(130)}`;
  assert.equal(memoryCheck("m.md", big).level, "warn");
  assert.equal(memoryCheck("m.md", "# Verifier memory\n").level, "error");
});

test("template: uncommenting every provider override gives valid YAML, one block per provider", () => {
  // The provider overrides are machine settings: their commented block is in the settings template.
  const lines = fs.readFileSync(path.join(KIT_ROOT, "templates", "settings.yml"), "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("# providers:"));
  const out = lines.slice(at).map((l) => l.replace(/^# ?/, ""));
  const doc = YAML.parse(out.join("\n"));
  assert.deepEqual(Object.keys(doc.providers), ["claude", "codex", "agy"]);
  assert.ok(doc.providers.claude.command.includes("--dangerously-skip-permissions"));
  assert.ok(doc.providers.codex.command.includes("--dangerously-bypass-approvals-and-sandbox"));
});

test("dispatcher: the posted report stops at the closing fence", async () => {
  const { reportText } = await import("../workflow/lib/report.mjs");
  const block = '```apm-report\n{"v":1}\n```';
  assert.equal(reportText(`details\n${block}\ntokens used: 12\r\ncodex exited\n`), `details\n${block}`);
  assert.equal(reportText(`a\r\n${block.replace(/\n/g, "\r\n")}\r\ntrailer`), `a\n${block}`);
  assert.equal(reportText("no block"), "no block");
});

test("headless access: detected from the providers' own settings files", async () => {
  const { HEADLESS_ACCESS, PROVIDERS } = await import("../workflow/lib/providers.mjs");
  const files = (map) => (f) => Object.entries(map).find(([k]) => f.endsWith(k))?.[1] ?? null;
  assert.equal(HEADLESS_ACCESS.claude(files({}), "/r").length, 2);
  assert.deepEqual(HEADLESS_ACCESS.claude(files({ "/r/.claude/settings.json": JSON.stringify({ permissions: { allow: ["Bash(git push:*)", "Bash(gh:*)"] } }) }), "/r"), []);
  assert.equal(HEADLESS_ACCESS.claude(files({ "settings.local.json": "{broken" }), "/r").length, 2);
  assert.equal(HEADLESS_ACCESS.codex(files({ "config.toml": 'model = "x"\n' })).length, 1);
  assert.deepEqual(HEADLESS_ACCESS.codex(files({ "config.toml": "[sandbox_workspace_write]\nnetwork_access = true\n" })), []);
  // Brackets in a value before the setting, and the setting in another section, are handled.
  assert.deepEqual(HEADLESS_ACCESS.codex(files({ "config.toml": '[sandbox_workspace_write]\nwritable_roots = ["/r/.git"]\nnetwork_access = true\n' })), []);
  assert.deepEqual(HEADLESS_ACCESS.codex(files({ "config.toml": "[sandbox_workspace_write] # note\nnetwork_access = true\n" })), []);
  assert.equal(HEADLESS_ACCESS.codex(files({ "config.toml": "[sandbox_workspace_write]\nwritable_roots = []\n[other]\nnetwork_access = true\n" })).length, 1);
  // An invalid config.toml reports the gap and does not throw.
  assert.equal(HEADLESS_ACCESS.codex(files({ "config.toml": "[sandbox_workspace_write\nnetwork_access = true\n" })).length, 1);
  // Codex CLI 0.173.0 has no `exec --full-auto`; the default uses the explicit sandbox flag.
  assert.deepEqual(PROVIDERS.codex.command.slice(0, 4), ["codex", "exec", "--sandbox", "workspace-write"]);
  // Muse: writes outside the worktree are the gap until the local profile lifts the sandbox.
  assert.equal(HEADLESS_ACCESS.muse(files({}), "/r").length, 1);
  assert.equal(HEADLESS_ACCESS.muse(files({}), "/r", { sandboxNetwork: "restricted" }).length, 2);
  assert.deepEqual(HEADLESS_ACCESS.muse(files({}), "/r", { disableSandbox: true }), []);
});

test("READMEs: switcher both ways, and both link every docs page", () => {
  const repoRoot = path.dirname(KIT_ROOT);
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const en = read("README.md");
  const zh = read("README.zh-CN.md");
  assert.ok(en.includes("](README.zh-CN.md)") || en.includes('href="README.zh-CN.md"'), "README.md links the Chinese version");
  assert.ok(zh.includes('href="README.md"'), "README.zh-CN.md links the English version");
  const pages = fs.readdirSync(path.join(repoRoot, "docs")).filter((f) => f.endsWith(".md") && !["design.md", "skill-kit-maintenance.md", "workflow-kit-plan.md"].includes(f));
  for (const page of pages.filter((f) => !f.endsWith(".zh-CN.md"))) {
    const zhTwin = page.replace(/\.md$/, ".zh-CN.md");
    assert.ok(en.includes(`docs/${page}`), `README.md links docs/${page}`);
    assert.ok(zh.includes(`docs/${page}`) || (pages.includes(zhTwin) && zh.includes(`docs/${zhTwin}`)), `README.zh-CN.md links docs/${page} or docs/${zhTwin}`);
  }
  // A Chinese page is reached from the switcher of its English page, and links back.
  for (const page of pages.filter((f) => f.endsWith(".zh-CN.md"))) {
    const twin = page.replace(".zh-CN.md", ".md");
    assert.ok(read(`docs/${twin}`).includes(`href="${page}"`), `docs/${twin} links docs/${page}`);
    assert.ok(read(`docs/${page}`).includes(`href="${twin}"`), `docs/${page} links docs/${twin}`);
  }
});

test("design review: docs, spec, skills and verifier state the same requirements", () => {
  const repoRoot = path.dirname(KIT_ROOT); // KIT_ROOT is <repo>/workflow
  const readFile = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  // The design text of apm-work-issue sits in references/design.md, which SKILL.md links by trigger line.
  const SKILL = "skills/apm-work-issue/SKILL.md";
  const read = (rel) => (rel === SKILL ? `${readFile(rel)}\n${readFile("skills/apm-work-issue/references/design.md")}` : readFile(rel));
  assert.match(readFile(SKILL), /\]\(references\/design\.md\)/, "SKILL.md links references/design.md");
  const files = ["docs/workflow.md", "workflow/spec/states.md", "skills/apm-work-issue/SKILL.md", "skills/apm-supervisor/SKILL.md", "agents/apm-verifier.md"];
  for (const rel of files) {
    const text = read(rel);
    assert.match(text, /design-review\.md/, `${rel} links the design review spec`);
    for (const term of ["**Before**", "**After**", "Figma"]) assert.ok(text.includes(term), `${rel} names ${term}`);
    assert.match(text, /assetBranch/);
    assert.match(text, /pr-assets/, `${rel} hosts screenshots on the pr-assets branch`);
    assert.match(text, /reason|why there is none|why not/i, `${rel} keeps the no-Figma fallback`);
  }
  // Those who upload or check the images say why --attach is out, or name the hosted URL forms.
  for (const rel of ["docs/workflow.md", "skills/apm-work-issue/SKILL.md"]) assert.ok(read(rel).includes("--attach") && read(rel).includes("GitHub App"), `${rel} says --attach refuses GitHub App tokens`);
  for (const form of ["apm-flow config get assetBranch", "blob/<assetBranch>/", "github.com/user-attachments/"]) assert.ok(read("agents/apm-verifier.md").includes(form), `verifier accepts ${form}`);
  for (const rel of ["workflow/lib/help.mjs", "docs/board.md", "workflow/spec/permissions.md", "workflow/spec/design-review.md", "server/board.ts"]) {
    assert.match(read(rel), /assetBranch/, rel);
  }
  const spec = read("workflow/spec/design-review.md");
  for (const term of ["every revision", "pr-assets", "?raw=true", "installation tokens", "no screenshot files", "Screenshots at <short sha>", "AI credits", "rate limits", "generate_figma_design", "Copy link to selection", "send_code_to_figma", "`verification` entry", "static HTML prototype", "Capture: none", "get_design_context", "get_screenshot", "get_metadata", "generate_image", "send_prompt"]) assert.ok(spec.includes(term), `design-review.md covers ${term}`);
  // The free HTML path and its forbidden tools are named wherever the agent or the maintainer reads about Figma.
  // Only the guide of this repository names the flag that keeps its renderer build. Shared text names the configured command.
  for (const rel of ["skills/apm-work-issue/references/design.md", "agents/apm-verifier.md", "workflow/spec/design-review.md"]) {
    const text = read(rel);
    assert.ok(!text.includes("APM_KEEP_BUILD"), `${rel} names no local flag`);
    assert.match(text, /verification/, `${rel} uses the matching verification entry`);
    assert.match(text, /static HTML prototype/, `${rel} keeps the static prototype source`);
  }
  // The static prototype is also the source when no verification entry matches the change.
  assert.match(read("skills/apm-work-issue/references/design.md"), /no entry matches, or the command keeps no page/, "the skill gives the static prototype for a change with no matching entry");
  assert.ok(read("docs/figma-design-review.md").includes("APM_KEEP_BUILD"), "the guide of this repository names the flag");
  for (const rel of ["skills/apm-work-issue/SKILL.md", "docs/figma-design-review.md"]) {
    const text = read(rel);
    for (const term of ["send_code_to_figma", "get_design_context", "get_screenshot", "get_metadata", "generate_image", "send_prompt"]) assert.ok(text.includes(term), `${rel} names ${term}`);
  }
  for (const rel of ["skills/apm-work-issue/SKILL.md", "agents/apm-verifier.md", "docs/workflow.md"]) assert.match(read(rel), /Capture: none|HTML path|HTML import/, `${rel} gates the no-Figma fallback on the HTML path`);
  // The review link has one order: a Prototype line, else a Figma link, else a recorded fallback.
  for (const rel of ["workflow/spec/design-review.md", "skills/apm-work-issue/SKILL.md", "agents/apm-verifier.md"]) {
    assert.match(read(rel), /`Prototype: <server> <slug>\/r<N>`[^]*?(?:else|step 2|Figma)/, `${rel} states the Prototype line first`);
    assert.ok(read(rel).indexOf("Prototype:") < read(rel).indexOf("Capture: none"), `${rel} names Prototype before Capture: none`);
  }
  assert.match(read("workflow/spec/design-review.md"), /After a successful push, the agent makes no Figma file/, "the spec makes no Figma file after a prototype push");
  assert.match(read("skills/apm-work-issue/SKILL.md"), /After a successful push, make no Figma file/, "the skill makes no Figma file after a prototype push");
  assert.match(read("agents/apm-verifier.md"), /valid `Prototype:` line with no `Capture:` line passes/, "the verifier accepts a Prototype-only body");
  assert.match(read("workflow/spec/states.md"), /review link: a valid `Prototype: <server> <slug>\/r<N>` line, else a Figma link/, "states.md accepts a Prototype-only draft");
  assert.match(read("docs/figma-design-review.md"), /checks the `Prototype:` and `Capture:` lines/, "the Figma guide says the design check reads both lines");
  assert.match(read("workflow/spec/design-review.md"), /inspects the prototype from the `Prototype:` line/, "the spec intro sends the maintainer to the prototype first");
  assert.ok(!/agent also creates a Figma file/.test(read("docs/workflow.md")), "docs/workflow.md no longer says the agent also creates a Figma file");
});

test("planner and verifier rules: repository rules override plan non-goals across skill, agent, spec and docs", () => {
  const repoRoot = path.dirname(KIT_ROOT);
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const planSkill = read("skills/apm-plan-issue/SKILL.md");
  assert.match(planSkill, /AGENTS\.md/, "planner reads AGENTS.md");
  assert.match(planSkill, /never exclude them in `nonGoals` unless a maintainer comment explicitly waives them/, "planner keeps required deliverables out of nonGoals");
  const verifier = read("agents/apm-verifier.md");
  assert.match(verifier, /independently of plan non-goals/, "verifier checks repository rules independently of plan non-goals");
  assert.match(verifier, /unless a maintainer comment explicitly waived it/, "verifier respects explicit maintainer waiver");
  assert.match(verifier, /user-visible PR missing a required docs or spec update/, "verifier scopes docs/spec block to user-visible PRs so non-applicable changes pass");
  assert.match(verifier, /Deviations from the plan/, "verifier references Deviations from the plan");
  for (const rel of ["workflow/spec/states.md", "workflow/spec/report.md", "docs/workflow.md"]) {
    assert.match(read(rel), /Deviations from the plan/, `${rel} records departures from plan non-goals`);
  }
  assert.match(read("docs/workflow.md"), /unless a maintainer comment explicitly waived it/, "docs/workflow.md mirrors maintainer waiver exception");
});

test("empty commands.test: the skill and the verifier use one skip line and judge the default branch's value", () => {
  const repoRoot = path.dirname(KIT_ROOT);
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const line = "`Full test: not configured (commands.test is empty), skipped with a warning`";
  for (const rel of ["skills/apm-work-issue/SKILL.md", "agents/apm-verifier.md", "workflow/spec/config.md", "workflow/spec/permissions.md"]) assert.ok(read(rel).includes(line), `${rel} names the skip line`);
  assert.equal(`\`${SKIP_LINE}\``, line, "the line `apm-flow test` prints is the line of the skill");
  assert.ok(read("docs/development.md").includes(SKIP_LINE), "docs/development.md names the line `apm-flow test` prints");
  // A PR's own config must not switch off its own full test: the verifier reads the base copy and blocks the change.
  const verifier = read("agents/apm-verifier.md");
  assert.ok(verifier.includes("`git show origin/<default branch>:.github/apm/config.yml`. Never use the PR's own copy."), "verifier reads commands.test from the default branch");
  assert.match(verifier, /A diff can empty or change `commands\.test` without a maintainer request\. Mark that diff as blocking/, "verifier blocks an unrequested change to commands.test");
  assert.match(read("skills/apm-work-issue/SKILL.md"), /The skip applies only when `commands\.test` is empty on the default branch\./, "implementer judges the default branch's value");
});

test("sandbox refusal: skill, card example, guide and spec say a reply cannot grant it (#2181)", () => {
  const repoRoot = path.dirname(KIT_ROOT);
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const skill = read("skills/apm-work-issue/SKILL.md");
  assert.match(skill, /broker request that a maintainer can grant opens a permission card/);
  assert.match(skill, /A reply on a `needs-user` card cannot override either of them/);
  const blocked = read("skills/apm-work-issue/references/blocked.md");
  assert.match(blocked, /## Sandbox refusal/);
  assert.match(blocked, /index\.lock': Operation not permitted/, "card example uses the #2160 refusal");
  assert.match(blocked, /回复无法修改沙箱/, "example question says a reply cannot change the sandbox");
  assert.match(blocked, /It does not ask for permission/);
  assert.match(blocked, /gh issue list --search/, "defect filing rule");
  assert.match(blocked, /recommend `Blocked` until a kit fix/);
  assert.match(read("docs/workflow.md"), /A reply on the card cannot change a broker denial or a refusal by the provider sandbox/);
  assert.match(read("workflow/spec/report.md"), /A reply cannot change a broker denial or a refusal by the provider sandbox/);
});

test("skill and permissions spec name .apm/tmp as the scratch folder and keep the system temp area held (#2042)", () => {
  const repoRoot = path.dirname(KIT_ROOT);
  const read =(rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  assert.match(read("skills/apm-work-issue/SKILL.md"), /Put each scratch folder .* at `\.apm\/tmp\/<name>`.*Never use the system temp area.*`escapes-worktree`/, "skill names the scratch folder");
  for (const rel of ["workflow/spec/permissions.md", "docs/headless-permissions.md"]) {
    assert.match(read(rel), /scratch folder is the worktree's `\.apm\/tmp`.*system temp area.*`escapes-worktree`/, `${rel} names the scratch folder`);
  }
});

test("verifier reads individual config fields and checks recorded merge evidence", () => {
  const instructions = fs.readFileSync(path.join(KIT_ROOT, "..", "agents", "apm-verifier.md"), "utf8");
  for (const field of ["maintainers", "verifierMemory", "docSkills"]) {
    assert.ok(instructions.includes(`\`apm-flow config get ${field}\``), field);
  }
  assert.doesNotMatch(instructions, /Run `apm-flow config` for/);
  assert.match(instructions, /Check the recorded result\. Never run `git show --remerge-diff`\./);
  assert.match(instructions, /Mark a missing result as blocking if the range includes a merge of the default branch\./);
});
