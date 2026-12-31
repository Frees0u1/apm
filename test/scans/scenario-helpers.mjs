// Shared helpers of the scenario tests (portability-scenarios.test.mjs, eva-isolation.test.mjs). A `*.test.mjs` file
// registers its tests when another file imports it, so the helpers live here. The fixtures hold files only: no
// toolchain runs, no port, socket or network call.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { migrate } from "../../workflow/lib/config/commands.mjs";
import { clearResolvedConfig, resolveConfig } from "../../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../../workflow/lib/config/store.mjs";
import { agyKitSpec, compile, COMPILED_PROVIDERS, exampleProfile, POLICY_ROLES } from "../../workflow/lib/policy.mjs";
import { writeRegistry } from "../../workflow/lib/repos.mjs";
import { EXTRA_CASES, REPO, ROLE_CASES, read, renderCases, withPromptDefaults } from "./portability-scan.mjs";

export const SLUG = "acme/gadgets";
export const CASES = { ...ROLE_CASES, ...EXTRA_CASES };
export const vars = { worktree: "/w/issue-1", repo: "/w", state: "/s", skills: "/k", gitdir: "/w/.git/worktrees/issue-1", gitcommon: "/w/.git" };
export const fixture = (stack) => YAML.parse(read(`test/fixtures/${stack}/apm.example.yml`));
// The state labels that every repository file needs; the kit template has them.
export const LABELS = YAML.parse(read("workflow/templates/apm.example.yml")).labels;
export const REPO_FILE = path.join(".github", "apm", "config.yml");

// One temporary base folder holds a config home, a state home, a stub `gh` and every repository of a scenario.
export function machine() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-scn-")));
  const bin = path.join(base, "bin");
  const ghLog = path.join(base, "gh.log");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> "${ghLog}"\nexit 1\n`, { mode: 0o755 });
  const env = { APM_CONFIG_HOME: path.join(base, "home"), XDG_STATE_HOME: path.join(base, "state") };
  let n = 0;
  return {
    base,
    env,
    ghLog,
    spawnEnv: { ...process.env, ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    dir: (name = "repo") => {
      const d = path.join(base, `${name}-${++n}`);
      fs.mkdirSync(d, { recursive: true });
      return d;
    },
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

export const store = (m, root) => new ConfigStore({ root, slug: SLUG, env: m.env });
export const load = (s) => {
  clearResolvedConfig();
  return resolveConfig(s, { runtime: false });
};

// Writes one repository: a repository file, settings.yml and the selected machine profile. Returns the checkout folder.
export function writeVariant(m, stack, { repo: repoPart, settings, profile } = {}) {
  const fix = fixture(stack);
  const root = m.dir();
  const file = path.join(root, REPO_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, YAML.stringify({ maintainers: ["alice"], commands: fix.commands, checks: fix.checks, labels: LABELS, ...repoPart }));
  fs.mkdirSync(path.join(m.env.APM_CONFIG_HOME, "profiles"), { recursive: true });
  fs.writeFileSync(path.join(m.env.APM_CONFIG_HOME, "settings.yml"), YAML.stringify({ profiles: { default: "default" }, ...settings }));
  fs.writeFileSync(path.join(m.env.APM_CONFIG_HOME, "profiles", "default.yml"), YAML.stringify(profile ?? {}));
  return root;
}

// The full load of one repository (see writeVariant).
export function loadVariant(m, stack, parts = {}) {
  const { config, errors } = load(store(m, writeVariant(m, stack, parts)));
  assert.deepEqual(errors, []);
  return config;
}

// The prompts (real text, every case) and the compiled policies (every role and provider) of a config, as one string.
export function fingerprint(config) {
  const prompts = renderCases(CASES, withPromptDefaults(config), { neutral: false });
  const v = { ...vars, test: config.commands.test, setup: config.commands.setup };
  const policies = COMPILED_PROVIDERS.flatMap((p) => POLICY_ROLES.map((r) => compile(config, r, p, v)));
  return JSON.stringify({ prompts, policies, agy: agyKitSpec(config), profile: exampleProfile("claude", config) });
}

// A file snapshot of a folder: every path with its content.
export function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

// ---- Repositories and the two ways to get a config -------------------------------------------------------------

const BIN = path.join(REPO, "bin", "apm-flow.mjs");
const OLD_FILE = path.join(".github", "apm.example.yml");

export const repo = (m) => {
  const root = m.dir();
  spawnSync("git", ["init", "-q"], { cwd: root });
  spawnSync("git", ["remote", "add", "origin", `https://github.com/${SLUG}.git`], { cwd: root });
  return root;
};
export const init = (m, cwd) => spawnSync(process.execPath, [BIN, "init", "--maintainer", "alice"], { cwd, env: m.spawnEnv, encoding: "utf8" });
export const register = (m, s) => writeRegistry({ repos: [{ slug: s.slug, path: s.root }] }, { env: m.env });
export const migrateApply = (m, s) => {
  clearResolvedConfig();
  return migrate(s, { apply: true, ghFor: () => null, stateDir: m.dir("migrate-state"), by: "alice" });
};

// A clean `apm-flow init`, then the stack's commands and checks in the new repository file.
export function cleanInit(m, stack) {
  const fix = fixture(stack);
  const root = repo(m);
  const r = init(m, root);
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(root, REPO_FILE);
  const cfg = YAML.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, YAML.stringify({ ...cfg, commands: fix.commands, checks: fix.checks }));
  const s = store(m, root);
  assert.equal(s.layout(), "machine");
  return s;
}

// An upgrade: the shared template of release v0.7.3 with the stack's commands and checks, and an old-layout profile.
export function upgrade(m, stack) {
  const fix = fixture(stack);
  const root = m.dir();
  fs.mkdirSync(path.join(root, ".github"), { recursive: true });
  const old = read("test/fixtures/apm.example.v0.7.3.yml")
    .replace("maintainers: [octocat]", "maintainers: [alice]")
    .replace(/^ {2}test: ""$/m, `  test: ${fix.commands.test}`)
    .replace(/^ {2}setup: ""$/m, `  setup: ${fix.commands.setup}`);
  const text = `${old}\nchecks:\n${Object.entries(fix.checks).map(([k, v]) => `  ${k}: ${v}`).join("\n")}\n`;
  assert.deepEqual(YAML.parse(text).checks, fix.checks, "the old file holds the stack's checks");
  fs.writeFileSync(path.join(root, OLD_FILE), text);
  const s = store(m, root);
  s.writeProfileText("default", "dispatch:\n  capacity:\n    implementer: 3\n", { by: "test", replace: true });
  s.use("default", "test");
  register(m, s);
  assert.equal(s.layout(), "legacy");
  const r = migrateApply(m, s);
  assert.match(r.out, /layout: wrote/);
  assert.equal(s.layout(), "machine");
  assert.ok(!fs.existsSync(path.join(root, OLD_FILE)) && fs.existsSync(path.join(root, REPO_FILE)));
  return s;
}
