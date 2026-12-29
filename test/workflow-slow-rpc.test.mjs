// `apm-flow stats --slow-rpc` (workflow/lib/slow-rpc.mjs): reads Paseo's daemon log in-process and prints only
// time, method and durationMs for ws_slow_request lines. Every test sets PASEO_HOME to a temporary folder and
// never reads the real ~/.paseo.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classify } from "../workflow/lib/broker-classify.mjs";
import { apmRules } from "../workflow/lib/manifest.mjs";
import { MAX_LINE_BYTES, NO_DAEMON_LOG, daemonLogFiles, parseSlowRpcLines, resolveDaemonLogPath, slowRpcReport } from "../workflow/lib/slow-rpc.mjs";
import { PACKAGE_ROOT, cliIn } from "./workflow-cli-helper.mjs";

const HOUR = 3600_000;
const DAY = 86_400_000;
const NOW = Date.now();
const T1 = NOW - 3 * HOUR;
const T2 = NOW - 2 * HOUR;
const T3 = NOW - 1 * HOUR;
const OLD = NOW - 10 * DAY;

const slowLine = (over = {}) => JSON.stringify({
  level: 40,
  time: T2,
  msg: "ws_slow_request",
  requestType: "plugin.rpc.invoke.request",
  pluginId: "apm",
  method: "apm.stats",
  durationMs: 1240,
  inflightRequests: 3,
  ...over,
});

function withTempPaseo(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-slow-rpc-"));
  const prev = process.env.PASEO_HOME;
  process.env.PASEO_HOME = dir;
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("daemonLogFiles finds daemon.log, rotated siblings, and config.json log.file.path (relative and absolute)", () => {
  withTempPaseo((dir) => {
    fs.writeFileSync(path.join(dir, "daemon.log"), "");
    fs.writeFileSync(path.join(dir, "20261228-1200-01-daemon.log"), "");
    fs.writeFileSync(path.join(dir, "20261229-0800-02-daemon.log"), "");
    fs.writeFileSync(path.join(dir, "other.log"), "");
    fs.mkdirSync(path.join(dir, "dir-daemon.log"));
    const files = daemonLogFiles({ env: { PASEO_HOME: dir } });
    assert.deepEqual(files.map((f) => path.basename(f)), [
      "20261228-1200-01-daemon.log",
      "20261229-0800-02-daemon.log",
      "daemon.log",
    ]);

    // Relative log.file.path in config.json.
    const sub = path.join(dir, "logs");
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ log: { file: { path: "logs/custom.log" } } }));
    fs.writeFileSync(path.join(sub, "custom.log"), "");
    fs.writeFileSync(path.join(sub, "20261229-01-custom.log"), "");
    assert.equal(resolveDaemonLogPath({ env: { PASEO_HOME: dir } }), path.join(sub, "custom.log"));
    assert.deepEqual(daemonLogFiles({ env: { PASEO_HOME: dir } }).map((f) => path.basename(f)), [
      "20261229-01-custom.log",
      "custom.log",
    ]);

    // Absolute log.file.path in config.json.
    const absDir = path.join(dir, "abs-logs");
    fs.mkdirSync(absDir);
    const absLog = path.join(absDir, "paseo.log");
    fs.writeFileSync(absLog, "");
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ log: { file: { path: absLog } } }));
    assert.equal(resolveDaemonLogPath({ env: { PASEO_HOME: dir } }), absLog);
    assert.deepEqual(daemonLogFiles({ env: { PASEO_HOME: dir } }), [absLog]);
  });
});

test("parseSlowRpcLines extracts method or requestType, supports ISO times, and counts malformed slow lines as skipped", () => {
  withTempPaseo(() => {
    const iso = new Date(T3).toISOString();
    const text = [
      JSON.stringify({ level: 30, time: T1, msg: "daemon_started", note: "ignored" }),
      slowLine({ time: T1, method: "apm.stats", durationMs: 850 }),
      slowLine({ time: iso, method: undefined, requestType: "workspace.list", durationMs: 510 }),
      // Malformed lines containing ws_slow_request -> skipped.
      "not json ws_slow_request",
      JSON.stringify({ level: 40, time: T1, msg: "other", detail: "ws_slow_request" }),
      JSON.stringify({ level: 40, msg: "ws_slow_request", method: "apm.stats", durationMs: 600 }),
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", method: "apm.stats", durationMs: "600" }),
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", method: "apm.stats", durationMs: -5 }),
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", method: "apm.stats with space", requestType: "safe.type", durationMs: 600 }),
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", method: "a".repeat(201), durationMs: 600 }),
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", method: "/private/notes", durationMs: 600 }),
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", requestType: "../notes", durationMs: 600 }),
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", method: "foo/../bar", durationMs: 600 }),
      // Oversized slow line -> skipped.
      JSON.stringify({ level: 40, time: T1, msg: "ws_slow_request", method: "apm.big", durationMs: 700, pad: "x".repeat(MAX_LINE_BYTES) }),
      // Oversized non-slow line -> ignored, not skipped.
      JSON.stringify({ level: 30, time: T1, msg: "other", pad: "y".repeat(MAX_LINE_BYTES) }),
    ].join("\n");

    const { rows, skipped } = parseSlowRpcLines(text);
    assert.deepEqual(rows, [
      { at: new Date(T1).toISOString(), method: "apm.stats", durationMs: 850 },
      { at: iso, method: "workspace.list", durationMs: 510 },
    ]);
    assert.equal(skipped, 11);
  });
});

test("slowRpcReport and CLI read rotated siblings, filter by --since and --method, and leak no secret or path", () => {
  withTempPaseo((dir) => {
    const SECRET_OTHER = "ghp_FAKE_SECRET_IN_OTHER_LINE_987654321";
    const SECRET_EXTRA = "Bearer FAKE_SECRET_IN_SLOW_EXTRA_FIELD_123456";
    const SECRET_BAD = "sk-FAKE_SECRET_IN_BROKEN_SLOW_LINE_654321";

    const rotated = [
      JSON.stringify({ level: 30, time: T1, msg: "auth", token: SECRET_OTHER }),
      slowLine({ time: OLD, method: "apm.old", durationMs: 999 }),
      slowLine({ time: T1, method: "apm.board.prs", durationMs: 612, authorization: SECRET_EXTRA, rawBody: SECRET_EXTRA }),
      `{"msg":"ws_slow_request","secret":"${SECRET_BAD}"`,
    ].join("\n");
    const active = [
      slowLine({ time: T2, method: undefined, requestType: "agent.status", durationMs: 730, token: SECRET_EXTRA }),
      slowLine({ time: T3, method: "apm.stats", durationMs: 1420, extra: { secret: SECRET_EXTRA } }),
    ].join("\n");

    fs.writeFileSync(path.join(dir, "20261229-0000-01-daemon.log"), `${rotated}\n`);
    fs.writeFileSync(path.join(dir, "daemon.log"), `${active}\n`);

    // Text output via CLI (default --since 7d excludes OLD).
    const textRes = cliIn(PACKAGE_ROOT, "stats", "--slow-rpc", { PASEO_HOME: dir });
    assert.equal(textRes.status, 0, textRes.stderr);
    assert.equal(textRes.calls, "");
    const lines = textRes.stdout.trim().split("\n");
    assert.equal(lines.length, 4);
    assert.match(lines[0], new RegExp(`^${new Date(T1).toISOString().replaceAll(".", "\\.")}\\s+apm\\.board\\.prs\\s+612 ms$`));
    assert.match(lines[1], new RegExp(`^${new Date(T2).toISOString().replaceAll(".", "\\.")}\\s+agent\\.status\\s+730 ms$`));
    assert.match(lines[2], new RegExp(`^${new Date(T3).toISOString().replaceAll(".", "\\.")}\\s+apm\\.stats\\s+1420 ms$`));
    assert.equal(lines[3], "3 slow RPCs (1 skipped)");

    // No secret or file path in text output.
    for (const forbidden of [SECRET_OTHER, SECRET_EXTRA, SECRET_BAD, dir, "daemon.log"]) {
      assert.ok(!textRes.stdout.includes(forbidden), `text output leaked ${forbidden}`);
      assert.ok(!textRes.stderr.includes(forbidden), `stderr leaked ${forbidden}`);
    }

    // JSON output with --method prefix filter.
    const jsonRes = cliIn(PACKAGE_ROOT, "stats", "--slow-rpc", "--method", "apm.", "--json", { PASEO_HOME: dir });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    assert.equal(jsonRes.calls, "");
    for (const forbidden of [SECRET_OTHER, SECRET_EXTRA, SECRET_BAD, dir, "daemon.log"]) {
      assert.ok(!jsonRes.stdout.includes(forbidden), `json output leaked ${forbidden}`);
    }
    const parsed = JSON.parse(jsonRes.stdout);
    assert.deepEqual(Object.keys(parsed).sort(), ["count", "method", "rows", "since", "skipped"]);
    assert.equal(typeof parsed.since, "string");
    assert.equal(parsed.method, "apm.");
    assert.equal(parsed.count, 2);
    assert.equal(parsed.skipped, 1);
    assert.deepEqual(parsed.rows, [
      { at: new Date(T1).toISOString(), method: "apm.board.prs", durationMs: 612 },
      { at: new Date(T3).toISOString(), method: "apm.stats", durationMs: 1420 },
    ]);

    // --since all includes the older row.
    const allRes = cliIn(PACKAGE_ROOT, "stats", "--slow-rpc", "--since", "all", "--method", "apm.", "--json", { PASEO_HOME: dir });
    assert.equal(allRes.status, 0, allRes.stderr);
    const allJson = JSON.parse(allRes.stdout);
    assert.equal(allJson.since, null);
    assert.equal(allJson.count, 3);
    assert.equal(allJson.rows[0].method, "apm.old");
  });
});

test("stats --slow-rpc with no log file prints one line without a path and exits 0", () => {
  withTempPaseo((dir) => {
    const res = cliIn(PACKAGE_ROOT, "stats", "--slow-rpc", { PASEO_HOME: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.calls, "");
    assert.equal(res.stdout.trim(), NO_DAEMON_LOG);
    assert.ok(!res.stdout.includes(dir));
    assert.ok(!res.stdout.includes(".paseo"));

    const jsonRes = cliIn(PACKAGE_ROOT, "stats", "--slow-rpc", "--json", { PASEO_HOME: dir });
    assert.equal(jsonRes.status, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.count, 0);
    assert.equal(parsed.skipped, 0);
    assert.deepEqual(parsed.rows, []);
    assert.equal(parsed.method, null);
    assert.ok(!jsonRes.stdout.includes(dir));
  });
});

test("slowRpcReport counts an unreadable file in skipped without failing or leaking its path", () => {
  withTempPaseo((dir) => {
    const missing = path.join(dir, "missing-secret-name.log");
    const text = slowRpcReport([missing]);
    assert.equal(text, "0 slow RPCs (1 skipped)");
    assert.ok(!text.includes(dir));
    assert.ok(!text.includes("missing-secret-name"));
  });
});

test("APM_DEBUG does not leak config.json path or contents to stderr when config.json is missing or invalid", () => {
  withTempPaseo((dir) => {
    const missingRes = cliIn(PACKAGE_ROOT, "stats", "--slow-rpc", { PASEO_HOME: dir, APM_DEBUG: "1" });
    assert.equal(missingRes.status, 0, missingRes.stderr);
    assert.ok(!missingRes.stderr.includes(dir), `stderr leaked path: ${missingRes.stderr}`);
    assert.ok(!missingRes.stderr.includes("ENOENT"), `stderr leaked error detail: ${missingRes.stderr}`);

    const CONFIG_SECRET = "SECRET_CONFIG_TOKEN_12345";
    fs.writeFileSync(path.join(dir, "config.json"), `{ "broken": "${CONFIG_SECRET}"`);
    const badRes = cliIn(PACKAGE_ROOT, "stats", "--slow-rpc", { PASEO_HOME: dir, APM_DEBUG: "1" });
    assert.equal(badRes.status, 0, badRes.stderr);
    assert.ok(!badRes.stderr.includes(dir), `stderr leaked path: ${badRes.stderr}`);
    assert.ok(!badRes.stderr.includes(CONFIG_SECRET), `stderr leaked config text: ${badRes.stderr}`);
  });
});

test("the follow-up role runs stats --slow-rpc with no ask and the broker classifies it as a read", () => {
  withTempPaseo(() => {
    const { allow, ask } = apmRules("follow-up");
    assert.ok(allow.includes("stats"));
    assert.ok(!ask.includes("stats") && !ask.includes("stats --slow-rpc"));
    const cls = classify({ kind: "command", command: "apm-flow stats --slow-rpc --method apm. --json" });
    assert.ok(cls && "apm" in cls, "expected apm classification");
    assert.deepEqual(cls.apm.caps, ["read"]);
    assert.ok(cls.apm.roles.includes("follow-up"));
  });
});
