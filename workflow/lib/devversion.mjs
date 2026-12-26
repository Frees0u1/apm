// The version of a local prerelease build of main: <base>-<count>.<hash>, where base is the full version of
// the latest release tag (v<major>.<minor>.<patch>), count is the number of commits on main since that tag, and
// hash is the built commit's short hash. Only a release PR (a version bump the Release workflow tags) moves the
// base; nothing is committed per merge, so concurrent PRs never conflict on package.json.
// At the release commit itself, use the stable version. scripts/pack-main.mjs supplies the tag and commit count.
// CI publishes no prerelease. Old CI prerelease stamps (X.Y.Z-ci.<run>.g<hash>) can still be installed, so
// baseVersion and buildCommit below still read them.

// A numeric prerelease identifier with a leading zero is not valid semver, and a short hash can be all digits.
const identifier = (hash) => (/^0\d+$/.test(hash) ? `g${hash}` : hash);

// tag: "v0.5.0" or null (no release yet: package.json's version is the base); count: commits since it; hash: short hash.
export function devVersion({ tag = null, packageVersion, count, hash }) {
  const base = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag || "") || /^(\d+)\.(\d+)\.(\d+)/.exec(packageVersion || "");
  if (!base) throw new Error(`no base version: tag ${tag}, package.json ${packageVersion}`);
  if (!Number.isInteger(count) || count < 0) throw new Error(`commit count must be a non-negative integer, got ${count}`);
  if (!/^[0-9a-f]{7,40}$/i.test(hash || "")) throw new Error(`hash must be a short git hash, got ${hash}`);
  if (count === 0 && tag === `v${packageVersion}` && /^v\d+\.\d+\.\d+$/.test(tag)) return packageVersion;
  return `${base[1]}.${base[2]}.${base[3]}-${count}.${identifier(hash.toLowerCase())}`;
}

export const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

// The release base of a version: "0.7.1" from "0.7.1", "0.7.1-ci.1336.g57bf59e" or "0.7.1-23.gabc1234".
// Drift checks compare bases, not full versions: the engine (a git checkout, plain X.Y.Z) and the CLI (a local
// prerelease tarball X.Y.Z-NN.HASH, or an old CI one X.Y.Z-ci.NNN.gHASH) are legitimately different builds of one
// base, so no single stamp could ever equal both full versions. Unparseable input passes through unchanged, so a
// non-semver stamp still drifts against anything but itself.
export function baseVersion(v) {
  const m = /^(\d+\.\d+\.\d+)/.exec(v || "");
  return m ? m[1] : v;
}

// The commit a dev build or an old CI build was made from: "57bf59e" from "0.7.1-23.g57bf59e" or
// "0.7.1-ci.1336.g57bf59e" (devVersion may omit the "g" for a hash with a leading digit); null for a release or
// any other version.
export function buildCommit(v) {
  const m = /-ci\.\d+\.g([0-9a-f]{7,40})$/.exec(v || "") || /-\d+\.g?([0-9a-f]{7,40})$/.exec(v || "");
  return m ? m[1] : null;
}

// Whether a stamped version and a running build are the same build. Both with a known commit: the commits agree.
// Either without one (a release, or a build that cannot name its commit): the release bases agree.
function sameBuild(stamp, { version, commit = null }) {
  const stamped = stamp.commit || buildCommit(stamp.version);
  if (stamped && commit) return commit.startsWith(stamped) || stamped.startsWith(commit);
  return baseVersion(stamp.version) === baseVersion(version);
}

// How a stamped build (installed skills, the running engine's engine.json) relates to a running build.
// stamp and build: { version, commit?, contract? }; contract is the kit contract (kitContract in skills.mjs).
// "same": one build. "build": two builds of one kit contract, which work together. "contract": they do not.
// Without a contract on both sides (a stamp from before the contract) only the same build is known to work.
export function compat(stamp, build) {
  const same = sameBuild(stamp, build);
  if (stamp.contract && build.contract) return stamp.contract !== build.contract ? "contract" : same ? "same" : "build";
  return same ? "same" : "contract";
}

// Where a stamped version (installed skills, the running engine's engine.json) stands against the running build, for the
// gates that may go on with an older one (workflow/spec/engine.md, "Version gates"). Returns "same", "older", "newer",
// "major" (another major version) or "unknown" (a version that does not parse). Order: release base X.Y.Z, then the
// commit count of a dev build (X.Y.Z-<n>.<hash>); a release and an old CI build count as 0. Two different builds with
// equal keys cannot be ordered, so they are "unknown": the caller fails closed.
// Only the three formats that this kit writes parse: a release `X.Y.Z`, a dev build `X.Y.Z-<n>.<hash>` and an old CI
// build `X.Y.Z-ci.<n>.g<hash>`. Any other suffix is "unknown".
const KEY = /^(\d+)\.(\d+)\.(\d+)(?:-(?:(\d+)\.g?[0-9a-f]{7,40}|ci\.\d+\.g[0-9a-f]{7,40}))?$/;
const keyOf = (v) => {
  const m = KEY.exec(v || "");
  return m ? { parts: [Number(m[1]), Number(m[2]), Number(m[3])], count: m[4] === undefined ? 0 : Number(m[4]) } : null;
};

// The same order on the release base X.Y.Z alone: a build that differs only in its commit count or its stamp format is "same".
function baseRelation(stamped, running) {
  const a = keyOf(stamped);
  const b = keyOf(running);
  if (!a || !b) return "unknown";
  if (a.parts[0] !== b.parts[0]) return "major";
  for (let i = 1; i < 3; i += 1) if (a.parts[i] !== b.parts[i]) return a.parts[i] < b.parts[i] ? "older" : "newer";
  return "same";
}

export function versionRelation(stamped, running) {
  const base = baseRelation(stamped, running);
  if (base !== "same") return base;
  const a = keyOf(stamped);
  const b = keyOf(running);
  if (a.count !== b.count) return a.count < b.count ? "older" : "newer";
  return stamped === running ? "same" : "unknown";
}

// Whether a stamped build (installed skills, the engine's engine.json) may run with this build. stamp and build:
// { version, commit?, contract? }. "ok": the same build, or another build of one kit contract on the same release base.
// "older": another contract, but an older build of the same major version, which still works (a warning). "blocked": a
// newer release base, another major version, a version that does not parse, or another contract that is not older. A
// kit contract that matches does not excuse a newer or unreadable version.
export function stampStatus(stamp, build) {
  const base = baseRelation(stamp.version, build.version);
  if (base === "newer" || base === "major" || base === "unknown") return "blocked";
  if (compat(stamp, build) !== "contract") return "ok";
  return versionRelation(stamp.version, build.version) === "older" ? "older" : "blocked";
}
