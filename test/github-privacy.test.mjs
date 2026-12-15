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
