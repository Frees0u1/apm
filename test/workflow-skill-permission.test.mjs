// A configured design or writing skill, and the kit's own skills, load with no permission wait for every role.
import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { skillPermissionCheck } from "../workflow/lib/doctor.mjs";
import { compile, POLICY_ROLES, rolePolicy } from "../workflow/lib/policy.mjs";
import { configuredSkills } from "../workflow/lib/skill-names.mjs";
import { needsRule } from "../workflow/lib/needs-rule.mjs";

const config = { designSkills: { primary: "oil-ui", secondary: ["figma:figma-use"] }, docSkills: { en: "asd-ste100" } };
const names = configuredSkills(config);
const skill = (name) => ({ id: "s", provider: "claude", name: "Skill", kind: "tool", input: { skill: name } });
const ask = (role, name, skills = names) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request: skill(name), ctx: { worktree: "/r/w", repo: "/r", skills } });

test("configuredSkills: design, writing, selfReview and kit skills, de-duplicated", () => {
  assert.ok(["oil-ui", "figma:figma-use", "asd-ste100", "apm-work-issue"].every((n) => names.includes(n)));
  assert.equal(new Set(names).size, names.length);
  assert.ok(!names.includes(""));
  assert.ok(!names.includes("ponytail-review"));
  const withSelfReview = configuredSkills({ ...config, selfReview: { enabled: true } });
  assert.ok(withSelfReview.includes("ponytail-review"));
  const custom = { selfReview: { enabled: true, skill: "team:review" } };
  const skills = configuredSkills(custom);
  assert.ok(skills.includes("team:review"));
  assert.equal(ask("implementer", "team:review", skills).decision, "approve");
  assert.equal(ask("implementer", "ponytail-review", skills).decision, "pending");
  assert.match(skillPermissionCheck("claude", ["team:review"], () => true, []).detail, /team:review/);
  assert.ok(!skills.includes("ponytail-review"));
  const allow = compile(custom, "implementer", "claude", { worktree: "/w", repo: "/r", home: "/h" }).settings.permissions.allow;
  assert.ok(allow.includes("Skill(team:review)"));
  assert.ok(!allow.includes("Skill(ponytail-review)"));
  assert.ok(!configuredSkills({ selfReview: { enabled: true, skill: "*" } }).includes("*"));
});

test("compiled Claude and CodeBuddy policies of every role allow Skill(<name>) and never a bare Skill", () => {
  for (const provider of ["claude", "codebuddy"]) {
    for (const role of POLICY_ROLES) {
      const allow = compile(config, role, provider, { worktree: "/w", repo: "/r", home: "/h" }).settings.permissions.allow;
      for (const n of names) assert.ok(allow.includes(`Skill(${n})`), `${role}/${provider}: ${n}`);
      assert.ok(!allow.includes("Skill") && !allow.includes("Skill(*)"), `${role}/${provider}: no wildcard`);
    }
  }
});

test("a maintainer rule that denies or asks for `skill configured` removes the Skill allow rules of that role only", () => {
  for (const decision of ["deny", "ask"]) {
    const narrowed = { ...config, permissions: { rules: { reviewer: [{ match: "skill configured", decision }] } } };
    for (const provider of ["claude", "codebuddy"]) {
      const skillRules = (role) => compile(narrowed, role, provider, { worktree: "/w", repo: "/r", home: "/h" }).settings.permissions.allow.filter((r) => r.startsWith("Skill"));
      assert.deepEqual(skillRules("reviewer"), [], `${decision}/${provider}`);
      assert.ok(skillRules("implementer").includes("Skill(oil-ui)"), `${decision}/${provider}: other roles keep them`);
    }
  }
  const allowed = { ...config, permissions: { rules: { reviewer: [{ match: "skill configured", decision: "allow" }] } } };
  assert.ok(compile(allowed, "reviewer", "claude", { worktree: "/w", repo: "/r", home: "/h" }).settings.permissions.allow.includes("Skill(oil-ui)"));
});

test("broker: a configured skill is approved for every role, any other waits as needs:tool/Skill", () => {
  for (const role of POLICY_ROLES) {
    const d = ask(role, "oil-ui");
    assert.deepEqual([d.decision, d.rule], ["approve", "rule:skill configured"], role);
    const other = ask(role, "some-other-skill");
    assert.equal(other.decision, "pending", role);
    assert.equal(needsRule({ kind: "skill", subject: other.subject }), "needs:tool/Skill");
  }
});

test("doctor: an installed configured skill with no allow rule warns, a covering rule clears it", () => {
  const find = () => true;
  const bad = skillPermissionCheck("claude", ["oil-ui"], find, ["Bash(git status:*)"]);
  assert.equal(bad.ok, false);
  assert.equal(bad.level, "warn");
  assert.match(bad.detail, /oil-ui/);
  for (const rule of ["Skill(oil-ui)", "Skill", "Skill(*)"]) assert.equal(skillPermissionCheck("claude", ["oil-ui"], find, [rule]).ok, true, rule);
  // A skill that is not installed is not this check's business.
  assert.equal(skillPermissionCheck("claude", ["oil-ui"], () => false, []).ok, true);
  assert.equal(skillPermissionCheck("claude", [], find, []), null);
});
