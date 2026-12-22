import test from "node:test";
import assert from "node:assert/strict";
import { assertPublicText, privateContent } from "../server/github-privacy.mjs";
import { checkGhWrite } from "../server/gh-write-privacy.mjs";
import { formatGhError } from "../workflow/lib/github.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { imageKind, pushPrAssets } from "../workflow/lib/prassets.mjs";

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
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const tmpDir = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-privacy-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
test("screenshots with a plain-text private path in metadata are stopped before git", (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, "image.png"), Buffer.concat([PNG, Buffer.from("metadata /Users/example/private/file")]));
  assert.throws(() => pushPrAssets({ cwd: dir, root: dir, pr: 1, files: ["image.png"] }), /publication refused/);
});
test("credential rule covers common key formats and not look-alikes", () => {
  const dashes = "-----";
  for (const input of [
    `${dashes}BEGIN RSA ` + `PRIVATE KEY${dashes}`,
    `${dashes}BEGIN ` + `PRIVATE KEY${dashes}`,
    `${dashes}BEGIN OPENSSH ` + `PRIVATE KEY${dashes}`,
    "AKIA" + "A".repeat(16),
    "xoxb-" + "1".repeat(12),
    "AIza" + "a".repeat(35),
    "npm_" + "a".repeat(36),
    "glpat-" + "a".repeat(20),
  ]) assert.deepEqual(privateContent(input, options), ["credential"]);
  for (const input of ["npm_config_cache", "akia" + "a".repeat(16), "xoxb-1", "the private key is secret", "npm_" + "a".repeat(10)]) assert.deepEqual(privateContent(input, options), []);
});
test("pr-assets accepts a screenshot inside the worktree and stops only at the missing origin", (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, ".apm/tmp"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".apm/tmp/shot.png"), PNG);
  assert.throws(() => pushPrAssets({ cwd: dir, root: dir, pr: 1, files: [".apm/tmp/shot.png"] }), /no `origin` remote/);
});
test("pr-assets refuses a key file, a wrong type and a file outside the worktree without echoing the path", (t) => {
  const dir = tmpDir(t);
  const outside = tmpDir(t);
  const refuse = (files, message) => assert.throws(() => pushPrAssets({ cwd: dir, root: dir, pr: 1, files }), (e) => message.test(e.message) && !e.message.includes(dir) && !e.message.includes(outside));
  fs.writeFileSync(path.join(dir, "key.pem"), "key");
  fs.writeFileSync(path.join(dir, "key.png"), "-----BEGIN " + "PRIVATE KEY-----");
  fs.writeFileSync(path.join(outside, "shot.png"), PNG);
  fs.symlinkSync(path.join(outside, "shot.png"), path.join(dir, "link.png"));
  refuse(["key.pem"], /not an allowed image type/);
  refuse(["key.png"], /does not match its extension/);
  refuse([path.join(outside, "shot.png")], /outside the worktree/);
  refuse(["link.png"], /outside the worktree/);
  refuse(["missing.png"], /not a readable file/);
  fs.symlinkSync("loop.png", path.join(dir, "loop.png"));
  refuse(["loop.png"], /not a readable file/);
});
test("the svg check wants an svg root element, not text or html that holds one", () => {
  const svg = (s) => imageKind(Buffer.from(s), ".svg");
  assert.ok(svg('<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg"/>'));
  assert.ok(svg("\uFEFF  <svg/>"));
  assert.ok(!svg("<!-- <svg> -->\nsecret text"));
  assert.ok(!svg("<html><body><svg></svg></body></html>"));
  assert.ok(!svg("<\0<svg>"));
});
test("the credential rule also covers AWS temporary keys, Slack refresh tokens and PGP key blocks", () => {
  for (const input of ["ASIA" + "A".repeat(16), "xoxe-" + "1".repeat(12), "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----"]) assert.deepEqual(privateContent(input, options), ["credential"]);
});
