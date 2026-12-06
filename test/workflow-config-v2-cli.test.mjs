import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
// Every apm-flow here runs with its own config and state homes, never the real ones.
const HOMES = { APM_CONFIG_HOME: tmp("apm-cli-home-"), XDG_STATE_HOME: tmp("apm-cli-state-"), APM_ACTOR: "alice" };
process.env.APM_CONFIG_HOME = HOMES.APM_CONFIG_HOME;
process.env.XDG_STATE_HOME = HOMES.XDG_STATE_HOME;
const { loadConfig, identitySettings } = await import("../workflow/lib/config.mjs");
const { dispatch } = await import("../workflow/lib/dispatch.mjs");

const example = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...HOMES } });
function repo(name) {
  const root = tmp(`apm-cli-${name}-`);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/acme/${name}.git`], { cwd: root });
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
  for (const f of fs.readdirSync(path.join(PACKAGE_ROOT, ".github", "apm", "profiles"))) fs.copyFileSync(path.join(PACKAGE_ROOT, ".github", "apm", "profiles", f), path.join(root, ".github", "apm", "profiles", f));
  return root;
}
const ok = (r) => {
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return r.stdout;
};

test("cli v2: migrate (dry run, then apply), then loadConfig reads the profile and keeps its old API", () => {
  const root = repo("migrate");
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  maxImplementers: 2\nidentity: app\nappSlug: acme-bot\n");
  assert.equal(loadConfig(root).dispatch.maxImplementers, 2);
  assert.equal(loadConfig(root).v2.profile, null);
  assert.match(ok(cli(root, "migrate")), /would write local profile default/);
  assert.equal(fs.existsSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "migrate", "active")), false);
  assert.match(ok(cli(root, "migrate", "--apply")), /wrote local profile default/);
  assert.match(ok(cli(root, "migrate", "--apply")), /already migrated/);
  // The legacy file no longer counts; the profile does, read the same way by every command.
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  maxImplementers: 9\n");
  const c = loadConfig(root);
  assert.equal(c.dispatch.maxImplementers, 2);
  assert.equal(c.files.personal, null);
  assert.match(c.files.profile, /profiles\/default\.yml$/);
  assert.equal(c.v2.profile.name, "default");
  assert.match(c.v2.revision, /^[0-9a-f]{12}$/);
  assert.deepEqual(identitySettings(root), { identity: "app" });
  assert.ok(!Object.keys(c).includes("v2"), "v2 details stay off the enumerable config");
  const out = cli(root, "config");
  assert.match(out.stdout, /# profile:  default \(default\)/);
  assert.match(out.stderr, /apm\.yml is ignored while profile default is active/);
  const json = JSON.parse(ok(cli(root, "config", "--json")));
  assert.equal(json.profile.name, "default");
  assert.equal(json.config.dispatch.maxImplementers, 2);
});

test("cli v2: profile use of a recommended profile, set, diff, override with expiry, explain and sources", () => {
  const root = repo("profiles");
  assert.match(ok(cli(root, "profile", "ls")), /no local profiles[\s\S]*repo:balanced[\s\S]*repo:codebuddy-only/);
  assert.match(ok(cli(root, "profile", "use", "claude-only")), /created local profile claude-only \(extends repo:claude-only\)[\s\S]*active profile: claude-only/);
  ok(cli(root, "profile", "set", "claude-only", "dispatch.maxImplementers", "3"));
  assert.match(fs.readFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "profiles", "profiles", "claude-only.yml"), "utf8"), /extends: repo:claude-only[\s\S]*maxImplementers: 3/);
  const refused = cli(root, "profile", "set", "claude-only", "labels", "[]");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /labels is a repository fact/);
  assert.match(ok(cli(root, "profile", "diff", "claude-only", "repo:frugal")), /dispatch\.maxImplementers: 3 -> 1/);
  assert.match(ok(cli(root, "override", "add", "dispatch.maxImplementers", "1", "--for", "2h", "--reason", "land one at a time")), /override override-\w+: dispatch\.maxImplementers = 1 until/);
  assert.equal(loadConfig(root).dispatch.maxImplementers, 1);
  const explained = ok(cli(root, "config", "explain", "dispatch.maxImplementers"));
  assert.match(explained, /kit\s+5[\s\S]*template:claude-only\s+2[\s\S]*profile:claude-only\s+3[\s\S]*\* runtime\s+1 .* by alice until .*: land one at a time/);
  assert.match(ok(cli(root, "config", "--sources")), /dispatch\.maxImplementers\s+1\s+override until/);
  assert.equal(ok(cli(root, "config", "get", "dispatch.providers", "--json")).trim().replace(/\s/g, ""), '["claude"]');
  const id = JSON.parse(ok(cli(root, "override", "ls", "--json")))[0].id;
  ok(cli(root, "override", "rm", id));
  assert.equal(loadConfig(root).dispatch.maxImplementers, 3);
  assert.match(ok(cli(root, "profile", "export", "claude-only")), /^# Recommended profile claude-only[\s\S]*maxImplementers: 3/);
  ok(cli(root, "profile", "save", "snapshot"));
  assert.match(ok(cli(root, "profile", "show", "snapshot")), /maxImplementers: 3/);
  assert.match(ok(cli(root, "config", "check")), /config ok \(profile claude-only/);
  const schema = JSON.parse(ok(cli(root, "config", "schema")));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
});

test("cli v2: every recommended profile is valid, and codebuddy-only routes no role to another provider (A8)", () => {
  const root = repo("recommended");
  for (const name of ["balanced", "claude-only", "codebuddy-only", "frugal"]) {
    ok(cli(root, "profile", "use", name));
    const c = loadConfig(root);
    assert.equal(c.v2.profile.name, name);
    assert.ok(c.dispatch.providers.length, name);
  }
  ok(cli(root, "profile", "use", "codebuddy-only"));
  const c = loadConfig(root);
  const roles = Object.values(c.dispatch.roles).flat();
  assert.deepEqual([...new Set([c.dispatch.provider, ...c.dispatch.providers, ...roles, ...c.review.providers])], ["codebuddy"]);
  // A role on another provider is refused by the schema's coherence rule before it is written.
  const r = cli(root, "profile", "set", "codebuddy-only", "dispatch.roles.verifier", "[claude]");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not in dispatch\.providers/);
  // The kit's templates ship the same recommended profiles.
  for (const f of fs.readdirSync(path.join(PACKAGE_ROOT, ".github", "apm", "profiles")))
    assert.equal(fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "github", "apm", "profiles", f), "utf8"), fs.readFileSync(path.join(PACKAGE_ROOT, ".github", "apm", "profiles", f), "utf8"), f);
});

test("cli v2: pause stops dispatch, resume lifts it; defer, rules, runtime ls and permission grants", async () => {
  const root = repo("runtime");
  assert.match(ok(cli(root, "pause", "--reason", "away", "--for", "1h")), /dispatch paused \(pause-\w+\) until/);
  ok(cli(root, "pause", "--provider", "agy", "--reason", "quota"));
  const lines = [];
  await dispatch(loadConfig(root), { deps: { log: (l) => lines.push(l) } });
  assert.match(lines.join("\n"), /paused \(runtime pause-\w+ until .*: away; apm-flow resume\)/);
  assert.match(ok(cli(root, "resume")), /resumed: dispatch/);
  assert.match(ok(cli(root, "runtime", "ls")), /dispatch on agy paused/);
  assert.match(ok(cli(root, "resume", "--provider", "agy")), /resumed: agy/);
  const noReason = cli(root, "defer", "12");
  assert.equal(noReason.status, 2);
  assert.match(ok(cli(root, "defer", "#12", "--reason", "needs a size", "--until-label", "Size:*")), /#12 deferred until labelled Size:\*/);
  assert.match(ok(cli(root, "rules", "add", "Size:S", "first,", "then", "M")), /rule: Size:S first, then M/);
  const entries = JSON.parse(ok(cli(root, "runtime", "ls", "--json")));
  assert.deepEqual(entries.map((e) => e.kind).sort(), ["defer", "rule"]);
  assert.ok(entries.every((e) => e.by === "alice" && e.at));
  ok(cli(root, "rules", "done", entries.find((e) => e.kind === "rule").id));
  assert.match(ok(cli(root, "undefer", "12")), /no longer deferred/);
  assert.match(ok(cli(root, "runtime", "ls")), /no runtime entries/);
  assert.match(ok(cli(root, "permissions", "grant", "--role", "implementer", "--pattern", "npm view *", "--reason", "#98")), /implementer may run npm view \*/);
  const grants = JSON.parse(ok(cli(root, "permissions", "ls", "--json")));
  assert.equal(grants.length, 1);
  // A grant is outside every profile: switching profile keeps it.
  ok(cli(root, "profile", "use", "frugal"));
  assert.equal(JSON.parse(ok(cli(root, "permissions", "ls", "--json"))).length, 1);
  assert.match(ok(cli(root, "permissions", "revoke", grants[0].id)), /revoked/);
  const events = fs.readFileSync(path.join(HOMES.XDG_STATE_HOME, "apm", "acme-runtime", "events.jsonl"), "utf8");
  assert.match(events, /"type":"runtime.add"/);
  assert.match(events, /"type":"grant.revoke"/);
  assert.match(events, /"type":"profile.use"/);
});

test("cli v2: post-merge plan selects pipelines from the repository config with the profile's skip", () => {
  const root = repo("postmerge");
  const ex = YAML.parse(example);
  ex.postMerge = { brief: "", pipelines: [{ id: "kit", when: { base: "main", paths: ["bin/**"] }, steps: [{ id: "pull", run: "git pull --ff-only", cwd: "primary" }, { id: "plugin", run: "paseo plugin update apm --yes", machine: true }] }] };
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), YAML.stringify(ex));
  ok(cli(root, "profile", "new", "local"));
  ok(cli(root, "profile", "use", "local"));
  ok(cli(root, "profile", "set", "local", "postMerge.skip", "[plugin]"));
  const out = ok(cli(root, "post-merge", "plan", "--base", "main", "--files", "bin/apm-flow.mjs,README.md"));
  assert.match(out, /pipeline kit/);
  assert.match(out, /run  pull/);
  assert.match(out, /skip plugin/);
  const json = JSON.parse(ok(cli(root, "post-merge", "plan", "--base", "dev", "--files", "bin/x", "--json")));
  assert.deepEqual(json.pipelines, []);
  assert.equal(loadConfig(root).postMerge, "", "postMerge stays the brief path for the current consumers");
  assert.equal(loadConfig(root).postMergeConfig.pipelines[0].id, "kit");
  const bad = cli(root, "profile", "set", "local", "postMerge.skip", "[pull]");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not a machine step/);
});

test("cli v2: the new commands are known to the linter and documented in help", () => {
  const help = ok(cli(os.tmpdir(), "help"));
  for (const c of ["profile", "override", "pause", "resume", "defer", "undefer", "rules", "runtime", "migrate", "post-merge"]) {
    assert.ok(CLI_COMMANDS.includes(c), c);
    assert.match(help, new RegExp(`\\n  ${c} `), c);
  }
  const bad = cli(os.tmpdir(), "profile", "use", "x", "--nope");
  assert.equal(bad.status, 2);
});

test("cli v2: quota set writes the active local profile, not .github/apm.yml", () => {
  const root = repo("quotaset");
  ok(cli(root, "profile", "new", "mine"));
  ok(cli(root, "profile", "use", "mine"));
  ok(cli(root, "quota", "set", "--enabled", "true", "--pause", "80"));
  assert.equal(fs.existsSync(path.join(root, ".github", "apm.yml")), false);
  const c = loadConfig(root);
  assert.equal(c.quota.pausePercent, 80);
  assert.equal(c.quota.enabled, true);
  assert.match(fs.readFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "quotaset", "profiles", "mine.yml"), "utf8"), /pausePercent: 80/);
});

test("cli v2: without a profile, an override reaches loadConfig too, so config get and every command agree", () => {
  const root = repo("legacyoverride");
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  maxImplementers: 2\n");
  assert.equal(loadConfig(root).v2.profile, null);
  ok(cli(root, "override", "add", "dispatch.maxImplementers", "1", "--for", "2h", "--reason", "land one"));
  assert.equal(ok(cli(root, "config", "get", "dispatch.maxImplementers")).trim(), "1");
  assert.equal(JSON.parse(ok(cli(root, "config", "--json"))).config.dispatch.maxImplementers, 1);
  assert.equal(loadConfig(root).dispatch.maxImplementers, 1);
  // A broken runtime.json leaves the config readable, without the override, and says so.
  fs.writeFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "legacyoverride", "runtime.json"), "{broken");
  const c = loadConfig(root);
  assert.equal(c.dispatch.maxImplementers, 2);
  assert.ok(c.v2.warnings.some((w) => /runtime overrides not applied/.test(w)));
  const r = cli(root, "defer", "5", "--reason", "later");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Nothing was changed/);
  assert.equal(fs.readFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "legacyoverride", "runtime.json"), "utf8"), "{broken");
});
