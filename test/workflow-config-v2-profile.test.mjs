import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { BY, HOMES, cli, config, lib, loadConfig, ok, profile, legacyRepo, repo, runtimeGates, stateDirOf, stateOf, storeFor } from "./config-v2-cli-helper.mjs";

// Read from the directory, so a new template is checked at once.
const TEMPLATE_DIR = path.join(PACKAGE_ROOT, "workflow", "templates", "profiles");
const TEMPLATES = fs.readdirSync(TEMPLATE_DIR).filter((f) => f.endsWith(".yml")).map((f) => f.slice(0, -4)).sort();
const PROVIDER_ONLY = TEMPLATES.filter((n) => n.endsWith("-only"));

test("templates: the set is the one that docs name, and balanced is gone", () => {
  assert.deepEqual(TEMPLATES, ["agy-only", "claude-only", "codebuddy-only", "codex-only", "frugal", "muse-only", "opencode-only", "top3"]);
});

test("templates: each one copies, checks clean, sets the run-experience keys, and a <provider>-only one routes nowhere else (#1943)", () => {
  const root = legacyRepo("template-keys");
  for (const name of TEMPLATES) {
    // In the old layout the copy runs without the keys that moved to settings.yml, and the output says so.
    assert.match(ok(profile(root, "new", [name], { from: `repo:${name}` })), /note: the template holds no quota and no providers\.<name>\.tiers[\s\S]*apm-flow profile set /);
    ok(profile(root, "use", [name]));
    const checked = config(root, "check");
    assert.equal(checked.status, 0, `${name}: ${checked.stderr}`);
    assert.doesNotMatch(`${checked.stdout}${checked.stderr}`, /unknown key/i, name);
    const c = loadConfig(root);
    for (const role of ["implementer", "planner", "verifier", "reviewer", "setup"]) assert.ok(Number.isInteger(c.dispatch.capacity[role]), `${name}: capacity.${role}`);
    // quota and the provider tiers are machine settings: a profile template holds neither of them.
    const raw = YAML.parse(fs.readFileSync(path.join(TEMPLATE_DIR, `${name}.yml`), "utf8"));
    assert.equal(raw.quota, undefined, `${name}: quota`);
    for (const p of Object.values(raw.providers ?? {})) assert.equal(p.tiers, undefined, `${name}: tiers`);
    assert.equal(typeof c.dispatch.backlog.quotaPercent, "number", name);
    assert.equal(c.balancer.enabled, true, name);
    assert.ok(c.review.providers.length && c.review.maxReviewers >= 1, name);
    const used = [c.dispatch.provider, ...c.dispatch.providers, ...Object.values(c.dispatch.roles).flat(), ...c.review.providers];
    assert.ok(!used.includes("agy"), `${name}: names the bare agy`);
    if (!PROVIDER_ONLY.includes(name)) continue;
    const base = name.replace(/-only$/, "");
    for (const target of used) assert.equal(target.split(":")[0], base, `${name}: routes to ${target}`);
  }
});

test("cli v2: profile new --from a template copies it once; use, set, diff against the template, override, explain and sources", () => {
  const root = legacyRepo("profiles");
  assert.match(ok(cli(root, "profile", "ls")), /no local profiles[\s\S]*templates[\s\S]*repo:agy-only[\s\S]*repo:top3/);
  const noLocal = cli(root, "profile", "use", "claude-only");
  assert.equal(noLocal.status, 1);
  assert.match(noLocal.stderr, /copy the template first: apm-flow profile new claude-only --from repo:claude-only/);
  assert.match(ok(profile(root, "new", ["claude-only"], { from: "repo:claude-only" })), /wrote .*claude-only\.yml/);
  assert.match(ok(profile(root, "use", ["claude-only"])), /active profile: claude-only/);
  ok(profile(root, "set", ["claude-only", "dispatch.capacity.implementer", "3"]));
  const stale = profile(root, "set", ["claude-only", "dispatch.maxImplementers", "3"]);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /apm-flow migrate/);
  const staleOverride = lib(root, "overrideAdd", "dispatch.maxImplementers", "1", { for: "2h", reason: "x", by: BY });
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
  const diff = ok(profile(root, "diff", ["claude-only", "repo:claude-only"]));
  assert.match(diff, /dispatch\.capacity\.implementer: 3 -> 2/);
  assert.match(diff, /notify: \[\] -> \["say","hi"\]/);
  assert.match(ok(cli(root, "override", "add", "dispatch.capacity.implementer", "1", "--for", "2h", "--reason", "land one at a time")), /override override-\w+: dispatch\.capacity\.implementer = 1 until/);
  assert.equal(loadConfig(root).dispatch.capacity.implementer, 1);
  const explained = ok(config(root, "explain", "dispatch.capacity.implementer"));
  assert.match(explained, /kit\s+5[\s\S]*profile:claude-only\s+3[\s\S]*\* runtime\s+1 .* by alice until .*: land one at a time/);
  assert.match(explained, /layers: kit -> repo -> host -> profile -> runtime/);
  assert.match(ok(config(root, "sources")), /dispatch\.capacity\.implementer\s+1\s+override until/);
  assert.equal(ok(config(root, "get", "dispatch.providers", { json: true })).trim().replace(/\s/g, ""), '["claude"]');
  const id = JSON.parse(ok(lib(root, "runtimeList", { json: true, kind: "override" })))[0].id;
  ok(lib(root, "runtimeRemove", id, { kind: "override", by: BY }));
  assert.equal(loadConfig(root).dispatch.capacity.implementer, 3);
  assert.match(ok(profile(root, "export", ["claude-only"])), /^# Profile template claude-only[\s\S]*implementer: 3/);
  ok(profile(root, "save", ["snapshot"]));
  assert.match(ok(profile(root, "show", ["snapshot"])), /implementer: 3/);
  assert.match(ok(config(root, "check")), /config ok \(profile claude-only/);
  const schema = JSON.parse(ok(config(root, "schema")));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.properties.postMerge, undefined);
  assert.deepEqual(Object.keys(schema.properties.permissions.properties), ["rules", "askTimeout", "askTimeoutFatal", "readable", "trustedDomains", "loopbackPorts", "policies", "repeatedAllows", "repeatedDenials"]);
});

test("cli v2: every template makes a valid profile, and codebuddy-only routes no role to another provider (A8)", () => {
  const root = legacyRepo("recommended");
  for (const name of TEMPLATES) {
    ok(profile(root, "new", [name], { from: `repo:${name}` }));
    ok(profile(root, "use", [name]));
    const c = loadConfig(root);
    assert.equal(c.v2.profile.name, name);
    assert.ok(c.dispatch.providers.length, name);
  }
  ok(profile(root, "use", ["agy-only"]));
  const agyCfg = loadConfig(root);
  const agyRoles = Object.values(agyCfg.dispatch.roles).flat();
  assert.deepEqual([...new Set([agyCfg.dispatch.provider, ...agyCfg.dispatch.providers, ...agyRoles, ...agyCfg.review.providers])].sort(), ["agy:claude-gpt", "agy:gemini"]);
  ok(profile(root, "use", ["codebuddy-only"]));
  const c = loadConfig(root);
  const roles = Object.values(c.dispatch.roles).flat();
  assert.deepEqual([...new Set([c.dispatch.provider, ...c.dispatch.providers, ...roles, ...c.review.providers])], ["codebuddy"]);
  // A role on another provider is refused by the schema's coherence rule before it is written.
  const r = profile(root, "set", ["codebuddy-only", "dispatch.roles.verifier", "[claude]"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not in dispatch\.providers/);
  // Kit templates are available directly without copying them into the repository; a repo template of the same name overrides the kit's.
  assert.equal(fs.existsSync(path.join(root, ".github", "apm", "profiles")), false, "no repo templates directory needed");
  fs.mkdirSync(path.join(root, ".github", "apm", "profiles"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm", "profiles", "frugal.yml"), "dispatch:\n  provider: codex\n  providers: [codex]\n  capacity: {implementer: 1}\n");
  ok(profile(root, "new", ["frugal-override"], { from: "repo:frugal" }));
  ok(profile(root, "use", ["frugal-override"]));
  assert.equal(loadConfig(root).dispatch.provider, "codex");
});

const CODEX_ONLY = JSON.stringify({ "dispatch.provider": "codex", "dispatch.providers": ["codex"], "review.providers": ["codex"] });

test("cli v2: profile use turns off the providers it drops; --drain and profile drain --yes let one finish its remaining work", () => {
  const root = legacyRepo("drain");
  ok(profile(root, "new", ["codex-only"], { from: "repo:codebuddy-only" }));
  ok(profile(root, "edit", ["codex-only"], { changes: CODEX_ONLY }));
  ok(profile(root, "new", ["claude-only"], { from: "repo:claude-only" }));
  ok(profile(root, "use", ["codex-only"]));
  assert.match(ok(profile(root, "use", ["claude-only"])), /codex turned off: its remaining work waits/);
  const store = storeFor(root);
  assert.equal(runtimeGates(store).draining.size, 0, "off by default");
  assert.match(ok(profile(root, "drain", ["codex"])), /codex only finishes its remaining work[\s\S]*--yes to confirm/);
  assert.equal(runtimeGates(storeFor(root)).draining.size, 0, "the first step only says what it would do");
  assert.match(ok(profile(root, "drain", ["codex"], { yes: true })), /codex only finishes its remaining work/);
  assert.deepEqual([...runtimeGates(storeFor(root)).draining], ["codex"]);
  assert.match(ok(profile(root, "drain", ["claude"], { yes: true })), /claude is in the active profile/);
  // Switching to a profile that uses codex again ends its drain; --drain on the way out starts one.
  ok(profile(root, "use", ["codex-only"]));
  assert.equal(runtimeGates(storeFor(root)).draining.size, 0);
  assert.match(ok(profile(root, "use", ["claude-only"], { drain: true })), /codex finishes the remaining work and takes no new work/);
  assert.deepEqual([...runtimeGates(storeFor(root)).draining], ["codex"]);
  assert.match(ok(lib(root, "runtimeList", {})), /codex draining/);
});

test("cli v2: profile use names the issues pinned to a dropped provider, read-only, and only those", () => {
  const root = legacyRepo("pinned");
  ok(profile(root, "new", ["codex-only"], { from: "repo:codebuddy-only" }));
  ok(profile(root, "edit", ["codex-only"], { changes: CODEX_ONLY }));
  ok(profile(root, "new", ["claude-only"], { from: "repo:claude-only" }));
  ok(profile(root, "use", ["codex-only"]));
  // No binding: the output is the one before this change.
  const dir = stateDirOf("acme/pinned");
  const plain = ok(profile(root, "use", ["claude-only"]));
  assert.doesNotMatch(plain, /stay pinned/);
  ok(profile(root, "use", ["codex-only"]));
  const state = stateOf(dir);
  const bind = (issue, provider, extra = {}) => state.bindings.update(issue, () => ({ v: 1, issue, provider, ...extra }));
  bind(12, "codex");
  bind(34, "codex:gpt-5");
  bind(56, "claude");
  bind(78, "codex", { split: { at: "2026-01-01T00:00:00Z" } });
  const before = JSON.stringify(state.bindings.list());
  const out = ok(profile(root, "use", ["claude-only"]));
  assert.match(out, /codex: #12, #34 stay pinned to it \(apm-flow engine handoff --from codex moves them; apm-flow profile drain codex --yes lets it finish them\)/);
  assert.doesNotMatch(out, /#56|#78/);
  assert.equal(JSON.stringify(stateOf(dir).bindings.list()), before, "bindings are unchanged");
  // With --drain only the handoff command is named; a provider the new profile keeps lists nothing.
  ok(profile(root, "use", ["codex-only"]));
  const drained = ok(profile(root, "use", ["claude-only"], { drain: true }));
  assert.match(drained, /codex: #12, #34 stay pinned to it \(apm-flow engine handoff --from codex moves them\)/);
  assert.doesNotMatch(drained, /profile drain codex --yes/);
});

test("cli v2: submit.language is the repository default; a profile and an override replace it and explain names the layer (#2128)", async () => {
  const { languageRule } = await import("../workflow/lib/engine/language-rule.mjs");
  const root = legacyRepo("submit-language");
  // The repository value alone, with a profile that has no submit key: the value stays and nothing warns.
  ok(profile(root, "new", ["plain"], { from: "repo:claude-only" }));
  ok(profile(root, "use", ["plain"]));
  assert.equal(loadConfig(root).submit.language, "en");
  // The repository has the old config file, so W1 shows; nothing warns about submit.language.
  // The warning about the old profile folder names the repository, whose name here holds "submit".
  assert.doesNotMatch(ok(config(root, "check")).split("\n").filter((l) => !/old location of the profiles/.test(l)).join("\n"), /submit|intake/);
  assert.match(ok(config(root, "explain", "submit.language")), /\* repo\s+"en"/);
  // A profile value wins over the repository value, and the role brief states it.
  ok(profile(root, "set", ["plain", "submit.language", "zh-CN"]));
  assert.equal(loadConfig(root).submit.language, "zh-CN");
  assert.match(ok(config(root, "explain", "submit.language")), /repo\s+"en"[\s\S]*\* profile:plain\s+"zh-CN"/);
  assert.match(languageRule(loadConfig(root)), /`submit.language` = `zh-CN`/);
  // A new override of this key is refused: its home is the repository file (P7). One that an older kit recorded still applies.
  assert.match(cli(root, "override", "add", "submit.language", "ja", "--for", "2h", "--reason", "test").stderr, /"submit\.language" is a repository fact; change it in \.github\/apm\.example\.yml by PR/);
  const recorded = storeFor(root);
  fs.mkdirSync(recorded.dir, { recursive: true });
  fs.writeFileSync(recorded.runtimeFile, JSON.stringify({ version: 1, entries: [{ id: "old-1", kind: "override", key: "submit.language", value: "ja", at: new Date().toISOString(), by: BY, until: new Date(Date.now() + 36e5).toISOString() }] }));
  assert.equal(loadConfig(root).submit.language, "ja");
  assert.match(ok(config(root, "explain", "submit.language")), /\* runtime\s+"ja" /);
  assert.match(languageRule(loadConfig(root)), /`submit.language` = `ja`/);
  assert.match(ok(config(root, "get", "submit.language")), /ja/);
  // A value that is not a language tag stays an error in a profile and in an override.
  const bad = profile(root, "set", ["plain", "submit.language", "Chinese"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /submit\.language/);
  assert.equal(lib(root, "overrideAdd", "submit.language", "Chinese", { for: "2h", reason: "x", by: BY }).status, 1);
});

test("machine profiles select and drain each registered repository independently", async () => {
  const { writeRegistry } = await import("../workflow/lib/repos.mjs");
  const root = repo("first");
  const second = repo("second");
  const own = repo("own");
  const old = legacyRepo("old");
  const stores = [root, second, own, old].map(storeFor);
  writeRegistry({ repos: stores.slice(1).map(({ slug, root: path }) => ({ slug, path })) });
  const use = (...args) => cli(root, "profile", "use", ...args);
  for (const name of ["claude-only", "codebuddy-only", "top3"]) {
    ok(profile(root, "new", [name], { from: `repo:${name}` }));
  }
  ok(profile(old, "new", ["local"]));
  ok(use("claude-only", "--repo", "acme/own"));
  assert.equal(stores[0].selection().name, null);
  ok(use("--repo", "acme/own", "--clear"));
  assert.equal(stores[2].selection().name, null);
  ok(use("codebuddy-only", "--repo", "acme/own"));
  ok(use("claude-only"));
  const settings = path.join(HOMES.APM_CONFIG_HOME, "settings.yml");
  const before = fs.readFileSync(settings, "utf8");
  for (const args of [["missing"], ["repo:top3"], ["top3", "--clear"], ["--clear"], ["top3", "--repo", "bad"], ["top3", "--repo", "acme/absent"]]) {
    assert.notEqual(use(...args).status, 0);
    assert.equal(fs.readFileSync(settings, "utf8"), before);
  }
  assert.match(ok(use("local", "--repo", "acme/old")), /apm-flow migrate/);
  assert.equal(fs.readFileSync(settings, "utf8"), before);
  assert.equal(stores[3].active(), "local");
  for (const [i, t] of stores.entries()) {
    const state = stateOf(t.stateDir);
    state.bindings.update(i + 1, () => ({ v: 1, issue: i + 1, provider: "claude" }));
    state.bindings.update(99, () => ({ v: 1, issue: 99, provider: "claude", split: { at: "2026-01-01T00:00:00Z" } }));
  }
  const output = ok(use("codebuddy-only", "--drain"));
  assert.match(output, /acme\/first: claude: #1 .*handoff/);
  assert.match(output, /acme\/second: claude: #2 .*handoff/);
  assert.doesNotMatch(output, /#99|acme\/own|acme\/old|profile drain claude/);
  assert.deepEqual(stores.map((t) => t.runtime({ kind: "drain" }).length), [1, 1, 0, 0]);
  for (const t of stores.slice(0, 2)) {
    const dir = path.join(t.stateDir, "events");
    const events = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").trim().split("\n").map(JSON.parse));
    const change = events.find((e) => e.type === "profile.use" && e.profile === "codebuddy-only");
    assert.equal(change.from, "claude-only");
    assert.equal(change.by, BY);
  }
  const back = ok(use("claude-only"));
  assert.match(back, /acme\/second: active profile/);
  assert.deepEqual(stores.map((t) => t.runtime({ kind: "drain" }).length), [0, 0, 0, 0]);
  const list = JSON.parse(ok(cli(root, "profile", "list", "--json")));
  assert.equal(list.active, "claude-only");
  assert.deepEqual(list.profiles.find((p) => p.default).repos, ["acme/first", "acme/second"]);
  assert.match(ok(profile(root, "ls")), /claude-only \(default\): acme\/first, acme\/second/);
  ok(use("--repo", "acme/own", "--clear"));
  assert.equal(stores[2].selection().name, "claude-only");
  assert.ok(stores.slice(0, 3).every((t) => !fs.existsSync(t.activeFile)));
  const file = stores[0].machineProfileFile("top3");
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /^quota:/m);
  ok(profile(root, "new", ["copy"], { from: "top3" }));
  ok(profile(root, "set", ["copy", "dispatch.capacity.implementer", "3"]));
  ok(profile(root, "unset", ["copy", "dispatch.capacity.implementer"]));
  ok(profile(root, "edit", ["copy"], { changes: '{"dispatch.capacity.implementer":4}' }));
  const copy = stores[0].machineProfileFile("copy");
  fs.writeFileSync(copy, "# shared\n" + fs.readFileSync(copy, "utf8"));
  ok(profile(second, "set", ["copy", "dispatch.capacity.implementer", "4"]));
  const text = fs.readFileSync(copy, "utf8");
  assert.match(text, /^# shared/);
  const bad = profile(root, "edit", ["copy"], { changes: '{"dispatch.capacity.implementer":5,"quota.enabled":true,"labels":[]}' });
  assert.match(bad.stderr, /settings.yml.*settings set/s);
  assert.match(bad.stderr, /config.yml.*PR/s);
  assert.equal(fs.readFileSync(copy, "utf8"), text);
  ok(profile(root, "drop-provider", ["claude", "copy"]));
  ok(profile(root, "save", ["saved"]));
  assert.match(ok(profile(root, "export", ["copy"])), /profiles\/<name>.yml/);
  assert.match(ok(profile(root, "show")), /claude-only.yml/);
  // The template holds only profile keys now, so the machine copy equals it.
  assert.match(ok(profile(root, "diff", ["top3", "repo:top3"])), /no difference/);
});

// The board runs `profile use <name> --repo <its own repository>`. The next config load of that repository resolves the new
// profile (the engine reads it at its next tick), and another registered repository keeps its profile. In the old layout the same
// command writes `active`.
test("profile use --repo <own repository>: the next config load follows, another repository keeps its profile, the old layout writes active (#2244)", async () => {
  const { writeRegistry } = await import("../workflow/lib/repos.mjs");
  const here = repo("board-here");
  const other = repo("board-other");
  const old = legacyRepo("board-old");
  const [hereStore, otherStore, oldStore] = [here, other, old].map(storeFor);
  writeRegistry({ repos: [other, old].map(storeFor).map(({ slug, root }) => ({ slug, path: root })) });
  for (const [name, from] of [["board-a", "claude-only"], ["board-b", "codebuddy-only"]]) ok(profile(here, "new", [name], { from: `repo:${from}` }));
  ok(profile(old, "new", ["local"]));
  ok(profile(old, "new", ["second"]));
  const loaded = (root) => JSON.parse(ok(config(root, "sources", undefined, { json: true }))).profile.name;
  ok(cli(here, "profile", "use", "board-a"));
  assert.deepEqual([loaded(here), loaded(other)], ["board-a", "board-a"]);
  ok(cli(here, "profile", "use", "board-b", "--repo", hereStore.slug));
  assert.deepEqual([loaded(here), loaded(other)], ["board-b", "board-a"]);
  assert.equal(hereStore.selection().selectedBy, `profiles.repos.${hereStore.slug}`);
  assert.equal(otherStore.selection().selectedBy, "profiles.default");
  ok(cli(old, "profile", "use", "local", "--repo", oldStore.slug));
  ok(cli(old, "profile", "use", "second", "--repo", oldStore.slug));
  assert.equal(oldStore.active(), "second");
  assert.equal(loaded(old), "second");
  assert.equal(loaded(here), "board-b");
});

test("profile use from a checkout with its own selection says so, and another repository's commands name its checkout", async () => {
  const { writeRegistry } = await import("../workflow/lib/repos.mjs");
  const root = repo("here");
  const other = repo("there");
  const stores = [root, other].map(storeFor);
  writeRegistry({ repos: [{ slug: stores[1].slug, path: stores[1].root }] });
  ok(profile(root, "new", ["note-claude"], { from: "repo:claude-only" }));
  ok(profile(root, "new", ["note-codebuddy"], { from: "repo:codebuddy-only" }));
  ok(cli(root, "profile", "use", "note-claude"));
  ok(cli(root, "profile", "use", "note-codebuddy", "--repo", "acme/here"));
  stateOf(stores[1].stateDir).bindings.update(7, () => ({ v: 1, issue: 7, provider: "claude" }));
  const out = ok(cli(root, "profile", "use", "note-codebuddy"));
  assert.match(out, /acme\/here keeps its own selection note-codebuddy and does not change; to switch it: apm-flow profile use note-codebuddy --repo acme\/here/);
  assert.match(out, /acme\/there: claude: #7 stay pinned to it \(in the checkout of acme\/there: apm-flow engine handoff --from claude moves them/);
  const own = ok(cli(root, "profile", "use", "note-claude", "--repo", "acme/here"));
  assert.doesNotMatch(own, /keeps its own selection/);
});

test("a machine profile write holds the settings lock, so profile use never checks a profile that is about to change", () => {
  const root = repo("lock-order");
  ok(profile(root, "new", ["shared"], { from: "repo:claude-only" }));
  const lock = path.join(HOMES.APM_CONFIG_HOME, "settings.yml.lock");
  const store = storeFor(root);
  const seen = [];
  const check = store.checkMachineProfile.bind(store);
  store.checkMachineProfile = (...args) => {
    seen.push(fs.existsSync(lock));
    return check(...args);
  };
  store.editMachineProfile("shared", { "dispatch.capacity.implementer": 2 }, { by: BY });
  store.writeMachineProfile("shared", fs.readFileSync(store.machineProfileFile("shared"), "utf8"), { by: BY, replace: true, event: "profile.save" });
  assert.deepEqual(seen, [true, true]);
});

test("a machine profile edit removes a retired key with null and refuses a value (#2378)", () => {
  const root = repo("retired-profile");
  ok(profile(root, "new", ["old"], { from: "repo:claude-only" }));
  const store = storeFor(root);
  const file = store.machineProfileFile("old");
  fs.writeFileSync(file, `${fs.readFileSync(file, "utf8")}engine:\n  hostLoad:\n    testRunner: container\n`);
  assert.throws(() => store.editMachineProfile("old", { "engine.hostLoad.testRunner": "host" }, { by: BY }), /engine\.hostLoad\.testRunner: removed/);
  store.editMachineProfile("old", { "engine.hostLoad.testRunner": null }, { by: BY });
  assert.doesNotMatch(fs.readFileSync(file, "utf8"), /engine|testRunner/);
});
