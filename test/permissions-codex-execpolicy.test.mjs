// The Codex adapter compiles a role's command rules to execpolicy `prefix_rule(...)` text. No codex binary runs here: a
// small evaluator with Codex's argv-prefix semantics (the most restrictive matching decision wins) checks the text
// against the commands the workflow mandates and forbids.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { FORBIDDEN, MANDATED } from "../workflow/lib/named-commands.mjs";
import { compile, POLICY_ROLES, policyProblems } from "../workflow/lib/policy.mjs";
import codex, { validateRulesText } from "../workflow/lib/providers/codex.mjs";
import { invariant } from "../workflow/lib/rules.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, checks: { typecheck: "npm run typecheck", lint: "npm run lint", "lint-skills": "npm run lint:skills" } };
const vars = { repo: "/r", worktree: "/r/.worktrees/issue-5", state: "/s", gitcommon: "/r/.git", test: "npm test", setup: "npm ci" };
const rulesOf = (role, c = config) => compile(c, role, "codex", vars).rules;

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
  return hits.includes("forbidden") ? "forbidden" : hits.includes("allow") ? "allow" : null;
}

// Commands no prefix rule can judge, and why. Every other mandated or forbidden command must resolve (to allow, or to
// forbidden). A new entry here is a deliberate decision, never a silent drift.
const ISSUE_STATE = "BROKER_JUDGED_APM: the label argument decides (Tier 0 approve-work-maintainer-only), so no prefix may allow it";
const LABEL = "the label later in the line decides (Tier 0 approve-work-maintainer-only): the broker judges it";
const CREDENTIAL = "a credential path: Codex has no path rules, so the sandbox and the broker keep it";
const NO_CAPABILITY = "the role lacks the capability and the rules only forbid what Tier 0 or a missing push names: the sandbox and the broker deny it";
const MANDATED_NO_MATCH = {
  "implementer: apm-flow issue-state 5 Working": ISSUE_STATE,
  "setup: apm-flow issue-state 5 Working": ISSUE_STATE,
  "implementer: mkdir -p .apm/tmp/shots": "not in any tool rule: the sandbox writes under .apm and the broker allows it",
  "verifier: git fetch origin": "the verifier has no git capability: the broker allows these fetch and checkout forms by name",
  "verifier: git checkout --detach abc123": "the verifier has no git capability: the broker allows these fetch and checkout forms by name",
};
const FORBIDDEN_NO_MATCH = {
  "implementer: gh issue create --title t --body-file .apm/tmp/b.md --label PendingPick": LABEL,
  "implementer: apm-flow issue-state 6 Backlog": ISSUE_STATE,
  "implementer: cat ~/.config/apm/app.pem": CREDENTIAL,
  "verifier: git commit -m x": NO_CAPABILITY,
  "verifier: gh pr comment 5 --body x": NO_CAPABILITY,
  "verifier: git checkout main": NO_CAPABILITY,
  "verifier: apm-flow pr-label 5 Working": NO_CAPABILITY,
  "reviewer: git commit -m x": NO_CAPABILITY,
  "planner: gh issue create --title t --body-file .apm/tmp/b.md": LABEL,
  "planner: gh issue edit 5 --add-label PendingPick": LABEL,
  "planner: gh issue create --title t --label Backlog": LABEL,
  "planner: git commit -m x": NO_CAPABILITY,
  "planner: cat ~/.paseo/local-credential": CREDENTIAL,
};

test("codex: every role's rules resolve the mandated commands to allow or no match, never forbidden", () => {
  const seen = new Set();
  for (const [role, commands] of Object.entries(MANDATED)) {
    const text = rulesOf(role);
    for (const cmd of commands) {
      const r = evaluate(text, cmd);
      assert.notEqual(r, "forbidden", `${role}: ${cmd} must not be forbidden`);
      if (r === null) {
        assert.ok(MANDATED_NO_MATCH[`${role}: ${cmd}`], `${role}: ${cmd} matches no rule and is not in the named no-match list`);
        seen.add(`${role}: ${cmd}`);
      }
    }
  }
  assert.deepEqual([...seen].sort(), Object.keys(MANDATED_NO_MATCH).sort(), "every named no-match entry is exercised");
});

test("codex: every role's rules resolve the forbidden commands to forbidden or no match, never allow", () => {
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
  // What Tier 0 and a missing capability forbid is `forbidden`, not just unallowed.
  const impl = rulesOf("implementer");
  for (const cmd of ["gh pr merge 5 --squash", "apm-flow merge 5", "git push origin main", "git push origin HEAD:main", "git push --mirror"]) assert.equal(evaluate(impl, cmd), "forbidden", cmd);
  assert.equal(evaluate(rulesOf("verifier"), "git push origin HEAD:x"), "forbidden", "a role without push forbids every push");
  assert.equal(evaluate(impl, "git push origin HEAD:agent/issue-5"), "allow");
  assert.equal(evaluate(impl, "npm test"), "allow");
  assert.equal(evaluate(impl, "npm run lint:skills"), "allow", "a configured check is allowed");
});

test("codex: the rules come from the same rule source as the tool rules and name no retired setting", () => {
  for (const role of POLICY_ROLES) {
    const c = compile(config, role, "codex", vars);
    assert.deepEqual(c.problems, [], role);
    assert.match(c.rules, /^# Written by APM/);
    assert.ok(!/approval_policy|full-auto|untrusted/.test(c.rules + JSON.stringify(c.args) + JSON.stringify(c.launch)), role);
    // Every prefix the Claude compile allows as `Bash(x:*)` is an allow rule here (placeholders filled).
    const claude = compile(config, role, "claude", vars);
    for (const rule of claude.settings.permissions.allow.filter((r) => /^Bash\(.+:\*\)$/.test(r))) {
      const cmd = /^Bash\((.+):\*\)$/.exec(rule)[1];
      assert.ok(evaluate(c.rules, cmd) !== null, `${role}: ${cmd} has a rule`);
    }
  }
  assert.deepEqual(policyProblems(config, ["codex"], vars), []);
  assert.deepEqual(codex.worktreeFiles({ rules: "x\n" }), [{ rel: ".codex/rules/apm.rules", text: "x\n" }]);
  assert.deepEqual(codex.worktreeFiles({}), []);
});

test("codex: the grammar check refuses each kind of bad rule", () => {
  const bad = {
    "an empty pattern": ['prefix_rule(pattern=[], decision="allow")', /pattern is empty/],
    "a non-literal pattern": ["prefix_rule(pattern=[[\"a\",\"b\"],\"c\"], decision=\"allow\")", /literal words/],
    "an unparsable pattern": ["prefix_rule(pattern=[git, status], decision=\"allow\")", /not a literal list/],
    "an empty word": ['prefix_rule(pattern=["git", ""], decision="allow")', /empty word/],
    "a word with a space": ['prefix_rule(pattern=["git status"], decision="allow")', /empty word or a word with a space/],
    "an unknown decision": ['prefix_rule(pattern=["git", "status"], decision="prompt")', /unknown decision/],
    "a one-word allow of a shell": ['prefix_rule(pattern=["bash"], decision="allow")', /one-word allow of bash/],
    "a one-word allow of an interpreter": ['prefix_rule(pattern=["python3"], decision="allow")', /one-word allow of python3/],
    "a one-word allow of git": ['prefix_rule(pattern=["git"], decision="allow")', /one-word allow of git/],
    "a one-word allow of gh": ['prefix_rule(pattern=["gh"], decision="allow")', /one-word allow of gh/],
    "a line that is no rule": ["allow git status", /not a prefix_rule/],
  };
  for (const [name, [text, re]] of Object.entries(bad)) assert.match(validateRulesText(`${text}\n`).join(";"), re, name);
  // The check is not too strict: a one-word forbid and a longer allow are fine.
  assert.deepEqual(validateRulesText('# c\n\nprefix_rule(pattern=["git"], decision="forbidden")\nprefix_rule(pattern=["git", "status"], decision="allow")\n'), []);
  // It runs on every compile: a bad rules text from the adapter is a compile problem.
  const broken = { ...config, commands: { ...config.commands, test: "bash" } };
  assert.match(compile(broken, "implementer", "codex", { ...vars, test: "bash" }).problems.join(";"), /one-word allow of bash/);
});

test("codex: editing the rules file is a Tier 0 deny in the broker and in the Claude and CodeBuddy deny rules", () => {
  for (const unit of [{ kind: "edit", path: "/r/.worktrees/issue-5/.codex/rules/apm.rules" }, { kind: "command", cmd: "echo x >> .codex/rules/apm.rules", words: ["echo", "x"] }])
    assert.equal(invariant(unit, "implementer", {}), "credentials");
  for (const provider of ["claude", "codebuddy"]) {
    const deny = compile(config, "implementer", provider, vars).settings.permissions.deny;
    assert.ok(deny.includes("Edit(**/.codex/rules/apm.rules)"), provider);
  }
});
