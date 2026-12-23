#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { sameName } from "../shared/helpers.mjs";

const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const firstRelease = "0.6.0";

function parts(version) {
  const match = stable.exec(version);
  if (!match) throw new Error(`Expected a release version X.Y.Z without a suffix, got ${version}`);
  return match.slice(1).map(BigInt);
}

export function releaseKind(previous, proposed) {
  const [major, minor, patch] = parts(previous);
  const [nextMajor, nextMinor, nextPatch] = parts(proposed);
  if (nextMajor === major && nextMinor === minor && nextPatch === patch + 1n) return "patch";
  if (nextMajor === major && nextMinor === minor + 1n && nextPatch === 0n) return "minor";
  throw new Error(`After ${previous}, use ${major}.${minor}.${patch + 1n} or an owner-authorized ${major}.${minor + 1n}.0, got ${proposed}`);
}

export function hasMinorAuthorization(owner, version, reviews) {
  const decision = reviews.findLast(({ user, state }) =>
    user?.type === "User" && sameName(user.login, owner)
      && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(state));
  return decision?.state === "APPROVED" && decision.body?.trim() === `/release-minor ${version}`;
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const gh = (...args) => JSON.parse(execFileSync("gh", args, { encoding: "utf8" }));
const api = (endpoint) => gh("api", "--paginate", "--slurp", endpoint).flat();
const versionAt = (ref) => JSON.parse(git("show", `${ref}:package.json`)).version;

function baseline(ref) {
  const tag = git("tag", "--sort=-version:refname", "--merged", ref, "--list", "v*")
    .split("\n").find((name) => stable.test(name.slice(1)));
  if (!tag || !git("tag", "--merged", ref, "--list", `v${firstRelease}`)) {
    throw new Error(`Fetch release tags: v${firstRelease} must be in the base history`);
  }
  return tag.slice(1);
}

function check(base, version, pr) {
  const previous = baseline(base);
  const kind = releaseKind(previous, version);
  if (kind === "minor" && pr) {
    const { owner } = gh("repo", "view", "--json", "owner");
    if (!hasMinorAuthorization(owner.login, version, api(`repos/{owner}/{repo}/pulls/${pr}/reviews`))) {
      throw new Error(`Only @${owner.login} can authorize ${version}: approve with review body /release-minor ${version} on PR #${pr}`);
    }
  }
  return kind;
}

function publishingCommit(ref, version) {
  for (const commit of git("log", "--first-parent", "--format=%H", ref, "--", "package.json").split("\n")) {
    const parent = git("rev-parse", `${commit}^1`);
    if (versionAt(parent) !== version) return { commit, parent };
  }
  throw new Error(`No version bump commit found for ${version}`);
}

function main([mode, base, head, pr]) {
  if (mode === "pr" && base && head && (!pr || /^[1-9]\d*$/.test(pr))) {
    const version = versionAt(head);
    if (version !== versionAt(git("merge-base", base, head))) {
      console.log(`Release policy: ${version} (${check(base, version, pr)})`);
    }
    return;
  }
  if (mode === "publish" && base && !head) {
    const version = versionAt(base);
    const { commit, parent } = publishingCommit(base, version);
    const prs = api(`repos/{owner}/{repo}/commits/${commit}/pulls`)
      .filter(({ merged_at, merge_commit_sha, base }) =>
        merged_at && merge_commit_sha === commit && base?.ref === "main");
    if (prs.length !== 1) throw new Error(`Expected one merged release PR for ${commit}, found ${prs.length}`);
    check(parent, version, prs[0].number);
    console.log(commit);
    return;
  }
  throw new Error("Usage: check-release.mjs pr <base> <head> [pr-number] | publish <main-commit>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`Release policy: ${error.message}`);
    process.exitCode = 1;
  }
}
