// The apply of the step `layout` (section P7, step 11, of workflow/spec/config.md) and its wiring into `apm-flow migrate`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { migrate, parseLayoutAnswers } from "../workflow/lib/config/commands.mjs";
import { applyLayout } from "../workflow/lib/config/migrate-layout-apply.mjs";
import { planLayout } from "../workflow/lib/config/migrate-layout.mjs";
import { machineProfilesDir, preferencesPath, settingsPath, stateDirOf } from "../workflow/lib/config/paths.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { clearResolvedConfig, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { writeRegistry } from "../workflow/lib/repos.mjs";

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const BASE = "maintainers: [alice]\nlabels: []\n";
const NOW = Date.parse("2026-12-28T08:00:00Z");

// One config home for every repository of a test, as on a machine.
function world() {
  const env = { APM_CONFIG_HOME: tmp("apm-la-home-"), XDG_STATE_HOME: tmp("apm-la-state-"), HOME: "/nonexistent" };
  const stores = [];
  const register = () => writeRegistry({ repos: stores.map((s) => ({ slug: s.slug, path: s.root })) }, { env });
  return {
    env,
    stores,
    legacy(slug, { file = BASE, profiles = {}, active = Object.keys(profiles)[0] ?? "" } = {}) {
      const root = tmp("apm-la-repo-");
      fs.mkdirSync(path.join(root, ".github"), { recursive: true });
      fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), file);
      const store = new ConfigStore({ root, slug, env, now: () => NOW });
      fs.mkdirSync(store.profilesDir, { recursive: true });
      for (const [name, text] of Object.entries(profiles)) fs.writeFileSync(path.join(store.profilesDir, `${name}.yml`), text);
      fs.writeFileSync(store.activeFile, active);
      stores.push(store);
      register();
      return store;
    },
    migrated(slug) {
      const root = tmp("apm-la-repo-");
      fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
      fs.writeFileSync(path.join(root, ".github", "apm", "config.yml"), BASE);
      const store = new ConfigStore({ root, slug, env, now: () => NOW });
      stores.push(store);
      register();
      return store;
    },
    settings: (text) => fs.writeFileSync(settingsPath(env), text),
    profile(name, text) {
      fs.mkdirSync(machineProfilesDir(env), { recursive: true });
      fs.writeFileSync(path.join(machineProfilesDir(env), `${name}.yml`), text);
    },
  };
}

// Every file under the folders, with its content: a run that writes nothing leaves this equal.
function snapshot(...dirs) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      if (f.name.endsWith(".lock") || f.name === "events") continue;
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else out[p] = fs.readFileSync(p, "utf8");
    }
  };
  dirs.forEach(walk);
  return out;
}
const snap = (w) => snapshot(w.env.APM_CONFIG_HOME, ...w.stores.map((s) => s.root));
const apply = (w, store, opts = {}) => {
  clearResolvedConfig();
  return applyLayout(store, { now: () => NOW, by: "alice", ...opts });
};
const stopAt = (name, repo) => (stage, detail) => {
  if (stage === name && (!repo || detail?.repo === repo)) throw new Error(`injected failure at ${stage}`);
};
const load = (s) => {
  clearResolvedConfig();
  return resolveConfig(s, { runtime: false });
};
const PROF = "dispatch:\n  capacity:\n    implementer: 3\n";

// Two repositories of the old layout that agree on every setting, with rules, preferences and a repository file that
// holds keys of other homes (and a comment).
function twoRepos() {
  const w = world();
  const file = `# the repository file\n${BASE}identity: human\nnotify: [echo]\ndocSkills:\n  en: asd-ste100\n`;
  const x = w.legacy("acme/x", { file, profiles: { top3: `${PROF}permissions:\n  rules:\n    implementer:\n      - match: "npm test"\n        decision: allow\n`, spare: "" }, active: "top3" });
  const y = w.legacy("acme/y", { file, profiles: { top3: PROF }, active: "top3" });
  fs.writeFileSync(preferencesPath(w.env), JSON.stringify({ language: "zh-CN" }));
  return { w, x, y };
}

test("AC-1: parseLayoutAnswers builds the answers and refuses a wrong syntax", () => {
  assert.deepEqual(parseLayoutAnswers({ pick: ["identity=kit", "report.language=acme/x:top3"], perRepo: ["schedule"], rename: ["acme/x:top3=top3-x"], default: "top3" }), {
    pick: { identity: "kit", "report.language": "acme/x:top3" },
    perRepo: ["schedule"],
    rename: [{ repo: "acme/x", name: "top3", to: "top3-x" }],
    default: "top3",
  });
  assert.deepEqual(parseLayoutAnswers(), { pick: {}, perRepo: [], rename: [] });
  for (const bad of [{ pick: ["identity"] }, { pick: ["=kit"] }, { pick: ["identity="] }, { rename: ["top3=x"] }, { rename: ["acme/x:top3="] }, { default: "" }]) assert.throws(() => parseLayoutAnswers(bad), (e) => e.usage === true, JSON.stringify(bad));
});

test("AC-1: a dry run prints the plan, --json has layout, the answers reach the planner and no file changes", () => {
  const w = world();
  w.legacy("acme/x", { file: `${BASE}engine:\n  intervalSeconds: 45\n`, profiles: { top3: PROF }, active: "top3" });
  const y = w.legacy("acme/y", { profiles: { top3: PROF }, active: "top3" });
  fs.writeFileSync(preferencesPath(w.env), JSON.stringify({ language: "en" }));
  const before = snap(w);
  const run = (answers, json = false) => {
    clearResolvedConfig();
    return migrate(y, { ghFor: () => null, answers, json, stateDir: tmp("apm-la-st-") });
  };
  const text = run({}).out;
  assert.match(text, /conflicts:\n {2}setting engine\.intervalSeconds/);
  assert.match(text, /not ready/);
  const picked = run({ pick: { "engine.intervalSeconds": "kit" } }, true).json;
  assert.equal(picked.layout.conflicts.length, 0);
  assert.equal(picked.layout.settings.target.report?.timeZone, undefined);
  assert.equal(picked.layout.settings.target.engine.intervalSeconds, 30, "an explicit default stays");
  assert.deepEqual(snap(w), before, "a dry run writes nothing");
});

test("AC-2: --apply with an open conflict or an error writes no file of the step and lists each one", () => {
  const w = world();
  w.legacy("acme/x", { file: `${BASE}engine:\n  intervalSeconds: 45\n`, profiles: { top3: PROF }, active: "top3" });
  const y = w.legacy("acme/y", { profiles: { top3: PROF }, active: "top3" });
  const before = snap(w);
  const r = apply(w, y);
  assert.equal(r.status, "refused");
  assert.equal(r.plan.conflicts[0].key, "engine.intervalSeconds");
  assert.deepEqual(snap(w), before);
  const bad = apply(w, y, { answers: { pick: { "engine.intervalSeconds": "kit" }, default: "nosuch" } });
  assert.equal(bad.status, "refused");
  assert.match(bad.plan.errors.join("\n"), /--default nosuch/);
  assert.deepEqual(snap(w), before);
  // The wiring exits 1 with the same lists, and the earlier steps keep their rule.
  assert.throws(() => migrate(y, { apply: true, ghFor: () => null, stateDir: tmp("apm-la-st-"), answers: {} }), /conflict setting engine\.intervalSeconds[\s\S]*acme\/x/);
  assert.deepEqual(snap(w), before);
});

test("AC-3: --apply backs up, writes, switches each repository and moves preferences.json last", () => {
  const { w, x, y } = twoRepos();
  const oldProfiles = fs.readFileSync(path.join(x.profilesDir, "top3.yml"), "utf8");
  const r = apply(w, y, { gh: null });
  assert.equal(r.status, "applied", JSON.stringify([r.plan.conflicts, r.plan.errors]));
  assert.deepEqual(r.switched, ["acme/x", "acme/y"]);
  // The new files.
  assert.deepEqual(YAML.parse(fs.readFileSync(settingsPath(w.env), "utf8")), { identity: "human", report: { language: "zh-CN" }, notify: ["echo"], profiles: { default: "top3" } });
  assert.deepEqual(YAML.parse(fs.readFileSync(path.join(machineProfilesDir(w.env), "top3.yml"), "utf8")), { dispatch: { capacity: { implementer: 3 } } });
  assert.ok(fs.existsSync(path.join(machineProfilesDir(w.env), "spare.yml")));
  assert.deepEqual(YAML.parse(fs.readFileSync(x.permissionsFile, "utf8")).rules.implementer, [{ match: "npm test", decision: "allow" }]);
  assert.ok(!fs.existsSync(y.permissionsFile), "a repository with no rules gets no file");
  // The switch and the backup.
  for (const s of [x, y]) {
    assert.ok(!fs.existsSync(s.activeFile) && !fs.existsSync(s.profilesDir));
    assert.equal(s.layout(), "machine");
  }
  const bx = path.join(x.dir, "backup", r.backup.stamp);
  assert.equal(fs.readFileSync(path.join(bx, "active"), "utf8"), "top3");
  assert.equal(fs.readFileSync(path.join(bx, "profiles", "top3.yml"), "utf8"), oldProfiles);
  assert.ok(fs.existsSync(path.join(bx, "profiles", "spare.yml")));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.backup.home, "preferences.json"), "utf8")), { language: "zh-CN" });
  assert.ok(!fs.existsSync(preferencesPath(w.env)));
  assert.throws(() => load(x), /old config location/);
  assert.equal(apply(w, x).status, "applied");
  for (const s of [x, y]) {
    const cfg = load(s);
    assert.deepEqual(cfg.errors, []);
    assert.equal(cfg.config.dispatch.capacity.implementer, 3);
    assert.equal(cfg.config.report.language, "zh-CN");
  }
  assert.equal(load(x).config.permissions.rules.implementer[0].match, "npm test");
});

test("AC-3: the step replaces the old files only after it checked that every repository loads", () => {
  const w = world();
  // Y is already migrated and follows profiles.default. --default bad would give it a profile that does not hold together.
  w.legacy("acme/x", { profiles: { top3: PROF, bad: "dispatch:\n  providers: [codex]\n  roles:\n    planner: [claude]\n" }, active: "top3" });
  const y = w.migrated("acme/y");
  w.settings("profiles:\n  default: top3\n");
  w.profile("top3", PROF);
  const before = snap(w);
  assert.deepEqual(load(y).errors, []);
  assert.throws(() => apply(w, y, { answers: { default: "bad" } }), /nothing was written[\s\S]*acme\/y/);
  assert.deepEqual(snap(w), before);
});

test("AC-4: a failure before the writes, after the writes and between two switches leaves a complete config, and a retry finishes", () => {
  for (const [name, at, repo] of [["before the writes", "write"], ["after the writes", "reload"], ["before the first switch", "switch", "acme/x"], ["between two switches", "switch", "acme/y"], ["before preferences.json", "preferences"], ["before the rename", "rename"]]) {
    const { w, x, y } = twoRepos();
    assert.throws(() => apply(w, y, { stage: stopAt(at, repo) }), /injected failure/, name);
    for (const s of [x, y]) {
      assert.throws(() => load(s), /old config location/);
    }
    const retry = apply(w, y);
    assert.equal(retry.status, "applied", name);
    apply(w, x);
    for (const s of [x, y]) {
      assert.equal(s.layout(), "machine", name);
      assert.ok(!fs.existsSync(s.profilesDir), name);
      assert.deepEqual(load(s).errors, [], name);
    }
    assert.ok(!fs.existsSync(preferencesPath(w.env)), name);
    assert.equal(apply(w, y).status, "nothing", name);
  }
});

test("AC-4: a run that stopped between the move of `active` and of profiles/ moves the folder on the next run", () => {
  const { w, x, y } = twoRepos();
  // Simulate the stop: `active` is in the backup, the profiles folder is still there.
  const r = apply(w, y);
  assert.equal(r.status, "applied");
  const left = path.join(x.dir, "backup", r.backup.stamp, "profiles");
  fs.renameSync(left, x.profilesDir);
  assert.equal(apply(w, y).status, "applied", "the leftover folder is work");
  assert.ok(!fs.existsSync(x.profilesDir));
  assert.ok(fs.existsSync(left));
  assert.equal(apply(w, y).status, "nothing");
});

test("AC-3: an existing settings.yml keeps its comments and its other keys, and a file with the planned content is not written", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { top3: PROF }, active: "top3" });
  w.settings("# my machine\nreport: {timeZone: Asia/Shanghai}\nquota:\n  enabled: false # off for now\n");
  const r = apply(w, x);
  assert.equal(r.status, "applied");
  const text = fs.readFileSync(settingsPath(w.env), "utf8");
  assert.equal(YAML.parse(text).report.timeZone, "Asia/Shanghai");
  assert.match(text, /^# my machine/);
  assert.match(text, /enabled: false # off for now/);
  assert.equal(YAML.parse(text).profiles.default, "top3");
  assert.ok(fs.existsSync(path.join(r.backup.home, "settings.yml")), "the old settings.yml is in the backup");
  // A repository with the rules that the plan gives is not written again.
  assert.equal(x.writeLocalRules({ implementer: [{ match: "a", decision: "allow" }] }, { by: "alice" }), true);
  assert.equal(x.writeLocalRules({ implementer: [{ match: "a", decision: "allow" }] }, { by: "alice" }), false);
});

test("AC-5: after a full run a second run writes no file and reports nothing to do", () => {
  const { w, y } = twoRepos();
  assert.equal(apply(w, y).status, "applied");
  const before = snap(w);
  const r = apply(w, y);
  assert.equal(r.status, "nothing");
  assert.deepEqual(snap(w), before);
  clearResolvedConfig();
  assert.equal(migrate(y, { apply: true, ghFor: () => null, stateDir: tmp("apm-la-st-") }).out.includes("layout: nothing to do"), true);
  assert.deepEqual(snap(w), before);
});

test("AC-5: in a primary checkout with a recorded commit that has the old path, a second run is nothing to do", () => {
  const w = world();
  const x = w.legacy("acme/x", { file: `${BASE}identity: human\n`, profiles: { top3: PROF }, active: "top3" });
  const git = (...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd: x.root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/x.git");
  git("add", "-A");
  git("commit", "-qm", "c");
  // The recorded commit keeps the old path until the rename PR merges.
  writeRepoBase(stateDirOf("acme/x", w.env), { branch: "main", sha: git("rev-parse", "HEAD") });
  let clock = NOW;
  const run = (opts) => {
    clearResolvedConfig();
    return migrate(x, { ghFor: () => null, stateDir: stateDirOf("acme/x", w.env), by: "alice", now: () => (clock += 60_000), ...opts });
  };
  assert.throws(() => load(x), /old config location/);
  const first = run({ apply: true });
  assert.match(first.out, /layout: wrote/);
  assert.ok(fs.existsSync(path.join(x.root, ".github", "apm", "config.yml")), "the first apply renamed the file");
  assert.ok(!fs.existsSync(path.join(x.root, ".github", "apm.example.yml")));
  assert.throws(() => load(x), { code: "REPO_BASE_INVALID" });
  git("add", "-A");
  git("commit", "-qm", "rename");
  writeRepoBase(stateDirOf("acme/x", w.env), { branch: "main", sha: git("rev-parse", "HEAD") });
  assert.deepEqual(load(x).errors, []);
  // Every backup folder (of the config home and of each repository folder) is a file path in the snapshot.
  const backups = () => Object.keys(snap(w)).filter((p) => p.includes(`${path.sep}backup${path.sep}`)).sort();
  const before = backups();
  assert.ok(before.length > 0, "the first apply made a backup");
  assert.ok(run({}).out.includes("layout: nothing to do"), "the dry run");
  assert.doesNotMatch(run({}).out, /rename \.github/);
  assert.ok(run({ apply: true }).out.includes("layout: nothing to do"), "the second apply");
  assert.deepEqual(backups(), before, "no new backup");
  // The step itself, with a later clock, makes no backup either.
  assert.equal(applyLayout(x, { now: () => clock + 3_600_000, by: "alice" }).status, "nothing");
  assert.deepEqual(backups(), before);
});

test("AC-3 (#2393): after the apply only the App repository reads identity: app; a scratch folder reads human", async () => {
  const { identitySettings } = await import("../workflow/lib/config.mjs");
  const w = world();
  const x = w.legacy("acme/x", { profiles: { top3: `${PROF}identity: app\nappSlug: x-bot\n` }, active: "top3" });
  w.legacy("acme/y", { profiles: { top3: PROF }, active: "top3" });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  git(x.root, "init", "-q", "-b", "main");
  git(x.root, "remote", "add", "origin", "https://github.com/acme/x.git");
  const r = apply(w, x, { gh: null });
  assert.equal(r.status, "applied", JSON.stringify([r.plan.conflicts, r.plan.errors]));
  const top = YAML.parse(fs.readFileSync(settingsPath(w.env), "utf8"));
  assert.equal(top.identity, undefined);
  assert.deepEqual(top.repos, { "acme/x": { identity: "app", appSlug: "x-bot" } });
  clearResolvedConfig();
  assert.equal(identitySettings(x.root, w.env).identity, "app");
  const scratch = tmp("apm-la-scratch-");
  git(scratch, "init", "-q");
  clearResolvedConfig();
  assert.equal(identitySettings(scratch, w.env).identity, "human");
});

test("AC-5: when both paths exist, the old file is a note and the rename is not planned", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { top3: PROF }, active: "top3" });
  fs.mkdirSync(path.join(x.root, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(x.root, ".github", "apm", "config.yml"), BASE);
  const plan = planLayout(x);
  assert.equal(plan.checkout.rename, null);
  assert.match(plan.checkout.notes.join("\n"), /apm\.example\.yml is ignored, because \.github\/apm\/config\.yml exists/);
});

test("AC-6: the rename changes only the working tree of the current checkout, after every switch", () => {
  const { w, x, y } = twoRepos();
  const xFile = path.join(x.root, ".github", "apm.example.yml");
  const xBefore = fs.readFileSync(xFile, "utf8");
  const order = [];
  const r = apply(w, y, { stage: (s, d) => order.push(s === "switch" ? `switch ${d.repo}` : s) });
  assert.deepEqual(order.filter((s) => !["preflight", "backup", "write", "settings", "reload"].includes(s)), ["switch acme/x", "switch acme/y", "preferences", "rename"]);
  assert.deepEqual(r.renamed.removed.sort(), ["identity", "notify"].sort());
  const yFile = path.join(y.root, ".github", "apm", "config.yml");
  assert.ok(!fs.existsSync(path.join(y.root, ".github", "apm.example.yml")));
  const text = fs.readFileSync(yFile, "utf8");
  assert.deepEqual(YAML.parse(text), { maintainers: ["alice"], labels: [], docSkills: { en: "asd-ste100" } });
  // Another registered repository keeps its file; the plan listed its keys for the rollout.
  assert.equal(fs.readFileSync(xFile, "utf8"), xBefore);
  assert.ok(!fs.existsSync(path.join(x.root, ".github", "apm", "config.yml")));
  // The rename keeps comments and the keys whose home is the repository file.
  const w2 = world();
  const z = w2.legacy("acme/z", { file: `# top\n${BASE}docSkills:\n  en: asd-ste100 # the skill\nidentity: human\n`, profiles: { top3: PROF }, active: "top3" });
  apply(w2, z);
  const zText = fs.readFileSync(path.join(z.root, ".github", "apm", "config.yml"), "utf8");
  assert.match(zText, /^# top/);
  assert.match(zText, /asd-ste100 # the skill/);
  assert.doesNotMatch(zText, /identity/);
});

test("AC-7: the v1 import and the layout step run in one --apply", () => {
  const EXAMPLE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
  const w = world();
  const root = tmp("apm-la-v1-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), EXAMPLE);
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  provider: claude\nreport:\n  language: zh-CN\n");
  const store = new ConfigStore({ root, slug: "acme/v1", env: w.env, now: () => NOW });
  w.stores.push(store);
  writeRegistry({ repos: [{ slug: store.slug, path: root }] }, { env: w.env });
  clearResolvedConfig();
  const r = migrate(store, { apply: true, ghFor: () => null, stateDir: tmp("apm-la-st-"), by: "alice" });
  assert.match(r.out, /layout: wrote/);
  assert.equal(store.layout(), "machine");
  assert.ok(fs.existsSync(path.join(machineProfilesDir(w.env), "default.yml")), "the v1 profile became a machine profile");
  assert.equal(YAML.parse(fs.readFileSync(settingsPath(w.env), "utf8")).profiles.default, "default");
  assert.deepEqual(load(store).errors, []);
  assert.equal(load(store).config.dispatch.provider, "claude");
});

// --- review findings

test("review 1: GitHub is read before the settings lock, and a GitHub failure is a note, not an error", () => {
  const { w, y } = twoRepos();
  const lock = path.join(w.env.APM_CONFIG_HOME, "settings.yml.lock");
  let locked = null;
  const r = apply(w, y, { gh: { openPrs: () => ((locked = fs.existsSync(lock)), []) } });
  assert.equal(r.status, "applied");
  assert.equal(locked, false, "no GitHub call under the lock");
  const off = twoRepos();
  const failed = apply(off.w, off.y, { gh: { openPrs: () => { throw new Error("gh: no network"); } } });
  assert.equal(failed.status, "applied");
  assert.match(failed.plan.checkout.notes.join("\n"), /GitHub did not answer \(gh: no network\)/);
});

test("review 2: a profile that changed after the plan is not switched, and a retry takes the change", () => {
  const { w, x, y } = twoRepos();
  const change = (stage) => {
    if (stage === "reload") {
      const file = path.join(x.profilesDir, "top3.yml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('decision: allow\n', 'decision: allow\n      - match: "npm run lint"\n        decision: allow\n'));
    }
  };
  assert.throws(() => apply(w, y, { stage: change }), /acme\/x: its profiles or its active file changed while the step ran/);
  assert.equal(x.layout(), "legacy");
  assert.equal(y.layout(), "legacy", "no repository switched");
  assert.throws(() => load(x), /old config location/);
  assert.equal(apply(w, y).status, "applied");
  apply(w, x);
  assert.equal(load(x).config.permissions.rules.implementer.length, 2, "the retry has the change");
});

test("review 3: the machine profiles are written before settings.yml, so a stop between them keeps every selection", () => {
  const w = world();
  w.legacy("acme/x", { profiles: { fresh: PROF }, active: "fresh" });
  const y = w.migrated("acme/y");
  w.settings("profiles:\n  default: top3\n");
  w.profile("top3", PROF);
  assert.throws(() => apply(w, y, { answers: { default: "fresh" }, stage: stopAt("settings") }), /injected failure at settings/);
  assert.ok(fs.existsSync(path.join(machineProfilesDir(w.env), "fresh.yml")), "the profile is written");
  assert.match(fs.readFileSync(settingsPath(w.env), "utf8"), /default: top3/, "settings.yml is not changed");
  assert.deepEqual(load(y).errors, [], "the migrated repository still loads");
  assert.equal(apply(w, y, { answers: { default: "fresh" } }).status, "applied");
  assert.equal(YAML.parse(fs.readFileSync(settingsPath(w.env), "utf8")).profiles.default, "fresh");
});

test("review 4: a machine profile that does not parse is a plan error, so nothing is written", () => {
  const w = world();
  const x = w.legacy("acme/x", { profiles: { top3: PROF }, active: "top3" });
  w.profile("broken", "dispatch: [unclosed\n");
  const before = snap(w);
  const r = apply(w, x);
  assert.equal(r.status, "refused");
  assert.match(r.plan.errors.join("\n"), /profiles[\\/]broken\.yml: not a valid YAML mapping/);
  assert.deepEqual(snap(w), before);
});

test("review 5: a second checkout with a v1 file imports it on a machine that was converted; a converted repository does not import again", () => {
  const EXAMPLE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
  const w = world();
  const a = w.legacy("acme/a", { profiles: { top3: PROF }, active: "top3" });
  assert.equal(apply(w, a).status, "applied");
  const root = tmp("apm-la-v1b-");
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), EXAMPLE);
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  provider: claude\n");
  const b = new ConfigStore({ root, slug: "acme/b", env: w.env, now: () => NOW });
  w.stores.push(b);
  writeRegistry({ repos: w.stores.map((s) => ({ slug: s.slug, path: s.root })) }, { env: w.env });
  assert.ok(b.selection().name, "profiles.default selects a profile for it");
  clearResolvedConfig();
  const dry = migrate(b, { ghFor: () => null, stateDir: tmp("apm-la-st-") });
  assert.match(dry.out, /would write local profile default/);
  assert.match(migrate(b, { apply: true, ghFor: () => null, stateDir: tmp("apm-la-st-"), by: "alice" }).out, /wrote local profile default/);
  // After the import and the conversion, the v1 file that stays does not import again.
  clearResolvedConfig();
  assert.doesNotMatch(migrate(b, { apply: true, ghFor: () => null, stateDir: tmp("apm-la-st-"), by: "alice" }).out, /profile default/);
});

test("review 6: a plan that throws is in the --json output too", () => {
  const w = world();
  const y = w.legacy("acme/y", { profiles: { top3: PROF }, active: "top3" });
  y.repositories = () => {
    throw new Error("registry is unreadable");
  };
  const r = migrate(y, { ghFor: () => null, json: true, stateDir: tmp("apm-la-st-") });
  assert.equal(r.json.layout, null);
  assert.equal(r.json.layoutError, "registry is unreadable");
  assert.match(migrate(y, { ghFor: () => null, stateDir: tmp("apm-la-st-") }).out, /layout: registry is unreadable/);
});

test("review 7: a repeated --default or a second --pick for one key is refused", () => {
  assert.throws(() => parseLayoutAnswers({ default: ["a", "b"] }), (e) => e.usage === true && /--default/.test(e.message));
  assert.throws(() => parseLayoutAnswers({ pick: ["identity=kit", "identity=acme/x:top3"] }), (e) => e.usage === true && /--pick identity/.test(e.message));
  assert.equal(parseLayoutAnswers({ default: ["a"] }).default, "a");
  assert.deepEqual(parseLayoutAnswers({ pick: ["a=kit", "b=kit"] }).pick, { a: "kit", b: "kit" });
});
