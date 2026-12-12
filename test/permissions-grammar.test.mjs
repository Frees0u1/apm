// Every role's compiled settings obey each provider's rule grammar. A pure compile: no provider, git, port or network.
import assert from "node:assert/strict";
import test from "node:test";
import { compile, POLICY_ROLES, validateRules } from "../workflow/lib/policy.mjs";

const vars = { worktree: "/w", repo: "/r", home: "/h", test: "npm test", setup: "npm ci", state: "/s", skills: "/k" };

for (const provider of ["claude", "codebuddy"]) {
  test(`${provider}: every role compiles clean and its rules pass the provider's grammar`, () => {
    for (const role of POLICY_ROLES) {
      const c = compile({}, role, provider, vars);
      assert.deepEqual(c.problems, [], `${role} problems`);
      assert.deepEqual(validateRules(provider, c.settings), [], `${role} grammar`);
    }
  });
}

test("claude: a Write(path) rule is caught (a Write rule never matches a path)", () => {
  const { settings } = compile({}, "implementer", "claude", vars);
  settings.permissions.allow = [...settings.permissions.allow, "Write(//w/x)"];
  assert.ok(validateRules("claude", settings).length > 0);
});
