import test from "node:test";
import assert from "node:assert/strict";
import { assertPublicText, privateContent } from "../server/github-privacy.mjs";
import { checkGhWrite } from "../server/gh-write-privacy.mjs";
import { formatGhError } from "../workflow/lib/github.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pushPrAssets } from "../workflow/lib/prassets.mjs";

const options = { home: "/Users/example", hostname: "machine.example.local" };
test("rejects private information without reproducing it in the error", () => {
  for (const [input, category] of [
    ["/Users/example/project/report.txt", "home path"],
    ["/home/other/work/file", "home path"],
    ["/tmp/apm-report.md", "local configuration"],
    ["/private/tmp/apm-report.md", "local configuration"],
    ["/var/folders/ab/cd/T/apm.log", "local configuration"],
    ["machine.example.local", "local hostname"],
    ["192.168.12.4", "local network address"],
    ["ghp_" + "A".repeat(30), "credential"],
  ]) {
    assert.deepEqual(privateContent(input, options), [category]);
    assert.throws(() => assertPublicText(input, options), error => error.message.includes(category) && !error.message.includes(input));
  }
});
test("keeps repository-relative references and reports intact", () => {
  const input = 'See workflow/lib/engine/publisher.mjs, --out .apm/tmp/trace, and --body-file .apm/tmp/pr-body.md.\n```apm-report\n{"v":1,"summary":"fixed"}\n```';
  assert.deepEqual(privateContent(input, options), []);
  assert.doesNotThrow(() => assertPublicText(input, options));
});
test("checks issue comments, API fields and input files before a write", () => {
  const privatePath = "/Users/example/project/file";
  const readFile = () => Buffer.from(privatePath);
  assert.throws(() => checkGhWrite(["pr", "comment", "10", "--body", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["api", "repos/o/r/issues/1", "-X", "PATCH", "-f", `body=${privatePath}`]), /home path/);
  assert.throws(() => checkGhWrite(["pr", "comment", "10", "--body-file", "draft.md"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["api", "repos/o/r/issues/1", "-Fbody=@draft.md"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["api", "repos/o/r/issues/1", "--input", "-"]), /input stream/);
  assert.throws(() => checkGhWrite(["api", "repos/o/r/issues/1", "-XPOST", "--input", "-"], { input: privatePath }), /home path/);
  assert.throws(() => checkGhWrite(["api", "repos/o/r/issues/1", "-XPOST", "--input", "-"], { input: '{"body":"\\u002fUsers\\u002fexample\\u002fprivate\\u002ffile"}' }), /home path/);
  assert.throws(() => checkGhWrite(["api", "repos/o/r/issues/1", "--input", "x"], { readFile: () => Buffer.from([0]) }), /binary input/);
  assert.throws(() => checkGhWrite(["pr", "create", "--fill"]), /generated text/);
  assert.doesNotThrow(() => checkGhWrite(["pr", "view", "10", "--json", "body"]));
  assert.doesNotThrow(() => checkGhWrite(["pr", "comment", "10", "--body", "See test/example.mjs"]));
});
test("checks -F body files, flags before the action, default actions and more publish commands", () => {
  const privatePath = "/Users/example/project/file";
  const readFile = () => Buffer.from(privatePath);
  // AC-1: -F is a body file outside gh api
  assert.throws(() => checkGhWrite(["issue", "comment", "1", "-F", "notes.md"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["pr", "comment", "1", "-Fnotes.md"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["pr", "comment", "1", "--body-file=notes.md"], { readFile }), /home path/);
  // AC-2: flags before the action
  assert.throws(() => checkGhWrite(["pr", "-R", "o/r", "comment", "5", "--body", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["issue", "--repo", "o/r", "comment", "5", "--body", privatePath]), /home path/);
  // AC-3: only read actions skip the check; unknown actions are checked
  assert.throws(() => checkGhWrite(["pr", "frobnicate", "5", "--body", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["pr", "--body", privatePath]), /home path/);
  for (const a of ["view", "list", "diff", "checks", "status"]) assert.doesNotThrow(() => checkGhWrite(["pr", a, "5", "--json", privatePath]));
  // AC-4: gist refused, more write commands checked
  assert.throws(() => checkGhWrite(["gist", "create", "f.txt"]), /gist/);
  assert.throws(() => checkGhWrite(["gist", "edit", "abc"]), /gist/);
  assert.throws(() => checkGhWrite(["pr", "merge", "5", "--subject", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["pr", "merge", "5", "-F", "m.md"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["repo", "edit", "--description", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["label", "create", "x", "--description", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["label", "edit", "x", "--name", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["release", "edit", "v1", "--notes", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["release", "edit", "v1", "--notes-file", "n.md"], { readFile }), /home path/);
  // Review findings: a flag before the action may take a value, so the parse fails closed
  assert.throws(() => checkGhWrite(["pr", "--body-file", "view", "comment", "5"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["gist", "--desc", "list", "create", "f"]), /gist/);
  assert.throws(() => checkGhWrite(["release", "--notes", "view", "create", "v1"]), /upload/);
  assert.throws(() => checkGhWrite(["label", "--description", privatePath, "create", "x"]), /home path/);
  assert.doesNotThrow(() => checkGhWrite(["pr", "-Ro/r", "view", "5"]));
  assert.throws(() => checkGhWrite(["pr", "--repo=o/r", "comment", "5", "--body", privatePath]), /home path/);
  // combined short flags with F read the body file
  assert.throws(() => checkGhWrite(["pr", "create", "-dF", "f.md"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["pr", "review", "5", "-aF", "f.md"], { readFile }), /home path/);
  assert.throws(() => checkGhWrite(["pr", "merge", "5", "-dFf.md"], { readFile }), /home path/);
  // aliases and extensions cannot hide a publish command
  assert.throws(() => checkGhWrite(["alias", "set", "c", "pr comment"]), /alias/);
  assert.throws(() => checkGhWrite(["alias", "import", "f"]), /alias/);
  assert.throws(() => checkGhWrite(["extension", "install", "o/gh-x"]), /extension/);
  assert.throws(() => checkGhWrite(["extension", "exec", "x"]), /extension/);
  assert.throws(() => checkGhWrite(["repo", "--source=.", "create", "r"]), /upload/);
  assert.throws(() => checkGhWrite(["repo", "--description=ok", "create", "r", "--push"]), /upload/);
  // more publish commands
  assert.throws(() => checkGhWrite(["repo", "create", "r", "--description", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["repo", "create", "r", "--push"]), /upload/);
  assert.throws(() => checkGhWrite(["repo", "create", "r", "--source=."]), /upload/);
  assert.throws(() => checkGhWrite(["variable", "set", "N", "--body", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["secret", "set", "N", "--body", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["project", "item-create", "1", "--title", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["project", "create", "--title", privatePath]), /home path/);
  assert.throws(() => checkGhWrite(["workflow", "run", "w.yml", "-f", `k=${privatePath}`]), /home path/);
  assert.doesNotThrow(() => checkGhWrite(["project", "list"]));
  assert.doesNotThrow(() => checkGhWrite(["workflow", "list"]));
  assert.doesNotThrow(() => checkGhWrite(["variable", "list"]));
  // AC-5: gh api keeps -F as a field
  assert.doesNotThrow(() => checkGhWrite(["api", "repos/o/r/issues/1", "-X", "PATCH", "-F", "number=5"], { readFile }));
  assert.doesNotThrow(() => checkGhWrite(["repo", "view", "o/r"]));
  assert.doesNotThrow(() => checkGhWrite(["label", "list"]));
});
test("does not echo sensitive GitHub diagnostics", () => {
  const secret = "/Users/example/private/file";
  const error = formatGhError(["api", "repos/o/r"], { status: 1, stderr: secret });
  assert.match(error.message, /diagnostic withheld/);
  assert.ok(!error.message.includes(secret));
});
test("the agent command guard fails before publishing and hides the rejected text", () => {
  const secret = "/Users/example/private/file";
  const r = spawnSync(process.execPath, ["bin/apm-privacy-guard.mjs", "pr", "comment", "1", "--body", secret], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /publication refused/);
  assert.ok(!r.stderr.includes(secret));
});
test("screenshots with a plain-text private path in metadata are stopped before git", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-privacy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "image.png"), Buffer.from("PNG metadata /Users/example/private/file"));
  assert.throws(() => pushPrAssets({ cwd: dir, pr: 1, files: ["image.png"] }), /publication refused/);
});
