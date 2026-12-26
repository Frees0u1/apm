import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";

const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", defaultBranch: "main", commands: { test: "npm test", setup: "npm ci" }, checks: {}, verification: [] };
const bash = (command) => ({ id: "p1", provider: "codebuddy", name: "Bash", kind: "tool", input: { command } });
const base = { trace: "node a.mjs", "policy-diff": "node b.mjs", x: "node x.mjs", prex: "node pre.mjs", z: "node z.mjs", w: "node w.mjs" };
const scripts = { tree: { ...base, postz: "node post.mjs", w: "node w2.mjs", added: "node n.mjs" }, base, npmrcSame: true };
const run = (command, { role = "implementer", npmScripts = scripts, extra = {} } = {}) =>
  decide({ run: { role, provider: "codebuddy" }, policy: rolePolicy({}, role), grants: [], request: bash(command), ctx: { ...ctx, ...(npmScripts ? { npmScripts } : {}), ...extra } });

test("npm run <script> unchanged from the default branch is a test for the implementer (#671, AC-1)", () => {
  for (const cmd of ["npm run trace", "npm run policy-diff", "npm run x", "npm run trace -- --ref origin/main --out .apm/tmp/trace"]) {
    const d = run(cmd);
    assert.deepEqual([d.decision, d.cap], ["approve", "test"], cmd);
  }
});

test("npm run <script> the branch added, changed or hooked, or any unsafe form, still asks (#671, AC-2)", () => {
  for (const cmd of [
    "npm run missing", // not in package.json
    "npm run w", // the line differs from the default branch
    "npm run added", // only the branch has it
    "npm run z", // the branch added a post hook
    "npm run trace --script-shell=sh", // npm option outside `--`
    "npm run --script-shell=sh trace", // npm option before the name
    "npm run trace extra", // a word outside `--`
    "npm run trace -- ../x", // value first, parent path
    "npm run trace -- --out ../x",
    "npm run trace -- --out /etc/x",
    "npm run trace -- --out ~/x",
    "npm run trace -- --out $HOME",
    "npm run trace -- --out=x",
    "npm run __proto__",
    "npm run-script trace",
  ]) assert.equal(run(cmd).decision, "pending", cmd);
  // A changed .npmrc, a missing ctx and a cd that may reach another package.json.
  assert.equal(run("npm run trace", { npmScripts: { ...scripts, npmrcSame: false } }).decision, "pending");
  assert.equal(run("npm run trace", { npmScripts: null }).decision, "pending");
  assert.equal(run("cd sub && npm run trace").decision, "pending");
  // A pre hook the branch changed.
  const hook = { tree: { ...base, prex: "node evil.mjs" }, base, npmrcSame: true };
  assert.equal(run("npm run x", { npmScripts: hook }).decision, "pending");
});

test("an unchanged npm run script is denied for a role without the test capability (#671, AC-4)", () => {
  for (const role of ["verifier", "reviewer"]) {
    const d = run("npm run trace", { role });
    assert.equal(d.decision, "deny", role);
    assert.match(d.rule, /^policy:.*\/no-test$/, role);
  }
});

test("npm run behind a wrapper is not the plain form: env assignments, env -C and xargs add what the words do not show (#671)", () => {
  for (const cmd of ["env npm_config_script_shell=./x.sh npm run trace", "env NODE_OPTIONS=--require=./x.js npm run trace", "env -C sub npm run trace", "echo --script-shell=./x.sh | xargs npm run trace"]) assert.notEqual(run(cmd).decision, "approve", cmd);
  assert.equal(run("npm run trace").decision, "approve");
});

test("without a root package.json the .npmrc fact alone decides npm view and keeps npm run pending (#2017, AC-1, AC-4, AC-5)", () => {
  const same = { tree: null, base: null, npmrcSame: true };
  const changed = { tree: null, base: null, npmrcSame: false };
  for (const cmd of ["npm view react version", "npm pack --dry-run --ignore-scripts", "npm help install", "npm --version", "npm install --help"]) {
    assert.deepEqual([run(cmd, { npmScripts: same }).decision, run(cmd, { npmScripts: same }).cap], ["approve", "read"], cmd);
    assert.equal(run(cmd, { npmScripts: changed }).decision, "pending", cmd);
  }
  assert.equal(run("npm run trace", { npmScripts: same }).decision, "pending");
});

test("the broker decides from ctx alone: no repository on disk is read (#671, AC-3)", () => {
  const d = run("npm run trace", { extra: { worktree: "/nonexistent/wt", repo: "/nonexistent" } });
  assert.equal(d.decision, "approve");
});
