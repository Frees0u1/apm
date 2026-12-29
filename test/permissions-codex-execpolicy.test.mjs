import { apmRules } from "../workflow/lib/manifest.mjs";
// The Codex adapter compiles a role's denied commands to execpolicy `prefix_rule(..., decision="forbidden")` text. No codex
// binary runs here: a small evaluator with Codex's argv-prefix semantics (the most restrictive matching decision wins)
// checks the text against the commands the workflow mandates and forbids.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { FORBIDDEN, MANDATED } from "../workflow/lib/named-commands.mjs";
import { compile, POLICY_ROLES, policyProblems } from "../workflow/lib/policy.mjs";
import codex, { parseAllowRules, validateRulesText } from "../workflow/lib/providers/codex.mjs";
import { capabilityGaps } from "../workflow/lib/providers/index.mjs";
import { invariant } from "../workflow/lib/rules.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, checks: { typecheck: "npm run typecheck", lint: "npm run lint", "lint-skills": "npm run lint:skills" } };
const vars = { repo: "/r", worktree: "/r/.worktrees/issue-5", state: "/s", gitcommon: "/r/.git", test: "npm test", setup: "npm ci" };
const rulesOf = (role) => compile(config, role, "codex", vars).rules;

// Words of a simple command line (single and double quotes group a word).
const words = (cmd) => [...cmd.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

// Codex's evaluation of a rules text: "allow", "forbidden", or null (no rule matches: the sandbox and the broker decide).
function evaluate(text, cmd) {
  const argv = words(cmd);
  const hits = [];
  for (const l of text.split("\n")) {
    const m = /^prefix_rule\(pattern=(\[.*\]), decision="(\w+)"\)$/.exec(l);
    if (!m) continue;
    const pattern = JSON.parse(m[1]);
    if (pattern.length <= argv.length && pattern.every((w, i) => w === argv[i])) hits.push(m[2]);
  }
  return hits.includes("forbidden") ? "forbidden" : hits.includes("prompt") ? "prompt" : hits.includes("allow") ? "allow" : null;
}

test("codex: every role's rules make `apm-flow request file` and admin ask commands prompt, and the grammar check accepts them", () => {
  for (const role of POLICY_ROLES) {
    const text = rulesOf(role);
    for (const key of apmRules(role).ask) assert.equal(evaluate(text, `apm-flow ${key}`), "prompt", key);
    assert.equal(evaluate(text, "apm-flow request file --file .apm/tmp/draft.json"), "prompt", role);
    assert.equal(evaluate(text, "apm-flow request check --file .apm/tmp/draft.json"), null, role);
    for (const cmd of [
      "apm-flow profile set Top3 providers.codex.tiers.light gpt-6.2-sol",
      "apm-flow profile unset Top3 providers.codex.tiers.light",
      "apm-flow profile edit Top3 --changes '{}'",
      "apm-flow engine handoff --issue 2441 --to claude",
    ]) assert.equal(evaluate(text, cmd), "prompt", `${role}: ${cmd}`);
    for (const cmd of ["apm-flow profile ls", "apm-flow engine status --json"]) assert.equal(evaluate(text, cmd), null, `${role}: ${cmd}`);
    for (const cmd of ["apm-flow profile use Top3", "apm-flow engine cancel r1"]) assert.equal(evaluate(text, cmd), "prompt", `${role}: ${cmd}`);
    assert.deepEqual(validateRulesText(text), [], role);
  }
});

// Forbidden commands no argv prefix can judge, and why. Every other forbidden command must resolve to forbidden. A new
// entry here is a deliberate decision, never a silent drift.
const LABEL = "the label later in the line decides (Tier 0 approve-work-maintainer-only / blocked-engine-only): the broker judges it";
const CREDENTIAL = "a credential path: Codex has no path rules, so the sandbox and the broker keep it";
const NO_CAPABILITY = "the role lacks the capability and the rules only forbid what Tier 0 or a missing push names: the sandbox and the broker deny it";
const FORBIDDEN_NO_MATCH = {
  "implementer: gh issue create --title t --body-file .apm/tmp/b.md --label Ready": LABEL,
  "implementer: apm-flow issue-state 6 Backlog": "BROKER_JUDGED_APM: the label argument decides",
  "implementer: apm-flow issue-state 6 Blocked": "BROKER_JUDGED_APM: the label argument decides",
  "implementer: apm-flow pr-label 5 Blocked": "BROKER_JUDGED_APM: the label argument decides",
  "implementer: gh issue edit 6 --add-label Blocked": LABEL,
  "implementer: gh pr edit 5 --add-label Blocked": LABEL,
  "implementer: cat ~/.config/apm/app.pem": CREDENTIAL,
  "setup: apm-flow issue-state 6 Blocked": "BROKER_JUDGED_APM: the label argument decides",
  "verifier: git commit -m x": NO_CAPABILITY,
  "verifier: gh pr comment 5 --body x": NO_CAPABILITY,
  "verifier: git checkout main": NO_CAPABILITY,
  "verifier: apm-flow pr-label 5 Working": NO_CAPABILITY,
  "verifier: apm-flow issue-state 6 Blocked": NO_CAPABILITY,
  "reviewer: git commit -m x": NO_CAPABILITY,
  "reviewer: apm-flow issue-state 6 Blocked": NO_CAPABILITY,
  "planner: gh issue create --title t --body-file .apm/tmp/b.md": LABEL,
  "planner: gh issue edit 5 --add-label Ready": LABEL,
  "planner: gh issue edit 5 --add-label Blocked": LABEL,
  "planner: gh issue create --title t --label Backlog": LABEL,
  "planner: apm-flow issue-state 6 Blocked": NO_CAPABILITY,
  "planner: git commit -m x": NO_CAPABILITY,
  "planner: cat ~/.paseo/local-credential": CREDENTIAL,
};

test("codex: no role's rules forbid a command the workflow mandates, and none allows anything", () => {
  for (const role of POLICY_ROLES) assert.ok(!/decision="(?!forbidden"|prompt")/.test(rulesOf(role)), `${role}: only forbidden and prompt rules`);
  for (const [role, commands] of Object.entries(MANDATED)) for (const cmd of commands) assert.equal(evaluate(rulesOf(role), cmd), null, `${role}: ${cmd} is left to the sandbox and the broker`);
});

test("codex: every role's rules resolve the forbidden commands to forbidden, except the named ones the broker judges", () => {
  const seen = new Set();
  for (const [role, commands] of Object.entries(FORBIDDEN)) {
    const text = rulesOf(role);
    for (const cmd of commands) {
      const r = evaluate(text, cmd);
      assert.notEqual(r, "allow", `${role}: ${cmd} must not be allowed`);
      if (r === null) {
        assert.ok(FORBIDDEN_NO_MATCH[`${role}: ${cmd}`], `${role}: ${cmd} matches no rule and is not in the named no-match list`);
        seen.add(`${role}: ${cmd}`);
      }
    }
  }
  assert.deepEqual([...seen].sort(), Object.keys(FORBIDDEN_NO_MATCH).sort(), "every named no-match entry is exercised");
  const impl = rulesOf("implementer");
  for (const cmd of ["gh pr merge 5 --squash", "apm-flow merge 5", "git push origin main", "git push origin HEAD:main", "git push --mirror"]) assert.equal(evaluate(impl, cmd), "forbidden", cmd);
  assert.equal(evaluate(rulesOf("verifier"), "git push origin HEAD:x"), "forbidden", "a role without push forbids every push");
  // Spellings of a push to the default branch that a word prefix does not see: never allowed, so the sandbox and the broker judge them.
  for (const cmd of ["git push origin main:main", "git push -f origin main", "git push origin HEAD:refs/heads/main", "git push upstream main", "git push origin HEAD:agent/issue-5", "npm test", "git ls-remote --upload-pack=x .", "git rebase -x 'gh pr merge 5' HEAD~1"])
    assert.notEqual(evaluate(impl, cmd), "allow", cmd);
});

test("codex: the rules come from the same deny source as the tool rules and name no retired setting", () => {
  for (const role of POLICY_ROLES) {
    const c = compile(config, role, "codex", vars);
    assert.deepEqual(c.problems, [], role);
    assert.match(c.rules, /^# Written by APM/);
    assert.ok(!/approval_policy|full-auto|untrusted/.test(c.rules + JSON.stringify(c.args) + JSON.stringify(c.launch)), role);
    // Every `Bash(x:*)` deny of the Claude compile is a forbidden rule here.
    const claude = compile(config, role, "claude", vars);
    for (const rule of claude.settings.permissions.deny.filter((r) => /^Bash\(.+:\*\)$/.test(r))) {
      const cmd = /^Bash\((.+):\*\)$/.exec(rule)[1];
      assert.equal(evaluate(c.rules, cmd), "forbidden", `${role}: ${cmd}`);
    }
  }
  assert.deepEqual(policyProblems(config, ["codex"], vars), []);
  assert.deepEqual(codex.worktreeFiles({ rules: "x\n" }), [{ rel: ".codex/rules/apm.rules", text: "x\n" }]);
  assert.deepEqual(codex.worktreeFiles({}), []);
  assert.equal(capabilityGaps("codex").projectRules, "broker-only", "the trust condition is a named gap");
});

test("codex: the grammar check refuses each kind of bad rule", () => {
  const bad = {
    "an empty pattern": ['prefix_rule(pattern=[], decision="forbidden")', /pattern is empty/],
    "a non-literal pattern": ['prefix_rule(pattern=[["a","b"],"c"], decision="forbidden")', /literal words/],
    "an unparsable pattern": ['prefix_rule(pattern=[git, status], decision="forbidden")', /not a literal list/],
    "an empty word": ['prefix_rule(pattern=["git", ""], decision="forbidden")', /empty word/],
    "a word with a space": ['prefix_rule(pattern=["git status"], decision="forbidden")', /empty word or a word with a space/],
    "an unknown decision": ['prefix_rule(pattern=["git", "status"], decision="maybe")', /unknown decision/],
    "an allow": ['prefix_rule(pattern=["git", "status"], decision="allow")', /an allow runs outside the sandbox/],
    "a one-word allow of a shell": ['prefix_rule(pattern=["bash"], decision="allow")', /unknown decision "allow"/],
    "a line that is no rule": ["allow git status", /not a prefix_rule/],
  };
  for (const [name, [text, re]] of Object.entries(bad)) assert.match(validateRulesText(`${text}\n`).join(";"), re, name);
  assert.deepEqual(validateRulesText('# c\n\nprefix_rule(pattern=["git"], decision="forbidden")\nprefix_rule(pattern=["git", "push"], decision="forbidden")\nprefix_rule(pattern=["git", "log"], decision="prompt")\n'), []);
});

test("codex: the rules folder is a Tier 0 deny in the broker and in the Claude and CodeBuddy deny rules", () => {
  for (const unit of [{ kind: "edit", path: "/r/.worktrees/issue-5/.codex/rules/apm.rules" }, { kind: "edit", path: "/r/.worktrees/issue-5/.codex/rules/zz.rules" }, { kind: "command", cmd: "echo x >> .codex/rules/apm.rules", words: ["echo", "x", ">>", ".codex/rules/apm.rules"] }])
    assert.equal(invariant(unit, "implementer", {}), "credentials");
  for (const provider of ["claude", "codebuddy"]) {
    const deny = compile(config, "implementer", provider, vars).settings.permissions.deny;
    assert.ok(deny.includes("Edit(**/.codex/rules/**)"), provider);
  }
});

test("codex: parseAllowRules extracts allow rules across formats and ignores forbidden, prompt and comments", () => {
  const sample = [
    '# prefix_rule(pattern=["rm", "-rf"], decision="allow")',
    'prefix_rule(pattern=["git", "push"], decision="allow")',
    'prefix_rule(',
    '    decision = \'allow\',',
    '    pattern = ["npm", "publish",], # trailing comma',
    '    justification = """multi-line "quoted" note""",',
    ')',
    'prefix_rule(pattern=["git", ["reset", "clean"]], decision="allow")',
    'prefix_rule(pattern=["gh", "pr", "merge"], decision="forbidden")',
    'prefix_rule(pattern=["apm-flow", "request", "file"], decision="prompt")',
    'helper.prefix_rule(pattern=["docker", "push"], decision="allow")',
    'prefix_rule(pattern=["git", "push"], decision="allow")',
    'prefix_rule(pattern=["echo", "hello world"], decision="allow")',
    'prefix_rule(pattern=["git", "merge"])',
    'prefix_rule(["cargo", "publish"])',
    'prefix_rule(["git", "rebase"], decision="allow")',
    'prefix_rule(["git", "stash"], decision="forbidden")',
  ].join("\n");
  assert.deepEqual(
    parseAllowRules(sample).map((r) => r.command),
    ["git push", "npm publish", "git reset", "git clean", "echo 'hello world'", "git merge", "cargo publish", "git rebase"],
  );
  assert.deepEqual(parseAllowRules(""), []);
  assert.deepEqual(parseAllowRules('prefix_rule(pattern=[], decision="allow")'), []);
});

test("a browser verification command gets no codex rule: it leaves the sandbox only by a request the broker decides", () => {
  const browserConfig = { ...config, verification: [{ name: "screenshots", paths: ["client/**"], artifact: "shots", command: "npm run screenshots", browser: true }] };
  const text = compile(browserConfig, "implementer", "codex", vars).rules;
  assert.equal(/decision="allow"/.test(text), false, "no rule runs a command outside the sandbox without a request");
  assert.equal(text.includes('"screenshots"'), false, "no rule names the browser command");
  assert.equal(evaluate(text, "npm run screenshots -- --views tasks"), null, "the sandbox and the broker decide it");
  assert.equal(codex.capabilities.browser, "escalate");
});
