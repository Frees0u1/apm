// refreshRepoBase: the maintainer commands (migrate --apply, resume) move the recorded base of the repository config
// to the default branch's tip. The origin is a local bare repository (the github.com address is redirected to it), so
// nothing reaches the network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configStore, loadConfig } from "../workflow/lib/config.mjs";
import { resume } from "../workflow/lib/config/commands.mjs";
import { machineProfilesDir, settingsPath, stateDirOf } from "../workflow/lib/config/paths.mjs";
import { loadWithBaseRefresh, readRepoBase, refreshRepoBase, writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { configChecks } from "../workflow/lib/doctor.mjs";
import { parseTick } from "../server/engine-host.ts";
import { explain, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { E1, LEGACY_REPO_CONFIG_PATH, REPO_CONFIG_PATH } from "../shared/repo-config.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=octocat", "-c", "user.email=octocat@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const BASE = fs.readFileSync(new URL("../workflow/templates/apm.example.yml", import.meta.url), "utf8").replace("[octocat]", "[alice]");
const withMaintainer = (v) => BASE.replace("[alice]", `[${v}]`);
const tmp = (t) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-base-refresh-")));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

// A primary checkout whose origin has one commit past the recorded one. `tip()` returns the origin's newest commit.
function fixture(t) {
  const root = tmp(t);
  git(root, "init", "-q", "-b", "main");
  // The origin's path ends in <owner>/<name>, so the repository's slug (read from the remote URL) is acme/<name>.
  const slug = `acme/${path.basename(root)}`;
  const origin = path.join(tmp(t), slug);
  fs.mkdirSync(origin, { recursive: true });
  git(origin, "init", "-q", "--bare", "-b", "main");
  git(root, "remote", "add", "origin", origin);
  const push = (text) => {
    fs.mkdirSync(path.join(root, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(root, REPO_CONFIG_PATH), text);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "c");
    git(root, "push", "-q", "origin", "main");
    return git(root, "rev-parse", "HEAD");
  };
  const old = push(BASE);
  const dir = stateDirOf(slug);
  writeRepoBase(dir, { branch: "main", sha: old });
  const store = configStore(root);
  fs.mkdirSync(store.dir, { recursive: true });
  fs.mkdirSync(machineProfilesDir(), { recursive: true });
  fs.writeFileSync(store.machineProfileFile("default"), "{}\n");
  fs.writeFileSync(settingsPath(), "profiles: {default: default}\n");
  return { root, dir, old, push, gh: { defaultBranch: () => "main" } };
}

test("AC-1, AC-5: the refresh records the fetched tip, and the primary checkout reads the config from it", (t) => {
  const fx = fixture(t);
  const tip = fx.push(withMaintainer("renamed"));
  git(fx.root, "reset", "-q", "--hard", fx.old); // the working tree is behind, as in a primary checkout
  const before = resolveConfig(configStore(fx.root), { includeKit: false, runtime: false });
  assert.deepEqual(before.config.maintainers, ["alice"]);
  const r = refreshRepoBase(fx.root, fx.dir, { gh: fx.gh });
  assert.deepEqual(r, { branch: "main", sha: tip });
  assert.deepEqual(readRepoBase(fx.dir), { branch: "main", sha: tip });
  const after = resolveConfig(configStore(fx.root), { includeKit: false, runtime: false });
  assert.deepEqual(after.config.maintainers, ["renamed"]);
  assert.match(explain(after, "maintainers").chain.at(-1).file, new RegExp(`^origin/main@${tip.slice(0, 12)}:`));
});

test("#2247 AC-5: a refresh from the old commit to the renamed config keeps the effective values and reports the new path and commit", (t) => {
  // The old base is an independent copy of the file before the rename (it still holds the machine keys). The new base
  // is the real renamed file of this repository: a label or key that the rename drops shows in the comparison.
  const before0 = fs.readFileSync(new URL("./fixtures/repo-config-before-rename.yml", import.meta.url), "utf8");
  const renamed = fs.readFileSync(new URL("../.github/apm/config.yml", import.meta.url), "utf8");
  const fx = fixture(t);
  git(fx.root, "mv", REPO_CONFIG_PATH, LEGACY_REPO_CONFIG_PATH);
  fs.writeFileSync(path.join(fx.root, LEGACY_REPO_CONFIG_PATH), before0);
  git(fx.root, "commit", "-qam", "old path");
  git(fx.root, "rm", "-q", LEGACY_REPO_CONFIG_PATH);
  fs.mkdirSync(path.dirname(path.join(fx.root, REPO_CONFIG_PATH)), { recursive: true });
  fs.writeFileSync(path.join(fx.root, REPO_CONFIG_PATH), renamed);
  git(fx.root, "add", "-A");
  git(fx.root, "commit", "-qm", "rename");
  git(fx.root, "push", "-q", "origin", "main");
  const tip = git(fx.root, "rev-parse", "HEAD");
  const oldCommit = git(fx.root, "rev-parse", "HEAD~1");
  git(fx.root, "reset", "-q", "--hard", oldCommit); // the primary checkout is behind, as before the base refresh
  writeRepoBase(fx.dir, { branch: "main", sha: oldCommit });
  // The machine is migrated: no `active` file, a settings.yml and a machine profile hold the machine values (as after
  // `migrate --apply`). Values differ from the defaults, so a value that reverts shows in the comparison.
  const store = configStore(fx.root);
  fs.rmSync(store.activeFile, { force: true });
  fs.mkdirSync(machineProfilesDir(), { recursive: true });
  fs.writeFileSync(path.join(machineProfilesDir(), "top3.yml"), "dispatch:\n  provider: claude\n  capacity:\n    implementer: 3\nreview:\n  maxReviewers: 3\n");
  fs.writeFileSync(settingsPath(), "report: {language: en}\nidentity: app\nquota:\n  enabled: true\n  pausePercent: 85\nnotify: [say, \"{message}\"]\nschedule:\n  intervalMinutes: 7\nprofiles:\n  default: top3\n");
  assert.throws(() => loadConfig(fx.root), { code: "REPO_BASE_INVALID", message: E1 });
  const before = resolveConfig(store, { runtime: false, local: true });
  assert.deepEqual(before.errors, []);
  assert.equal(before.config.quota.pausePercent, 85);
  assert.equal(before.config.dispatch.capacity.implementer, 3);
  assert.match(explain(before, "maintainers").chain.at(-1).file, new RegExp(`^origin/main@${oldCommit.slice(0, 12)}:\\.github/apm\\.example\\.yml$`));
  assert.deepEqual(refreshRepoBase(fx.root, fx.dir, { gh: fx.gh }), { branch: "main", sha: tip });
  const after = resolveConfig(store, { runtime: false });
  assert.deepEqual(after.errors, []);
  // `testContainer` selects the test runner of this repository. A runner experiment adds or removes it in the real
  // file, so the comparison leaves it out.
  // `guidance` is repository text that the old copy never had, so the comparison leaves it out too. So does `handoverRulesExperiment`.
  // `verification[].browser` and `docSkills.zh` were added after the rename: the old copy has neither, so the comparison leaves them out.
  const withoutBrowser = (entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "browser"));
  const withoutZhDocSkill = (docSkills) => Object.fromEntries(Object.entries(docSkills || {}).filter(([key]) => key !== "zh"));
  const withoutRunner = (config) => Object.fromEntries(Object.entries({ ...config, docSkills: withoutZhDocSkill(config.docSkills), verification: config.verification.map(withoutBrowser) }).filter(([key]) => !["testContainer", "guidance", "handoverRulesExperiment"].includes(key)));
  assert.deepEqual(withoutRunner(after.config), withoutRunner(before.config), "the whole effective config is the same after the rename");
  assert.match(explain(after, "maintainers").chain.at(-1).file, new RegExp(`^origin/main@${tip.slice(0, 12)}:\\.github/apm/config\\.yml$`));
});

test("AC-1: a ref moved in the checkout is not recorded, and a failed fetch keeps the previous record", (t) => {
  const fx = fixture(t);
  const forged = (() => {
    fs.writeFileSync(path.join(fx.root, REPO_CONFIG_PATH), withMaintainer("forged"));
    git(fx.root, "commit", "-qam", "local only");
    return git(fx.root, "rev-parse", "HEAD");
  })();
  git(fx.root, "update-ref", "refs/remotes/origin/main", forged);
  assert.equal(refreshRepoBase(fx.root, fx.dir, { gh: fx.gh }).sha, fx.old, "the fetched tip, not the moved ref");
  git(fx.root, "remote", "set-url", "origin", path.join(fx.root, "no-such-origin"));
  const r = refreshRepoBase(fx.root, fx.dir, { gh: fx.gh });
  assert.ok(r.error, "the fetch failed");
  assert.equal(readRepoBase(fx.dir).sha, fx.old);
});

test("AC-1: a tag named like the branch is not recorded, and FETCH_HEAD (shared with the engine) is not read", (t) => {
  const fx = fixture(t);
  const tip = fx.push(withMaintainer("renamed"));
  fs.writeFileSync(path.join(fx.root, REPO_CONFIG_PATH), withMaintainer("forged"));
  git(fx.root, "commit", "-qam", "agent commit");
  git(fx.root, "tag", "main");
  git(fx.root, "push", "-q", "origin", "refs/tags/main");
  git(fx.root, "tag", "-d", "main");
  const forged = git(fx.root, "rev-parse", "HEAD");
  // Another fetch of the same checkout (the engine's PR fetch) leaves its commit in FETCH_HEAD.
  git(fx.root, "fetch", "-q", "origin", "refs/tags/main");
  assert.equal(git(fx.root, "rev-parse", "FETCH_HEAD"), forged);
  assert.equal(refreshRepoBase(fx.root, fx.dir, { gh: fx.gh }).sha, tip);
  assert.equal(readRepoBase(fx.dir).sha, tip);
});

test("AC-3: a dispatch-wide resume refreshes the record, a provider resume does not, a failure only warns", (t) => {
  const fx = fixture(t);
  const store = configStore(fx.root);
  const tip = fx.push(withMaintainer("renamed"));
  store.addRuntime({ kind: "pause", provider: "agy", by: "alice" });
  const viaProvider = resume(store, { provider: "agy", by: "alice", refresh: () => refreshRepoBase(fx.root, fx.dir, { gh: fx.gh }) });
  assert.equal(readRepoBase(fx.dir).sha, fx.old);
  assert.doesNotMatch(viaProvider.out, /recorded/);
  store.addRuntime({ kind: "pause", by: "alice" });
  const all = resume(store, { by: "alice", refresh: () => refreshRepoBase(fx.root, fx.dir, { gh: fx.gh }) });
  assert.equal(readRepoBase(fx.dir).sha, tip);
  assert.match(all.out, new RegExp(`resumed: dispatch\\nrecorded origin/main@${tip.slice(0, 12)}`));
  store.addRuntime({ kind: "pause", by: "alice" });
  const failing = resume(store, { by: "alice", refresh: () => ({ error: "unreachable" }) });
  assert.match(failing.out, /resumed: dispatch\nwarning: .*unreachable/);
  assert.equal(store.runtime({ kind: "pause" }).length, 0, "the resume still happened");
});

test("only an invalid recorded layer triggers refresh for invalid trusted domains", (t) => {
  const fx = fixture(t);
  const store = configStore(fx.root);
  const entry = { id: "bad", kind: "override", key: "permissions.trustedDomains", value: ["com"] };
  const write = () => fs.writeFileSync(store.runtimeFile, JSON.stringify({ version: 1, entries: [entry] }));
  write();
  assert.ok(resolveConfig(store).warnings.some((warning) => warning.includes(entry.key)));
  assert.ok(!loadConfig(fx.root).permissions.trustedDomains.includes("com"));
  entry.until = "2000-01-01T00:00:00Z";
  write();
  assert.ok(!loadConfig(fx.root).permissions.trustedDomains.includes("com"));

  const sha = fx.push(BASE + "\npermissions: { trustedDomains: [com] }\n");
  writeRepoBase(fx.dir, { branch: "main", sha });
  assert.throws(() => loadConfig(fx.root), (e) =>
    e.code === "REPO_BASE_INVALID" && e.message.includes(entry.key) && e.message.includes("apm-flow resume"));
});

// The tick's config step (loadWithBaseRefresh) moves an invalid recorded base.
const BAD = "intake: [unclosed\n";
function invalidBase(t) {
  const fx = fixture(t);
  const bad = fx.push(BAD);
  writeRepoBase(fx.dir, { branch: "main", sha: bad });
  const refresh = () => refreshRepoBase(fx.root, fx.dir, { gh: fx.gh });
  return { ...fx, bad, refresh, load: () => loadConfig(fx.root) };
}

test("AC-4: an invalid config at the recorded base fails with a code and a first line that names the commit and the hand command", (t) => {
  const fx = invalidBase(t);
  assert.throws(fx.load, (e) => {
    assert.equal(e.code, "REPO_BASE_INVALID");
    assert.deepEqual(e.base, { branch: "main", sha: fx.bad });
    const first = e.message.split("\n")[0];
    assert.match(first, new RegExp(`origin/main@${fx.bad.slice(0, 12)}`));
    assert.match(first, /apm-flow resume/);
    return true;
  });
});

test("AC-1, AC-6: a fix on origin is recorded by the tick's config step and the config loads", (t) => {
  const fx = invalidBase(t);
  const tip = fx.push(withMaintainer("renamed"));
  const r = loadWithBaseRefresh(fx.load, fx.root, fx.dir, { refresh: fx.refresh });
  assert.deepEqual(r.refreshed, { from: fx.bad, to: tip, branch: "main" });
  assert.deepEqual(r.config.maintainers, ["renamed"]);
  assert.equal(readRepoBase(fx.dir).sha, tip);
});

test("AC-2, AC-6: with no new origin commit the record stays, a forged ref is not used, and the error is thrown with the hint", (t) => {
  const fx = invalidBase(t);
  fs.writeFileSync(path.join(fx.root, REPO_CONFIG_PATH), BASE);
  git(fx.root, "commit", "-qam", "local fix");
  git(fx.root, "update-ref", "refs/remotes/origin/main", git(fx.root, "rev-parse", "HEAD"));
  assert.throws(() => loadWithBaseRefresh(fx.load, fx.root, fx.dir, { refresh: fx.refresh }), (e) => e.code === "REPO_BASE_INVALID" && /apm-flow resume/.test(e.message.split("\n")[0]));
  assert.equal(readRepoBase(fx.dir).sha, fx.bad);
});

test("AC-2: a failed refresh keeps the record and adds its error to the thrown one", (t) => {
  const fx = invalidBase(t);
  assert.throws(() => loadWithBaseRefresh(fx.load, fx.root, fx.dir, { refresh: () => ({ error: "unreachable" }) }), /not valid YAML[\s\S]*unreachable/);
  assert.equal(readRepoBase(fx.dir).sha, fx.bad);
});

test("AC-3: a valid load fetches nothing, and an error without the code is not retried", (t) => {
  const fx = fixture(t);
  const refresh = () => assert.fail("no refresh");
  assert.equal(loadWithBaseRefresh(() => loadConfig(fx.root), fx.root, fx.dir, { refresh }).refreshed, null);
  assert.throws(() => loadWithBaseRefresh(() => { throw new Error("other"); }, fx.root, fx.dir, { refresh }), /other/);
});

test("a valid repository layer with an invalid profile is a plain error: no code, no refresh", (t) => {
  const fx = fixture(t);
  fs.writeFileSync(configStore(fx.root).machineProfileFile("default"), "dispatch: 5\n");
  const refresh = () => assert.fail("no refresh");
  assert.throws(() => loadWithBaseRefresh(() => loadConfig(fx.root), fx.root, fx.dir, { refresh }), (e) => e.code === undefined && /is invalid/.test(e.message));
});

test("the last line of the error, the only one the engine host shows, names the recorded commit and apm-flow resume", (t) => {
  const fx = invalidBase(t);
  fx.push("maintainers: 5\n"); // a valid mapping whose value fails validation: the message has more than one line
  const bad = git(fx.root, "rev-parse", "HEAD");
  writeRepoBase(fx.dir, { branch: "main", sha: bad });
  const shown = (e) => {
    try {
      parseTick("", e.message);
    } catch (x) {
      return x.message;
    }
    return "";
  };
  for (const refresh of [() => ({ sha: bad, branch: "main" }), () => ({ error: "unreachable" })]) {
    try {
      loadWithBaseRefresh(fx.load, fx.root, fx.dir, { refresh });
      assert.fail("must throw");
    } catch (e) {
      assert.equal(e.code, "REPO_BASE_INVALID");
      assert.ok(e.message.split("\n").length > 1, "a multi-line message");
      assert.match(shown(e), new RegExp(`origin/main@${bad.slice(0, 12)}.*apm-flow resume`));
    }
  }
});

test("AC-5: doctor names the recorded commit and apm-flow resume for an invalid base", (t) => {
  const fx = invalidBase(t);
  const c = configChecks(fx.root).results.find((r) => r.id === "config");
  assert.equal(c.ok, false);
  assert.match(c.fix, new RegExp(`${fx.bad.slice(0, 12)}.*apm-flow resume`));
});
