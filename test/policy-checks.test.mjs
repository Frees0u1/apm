// `checks`: the repository's own check commands replace the hard-coded npm ones in the compiled policies, the
// broker's classifier and the corrections table.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { coherence, validateValue } from "../shared/config-schema.mjs";
import { checkCell, checkCorrections, parseCorrections } from "../workflow/lib/corrections.mjs";
import { agyKitSpec, compile, COMPILED_PROVIDERS, exampleProfile, policyProblems, POLICY_ROLES } from "../workflow/lib/policy.mjs";
import { AGENT_CONFIG_DENY } from "../workflow/lib/providers/tool-rules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const yaml = (file) => YAML.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const vars = { worktree: "/w/issue-1", repo: "/w", state: "/s", skills: "/k", gitdir: "/w/.git/worktrees/issue-1", gitcommon: "/w/.git" };

test("checks: the schema takes a name-to-command map, default empty, names in kebab case", () => {
  assert.deepEqual(validateValue({ checks: { typecheck: "go vet ./...", "lint-skills": "make lint" } }).errors, []);
  assert.ok(validateValue({ checks: { "Bad Name": "x" } }).errors.some((e) => /must match/.test(e)));
  assert.ok(validateValue({ checks: { lint: "" } }).errors.length > 0);
  assert.ok(validateValue({ checks: { lint: 3 } }).errors.length > 0);
});

test("checks: a value that joins or hides commands is refused", () => {
  for (const bad of ["make a & curl evil", "make a &", "make a && make b", "make a || true", "make a; make b", "make a | tee x", "make `id`", "make > out", "make < in", "(make a)", "make $(id)", "make a\nmake b"])
    assert.equal(coherence({ checks: { x: bad } }).length, 1, JSON.stringify(bad));
  assert.deepEqual(coherence({ checks: { typecheck: "go vet ./...", lint: "npm run lint:skills", t: "./gradlew compileJava" } }), []);
});

test("checks: a value that is not a map of non-empty commands is an error and compiles to no rule", () => {
  for (const bad of ["npm run lint", ["npm run lint"], 3, { lint: "" }, { lint: 3 }]) assert.equal(coherence({ checks: bad }).length, 1, JSON.stringify(bad));
  for (const bad of ["npm run lint", ["npm run lint"], 3]) {
    const allow = compile({ checks: bad }, "implementer", "claude", vars).settings.permissions.allow;
    assert.ok(!allow.some((r) => /^Bash\([a-z]:\*\)$/.test(r)), JSON.stringify(bad));
    assert.ok(!agyKitSpec({ checks: bad }).groups.test.allow.some((r) => r.startsWith("command(regex:n(")), JSON.stringify(bad));
  }
});

test("checks: this repository's example config keeps commands.deploy and lists no empty check", () => {
  const example = yaml(".github/apm/config.yml");
  assert.equal(example.commands.deploy, "");
  assert.deepEqual(coherence(example), []);
  assert.ok(Object.values(example.checks).every((c) => typeof c === "string" && c.trim()));
});

test("checks: configured checks are the implementer's test rules on every provider, and no other role's", () => {
  const config = { commands: { test: "go test ./..." }, checks: { vet: "go vet ./..." } };
  const rules = (role, provider) => compile(config, role, provider, { ...vars, test: "go test ./..." }).settings.permissions.allow;
  for (const p of ["claude", "codebuddy"]) {
    assert.ok(rules("implementer", p).includes("Bash(go vet ./...:*)"), p);
    for (const role of ["verifier", "reviewer", "planner", "setup", "supervisor"]) assert.ok(!rules(role, p).includes("Bash(go vet ./...:*)"), `${p} ${role}`);
  }
  const agy = agyKitSpec(config).groups.test.allow;
  const re = new RegExp(`^(?:${agy.find((r) => r.includes("go vet")).slice("command(regex:".length, -1)})$`);
  for (const ok of ["go vet ./...", "go vet ./... -x", "go vet ./... --json"]) assert.ok(re.test(ok), ok);
  for (const no of ["go vet ./... && rm x", "go vet ./...; id", "go vet ./... | sh", "go vetX ./...", "go vet ./... $(id)", "govet ./..."]) assert.ok(!re.test(no), no);
  assert.ok(exampleProfile("claude", config).permissions.allow.includes("Bash(go vet ./...:*)"));
});

test("checks: the main branch's allow and deny lists hold for this repository's config, except for the npm scripts it does not define", () => {
  const golden = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "fixtures", "policy-golden-main.json"), "utf8"));
  const example = yaml(".github/apm/config.yml");
  assert.ok(Object.keys(example.checks).length > 0, "the repository lists its checks");
  const config = { commands: { test: example.commands.test, setup: example.commands.setup }, checks: example.checks };
  const v = { ...vars, worktree: "wt", repo: "repo", state: "state", skills: "skills", gitdir: "gd", gitcommon: "gc", test: config.commands.test, setup: config.commands.setup };
  // npm scripts the old built-in list allowed that package.json does not define, and PR label/create/edit commands moved
  // to broker-judged so Tier 0 blocked-engine-only can inspect labels: their prefix allow rules are gone on purpose.
  // The git and gh read prefixes that accept an option the broker refuses (--output, --upload-pack, --jq, --template, --web)
  // are gone too: the broker judges those reads.
  const dropped = new Set([
    "npm run test", "npm run check", "npm run build", "gh pr create", "gh pr edit", "apm-flow pr-label", "apm-flow identity token",
    "git diff", "git log", "git show", "git diff-tree", "git ls-remote",
    "gh pr view", "gh pr diff", "gh pr checks", "gh pr list", "gh issue view", "gh issue list", "gh run view", "gh run list", "gh repo view",
  ]);
  const droppedRule = (r) => [...dropped].some((c) => r === `Bash(${c}:*)` || r === `command(${c})` || r.startsWith(`command(regex:npm (test|run (test|typecheck|lint|check|build)`));
  // `apm-flow artifacts`, `apm-flow request`, `apm-flow skills check`, `apm-flow supervisor` and `apm-flow notify log` and `apm-flow test` (implementer) are commands added since main's lists were recorded; so are the exact-name `Skill(<name>)` rules and `git revert`.
  // The help rule's agy regexes are new too.
  const isCheckRule = (r) => /apm-flow (?:profile|repos|override|runtime|permissions|engine|identity|work|skills|labels|hooks|webhook|report) /.test(r) ||  /^Skill\([^*()]+\)$/.test(r) || r === "Bash(git revert:*)" || r === "command(git revert)" || /^command\(regex:(?:git help|git \(--help|man\()/.test(r) || /apm-flow (?:artifacts|eva\b|follow-up\b|request\b|skills check|supervisor\b|settings\b|notify log|test\b)/.test(r) || Object.values(config.checks).some((c) => r === `Bash(${c}:*)` || r.startsWith(`command(regex:${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(`));
  for (const provider of COMPILED_PROVIDERS) {
    if (provider === "codex" || provider === "muse") continue;
    for (const role of POLICY_ROLES) {
      const key = `${provider}/${role}`;
      // The follow-up role has the planner's policy (read), so main's planner lists are its record.
      const gold = golden[key] ?? golden[`${provider}/planner`];
      const now = compile(config, role, provider, v);
      assert.deepEqual(now.problems, [], key);
      const { allow, deny = [] } = now.settings.permissions;
      const prune = provider === "agy" ? "command(apm-flow memory prune)" : "Bash(apm-flow memory prune:*)";
      assert.equal(deny.includes(prune), role !== "supervisor", key);
      const expectedDeny = gold.deny.flatMap(r => r.includes("apm-flow memory add") ? [prune, r] : [r]);
      // Denies added since main's lists were recorded: the Codex rules file (permissions-codex-execpolicy.test.mjs covers
      // it), Tier 0 blocked-engine-only regexes on agy, the maintainer-only `apm-flow profile drain` and `apm-flow request file` (the manifest's admin subcommands),
      // and the agent config edit denies (invariant agent-config, test/broker-agent-config.test.mjs covers them).
      assert.deepEqual(deny.filter((r) => r !== "Edit(**/.codex/rules/**)" && !AGENT_CONFIG_DENY.includes(r) && !/\[Bb\]\[Ll\]\[Oo\]\[Cc\]\[Kk\]\[Ee\]\[Dd\]/.test(r) && !/apm-flow (?:runtime|engine|skills|follow-up (?:add|edit|missing|schedule|remove|report|try|seen)|profile drain|profile drop-provider|settings (?:set|unset|edit)|repos prune|request file|permissions entry|work handback|engine quiesce|(?:supervisor|supervisor) (?:mode|approve|allow|answer))/.test(r)), expectedDeny, `${key} deny`);
      const removed = gold.allow.filter((r) => !allow.includes(r));
      const added = allow.filter((r) => !gold.allow.includes(r));
      assert.ok(removed.every(droppedRule), `${key} removed: ${removed.filter((r) => !droppedRule(r)).join(", ")}`);
      assert.ok(added.every(isCheckRule), `${key} added: ${added.filter((r) => !isCheckRule(r)).join(", ")}`);
    }
  }
  // Codex gained the linked worktree's git directory ({gitdir}) as a second writable root since main's args were recorded.
  const gdRoot = (args) => args?.map((a) => a.replace('writable_roots=["gc"]', 'writable_roots=["gc","gd"]'));
  for (const provider of ["codex", "muse"]) for (const role of POLICY_ROLES) assert.deepEqual(compile(config, role, provider, v).args ?? null, gdRoot((golden[`${provider}/${role}`] ?? golden[`${provider}/planner`]).args), `${provider}/${role}`);
  const kit = agyKitSpec(config);
  for (const [g, def] of Object.entries(golden.agy.groups)) {
    assert.deepEqual((kit.groups[g]?.deny ?? []).filter((r) => !/\[Bb\]\[Ll\]\[Oo\]\[Cc\]\[Kk\]\[Ee\]\[Dd\]/.test(r) && !/apm-flow (?:runtime|engine|skills|follow-up (?:add|edit|missing|schedule|remove|report|try|seen)|profile drain|profile drop-provider|settings (?:set|unset|edit)|repos prune|request file|permissions entry|work handback|engine quiesce|(?:supervisor|supervisor) (?:mode|approve|allow|answer))/.test(r)), def.deny.flatMap(r => r === "command(apm-flow memory add)" ? ["command(apm-flow memory prune)", r] : [r]), `agy group ${g} deny`);
    const allow = kit.groups[g]?.allow ?? [];
    assert.ok(def.allow.filter((r) => !allow.includes(r)).every(droppedRule), `agy group ${g} removed`);
    assert.ok(allow.filter((r) => !def.allow.includes(r)).every(isCheckRule), `agy group ${g} added`);
  }
  // The roles the golden file knows are unchanged; follow-up, setup and supervisor are new for agy.
  assert.deepEqual(Object.fromEntries(Object.entries(kit.roles).filter(([r]) => r in golden.agy.roles)), golden.agy.roles);
  assert.deepEqual(Object.keys(kit.roles).filter((r) => !(r in golden.agy.roles)).sort(), ["follow-up", "setup", "supervisor"]);
});

test("checks: Go, Java and Python repositories compile every role on every provider, with no npm in the policies a role gets", () => {
  for (const stack of ["stack-go", "stack-java", "stack-python"]) {
    const config = YAML.parse(fs.readFileSync(path.join(ROOT, "test", "fixtures", stack, "apm.example.yml"), "utf8"));
    const v = { ...vars, test: config.commands.test, setup: config.commands.setup };
    assert.deepEqual(policyProblems(config, COMPILED_PROVIDERS, v), [], stack);
    for (const provider of COMPILED_PROVIDERS)
      for (const role of POLICY_ROLES) {
        const c = compile(config, role, provider, v);
        assert.ok(!JSON.stringify([c.settings, c.args]).includes("npm"), `${stack} ${provider} ${role}`);
      }
    const kit = agyKitSpec(config);
    for (const role of ["implementer", "verifier", "reviewer", "planner"]) {
      const used = kit.roles[role].flatMap((g) => [...(kit.groups[g].allow ?? []), ...(kit.groups[g].deny ?? [])]);
      assert.ok(!JSON.stringify(used).includes("npm"), `${stack} agy ${role}`);
    }
    assert.ok(!JSON.stringify(exampleProfile("claude", config)).includes("npm"), stack);
    assert.ok(compile(config, "implementer", "claude", v).settings.permissions.allow.includes(`Bash(${config.checks.typecheck}:*)`), stack);
  }
});

test("checks: a Check cell may name a configured check; an unknown name is still refused", () => {
  assert.equal(checkCell("typecheck: test/x.test.mjs", ["a.mjs"], ["typecheck", "lint-skills"]), "");
  assert.equal(checkCell("`lint-skills`: skills/apm-work-issue", [], ["lint-skills"]), "");
  assert.match(checkCell("vet: go vet ./...", [], ["typecheck"]), /unknown check kind "vet" \(use .*typecheck/);
  assert.match(checkCell("typecheck:", [], ["typecheck"]), /names no path or name/);
  // A name equal to a built-in kind keeps that kind's rule: a test: path must be in the diff.
  assert.match(checkCell("test: test/other.test.mjs", ["a.mjs"], ["test"]), /not a file in the PR's diff/);
  const body = "## Corrections\n\n| # | From | Correction | Fixed in | Check |\n|---|---|---|---|---|\n| 1 | a | b | c | vet: ./pkg |\n";
  assert.equal(checkCorrections(parseCorrections(body), [], ["vet"]).length, 0);
  assert.equal(checkCorrections(parseCorrections(body), []).length, 1);
});
