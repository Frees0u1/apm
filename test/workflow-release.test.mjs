import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { hasMinorAuthorization, releaseKind } from "../scripts/check-release.mjs";

test("formal releases move one patch or one minor and use plain SemVer", () => {
  assert.equal(releaseKind("0.6.0", "0.6.1"), "patch");
  assert.equal(releaseKind("0.6.9", "0.6.10"), "patch");
  assert.equal(releaseKind("0.6.10", "0.7.0"), "minor");
  assert.equal(releaseKind("0.7.0", "0.7.1"), "patch");

  for (const bad of ["0.6.0", "0.6.2", "0.5.1", "0.6.1-abc1234", "0.6.1+abc1234", "0.6.01", "0.7.1", "0.8.0", "1.0.0"]) {
    assert.throws(() => releaseKind("0.6.0", bad), undefined, bad);
  }
});

test("a minor requires the owner's explicit approval for exactly that version", () => {
  const review = {
    user: { login: "Maintainer", type: "User" },
    state: "APPROVED",
    body: "/release-minor 0.7.0",
  };
  const allowed = (reviews) => hasMinorAuthorization("maintainer", "0.7.0", reviews);
  assert.equal(allowed([review]), true);
  assert.equal(allowed([]), false);
  assert.equal(allowed([{ ...review, body: "" }]), false);
  assert.equal(allowed([{ ...review, body: "/release-minor 0.8.0" }]), false);
  assert.equal(allowed([{ ...review, state: "COMMENTED" }]), false);
  assert.equal(allowed([{ ...review, state: "DISMISSED" }]), false);
  assert.equal(allowed([review, { ...review, state: "CHANGES_REQUESTED" }]), false);
  assert.equal(allowed([review, { ...review, body: "Please explain", state: "COMMENTED" }]), true);
  assert.equal(allowed([{ ...review, user: { login: "agent", type: "User" } }]), false);
  assert.equal(allowed([{ ...review, user: { login: "maintainer", type: "Bot" } }]), false);
});

test("release workflow retries at the original bump and checks owner authorization before publishing", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "apm-release-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
  const commit = (version, description) => {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "apm", version, description }));
    git("add", "package.json");
    git("commit", "-qm", description);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const base = commit("0.6.0", "current release");
  git("tag", "v0.6.0");
  const bump = commit("0.7.0", "version bump");
  const current = commit("0.7.0", "metadata-only edit");
  writeFileSync(join(cwd, "gh"), `#!/bin/sh
case "$*" in
  *commits/${bump}/pulls) echo '[[{"number":12,"merged_at":"today","merge_commit_sha":"${bump}","base":{"ref":"main"}}]]' ;;
  *"repo view"*) echo '{"owner":{"login":"maintainer"}}' ;;
  *pulls/12/reviews) printf '%s\\n' "$TEST_RELEASE_REVIEWS" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const script = resolve(import.meta.dirname, "../scripts/check-release.mjs");
  const run = (args, reviews = []) => spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: "utf8", env: { ...process.env, PATH: `${cwd}:${process.env.PATH}`, TEST_RELEASE_REVIEWS: JSON.stringify([reviews]) },
  });
  const denied = run(["publish", current]);
  assert.equal(denied.status, 1, denied.stderr);
  assert.match(denied.stderr, /Only @maintainer can authorize 0\.7\.0/);
  const allowed = run(["publish", current], [{ user: { login: "maintainer", type: "User" }, state: "APPROVED", body: "/release-minor 0.7.0" }]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), bump);
  assert.equal(run(["pr", base, bump]).status, 0); // CI validates the sequence before the owner reviews.
  assert.equal(run(["pr", base, bump, "12"]).status, 1); // Landing also requires the owner's review.
});
