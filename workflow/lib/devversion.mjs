// The version of a build installed from a merge to main: <base>-<count>.<hash>, where base is the full version of
// the latest release tag (v<major>.<minor>.<patch>), count is the number of commits on main since that tag, and
// hash is the merged commit's short hash. Only a release PR (a version bump the Release workflow tags) moves the
// base; nothing is committed per merge, so concurrent PRs never conflict on package.json.
// At the release commit itself, use the stable version. scripts/pack-main.mjs supplies the tag and commit count.

export function ciVersion({ packageVersion, runNumber, hash }) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(packageVersion)) {
    throw new Error(`expected a release version X.Y.Z, got ${packageVersion}`);
  }
  if (!/^[1-9]\d*$/.test(runNumber)) throw new Error(`expected a CI run number, got ${runNumber}`);
  if (!/^[0-9a-f]{7,40}$/.test(hash)) throw new Error(`expected a short git hash, got ${hash}`);
  return {
    tag: `v${packageVersion}.${runNumber}.${hash}`,
    version: `${packageVersion}-ci.${runNumber}.g${hash}`,
  };
}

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
// Drift checks compare bases, not full versions: the engine (a git checkout, plain X.Y.Z) and the CLI (a CI
// prerelease tarball, X.Y.Z-ci.NNN.gHASH) are legitimately different builds of one base, so no single stamp
// could ever equal both full versions. Unparseable input passes through unchanged, so a non-semver stamp
// still drifts against anything but itself.
export function baseVersion(v) {
  const m = /^(\d+\.\d+\.\d+)/.exec(v || "");
  return m ? m[1] : v;
}

// The commit a CI or dev build was made from: "57bf59e" from "0.7.1-ci.1336.g57bf59e" or "0.7.1-23.g57bf59e"
// (devVersion may omit the "g" for a hash with a leading digit); null for a release or any other version.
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
