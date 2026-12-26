import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { explain, formatExplain } from "../workflow/lib/explain.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { reservedLoopbackPorts } from "../shared/config-schema.mjs";

const WORKTREE = "/r/.worktrees/issue-2109";
const REPO = "/r";

const req = (command) => ({ id: "p1", name: "Bash", kind: "tool", input: { command } });

const decision = (role, command, { loopbackPorts = [3000], reservedPorts = reservedLoopbackPorts({}), policy = null, ctx = {} } = {}) =>
  decide({
    run: { role, provider: "claude" },
    policy: policy ?? rolePolicy({}, role),
    grants: [],
    request: req(command),
    ctx: { worktree: WORKTREE, repo: REPO, loopbackPorts, reservedPorts, ...ctx },
  });

const ISSUE_EXAMPLES = [
  'curl -fsS -o /dev/null -w "%{http_code}\\n" --retry 10 --retry-connrefused http://127.0.0.1:3000/',
  'curl -s -X POST -d "name=smoke" http://127.0.0.1:3000/projects',
  'curl -s -F "audio=@.apm/tmp/smoke.wav;type=audio/wav" http://127.0.0.1:3000/projects/1/recordings',
];

test("loopback-curl: approves the issue examples and all three loopback host forms on a declared port (AC-1)", () => {
  for (const cmd of ISSUE_EXAMPLES) {
    const d = decision("implementer", cmd);
    assert.equal(d.decision, "approve", cmd);
    assert.equal(d.rule, "rule:loopback-curl", cmd);
  }
  for (const url of [
    "http://127.0.0.1:3000/",
    "https://127.0.0.1:3000/health",
    "http://[::1]:3000/",
    "'http://[::1]:3000/projects?a=1'",
    "http://localhost:3000/projects",
    "http://LOCALHOST:3000/projects",
  ]) {
    const d = decision("implementer", `curl -s ${url}`);
    assert.equal(d.decision, "approve", url);
    assert.equal(d.rule, "rule:loopback-curl", url);
  }
  // Other allowed flags
  for (const cmd of [
    'curl -sSfivI --silent --show-error --fail --fail-with-body --retry 3 --retry-delay 1 --max-time 5 -m 5 --connect-timeout 2 -H "Accept: application/json" --data-raw "x=1" --form-string "k=v" http://127.0.0.1:3000/',
    'curl -s -- http://127.0.0.1:3000/ok',
  ]) {
    const d = decision("implementer", cmd);
    assert.equal(d.decision, "approve", cmd);
    assert.equal(d.rule, "rule:loopback-curl", cmd);
  }
});

test("loopback-curl: keeps today's decision for undeclared/missing/reserved ports, other hosts, userinfo, schemes, globs, bad flags, redirects and substitutions (AC-2)", () => {
  const cases = [
    ["undeclared port", "curl -s http://127.0.0.1:4000/", {}],
    ["empty loopbackPorts", "curl -s http://127.0.0.1:3000/", { loopbackPorts: [] }],
    ["no port", "curl -s http://127.0.0.1/", {}],
    ["no port localhost", "curl -s http://localhost/health", {}],
    ["reserved 6767 even when declared", "curl -s http://127.0.0.1:6767/", { loopbackPorts: [6767] }],
    ["reserved 8790 even when declared", "curl -s http://127.0.0.1:8790/", { loopbackPorts: [8790] }],
    ["reserved 8787 even when declared", "curl -s http://127.0.0.1:8787/", { loopbackPorts: [8787] }],
    ["reserved PASEO_LISTEN port even when declared", "curl -s http://127.0.0.1:7000/", { loopbackPorts: [7000], reservedPorts: reservedLoopbackPorts({ PASEO_LISTEN: "127.0.0.1:7000" }) }],
    ["other IPv4 loopback address", "curl -s http://127.0.0.2:3000/", {}],
    ["unspecified address", "curl -s http://0.0.0.0:3000/", {}],
    ["hostname prefix localhost.evil.com", "curl -s http://localhost.evil.com:3000/", {}],
    ["decimal IP", "curl -s http://2130706433:3000/", {}],
    ["hex IP", "curl -s http://0x7f000001:3000/", {}],
    ["external host", "curl -s http://example.com:3000/", {}],
    ["second URL external", "curl -s http://127.0.0.1:3000/ http://example.com:3000/", {}],
    ["userinfo before host", "curl -s http://user:pass@127.0.0.1:3000/", {}],
    ["userinfo trick after port", "curl -s http://127.0.0.1:3000@evil.com/", {}],
    ["file scheme", "curl -s file:///etc/passwd", {}],
    ["gopher scheme", "curl -s gopher://127.0.0.1:3000/", {}],
    ["curl brace glob in URL", "curl -s 'http://127.0.0.1:3000/{a,b}'", {}],
    ["curl bracket glob in URL", "curl -s 'http://127.0.0.1:3000/[1-3]'", {}],
    ["curl bracket glob after IPv6 host", "curl -s 'http://[::1]:3000/[1-3]'", {}],
    ["-L redirect follow", "curl -s -L http://127.0.0.1:3000/", {}],
    ["--location", "curl -s --location http://127.0.0.1:3000/", {}],
    ["-x proxy", "curl -s -x http://127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--proxy", "curl -s --proxy http://127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--socks5", "curl -s --socks5 127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--resolve", "curl -s --resolve example.com:3000:127.0.0.1 http://127.0.0.1:3000/", {}],
    ["--connect-to", "curl -s --connect-to ::127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--unix-socket", "curl -s --unix-socket .apm/tmp/a.sock http://127.0.0.1:3000/", {}],
    ["-K config", "curl -s -K .apm/tmp/curl.cfg http://127.0.0.1:3000/", {}],
    ["--config", "curl -s --config .apm/tmp/curl.cfg http://127.0.0.1:3000/", {}],
    ["-b cookie", "curl -s -b .apm/tmp/c.txt http://127.0.0.1:3000/", {}],
    ["-c cookie-jar", "curl -s -c .apm/tmp/c.txt http://127.0.0.1:3000/", {}],
    ["-D dump-header", "curl -s -D .apm/tmp/h.txt http://127.0.0.1:3000/", {}],
    ["-H @file", "curl -s -H @.apm/tmp/h.txt http://127.0.0.1:3000/", {}],
    ["-w @file", "curl -s -w @.apm/tmp/w.txt http://127.0.0.1:3000/", {}],
    ["-F hidden headers=@file", 'curl -s -F "a=@.apm/tmp/x;headers=@/etc/passwd" http://127.0.0.1:3000/', {}],
    ["-F plain value hidden headers=@file", 'curl -s -F "a=val;headers=@/etc/passwd" http://127.0.0.1:3000/', {}],
    ["redirect", "curl -s http://127.0.0.1:3000/ > .apm/tmp/out.txt", {}],
    ["substitution", 'curl -s "http://127.0.0.1:3000/$(echo x)"', {}],
    ["env assignment", "FOO=1 curl -s http://127.0.0.1:3000/", {}],
    ["whitespace in URL", 'curl -s "http://127.0.0.1:3000/a b"', {}],
  ];
  for (const [name, cmd, opts] of cases) {
    const d = decision("implementer", cmd, opts);
    assert.notEqual(d.decision, "approve", `${name}: ${cmd}`);
    assert.notEqual(d.rule, "rule:loopback-curl", `${name}: ${cmd}`);
  }
});

test("loopback-curl: file options pass only for worktree files (and /dev/null for -o) and reject outside, .., ~, globs, .git and symlinks outside (AC-3)", () => {
  for (const cmd of [
    'curl -s -F "audio=@.apm/tmp/smoke.wav;type=audio/wav" http://127.0.0.1:3000/',
    'curl -s -F "body=<.apm/tmp/body.txt" http://127.0.0.1:3000/',
    "curl -s --data-binary @.apm/tmp/body.bin http://127.0.0.1:3000/",
    "curl -s -d @.apm/tmp/body.json http://127.0.0.1:3000/",
    "curl -s --data @.apm/tmp/body.json http://127.0.0.1:3000/",
    "curl -s -T .apm/tmp/up.bin http://127.0.0.1:3000/",
    "curl -s --upload-file .apm/tmp/up.bin http://127.0.0.1:3000/",
    "curl -s -o .apm/tmp/out.txt http://127.0.0.1:3000/",
    "curl -s --output .apm/tmp/out.txt http://127.0.0.1:3000/",
    "curl -s -o /dev/null http://127.0.0.1:3000/",
    "curl -s --output /dev/null http://127.0.0.1:3000/",
  ]) {
    const d = decision("implementer", cmd);
    assert.equal(d.decision, "approve", cmd);
    assert.equal(d.rule, "rule:loopback-curl", cmd);
  }

  const badPaths = ["/etc/passwd", "/tmp/outside.txt", "../outside.txt", ".apm/tmp/../../outside.txt", "~/secret.txt", ".apm/tmp/*.wav", ".git/config", ".GIT/HEAD"];
  for (const p of badPaths) {
    for (const cmd of [
      `curl -s -F "f=@${p}" http://127.0.0.1:3000/`,
      `curl -s -F "f=<${p}" http://127.0.0.1:3000/`,
      `curl -s --data-binary @${p} http://127.0.0.1:3000/`,
      `curl -s -d @${p} http://127.0.0.1:3000/`,
      `curl -s -T ${p} http://127.0.0.1:3000/`,
      `curl -s -o ${p} http://127.0.0.1:3000/`,
    ]) {
      const d = decision("implementer", cmd);
      assert.notEqual(d.decision, "approve", cmd);
      assert.notEqual(d.rule, "rule:loopback-curl", cmd);
    }
  }
  // /dev/null is only allowed for -o/--output, not for upload/data options
  for (const cmd of [
    "curl -s -T /dev/null http://127.0.0.1:3000/",
    "curl -s -d @/dev/null http://127.0.0.1:3000/",
  ]) {
    const d = decision("implementer", cmd);
    assert.notEqual(d.decision, "approve", cmd);
  }

  // Symlink pointing outside worktree is refused when ctx.realpath is provided
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-loopback-"));
  const wt = path.join(tmp, "wt");
  const outside = path.join(tmp, "outside.txt");
  fs.mkdirSync(wt);
  fs.writeFileSync(outside, "secret");
  fs.symlinkSync(outside, path.join(wt, "link.txt"));
  try {
    const realpath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
    const lexists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
    const d = decision("implementer", "curl -s -d @link.txt http://127.0.0.1:3000/", { ctx: { worktree: wt, repo: wt, realpath, lexists } });
    assert.notEqual(d.decision, "approve", "symlink pointing outside worktree");
    assert.notEqual(d.rule, "rule:loopback-curl");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loopback-curl: other roles and an implementer without write keep today's decision (AC-4)", () => {
  for (const role of ["verifier", "reviewer", "planner", "setup", "supervisor"]) {
    for (const cmd of ISSUE_EXAMPLES) {
      const d = decision(role, cmd);
      assert.notEqual(d.decision, "approve", `${role}: ${cmd}`);
      assert.notEqual(d.rule, "rule:loopback-curl", `${role}: ${cmd}`);
    }
  }
  const noWrite = { policy: "implement", caps: ["read", "test"] };
  for (const cmd of ISSUE_EXAMPLES) {
    const d = decision("implementer", cmd, { policy: noWrite });
    assert.notEqual(d.decision, "approve", `no-write implementer: ${cmd}`);
    assert.notEqual(d.rule, "rule:loopback-curl", `no-write implementer: ${cmd}`);
  }
});

test("loopback-curl: permissions explain names rule:loopback-curl for an AC-1 command (AC-6)", () => {
  const config = { root: REPO, permissions: { loopbackPorts: [3000] } };
  const e = explain({ config, role: "implementer", command: ISSUE_EXAMPLES[0], cwd: WORKTREE });
  assert.equal(e.decision, "allow");
  assert.equal(e.rule, "rule:loopback-curl");
  assert.match(formatExplain(e), /rule:\s+rule:loopback-curl/);
});
