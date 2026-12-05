#!/usr/bin/env node
// Packs HEAD of the primary checkout and prints the .tgz path. A tagged release gets its plain version.
// Later builds use <major>.<minor>.<commits since the latest release tag>-<short hash>. It exports a copy of
// the commit and stamps the copy, so the working tree and package.json stay untouched. Used by
// .github/apm/post-merge.md; it needs only git, node and npm, not an installed apm-flow (which may be too old to
// read the merged config).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { devVersion } from "../workflow/lib/devversion.mjs";

const run = (cmd, args, cwd, stderr = "inherit") => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", stderr] }).trim();
const root = run("git", ["rev-parse", "--show-toplevel"], process.cwd());
const git = (...a) => run("git", a, root);

try {
  git("fetch", "--tags", "--quiet", "origin");
} catch {
  // Offline: the tags this clone already has decide.
}
let tag = null;
try {
  tag = git("describe", "--tags", "--match", "v[0-9]*", "--exclude", "*-*", "--exclude", "*+*", "--abbrev=0", "HEAD");
} catch {
  // No release tag reachable: package.json's version is the base, counted from the first commit.
}
const count = Number(git("rev-list", "--count", tag ? `${tag}..HEAD` : "HEAD"));
const hash = git("rev-parse", "--short=7", "HEAD");
const pkg = JSON.parse(git("show", "HEAD:package.json"));
const version = devVersion({ tag, packageVersion: pkg.version, count, hash });

const work = fs.mkdtempSync(path.join(os.tmpdir(), "apm-pack-"));
const src = path.join(work, "src");
const out = path.join(work, "out");
fs.mkdirSync(src);
fs.mkdirSync(out);
git("archive", "--format=tar", "-o", path.join(work, "src.tar"), "HEAD");
run("tar", ["-xf", path.join(work, "src.tar"), "-C", src], work);
fs.rmSync(path.join(work, "src.tar"));
for (const f of ["package.json", "package-lock.json"]) {
  const file = path.join(src, f);
  if (!fs.existsSync(file)) continue;
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.version = version;
  if (json.packages?.[""]) json.packages[""].version = version;
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}
const tgz = run("npm", ["pack", "--pack-destination", out, "--ignore-scripts"], src, "ignore").split("\n").at(-1);
fs.rmSync(src, { recursive: true, force: true });
console.error(`${version} from ${tag ?? "(no tag)"} + ${count} commit(s) at ${hash}`);
console.log(path.join(out, tgz));
