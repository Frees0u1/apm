import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyLocalPermissions, initPermissions, permissionLocation, readPermissions } from "../workflow/lib/permissions.mjs";

const cli = fileURLToPath(new URL("../bin/apm-flow.mjs", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });

test("local provider profiles are shared by worktrees and isolated from other clones", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-permissions-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(tmp, "local config") };
  const repo = path.join(tmp, "repo");
  const other = path.join(tmp, "other clone");
  const worktree = path.join(tmp, "worktree");
  git(tmp, "init", repo);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial");
  git(repo, "worktree", "add", "--detach", worktree);
  git(tmp, "clone", repo, other);
  const apm = (cwd, ...args) => execFileSync(process.execPath, [cli, "permissions", ...args], { cwd, env, encoding: "utf8" }).trim();

  const file = apm(worktree, "path", "agy");
  assert.equal(apm(repo, "path", "agy"), file);
  assert.notEqual(apm(other, "path", "agy"), file);
  assert.equal(fs.existsSync(file), false);
  assert.equal(apm(repo, "init", "agy"), file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { permissions: { allow: [] } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const rules = JSON.stringify({ permissions: { allow: ["command(git push)"] } });
  fs.writeFileSync(file, rules);
  apm(worktree, "init", "agy", "--example");
  assert.equal(fs.readFileSync(file, "utf8"), rules);
  assert.equal(String(git(repo, "status", "--porcelain")), "");
  assert.equal(String(git(worktree, "status", "--porcelain")), "");

  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "agy"), `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o700 });
  env.PATH = bin + path.delimiter + env.PATH;
  const args = ["-p", "literal argument with spaces"];
  assert.deepEqual(JSON.parse(apm(worktree, "run", "agy", "--", ...args)), ["--settings", file, ...args]);
  assert.deepEqual(JSON.parse(apm(other, "run", "agy", "--", ...args)), args);
  fs.writeFileSync(file, '{"plugins":[]}');
  const bad = spawnSync(process.execPath, [cli, "permissions", "run", "agy", "--", ...args], { cwd: worktree, env, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.ok(bad.stderr.includes(file));
  assert.equal(bad.stdout, "");

  fs.copyFileSync(path.join(bin, "agy"), path.join(bin, "codex"));
  fs.chmodSync(path.join(bin, "codex"), 0o700);
  const codexProfile = apm(other, "init", "codex");
  assert.deepEqual(JSON.parse(fs.readFileSync(codexProfile, "utf8")), {});
  fs.writeFileSync(codexProfile, '{"networkAccess":true}');
  const codexArgs = ["exec", "--sandbox", "workspace-write", "-C", other, "--", "prompt"];
  assert.deepEqual(JSON.parse(apm(repo, "run", "codex", "--", ...codexArgs)), [
    "-c", "sandbox_workspace_write.network_access=true", ...codexArgs,
  ]);
  for (const [provider, key, value] of [
    ["agy", "permissions", "command(git push)"],
    ["claude", "permissions", "Bash(git push:*)"],
    ["codex", "networkAccess", true],
  ]) {
    const target = provider === "agy" ? other : repo;
    const sample = JSON.parse(fs.readFileSync(apm(target, "init", provider, "--example"), "utf8"));
    if (key === "permissions") assert.ok(sample.permissions.allow.includes(value));
    else assert.equal(sample[key], value);
  }
});

test("provider options preserve sandbox mode and explicit overrides", () => {
  const root = path.dirname(cli);
  const { file, gitDir } = permissionLocation(root, "codex");
  const profile = readPermissions(root, "codex", () => '{"networkAccess":true,"allowGitMetadata":true}');
  const codex = ["codex", "exec", "--sandbox", "workspace-write", "implement"];
  assert.deepEqual(applyLocalPermissions(codex, "codex", profile), [
    "codex", "-c", "sandbox_workspace_write.network_access=true",
    "-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([gitDir])}`, ...codex.slice(1),
  ]);
  assert.deepEqual(applyLocalPermissions(codex, "codex", null), codex);
  const review = ["codex", "exec", "review", "--sandbox", "read-only"];
  assert.equal(applyLocalPermissions(review, "codex", profile), review);

  const claude = ["claude", "-p", "implement", "--permission-mode", "acceptEdits"];
  const claudeProfile = readPermissions(root, "claude", () => '{"permissions":{"allow":["Bash(npm test:*)"]}}');
  assert.deepEqual(applyLocalPermissions(claude, "claude", claudeProfile), ["claude", "--settings", claudeProfile.file, ...claude.slice(1)]);
  assert.equal(applyLocalPermissions(claude, "claude", { ...claudeProfile, settings: { permissions: { allow: [] } } }), claude);
  const explicit = [...claude, "--settings=other.json"];
  assert.equal(applyLocalPermissions(explicit, "claude", claudeProfile), explicit);
  const plan = ["claude", "--permission-mode=plan"];
  assert.equal(applyLocalPermissions(plan, "claude", claudeProfile), plan);
  assert.throws(() => readPermissions(root, "codex", () => '{"networkAccess":"true"}'), (err) => err.message.includes(file));
});
