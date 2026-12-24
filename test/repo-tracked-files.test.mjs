// No commit tracks node_modules. A worktree often has node_modules as a link to the dependencies of the primary
// checkout. A tracked link replaces the installed dependencies of every checkout that takes the commit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

test("node_modules is not tracked, as a directory or as a link, and .gitignore holds both", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0");
  assert.deepEqual(tracked.filter((p) => p.split("/").includes("node_modules")), []);
  // `node_modules/` ignores a directory only: a link of that name is a file to git, and `git add -A` takes it.
  assert.ok(fs.readFileSync(`${root}.gitignore`, "utf8").split("\n").includes("node_modules"), ".gitignore has the line `node_modules` with no slash");
});
