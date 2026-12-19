import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { treeState } from "../scripts/lib/tree-state.mjs";

// A fake git: no real repository.
const fakeGit = ({ status = "", others = "" }) => (...args) => {
  if (args[0] === "status") {
    assert.deepEqual(args, ["status", "--porcelain", "--untracked-files=no"]);
    return status;
  }
  if (args[0] === "ls-files") return others;
  throw new Error(`unexpected git ${args.join(" ")}`);
};

test("only untracked files: no tracked change, the files are listed", () => {
  const s = treeState(fakeGit({ others: "notes.md\nscratch/a.txt" }));
  assert.deepEqual(s.tracked, []);
  assert.deepEqual(s.untracked, ["notes.md", "scratch/a.txt"]);
});

test("a modified tracked file is a tracked change", () => {
  const s = treeState(fakeGit({ status: "M scripts/hot-update.mjs" }));
  assert.deepEqual(s.tracked, ["M scripts/hot-update.mjs"]);
  assert.deepEqual(s.untracked, []);
});

test("a clean tree has nothing", () => {
  assert.deepEqual(treeState(fakeGit({})), { tracked: [], untracked: [] });
});

test("hot-update.mjs checks tracked changes only and prints a note for untracked files", () => {
  const src = fs.readFileSync(new URL("../scripts/hot-update.mjs", import.meta.url), "utf8");
  assert.equal(/git\("status"/.test(src), false);
  assert.equal((src.match(/treeState\(git\)/g) ?? []).length, 3);
  assert.match(src, /note: untracked files \(not packed\)/);
});
