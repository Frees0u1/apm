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
  'curl -q -fsS -o /dev/null -w "%{http_code}\\n" --retry 10 --retry-connrefused http://127.0.0.1:3000/',
  'curl -q -s -X POST -d "name=smoke" http://127.0.0.1:3000/projects',
  'curl -q -s -F "audio=@.apm/tmp/smoke.wav;type=audio/wav" http://127.0.0.1:3000/projects/1/recordings',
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
    const d = decision("implementer", `curl -q -s ${url}`);
    assert.equal(d.decision, "approve", url);
    assert.equal(d.rule, "rule:loopback-curl", url);
  }
  // Other allowed flags and --disable as the first option
  for (const cmd of [
    'curl -q -sSfivI --silent --show-error --fail --fail-with-body --retry 3 --retry-delay 1 --max-time 5 -m 5 --connect-timeout 2 -H "Accept: application/json" --data-raw "x=1" --form-string "k=v" http://127.0.0.1:3000/',
    'curl --disable -s -- http://127.0.0.1:3000/ok',
  ]) {
    const d = decision("implementer", cmd);
    assert.equal(d.decision, "approve", cmd);
    assert.equal(d.rule, "rule:loopback-curl", cmd);
  }
});

test("loopback-curl: keeps today's decision for undeclared/missing/reserved ports, other hosts, userinfo, schemes, globs, bad flags, redirects and substitutions (AC-2)", () => {
  const cases = [
    ["-q not first option", "curl -s -q http://127.0.0.1:3000/", {}],
    ["undeclared port", "curl -q -s http://127.0.0.1:4000/", {}],
    ["empty loopbackPorts", "curl -q -s http://127.0.0.1:3000/", { loopbackPorts: [] }],
    ["no port", "curl -q -s http://127.0.0.1/", {}],
    ["no port localhost", "curl -q -s http://localhost/health", {}],
    ["reserved 6767 even when declared", "curl -q -s http://127.0.0.1:6767/", { loopbackPorts: [6767] }],
    ["reserved 8790 even when declared", "curl -q -s http://127.0.0.1:8790/", { loopbackPorts: [8790] }],
    ["reserved 8787 even when declared", "curl -q -s http://127.0.0.1:8787/", { loopbackPorts: [8787] }],
    ["reserved PASEO_LISTEN port even when declared", "curl -q -s http://127.0.0.1:7000/", { loopbackPorts: [7000], reservedPorts: reservedLoopbackPorts({ PASEO_LISTEN: "127.0.0.1:7000" }) }],
    ["other IPv4 loopback address", "curl -q -s http://127.0.0.2:3000/", {}],
    ["unspecified address", "curl -q -s http://0.0.0.0:3000/", {}],
    ["hostname prefix localhost.evil.com", "curl -q -s http://localhost.evil.com:3000/", {}],
    ["decimal IP", "curl -q -s http://2130706433:3000/", {}],
    ["hex IP", "curl -q -s http://0x7f000001:3000/", {}],
    ["external host", "curl -q -s http://example.com:3000/", {}],
    ["second URL external", "curl -q -s http://127.0.0.1:3000/ http://example.com:3000/", {}],
    ["userinfo before host", "curl -q -s http://user:pass@127.0.0.1:3000/", {}],
    ["userinfo trick after port", "curl -q -s http://127.0.0.1:3000@evil.com/", {}],
    ["file scheme", "curl -q -s file:///etc/passwd", {}],
    ["gopher scheme", "curl -q -s gopher://127.0.0.1:3000/", {}],
    ["curl brace glob in URL", "curl -q -s 'http://127.0.0.1:3000/{a,b}'", {}],
    ["curl bracket glob in URL", "curl -q -s 'http://127.0.0.1:3000/[1-3]'", {}],
    ["curl bracket glob after IPv6 host", "curl -q -s 'http://[::1]:3000/[1-3]'", {}],
    ["-L redirect follow", "curl -q -s -L http://127.0.0.1:3000/", {}],
    ["--location", "curl -q -s --location http://127.0.0.1:3000/", {}],
    ["-x proxy", "curl -q -s -x http://127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--proxy", "curl -q -s --proxy http://127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--socks5", "curl -q -s --socks5 127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--resolve", "curl -q -s --resolve example.com:3000:127.0.0.1 http://127.0.0.1:3000/", {}],
    ["--connect-to", "curl -q -s --connect-to ::127.0.0.1:3000 http://127.0.0.1:3000/", {}],
    ["--unix-socket", "curl -q -s --unix-socket .apm/tmp/a.sock http://127.0.0.1:3000/", {}],
    ["-K config", "curl -q -s -K .apm/tmp/curl.cfg http://127.0.0.1:3000/", {}],
    ["--config", "curl -q -s --config .apm/tmp/curl.cfg http://127.0.0.1:3000/", {}],
    ["-b cookie", "curl -q -s -b .apm/tmp/c.txt http://127.0.0.1:3000/", {}],
    ["-c cookie-jar", "curl -q -s -c .apm/tmp/c.txt http://127.0.0.1:3000/", {}],
    ["-D dump-header", "curl -q -s -D .apm/tmp/h.txt http://127.0.0.1:3000/", {}],
    ["-H @file", "curl -q -s -H @.apm/tmp/h.txt http://127.0.0.1:3000/", {}],
    ["-w @file", "curl -q -s -w @.apm/tmp/w.txt http://127.0.0.1:3000/", {}],
    ["-w %output{file}", "curl -q -s -w '%output{/tmp/pwn}any text' http://127.0.0.1:3000/", {}],
    ["-w %output{>>file}", "curl -q -s -w '%output{>>out.txt}any text' http://127.0.0.1:3000/", {}],
    ["-w %OUTPUT{file} case-insensitive", "curl -q -s -w '%OUTPUT{/tmp/pwn}any text' http://127.0.0.1:3000/", {}],
    ["-F hidden headers=@file", 'curl -q -s -F "a=@.apm/tmp/x;headers=@/etc/passwd" http://127.0.0.1:3000/', {}],
    ["-F plain value hidden headers=@file", 'curl -q -s -F "a=val;headers=@/etc/passwd" http://127.0.0.1:3000/', {}],
    ["redirect", "curl -q -s http://127.0.0.1:3000/ > .apm/tmp/out.txt", {}],
    ["substitution", 'curl -q -s "http://127.0.0.1:3000/$(echo x)"', {}],
    ["env assignment", "FOO=1 curl -q -s http://127.0.0.1:3000/", {}],
    ["export CURL_HOME on same line", "export CURL_HOME=.; curl -q -s http://127.0.0.1:3000/", {}],
    ["export ALL_PROXY on same line", "export ALL_PROXY=http://example.com:8080; curl -q -s http://127.0.0.1:3000/", {}],
    ["export SSLKEYLOGFILE on same line", "export SSLKEYLOGFILE=.apm/tmp/k; curl -q -s http://127.0.0.1:3000/", {}],
    ["whitespace in URL", 'curl -q -s "http://127.0.0.1:3000/a b"', {}],
  ];
  for (const [name, cmd, opts] of cases) {
    const d = decision("implementer", cmd, opts);
    assert.notEqual(d.decision, "approve", `${name}: ${cmd}`);
    assert.notEqual(d.rule, "rule:loopback-curl", `${name}: ${cmd}`);
  }
});

test("loopback-curl: file options pass only for worktree files (and /dev/null for -o) and reject outside, .., ~, globs, .git and symlinks outside (AC-3)", () => {
  for (const cmd of [
    'curl -q -s -F "audio=@.apm/tmp/smoke.wav;type=audio/wav" http://127.0.0.1:3000/',
    'curl -q -s -F "body=<.apm/tmp/body.txt" http://127.0.0.1:3000/',
    "curl -q -s --data-binary @.apm/tmp/body.bin http://127.0.0.1:3000/",
    "curl -q -s -d @.apm/tmp/body.json http://127.0.0.1:3000/",
    "curl -q -s --data @.apm/tmp/body.json http://127.0.0.1:3000/",
    "curl -q -s -T .apm/tmp/up.bin http://127.0.0.1:3000/",
    "curl -q -s --upload-file .apm/tmp/up.bin http://127.0.0.1:3000/",
    "curl -q -s -o .apm/tmp/out.txt http://127.0.0.1:3000/",
    "curl -q -s --output .apm/tmp/out.txt http://127.0.0.1:3000/",
    "curl -q -s -o /dev/null http://127.0.0.1:3000/",
    "curl -q -s --output /dev/null http://127.0.0.1:3000/",
  ]) {
    const d = decision("implementer", cmd);
    assert.equal(d.decision, "approve", cmd);
    assert.equal(d.rule, "rule:loopback-curl", cmd);
  }

  const badPaths = ["/etc/passwd", "/tmp/outside.txt", "../outside.txt", ".apm/tmp/../../outside.txt", "~/secret.txt", ".apm/tmp/*.wav", ".git/config", ".GIT/HEAD"];
  for (const p of badPaths) {
    for (const cmd of [
      `curl -q -s -F "f=@${p}" http://127.0.0.1:3000/`,
      `curl -q -s -F "f=<${p}" http://127.0.0.1:3000/`,
      `curl -q -s --data-binary @${p} http://127.0.0.1:3000/`,
      `curl -q -s -d @${p} http://127.0.0.1:3000/`,
      `curl -q -s -T ${p} http://127.0.0.1:3000/`,
      `curl -q -s -o ${p} http://127.0.0.1:3000/`,
    ]) {
      const d = decision("implementer", cmd);
      assert.notEqual(d.decision, "approve", cmd);
      assert.notEqual(d.rule, "rule:loopback-curl", cmd);
    }
  }
  // /dev/null is only allowed for -o/--output, not for upload/data options
  for (const cmd of [
    "curl -q -s -T /dev/null http://127.0.0.1:3000/",
    "curl -q -s -d @/dev/null http://127.0.0.1:3000/",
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
    const d = decision("implementer", "curl -q -s -d @link.txt http://127.0.0.1:3000/", { ctx: { worktree: wt, repo: wt, realpath, lexists } });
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

const NO_Q = "rule:loopback-curl no-q";

test("loopback-curl no-q: a curl without -q first is denied with the corrected command, which is approved (AC-2)", () => {
  for (const [cmd, fixed] of [
    ["curl -s http://127.0.0.1:3000/x", "curl -q -s http://127.0.0.1:3000/x"],
    ["curl -fsS http://localhost:3000/", "curl -q -fsS http://localhost:3000/"],
    ["curl -s -H 'Accept: a b' http://127.0.0.1:3000/", "curl -q -s -H 'Accept: a b' http://127.0.0.1:3000/"],
    ['curl -s -d "a=b" http://127.0.0.1:3000/', "curl -q -s -d a=b http://127.0.0.1:3000/"],
    ["curl -s http://127.0.0.1:3000/ok | jq .", "curl -q -s http://127.0.0.1:3000/ok"],
  ]) {
    const d = decision("implementer", cmd);
    assert.equal(d.decision, "deny", cmd);
    assert.equal(d.rule, NO_Q, cmd);
    assert.match(d.response.message, /`-q` \(or `--disable`\) as its first argument/);
    assert.ok(d.response.message.includes(`Run this instead: ${fixed}`), d.response.message);
    const ok = decision("implementer", fixed.replace(/ \| jq \./, ""));
    assert.equal(ok.decision, "approve", fixed);
    assert.equal(ok.rule, "rule:loopback-curl", fixed);
  }
});

test("loopback-curl no-q: the permissions explain shows the rule and the hint (AC-3)", () => {
  const config = { root: REPO, permissions: { loopbackPorts: [3000] } };
  const e = explain({ config, role: "implementer", command: "curl -s http://127.0.0.1:3000/x", cwd: WORKTREE });
  assert.equal(e.decision, "deny");
  assert.equal(e.rule, NO_Q);
  assert.match(e.hint, /Run this instead: curl -q -s http:\/\/127\.0\.0\.1:3000\/x/);
  assert.match(formatExplain(e), /hint:\s+APM denied this for the implementer \(rule rule:loopback-curl no-q\)/);
});

test("loopback-curl no-q: a curl that fails for another reason keeps its decision (AC-4)", () => {
  for (const cmd of [
    "curl -s http://127.0.0.1:4000/",
    "curl -s http://127.0.0.1:6767/",
    "curl -s http://example.com:3000/",
    "curl -s -L http://127.0.0.1:3000/",
    "curl -s -K .apm/tmp/c.cfg http://127.0.0.1:3000/",
    "curl -s -o /tmp/x http://127.0.0.1:3000/",
    "curl -s -o ../x http://127.0.0.1:3000/",
    "curl -s http://127.0.0.1:3000/ > .apm/tmp/out.txt",
    'curl -s "http://127.0.0.1:3000/$(echo x)"',
    "FOO=1 curl -s http://127.0.0.1:3000/",
    "export CURL_HOME=.; curl -s http://127.0.0.1:3000/",
    "curl",
    "curl -s",
  ]) {
    const d = decision("implementer", cmd, { loopbackPorts: [3000, 6767] });
    assert.notEqual(d.rule, NO_Q, cmd);
    assert.notEqual(d.decision, "approve", cmd);
  }
  assert.notEqual(decision("implementer", "curl -s http://127.0.0.1:3000/", { loopbackPorts: [] }).rule, NO_Q);
  // -q after another flag: the -q form with -q first would fail too, so the line keeps its wait.
  assert.equal(decision("implementer", "curl -s -q http://127.0.0.1:3000/").rule, "needs:command/curl");
});

test("loopback-curl no-q: other roles and an implementer without write keep their decision (AC-5)", () => {
  for (const role of ["verifier", "reviewer", "planner", "setup", "supervisor"]) {
    const d = decision(role, "curl -s http://127.0.0.1:3000/");
    assert.notEqual(d.rule, NO_Q, role);
    assert.doesNotMatch(d.response?.message ?? "", /Run this instead/, role);
  }
  const noWrite = { policy: "implement", caps: ["read", "test"] };
  const d = decision("implementer", "curl -s http://127.0.0.1:3000/", { policy: noWrite });
  assert.notEqual(d.rule, NO_Q);
  assert.notEqual(d.decision, "approve");
});

test("loopback-curl no-q: a user ask entry for curl keeps its wait; a user deny entry still denies (review finding)", () => {
  const run = (entry, cmd) => decide({ run: { role: "implementer", provider: "claude" }, policy: rolePolicy({}, "implementer"), grants: [{ id: "e1", role: "implementer", pattern: "curl *", source: "entries", ...entry }], request: req(cmd), ctx: { worktree: WORKTREE, repo: REPO, loopbackPorts: [3000], reservedPorts: reservedLoopbackPorts({}) } });
  const ask = run({ decision: "ask" }, "curl -s http://127.0.0.1:3000/x");
  assert.equal(ask.decision, "pending");
  assert.equal(ask.rule, "entry:e1");
  const fixed = run({ decision: "ask" }, "curl -q -s http://127.0.0.1:3000/x");
  assert.equal(fixed.decision, "pending");
  assert.equal(fixed.rule, "entry:e1");
  assert.equal(run({ decision: "deny" }, "curl -s http://127.0.0.1:3000/x").rule, "entry:e1");
});

test("loopback-curl no-q: a decision grant does not settle the wait that stands in for the kit deny, but settles the same wait with -q", () => {
  const run = (cmd, decisionGrants) => decide({ run: { role: "implementer", provider: "claude" }, policy: rolePolicy({}, "implementer"), grants: [{ id: "e1", role: "implementer", pattern: "curl *", source: "entries", decision: "ask" }], request: req(cmd), ctx: { worktree: WORKTREE, repo: REPO, loopbackPorts: [3000], reservedPorts: reservedLoopbackPorts({}), decisionGrants } });
  const grant = (pattern) => [{ decision: "d-3", pattern, until: Date.now() + 3600_000 }];
  const noQ = "curl -s http://127.0.0.1:3000/api";
  assert.deepEqual([run(noQ, grant(noQ)).decision, run(noQ, grant(noQ)).rule], ["pending", "entry:e1"]);
  const withQ = "curl -q -s http://127.0.0.1:3000/api";
  assert.deepEqual([run(withQ, grant(withQ)).decision, run(withQ, grant(withQ)).rule], ["approve", "decision:d-3"]);
});
