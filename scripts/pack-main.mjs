#!/usr/bin/env node
// Packs a stamped copy of HEAD and prints the .tgz path for local installs.
// CI passes --run-number to get the GitHub prerelease tag and its npm archive path as JSON.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { ciVersion, devVersion } from "../workflow/lib/devversion.mjs";
import { ignore } from "../shared/ignore.mjs";

const run = (cmd, args, cwd, stderr = "inherit") => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", stderr] }).trim();
const root = run("git", ["rev-parse", "--show-toplevel"], process.cwd());
const git = (...a) => run("git", a, root);

function localVersion(packageVersion, hash) {
  try {
    git("fetch", "--tags", "--quiet", "origin");
  } catch (e) {
    ignore("offline: the tags this clone already has decide", e);
  }
  let tag = null;
  try {
    tag = git("describe", "--tags", "--match", "v[0-9]*", "--exclude", "*-*", "--exclude", "*+*", "--exclude", "v*.*.*.*", "--abbrev=0", "HEAD");
  } catch (e) {
    ignore("no release tag reachable: count from the first commit", e);
  }
  const count = Number(git("rev-list", "--count", tag ? `${tag}..HEAD` : "HEAD"));
  const version = devVersion({ tag, packageVersion, count, hash });
  console.error(`${version} from ${tag ?? "(no tag)"} + ${count} commit(s) at ${hash}`);
  return version;
}

const { values } = parseArgs({ options: { "run-number": { type: "string" }, out: { type: "string" } } });
const hash = git("rev-parse", "--short=7", "HEAD");
const pkg = JSON.parse(git("show", "HEAD:package.json"));
const ci = values["run-number"] === undefined ? null : ciVersion({
  packageVersion: pkg.version, runNumber: values["run-number"], hash,
});
const version = ci?.version ?? localVersion(pkg.version, hash);

// The archive outlives the script (CI uploads it, hot-update installs it), so it goes to a
// folder (--out, default <tmpdir>/apm-pack). The staging directory below is removed on every path.
const out = path.resolve(values.out ?? path.join(os.tmpdir(), "apm-pack"));
fs.mkdirSync(out, { recursive: true });
let tgz;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "apm-pack-"));
try {
  const src = path.join(work, "src");
  fs.mkdirSync(src);
  git("archive", "--format=tar", "-o", path.join(work, "src.tar"), "HEAD");
  run("tar", ["-xf", path.join(work, "src.tar"), "-C", src], work);
  for (const f of ["package.json", "package-lock.json"]) {
    const file = path.join(src, f);
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.version = version;
    if (json.packages?.[""]) json.packages[""].version = version;
    fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
  }
  tgz = run("npm", ["pack", "--pack-destination", out, "--ignore-scripts"], src, "ignore").split("\n").at(-1);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
const archive = path.join(out, tgz);
console.log(ci ? JSON.stringify({ tag: ci.tag, archive }) : archive);
