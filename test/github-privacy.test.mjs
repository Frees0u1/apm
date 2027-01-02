import test from "node:test";
import assert from "node:assert/strict";
import { assertPublicText, privateContent } from "../server/github-privacy.mjs";
import { checkGhWrite } from "../server/gh-write-privacy.mjs";
import { formatGhError } from "../workflow/lib/github.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import { imageKind, pushPrAssets } from "../workflow/lib/prassets.mjs";

const options = { home: "/Users/example", hostname: "machine.example.local", user: "alice", uid: 501 };
test("a generic example path in the root temp folder passes; one with this machine's user or uid does not (#2100)", () => {
  for (const text of ["echo -o /tmp/x | xargs sort", "/tmp/apm-report.md", "/private/tmp/apm-report.md", "/tmp/a/b/c.log", "/tmp/alicexyz/f", "/tmp/x-5011/f", "see /tmp/x and 501"]) assert.deepEqual(privateContent(text, options), [], text);
  assert.deepEqual(privateContent("cat /tmp/x/alice", options), ["local configuration"]);
  assert.deepEqual(privateContent("cat /tmp/tool_501", options), ["local configuration"]);
  // A short user name is not looked for: it would match common words. A short user id is, as a whole token.
  assert.deepEqual(privateContent("/tmp/al/f", { ...options, user: "al", uid: -1 }), []);
  assert.deepEqual(privateContent("/tmp/tool-42/f", { ...options, user: "al", uid: 42 }), ["local configuration"]);
  assert.deepEqual(privateContent("/tmp/tool-420/f", { ...options, user: "al", uid: 42 }), []);
  // A quoted path may hold spaces and runs to the closing quote; an unquoted path ends at a space.
  assert.deepEqual(privateContent('cat "/tmp/build logs/tool-501/f"', options), ["local configuration"]);
  assert.deepEqual(privateContent("cat '/tmp/build logs/alice'", options), ["local configuration"]);
  assert.deepEqual(privateContent('cat "/tmp/build logs/f" and tool-501', options), []);
  assert.deepEqual(privateContent("cat /tmp/build logs/tool-501/f", options), []);
  assert.deepEqual(privateContent("/tmp/f", { ...options, user: "", uid: -1 }), []);
});
test("rejects private information without reproducing it in the error", () => {
  for (const [input, category] of [
    ["/Users/example/project/report.txt", "home path"],
    ["/home/other/work/file", "home path"],
    ["/tmp/apm-501/report.md", "local configuration"],
    ["/private/tmp/apm-501/report.md", "local configuration"],
    ["/tmp/alice/report.md", "local configuration"],
    ["/var/folders/ab/cd/T/apm.log", "local configuration"],
    ["/private/var/folders/ab/cd/T/apm.log", "local configuration"],
    ["machine.example.local", "local hostname"],
    ["192.168.12.4", "local network address"],
    ["ghp_" + "A".repeat(30), "credential"],
  ]) {
    assert.deepEqual(privateContent(input, options), [category]);
    assert.throws(() => assertPublicText(input, options), error => error.message.includes(category) && !error.message.includes(input));
  }
});
test("a URL path with a home segment is no home path; a real home root still is (#1964 AC-1, AC-2)", () => {
  const url = `https://${["example", "com"].join(".")}/${["repo", "home", "zh-CN"].join("/")}/`;
  assert.deepEqual(privateContent(url, options), []);
  assert.deepEqual(privateContent(`see ${url} and ${["", "Users", "docs", "x", ""].join("/")}`, { ...options, home: "" }), ["home path"], "a home root after a space still matches next to a URL");
  const linux = ["", "home", "alice", "work"].join("/");
  const mac = ["", "Users", "alice", "work"].join("/");
  const windows = ["C:", "Users", "alice", "work"].join("\\");
  for (const [text, found] of [
    [linux, true], [mac, true], [windows, true],
    [`at ${linux}`, true], [`"${linux}"`, true], [`(${mac})`, true], [`path=${mac}`, true], [`path:${linux}`, true],
    [JSON.stringify({ note: mac }), true],
    [`file://${linux}`, true],
    [`${["", "srv", "app"].join("/")}${linux}`, false],
  ]) {
    assert.equal(privateContent(text, { ...options, home: "" }).includes("home path"), found, text.replaceAll("alice", "<user>"));
  }
  assert.throws(() => assertPublicText(mac, options), (e) => e.code === "PRIVATE_CONTENT" && e.kinds.includes("home path"));
  assert.deepEqual(privateContent(`${["", "own", "folder"].join("/")}/x`, { home: ["", "own", "folder"].join("/"), hostname: "" }), ["home path"], "the machine's own home folder");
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
test("pr-assets checks all inputs first and rejects private metadata from the optimizer", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-assets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const remote = path.join(dir, "acme", "repo.git");
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: dir });
    assert.equal(result.status, 0);
    return result.stdout;
  };
  git("init", "-q");
  git("init", "-q", "--bare", remote);
  git("remote", "add", "origin", remote);
  const png = fs.readFileSync(new URL("../docs/design/brief-phone.png", import.meta.url));
  const withMetadata = text => {
    const chunk = Buffer.alloc(12 + text.length);
    chunk.writeUInt32BE(text.length);
    chunk.write("tEXt" + text, 4);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
  };
  const original = withMetadata("Comment\0" + " ".repeat(1024));
  fs.writeFileSync(path.join(dir, "shot.png"), original);
  const secret = "metadata /Users/example/private/file";
  const unsafe = withMetadata("Comment\0" + secret);
  fs.writeFileSync(path.join(dir, "bad.png"), unsafe);
  const logs = [];
  let calls = 0;
  const push = files => pushPrAssets({
    cwd: dir, pr: 1, files, log: message => logs.push(message),
    runOptimizer: () => {
      calls++;
      return { status: 0, stdout: unsafe };
    },
  });
  assert.throws(() => push(["shot.png", "bad.png"]), /publication refused/);
  assert.equal(calls, 0);
  push(["shot.png"]);
  assert.equal(calls, 1);
  assert.ok(logs.some(message => message.includes("unsafe PNG")));
  assert.ok(!logs.join("").includes(secret));
  assert.deepEqual(git("--git-dir", remote, "show", "pr-assets:pr-1/shot.png"), original);
});

test("pr-assets accepts a screenshot inside the worktree and stops only at the missing origin", (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, ".apm/tmp"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".apm/tmp/shot.png"), PNG);
  assert.throws(() => pushPrAssets({ cwd: dir, root: dir, pr: 1, files: [".apm/tmp/shot.png"] }), /no `origin` remote/);
});

// A git first in PATH, as the identity wrapper is in an agent session: it records the working folder of each fetch and
// push (the wrapper takes the repository from it), and with FAIL_FETCH it fails like the wrapper does when no App
// token is minted (two lines, the cause first).
function wrappedGit(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-assets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const bin = path.join(dir, "bin");
  const record = path.join(dir, "record");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case "$3" in fetch|push) echo "$1 $3 $(pwd -P)" >> "${record}" ;; esac
if [ "$3" = fetch ] && [ -n "$FAIL_FETCH" ]; then
  echo "apm-flow identity: could not mint a GitHub App token: the cause" >&2
  echo "apm-flow: git fetch not run: no GitHub App token" >&2
  exit 1
fi
exec "${realGit}" "$@"
`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, FAIL_FETCH: process.env.FAIL_FETCH };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  t.after(() => {
    process.env.PATH = saved.PATH;
    if (saved.FAIL_FETCH === undefined) delete process.env.FAIL_FETCH;
    else process.env.FAIL_FETCH = saved.FAIL_FETCH;
  });
  const work = path.join(dir, "work");
  const remote = path.join(dir, "acme", "repo.git");
  fs.mkdirSync(work);
  for (const args of [["init", "-q"], ["init", "-q", "--bare", remote], ["remote", "add", "origin", remote]]) assert.equal(spawnSync(realGit, args, { cwd: work }).status, 0);
  fs.writeFileSync(path.join(work, "shot.png"), PNG);
  const logs = [];
  const push = () => pushPrAssets({ cwd: work, pr: 1, files: ["shot.png"], log: (m) => logs.push(m), runOptimizer: () => ({ status: 1 }) });
  const calls = () => fs.readFileSync(record, "utf8").trim().split("\n");
  return { realGit, remote, logs, push, calls, work: fs.realpathSync(work) };
}

test("linked worktree cannot redirect asset push or config get", async (t) => {
  const { work, realGit } = wrappedGit(t);
  const { prAssets } = await import("../workflow/lib/cli/github.mjs");
  const { configGet } = await import("../workflow/lib/config/commands.mjs");
  const { ConfigStore } = await import("../workflow/lib/config/store.mjs");
  const { statePath, repoSlug } = await import("../workflow/lib/state.mjs");
  const { writeRepoBase } = await import("../workflow/lib/config/repo-base.mjs");
  const git = (...args) => {
    const result = spawnSync(realGit, args, { cwd: work, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const config = ".github/apm/config.yml";
  fs.mkdirSync(path.dirname(path.join(work, config)), { recursive: true });
  fs.writeFileSync(path.join(work, config), "assetBranch: ci/images\n");
  git("add", config);
  git("commit", "-qm", "base");
  const cwd = path.join(work, "linked");
  git("worktree", "add", "-q", "--detach", cwd);
  fs.writeFileSync(path.join(cwd, config), "assetBranch: main\n");
  fs.writeFileSync(path.join(cwd, "shot.png"), PNG);
  const env = { ...process.env, XDG_STATE_HOME: path.join(work, "state") };
  const dir = statePath(cwd, env);
  const store = new ConfigStore({ root: cwd, slug: repoSlug(cwd), env });
  const read = () => configGet(store, "assetBranch").out;
  const push = () => prAssets({
    cwd, env, sub: "push", option: () => "codex", positional: () => ["1", "shot.png"],
    fail: (message) => { throw new Error(message); }, print: String, errPrint: () => {},
  });
  writeRepoBase(dir, { branch: "main", sha: git("rev-parse", "HEAD") });
  assert.equal(read(), "ci/images");
  assert.match(await push(), /blob\/ci\/images\/pr-1\//);
  writeRepoBase(dir, { branch: "main", sha: "0".repeat(40) });
  assert.throws(read, /assetBranch/);
  await assert.rejects(push(), /assetBranch/);
});

test("pr-assets fetches and pushes from the worktree folder, so the identity wrappers see this repository (#2392)", (t) => {
  const { realGit, remote, push, calls, work } = wrappedGit(t);
  assert.deepEqual(push(), ["https://github.com/acme/repo/blob/pr-assets/pr-1/shot.png?raw=true"]);
  assert.deepEqual(calls(), [`--git-dir fetch ${work}`, `--git-dir push ${work}`]);
  assert.equal(spawnSync(realGit, ["--git-dir", remote, "cat-file", "-e", "pr-assets:pr-1/shot.png"]).status, 0);
});

test("a failed pr-assets fetch reports every line of the git error, so the wrapper's cause is not lost (#2392)", (t) => {
  const { logs, push, calls } = wrappedGit(t);
  process.env.FAIL_FETCH = "1";
  assert.throws(push, /could not mint a GitHub App token: the cause \| apm-flow: git fetch not run: no GitHub App token/);
  assert.equal(calls().length, 3);
  assert.ok(logs.some((m) => m.startsWith("fetch attempt 1 of 3 failed: apm-flow identity: could not mint")));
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
