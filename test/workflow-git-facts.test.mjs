import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gitCommonDir, primaryRoot, repoRoot } from "../workflow/lib/config.mjs";
import { clearResolvedConfig, isPrimaryCheckout, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { MemoMap } from "../workflow/lib/memo-map.mjs";
import { clearGitFacts, setGitRunner } from "../workflow/lib/git-facts.mjs";
import { handleRequest } from "../workflow/lib/engine/serve.mjs";
import { repoSlug } from "../workflow/lib/state.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { stateDirOf } from "../workflow/lib/config/paths.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { selectMachineProfile } from "../server/settings.mjs";

const real = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sh = (cwd, ...args) => assert.equal(spawnSync("git", args, { cwd, encoding: "utf8" }).status, 0);

// A runner that counts its calls and runs the real git.
function counting(t) {
  const calls = [];
  const prev = setGitRunner((cwd, args) => {
    calls.push(args.join(" "));
    return real(cwd, args);
  });
  t.after(() => setGitRunner(prev));
  return calls;
}

function scratch(t, { origin = "https://github.com/acme/widgets.git" } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-gitfacts-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  sh(repo, "init", "-q");
  if (origin) sh(repo, "remote", "add", "origin", origin);
  fs.writeFileSync(path.join(repo, "f"), "x");
  sh(repo, "add", "f");
  sh(repo, "commit", "-q", "-m", "one");
  return { dir, repo };
}

test("git facts: the answers are the same for a primary checkout, a linked worktree and a folder that is no checkout (AC-2)", (t) => {
  const { dir, repo } = scratch(t);
  const wt = path.join(dir, "wt");
  sh(repo, "worktree", "add", "-q", wt);
  const plain = path.join(dir, "plain");
  fs.mkdirSync(plain);
  const calls = counting(t);

  assert.equal(repoRoot(repo), repo);
  assert.equal(gitCommonDir(repo), path.join(repo, ".git"));
  assert.equal(primaryRoot(repo), repo);
  assert.equal(isPrimaryCheckout(repo), true);
  assert.equal(repoSlug(repo), "acme/widgets");

  assert.equal(repoRoot(wt), wt);
  assert.equal(gitCommonDir(wt), path.join(repo, ".git"));
  assert.equal(primaryRoot(wt), repo);
  assert.equal(isPrimaryCheckout(wt), false);
  assert.equal(repoSlug(wt), "acme/widgets");

  assert.throws(() => repoRoot(plain), /Not inside a git repository/);
  assert.throws(() => gitCommonDir(plain));
  assert.equal(isPrimaryCheckout(plain), null);
  assert.equal(repoSlug(plain), "local/plain");

  const before = calls.length;
  for (const d of [repo, wt]) {
    repoRoot(d);
    gitCommonDir(d);
    primaryRoot(d);
    isPrimaryCheckout(d);
    repoSlug(d);
  }
  assert.equal(calls.length, before, "a second round of questions starts no git");

  // A failed lookup is not kept: the folder becomes a checkout later in the same process.
  const failed = calls.length;
  sh(plain, "init", "-q");
  assert.equal(repoRoot(plain), plain);
  assert.equal(isPrimaryCheckout(plain), true);
  assert.ok(calls.length > failed);
});

test("git facts: the repository name follows the origin remote of the same process (AC-3)", (t) => {
  const { repo } = scratch(t);
  const calls = counting(t);
  assert.equal(repoSlug(repo), "acme/widgets");
  const asked = calls.length;
  assert.equal(repoSlug(repo), "acme/widgets");
  assert.equal(calls.length, asked);
  sh(repo, "remote", "set-url", "origin", "git@github.com:other/thing.git");
  assert.equal(repoSlug(repo), "other/thing");
  sh(repo, "remote", "remove", "origin");
  assert.equal(repoSlug(repo), `local/${path.basename(repo)}`);
  sh(repo, "remote", "add", "origin", "https://github.com/acme/again");
  assert.equal(repoSlug(repo), "acme/again");
});

// --- the resolved config
function store(t, repo, { now } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gitfacts-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, APM_CONFIG_HOME: path.join(home, "config"), XDG_STATE_HOME: path.join(home, "state") };
  const s = new ConfigStore({ root: repo, slug: repoSlug(repo), env, ...(now ? { now } : {}) });
  s.writeMachineProfile("default", "dispatch: {provider: codex}\n", { by: "test", replace: true });
  selectMachineProfile(env, undefined, "default");
  fs.mkdirSync(s.dir, { recursive: true });
  s.editSettings({ "report.language": "en" }, { by: "test" });
  return s;
}
test("config cache: each source gives the new config on the next read (AC-4)", (t) => {
  const { repo } = scratch(t);
  clearResolvedConfig();
  const s = store(t, repo);
  const rd = () => resolveConfig(s, { includeKit: false }).config;
  assert.equal(rd().dispatch.provider, "codex");

  // the active profile's file
  s.writeMachineProfile("default", "dispatch: {provider: claude}\n", { by: "test", replace: true });
  assert.equal(rd().dispatch.provider, "claude");

  // another profile becomes active
  s.writeMachineProfile("other", "dispatch: {provider: agy}\n", { by: "test", replace: true });
  selectMachineProfile(s.env, undefined, "other");
  assert.equal(rd().dispatch.provider, "agy");
  selectMachineProfile(s.env, undefined, "default");

  // the repository file in the tree (a primary checkout with nothing recorded reads the tree)
  const example = path.join(repo, ".github", "apm", "config.yml");
  fs.writeFileSync(example, "maintainers: [alice]\n");
  assert.deepEqual(rd().maintainers, ["alice"]);
  fs.writeFileSync(example, "maintainers: [bob, carol]\n");
  assert.deepEqual(rd().maintainers, ["bob", "carol"]);

  // runtime.json
  s.addRuntime({ kind: "override", key: "report.language", value: "ja", by: "test" });
  assert.equal(rd().report.language, "ja");
});

test("config cache: a new recorded base commit gives its repository config (AC-4)", (t) => {
  const { repo } = scratch(t);
  clearResolvedConfig();
  const s = store(t, repo);
  const example = path.join(repo, ".github", "apm", "config.yml");
  const commit = (text) => {
    fs.writeFileSync(example, text);
    sh(repo, "add", ".github");
    sh(repo, "commit", "-q", "-m", "c");
    return real(repo, ["rev-parse", "HEAD"]);
  };
  const one = commit("maintainers: [alice]\n");
  const two = commit("maintainers: [bob]\n");
  const record = (sha) => writeRepoBase(stateDirOf(s.slug, s.env), { branch: "main", sha });
  const rd = () => resolveConfig(s, { includeKit: false }).config.maintainers;
  record(one);
  assert.deepEqual(rd(), ["alice"]);
  record(two);
  assert.deepEqual(rd(), ["bob"]);
  record(one);
  assert.deepEqual(rd(), ["alice"]);
});

test("git facts: a temporary git failure is asked again, not kept as no origin (review 1)", (t) => {
  const { repo } = scratch(t);
  let fail = true;
  const prev = setGitRunner((cwd, args) => {
    if (fail && args[0] === "remote") throw Object.assign(new Error("spawn EAGAIN"), { stderr: "" });
    return real(cwd, args);
  });
  t.after(() => setGitRunner(prev));
  assert.equal(repoSlug(repo), `local/${path.basename(repo)}`);
  fail = false;
  assert.equal(repoSlug(repo), "acme/widgets");
});

test("config cache: a repository layer that fell back is not kept (review 2)", (t) => {
  const { repo } = scratch(t);
  clearResolvedConfig();
  const s = store(t, repo);
  const example = path.join(repo, ".github", "apm", "config.yml");
  fs.writeFileSync(example, "maintainers: [tree]\n");
  sh(repo, "add", ".github");
  sh(repo, "commit", "-q", "-m", "c");
  fs.writeFileSync(example, "maintainers: [tree]\n");
  const sha = real(repo, ["rev-parse", "HEAD"]);
  writeRepoBase(stateDirOf(s.slug, s.env), { branch: "main", sha });
  let fail = true;
  const prev = setGitRunner((cwd, args) => {
    if (fail && args.includes("cat-file")) throw Object.assign(new Error("spawn EAGAIN"), { stderr: "" });
    return real(cwd, args);
  });
  t.after(() => setGitRunner(prev));
  const r1 = resolveConfig(s, { includeKit: false });
  assert.match(r1.warnings.join("\n"), /cannot be read/);
  fail = false;
  const r2 = resolveConfig(s, { includeKit: false });
  assert.doesNotMatch(r2.warnings.join("\n"), /cannot be read/);
  assert.deepEqual(r2.config.maintainers, ["tree"]);
});

test("config cache: a runtime override that ends is gone with no file change (AC-5)", (t) => {
  const { repo } = scratch(t);
  clearResolvedConfig();
  let now = Date.parse("2026-01-01T00:00:00Z");
  const s = store(t, repo, { now: () => now });
  fs.writeFileSync(s.runtimeFile, JSON.stringify({ version: 1, entries: [{ id: "o1", kind: "override", key: "report.language", value: "ja", by: "test", until: "2026-01-01T01:00:00Z" }] }));
  const lang = () => resolveConfig(s, { includeKit: false }).config.report.language;
  assert.equal(lang(), "ja");
  now += 30 * 60 * 1000;
  assert.equal(lang(), "ja");
  now += 31 * 60 * 1000;
  assert.equal(lang(), "en");
});

test("config cache: a caller that edits its config does not change the next read (AC-6)", (t) => {
  const { repo } = scratch(t);
  clearResolvedConfig();
  const s = store(t, repo);
  const a = resolveConfig(s, { includeKit: false });
  a.config.report.language = "zz";
  a.sources.clear();
  a.warnings.push("x");
  const b = resolveConfig(s, { includeKit: false });
  assert.equal(b.config.report.language, "en");
  assert.ok(b.sources.size > 0);
  assert.deepEqual(b.warnings.filter((w) => !/old location of the profiles| has its home in /.test(w)), []);
});

test("warm worker: a second panel-live, merge-queue and config-view read starts no git (AC-1)", (t) => {
  const { repo } = scratch(t);
  const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gitfacts-state-"));
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateHome;
  t.after(() => {
    process.env.XDG_STATE_HOME = saved;
    fs.rmSync(stateHome, { recursive: true, force: true });
  });
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]"));
  const config = new ConfigStore({ root: repo, slug: repoSlug(repo) });
  config.writeMachineProfile("default", "{}\n", { by: "test", replace: true });
  selectMachineProfile(process.env, undefined, "default");
  clearResolvedConfig();
  const calls = counting(t);
  const ask = (op) => handleRequest(JSON.stringify({ id: 1, op }), { root: repo });
  for (const op of ["panel-live", "merge-queue", "config-view", "config-page"]) assert.equal(ask(op).ok, true, JSON.stringify(ask(op)));
  assert.ok(calls.length > 0, "the first read asks git");
  calls.length = 0;
  for (const op of ["panel-live", "merge-queue", "config-view", "config-page"]) assert.equal(ask(op).ok, true, op);
  assert.deepEqual(calls, []);
});

test("git facts: clearGitFacts forgets every answer", (t) => {
  const { repo } = scratch(t);
  const calls = counting(t);
  repoRoot(repo);
  const n = calls.length;
  clearGitFacts();
  repoRoot(repo);
  assert.equal(calls.length, n + 1);
});

test("config cache: an entry past its end leaves on the next insert, and the map is capped", (t) => {
  const { repo } = scratch(t);
  clearResolvedConfig();
  const removed = [];
  const sweep = MemoMap.prototype.sweep;
  t.mock.method(MemoMap.prototype, "sweep", function (pred) {
    const n = sweep.call(this, pred);
    removed.push(n);
    return n;
  });
  let now = Date.parse("2026-01-01T00:00:00Z");
  const s = store(t, repo, { now: () => now });
  fs.writeFileSync(s.runtimeFile, JSON.stringify({ version: 1, entries: [{ id: "o1", kind: "override", key: "report.language", value: "ja", by: "test", until: "2026-01-01T01:00:00Z" }] }));
  resolveConfig(s, { includeKit: false });
  now += 2 * 3600 * 1000;
  resolveConfig(s, { includeKit: false, fromBase: true });
  assert.ok(removed.includes(1), "the ended entry left");
  const reads = [];
  const readRef = s.readRef.bind(s);
  s.readRef = (name) => (reads.push(name), readRef(name));
  for (let i = 0; i < 300; i += 1) resolveConfig(s, { includeKit: false, profile: `p${i}` });
  const n = reads.length;
  resolveConfig(s, { includeKit: false, profile: "p299" });
  assert.equal(reads.length, n, "a recent entry is still cached");
  resolveConfig(s, { includeKit: false, profile: "p0" });
  assert.ok(reads.length > n, "the oldest entry was dropped by the cap");
});
