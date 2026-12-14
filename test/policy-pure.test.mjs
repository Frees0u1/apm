// The policy compiler and the broker do no IO: the home directory and the other host facts come in from the caller.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { compile, denyCovers } from "../workflow/lib/policy.mjs";
import { placeholderValues } from "../workflow/lib/agysettings.mjs";
import { hostContext } from "../workflow/lib/engine/permissions.mjs";

test("placeholderValues returns home, so compile still refuses a ~/ deny rule that covers the worktree", () => {
  const vars = placeholderValues({ root: process.cwd(), commands: {} }, process.cwd());
  assert.equal(typeof vars.home, "string");
  assert.ok(vars.home);
  const out = compile({}, "implementer", "claude", { ...vars, worktree: `${vars.home}/.paseo/agents/x` });
  assert.ok(out.problems.some((p) => /cover the run's worktree/.test(p)), out.problems.join("; "));
});

test("denyCovers without a home returns false for a ~/ rule instead of throwing", () => {
  assert.equal(denyCovers("Read(~/.paseo/**)", "/home/u/.paseo/x", undefined), false);
  assert.equal(denyCovers("Read(~/.paseo/**)", "/home/u/.paseo/x", "/home/u"), true);
  assert.equal(denyCovers("Edit(//abs/dir/**)", "/abs/dir/x", undefined), true);
});

test("hostContext gives the broker the home, the default branch and a disk check", () => {
  const h = hostContext(null);
  assert.equal(h.home, os.homedir());
  assert.equal(h.defaultBranch, null);
  assert.equal(h.binExists(os.homedir()), true);
  assert.equal(h.binExists("/no/such/path/here"), false);
  assert.deepEqual(h.readOnly, [], "the test setup turns the global npm root off");
  assert.equal(h.realpath("/no/such/path/here"), null);
  assert.equal(h.realpath(os.homedir()), fs.realpathSync(os.homedir()));
});
