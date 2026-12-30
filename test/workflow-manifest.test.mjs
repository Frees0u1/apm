// The command manifest and the role policies (docs/architecture-v2/03 section 3.6, workflow/spec/permissions.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";
import { apmRules, COMMANDS, entries, lookup, MANIFEST } from "../workflow/lib/manifest.mjs";
import { agyKitSpec, CAPABILITIES, CAPABILITY_NAMES, compile, exampleProfile, isWildcard, modeFor, POLICIES, POLICY_NAMES, POLICY_ROLES, policyCaps, policyProblems, rolePolicy, ROLE_POLICY, validateRules } from "../workflow/lib/policy.mjs";
import { RUN_ROLES } from "../workflow/lib/engine/runs.mjs";
import { validateSettings } from "../workflow/lib/agysettings.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = fs.readFileSync(path.join(ROOT, "bin", "cli.mjs"), "utf8");

test("manifest: every command bin/apm-flow.mjs dispatches has an entry, and nothing else", () => {
  // The keys of COMMAND_TABLE in bin/cli.mjs, one entry per line two spaces in; --help, --version and -h are aliases
  // of help and version.
  const table = bin.slice(bin.indexOf("const COMMAND_TABLE = {"), bin.indexOf("\n};", bin.indexOf("const COMMAND_TABLE = {")));
  const keys = [...table.matchAll(/^ {2}(?:"([^"]+)"|([\w-]+)):/gm)].map((m) => m[1] ?? m[2]);
  assert.ok(keys.length > 40, "the scan sees the table's entries");
  assert.doesNotMatch(bin, /switch \(cmd\)/, "bin/cli.mjs dispatches from COMMAND_TABLE, not a switch");
  const cases = keys.filter((c) => !c.startsWith("-"));
  const missing = cases.filter((c) => !Object.hasOwn(MANIFEST, c));
  assert.deepEqual(missing, [], `add a manifest entry (workflow/lib/manifest.mjs) for: ${missing.join(", ")}`);
  assert.deepEqual(COMMANDS.filter((c) => !cases.includes(c)), [], "a manifest entry without a command");
  assert.deepEqual(CLI_COMMANDS, COMMANDS, "the linter's command list is the manifest's");
});

test("manifest: every entry names known capabilities and roles, and each role's policy covers its capabilities", () => {
  const roles = new Set(POLICY_ROLES);
  for (const [key, e] of entries()) {
    for (const c of e.caps) assert.ok(CAPABILITY_NAMES.includes(c), `${key}: unknown capability ${c}`);
    for (const r of e.roles) {
      assert.ok(roles.has(r), `${key}: unknown role ${r}`);
      const { caps } = rolePolicy({}, r);
      const lacking = e.caps.filter((c) => !caps.includes(c));
      assert.deepEqual(lacking, [], `${key}: role ${r} (policy ${ROLE_POLICY[r]}) lacks ${lacking.join(", ")}`);
    }
    // A command that changes this machine's setup is the maintainer's alone.
    if (e.caps.includes("admin")) assert.deepEqual(e.roles, [], `${key}: admin commands have no agent role`);
  }
});

test("manifest: lookup takes the sub-command's entry, else the command's; apmRules allow and deny by prefix", () => {
  assert.deepEqual(lookup("memory", "prune").roles, ["supervisor"]);
  assert.deepEqual(lookup("memory", "prune").caps, ["state"]);
  assert.equal(lookup("profile", "use").key, "profile use");
  assert.deepEqual(lookup("profile", "use").roles, []);
  assert.equal(lookup("profile", "ls").key, "profile ls");
  assert.equal(lookup("nope"), null);
  const verifier = apmRules("verifier");
  assert.ok(verifier.allow.includes("status") && verifier.allow.includes("identity check") && verifier.allow.includes("profile ls"));
  assert.ok(verifier.ask.includes("profile use"));
  assert.ok(!verifier.allow.includes("pr-label") && !verifier.allow.includes("report post"));
  // Waiting on CI is the maintainer's: no agent role runs `apm-flow ci`.
  for (const r of [...RUN_ROLES, "supervisor"]) assert.ok(!apmRules(r).allow.includes("ci"), r);
  // Only the engine merges: `apm-flow merge` is no agent role's.
  for (const r of [...RUN_ROLES, "supervisor"]) assert.ok(!apmRules(r).allow.includes("merge"), r);
  // v2 workers never post their own report: the engine publishes it.
  for (const r of RUN_ROLES) assert.ok(!apmRules(r).allow.includes("report post") && !apmRules(r).allow.includes("report"), r);
  assert.ok(apmRules("supervisor").allow.includes("decide"));
  // The supervisor may pause one piece of work, never resume it: only a maintainer does.
  assert.ok(apmRules("supervisor").allow.includes("work pause"));
  for (const key of ["supervisor claim", "supervisor release"]) assert.ok(apmRules("supervisor").allow.includes(key));
  assert.ok(apmRules("supervisor").ask.includes("work resume"));
  assert.deepEqual(lookup("work", "resume").roles, []);
  // repos prune deletes registry entries: no agent role runs it, while `repos` itself stays readable.
  assert.deepEqual(lookup("repos", "prune").roles, []);
  assert.ok(lookup("repos", "list").roles.includes("verifier"));
  // Closing for good is a maintainer's too.
  assert.ok(apmRules("supervisor").ask.includes("work close"));
  assert.deepEqual(lookup("work", "close").roles, []);
  for (const r of RUN_ROLES) assert.ok(!apmRules(r).allow.includes("work"), r);
  // `request file`, `profile set|unset|edit` and `engine handoff` are asks for every role: no deny (a deny in every
  // list reaches the primary checkout), no blanket allow on their parent commands, and read sub-commands allowed one by one.
  const adminAsks = ["profile set", "profile unset", "profile edit", "engine handoff"];
  const profileReads = ["profile ls", "profile list", "profile show", "profile diff", "profile export"];
  const engineReads = ["engine status", "engine runs", "engine asks", "engine run", "engine signals", "engine line", "engine merge-queue", "engine panel", "engine serve"];
  assert.equal(lookup("request", "file").ask, true);
  for (const key of adminAsks) {
    const [cmd, sub] = key.split(" ");
    const entry = lookup(cmd, sub);
    assert.deepEqual([entry.caps, entry.roles, entry.ask], [["admin"], [], true], key);
  }
  for (const r of [...RUN_ROLES, "supervisor"]) {
    const { allow, deny, ask } = apmRules(r);
    assert.ok(ask.includes("request file"), r);
    assert.ok(!deny.includes("request file") && !allow.includes("request") && !allow.includes("request file"), r);
    assert.ok(allow.includes("request check") && allow.includes("request verify"), r);
    assert.ok(!allow.includes("profile") && !allow.includes("engine"), r);
    for (const key of adminAsks) assert.ok(!deny.includes(key) && !allow.includes(key), `${r}: ${key}`);
    for (const key of [...profileReads, ...engineReads]) assert.ok(allow.includes(key), `${r}: ${key}`);
    for (const key of ["profile use", "profile drain", "profile drop-provider", "profile new", "profile save", "engine cancel", "engine retry", "engine permission", "engine quiesce"]) {
      assert.ok(ask.includes(key) && !deny.includes(key), `${r}: ${key} asks`);
    }
    if (r === "supervisor") {
      assert.ok(allow.includes("engine tick") && allow.includes("engine ack"), "supervisor keeps engine tick and ack");
    } else {
      assert.ok(deny.includes("engine tick") && deny.includes("engine ack"), `${r}: engine tick and ack stay denied`);
    }
  }
  // `identity token` prints an installation token: no role runs it. The gh and git wrappers run it as their own subprocess.
  assert.deepEqual(lookup("identity", "token").roles, []);
  for (const r of [...RUN_ROLES, "supervisor"]) {
    const { allow } = apmRules(r);
    assert.ok(!allow.includes("identity token") && !allow.includes("identity"), r);
  }
});

test("mixed commands use explicit reads and never allow an administrative prefix", () => {
  const reads = {
    profile: "ls list show diff export", settings: "get", repos: "list", override: "ls list",
    runtime: "ls list", "follow-up": "list show", permissions: "ls list path policy rules match explain replay",
    request: "check verify", report: "parse template", engine: "status runs asks run signals line merge-queue panel serve",
    identity: "check path facts prompt", skills: "list", labels: "check", hooks: "status", webhook: "secret",
    supervisor: "status watch summary checkpoint dead-letters",
  };
  for (const [key, entry] of entries()) {
    if (!entry.roles.length) assert.equal(entry.ask, true, key);
  }
  for (const role of [...RUN_ROLES, "supervisor"]) {
    const { ask, deny, allow } = apmRules(role);
    for (const [cmd, names] of Object.entries(reads)) {
      for (const sub of names.split(" ")) assert.ok(allow.includes(`${cmd} ${sub}`), `${role} ${cmd} ${sub}`);
    }
    for (const provider of ["claude", "codebuddy", "agy"]) {
      const permissions = compile({}, role, provider, vars).settings.permissions;
      for (const key of ask) {
        const rule = provider === "agy" ? `command(apm-flow ${key})` : `Bash(apm-flow ${key}:*)`;
        assert.ok(!permissions.allow.includes(rule) && !permissions.deny.includes(rule), rule);
        if (provider !== "agy") assert.ok(permissions.ask.includes(rule), rule);
      }
    }
    for (const key of ask) {
      assert.ok(![...allow, ...deny].some((prefix) => key === prefix || key.startsWith(prefix + " ")), key);
    }
  }
});

test("policies: the kit's five policies, a policy for every run role, and the capability lists agree with the schema", () => {
  assert.deepEqual(Object.keys(POLICIES), POLICY_NAMES);
  assert.deepEqual(Object.keys(CAPABILITIES), CAPABILITY_NAMES);
  for (const r of [...RUN_ROLES, "supervisor"]) assert.ok(ROLE_POLICY[r], r);
  // Never in a kit policy: only a profile override or a grant gives them.
  for (const c of ["primary", "install", "paseo-plugin", "admin"]) for (const p of POLICY_NAMES) assert.ok(!POLICIES[p].includes(c), `${p} ${c}`);
  // Only the implementer runs the local checks; every other role reads CI.
  assert.deepEqual(POLICY_NAMES.filter((p) => POLICIES[p].includes("test")), ["implement"]);
  // The apm-setup agent has the implementer's writes but configures the checks without running them.
  assert.deepEqual(POLICY_ROLES.filter((r) => rolePolicy({}, r).caps.includes("test")), ["implementer"]);
  assert.deepEqual(POLICIES.setup, POLICIES.implement.filter((c) => c !== "test"));
  // No kit policy merges: the engine process does (Tier 0).
  for (const p of POLICY_NAMES) assert.ok(!POLICIES[p].includes("merge"), p);
  assert.ok(!POLICIES.review.includes("write") && !POLICIES.read.includes("test"));
  // A profile replaces a policy's list, e.g. to let a role run tests again.
  assert.deepEqual(policyCaps({ permissions: { policies: { review: ["read", "gh-read", "test"] } } }, "review"), ["read", "gh-read", "test"]);
  assert.throws(() => rolePolicy({}, "deployer"), /no permission policy for role "deployer"/);
});

const vars = { repo: "/r", worktree: "/r/.worktrees/issue-1", state: "/s", skills: "/k", gitdir: "/r/.git/worktrees/issue-1", gitcommon: "/r/.git", test: "npm test", setup: "npm ci" };

test("compile: claude and codebuddy get tool allowlists and deny rules from the policy and the manifest", () => {
  for (const provider of ["claude", "codebuddy"]) {
    const v = compile({}, "verifier", provider, vars);
    assert.deepEqual(v.problems, []);
    assert.equal(v.mode, "plan");
    const { allow, deny } = v.settings.permissions;
    // A read prefix stays only when its command has no option the broker refuses.
    assert.ok(allow.includes("Bash(git status:*)") && !allow.includes("Bash(gh pr diff:*)") && !allow.includes("Bash(gh pr checks:*)"));
    assert.ok(!allow.includes("Bash(npm test:*)") && !allow.includes("Bash(apm-flow ci:*)"), `${provider} verifier runs no tests and no ci`);
    assert.ok(!allow.some((r) => /^(Edit|Write)/.test(r)) && !allow.includes("Bash(git push:*)"));
    for (const r of ["Edit", "Write", "Bash(git push:*)", "Bash(gh pr merge:*)"]) assert.ok(deny.includes(r), `${provider} verifier denies ${r}`);
    const impl = compile({}, "implementer", provider, vars).settings.permissions;
    assert.ok(impl.allow.includes("Edit(//r/.worktrees/issue-1/**)") && impl.allow.includes("Bash(git push:*)") && impl.allow.includes("Bash(apm-flow pr-assets:*)"));
    for (const r of ["Bash(gh pr create:*)", "Bash(gh pr edit:*)", "Bash(apm-flow pr-label:*)"]) assert.ok(!impl.allow.includes(r), `${provider} leaves ${r} to the broker`);
    assert.ok(impl.deny.includes("Bash(gh pr merge:*)") && !impl.deny.includes("Edit"));
    for (const role of POLICY_ROLES) {
      const p = compile({}, role, provider, vars).settings.permissions;
      for (const cmd of ["profile set", "profile unset", "profile edit", "engine handoff"]) {
        const rule = `Bash(apm-flow ${cmd}:*)`;
        assert.ok(p.ask.includes(rule), `${provider} ${role} asks for ${cmd}`);
        assert.ok(!p.deny.includes(rule) && !p.allow.includes(rule), `${provider} ${role} neither denies nor allows ${cmd}`);
      }
      assert.ok(!p.allow.includes("Bash(apm-flow profile:*)") && !p.allow.includes("Bash(apm-flow engine:*)"), `${provider} ${role} has no blanket parent allow`);
    }
  }
  // The implementer's checks: commands.test, commands.setup and the configured `checks`. An allow rule whose
  // placeholder is empty is left out (no setup command: no setup rule), and a profile that drops test drops them all.
  const withChecks = { checks: { typecheck: "npm run typecheck", vet: "go vet ./..." } };
  const checks = compile(withChecks, "implementer", "claude", { ...vars, test: "make check" }).settings.permissions.allow;
  for (const r of ["Bash(make check:*)", "Bash(npm ci:*)", "Bash(npm run typecheck:*)", "Bash(go vet ./...:*)"]) assert.ok(checks.includes(r), r);
  // Nothing configured, nothing pre-allowed beyond commands.test and commands.setup.
  assert.ok(!compile({}, "implementer", "claude", vars).settings.permissions.allow.some((r) => /^Bash\(npm run /.test(r)));
  assert.ok(!compile({}, "implementer", "claude", { ...vars, setup: "" }).settings.permissions.allow.some((r) => r === "Bash(:*)"));
  const noTest = { permissions: { policies: { implement: POLICIES.implement.filter((c) => c !== "test") } } };
  assert.ok(!compile(noTest, "implementer", "claude", vars).settings.permissions.allow.some((r) => /^Bash\(npm /.test(r)));
});

test("compile: claude and codebuddy get no path rule on Write, MultiEdit or NotebookEdit; the Edit twin stays (#380, #392)", () => {
  const offTool = (r) => /^(Write|MultiEdit|NotebookEdit)\(.+\)$/.test(r);
  for (const provider of ["claude", "codebuddy"])
    for (const role of POLICY_ROLES) {
      const p = compile({}, role, provider, vars).settings.permissions;
      assert.ok(![...p.allow, ...(p.deny ?? [])].some(offTool), `${role}: ${provider} has no off-tool path rule`);
    }
  for (const provider of ["claude", "codebuddy"]) {
    const impl = compile({}, "implementer", provider, vars).settings.permissions;
    assert.ok(impl.allow.includes("Edit(//r/.worktrees/issue-1/**)"), `${provider}: the Edit allow stays`);
    assert.ok(impl.deny.includes("Edit(**/.git/config)"), `${provider}: the Edit deny stays`);
    assert.ok(compile({}, "verifier", provider, vars).settings.permissions.deny.includes("Write"), `${provider}: a bare Write tool deny stays`);
  }
});

test("a grammar problem reaches compile().problems and policyProblems (#392)", () => {
  // A worktree path with a parenthesis makes the filled Edit rule unbalanced.
  const odd = { ...vars, worktree: "/r/a(b" };
  for (const provider of ["claude", "codebuddy"]) {
    assert.match(compile({}, "implementer", provider, odd).problems.join(), /unbalanced parentheses/);
    assert.match(policyProblems({}, [provider], odd).join(), /implementer on .*unbalanced parentheses/);
  }
});

test("validateRules: every role compiles with no grammar problem on claude and codebuddy (#392)", () => {
  for (const provider of ["claude", "codebuddy"])
    for (const role of POLICY_ROLES) assert.deepEqual(compile({}, role, provider, vars).problems, [], `${role} on ${provider}`);
});

test("validateRules: names the rules a provider would never match or read differently (#392)", () => {
  const check = (provider, allow, deny = []) => validateRules(provider, { permissions: { allow, deny } });
  assert.deepEqual(check("claude", ["Read", "Edit(//r/**)", "Read(~/x/**)", "Bash(git push:*)", "Bash(npm run *)", "mcp__x__y", "WebFetch(domain:example.com)"]), []);
  assert.match(check("claude", ["Write(//r/**)"]).join(), /claude does not match a path on Write/);
  assert.match(check("claude", [], ["MultiEdit(//r/**)"]).join(), /^deny .*MultiEdit/);
  assert.match(check("codebuddy", ["Write(//r/**)"]).join(), /codebuddy does not match a path on Write \(use Edit\(path\)\)/);
  assert.match(check("claude", [], ["Grep(~/x/**)"]).join(), /use Read\(path\)/);
  assert.deepEqual(check("claude", ["Agent(apm-verifier)", "PowerShell(Get-Date)", "AskUserQuestion", "Read(//r/**)"]), []);
  assert.match(check("claude", ["Nope(x)"]).join(), /unknown tool Nope/);
  assert.match(check("claude", ["Bash(git:* push)"]).join(), /must end the Bash rule/);
  assert.match(check("claude", ["Edit(/Users/me/r/**)"]).join(), /relative to the settings source, an absolute path starts with \/\//);
  assert.match(check("claude", ["Edit(~me/x)"]).join(), /starts with ~\//);
  assert.match(check("claude", ["Edit(//r/**"]).join(), /not Tool or Tool\(argument\)/);
  assert.match(check("claude", ["Edit((//r/**)"]).join(), /unbalanced/);
  assert.deepEqual(validateRules("codex", { permissions: { allow: ["Nope(x)"] } }), []);
});


test("compile: codex gets sandbox arguments, agy action rules; a profile override changes the result; problems are named", () => {
  assert.deepEqual(compile({}, "planner", "codex", vars).args, ["--sandbox", "read-only"]);
  assert.deepEqual(compile({}, "implementer", "codex", vars).args, ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "-c", 'sandbox_workspace_write.writable_roots=["/r/.git","/r/.git/worktrees/issue-1"]']);
  const agy = compile({}, "implementer", "agy", vars);
  assert.equal(agy.mode, "accept-edits");
  assert.ok(agy.settings.permissions.allow.includes("write_file(/r/.worktrees/issue-1)") && agy.settings.permissions.allow.includes("command(apm-flow pr-label)"));
  assert.equal(compile({}, "planner", "agy", vars).mode, "plan");
  // A profile that lets the reviewer write: compiled as a writer.
  const loose = compile({ permissions: { policies: { review: ["read", "gh-read", "write"] } } }, "reviewer", "claude", vars);
  assert.equal(loose.mode, "accept-edits");
  assert.ok(loose.settings.permissions.allow.includes("Edit(//r/.worktrees/issue-1/**)"));
  assert.match(compile({ permissions: { policies: { read: ["read", "fly"] } } }, "planner", "claude", vars).problems.join(), /unknown capabilities: fly/);
  assert.match(compile({}, "implementer", "nosuch", vars).problems.join(), /no compiler for provider "nosuch"/);
  assert.deepEqual(policyProblems({}, ["claude", "codebuddy", "codex", "agy"], vars), []);
  // Muse compiles to sandbox flags: read-only roles get the read-only profile, network follows the gh/push caps.
  assert.deepEqual(compile({}, "planner", "muse", vars).args, ["--disable-write", "--sandbox-network", "enabled"]);
  assert.deepEqual(compile({}, "implementer", "muse", vars).args, ["--sandbox-network", "enabled"]);
  assert.deepEqual(policyProblems({}, ["muse"], vars), []);
  assert.match(policyProblems({ permissions: { policies: { implement: ["read", "nope"] } } }, ["claude"], vars).join(), /implementer on claude: policy implement names unknown capabilities: nope/);
  assert.equal(isWildcard("Bash(*)"), true);
  assert.equal(isWildcard("command(*)"), true);
  assert.equal(isWildcard("Bash(git push:*)"), false);
  assert.equal(modeFor(["read"]), "plan");
});

test("generated templates: the kit's agy rules and the example profiles come from the policies", () => {
  const spec = agyKitSpec();
  assert.deepEqual(validateSettings(spec), []);
  assert.deepEqual(Object.keys(spec.roles).sort(), ["follow-up", "implementer", "planner", "reviewer", "setup", "supervisor", "verifier"]);
  assert.ok(Object.values(spec.roles).every((caps) => !caps.includes("merge")));
  assert.ok(exampleProfile("claude").permissions.allow.every((r) => r.startsWith("Bash(")));
  assert.ok(exampleProfile("codebuddy").permissions.allow.includes("Bash(gh pr comment:*)"));
  assert.ok(!exampleProfile("codebuddy").permissions.allow.includes("Bash(gh pr create:*)"));
  assert.deepEqual(exampleProfile("codex"), { networkAccess: true, allowGitMetadata: true });
  assert.deepEqual(exampleProfile("muse"), { sandboxNetwork: "enabled", disableSandbox: true });
  // No hand-written permission template is left in the kit.
  assert.equal(fs.existsSync(path.join(ROOT, "workflow", "templates", "permissions")), false);
  assert.equal(fs.existsSync(path.join(ROOT, "workflow", "templates", "agy-settings.json")), false);
});

test("cli: permissions policy prints a role's compiled policy; merge-lock is gone", async () => {
  const { spawnSync } = await import("node:child_process");
  const os = await import("node:os");
  const { useLocalProfile } = await import("./profile-helper.mjs");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-policy-cli-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const template = fs.readFileSync(path.join(ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  // The template sets no test command, so the fixture sets one to see where the test rule goes.
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]").replace('  test: ""', "  test: npm test"));
  useLocalProfile(repo, { text: "permissions:\n  policies:\n    review: [read, gh-read, test]\n" });
  const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8" });
  const one = cli("permissions", "policy", "verifier", "--provider", "codebuddy", "--json");
  assert.equal(one.status, 0, one.stderr);
  const c = JSON.parse(one.stdout);
  assert.deepEqual([c.policy, c.caps, c.mode], ["review", ["read", "gh-read", "test"], "plan"]);
  assert.ok(c.settings.permissions.allow.includes("Bash(npm test:*)"), "the profile's override gave the tests back");
  const kit = cli("permissions", "policy", "implementer", "--provider", "codebuddy", "--json");
  assert.equal(kit.status, 0, kit.stderr);
  assert.ok(JSON.parse(kit.stdout).settings.permissions.allow.includes("Bash(npm test:*)"), "the kit gives the implementer the tests");
  const planner = cli("permissions", "policy", "planner", "--provider", "codebuddy", "--json");
  assert.equal(planner.status, 0, planner.stderr);
  assert.ok(!JSON.parse(planner.stdout).settings.permissions.allow.includes("Bash(npm test:*)"), "and not a role the profile leaves alone");
  const all = cli("permissions", "policy", "--provider", "codex");
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /^implementer: policy implement \(.*\) on codex, mode accept-edits$/m);
  assert.doesNotMatch(all.stdout, /^lander:/m);
  assert.equal(cli("permissions", "policy", "deployer").status, 2);
  assert.notEqual(cli("merge-lock", "status").status, 0);
});
