// What the provider adapters own (workflow/lib/providers/): how a request is read, the agy rule file and the headless checks.
import assert from "node:assert/strict";
import test from "node:test";
import { effectiveSpec } from "../workflow/lib/agysettings.mjs";
import { decide, normalize } from "../workflow/lib/broker.mjs";
import { brokerContext } from "../workflow/lib/engine/permissions.mjs";
import { agyKitSpec, COMPILED_PROVIDERS, compile, modeFor, POLICY_ROLES, rolePolicy, validateRules } from "../workflow/lib/policy.mjs";
import { HEADLESS_ACCESS } from "../workflow/lib/providers.mjs";
import { PROVIDER_IDS, providerFor, TOOL_UNION, toolsFor } from "../workflow/lib/providers/index.mjs";

const tool = (name, input) => ({ id: "p", name, kind: "tool", input });

test("normalize: the same tool name reads differently for the provider that sends it", () => {
  // `apply_patch` and `write_file` are edits for Codex and agy, and nothing the claude adapter knows.
  assert.equal(normalize(tool("apply_patch", { path: "/w/a" }), "codex").kind, "edit");
  assert.equal(normalize(tool("apply_patch", { path: "/w/a" }), "claude").kind, "other");
  assert.equal(normalize(tool("write_file", { path: "/w/a" }), "agy").kind, "edit");
  assert.equal(normalize(tool("write_file", { path: "/w/a" }), "claude").kind, "other");
  // `read_file` is agy's read; `Read` is Claude's.
  assert.equal(normalize(tool("read_file", { path: "/w/a" }), "agy").kind, "read");
  assert.equal(normalize(tool("read_file", { path: "/w/a" }), "codex").kind, "other");
  assert.equal(normalize(tool("Read", { file_path: "/w/a" }), "claude").kind, "read");
  assert.equal(normalize(tool("Read", { file_path: "/w/a" }), "agy").kind, "other");
  // `spawn_agent` is a sub-agent for Codex only; `Task` for Claude and CodeBuddy.
  assert.equal(normalize(tool("spawn_agent", {}), "codex").kind, "sub_agent");
  assert.equal(normalize(tool("spawn_agent", {}), "claude").kind, "other");
  assert.equal(normalize(tool("Task", {}), "claude").kind, "sub_agent");
  // `command` carries a shell line for agy and Codex's `exec_command` does for Codex; both read the same input.
  assert.equal(normalize(tool("command", { command: "git status" }), "agy").kind, "command");
  assert.equal(normalize(tool("exec_command", { command: ["git", "status"] }), "codex").command, "git status");
});

test("normalize: a provider with no list of its own (or none) keeps the union of every adapter's names", () => {
  for (const id of [null, "unknown", "opencode", "muse"]) assert.equal(toolsFor(id), TOOL_UNION, String(id));
  for (const [name, input, kind] of [["apply_patch", { path: "/w/a" }, "edit"], ["read_file", { path: "/w/a" }, "read"], ["spawn_agent", {}, "sub_agent"], ["Shell", { command: "ls" }, "command"], ["search_web", { query: "x" }, "fetch"]])
    for (const id of [null, "unknown", "opencode"]) assert.equal(normalize(tool(name, input), id).kind, kind, `${name} ${id}`);
  // A pool target is read as its provider.
  assert.equal(toolsFor("agy:gemini"), toolsFor("agy"));
});

test("adapters: compile and the tool lists are owned by the providers, and policy.mjs names no provider", () => {
  assert.deepEqual(COMPILED_PROVIDERS, PROVIDER_IDS.filter((id) => typeof providerFor(id).compile === "function"));
  assert.equal(compile({}, "implementer", "opencode").problems.some((p) => /no compiler for provider "opencode"/.test(p)), true);
  assert.equal(compile({}, "implementer", "nobody").problems.some((p) => /no compiler for provider "nobody"/.test(p)), true);
  // Claude writes Edit() only for a path; Write, MultiEdit and NotebookEdit rules never match a path.
  const { settings } = compile({}, "implementer", "claude", { worktree: "/w", repo: "/r", home: "/h", test: "npm test", setup: "npm ci", state: "/s", skills: "/k" });
  assert.ok(settings.permissions.allow.includes("Edit(//w/**)"));
  assert.ok(![...settings.permissions.allow, ...settings.permissions.deny].some((r) => /^(Write|MultiEdit|NotebookEdit)\(/.test(r)));
  assert.deepEqual(validateRules("claude", settings), []);
  assert.deepEqual(validateRules("agy", { permissions: { allow: ["Write(/x)"] } }), []);
  assert.ok(validateRules("codebuddy", { permissions: { allow: ["Write(/x)"] } }).length > 0);
  assert.equal(modeFor(["read"]), "plan");
  assert.equal(modeFor(["read", "write"]), "accept-edits");
});

test("claude, codebuddy: no compiled allow prefix lets through an option the broker refuses (#1484)", () => {
  const unsafe = [
    "git ls-remote --upload-pack=x origin", "git diff --output=x", "git log --output=x", "git show --output=x", "git diff-tree --output=x HEAD",
    "gh pr view 1 --jq .body", "gh pr view 1 --template x", "gh issue view 1 --jq .x", "gh pr checks 1 --jq .x", "gh pr diff 1 --web",
  ];
  // A Bash(prefix:*) rule allows every command that starts with the prefix words.
  const covers = (rule, line) => {
    const m = /^Bash\((.*):\*\)$/s.exec(rule);
    return m !== null && (line === m[1] || line.startsWith(`${m[1]} `));
  };
  const ctx = { worktree: "/w", repo: "/r", home: "/h", test: "npm test", setup: "npm ci", state: "/s", skills: "/k" };
  for (const provider of ["claude", "codebuddy"])
    for (const role of POLICY_ROLES) {
      const { settings } = compile({}, role, provider, ctx);
      for (const line of unsafe) assert.deepEqual(settings.permissions.allow.filter((r) => covers(r, line)), [], `${provider} ${role}: ${line}`);
    }
  // The read roles still get these reads without a maintainer question: the broker approves them.
  const policyOf = (role) => rolePolicy({}, role);
  const decideFor = (role, command) => decide({
    run: { role, provider: "claude" }, policy: policyOf(role), grants: [],
    request: { id: "p", provider: "claude", name: "Bash", kind: "tool", input: { command } },
    ctx: brokerContext({ root: "/r", commands: {}, checks: {}, permissions: {} }, { role, provider: null, cwd: "/w", state: "/s" }),
  });
  for (const role of ["planner", "reviewer", "verifier"])
    for (const command of ["git diff HEAD~1", "git ls-remote origin", "gh pr view 1 --json body"]) assert.equal(decideFor(role, command).decision, "approve", `${role}: ${command}`);
});

test("agy: the kit's rule file is generated from the adapter's compile for every role", () => {
  const spec = agyKitSpec({});
  assert.deepEqual(Object.keys(spec.roles).sort(), [...POLICY_ROLES].sort());
  // The supervisor alone may approve work: its group lacks the approve-work deny, every other role's has it.
  // The rules read the whole line and ignore the case of the label (GitHub does too).
  const denies = (role, line) => spec.groups[`apm-${role}`].deny.some((r) => {
    const m = /^command\(regex:(.*)\)$/.exec(r);
    return m !== null && new RegExp(`^${m[1]}$`).test(line);
  });
  const lines = ["gh issue edit 5 --add-label Ready", "gh issue edit 5 --add-label ready", "gh issue create --title t --label 'Size:S,READY'", "apm-flow issue-state 5 ready", "apm-flow issue-state 5 Backlog"];
  for (const l of lines) assert.ok(!denies("supervisor", l), `supervisor: ${l}`);
  for (const role of POLICY_ROLES.filter((r) => r !== "supervisor")) for (const l of lines) assert.ok(denies(role, l), `${role}: ${l}`);
  // A repository's file that names only the four roles of before is still read as additions to the kit's.
  const own = JSON.stringify({ groups: { mine: { allow: ["command(make lint)"] } }, roles: { implementer: ["mine"], verifier: [], reviewer: [], planner: [] } });
  const { spec: merged, problems } = effectiveSpec(own, "repository", {});
  assert.deepEqual(problems, []);
  assert.deepEqual(Object.keys(merged.roles).sort(), [...POLICY_ROLES].sort());
  assert.ok(merged.roles.implementer.includes("mine"));
});

test("headless checks: each adapter that has gaps to report is reachable through HEADLESS_ACCESS", () => {
  assert.deepEqual(Object.keys(HEADLESS_ACCESS).sort(), PROVIDER_IDS.filter((id) => providerFor(id).headlessGaps).sort());
  const none = () => null;
  assert.equal(HEADLESS_ACCESS.claude(none, "/r", {}).length, 2);
  assert.deepEqual(HEADLESS_ACCESS.claude(none, "/r", { permissions: { allow: ["Bash(git push:*)", "Bash(gh:*)"] } }), []);
  assert.deepEqual(HEADLESS_ACCESS.muse(none, "/r", { disableSandbox: true }), []);
  assert.deepEqual(HEADLESS_ACCESS.codex(none, "/r", { networkAccess: true }), []);
});

test("agy: compiled checkRules allow npm run <check> -- <args> and reject shell operators/quotes/globs (#778)", () => {
  const config = { checks: { lint: "npm run lint", typecheck: "npm run typecheck" } };
  const { settings } = compile(config, "implementer", "agy", { worktree: "/w", repo: "/r", home: "/h", test: "npm test", setup: "npm ci", state: "/s", skills: "/k" });
  const lintRule = settings.permissions.allow.find((r) => r.startsWith("command(regex:npm run lint"));
  assert.ok(lintRule, "compiled agy rules include npm run lint regex");
  const rx = new RegExp(`^${lintRule.slice("command(regex:".length, -1)}$`);
  for (const ok of [
    "npm run lint",
    "npm run lint -- --fix",
    "npm run lint -- src/a.ts test/b.test.mjs",
    "npm run lint -- --max-warnings=0 workflow/lib/broker.mjs",
  ]) {
    assert.equal(rx.test(ok), true, ok);
  }
  for (const bad of [
    "npm run lint -- ; rm -rf /",
    "npm run lint -- && git push",
    "npm run lint -- | sh",
    'npm run lint -- "src/a.ts"',
    "npm run lint -- 'src/a.ts'",
    "npm run lint -- src/*.ts",
    "npm run lint -- $(id)",
  ]) {
    assert.equal(rx.test(bad), false, bad);
  }
});
