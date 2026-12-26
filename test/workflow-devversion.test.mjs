import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { baseVersion, buildCommit, compat, devVersion, SEMVER, stampStatus, versionRelation } from "../workflow/lib/devversion.mjs";

test("dev version: the full base version, then the commits since it and the short hash", () => {
  assert.equal(devVersion({ tag: "v0.5.0", packageVersion: "0.5.0", count: 13, hash: "0211f54" }), "0.5.0-13.0211f54");
  assert.equal(devVersion({ tag: "v0.6.2", packageVersion: "0.6.2", count: 1, hash: "ABCDEF1" }), "0.6.2-1.abcdef1");
  // No release tag yet: package.json's version is the base.
  assert.equal(devVersion({ tag: null, packageVersion: "0.5.0", count: 40, hash: "1a2b3c4" }), "0.5.0-40.1a2b3c4");
});

test("version relation: older and same go on; newer, another major version and unparseable fail closed (#2093)", () => {
  assert.equal(versionRelation("0.7.0", "0.7.1"), "older");
  assert.equal(versionRelation("0.6.9", "0.7.0"), "older");
  assert.equal(versionRelation("0.7.2", "0.7.1"), "newer");
  assert.equal(versionRelation("0.7.1", "0.7.1"), "same");
  // Dev builds order by the commits since the release; a release is the start of its own count.
  assert.equal(versionRelation("0.7.3-54.411a4a2", "0.7.3-60.abcdef1"), "older");
  assert.equal(versionRelation("0.7.3", "0.7.3-1.abcdef1"), "older");
  assert.equal(versionRelation("0.7.3-60.abcdef1", "0.7.3"), "newer");
  assert.equal(versionRelation("0.7.3-54.411a4a2", "0.7.3-54.411a4a2"), "same");
  assert.equal(versionRelation("1.0.0", "0.7.1"), "major");
  assert.equal(versionRelation("0.7.1", "1.0.0"), "major");
  assert.equal(versionRelation("garbage", "0.7.1"), "unknown");
  assert.equal(versionRelation(null, "0.7.1"), "unknown");
  assert.equal(versionRelation("0.7.1", undefined), "unknown");
  // Two different builds that cannot be ordered (one base, no commit count) are not "older".
  assert.equal(versionRelation("0.7.1-ci.5.gabcdef1", "0.7.1"), "unknown");
  // A suffix of another format is unparseable, not older.
  for (const bad of ["0.7.0-", "0.7.0-ci.bad", "0.7.0-beta", "0.7.0-5.zzzzzzz", "0.7.0-5.abc", "0.7.0+build"]) assert.equal(versionRelation(bad, "0.7.1"), "unknown", bad);
});

test("stamp status: a matching kit contract excuses only another build of one release base (#2093)", () => {
  const run = { version: "0.7.1", commit: "1111111", contract: "c1" };
  const stamp = (version, contract = "c1", commit = "2222222") => ({ version, commit, contract });
  assert.equal(stampStatus(stamp("0.7.1"), run), "ok");
  assert.equal(stampStatus(stamp("0.7.1-5.2222222"), run), "ok");
  assert.equal(stampStatus(stamp("0.7.0"), run), "ok", "an older base of the same contract works");
  // The same contract does not excuse a newer base, another major version or an unparseable stamp.
  for (const v of ["0.7.2", "0.8.0", "1.0.0", "garbage", "0.7.1-"]) assert.equal(stampStatus(stamp(v), run), "blocked", v);
  // Another contract: older warns, anything else is blocked.
  assert.equal(stampStatus(stamp("0.7.0", "c0"), run), "older");
  for (const v of ["0.7.2", "1.0.0", "garbage"]) assert.equal(stampStatus(stamp(v, "c0"), run), "blocked", v);
  assert.equal(stampStatus(stamp("0.7.1-ci.5.gabcdef1", "c0"), run), "blocked", "two builds that cannot be ordered");
});

test("dev version: the tagged release has a plain version", () => {
  assert.equal(devVersion({ tag: "v0.6.2", packageVersion: "0.6.2", count: 0, hash: "abcdef1" }), "0.6.2");
  assert.equal(devVersion({ tag: "v0.6.2", packageVersion: "0.6.3", count: 0, hash: "abcdef1" }), "0.6.2-0.abcdef1");
});

test("dev version: every result is valid semver, even when the hash is all digits with a leading zero", () => {
  for (const hash of ["0211f54", "0123456", "1234567", "abcdefa", "0000000"]) {
    const v = devVersion({ tag: "v0.5.0", packageVersion: "0.5.0", count: 3, hash });
    assert.match(v, SEMVER, v);
  }
  assert.equal(devVersion({ tag: "v0.5.0", packageVersion: "0.5.0", count: 3, hash: "0123456" }), "0.5.0-3.g0123456");
});

test("base version: strips CI and dev build suffixes, passes the rest through", () => {
  assert.equal(baseVersion("0.7.1"), "0.7.1");
  assert.equal(baseVersion("0.7.1-ci.1336.g57bf59e"), "0.7.1");
  assert.equal(baseVersion("0.7.1-23.gabc1234"), "0.7.1");
  assert.equal(baseVersion("garbage"), "garbage");
  assert.equal(baseVersion(null), null);
});

test("dev version: bad input is an error, not a wrong version", () => {
  assert.throws(() => devVersion({ tag: null, packageVersion: "", count: 1, hash: "abcdef1" }), /no base version/);
  assert.throws(() => devVersion({ tag: "v0.5.0", packageVersion: "0.5.0", count: -1, hash: "abcdef1" }), /commit count/);
  assert.throws(() => devVersion({ tag: "v0.5.0", packageVersion: "0.5.0", count: 1, hash: "xyz" }), /short git hash/);
});

test("pack-main: stamps a copy of HEAD and leaves the working tree and package.json untouched", (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-packmain-")));
  // The archives go to a folder of this test, so parallel test runs never share a file.
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-packout-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "demo", version: "0.5.0", files: ["a.txt"] }));
  fs.writeFileSync(path.join(repo, "a.txt"), "hi");
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  git("tag", "v0.5.0");
  fs.writeFileSync(path.join(repo, "a.txt"), "hi again");
  git("commit", "-qam", "two");
  fs.writeFileSync(path.join(repo, "a.txt"), "hi three");
  git("commit", "-qam", "three");
  const hash = git("rev-parse", "--short=7", "HEAD");
  const script = path.resolve(import.meta.dirname, "..", "scripts", "pack-main.mjs");
  const pack = (...args) => execFileSync(process.execPath, [script, "--out", outDir, ...args], {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  // An old CI prerelease tag (vX.Y.Z.<run>.<hash>) on HEAD is not a release: the count still starts at v0.5.0.
  git("tag", `v0.5.0.128.${hash}`);
  const tgz = pack();
  try {
    assert.equal(path.dirname(tgz), outDir, "--out decides where the archive goes");
    assert.match(path.basename(tgz), new RegExp(`^demo-0\\.5\\.0-2\\.g?${hash}\\.tgz$`));
    assert.ok(fs.existsSync(tgz));
    const packed = execFileSync("tar", ["-xOf", tgz, "package/package.json"], { encoding: "utf8" });
    assert.match(JSON.parse(packed).version, new RegExp(`^0\\.5\\.0-2\\.g?${hash}$`));
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version, "0.5.0");
    assert.equal(git("status", "--porcelain"), "");
  } finally {
    fs.rmSync(tgz, { force: true });
  }
  git("tag", "v0.5.0-preview");
  git("checkout", "v0.5.0");
  const release = pack();
  try {
    assert.equal(path.basename(release), "demo-0.5.0.tgz");
  } finally {
    fs.rmSync(release, { force: true });
  }
});

test("build commit and compat: the kit contract decides when both sides carry one, the build otherwise", () => {
  assert.equal(buildCommit("0.7.1-ci.1336.g57bf59e"), "57bf59e");
  assert.equal(buildCommit("0.7.1-23.gabc1234"), "abc1234");
  assert.equal(buildCommit("0.7.1-23.abc1234"), "abc1234");
  assert.equal(buildCommit("0.7.1"), null);
  assert.equal(buildCommit(null), null);
  const ci = "0.7.1-ci.1336.g57bf59e";
  // No contract on a side (a stamp from before the contract): only the same build works; commits decide, else bases.
  assert.equal(compat({ version: ci }, { version: "0.7.1", commit: "57bf59e" }), "same");
  assert.equal(compat({ version: ci }, { version: "0.7.1", commit: "57bf59e1234" }), "same");
  assert.equal(compat({ version: ci }, { version: "0.7.1", commit: "8d3b3e3" }), "contract");
  assert.equal(compat({ version: "0.7.1" }, { version: "0.7.1-ci.9.g8d3b3e3", commit: "8d3b3e3" }), "same");
  assert.equal(compat({ version: "0.7.1" }, { version: "0.7.2" }), "contract");
  assert.equal(compat({ version: ci }, { version: "0.7.1" }), "same");
  assert.equal(compat({ version: ci, contract: "aaa" }, { version: "0.7.1", commit: "8d3b3e3" }), "contract");
  // Both carry a contract: another commit of one contract works together; another contract does not, even at one commit.
  assert.equal(compat({ version: ci, contract: "aaa" }, { version: "0.7.1", commit: "8d3b3e3", contract: "aaa" }), "build");
  assert.equal(compat({ version: "0.7.0", contract: "aaa" }, { version: "0.7.1", contract: "aaa" }), "build");
  assert.equal(compat({ version: ci, contract: "aaa" }, { version: "0.7.1", commit: "57bf59e", contract: "aaa" }), "same");
  assert.equal(compat({ version: ci, contract: "aaa" }, { version: "0.7.1", commit: "57bf59e", contract: "bbb" }), "contract");
  // A stamp may name its commit apart from its version (engine.json: a checkout engine's plain version and HEAD).
  assert.equal(compat({ version: "0.7.1", commit: "57bf59e", contract: "aaa" }, { version: ci, commit: "57bf59e", contract: "aaa" }), "same");
});
