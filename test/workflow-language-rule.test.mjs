// The output-language rule: one rule in every role brief with the resolved values, and the same words in
// every skill and agent file.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { LANGUAGE_RULE, TIME_ZONE_RULE, timeZoneRule, languageRule } from "../workflow/lib/engine/language-rule.mjs";
import { promptHashes, rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { supervisorBrief, supervisorPrompt } from "../workflow/lib/engine/supervisor-agent.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, root: "/repo", submit: { language: "ja" }, report: { timeZone: "Asia/Tokyo", language: "zh-CN" }, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 2 } } };
const REPO = path.join(KIT_ROOT, "..");

test("The zone rule uses the host zone for old configs and the layout hash reflects the zone", () => {
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(timeZoneRule({}), `${TIME_ZONE_RULE} Resolved: \`report.timeZone\` = \`${host}\`.`);
  const other = { ...config, report: { ...config.report, timeZone: "UTC" } };
  assert.notEqual(promptHashes(config).layout, promptHashes(other).layout);
  assert.deepEqual(promptHashes(config), promptHashes({ ...config }));
});

const JOBS = [
  { role: "implementer", issue: 12, pr: null, phase: "implement" },
  { role: "implementer", issue: 12, pr: null, phase: "implement", stablePromptPrefix: true },
  { role: "planner", issue: 12 },
  { role: "verifier", issue: 12, pr: 30, verify: { head: "b".repeat(40) } },
  { role: "reviewer", issue: 12, pr: 30, review: { focus: "x", paths: [], head: "a".repeat(40), slot: 0 } },
];

test("language rule: the formatter adds the resolved values and defaults both to en", () => {
  assert.ok(languageRule(config).startsWith(LANGUAGE_RULE));
  assert.match(languageRule(config), /`submit.language` = `ja`; `report.language` = `zh-CN`/);
  assert.match(languageRule({}), /`submit.language` = `en`; `report.language` = `en`/);
});

test("language rule: the rule names GitHub text and filings for submit.language and card fields for report.language", () => {
  const [github, card] = LANGUAGE_RULE.split("Write each decision-card field in ");
  assert.match(github, /GitHub text and repository text in `submit.language`/);
  assert.match(github, /defect filings/);
  for (const field of ["needs", "options[].label", "options[].does", "options[].pros", "options[].cons", "recommendWhy", "--why"]) assert.ok(card.includes(field), field);
  assert.match(card, /^`report.language`/);
  assert.match(card, /supervisor reports/);
});

test("language rule: every role prompt carries both resolved languages", () => {
  for (const job of JOBS) {
    const prompt = rolePrompt(job, "run-1", config);
    assert.ok(prompt.includes(languageRule(config)), `${job.role}${job.stablePromptPrefix ? " (stable prefix)" : ""}`);
    assert.ok(prompt.includes(timeZoneRule(config)), job.role);
  }
});

test("language rule: the prompt hashes move with the configured languages", () => {
  const other = { ...config, report: { language: "en" } };
  assert.notEqual(promptHashes(config).layout, promptHashes(other).layout);
  assert.equal(promptHashes(config).layout, promptHashes(config).layout);
});

test("language rule: the supervisor brief and prompt carry both resolved languages in every mode", () => {
  const args = { repo: "acme/widgets", language: "zh-CN", submitLanguage: "ja" };
  for (const mode of ["copilot", "autopilot"]) {
    const brief = supervisorBrief({ ...args, mode });
    assert.ok(brief.includes(languageRule({ submit: { language: "ja" }, report: { language: "zh-CN" } })), mode);
    assert.match(brief, /zh-CN, report\.language|in zh-CN \(report\.language\)/);
  }
  for (const mode of ["copilot", "autopilot"]) {
    for (const authorized of [true, false]) {
      const options = { ...args, mode, authorized, timeZone: config.report.timeZone };
      assert.ok(supervisorBrief(options).includes(timeZoneRule(config)));
      assert.ok(supervisorPrompt(options).includes(timeZoneRule(config)));
    }
  }
  const unauthorized = supervisorBrief({ ...args, mode: "autopilot", authorized: false });
  assert.match(unauthorized, /zh-CN, report\.language/);
  assert.ok(supervisorPrompt({ ...args, root: "/repo", rules: [], decisions: [] }).includes("`submit.language` = `ja`"));
  assert.match(supervisorBrief({ repo: "acme/widgets" }), /`submit.language` = `en`; `report.language` = `en`/);
});

test("language rule: every skill and the verifier agent carry the rule word for word", () => {
  const files = [
    "skills/apm-plan-issue/SKILL.md",
    "skills/apm-work-issue/SKILL.md",
    "skills/apm-work-issue/references/blocked.md",
    "skills/apm-polish-pr/SKILL.md",
    "skills/apm-request/SKILL.md",
    "skills/apm-supervisor/SKILL.md",
    "skills/apm-setup/SKILL.md",
    "agents/apm-verifier.md",
  ];
  for (const file of files) {
    const text = fs.readFileSync(path.join(REPO, file), "utf8");
    assert.ok(text.includes(LANGUAGE_RULE), file);
    assert.doesNotMatch(text, /intake\.language/, file);
  }
});

test("language rule: the spec holds the Output language table with every output", () => {
  const spec = fs.readFileSync(path.join(REPO, "workflow", "spec", "report.md"), "utf8");
  const section = spec.slice(spec.indexOf("## Output language"), spec.indexOf("## PR body tables"));
  for (const output of ["Issue titles", "Plans", "PR titles", "GitHub comments", "Review findings", "Verifier reports", "Commit messages and code comments", "no language tag", "Board UI", "Decision cards", "Supervisor reports", "Notifications", "Interactive replies"]) assert.ok(section.includes(output), output);
  assert.match(section, /Dual-destination rule/);
});
