// scripts/policy-diff.mjs extracts POLICY_PATHS from a ref: a copy holding only those paths must compile the same policy.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { POLICY_PATHS } from "../scripts/policy-paths.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vars = { worktree: "/w/issue-1", repo: "/w", state: "/s", skills: "/k", gitdir: "/w/.git/worktrees/issue-1", gitcommon: "/w/.git" };
const config = { commands: { test: "npm test" }, checks: { typecheck: "npm run typecheck" } };

// Every role for every compiled provider, compiled by the policy code under `dir`.
async function compileAll(dir) {
  const { compile, COMPILED_PROVIDERS, POLICY_ROLES } = await import(pathToFileURL(path.join(dir, "workflow/lib/policy.mjs")).href);
  return Object.fromEntries(COMPILED_PROVIDERS.flatMap((p) => POLICY_ROLES.map((role) => [`${p}/${role}`, compile(config, role, p, vars)])));
}

test("policy-diff: a copy holding only POLICY_PATHS compiles the same policy as the root", async () => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "policy-paths-"));
  try {
    for (const p of POLICY_PATHS) fs.cpSync(path.join(root, p), path.join(copy, p), { recursive: true });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(copy, "node_modules"));
    const whole = await compileAll(root);
    const partial = await compileAll(copy);
    assert.ok(JSON.stringify(whole).includes("Skill(apm-work-issue)"), "the root policy has the kit Skill rules");
    for (const key of Object.keys(whole)) assert.deepEqual(partial[key], whole[key], `POLICY_PATHS lacks a path the policy compiler reads (${key})`);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});
