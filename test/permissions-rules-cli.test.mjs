import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { effectiveRules, formatRules } from "../workflow/lib/rule-list.mjs";
import { explain } from "../workflow/lib/explain.mjs";
import { POLICY_ROLES } from "../workflow/lib/policy.mjs";
import { invariant, TIER0_INVARIANTS } from "../workflow/lib/rules.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const LAYER_ORDER = ["tier0", "grant", "config", "kit", "capability", "runtime"];
const rule = (match, decision) => ({ match, decision });

test("contract: the Tier 0 list names every invariant that invariant() and tierZero() can return", () => {
  const listed = new Set(TIER0_INVARIANTS.map((i) => i.name));
  const returned = [...invariant.toString().matchAll(/return "([a-z-]+)"/g)].map((m) => m[1]);
  assert.ok(returned.length > 5, "the scan finds the names");
  for (const name of returned) assert.ok(listed.has(name), `${name} is missing from TIER0_INVARIANTS`);
  const broker = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "lib", "broker.mjs"), "utf8");
  for (const name of [...broker.matchAll(/"invariant:([a-z-]+)"/g)].map((m) => m[1])) assert.ok(listed.has(name), `${name} is missing from TIER0_INVARIANTS`);
  assert.equal(listed.size, TIER0_INVARIANTS.length, "no name twice");
});

test("every role lists its entries in broker order, and the supervisor leaves out the two work invariants", () => {
  const config = { permissions: { rules: { implementer: [rule("command foo *", "allow")] } } };
  const grants = [{ id: "grant-1", role: "implementer", pattern: "command bar *", until: "2030-01-01T00:00:00Z" }, { id: "grant-2", role: "*", pattern: "command baz *", provider: "codex" }, { id: "grant-3", role: "planner", pattern: "command no *" }];
  const unattended = [{ id: "run-1", role: "implementer", until: "2030-01-01T00:00:00Z", by: "alice" }, { id: "run-2", role: "planner" }, { id: "run-3", role: "implementer", run: "one-run", until: "2030-01-01T00:00:00Z" }];
  for (const role of POLICY_ROLES) {
    const list = effectiveRules({ config, grants, unattended, role });
    assert.equal(list.role, role);
    assert.equal(list.provider, null);
    assert.deepEqual(list.entries.map((e) => e.order), list.entries.map((_, i) => i + 1));
    const layers = list.entries.map((e) => LAYER_ORDER.indexOf(e.layer));
    assert.ok(!layers.includes(-1));
    assert.deepEqual(layers, [...layers].sort((a, b) => a - b), `${role}: layers come in broker order`);
    for (const e of list.entries) assert.ok(["allow", "ask", "deny"].includes(e.decision));
    const tier0 = list.entries.filter((e) => e.layer === "tier0").map((e) => e.pattern);
    assert.equal(tier0.includes("invariant:approve-work-maintainer-only"), role !== "supervisor");
    assert.equal(tier0.includes("invariant:blocked-engine-only"), role !== "supervisor");
    assert.ok(tier0.includes("invariant:credentials"));
  }
  const impl = effectiveRules({ config, grants, unattended, role: "implementer", files: { grants: "g.yml", runtime: "r.json" } });
  const grantRows = impl.entries.filter((e) => e.layer === "grant");
  assert.deepEqual(grantRows.map((e) => e.pattern), ["command bar *", "command baz *"], "grants for the role or `*`");
  assert.match(grantRows[0].note, /grant-1.*until 2030/);
  assert.equal(grantRows[0].file, "g.yml");
  assert.match(grantRows[1].note, /grant-2.*any role.*provider codex/);
  const run = impl.entries.filter((e) => e.layer === "runtime");
  assert.equal(run.length, 1, "an entry for one run is not a role-wide entry (unattendedFor)");
  assert.equal(run[0].decision, "allow");
  assert.match(run[0].note, /never a deny.*run-1.*by alice.*until 2030/);
  assert.equal(impl.entries.find((e) => e.layer === "capability" && e.pattern === "write").decision, "allow");
  assert.equal(effectiveRules({ config, role: "planner" }).entries.find((e) => e.layer === "capability" && e.pattern === "write").decision, "deny");
  assert.equal(effectiveRules({ config, role: "planner" }).entries.find((e) => e.layer === "capability" && e.pattern === "admin").decision, "ask");
});

test("a configured rule is attributed to the highest layer that holds it", () => {
  const both = rule("command both *", "allow");
  const repoOnly = rule("command repo *", "deny");
  const runtimeOnly = rule("command run *", "allow");
  const layers = [
    { source: "repo", file: "repo.yml", raw: { permissions: { rules: { implementer: [both, repoOnly] } } } },
    { source: "profile", file: "p.yml", raw: { permissions: { rules: { implementer: [both] } } } },
    { source: "runtime", file: "r.json", raw: { permissions: { rules: { implementer: [runtimeOnly] } } }, id: "o1" },
  ];
  const config = { permissions: { rules: { implementer: [runtimeOnly, both, repoOnly] } } };
  const rows = effectiveRules({ config, layers, role: "implementer" }).entries.filter((e) => e.layer === "config");
  assert.deepEqual(rows.map((e) => [e.pattern, e.source, e.file]), [["command run *", "runtime", "r.json"], ["command both *", "profile", "p.yml"], ["command repo *", "repo", "repo.yml"]]);
});

test("a profile that replaces a policy's capabilities is the source of its capability rows", () => {
  const config = { permissions: { policies: { implement: ["read"] } } };
  const layers = [{ source: "profile", file: "p.yml", raw: config }];
  const rows = effectiveRules({ config, layers, role: "implementer" }).entries.filter((e) => e.layer === "capability");
  assert.ok(rows.every((e) => e.source === "profile" && e.file === "p.yml"));
  assert.equal(rows.find((e) => e.pattern === "write").decision, "deny");
  assert.equal(rows.find((e) => e.pattern === "read").decision, "allow");
});

test("a policy that narrows the capabilities drops the kit allow rules that the broker drops (narrowed)", () => {
  const state = tmp("apm-rules-explain-");
  const decideFor = (config) => explain({ config, role: "implementer", provider: "claude", command: "git push origin agent/issue-1", cwd: PACKAGE_ROOT, state });
  const wide = effectiveRules({ config: {}, role: "implementer" }).entries;
  assert.ok(wide.some((e) => e.layer === "kit" && e.pattern === "git-push agent-branch"));
  const config = { permissions: { policies: { implement: ["read", "test", "write", "git"] } } };
  const narrow = effectiveRules({ config, role: "implementer" }).entries;
  assert.equal(decideFor(config).decision, "deny", "the broker denies the push once the policy lacks push");
  assert.ok(!narrow.some((e) => e.layer === "kit" && e.pattern === "git-push agent-branch"), "the push rule is gone");
  assert.equal(narrow.find((e) => e.layer === "capability" && e.pattern === "push").decision, "deny");
  assert.ok(narrow.some((e) => e.layer === "kit" && e.pattern === "write worktree"), "a rule whose capability stays is kept");
});

test("the text output has one block per role and one line per entry", () => {
  const lists = ["planner", "supervisor"].map((role) => effectiveRules({ config: {}, role }));
  const text = formatRules(lists);
  assert.match(text, /^planner \(policy: read\)\n/);
  assert.match(text, /\n\nsupervisor \(policy: supervisor\)\n/);
  assert.equal(text.split("\n").length, lists.reduce((n, l) => n + l.entries.length + 1, 0) + 1);
  assert.match(text, / {2}1 {2}deny +invariant:credentials +tier0 +kit\n/);
});

// The command line: its own config and state homes, a stub gh, no network.
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const HOMES = { APM_CONFIG_HOME: tmp("apm-rules-home-"), XDG_STATE_HOME: tmp("apm-rules-state-"), APM_ACTOR: "alice" };
const example = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
const stubBin = tmp("apm-rules-gh-");
fs.writeFileSync(path.join(stubBin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
const NO_NETWORK = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file:///apm-test-no-such-origin/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/" };
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...HOMES, ...NO_NETWORK, PATH: `${stubBin}${path.delimiter}${process.env.PATH}` } });
const ok = (r) => {
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return r.stdout;
};

const root = tmp("apm-rules-repo-");
execFileSync("git", ["init", "-q"], { cwd: root });
execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/rules.git"], { cwd: root });
fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), `${example}\npermissions:\n  rules:\n    implementer:\n      - { match: "command foo *", decision: allow }\n      - { match: "command shared *", decision: ask }\n`);
const repoDir = path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "rules");
fs.mkdirSync(repoDir, { recursive: true });
fs.mkdirSync(path.join(HOMES.APM_CONFIG_HOME, "profiles"));
fs.writeFileSync(path.join(HOMES.APM_CONFIG_HOME, "profiles", "default.yml"), "{}\n");
fs.writeFileSync(path.join(HOMES.APM_CONFIG_HOME, "settings.yml"), "profiles: {default: default}\nidentity: app\nappSlug: acme-bot\n");
fs.writeFileSync(path.join(repoDir, "permissions.yml"), 'rules:\n  implementer:\n    - {match: "command shared *", decision: ask}\n    - {match: "command mine *", decision: deny}\n');

const rulesOf = (...args) => JSON.parse(ok(cli(root, "permissions", "rules", ...args, "--json")));
const explainJson = (role, command) => JSON.parse(ok(cli(root, "permissions", "explain", role, command, "--json")));

test("permissions rules lists every role, one role, and refuses an unknown role with the valid roles", () => {
  const all = rulesOf();
  assert.deepEqual(all.map((l) => l.role), POLICY_ROLES);
  const one = rulesOf("implementer");
  assert.equal(one.role, "implementer");
  assert.equal(one.policy, "implement");
  assert.equal(one.provider, null);
  assert.deepEqual(Object.keys(one.entries[0]).sort(), ["decision", "file", "layer", "order", "pattern", "source"]);
  const text = ok(cli(root, "permissions", "rules", "planner"));
  assert.match(text, /^planner \(policy: read\)/);
  const bad = cli(root, "permissions", "rules", "nobody");
  assert.notEqual(bad.status, 0);
  for (const role of POLICY_ROLES) assert.ok(bad.stderr.includes(role), `${role} is named`);
});

test("a rule in the repository config and the local local-rules is attributed to the local-rules", () => {
  const rows = rulesOf("implementer").entries.filter((e) => e.layer === "config");
  assert.deepEqual(rows.map((e) => [e.pattern, e.source]), [["command shared *", "local-rules"], ["command mine *", "local-rules"], ["command foo *", "repo"]]);
  assert.match(rows[0].file, /permissions\.yml$/);
  assert.match(rows[2].file, /apm[\\/]config\.yml$/);
});

// The broker's answer for a request is the answer of the first listed entry it names.
const ruleOf = (e) => (e.layer === "tier0" ? e.pattern : e.layer === "config" || e.layer === "kit" ? `rule:${e.pattern}` : `policy:${e.pattern}`);
const TIER = { tier0: 0, grant: 1, config: 1, kit: 2, capability: 3 };
for (const [role, command] of [["implementer", "git push origin main"], ["implementer", "foo bar"], ["implementer", "mine x"], ["planner", "git status"], ["implementer", "node -"]]) {
  test(`permissions explain agrees with the list for ${role}: ${command}`, () => {
    const e = explainJson(role, command);
    const list = rulesOf(role).entries;
    const first = list.find((x) => ruleOf(x) === e.rule);
    assert.ok(first, `${e.rule} is listed`);
    assert.equal(first.decision, e.decision);
    assert.equal(e.tier.startsWith(`tier-${TIER[first.layer]}`), true, `${e.tier} vs ${first.layer}`);
  });
}
