// Section P6 of workflow/spec/config.md: every reader of the repository config tries .github/apm/config.yml first and
// .github/apm.example.yml second, at one commit or in one working tree, and never merges the two files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { configFiles, configStore, loadConfig } from "../workflow/lib/config.mjs";
import { repoLayer, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { stateDirOf } from "../workflow/lib/config/paths.mjs";
import { loadWithBaseRefresh, writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { staleBranches } from "../workflow/lib/config/stale-branches.mjs";
import { configChecks } from "../workflow/lib/doctor.mjs";
import { hasApmConfig } from "../workflow/lib/repos.mjs";
import { loadRequestConfig, loadUpstreamConfig } from "../workflow/lib/request.mjs";
import { LEGACY_REPO_CONFIG_PATH, pickRepoConfig, readRepoConfigText, REPO_CONFIG_PATH, REPO_CONFIG_PATHS, W1, W2 } from "../shared/repo-config.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const NEW = REPO_CONFIG_PATH;
const OLD = LEGACY_REPO_CONFIG_PATH;
const V1 = ".github/apm.yml";
// A config with keys of the home `repo` only: the protocol labels of the kit template, the maintainers and commands.test.
const LABELS = YAML.stringify({ labels: YAML.parse(fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8")).labels });
const cfg = (test) => `maintainers: [alice]\ncommands:\n  test: ${test}\n${LABELS}`;
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
// A primary checkout on main. `files` (path -> text) are committed; the record names that commit unless record is false.
function repo(files, { record = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-paths-")));
  git(root, "init", "-q", "-b", "main");
  git(root, "remote", "add", "origin", `https://github.com/acme/${path.basename(root)}.git`);
  // The profile is written first: a write is checked against the effective config, which a file under test may break.
  useLocalProfile(root, { text: "report: {language: en}\n" });
  write(root, "README.md", "x");
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "c");
  const sha = git(root, "rev-parse", "HEAD");
  if (record) writeRepoBase(stateDirOf(`acme/${path.basename(root)}`), { branch: "main", sha });
  return { root, sha };
}
const layer = (root, opts) => repoLayer(root, stateDirOf(configStore(root).slug), opts);
const resolve = (root, opts = {}) => resolveConfig(configStore(root), { includeKit: false, runtime: false, ...opts });

test("pickRepoConfig: new only, old only, both (new used, W2) and neither", () => {
  assert.deepEqual(REPO_CONFIG_PATHS, [NEW, OLD]);
  const has = (...present) => (rel) => present.includes(rel);
  assert.deepEqual(pickRepoConfig(has(NEW)), { path: NEW, legacy: false, warnings: [] });
  assert.deepEqual(pickRepoConfig(has(OLD)), { path: OLD, legacy: true, warnings: [W1] });
  assert.deepEqual(pickRepoConfig(has(NEW, OLD)), { path: NEW, legacy: false, warnings: [W2] });
  assert.deepEqual(pickRepoConfig(has()), { path: null, legacy: false, warnings: [] });
  assert.deepEqual(pickRepoConfig(has(V1)), { path: null, legacy: false, warnings: [] }, "the v1 file is never a candidate");
  assert.equal(W1, ".github/apm.example.yml: old location of the repository config. Rename it to .github/apm/config.yml with apm-flow migrate, then merge the change by PR. The old location loads until the next formal release.");
  assert.equal(W2, ".github/apm.example.yml: ignored, because .github/apm/config.yml exists. Remove the old file by PR.");
});

test("readRepoConfigText: the first path that exists wins; an error is not a missing path", () => {
  const seen = [];
  const read = (map) => (rel) => {
    seen.push(rel);
    if (map[rel] instanceof Error) throw map[rel];
    return map[rel] ?? null;
  };
  assert.deepEqual(readRepoConfigText(read({ [NEW]: "a", [OLD]: "b" })), { path: NEW, legacy: false, text: "a" });
  assert.deepEqual(readRepoConfigText(read({ [OLD]: "b" })), { path: OLD, legacy: true, text: "b" });
  assert.equal(readRepoConfigText(read({})), null);
  seen.length = 0;
  assert.throws(() => readRepoConfigText(read({ [NEW]: new Error("boom"), [OLD]: "b" })), /boom/);
  assert.deepEqual(seen, [NEW], "no fallback after an error");
});

test("repoLayer at the recorded commit: new only, old only (W1), both (W2) and neither", () => {
  const sha12 = (r) => r.sha.slice(0, 12);
  const only = repo({ [NEW]: cfg("new-test") });
  let l = layer(only.root);
  assert.equal(l.file, `origin/main@${sha12(only)}:${NEW}`);
  assert.deepEqual(l.warnings, []);
  assert.equal(resolve(only.root).config.commands.test, "new-test");

  const old = repo({ [OLD]: cfg("old-test") });
  l = layer(old.root);
  assert.equal(l.file, `origin/main@${sha12(old)}:${OLD}`);
  assert.deepEqual(l.warnings, [W1]);
  assert.ok(resolve(old.root).warnings.includes(W1));

  const both = repo({ [NEW]: cfg("new-test"), [OLD]: cfg("old-test") });
  l = layer(both.root);
  assert.equal(l.file, `origin/main@${sha12(both)}:${NEW}`);
  assert.equal(resolve(both.root).config.commands.test, "new-test", "the files are never merged");
  assert.ok(resolve(both.root).warnings.includes(W2));

  const none = repo({});
  assert.deepEqual(layer(none.root), { raw: null });
  assert.equal(resolve(none.root).layers.some((x) => x.layer === "repo"), false);
});

test("repoLayer: the working tree differs from the commit, and the commit decides", () => {
  const r = repo({ [OLD]: cfg("old-test") });
  write(r.root, NEW, cfg("tree-test"));
  assert.equal(resolve(r.root).config.commands.test, "old-test");
  assert.deepEqual(layer(r.root).warnings, [W1]);
});

test("repoLayer in a linked worktree: its own file in the same order; fromBase reads the recorded commit", () => {
  const r = repo({ [OLD]: cfg("old-test") });
  const tree = path.join(r.root, ".worktrees", "issue-1");
  git(r.root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  write(tree, NEW, cfg("branch-test"));
  const own = resolve(tree);
  assert.equal(own.config.commands.test, "branch-test");
  assert.ok(own.warnings.includes(W2));
  assert.equal(own.layers.find((x) => x.layer === "repo").file, path.join(tree, NEW));
  assert.equal(resolve(tree, { fromBase: true }).config.commands.test, "old-test");
});

test("repoLayer in a primary checkout with no record reads the working tree in the same order", () => {
  const r = repo({ [OLD]: cfg("old-test") }, { record: false });
  assert.equal(layer(r.root).rel, OLD);
  write(r.root, NEW, cfg("tree-test"));
  const res = resolve(r.root);
  assert.equal(res.config.commands.test, "tree-test");
  assert.ok(res.warnings.includes(W2));
});

test("the resolve cache reads a new file that appears between two loads, and an old file that goes away", () => {
  const r = repo({ [OLD]: cfg("old-test") }, { record: false });
  assert.equal(resolve(r.root).config.commands.test, "old-test");
  write(r.root, NEW, cfg("new-test"));
  assert.equal(resolve(r.root).config.commands.test, "new-test");
  fs.rmSync(path.join(r.root, NEW));
  fs.rmSync(path.join(r.root, OLD));
  assert.equal(resolve(r.root).config.commands, undefined);
});

test("an invalid new file is an error that names it; the old file is never a fallback", () => {
  const cases = {
    "bad YAML": "maintainers: [unclosed\n",
    "not a mapping": "- a\n- b\n",
    "a key outside its home": "notify: [x]\n",
    "a schema error": "maintainers: 7\n",
  };
  for (const [name, text] of Object.entries(cases)) {
    // At the recorded commit: REPO_BASE_INVALID, naming the new path.
    const at = repo({ [NEW]: text, [OLD]: cfg("old-test") });
    assert.throws(() => loadConfig(at.root), (e) => e.code === "REPO_BASE_INVALID" && e.message.includes(NEW) && !e.message.includes("old-test"), `${name} at the commit`);
    // In the working tree: an error naming the new path.
    const tree = repo({ [OLD]: cfg("old-test") }, { record: false });
    write(tree.root, NEW, text);
    assert.throws(() => loadConfig(tree.root), (e) => e.message.includes(NEW), `${name} in the tree`);
  }
});

test("loadWithBaseRefresh refreshes one time for an invalid new file at the recorded commit", () => {
  const bad = repo({ [NEW]: "notify: [x]\n" });
  let refreshes = 0;
  const refresh = () => {
    refreshes += 1;
    return { branch: "main", sha: bad.sha };
  };
  assert.throws(() => loadWithBaseRefresh(() => loadConfig(bad.root), bad.root, stateDirOf(configStore(bad.root).slug), { refresh }), (e) => e.code === "REPO_BASE_INVALID" && e.message.includes(NEW));
  assert.equal(refreshes, 1);
  const fixed = repo({ [NEW]: cfg("fixed-test") });
  let n = 0;
  const run = () => {
    n += 1;
    return loadConfig(fixed.root);
  };
  const out = loadWithBaseRefresh(run, fixed.root, stateDirOf(configStore(fixed.root).slug), { refresh });
  assert.equal(out.config.commands.test, "fixed-test");
  assert.equal(n, 1, "a valid load fetches nothing");
});

test("the v1 file is no candidate: a checkout with only .github/apm.yml has no repo layer", () => {
  const r = repo({ [V1]: cfg("v1-test") }, { record: false });
  assert.deepEqual(layer(r.root), { raw: null });
  assert.equal(configFiles(r.root).example, null);
  assert.equal(resolve(r.root).layers.some((x) => x.layer === "repo"), false);
  const rec = repo({ [V1]: cfg("v1-test") });
  assert.deepEqual(layer(rec.root), { raw: null });
});

test("loadConfig and doctor name the path that was read, and apm-flow test's loader reads commands.test from the new file", () => {
  const r = repo({ [NEW]: cfg("new-test") });
  const c = loadConfig(r.root, { fromBase: true });
  assert.equal(c.commands.test, "new-test");
  assert.match(c.files.example, new RegExp(`:${NEW.replaceAll(".", "\\.")}$`));
  const { results } = configChecks(r.root);
  const line = results.find((x) => x.id === "config");
  assert.equal(line.ok, true);
  assert.match(line.detail, /^\.github\/apm\/config\.yml \(origin\/main@/);
  // The repository has the new path: no warning names the old repository file. The old profile layout may still warn.
  assert.equal(results.some((x) => x.id === "config.warn" && /apm\.example\.yml/.test(x.detail)), false);
  const old = repo({ [OLD]: cfg("old-test") });
  const oldChecks = configChecks(old.root).results;
  assert.match(oldChecks.find((x) => x.id === "config").detail, /^\.github\/apm\.example\.yml \(origin\/main@/);
  assert.match(oldChecks.find((x) => x.id === "config.layout").detail, /old location of the repository config/);
});

test("doctor config.tree names the working-tree path when the PR's own new file is invalid", () => {
  const r = repo({ [OLD]: cfg("old-test") });
  const tree = path.join(r.root, ".worktrees", "issue-1");
  git(r.root, "worktree", "add", "-q", "-b", "agent/issue-1", tree);
  write(tree, NEW, "notify: [x]\n");
  const { results } = configChecks(tree);
  const line = results.find((x) => x.id === "config.tree");
  assert.ok(line, JSON.stringify(results));
  assert.match(line.detail, /this checkout's \.github\/apm\/config\.yml is invalid/);
});

test("loadRequestConfig falls back to the working tree in the same order", () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-request-paths-")));
  write(dir, NEW, cfg("new-test"));
  const c = loadRequestConfig(dir, { HOME: dir, APM_CONFIG_HOME: path.join(dir, "cfg") });
  assert.equal(c.commands.test, "new-test");
  assert.deepEqual(c.v2.warnings, []);
  write(dir, OLD, cfg("old-test"));
  assert.deepEqual(loadRequestConfig(dir, { HOME: dir, APM_CONFIG_HOME: path.join(dir, "cfg") }).v2.warnings, [W2]);
  fs.rmSync(path.join(dir, NEW));
  assert.deepEqual(loadRequestConfig(dir, { HOME: dir, APM_CONFIG_HOME: path.join(dir, "cfg") }).v2.warnings, [W1]);
  fs.rmSync(path.join(dir, OLD));
  assert.throws(() => loadRequestConfig(dir, { HOME: dir, APM_CONFIG_HOME: path.join(dir, "cfg") }), /missing \.github\/apm\/config\.yml/);
});

test("a key outside its home in a new file is an error for loadUpstreamConfig and loadRequestConfig; the old file keeps its checks", () => {
  const outside = `${cfg("x")}notify: [x]\n`;
  const gh = (files) => (args) => {
    const rel = args[1].replace(/^repos\/acme\/kit\/contents\//, "");
    if (files[rel] === undefined) throw Object.assign(new Error("gh: Not Found (HTTP 404)"), { stderr: "HTTP 404" });
    return files[rel];
  };
  assert.throws(() => loadUpstreamConfig(gh({ [NEW]: outside }), "acme/kit", "/x"), /invalid \.github\/apm\/config\.yml of acme\/kit: .*notify has its home in settings\.yml/);
  assert.equal(loadUpstreamConfig(gh({ [OLD]: outside }), "acme/kit", "/x").commands.test, "x", "the old file is not home-checked");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-request-home-")));
  const env = { HOME: dir, APM_CONFIG_HOME: path.join(dir, "cfg") };
  write(dir, NEW, outside);
  assert.throws(() => loadRequestConfig(dir, env), /notify has its home in settings\.yml/);
  fs.rmSync(path.join(dir, NEW));
  write(dir, OLD, outside);
  assert.equal(loadRequestConfig(dir, env).commands.test, "x");
});

test("loadUpstreamConfig asks the API for the new path first and the old path only on a 404", () => {
  const asked = [];
  const notFound = () => Object.assign(new Error("gh: Not Found (HTTP 404)"), { stderr: "HTTP 404" });
  const gh = (files) => (args) => {
    const rel = args[1].replace(/^repos\/acme\/kit\/contents\//, "");
    asked.push(rel);
    if (files[rel] instanceof Error) throw files[rel];
    if (files[rel] === undefined) throw notFound();
    return files[rel];
  };
  asked.length = 0;
  assert.equal(loadUpstreamConfig(gh({ [NEW]: cfg("new-test") }), "acme/kit", "/x").commands.test, "new-test");
  assert.deepEqual(asked, [NEW]);
  asked.length = 0;
  const old = loadUpstreamConfig(gh({ [OLD]: cfg("old-test") }), "acme/kit", "/x");
  assert.equal(old.commands.test, "old-test");
  assert.deepEqual(asked, [NEW, OLD]);
  assert.ok(old.v2.warnings.some((w) => w.includes("old location of the repository config")));
  asked.length = 0;
  assert.throws(() => loadUpstreamConfig(gh({ [NEW]: Object.assign(new Error("HTTP 500"), { stderr: "HTTP 500" }), [OLD]: cfg("old-test") }), "acme/kit", "/x"), /cannot read \.github\/apm\/config\.yml of acme\/kit: HTTP 500/);
  assert.deepEqual(asked, [NEW], "no fallback after a real error");
  assert.throws(() => loadUpstreamConfig(gh({}), "acme/kit", "/x"), /neither exists/);
  assert.throws(() => loadUpstreamConfig(gh({ [NEW]: "maintainers: 7\n" }), "acme/kit", "/x"), /invalid \.github\/apm\/config\.yml of acme\/kit/);
});

test("staleBranches reads the new path first on each PR branch, then the old path", () => {
  const files = { "agent/a": { [NEW]: "new" }, "agent/b": { [OLD]: "old" }, "agent/c": { [NEW]: "new", [OLD]: "old" }, "agent/d": {} };
  const asked = [];
  const gh = {
    openPrs: () => Object.keys(files).map((b, i) => ({ number: i + 1, headRefName: b, isCrossRepository: false })),
    json: (...args) => {
      const [, rel, ref] = /contents\/(.+)\?ref=(.+)$/.exec(args[1]);
      const branch = decodeURIComponent(ref);
      asked.push(`${branch}:${rel}`);
      const text = files[branch][rel];
      if (text === undefined) throw Object.assign(new Error("Not Found"), { stderr: "HTTP 404" });
      return { content: Buffer.from(text).toString("base64") };
    },
  };
  assert.deepEqual(staleBranches(gh, (t) => t === "old" || t === "new"), ["#1 (agent/a)", "#2 (agent/b)", "#3 (agent/c)"]);
  assert.deepEqual(staleBranches(gh, (t) => t === "old"), ["#2 (agent/b)"], "the old file of branch c is never read");
  assert.ok(asked.includes("agent/d:.github/apm/config.yml") && asked.includes("agent/d:.github/apm.example.yml"));
});

test("hasApmConfig accepts the new path, the old path and the v1 file", () => {
  for (const rel of [NEW, OLD, V1]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-has-config-"));
    assert.equal(hasApmConfig(dir), false);
    write(dir, rel, "x: 1\n");
    assert.equal(hasApmConfig(dir), true, rel);
  }
});
