// Every role's compiled settings obey each provider's rule grammar. A pure compile: no provider, git, port or network.
import assert from "node:assert/strict";
import test from "node:test";
import { compile, PASEO_STATE, POLICY_ROLES, validateRules } from "../workflow/lib/policy.mjs";
import { tier0ToolDeny } from "../workflow/lib/providers/tool-rules.mjs";
import { GUARDED } from "../workflow/lib/rules.mjs";

const vars = { worktree: "/w", repo: "/r", home: "/h", test: "npm test", setup: "npm ci", state: "/s", skills: "/k" };

const expectedGlobsFor = (entry) => {
  if (entry[0] === ".paseo") return PASEO_STATE.map((p) => `~/.paseo/${p}`);
  const isDir = entry.at(-1) === "*";
  const base = (isDir ? entry.slice(0, -1) : entry).join("/");
  const suffix = isDir ? "/**" : "";
  return [entry[0] === ".git" ? `**/${base}${suffix}` : `~/${base}${suffix}`];
};

for (const provider of ["claude", "codebuddy"]) {
  test(`${provider}: every role compiles clean and its rules pass the provider's grammar`, () => {
    for (const role of POLICY_ROLES) {
      const c = compile({}, role, provider, vars);
      assert.deepEqual(c.problems, [], `${role} problems`);
      assert.deepEqual(validateRules(provider, c.settings), [], `${role} grammar`);
    }
  });

  test(`${provider}: every role denies Read and Edit of every Tier 0 GUARDED path`, () => {
    for (const role of POLICY_ROLES) {
      const c = compile({}, role, provider, vars);
      const deny = c.settings.permissions.deny;
      for (const entry of GUARDED) {
        for (const glob of expectedGlobsFor(entry)) {
          assert.ok(deny.includes(`Read(${glob})`), `${provider}/${role} missing Read(${glob}) for ${JSON.stringify(entry)}`);
          assert.ok(deny.includes(`Edit(${glob})`), `${provider}/${role} missing Edit(${glob}) for ${JSON.stringify(entry)}`);
        }
      }
    }
  });
}

test("tier0ToolDeny: throws on an unmapped GUARDED entry", () => {
  for (const bad of [["etc", "shadow"], [".git", "*"], [".git"], [".paseo", "other"], [".ssh", "*", "id_rsa"], []]) {
    assert.throws(() => tier0ToolDeny([], [bad]), /unmapped GUARDED entry/, JSON.stringify(bad));
  }
});

test("claude: Paseo worktree is not covered by Tier 0 denies, while a guarded home directory is", () => {
  const ok = compile({}, "implementer", "claude", { ...vars, worktree: "/h/.paseo/worktrees/w1/issue-1" });
  assert.deepEqual(ok.problems, []);
  const covered = compile({}, "implementer", "claude", { ...vars, worktree: "/h/.ssh/sub" });
  assert.ok(covered.problems.some((p) => /cover the run's worktree/.test(p)), covered.problems.join("; "));
});

test("claude: a Write(path) rule is caught (a Write rule never matches a path)", () => {
  const { settings } = compile({}, "implementer", "claude", vars);
  settings.permissions.allow = [...settings.permissions.allow, "Write(//w/x)"];
  assert.ok(validateRules("claude", settings).length > 0);
});
