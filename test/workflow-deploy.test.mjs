import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEPLOYMENTS_FILE,
  formatDeployments,
  listDeployments,
  parseDeployments,
  recordEnd,
  recordStart,
} from "../workflow/lib/deploy.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test("deploy ledger: start then end leaves one complete JSON line", () => {
  const dir = tmpDir("apm-deploy-");
  try {
    const t0 = Date.parse("2026-12-06T06:00:00.000Z");
    const t1 = Date.parse("2026-12-06T06:02:30.000Z");
    const started = recordStart(dir, {
      repo: "acme/widgets",
      sha: "abcdef1234567890",
      ref: "main",
      actor: "deployer",
      agentId: "agent-1",
      run: "run-42",
      now: t0,
    });
    assert.match(started.id, /^[0-9a-f]{7}-20261206T060000Z$/);
    assert.equal(started.status, "running");
    assert.equal(started.startedAt, "2026-12-06T06:00:00.000Z");
    assert.equal(started.endedAt, null);
    assert.deepEqual(started.links, []);
    assert.equal(started.failure, null);

    const ended = recordEnd(dir, {
      id: started.id,
      status: "succeeded",
      summary: "deployed v1.2.3",
      links: ["https://example.com/release/1", "https://example.com/logs/1"],
      now: t1,
    });
    assert.equal(ended.id, started.id);
    assert.equal(ended.status, "succeeded");
    assert.equal(ended.endedAt, "2026-12-06T06:02:30.000Z");
    assert.equal(ended.summary, "deployed v1.2.3");
    assert.deepEqual(ended.links, ["https://example.com/release/1", "https://example.com/logs/1"]);
    assert.equal(ended.agentId, "agent-1");
    assert.equal(ended.run, "run-42");

    const rawLines = fs.readFileSync(path.join(dir, DEPLOYMENTS_FILE), "utf8").trim().split("\n");
    assert.equal(rawLines.length, 1);
    assert.deepEqual(JSON.parse(rawLines[0]), ended);

    // Ending an already-ended deployment is refused: a retry is a new deployment.
    assert.throws(
      () => recordEnd(dir, { id: started.id, status: "failed", failure: "late", now: t1 + 1000 }),
      /already ended/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy ledger: failed deployment records failure and status", () => {
  const dir = tmpDir("apm-deploy-");
  try {
    const t0 = Date.parse("2026-12-06T07:00:00.000Z");
    const t1 = Date.parse("2026-12-06T07:01:00.000Z");
    const started = recordStart(dir, { repo: "acme/widgets", sha: "11112222", ref: "v0.6.1", now: t0 });
    const ended = recordEnd(dir, {
      id: started.id,
      status: "failed",
      summary: "health check timed out",
      failure: "GET /health returned 503",
      agentId: "deploy-bot",
      run: "r-99",
      now: t1,
    });
    assert.equal(ended.status, "failed");
    assert.equal(ended.failure, "GET /health returned 503");
    assert.equal(ended.agentId, "deploy-bot");
    assert.equal(ended.run, "r-99");

    const { deployments, warnings } = listDeployments(dir);
    assert.deepEqual(warnings, []);
    assert.equal(deployments.length, 1);
    assert.deepEqual(deployments[0], ended);
    assert.match(formatDeployments(deployments), /failed\s+1111222\s+v0\.6\.1.*GET \/health returned 503/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy ledger: two deployments of the same sha get distinct ids and list newest first", () => {
  const dir = tmpDir("apm-deploy-");
  try {
    const t0 = Date.parse("2026-12-06T08:00:00.000Z");
    const first = recordStart(dir, { repo: "acme/widgets", sha: "deadbeef1234", ref: "main", now: t0 });
    recordEnd(dir, { id: first.id, status: "failed", failure: "transient error", now: t0 + 10_000 });

    // Same sha and even the exact same start timestamp still produces a unique id and sorts newest first.
    const second = recordStart(dir, { repo: "acme/widgets", sha: "deadbeef1234", ref: "main", now: t0 });
    assert.notEqual(second.id, first.id);
    recordEnd(dir, { id: second.id, status: "succeeded", summary: "retry ok", now: t0 + 20_000 });

    const { deployments, warnings } = listDeployments(dir);
    assert.deepEqual(warnings, []);
    assert.equal(deployments.length, 2);
    assert.equal(deployments[0].id, second.id);
    assert.equal(deployments[0].status, "succeeded");
    assert.equal(deployments[1].id, first.id);
    assert.equal(deployments[1].status, "failed");

    const limited = listDeployments(dir, { limit: 1 });
    assert.equal(limited.deployments.length, 1);
    assert.equal(limited.deployments[0].id, second.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy ledger: malformed lines are skipped with warnings and preserved across writes", () => {
  const dir = tmpDir("apm-deploy-");
  try {
    const valid = {
      id: "aaa1111-20261206T050000Z",
      repo: "acme/widgets",
      sha: "aaa1111",
      ref: "main",
      status: "succeeded",
      startedAt: "2026-12-06T05:00:00.000Z",
      endedAt: "2026-12-06T05:01:00.000Z",
      actor: null,
      agentId: null,
      run: null,
      summary: "ok",
      links: [],
      failure: null,
    };
    const file = path.join(dir, DEPLOYMENTS_FILE);
    fs.writeFileSync(
      file,
      [
        JSON.stringify(valid),
        "{not json",
        JSON.stringify({ id: "bad-status", sha: "bbb", status: "unknown", startedAt: "2026-12-06T05:05:00.000Z" }),
        JSON.stringify(["not", "an", "object"]),
        "",
      ].join("\n"),
    );

    const before = listDeployments(dir);
    assert.equal(before.deployments.length, 1);
    assert.equal(before.deployments[0].id, valid.id);
    assert.equal(before.warnings.length, 3);
    assert.match(before.warnings[0], /:2: malformed JSON/);
    assert.match(before.warnings[1], /:3: invalid status/);
    assert.match(before.warnings[2], /:4: expected a JSON object/);

    const next = recordStart(dir, { repo: "acme/widgets", sha: "ccc3333", now: Date.parse("2026-12-06T06:00:00.000Z") });
    const after = listDeployments(dir);
    assert.equal(after.deployments.length, 2);
    assert.equal(after.deployments[0].id, next.id);
    assert.equal(after.warnings.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy ledger: missing file or directory returns empty list without warnings", () => {
  const dir = tmpDir("apm-deploy-empty-");
  try {
    assert.deepEqual(listDeployments(dir), { deployments: [], warnings: [] });
    assert.deepEqual(listDeployments(path.join(dir, "nonexistent")), { deployments: [], warnings: [] });
    assert.equal(formatDeployments([]), "(no deployments)");
    assert.deepEqual(parseDeployments(null), { deployments: [], warnings: [] });
    assert.throws(() => recordEnd(dir, { id: "missing", status: "succeeded" }), /not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cli: apm-flow deploy record and deploy list work end-to-end", () => {
  const repo = tmpDir("apm-deploy-repo-");
  const state = tmpDir("apm-deploy-state-");
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
    const env = { ...process.env, XDG_STATE_HOME: state };
    const cli = (...args) =>
      spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], {
        cwd: repo,
        encoding: "utf8",
        env,
      });

    // Absent file returns empty JSON array cleanly and creates no state directory; --end on missing id does not create it either.
    const empty = cli("deploy", "list", "--json");
    assert.equal(empty.status, 0, empty.stderr);
    assert.deepEqual(JSON.parse(empty.stdout), []);
    assert.equal(cli("deploy", "record", "--end", "--id", "missing", "--status", "succeeded").status, 2);
    assert.equal(fs.existsSync(path.join(state, "apm", "acme-widgets")), false);

    // Start then end with repeatable --link flags.
    const s1 = cli("deploy", "record", "--start", "--sha", "abcdef123456", "--ref", "main");
    assert.equal(s1.status, 0, s1.stderr);
    const id1 = s1.stdout.trim();
    assert.ok(id1.length > 0);

    const e1 = cli(
      "deploy",
      "record",
      "--end",
      "--id",
      id1,
      "--status",
      "succeeded",
      "--summary",
      "shipped",
      "--link",
      "https://example.com/1",
      "--link",
      "https://example.com/2",
      "--agent",
      "ag-1",
      "--run",
      "run-1",
    );
    assert.equal(e1.status, 0, e1.stderr);

    const listed = cli("deploy", "list", "--json");
    assert.equal(listed.status, 0, listed.stderr);
    const rows = JSON.parse(listed.stdout);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, id1);
    assert.equal(rows[0].repo, "acme/widgets");
    assert.equal(rows[0].sha, "abcdef123456");
    assert.equal(rows[0].ref, "main");
    assert.equal(rows[0].status, "succeeded");
    assert.equal(rows[0].summary, "shipped");
    assert.deepEqual(rows[0].links, ["https://example.com/1", "https://example.com/2"]);
    assert.equal(rows[0].agentId, "ag-1");
    assert.equal(rows[0].run, "run-1");

    // Append a malformed line and verify warning goes to stderr while --json stdout stays valid JSON.
    const file = path.join(state, "apm", "acme-widgets", DEPLOYMENTS_FILE);
    fs.appendFileSync(file, "not-valid-json\n");
    const withWarn = cli("deploy", "list", "--repo", "Acme/Widgets", "--limit", "5", "--json");
    assert.equal(withWarn.status, 0);
    assert.equal(JSON.parse(withWarn.stdout).length, 1);
    assert.match(withWarn.stderr, /warning: deployments\.jsonl:2: malformed JSON/);

    // Invalid flag combinations, path traversal in --repo, and stray positional arguments exit 2.
    assert.equal(cli("deploy", "record", "--start", "--end", "--sha", "abc").status, 2);
    assert.equal(cli("deploy", "record", "--start", "--sha", "abc", "--status", "succeeded").status, 2);
    assert.equal(cli("deploy", "record", "--start", "--sha", "abc", "--summary", "").status, 2);
    assert.equal(cli("deploy", "record", "--start", "--sha", "abc", "stray").status, 2);
    assert.equal(cli("deploy", "record", "--start", "--sha", "abc", "--repo", "../escape").status, 2);
    assert.equal(cli("deploy", "list", "--repo", "../escape").status, 2);
    assert.equal(cli("deploy", "list", "--limit", "0").status, 2);
    assert.equal(cli("deploy", "list", "stray").status, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});
