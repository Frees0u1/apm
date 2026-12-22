import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
// Every apm-flow here runs with its own config and state homes, never the real ones.
const HOMES = { APM_CONFIG_HOME: tmp("apm-cli-home-"), XDG_STATE_HOME: tmp("apm-cli-state-"), APM_ACTOR: "alice" };
process.env.APM_CONFIG_HOME = HOMES.APM_CONFIG_HOME;
process.env.XDG_STATE_HOME = HOMES.XDG_STATE_HOME;
const { loadConfig, identitySettings } = await import("../workflow/lib/config.mjs");
const { runtimeGates } = await import("../workflow/lib/engine/admit.mjs");
const { storeFor } = await import("../workflow/lib/config/runtime.mjs");
const { stateDirOf } = await import("../workflow/lib/config/paths.mjs");
const { stateOf } = await import("../workflow/lib/engine/state/index.mjs");

const example = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
// migrate asks GitHub about the label; a stub gh answers an empty list, so no test reaches the network.
const stubBin = tmp("apm-cli-gh-");
fs.writeFileSync(path.join(stubBin, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
// The fake github.com origin of these repositories is redirected to a path that does not exist, so a fetch (resume
// refreshes the recorded base) fails at once and never reaches the network.
const NO_NETWORK = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.file:///apm-test-no-such-origin/.insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/" };
const cli = (cwd, ...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd, encoding: "utf8", env: { ...process.env, ...HOMES, ...NO_NETWORK, PATH: `${stubBin}${path.delimiter}${process.env.PATH}` } });
function repo(name) {
  const root = tmp(`apm-cli-${name}-`);
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/acme/${name}.git`], { cwd: root });
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), example);
  return root;
}
const ok = (r) => {
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return r.stdout;
};

test("cli v2: migrate (dry run, then apply), then loadConfig reads the profile; .github/apm.yml is never read again", () => {
  const root = repo("migrate");
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  capacity:\n    implementer: 2\nidentity: app\nappSlug: acme-bot\n");
  assert.throws(() => loadConfig(root), /no active local profile[\s\S]*apm-flow migrate/);
  const refused = cli(root, "status");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /run apm-flow migrate/);
  assert.match(ok(cli(root, "migrate")), /would write local profile default/);
  assert.equal(fs.existsSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "migrate", "active")), false);
  assert.match(ok(cli(root, "migrate", "--apply")), /wrote local profile default/);
  // With a profile active the v1 import is skipped unless asked for with --force or another --name.
  assert.doesNotMatch(ok(cli(root, "migrate", "--apply")), /profile default/);
  assert.match(ok(cli(root, "migrate", "--apply", "--force")), /profile default: already there \(same content\)/);
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  capacity:\n    implementer: 9\n");
  const c = loadConfig(root);
  assert.equal(c.dispatch.capacity.implementer, 2);
  assert.match(c.files.profile, /profiles\/default\.yml$/);
  assert.equal(c.v2.profile.name, "default");
  assert.match(c.v2.revision, /^[0-9a-f]{12}$/);
  assert.deepEqual(identitySettings(root), { identity: "app" });
  assert.ok(!Object.keys(c).includes("v2"), "v2 details stay off the enumerable config");
  const out = cli(root, "config");
  assert.match(out.stdout, /# profile: {2}default \(/);
  assert.doesNotMatch(out.stderr, /apm\.yml/);
  const json = JSON.parse(ok(cli(root, "config", "--json")));
  assert.equal(json.profile.name, "default");
  assert.equal(json.config.dispatch.capacity.implementer, 2);
});

test("cli v2: profile new --from a template copies it once; use, set, diff against the template, override, explain and sources", () => {
  const root = repo("profiles");
  assert.match(ok(cli(root, "profile", "ls")), /no local profiles[\s\S]*templates[\s\S]*repo:balanced[\s\S]*repo:codebuddy-only/);
  const noLocal = cli(root, "profile", "use", "claude-only");
  assert.equal(noLocal.status, 1);
  assert.match(noLocal.stderr, /copy the template first: apm-flow profile new claude-only --from repo:claude-only/);
  assert.match(ok(cli(root, "profile", "new", "claude-only", "--from", "repo:claude-only")), /wrote .*claude-only\.yml/);
  assert.match(ok(cli(root, "profile", "use", "claude-only")), /active profile: claude-only/);
  ok(cli(root, "profile", "set", "claude-only", "dispatch.capacity.implementer", "3"));
  const stale = cli(root, "profile", "set", "claude-only", "dispatch.maxImplementers", "3");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /apm-flow migrate/);
  const staleOverride = cli(root, "override", "add", "dispatch.maxImplementers", "1", "--for", "2h", "--reason", "x");
  assert.equal(staleOverride.status, 1);
  assert.match(staleOverride.stderr, /apm-flow migrate/);
  const text = fs.readFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "profiles", "profiles", "claude-only.yml"), "utf8");
  assert.match(text, /copied from the template repo:claude-only[\s\S]*implementer: 3/);
  assert.doesNotMatch(text, /extends/);
  const refused = cli(root, "profile", "set", "claude-only", "labels", "[]");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /labels is a repository fact/);
  // A later repo override of the template does not flow into the copy; diff shows it.
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "profiles", "claude-only.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "profiles", "claude-only.yml"), "utf8") + "\nnotify: [say, hi]\n");
  assert.deepEqual(loadConfig(root).notify, []);
  const diff = ok(cli(root, "profile", "diff", "claude-only", "repo:claude-only"));
  assert.match(diff, /dispatch\.capacity\.implementer: 3 -> 2/);
  assert.match(diff, /notify: \[\] -> \["say","hi"\]/);
  assert.match(ok(cli(root, "override", "add", "dispatch.capacity.implementer", "1", "--for", "2h", "--reason", "land one at a time")), /override override-\w+: dispatch\.capacity\.implementer = 1 until/);
  assert.equal(loadConfig(root).dispatch.capacity.implementer, 1);
  const explained = ok(cli(root, "config", "explain", "dispatch.capacity.implementer"));
  assert.match(explained, /kit\s+5[\s\S]*profile:claude-only\s+3[\s\S]*\* runtime\s+1 .* by alice until .*: land one at a time/);
  assert.match(explained, /layers: kit -> repo -> profile -> runtime/);
  assert.match(ok(cli(root, "config", "--sources")), /dispatch\.capacity\.implementer\s+1\s+override until/);
  assert.equal(ok(cli(root, "config", "get", "dispatch.providers", "--json")).trim().replace(/\s/g, ""), '["claude"]');
  const id = JSON.parse(ok(cli(root, "override", "ls", "--json")))[0].id;
  ok(cli(root, "override", "rm", id));
  assert.equal(loadConfig(root).dispatch.capacity.implementer, 3);
  assert.match(ok(cli(root, "profile", "export", "claude-only")), /^# Profile template claude-only[\s\S]*implementer: 3/);
  ok(cli(root, "profile", "save", "snapshot"));
  assert.match(ok(cli(root, "profile", "show", "snapshot")), /implementer: 3/);
  assert.match(ok(cli(root, "config", "check")), /config ok \(profile claude-only/);
  const schema = JSON.parse(ok(cli(root, "config", "schema")));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.properties.postMerge, undefined);
  assert.deepEqual(Object.keys(schema.properties.permissions.properties), ["rules", "askTimeout", "askTimeoutFatal", "readable", "policies", "repeatedDenials"]);
});

test("cli v2: every template makes a valid profile, and codebuddy-only routes no role to another provider (A8)", () => {
  const root = repo("recommended");
  for (const name of ["agy-only", "balanced", "claude-only", "codebuddy-only", "frugal", "muse-only"]) {
    ok(cli(root, "profile", "new", name, "--from", `repo:${name}`));
    ok(cli(root, "profile", "use", name));
    const c = loadConfig(root);
    assert.equal(c.v2.profile.name, name);
    assert.ok(c.dispatch.providers.length, name);
  }
  ok(cli(root, "profile", "use", "agy-only"));
  const agyCfg = loadConfig(root);
  const agyRoles = Object.values(agyCfg.dispatch.roles).flat();
  assert.deepEqual([...new Set([agyCfg.dispatch.provider, ...agyCfg.dispatch.providers, ...agyRoles, ...agyCfg.review.providers])].sort(), ["agy:claude-gpt", "agy:gemini"]);
  ok(cli(root, "profile", "use", "codebuddy-only"));
  const c = loadConfig(root);
  const roles = Object.values(c.dispatch.roles).flat();
  assert.deepEqual([...new Set([c.dispatch.provider, ...c.dispatch.providers, ...roles, ...c.review.providers])], ["codebuddy"]);
  // A role on another provider is refused by the schema's coherence rule before it is written.
  const r = cli(root, "profile", "set", "codebuddy-only", "dispatch.roles.verifier", "[claude]");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not in dispatch\.providers/);
  // Kit templates are available directly without copying them into the repository; a repo template of the same name overrides the kit's.
  assert.equal(fs.existsSync(path.join(root, ".github", "apm", "profiles")), false, "no repo templates directory needed");
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "profiles", "frugal.yml"), "dispatch:\n  provider: codex\n  providers: [codex]\n  capacity: {implementer: 1}\n");
  ok(cli(root, "profile", "new", "frugal-override", "--from", "repo:frugal"));
  ok(cli(root, "profile", "use", "frugal-override"));
  assert.equal(loadConfig(root).dispatch.provider, "codex");
});

test("cli v2: pause works when the config cannot load; resume warns when the base cannot be fetched and still resumes", () => {
  const root = repo("unloadable");
  assert.throws(() => loadConfig(root), /no active local profile/);
  // A rejection still in force would arm the pause for it; with an unloadable config the pause is unarmed, as warned.
  stateOf(stateDirOf("acme/unloadable")).doc("quota-rejections").set({ agy: { retryAt: Date.now() + 3600_000 } });
  const paused = cli(root, "pause", "--reason", "state rename");
  assert.equal(paused.status, 0, paused.stderr);
  assert.match(paused.stdout, /dispatch paused/);
  assert.match(paused.stderr, /quota auto-resume not armed: .*no active local profile/);
  const entry = storeFor(root).runtime({ kind: "pause" }).find((e) => !e.provider);
  assert.equal(entry.autoResumeOnQuota, true);
  assert.ok(!entry.quotaArmed && !entry.quotaTargets?.length, "no quota targets");
  const resumed = cli(root, "resume");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /resumed: dispatch\nwarning: the default branch could not be recorded/);
  assert.equal(storeFor(root).runtime({ kind: "pause" }).length, 0);
  ok(cli(root, "pause", "--provider", "agy", "--reason", "quota"));
  assert.doesNotMatch(ok(cli(root, "resume", "--provider", "agy")), /default branch/);
});

test("cli v2: pause stops admission, resume lifts it; hold, defer, rules, runtime ls and permission grants", async () => {
  const root = repo("runtime");
  ok(cli(root, "profile", "new", "default"));
  ok(cli(root, "profile", "use", "default"));
  assert.match(ok(cli(root, "pause", "--reason", "away", "--for", "1h")), /dispatch paused \(pause-\w+\) until/);
  ok(cli(root, "pause", "--provider", "agy", "--reason", "quota"));
  // The engine's admission reads the pause (engine/admit.mjs).
  const gates = runtimeGates(storeFor(root));
  assert.match(gates.paused.all, /^away until .*, by alice$/);
  assert.match(gates.paused.providers.agy, /^quota, by alice$/);
  assert.match(ok(cli(root, "resume")), /resumed: dispatch/);
  assert.match(ok(cli(root, "runtime", "ls")), /dispatch on agy paused/);
  assert.match(ok(cli(root, "resume", "--provider", "agy")), /resumed: agy/);
  assert.equal(cli(root, "pause", "--provider", "agy", "--now").status, 2);
  assert.match(ok(cli(root, "pause", "--now", "--reason", "release freeze")), /dispatch stopped \(hard off\)/);
  const hardEntry = storeFor(root).runtime({ kind: "pause" }).find((e) => !e.provider);
  assert.equal(hardEntry.hard, true);
  assert.equal(hardEntry.drain, false);
  assert.equal(cli(root, "resume", "--restart-stopped", "--drop-stopped").status, 2);
  assert.match(ok(cli(root, "resume", "--drop-stopped")), /resumed: dispatch/);
  // A hold is a runtime entry the engine's admission refuses work on.
  assert.equal(cli(root, "hold", "40").status, 2);
  assert.match(ok(cli(root, "hold", "#40", "--reason", "waiting on a provider decision", "--for", "2h")), /hold/);
  assert.deepEqual(runtimeGates(storeFor(root)).held.map((h) => h.issue), [40]);
  assert.equal(JSON.parse(ok(cli(root, "hold", "ls", "--json"))).length, 1);
  assert.match(ok(cli(root, "hold", "release", "40")), /#40 no longer held/);
  assert.match(ok(cli(root, "hold", "release", "40")), /#40 was not held/);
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
  ok(cli(root, "profile", "new", "frugal", "--from", "repo:frugal"));
  ok(cli(root, "profile", "use", "frugal"));
  assert.equal(JSON.parse(ok(cli(root, "permissions", "ls", "--json"))).length, 1);
  assert.match(ok(cli(root, "permissions", "revoke", grants[0].id)), /revoked/);
  const eventsDir = path.join(HOMES.XDG_STATE_HOME, "apm", "acme-runtime", "events");
  const events = fs.readdirSync(eventsDir).map((f) => fs.readFileSync(path.join(eventsDir, f), "utf8")).join("");
  assert.match(events, /"type":"runtime.add"/);
  assert.match(events, /"type":"grant.revoke"/);
  assert.match(events, /"type":"profile.use"/);
});

test("cli v2: the new commands are known to the linter and documented in help", () => {
  const help = ok(cli(os.tmpdir(), "help"));
  for (const c of ["profile", "override", "pause", "resume", "defer", "undefer", "rules", "runtime", "migrate"]) {
    assert.ok(CLI_COMMANDS.includes(c), c);
    assert.match(help, new RegExp(`\\n  ${c} `), c);
  }
  assert.ok(!CLI_COMMANDS.includes("post-merge"));
  assert.doesNotMatch(help, /post-merge plan/);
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

test("cli v2: a broken runtime.json leaves the config readable without its overrides, and every write refuses", () => {
  const root = repo("brokenruntime");
  ok(cli(root, "profile", "new", "default"));
  ok(cli(root, "profile", "use", "default"));
  ok(cli(root, "override", "add", "dispatch.capacity.implementer", "1", "--for", "2h", "--reason", "land one"));
  assert.equal(ok(cli(root, "config", "get", "dispatch.capacity.implementer")).trim(), "1");
  assert.equal(loadConfig(root).dispatch.capacity.implementer, 1);
  fs.writeFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "brokenruntime", "runtime.json"), "{broken");
  const c = loadConfig(root);
  assert.equal(c.dispatch.capacity.implementer, 5);
  assert.ok(c.v2.warnings.some((w) => /runtime overrides not applied/.test(w)));
  const r = cli(root, "defer", "5", "--reason", "later");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Nothing was changed/);
  assert.equal(fs.readFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "brokenruntime", "runtime.json"), "utf8"), "{broken");

});

test("cli v2: profile use turns off the providers it drops; --drain and profile drain --yes let one finish its remaining work", () => {
  const root = repo("drain");
  ok(cli(root, "profile", "new", "codex-only", "--from", "repo:codebuddy-only"));
  ok(cli(root, "profile", "edit", "codex-only", "--changes", JSON.stringify({ "dispatch.provider": "codex", "dispatch.providers": ["codex"], "review.providers": ["codex"] })));
  ok(cli(root, "profile", "new", "claude-only", "--from", "repo:claude-only"));
  ok(cli(root, "profile", "use", "codex-only"));
  assert.match(ok(cli(root, "profile", "use", "claude-only")), /codex turned off: its remaining work waits/);
  const store = storeFor(root);
  assert.equal(runtimeGates(store).draining.size, 0, "off by default");
  assert.match(ok(cli(root, "profile", "drain", "codex")), /codex only finishes its remaining work[\s\S]*--yes to confirm/);
  assert.equal(runtimeGates(storeFor(root)).draining.size, 0, "the first step only says what it would do");
  assert.match(ok(cli(root, "profile", "drain", "codex", "--yes")), /codex only finishes its remaining work/);
  assert.deepEqual([...runtimeGates(storeFor(root)).draining], ["codex"]);
  assert.match(ok(cli(root, "profile", "drain", "claude", "--yes")), /claude is in the active profile/);
  // Switching to a profile that uses codex again ends its drain; --drain on the way out starts one.
  ok(cli(root, "profile", "use", "codex-only"));
  assert.equal(runtimeGates(storeFor(root)).draining.size, 0);
  assert.match(ok(cli(root, "profile", "use", "claude-only", "--drain")), /codex finishes the remaining work and takes no new work/);
  assert.deepEqual([...runtimeGates(storeFor(root)).draining], ["codex"]);
  assert.match(ok(cli(root, "runtime")), /codex draining/);
});

test("cli v2: profile use names the issues pinned to a dropped provider, read-only, and only those", () => {
  const root = repo("pinned");
  ok(cli(root, "profile", "new", "codex-only", "--from", "repo:codebuddy-only"));
  ok(cli(root, "profile", "edit", "codex-only", "--changes", JSON.stringify({ "dispatch.provider": "codex", "dispatch.providers": ["codex"], "review.providers": ["codex"] })));
  ok(cli(root, "profile", "new", "claude-only", "--from", "repo:claude-only"));
  ok(cli(root, "profile", "use", "codex-only"));
  // No binding: the output is the one before this change.
  const dir = stateDirOf("acme/pinned");
  const plain = ok(cli(root, "profile", "use", "claude-only"));
  assert.doesNotMatch(plain, /pinned/);
  ok(cli(root, "profile", "use", "codex-only"));
  const state = stateOf(dir);
  const bind = (issue, provider, extra = {}) => state.bindings.update(issue, () => ({ v: 1, issue, provider, ...extra }));
  bind(12, "codex");
  bind(34, "codex:gpt-5");
  bind(56, "claude");
  bind(78, "codex", { split: { at: "2026-01-01T00:00:00Z" } });
  const before = JSON.stringify(state.bindings.list());
  const out = ok(cli(root, "profile", "use", "claude-only"));
  assert.match(out, /codex: #12, #34 stay pinned to it \(apm-flow engine handoff --from codex moves them; apm-flow profile drain codex --yes lets it finish them\)/);
  assert.doesNotMatch(out, /#56|#78/);
  assert.equal(JSON.stringify(stateOf(dir).bindings.list()), before, "bindings are unchanged");
  // With --drain only the handoff command is named; a provider the new profile keeps lists nothing.
  ok(cli(root, "profile", "use", "codex-only"));
  const drained = ok(cli(root, "profile", "use", "claude-only", "--drain"));
  assert.match(drained, /codex: #12, #34 stay pinned to it \(apm-flow engine handoff --from codex moves them\)/);
  assert.doesNotMatch(drained, /profile drain codex --yes/);
});

test("cli v2: profile drop-provider removes a provider everywhere in one write, refuses the last one, and prints a restore command", () => {
  const root = repo("dropprovider");
  ok(cli(root, "profile", "new", "mixed", "--from", "repo:claude-only"));
  ok(cli(root, "profile", "use", "mixed"));
  ok(cli(root, "profile", "edit", "mixed", "--changes", JSON.stringify({ "dispatch.provider": "agy", "dispatch.providers": ["agy:gemini", "claude", "codex"], "dispatch.roles.implementer": ["agy:gemini", "claude"], "dispatch.roles.planner": "agy:gemini", "dispatch.roles.verifier": ["agy"], "review.providers": ["agy", "claude"] })));
  const file = path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "dropprovider", "profiles", "mixed.yml");
  const before = fs.readFileSync(file, "utf8");
  const out = ok(cli(root, "profile", "drop-provider", "agy"));
  const cfg = JSON.parse(ok(cli(root, "config", "--json"))).config;
  assert.deepEqual(cfg.dispatch.providers, ["claude", "codex"]);
  assert.equal(cfg.dispatch.provider, "claude");
  assert.deepEqual(cfg.dispatch.roles.implementer, ["claude"]);
  assert.equal(cfg.dispatch.roles.planner, undefined);
  assert.equal(cfg.dispatch.roles.verifier, undefined);
  assert.deepEqual(cfg.review.providers, ["claude"]);
  assert.match(ok(cli(root, "config", "check")), /config ok/);
  assert.match(ok(cli(root, "profile", "drop-provider", "agy")), /not used; nothing to do/);
  // The printed command puts every key back: the profile file is as it was.
  const restore = /restore: apm-flow profile edit mixed --changes '(.*)'/.exec(out)[1];
  ok(cli(root, "profile", "edit", "mixed", "--changes", restore));
  const effective = () => JSON.stringify(JSON.parse(ok(cli(root, "config", "--json"))).config.dispatch);
  assert.deepEqual(JSON.parse(effective()).providers, ["agy:gemini", "claude", "codex"]);
  assert.deepEqual(JSON.parse(effective()).roles.planner, ["agy:gemini"]);
  assert.equal(JSON.parse(effective()).provider, "agy");
  assert.deepEqual(JSON.parse(ok(cli(root, "config", "get", "review.providers", "--json"))), ["agy", "claude"]);
  // The last allowed provider is refused and the file stays as it is.
  ok(cli(root, "profile", "edit", "mixed", "--changes", JSON.stringify({ "dispatch.provider": "claude", "dispatch.providers": ["claude"], "dispatch.roles.implementer": null, "dispatch.roles.planner": null, "dispatch.roles.verifier": null, "review.providers": ["claude"] })));
  const solo = fs.readFileSync(file, "utf8");
  const refused = cli(root, "profile", "drop-provider", "claude");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /only provider left/);
  assert.equal(fs.readFileSync(file, "utf8"), solo);
  assert.notEqual(before, solo);
});

test("cli v2: profile drop-provider refuses a role set by the repository config and a profile without dispatch.providers, and says why", () => {
  const root = repo("dropprovider2");
  ok(cli(root, "profile", "new", "p", "--from", "repo:claude-only"));
  ok(cli(root, "profile", "use", "p"));
  ok(cli(root, "profile", "edit", "p", "--changes", JSON.stringify({ "dispatch.provider": "claude", "dispatch.providers": ["claude", "codex"] })));
  const exampleFile = path.join(root, ".github", "apm.example.yml");
  fs.writeFileSync(exampleFile, fs.readFileSync(exampleFile, "utf8").replace("  roles: {}", "  roles: { reviewer: [codex] }"));
  const file = path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "dropprovider2", "profiles", "p.yml");
  const before = fs.readFileSync(file, "utf8");
  // The reviewer role comes from the repository config: a profile write cannot remove it.
  const inherited = cli(root, "profile", "drop-provider", "codex");
  assert.equal(inherited.status, 1);
  assert.match(inherited.stderr, /dispatch\.roles\.reviewer: set by the repository config[\s\S]*by PR/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  // Without dispatch.providers the replacement for dispatch.provider is not in a list: the refusal says to set it.
  ok(cli(root, "profile", "edit", "p", "--changes", JSON.stringify({ "dispatch.providers": null })));
  const solo = fs.readFileSync(file, "utf8");
  const noList = cli(root, "profile", "drop-provider", "claude");
  assert.equal(noList.status, 1);
  assert.match(noList.stderr, /has no dispatch\.providers[\s\S]*set dispatch\.provider to another provider first/);
  assert.doesNotMatch(noList.stderr, /only provider left/);
  assert.equal(fs.readFileSync(file, "utf8"), solo);
});
