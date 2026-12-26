import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyLocalPermissions, permissionLocation, readPermissions } from "../workflow/lib/permissions.mjs";

const cli = fileURLToPath(new URL("../bin/apm-flow.mjs", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });

test("local provider profiles are shared by worktrees and isolated from other clones", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-permissions-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(tmp, "local config"), XDG_STATE_HOME: path.join(tmp, "local state") };
  const repo = path.join(tmp, "repo");
  const other = path.join(tmp, "other clone");
  const worktree = path.join(tmp, "worktree");
  git(tmp, "init", repo);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial");
  git(repo, "worktree", "add", "--detach", worktree);
  git(tmp, "clone", repo, other);
  const apm = (cwd, ...args) => execFileSync(process.execPath, [cli, "permissions", ...args], { cwd, env, encoding: "utf8" }).trim();

  const file = apm(worktree, "path", "claude");
  assert.equal(apm(repo, "path", "claude"), file);
  assert.notEqual(apm(other, "path", "claude"), file);
  assert.equal(fs.existsSync(file), false);
  assert.equal(apm(repo, "init", "claude"), file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { permissions: { allow: [] } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const rules = JSON.stringify({ permissions: { allow: ["Bash(git push:*)"] } });
  fs.writeFileSync(file, rules);
  apm(worktree, "init", "claude", "--example");
  assert.equal(fs.readFileSync(file, "utf8"), rules);
  assert.equal(String(git(repo, "status", "--porcelain")), "");
  assert.equal(String(git(worktree, "status", "--porcelain")), "");

  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o700 });
  env.PATH = bin + path.delimiter + env.PATH;
  const args = ["-p", "literal argument with spaces"];
  assert.deepEqual(JSON.parse(apm(worktree, "run", "claude", "--", ...args)), ["--settings", file, ...args]);
  assert.deepEqual(JSON.parse(apm(other, "run", "claude", "--", ...args)), args);
  fs.writeFileSync(file, '{"plugins":[]}');
  const bad = spawnSync(process.execPath, [cli, "permissions", "run", "claude", "--", ...args], { cwd: worktree, env, encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.ok(bad.stderr.includes(file));
  assert.equal(bad.stdout, "");

  fs.copyFileSync(path.join(bin, "claude"), path.join(bin, "codex"));
  fs.chmodSync(path.join(bin, "codex"), 0o700);
  const codexProfile = apm(other, "init", "codex");
  assert.deepEqual(JSON.parse(fs.readFileSync(codexProfile, "utf8")), {});
  fs.writeFileSync(codexProfile, '{"networkAccess":true}');
  const codexArgs = ["exec", "--sandbox", "workspace-write", "-C", other, "--", "prompt"];
  assert.deepEqual(JSON.parse(apm(repo, "run", "codex", "--", ...codexArgs)), [
    "-c", "sandbox_workspace_write.network_access=true", ...codexArgs,
  ]);
  const agy = apm(repo, "init", "agy", "--example");
  assert.deepEqual(JSON.parse(fs.readFileSync(agy)).roles.implementer.allow, []);
  // The example is compiled from the implement policy, not a hand-written file: its git, gh and apm-flow commands.
  const claude = JSON.parse(fs.readFileSync(apm(other, "init", "claude", "--example")));
  for (const rule of ["Bash(git push:*)", "Bash(gh pr comment:*)", "Bash(apm-flow pr-assets:*)"]) assert.ok(claude.permissions.allow.includes(rule), rule);
  for (const rule of ["Bash(gh pr create:*)", "Bash(gh pr edit:*)", "Bash(apm-flow pr-label:*)"]) assert.ok(!claude.permissions.allow.includes(rule), `broker-judged: ${rule}`);
  assert.ok(!claude.permissions.allow.includes("Bash(gh pr merge:*)"));
  // This repository has no config, so commands.test is empty: the example has no test rule and no npm guess.
  assert.ok(!claude.permissions.allow.includes("Bash(npm test:*)"), "no default test command, no test rule");
  assert.equal(JSON.parse(fs.readFileSync(apm(repo, "init", "codex", "--example"))).networkAccess, true);
  // Muse's example profile is compiled from the implement policy too: network on, sandbox off (its .git is read-only).
  assert.deepEqual(JSON.parse(fs.readFileSync(apm(other, "init", "muse", "--example"))), { sandboxNetwork: "enabled", disableSandbox: true });
  fs.copyFileSync(path.join(bin, "claude"), path.join(bin, "muse"));
  fs.chmodSync(path.join(bin, "muse"), 0o700);
  assert.deepEqual(JSON.parse(apm(other, "run", "muse", "--", "exec", "--disable-approval", "go")), ["exec", "--disable-sandbox", "--disable-approval", "go"]);

  fs.writeFileSync(agy, JSON.stringify({ roles: { implementer: { allow: ["command(npm run apm-local-test)"], deny: ["command(git push)"] } } }));
  const agyModule = new URL("../workflow/lib/agysettings.mjs", import.meta.url).href;
  const render = (role) => spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { writeRoleSettings } from ${JSON.stringify(agyModule)}; console.log(writeRoleSettings({ commands: { test: 'npm test' } }, process.argv[1]));`,
    role], { cwd: worktree, env, encoding: "utf8" });
  const impl = render("implementer");
  assert.equal(impl.status, 0, impl.stderr);
  const active = JSON.parse(fs.readFileSync(impl.stdout.trim())).permissions;
  assert.ok(active.allow.includes("command(npm test)"), "the implement policy includes test");
  assert.ok(active.allow.includes("command(npm run apm-local-test)"));
  assert.ok(active.deny.includes("command(git push)"));
  for (const role of ["verifier", "reviewer", "planner"]) {
    const run = render(role);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!JSON.parse(fs.readFileSync(run.stdout.trim())).permissions.allow.includes("command(npm run apm-local-test)"));
  }
  fs.writeFileSync(agy, '{"roles":{"verifier":{"allow":["command(npm test)"]}}}');
  assert.notEqual(render("implementer").status, 0);
  assert.equal(render("verifier").status, 0);
});

test("permissionLocation moves only with an absolute XDG_CONFIG_HOME and ignores a relative one", () => {
  const root = path.dirname(cli);
  const tail = (file) => path.join("apm", "repositories", file.split(`${path.sep}repositories${path.sep}`)[1]);
  const home = "/tmp/apm-perm-home";
  const unset = permissionLocation(root, "codex", { HOME: home }).file;
  assert.equal(unset, path.resolve(home, ".config", tail(unset)));
  const absolute = permissionLocation(root, "codex", { HOME: home, XDG_CONFIG_HOME: "/tmp/apm-perm-xdg" }).file;
  assert.equal(absolute, path.resolve("/tmp/apm-perm-xdg", tail(absolute)));
  const relative = permissionLocation(root, "codex", { HOME: home, XDG_CONFIG_HOME: ".config" }).file;
  assert.equal(relative, unset);
});

test("readPermissions gives a linked worktree its own git directory and a primary checkout none", (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-permissions-gitdir-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, "repo");
  const worktree = path.join(tmp, "worktree");
  git(tmp, "init", repo);
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial");
  git(repo, "worktree", "add", "--detach", worktree);
  const read = () => '{"allowGitMetadata":true}';
  const inWorktree = readPermissions(worktree, "codex", read);
  assert.equal(inWorktree.worktreeGitDir, fs.realpathSync(path.join(repo, ".git", "worktrees", "worktree")));
  assert.equal(inWorktree.gitDir, fs.realpathSync(path.join(repo, ".git")));
  assert.equal(readPermissions(repo, "codex", read).worktreeGitDir, "");
  const command = ["codex", "exec", "--sandbox", "workspace-write", "implement"];
  const roots = (profile) => applyLocalPermissions(command, "codex", profile).find((a) => a.startsWith("sandbox_workspace_write.writable_roots="));
  assert.equal(roots(inWorktree), `sandbox_workspace_write.writable_roots=${JSON.stringify([inWorktree.gitDir, inWorktree.worktreeGitDir])}`);
  assert.equal(roots(readPermissions(repo, "codex", read)), `sandbox_workspace_write.writable_roots=${JSON.stringify([inWorktree.gitDir])}`);
});

test("provider options preserve sandbox mode and explicit overrides", () => {
  const root = path.dirname(cli);
  const { file } = permissionLocation(root, "codex");
  const profile = readPermissions(root, "codex", () => '{"networkAccess":true,"allowGitMetadata":true}');
  const codex = ["codex", "exec", "--sandbox", "workspace-write", "implement"];
  // A linked worktree also gets its own git directory; a primary checkout (empty worktreeGitDir) only the common one.
  const linked = applyLocalPermissions(codex, "codex", { ...profile, gitDir: "/r/.git", worktreeGitDir: "/r/.git/worktrees/w" });
  assert.deepEqual(linked, [
    "codex", "-c", "sandbox_workspace_write.network_access=true",
    "-c", 'sandbox_workspace_write.writable_roots=["/r/.git","/r/.git/worktrees/w"]', ...codex.slice(1),
  ]);
  const primary = applyLocalPermissions(codex, "codex", { ...profile, gitDir: "/r/.git", worktreeGitDir: "" });
  assert.deepEqual(primary, [
    "codex", "-c", "sandbox_workspace_write.network_access=true",
    "-c", 'sandbox_workspace_write.writable_roots=["/r/.git"]', ...codex.slice(1),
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

  const codebuddy = ["codebuddy", "-p", "implement", "--permission-mode", "acceptEdits"];
  const codebuddyProfile = readPermissions(root, "codebuddy", () => '{"permissions":{"allow":["Bash(npm test:*)"]}}');
  assert.deepEqual(applyLocalPermissions(codebuddy, "codebuddy", codebuddyProfile), ["codebuddy", "--settings", codebuddyProfile.file, ...codebuddy.slice(1)]);
  assert.equal(applyLocalPermissions(codebuddy, "codebuddy", { ...codebuddyProfile, settings: { permissions: { allow: [] } } }), codebuddy);

  const muse = ["muse", "exec", "--disable-approval", "--trust-workspace", "implement"];
  const museProfile = readPermissions(root, "muse", () => '{"sandboxNetwork":"enabled"}');
  assert.deepEqual(applyLocalPermissions(muse, "muse", museProfile), ["muse", "exec", "--sandbox-network", "enabled", ...muse.slice(2)]);
  const museOff = readPermissions(root, "muse", () => '{"disableSandbox":true}');
  assert.deepEqual(applyLocalPermissions(muse, "muse", museOff), ["muse", "exec", "--disable-sandbox", ...muse.slice(2)]);
  const museExplicit = ["muse", "exec", "--sandbox-network", "restricted", "implement"];
  assert.equal(applyLocalPermissions(museExplicit, "muse", museProfile), museExplicit);
  assert.throws(() => readPermissions(root, "muse", () => '{"sandboxNetwork":"off"}'), (err) => err.message.includes("sandboxNetwork"));
});
