import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { baseVersion, buildCommit, ciVersion, devVersion, sameBuild, SEMVER } from "../workflow/lib/devversion.mjs";

test("CI version preserves the patch, run number and hash in both formats", () => {
  const input = { packageVersion: "1.2.4", runNumber: "128", hash: "0123456" };
  assert.deepEqual(ciVersion(input), {
    tag: "v1.2.4.128.0123456",
    version: "1.2.4-ci.128.g0123456",
  });
  assert.throws(() => ciVersion({ ...input, runNumber: "0128" }), /run number/);
});

test("dev version: the full base version, then the commits since it and the short hash", () => {
  assert.equal(devVersion({ tag: "v0.5.0", packageVersion: "0.5.0", count: 13, hash: "0211f54" }), "0.5.0-13.0211f54");
  assert.equal(devVersion({ tag: "v0.6.2", packageVersion: "0.6.2", count: 1, hash: "ABCDEF1" }), "0.6.2-1.abcdef1");
  // No release tag yet: package.json's version is the base.
  assert.equal(devVersion({ tag: null, packageVersion: "0.5.0", count: 40, hash: "1a2b3c4" }), "0.5.0-40.1a2b3c4");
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

test("pack-main: stamps a copy of HEAD and leaves the working tree and package.json untouched", () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-packmain-")));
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
  const pack = (...args) => execFileSync(process.execPath, [script, ...args], {
    cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  const ci = JSON.parse(pack("--run-number", "128"));
  try {
    assert.equal(ci.tag, `v0.5.0.128.${hash}`);
    assert.equal(path.basename(ci.archive), `demo-0.5.0-ci.128.g${hash}.tgz`);
    const packed = execFileSync("tar", ["-xOf", ci.archive, "package/package.json"], { encoding: "utf8" });
    assert.equal(JSON.parse(packed).version, `0.5.0-ci.128.g${hash}`);
    git("tag", ci.tag);
  } finally {
    fs.rmSync(path.dirname(path.dirname(ci.archive)), { recursive: true, force: true });
  }
  const tgz = pack();
  try {
    assert.match(tgz, new RegExp(`demo-0\\.5\\.0-2\\.g?${hash}\\.tgz$`));
    assert.ok(fs.existsSync(tgz));
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version, "0.5.0");
    assert.equal(git("status", "--porcelain"), "");
  } finally {
    fs.rmSync(path.dirname(path.dirname(tgz)), { recursive: true, force: true });
  }
  git("tag", "v0.5.0-preview");
  git("checkout", "v0.5.0");
  const release = pack();
  try {
    assert.equal(path.basename(release), "demo-0.5.0.tgz");
  } finally {
    fs.rmSync(path.dirname(path.dirname(release)), { recursive: true, force: true });
  }
});

test("build commit and same build: commits decide when both are known, release bases otherwise", () => {
  assert.equal(buildCommit("0.7.1-ci.1336.g57bf59e"), "57bf59e");
  assert.equal(buildCommit("0.7.1-23.gabc1234"), "abc1234");
  assert.equal(buildCommit("0.7.1-23.abc1234"), "abc1234");
  assert.equal(buildCommit("0.7.1"), null);
  assert.equal(buildCommit(null), null);
  const ci = "0.7.1-ci.1336.g57bf59e";
  assert.equal(sameBuild(ci, { version: "0.7.1", commit: "57bf59e" }), true);
  assert.equal(sameBuild(ci, { version: "0.7.1", commit: "57bf59e1234" }), true);
  assert.equal(sameBuild(ci, { version: "0.7.1", commit: "8d3b3e3" }), false);
  assert.equal(sameBuild("0.7.1", { version: "0.7.1-ci.9.g8d3b3e3", commit: "8d3b3e3" }), true);
  assert.equal(sameBuild("0.7.1", { version: "0.7.2" }), false);
  assert.equal(sameBuild(ci, { version: "0.7.1" }), true);
});
