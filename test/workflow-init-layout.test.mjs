// The kit templates hold only the keys of their home file, and `apm-flow init` and `apm-flow setup` write the new layout: .github/apm/config.yml, settings.yml and a machine profile that settings.yml selects. Every file
// that exists stays as it is, and a repository in the old layout (it has an `active` file) keeps its old behavior.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { validateHomeFile } from "../shared/config-schema.mjs";
import { loadKit } from "../workflow/lib/cli-kit.mjs";
import { loadConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { repoSlug } from "../workflow/lib/state.mjs";

const TEMPLATES = path.join(PACKAGE_ROOT, "workflow", "templates");
const BIN = path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs");
const REPO_FILE = path.join(".github", "apm", "config.yml");
const OLD_FILE = path.join(".github", "apm.example.yml");
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const read = (...parts) => fs.readFileSync(path.join(...parts), "utf8");

// A machine: its own config home and state home, so no test sees another test's files.
const machine = () => {
  const base = tmp("apm-init-layout-");
  const env = { ...process.env, APM_CONFIG_HOME: path.join(base, "home"), XDG_STATE_HOME: path.join(base, "state") };
  return { base, env, home: env.APM_CONFIG_HOME, settings: path.join(env.APM_CONFIG_HOME, "settings.yml"), profile: (name) => path.join(env.APM_CONFIG_HOME, "profiles", `${name}.yml`) };
};
const repo = (slug = "acme/gadgets") => {
  const dir = tmp("apm-init-repo-");
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["remote", "add", "origin", `https://github.com/${slug}.git`], { cwd: dir });
  return dir;
};
const init = (m, cwd, ...args) => spawnSync(process.execPath, [BIN, "init", "--maintainer", "alice", ...args], { cwd, env: m.env, encoding: "utf8" });
const store = (m, root) => new ConfigStore({ root, slug: repoSlug(root), env: m.env });
const cleanup = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
// An old-layout repository: the example file and an active local profile.
const oldLayout = (m, root, profileText = "dispatch:\n  provider: codex\n") => {
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  fs.writeFileSync(path.join(root, OLD_FILE), read(TEMPLATES, "apm.example.yml").replace("[octocat]", "[alice]"));
  const s = store(m, root);
  s.writeProfileText("default", profileText, { by: "test", replace: true });
  s.use("default", "test");
  return s;
};

test("templates: each one passes validateHomeFile for its home file (#2245 AC-1)", () => {
  const check = (file, home) => {
    const result = validateHomeFile(YAML.parse(read(TEMPLATES, file)) ?? {}, { home, label: file });
    assert.deepEqual(result.errors, [], file);
  };
  check("apm.example.yml", "repo");
  check("settings.yml", "settings");
  check("apm.personal.yml", "profile");
  for (const f of fs.readdirSync(path.join(TEMPLATES, "profiles"))) check(path.join("profiles", f), "profile");
});

test("init on a fresh machine and a fresh repository writes the new layout and no active file (#2245 AC-2)", () => {
  const m = machine();
  const root = repo();
  try {
    const r = init(m, root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(root, REPO_FILE), /maintainers: \[alice\]/);
    assert.ok(!fs.existsSync(path.join(root, OLD_FILE)), "no second repository file");
    assert.equal(YAML.parse(read(m.settings)).profiles.default, "default");
    assert.ok(fs.existsSync(m.profile("default")));
    const s = store(m, root);
    assert.ok(!fs.existsSync(s.activeFile), "no active file");
    assert.ok(!fs.existsSync(s.profilesDir), "no old repository profile folder");
    assert.deepEqual([s.layout(), s.selection().name], ["machine", "default"]);
    assert.deepEqual(resolveConfig(s, { runtime: false }).errors, []);
    assert.equal(loadConfig(root, { env: m.env }).maintainers[0], "alice");
    // The output names each file that init wrote.
    assert.ok(r.stdout.includes(`wrote ${REPO_FILE}`) && r.stdout.includes(`wrote ${m.settings}`) && r.stdout.includes(m.profile("default")), r.stdout);
    // A second run keeps all of them.
    const again = init(m, root);
    assert.equal(again.status, 0, again.stderr);
    assert.ok(again.stdout.includes(`${REPO_FILE} exists, kept`) && again.stdout.includes(`${m.settings} exists, kept`) && again.stdout.includes(`${m.profile("default")} exists, kept`), again.stdout);
  } finally {
    cleanup(m.base, root);
  }
});

test("init keeps the old repository file and writes no second one (#2245 AC-3)", () => {
  const m = machine();
  const root = repo();
  try {
    fs.mkdirSync(path.join(root, ".github"), { recursive: true });
    const mine = `# mine\n${read(TEMPLATES, "apm.example.yml").replace("[octocat]", "[bob]")}`;
    fs.writeFileSync(path.join(root, OLD_FILE), mine);
    const r = init(m, root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(root, OLD_FILE), mine);
    assert.ok(!fs.existsSync(path.join(root, REPO_FILE)));
    assert.match(r.stdout, /\.github\/apm\.example\.yml exists, kept/);
    // --force replaces only the file that exists.
    assert.equal(init(m, root, "--force").status, 0);
    assert.match(read(root, OLD_FILE), /maintainers: \[alice\]/);
    assert.ok(!fs.existsSync(path.join(root, REPO_FILE)));
  } finally {
    cleanup(m.base, root);
  }
});

test("init never changes an existing settings.yml, machine profile or selection (#2245 AC-3)", () => {
  const m = machine();
  const root = repo();
  try {
    fs.mkdirSync(path.dirname(m.profile("default")), { recursive: true });
    const settings = "# my settings\nreport:\n  language: ja  # mine\nprofiles:\n  default: default  # keep\n";
    const profile = "# my profile\ndispatch:\n  provider: claude\n";
    fs.writeFileSync(m.settings, settings);
    fs.writeFileSync(m.profile("default"), profile);
    const r = init(m, root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(m.settings), settings);
    assert.equal(read(m.profile("default")), profile);
    assert.match(r.stdout, /profile default is selected for acme\/gadgets, kept/);
  } finally {
    cleanup(m.base, root);
  }
});

test("init adds only the missing pieces: another selection stays, comments stay (#2245 AC-3)", () => {
  const m = machine();
  const root = repo();
  try {
    fs.mkdirSync(m.home, { recursive: true });
    // A settings.yml that selects another profile: init writes the profile default, and changes no selection.
    const settings = "# my settings\nprofiles:\n  default: work  # keep\n";
    fs.writeFileSync(m.settings, settings);
    fs.mkdirSync(path.dirname(m.profile("work")), { recursive: true });
    fs.writeFileSync(m.profile("work"), "dispatch:\n  provider: claude\n");
    assert.equal(init(m, root).status, 0);
    assert.equal(read(m.settings), settings);
    assert.ok(fs.existsSync(m.profile("default")));
    // A settings.yml with comments and no selection: the selection is added and the comments stay.
    const root2 = repo("acme/other");
    const m2 = machine();
    try {
      fs.mkdirSync(m2.home, { recursive: true });
      fs.writeFileSync(m2.settings, "# my settings\nreport:\n  language: ja  # mine\n");
      assert.equal(init(m2, root2).status, 0);
      const text = read(m2.settings);
      assert.match(text, /^# my settings\nreport:\n {2}language: ja {1,2}# mine\n/);
      assert.equal(YAML.parse(text).profiles.default, "default");
    } finally {
      cleanup(m2.base, root2);
    }
  } finally {
    cleanup(m.base, root);
  }
});

test("init keeps a per-repository selection and leaves profiles.default unwritten", () => {
  const m = machine();
  const root = repo();
  try {
    fs.mkdirSync(path.dirname(m.profile("work")), { recursive: true });
    fs.writeFileSync(m.profile("work"), "dispatch:\n  provider: claude\n");
    const settings = "profiles:\n  repos:\n    acme/gadgets: work\n";
    fs.writeFileSync(m.settings, settings);
    const r = init(m, root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(read(m.settings), settings);
    assert.match(r.stdout, /profile work is selected for acme\/gadgets, kept/);
  } finally {
    cleanup(m.base, root);
  }
});

test("profile new --from a template names where quota and tiers are set, in both layouts, and the advice works", () => {
  const run = (m, root, ...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: root, env: m.env, encoding: "utf8" });
  const tiers = '{"light":"m-small","standard":"m-mid","deep":"m-big"}';
  // New layout: the note names settings set, and the tiers then resolve.
  const m = machine();
  const root = repo();
  try {
    assert.equal(init(m, root).status, 0);
    const made = run(m, root, "profile", "new", "c", "--from", "repo:codex-only");
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /note: .*apm-flow settings set <key> <value>, for example providers\.codex\.tiers/);
    assert.equal(run(m, root, "profile", "use", "c").status, 0);
    const set = run(m, root, "settings", "set", "providers.codex.tiers", tiers);
    assert.equal(set.status, 0, set.stderr);
    assert.equal(loadConfig(root, { env: m.env }).providers.codex.tiers.standard, "m-mid");
  } finally {
    cleanup(m.base, root);
  }
  // Old layout: the note names profile set, and that command puts the tiers where the old layout reads them.
  const m2 = machine();
  const root2 = repo("acme/old");
  try {
    oldLayout(m2, root2);
    const made = run(m2, root2, "profile", "new", "c", "--from", "repo:codex-only");
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /apm-flow profile set c <key> <value> \(for example providers\.codex\.tiers\), and quota with apm-flow quota set/);
    assert.equal(run(m2, root2, "profile", "use", "c").status, 0);
    const set = run(m2, root2, "profile", "set", "c", "providers.codex.tiers", tiers);
    assert.equal(set.status, 0, set.stderr);
    assert.equal(loadConfig(root2, { env: m2.env }).providers.codex.tiers.deep, "m-big");
    assert.ok(!fs.existsSync(m2.settings), "nothing went to settings.yml");
  } finally {
    cleanup(m2.base, root2);
  }
});

test("init in the old layout writes no machine file (#2245 AC-3)", () => {
  const m = machine();
  const root = repo();
  try {
    const s = oldLayout(m, root);
    const before = read(s.profileFile("default"));
    const r = init(m, root);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(m.settings));
    assert.ok(!fs.existsSync(path.dirname(m.profile("default"))));
    assert.equal(read(s.profileFile("default")), before);
    assert.equal(s.layout(), "legacy");
    assert.ok(!fs.existsSync(path.join(root, REPO_FILE)));
  } finally {
    cleanup(m.base, root);
  }
});

test("init copies a valid report.language of preferences.json into the settings.yml it creates (#2245 AC-4)", () => {
  const m = machine();
  const root = repo();
  try {
    fs.mkdirSync(m.home, { recursive: true });
    fs.writeFileSync(path.join(m.home, "preferences.json"), JSON.stringify({ language: "zh-CN" }));
    assert.equal(init(m, root).status, 0);
    const text = read(m.settings);
    assert.equal(YAML.parse(text).report.language, "zh-CN");
    assert.match(text, /^# APM machine settings/, "the template comments stay");
    // An invalid tag is not copied.
    const m2 = machine();
    const root2 = repo("acme/other");
    try {
      fs.mkdirSync(m2.home, { recursive: true });
      fs.writeFileSync(path.join(m2.home, "preferences.json"), JSON.stringify({ language: "../x" }));
      assert.equal(init(m2, root2).status, 0);
      assert.equal(YAML.parse(read(m2.settings))?.report, undefined);
    } finally {
      cleanup(m2.base, root2);
    }
  } finally {
    cleanup(m.base, root);
  }
});

test("init of a second repository leaves the effective config of an old-layout repository unchanged (#2245 AC-4)", () => {
  const m = machine();
  const old = repo("acme/old");
  const fresh = repo("acme/fresh");
  try {
    oldLayout(m, old);
    fs.writeFileSync(path.join(m.home, "preferences.json"), JSON.stringify({ language: "zh-CN" }));
    const before = loadConfig(old, { env: m.env });
    assert.equal(init(m, fresh).status, 0);
    assert.ok(fs.existsSync(m.settings), "the second repository uses the new layout");
    assert.deepEqual(loadConfig(old, { env: m.env }), before);
    assert.equal(store(m, old).layout(), "legacy");
    // Without preferences.json the language of the new file decides, and init copied the same value into it.
    fs.rmSync(path.join(m.home, "preferences.json"));
    assert.equal(loadConfig(old, { env: m.env }).report.language, "zh-CN");
  } finally {
    cleanup(m.base, old, fresh);
  }
});

// The provider correction of `apm-flow setup` writes the profile the repository runs.
const correction = (m, root) => {
  const kit = loadKit({ option: () => null, fail: (msg) => { throw new Error(msg); }, env: m.env, cwd: root });
  return kit.setSelectedProfile(root, { "dispatch.provider": "claude" });
};

// `apm-flow setup --dry-run` with a stub `gh` that answers the sign-in and the push check: no network, nothing written.
const dryRunSetup = (m, root) => {
  const bin = path.join(m.base, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const stub = ["#!/bin/sh", 'case "$*" in', '  "--version") echo "gh version 2.50.0" ;;', '  "api user --jq .login") echo alice ;;', '  api\\ repos/*) echo true ;;', "  *) exit 1 ;;", "esac", ""].join("\n");
  fs.writeFileSync(path.join(bin, "gh"), stub, { mode: 0o755 });
  return spawnSync(process.execPath, [BIN, "setup", "--dry-run", "--provider", "claude"], { cwd: root, env: { ...m.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, encoding: "utf8" });
};

test("the setup provider correction writes the selected machine profile, or the active profile in the old layout (#2245 AC-6)", () => {
  const m = machine();
  const root = repo();
  try {
    assert.equal(init(m, root).status, 0);
    const profile = m.profile("default");
    fs.writeFileSync(profile, "# mine\ndispatch:\n  provider: codex\n");
    const out = correction(m, root);
    assert.equal(out.name, "default");
    assert.equal(out.file, profile);
    assert.match(read(profile), /^# mine\n/);
    assert.equal(YAML.parse(read(profile)).dispatch.provider, "claude");
    assert.ok(!fs.existsSync(store(m, root).profilesDir), "the old profile folder stays absent");
  } finally {
    cleanup(m.base, root);
  }
  const m2 = machine();
  const root2 = repo("acme/old");
  try {
    const s = oldLayout(m2, root2);
    correction(m2, root2);
    assert.equal(YAML.parse(read(s.profileFile("default"))).dispatch.provider, "claude");
    assert.ok(!fs.existsSync(m2.settings));
  } finally {
    cleanup(m2.base, root2);
  }
});

test("the setup dry run names the new files (#2245 AC-6)", () => {
  const m = machine();
  const root = repo();
  try {
    const r = dryRunSetup(m, root);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /would run apm-flow init: writes \.github\/apm\/config\.yml \(shared\), settings\.yml and the machine profile default/);
    assert.ok(!fs.existsSync(m.settings) && !fs.existsSync(path.join(root, REPO_FILE)), "a dry run writes nothing");
  } finally {
    cleanup(m.base, root);
  }
});
