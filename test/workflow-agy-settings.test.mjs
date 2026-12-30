import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { AGY_APPROVE_WORK_DENY, AGY_BLOCKED_DENY, AGY_TIER0_DENY, agyKitSpec, POLICY_ROLES } from "../workflow/lib/policy.mjs";
import { additionProblems, AGY_SETTINGS_PATH, gitDirs, mergeSettings, isAgy, removeDirSettings, renderProblems, renderRules, settingsFor, settingsSource, validateSettings, wildcardRules, withSettings, writeRoleSettings } from "../workflow/lib/agysettings.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { agySettingsCheck } from "../workflow/lib/doctor.mjs";
import { PROVIDERS, resolveProvider } from "../workflow/lib/providers.mjs";
import { plan } from "../workflow/lib/review.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const ownFile = read(path.join(PACKAGE_ROOT, AGY_SETTINGS_PATH));
// This repository's file only adds to the kit's rules; "repository" is the effective result.
const CHECKS = { typecheck: "npm run typecheck", lint: "npm run lint", "lint-skills": "npm run lint:skills" };
const shipped = { kit: agyKitSpec({ checks: CHECKS }), repository: mergeSettings(agyKitSpec({ checks: CHECKS }), ownFile) };
const vars = { repo: "/r", worktree: "/r/.worktrees/issue-1", state: "/s", skills: "/k", test: "npm test", setup: "npm ci", deploy: "" };

test("agy settings: the kit's defaults and this repository's file are valid, narrow, and only the implementer runs checks", () => {
  for (const [name, spec] of Object.entries(shipped)) {
    assert.deepEqual(validateSettings(spec), [], name);
    assert.deepEqual(wildcardRules(spec), [], name);
    for (const role of ["verifier", "reviewer", "planner"]) {
      const { allow } = renderRules(spec, role, vars);
      assert.ok(allow.includes("read_file(/r)") && allow.includes("command(git status)") && allow.some((r) => r.startsWith("command(regex:gh api repos/")), `${name} ${role}`);
      // Prefix rules that would also allow writes or running commands are not in the read set.
      for (const wide of ["command(gh api)", "command(git diff)", "command(git show)", "command(git log)", "command(git grep)"]) assert.ok(!allow.includes(wide), `${name} ${role} ${wide}`);
      assert.ok(!allow.some((r) => r.startsWith("write_file(")), `${name} ${role} writes`);
      // Only the implement policy has test: a read-only role runs no code and writes nothing.
      assert.ok(!allow.some((r) => /^command\((regex:)?(npm|node|git (push|commit)|gh pr (create|merge))\b/.test(r)), `${name} ${role} runs code or writes`);
    }
    {
      const { allow } = renderRules(spec, "implementer", vars);
      assert.ok(allow.includes("write_file(/r/.worktrees/issue-1)") && allow.includes("command(git push)"), `${name} implementer`);
      assert.ok(!allow.includes("write_file(/r)"), `${name} implementer writes only its worktree`);
    }
    // The implementer runs the local checks (commands.test, commands.setup; the npm checks and node --test are regex
    // rules, tested below).
    const checks = renderRules(spec, "implementer", vars).allow;
    for (const r of ["command(npm test)", "command(npm ci)"]) assert.ok(checks.includes(r), `${name} implementer ${r}`);
    // No role merges: only the engine process does, and there is no lander.
    assert.ok(!spec.roles.lander, `${name}: no lander`);
    for (const role of Object.keys(spec.roles)) assert.ok(!renderRules(spec, role, vars).allow.includes("command(gh pr merge)"), `${name}: ${role} merges`);
    // quota set writes: the verifier never gets it (the kit allows `quota` reads and denies `quota set`).
    const vq = renderRules(spec, "verifier", vars);
    assert.ok(!vq.allow.includes("command(apm-flow quota)") || vq.deny.includes("command(apm-flow quota set)"), `${name}: quota set writes`);
    assert.ok(!checks.includes("command(gh api)"), `${name}: mutating gh api routes through the broker`);
    // Waiting on CI is the maintainer's: no role runs `apm-flow ci`.
    for (const role of ["implementer", "verifier", "reviewer", "planner"]) assert.ok(!renderRules(spec, role, vars).allow.includes("command(apm-flow ci)"), `${name}: ${role} runs ci`);
    // Starting headless agents would also allow their permission-bypass flags: no role has the review group by default
    // (the repository's file defines it for a maintainer who opts in; the kit's rules have none).
    for (const role of Object.keys(spec.roles)) assert.ok(!spec.roles[role].includes("review"), `${name}: ${role} has review`);
    if (spec.groups.review) for (const p of ["agy", "claude", "codex"]) {
      const [bin, sub] = PROVIDERS[p].review.command;
      assert.ok(spec.groups.review.allow.includes(`command(${bin} ${sub})`), `${name}: ${p} reviewer`);
    }
    // Landing never deploys (05 5.4): no role runs commands.deploy.
    for (const role of Object.keys(spec.roles)) assert.ok(!renderRules(spec, role, { ...vars, deploy: "./deploy.sh" }).allow.includes("command(./deploy.sh)"), `${name}: ${role} deploys`);
    // No real home paths, logins or emails in the committed files: paths are placeholders.
    assert.doesNotMatch(JSON.stringify(spec), /\/Users\/|\/home\/|@[a-z0-9-]+\.[a-z]/i, name);
  }
});

// agy matches a regex: rule against the whole command line (RE2; these patterns read the same in JavaScript).
const allAllow = (spec) => Object.values(spec.groups).flatMap((g) => g.allow || []);
const lineRule = (spec, prefix) => {
  const rule = allAllow(spec).find((r) => r.startsWith(`command(regex:${prefix}`));
  return new RegExp(`^(?:${rule.slice("command(regex:".length, -1)})$`);
};

test("agy settings: the read rules for git history and gh api refuse their write flags in any position", () => {
  for (const [name, spec] of Object.entries(shipped)) {
    const git = lineRule(spec, "git ");
    for (const ok of ["git diff origin/main...HEAD", "git diff origin/main...HEAD --stat", "git diff --stat HEAD~1 -- README.md", "git log -1 --oneline", "git log -3 --format=%h%x09%s", "git show HEAD:README.md", "git diff-tree --no-commit-id --name-only -r origin/main"]) assert.match(ok, git, `${name}: ${ok}`);
    // agy matches the raw line before the shell expands it: quotes, braces and globs could rebuild a refused word.
    const rebuilt = ["git diff HEAD~1 --o''utput=/tmp/x", 'git diff "--out"put=/tmp/x', "git diff --o{u,u}tput=/tmp/x", "git diff --o\\utput=/tmp/x", "git diff --outp*=/tmp/x", "git diff --outp?t=/tmp/x", "git diff --outp[u]t=/tmp/x", "git diff ^nothing", "git diff HEAD^..HEAD", "git log -1 --format='%h %s'"];
    for (const no of ["git diff HEAD~1 --output=/tmp/x", "git show --out=/tmp/x HEAD", "git log --o=/tmp/x", "git grep -Ofoo x", "git diff HEAD; rm -rf x", "git log > /tmp/x", "git log $(rm x)", "git show `id`", "git diff HEAD|sh", ...rebuilt]) assert.doesNotMatch(no, git, `${name}: ${no}`);
    // Every gh read command, matched as one line; none takes --jq, -q, --template or --web.
    const ghRules = allAllow(spec).filter((r) => r.startsWith("command(regex:gh ")).map((r) => new RegExp(`^(?:${r.slice("command(regex:".length, -1)})$`));
    const anyGh = (line) => ghRules.some((re) => re.test(line));
    const allowed = [
      "gh api repos/{owner}/{repo}/issues/58/comments --paginate",
      "gh api repos/o/r/pulls/66/reviews --paginate",
      "gh api repos/o/r/pulls/66/comments",
      "gh api repos/o/r/contents/.github/apm.example.yml",
      "gh pr view 66 --json state,headRefOid",
      "gh pr view 66 --comments",
      "gh issue view 58 --json body,comments",
      "gh pr diff 66 --name-only",
      "gh pr checks 66",
      "gh run view 123 --log-failed",
      "gh run list --branch main --limit 3",
    ];
    for (const ok of allowed) assert.ok(anyGh(ok), `${name}: ${ok}`);
    // gh's jq and templates read the environment, where the identity wrapper puts the App token (GH_TOKEN).
    const leaks = ["gh api repos/o/r --jq env", "gh api repos/o/r -q env", "gh api repos/o/r --jq '$ENV'", "gh api repos/o/r --jq 'env.GH_TOKEN'", "gh api repos/o/r --jq .number", "gh pr view 66 --json state --jq env", "gh pr view 66 --json state -q env", "gh pr view 66 --json state --template x", "gh issue view 58 --json body --jq env", "gh pr checks 66 --json name --jq env", "gh run view 1 --json jobs --jq env", "gh run list --json name --jq env", "gh run list --branch --jq=env", "gh run list --branch=x --jq env", "gh api repos/o/r --include", "gh auth token", "gh pr view 66 --web"];
    const expands = ["gh api repos/o/r --jq {.a,-XPOST}", "gh api repos/{o,-XPOST}/r", "gh api repos/o/r/* --paginate", "gh pr view {66,--web}"];
    const writes = ["gh api -X POST repos/o/r/issues/1/comments", "gh api repos/o/r/issues/1/comments -f body=x", "gh api repos/o/r/pulls/1/merge --method PUT", "gh api repos/o/r/issues/1 --input f.json", "gh api graphql -f query=x", "gh api repos/o/r;rm x", "gh api repos/../user", "gh api repos/o/r/../../user", "gh pr view 66 > /tmp/y"];
    for (const no of [...leaks, ...expands, ...writes]) assert.ok(!anyGh(no), `${name}: ${no}`);
  }
});

test("agy settings: only the implementer runs the related tests and the npm checks, as one plain command", () => {
  const lineRules = (allow) => allow.filter((r) => r.startsWith("command(regex:")).map((r) => new RegExp(`^(?:${r.slice("command(regex:".length, -1)})$`));
  const runs = ["node --experimental-strip-types --import ./test/setup.mjs --test test/x.test.mjs", "node --test test/a.test.mjs test/b.test.ts", "npm run lint:skills", "npm run typecheck", "npm run typecheck -- --pretty", "npm run lint -- --fix"];
  for (const [name, spec] of Object.entries(shipped)) {
    for (const role of ["implementer", "verifier", "reviewer", "planner"]) {
      const rules = lineRules(renderRules(spec, role, vars).allow);
      for (const line of runs) assert.equal(rules.some((re) => re.test(line)), role === "implementer", `${name} ${role}: ${line}`);
    }
    const rules = lineRules(renderRules(spec, "implementer", vars).allow);
    for (const no of ["node -e 'x' --test a", "node --test test/x.mjs; rm -rf x", "node --test $(rm x)", "node --test test/*.mjs", "npm run lint:skills && rm x", "npm run release", "npm run build", "npm run lint-fix", "npm run typecheck && rm x", "npm test | sh", "npm test > /tmp/x", "npm test -- --grep x; rm x", "npm test -- $(rm x)", "npm test -- '--grep' x", "npm test -- test/*.mjs"]) assert.ok(!rules.some((re) => re.test(no)), `${name}: ${no}`);
  }
});

test("agy settings: placeholders fill in, a rule with an empty one is left out, an unknown role is an error", () => {
  const spec = { groups: { a: { allow: ["read_file({repo})", "command({test})", "read_file({repo})"], deny: ["command(sudo)"] } }, roles: { verifier: ["a"] } };
  assert.deepEqual(renderRules(spec, "verifier", vars), { allow: ["read_file(/r)", "command(npm test)"], deny: ["command(sudo)"] });
  assert.deepEqual(renderRules(spec, "verifier", { ...vars, test: "" }).allow, ["read_file(/r)"]);
  assert.throws(() => renderRules(spec, "planner", vars), /no rules for role "planner"/);
  // A deny rule is never dropped: that would widen access.
  const denies = { groups: { a: { allow: [], deny: ["command({test})"] } }, roles: { verifier: ["a"] } };
  assert.throws(() => renderRules(denies, "verifier", { ...vars, test: "" }), /deny rule "command\(\{test\}\)" has an empty placeholder/);
});

test("agy settings: validation names each problem; wildcards are found", () => {
  assert.deepEqual(validateSettings([]), ["the file must be a JSON object"]);
  const all = Object.fromEntries(POLICY_ROLES.map((r) => [r, ["toString"]]));
  assert.ok(validateSettings({ groups: {}, roles: all }).includes('roles.verifier names an unknown group "toString"'));
  const bad = validateSettings({ groups: { a: { allow: "read_file(/x)" }, b: { allow: ["oops", "read_file({home})"] } }, roles: { verifier: ["c"], reviewer: "a", planner: [] } });
  assert.ok(bad.includes("roles has no entry for implementer, setup, follow-up, supervisor"));
  assert.ok(bad.includes("groups.a.allow must be a list of rules"));
  assert.ok(bad.includes('roles.verifier names an unknown group "c"'));
  assert.ok(bad.includes("roles.reviewer must be a list of group names"));
  assert.ok(bad.includes('"oops" is not an action(target) rule'));
  assert.ok(bad.includes('"read_file({home})" uses an unknown placeholder {home}'));
  assert.ok(validateSettings({ groups: { a: { allow: ["read_file({repo}/..)", "read_file(../x)", "read_file(/a..b)"] } }, roles: {} }).includes('"read_file(../x)" climbs out with ..: name the directory itself'));
  assert.equal(validateSettings({ groups: { a: { allow: ["read_file({repo}/..)", "read_file(/a..b)"] } }, roles: {} }).filter((p) => p.includes("climbs")).length, 1);
  // Deny lists do not count: denying everything is safe.
  assert.deepEqual(wildcardRules({ groups: { a: { allow: ["read_file(*)", "command( * )", "write_file(/)", "command(**)", "read_file(/**)", "command(git diff)"], deny: ["command(*)"] } } }), ["read_file(*)", "command( * )", "write_file(/)", "command(**)", "read_file(/**)"]);
});

test("agy settings: --settings is added once, never over a command's own", () => {
  assert.deepEqual(withSettings(["agy", "-p", "x"], "/s/f.json"), ["agy", "-p", "x", "--settings", "/s/f.json"]);
  assert.deepEqual(withSettings(["agy", "--settings", "/mine.json"], "/s/f.json"), ["agy", "--settings", "/mine.json"]);
  assert.deepEqual(withSettings(["agy", "--settings=/mine.json"], "/s/f.json"), ["agy", "--settings=/mine.json"]);
  assert.deepEqual(withSettings(["agy", "--settings=/mine.json"], () => { throw new Error("settings should not be generated"); }), ["agy", "--settings=/mine.json"]);
  assert.deepEqual(withSettings(["claude", "-p"], null), ["claude", "-p"]);
  assert.deepEqual(withSettings(["agy", "-p", "--", "the prompt"], "/s/f.json"), ["agy", "-p", "--settings", "/s/f.json", "--", "the prompt"]);
  assert.equal(settingsFor({}, { name: "claude", command: ["claude", "-p"] }, "verifier", process.cwd()), null);
  assert.ok(isAgy({ name: "gemini", command: ["agy", "-p", "{prompt}"] }));
  assert.ok(isAgy({ name: "gemini", command: ["/opt/bin/agy", "-p"] }));
  assert.ok(!isAgy({ name: "claude", command: ["claude"] }));
});

test("agy settings: review plan gives an agy reviewer the settings file, other providers none", () => {
  const template = YAML.parse(fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8"));
  const { config } = parseConfig(YAML.stringify({ ...template, review: { ...template.review, providers: ["agy:gemini", "claude"], maxReviewers: 2 } }));
  const asked = [];
  const slices = plan(config, ["server/a.ts", "README.md"], { base: "origin/main", settingsFor: (p) => (asked.push(p.name), p.name === "agy" ? "/s/reviewer.json" : null) });
  const agy = slices.find((s) => s.provider === "agy:gemini");
  const claude = slices.find((s) => s.provider === "claude");
  assert.deepEqual(agy.command.slice(-2), ["--settings", "/s/reviewer.json"]);
  assert.ok(agy.command.includes("plan"));
  assert.ok(!claude.command.includes("--settings"));
  assert.deepEqual(asked.sort(), ["agy", "claude"]);
  assert.equal(resolveProvider(config, "agy:gemini").name, "agy");
});

test("agy settings: written per role and directory with real absolute paths, from the repository's file or the kit's", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agy-")); // /tmp is a symlink on macOS: agy checks real paths
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agy-state-"));
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  try {
    git(root, "init", "-q");
    git(root, "commit", "-q", "--allow-empty", "-m", "init");
    git(root, "worktree", "add", "-q", "-b", "agent/issue-1", ".worktrees/issue-1");
    const wt = path.join(root, ".worktrees", "issue-1");
    const config = { commands: { test: "npm test" }, providers: {} };
    assert.equal(settingsSource(root).source, "kit");
    const file = writeRoleSettings(config, "implementer", wt);
    // A filled-in value that opens everything is refused: a skills directory of "/" or the home directory.
    for (const user of ["/", "~"]) assert.throws(() => writeRoleSettings({ ...config, providers: { agy: { skillsDir: { user } } } }, "implementer", wt), /would allow everything on this machine/);
    const real = fs.realpathSync(root);
    assert.ok(file.startsWith(fs.realpathSync(state)) || file.startsWith(state));
    const { permissions } = read(file);
    assert.ok(permissions.allow.includes(`read_file(${real})`));
    assert.ok(permissions.allow.includes(`write_file(${path.join(real, ".worktrees", "issue-1")})`));
    assert.ok(permissions.allow.includes("command(npm test)"), "the implement policy includes test");
    assert.ok(permissions.allow.every((r) => !/\{(repo|worktree|state|skills|test|setup|deploy)\}/.test(r))); // a regex rule keeps its literal \{owner\}
    // The kit's deny rules: Tier 0's merge (no role merges), no agent approving work or setting Blocked, and the apm-flow
    // sub-commands the manifest keeps from the role.
    assert.ok((permissions.deny || []).every((r) => r.startsWith("command(apm-flow ") || AGY_TIER0_DENY.includes(r) || AGY_APPROVE_WORK_DENY.includes(r) || AGY_BLOCKED_DENY.includes(r)));
    for (const r of AGY_APPROVE_WORK_DENY) assert.ok(permissions.deny.includes(r), r);
    for (const r of AGY_BLOCKED_DENY) assert.ok(permissions.deny.includes(r), r);
    for (const r of AGY_TIER0_DENY) assert.ok(permissions.deny.includes(r), r);
    // Supervisor is exempt from AGY_BLOCKED_DENY.
    const sup = read(writeRoleSettings(config, "supervisor", wt)).permissions;
    for (const r of AGY_BLOCKED_DENY) assert.ok(!(sup.deny || []).includes(r), `supervisor should not deny ${r}`);
    assert.ok(!permissions.deny.includes("command(apm-flow profile use)"));
    assert.ok(!permissions.allow.includes("command(apm-flow profile)"));
    // No role merges: `apm-flow merge` is the maintainer's.
    assert.ok(!permissions.allow.includes("command(apm-flow merge)"));
    // Another role in the same directory gets its own file; the repository's file adds to the kit's rules.
    fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(root, AGY_SETTINGS_PATH), JSON.stringify({ groups: { r: { allow: ["command(make check)"], deny: ["command(sudo)"] } }, roles: { verifier: ["r"] } }));
    const verifier = writeRoleSettings(config, "verifier", wt);
    assert.notEqual(verifier, file);
    const v = read(verifier).permissions;
    assert.ok(v.allow.includes("command(make check)") && v.deny.includes("command(sudo)") && v.allow.includes(`read_file(${real})`));
    assert.ok(v.allow.includes("command(git status)") && v.allow.includes("command(apm-flow identity check)")); // the kit's rules stay
    assert.ok(!read(writeRoleSettings(config, "implementer", wt)).permissions.allow.includes("command(make check)"));
    assert.ok(read(writeRoleSettings(config, "setup", wt)).permissions.allow.includes("command(git push)"));
    assert.throws(() => writeRoleSettings(config, "nobody", wt), /no rules for role "nobody"/);
    // A file that redefines a kit group, or gives a role an apm-flow command the manifest keeps from it, is refused.
    fs.writeFileSync(path.join(root, AGY_SETTINGS_PATH), JSON.stringify({ groups: { read: { allow: ["read_file(/)"] } } }));
    assert.throws(() => writeRoleSettings(config, "verifier", wt), /groups\.read redefines the kit's group/);
    fs.writeFileSync(path.join(root, AGY_SETTINGS_PATH), JSON.stringify({ groups: { r: { allow: ["command(apm-flow report post)"] } }, roles: { implementer: ["r"] } }));
    assert.throws(() => writeRoleSettings(config, "implementer", wt), /apm-flow command the command manifest does not give the implementer/);
    // Doctor renders every role on this machine: a deny rule with an empty placeholder fails there, not mid-dispatch.
    const roles = Object.fromEntries(["implementer", "verifier", "reviewer", "planner"].map((r) => [r, ["d"]]));
    fs.writeFileSync(path.join(root, AGY_SETTINGS_PATH), JSON.stringify({ groups: { d: { allow: [], deny: ["command({deploy})"] } }, roles }));
    assert.match(renderProblems(config, wt)[0], /deny rule "command\(\{deploy\}\)" has an empty placeholder/);
    assert.deepEqual(renderProblems({ ...config, commands: { deploy: "./deploy.sh" } }, wt), []);
    // Removing a worktree removes the files written for it, and only those.
    const folder = path.dirname(file);
    const before = fs.readdirSync(folder).length;
    fs.writeFileSync(path.join(folder, "verifier-00000000.json"), "{}");
    removeDirSettings(root, wt);
    assert.deepEqual(fs.readdirSync(folder), ["verifier-00000000.json"]);
    assert.ok(before >= 2);
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test("doctor: agy.settings fails on a file that does not parse, warns on wildcards and on the kit's defaults", () => {
  const ok = JSON.stringify(ownFile);
  assert.equal(agySettingsCheck(ok, "repository").ok, true);
  const broken = agySettingsCheck("{", "repository");
  assert.equal(broken.ok, false);
  assert.equal(broken.level, "error");
  assert.match(broken.detail, /does not parse/);
  const roles = Object.fromEntries(["implementer", "verifier", "reviewer", "planner"].map((r) => [r, ["a"]]));
  const wild = agySettingsCheck(JSON.stringify({ groups: { a: { allow: ["command(*)"] } }, roles }), "repository");
  assert.deepEqual([wild.ok, wild.level], [false, "warn"]);
  assert.match(wild.detail, /command\(\*\)/);
  const chained = agySettingsCheck(ok, "repository", [], { setup: "npm ci && npm run build" });
  assert.deepEqual([chained.ok, chained.level], [false, "warn"]);
  assert.match(chained.detail, /commands\.setup "npm ci && npm run build" is not one plain command/);
  // A repository file grants an apm-flow command only where the command manifest does (03 3.6).
  const post = agySettingsCheck(JSON.stringify({ groups: { x: { allow: ["command(apm-flow report post)"] } }, roles: { verifier: ["x"] } }), "repository");
  assert.deepEqual([post.ok, post.level], [false, "error"]);
  assert.match(post.detail, /does not give the verifier/);
  // The kit's rules are generated from the role policies: valid, and no longer a warning.
  const kit = agySettingsCheck(JSON.stringify(shipped.kit), "kit");
  assert.equal(kit.ok, true, kit.detail);
  assert.match(kit.detail, /generated from the role policies/);
  const shape = agySettingsCheck(JSON.stringify({ groups: {}, roles: { verifier: ["x"] } }), "repository");
  assert.deepEqual([shape.ok, shape.level], [false, "error"]);
});

test("agy settings: command rules and filesystem rules are separate groups, and only writers get the git directories", () => {
  const dirs = { ...vars, gitdir: "/r/.git/worktrees/issue-1", gitcommon: "/r/.git" };
  for (const [name, spec] of Object.entries(shipped)) {
    const fs_ = (allow) => allow.filter((r) => /^(read_file|write_file)\(/.test(r));
    // The kit's generated rules group by capability: write is the worktree alone, git its commands and directories.
    const gitGroup = spec.groups.git.allow.filter((r) => r.startsWith("write_file("));
    assert.ok(gitGroup.length && gitGroup.every((r) => /^write_file\(\{git(dir|common)\}/.test(r)), name);
    assert.ok(spec.groups.write.allow.filter((r) => r.startsWith("write_file(")).every((r) => r === "write_file({worktree})"), name);
    for (const role of ["implementer"]) {
      const { allow } = renderRules(spec, role, dirs);
      for (const r of ["write_file(/r/.git/worktrees/issue-1)", "write_file(/r/.git/objects)", "write_file(/r/.git/refs)", "write_file(/r/.git/logs)", "write_file(/r/.git/packed-refs)", "command(apm-flow issue-state)"]) assert.ok(allow.includes(r), `${name} ${role} ${r}`);
      // Not the whole .git (config and hooks run code outside the sandbox), and never an App key directory.
      assert.ok(!allow.includes("write_file(/r/.git)") && !allow.some((r) => r.startsWith("write_file(") && /config|hooks|\.config\/apm/.test(r)), `${name} ${role}`);
    }
    for (const role of ["verifier", "reviewer", "planner"]) {
      const { allow } = renderRules(spec, role, dirs);
      assert.deepEqual(fs_(allow).filter((r) => r.startsWith("write_file(")), [], `${name} ${role} writes`);
      assert.ok(allow.includes("command(apm-flow identity check)"), `${name} ${role} identity check`);
      for (const r of ["command(apm-flow issue-state)", "command(apm-flow pr-label)"]) assert.ok(!allow.includes(r), `${name} ${role} ${r}`);
    }
    // Outside a git checkout the git rules are left out rather than rendered empty.
    const none = renderRules(spec, "implementer", { ...dirs, gitdir: "", gitcommon: "" }).allow;
    assert.ok(!none.some((r) => r.includes(".git")) && none.includes("write_file(/r/.worktrees/issue-1)"), name);
  }
});

test("agy settings: this repository's file grants no role beyond the kit's checks, and every apm-flow command it grants is the manifest's", () => {
  assert.deepEqual(additionProblems(ownFile, agyKitSpec()), []);
  // Nothing of the kit's is named again: no kit group, no apm-flow command by hand.
  assert.ok(Object.keys(ownFile.groups).every((g) => !Object.hasOwn(agyKitSpec().groups, g)));
  assert.doesNotMatch(JSON.stringify(ownFile.groups), /command\(apm-flow /);
  // Only the implementer runs checks (the kit's test group); no role runs anything else the file could add.
  for (const role of ["implementer", "verifier", "reviewer", "planner"]) {
    const allow = renderRules(shipped.repository, role, vars).allow;
    const checks = role === "implementer" ? [] : ["command(npm test)", "command(npm ci)", "command(npm run typecheck)"];
    for (const r of [...checks, "command(node bin/apm-flow.mjs lint)"]) assert.ok(!allow.includes(r), `${role} ${r}`);
    // Workers never post their own report (the engine publishes it).
    assert.ok(!allow.includes("command(apm-flow report post)") && !allow.includes("command(apm-flow report)"), role);
  }
});

test("agy settings: a linked worktree's git directories are real paths (also in the primary checkout, and empty outside git)", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-gitdirs-")));
  try {
    const main = path.join(dir, "main");
    fs.mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const wt = path.join(dir, "wt");
    git(main, "worktree", "add", "-q", "-b", "agent/x", wt);
    assert.deepEqual(gitDirs(wt), { gitdir: path.join(main, ".git", "worktrees", "wt"), gitcommon: path.join(main, ".git") });
    // The primary checkout has no separate git directory: {gitdir} stays empty so .git/config and .git/hooks are not granted.
    assert.deepEqual(gitDirs(main), { gitdir: "", gitcommon: path.join(main, ".git") });
    assert.deepEqual(gitDirs(path.join(main, ".git")).gitdir, "");
    assert.deepEqual(gitDirs(path.join(dir, "missing")), { gitdir: "", gitcommon: "" });
    assert.deepEqual(gitDirs(dir), { gitdir: "", gitcommon: "" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor: a repository file is checked as additions to the kit's rules", () => {
  const c = agySettingsCheck(JSON.stringify({ groups: { git: { allow: [] } } }), "repository");
  assert.deepEqual([c.ok, c.level], [false, "error"]);
  assert.match(c.detail, /groups\.git redefines the kit's group/);
  assert.match(agySettingsCheck(JSON.stringify(ownFile), "repository").detail, /kit's agy rules with \.github\/apm\/agy-settings\.json's additions/);
});

test("old agy parent rules name the approval conflict and a read replacement", () => {
  for (const cmd of ["engine", "profile", "permissions", "settings"]) {
    const spec = { groups: { old: { allow: [`command(apm-flow ${cmd})`] } }, roles: { verifier: ["old"] } };
    const problems = additionProblems(spec, agyKitSpec());
    assert.match(problems.join(), /require maintainer approval/);
    assert.match(problems.join(), new RegExp(`command\\(apm-flow ${cmd} [a-z-]+\\)`));
  }
});
