import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fetchSnapshot, isRateLimitError, writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readHealth, tick } from "../workflow/lib/engine/tick.mjs";
import { formatEngineStatus } from "../workflow/lib/engine/cli.mjs";
import { listRuns } from "../workflow/lib/engine/runs.mjs";
import { githubRateLimitCheck } from "../workflow/lib/preflight.mjs";
import { repoSnapshot } from "../server/agents.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "apm-rl-"));

const baseConfig = (root) => ({
  root,
  maintainers: ["alice"],
  identity: "app",
  appSlug: "apm-bot-acme",
  branchPrefix: "agent/issue-",
  dispatch: {
    provider: "agy:gemini",
    providers: ["agy:gemini"],
    capacity: { implementer: 1, verifier: 1, lander: 1 },
  },
  providers: { agy: { pools: { gemini: { models: { default: ["m1"] } } } } },
});

test("isRateLimitError recognizes GitHub GraphQL and REST rate-limit errors", () => {
  assert.equal(isRateLimitError(new Error("GraphQL: API rate limit already exceeded for user ID 123456")), true);
  assert.equal(isRateLimitError(new Error("HTTP 429: secondary rate limit")), true);
  assert.equal(isRateLimitError(new Error("network timeout")), false);
});

test("fetchSnapshot captures rateLimit and identity from GraphQL response", () => {
  const snap = fetchSnapshot({
    repo: "acme/widgets",
    identity: "app",
    now: () => Date.parse("2026-12-08T00:00:00Z"),
    graphql: () => ({
      data: {
        rateLimit: { limit: 5000, remaining: 4969, resetAt: "2026-12-08T01:00:00Z", cost: 1 },
        repository: {
          defaultBranchRef: { name: "main" },
          issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    }),
  });
  assert.deepEqual(snap.rateLimit, {
    limit: 5000,
    remaining: 4969,
    resetAt: "2026-12-08T01:00:00Z",
    cost: 1,
    identity: "app",
  });
});

test("tick backs off exponentially on rate-limit errors, skips refresh while backing off, and never starts or fails runs", async () => {
  const dir = tmp();
  let t = Date.parse("2026-12-08T00:00:00Z");
  let refreshCalls = 0;
  let launchCalls = 0;
  // Seed an existing snapshot with a Ready issue so fill() would normally start a run.
  writeSnapshot(dir, {
    v: 1,
    repo: "acme/widgets",
    at: new Date(t - 30_000).toISOString(),
    defaultBranch: "main",
    issues: [{ number: 42, title: "Test", body: "", labels: [{ name: "Ready" }], user: { login: "alice", type: "User" }, type: null, created_at: new Date(t).toISOString(), updated_at: new Date(t).toISOString(), items: [], complete: true }],
    prs: [],
  });
  const engine = {
    dir,
    config: baseConfig(dir),
    repo: "acme/widgets",
    now: () => t,
    gh: { openIssues: () => [], openPrs: () => [], defaultBranch: () => "main", issueItems: () => [], prItems: () => [], headAt: () => null },
    github: {
      refresh: () => {
        refreshCalls++;
        throw new Error("GraphQL: API rate limit already exceeded for user ID 123456");
      },
    },
    launcher: {
      backend: "paseo",
      build: () => {
        launchCalls++;
        return { prompt: "hi", cwd: dir };
      },
    },
    backends: { paseo: { kind: "paseo", list: async () => [], create: async () => ({ agentId: "a1" }) } },
  };

  // First tick hits rate limit -> 60s back-off, no runs started or failed.
  const r1 = await tick(engine);
  assert.equal(refreshCalls, 1);
  assert.equal(launchCalls, 0);
  assert.equal(listRuns(dir).length, 0);
  assert.equal(r1.rateLimited.attempts, 1);
  assert.match(r1.health.error, /rate limited until 2026-12-08T00:01:00\.000Z/);
  assert.match(formatEngineStatus(dir, listRuns(dir), t), /GitHub\s+rate limited until 2026-12-08T00:01:00\.000Z/);
  assert.equal(githubRateLimitCheck(dir, t).ok, false);

  // Second tick 30s later -> skips refresh, still backing off.
  t += 30_000;
  const r2 = await tick(engine);
  assert.equal(refreshCalls, 1);
  assert.equal(launchCalls, 0);
  assert.equal(r2.rateLimited.attempts, 1);

  // Third tick after 60s -> tries again, fails again -> 120s back-off.
  t += 31_000;
  const r3 = await tick(engine);
  assert.equal(refreshCalls, 2);
  assert.equal(r3.rateLimited.attempts, 2);
  assert.equal(Date.parse(r3.rateLimited.until) - t, 120_000);

  // Fourth tick after 120s -> succeeds, clears backoff, records rateLimit.
  t += 121_000;
  engine.github.refresh = () => ({
    v: 1, repo: "acme/widgets", at: new Date(t).toISOString(), defaultBranch: "main",
    rateLimit: { limit: 5000, remaining: 4950, resetAt: new Date(t + 1800_000).toISOString(), cost: 1, identity: "app" },
    issues: [], prs: [],
  });
  const r4 = await tick(engine);
  assert.equal(r4.rateLimited, undefined);
  assert.equal(readHealth(dir).rateLimitBackoff, undefined);
  assert.equal(readHealth(dir).rateLimit.remaining, 4950);
  assert.match(formatEngineStatus(dir, listRuns(dir), t), /GitHub\s+4950\/5000 GraphQL \(app\)/);
  assert.equal(githubRateLimitCheck(dir, t).ok, true);
});

test("githubRateLimitCheck warns below threshold", () => {
  const dir = tmp();
  const t = Date.parse("2026-12-08T00:00:00Z");
  fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify({
    v: 1, host: "h", pid: 1, lastTick: new Date(t).toISOString(), durationMs: 10, error: null,
    rateLimit: { limit: 5000, remaining: 120, resetAt: "2026-12-08T00:45:00Z", identity: "user" },
  }));
  const c = githubRateLimitCheck(dir, t);
  assert.equal(c.ok, false);
  assert.equal(c.level, "warn");
  assert.match(c.detail, /GraphQL budget low: 120\/5000 \(user\)/);
});

test("repoSnapshot reads fresh snapshot.json and rejects stale ones", () => {
  const base = tmp();
  const dir = path.join(base, "acme-widgets");
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.parse("2026-12-08T00:10:00Z");
  fs.writeFileSync(path.join(dir, "snapshot.json"), JSON.stringify({
    v: 1, repo: "acme/widgets", at: "2026-12-08T00:05:00Z", issues: [], prs: [],
  }));
  assert.ok(repoSnapshot("acme/widgets", 15 * 60_000, base, now));
  assert.equal(repoSnapshot("acme/widgets", 60_000, base, now), null);
});

test("repoSnapshot keeps the parsed snapshot until the file changes or goes", () => {
  const base = tmp();
  const dir = path.join(base, "acme-widgets");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "snapshot.json");
  const now = Date.parse("2026-12-08T00:10:00Z");
  const put = (issues, sec) => {
    fs.writeFileSync(file, JSON.stringify({ v: 1, repo: "acme/widgets", at: "2026-12-08T00:05:00Z", issues, prs: [] }));
    fs.utimesSync(file, sec, sec);
  };
  put([], 1_700_000_000);
  const first = repoSnapshot("acme/widgets", 15 * 60_000, base, now);
  assert.ok(first);
  assert.equal(repoSnapshot("acme/widgets", 15 * 60_000, base, now), first);
  // The age check runs on every call, also for a cached document.
  assert.equal(repoSnapshot("acme/widgets", 60_000, base, now), null);
  put([{ number: 1 }], 1_700_000_100);
  assert.equal(repoSnapshot("acme/widgets", 15 * 60_000, base, now).issues.length, 1);
  fs.rmSync(file);
  assert.equal(repoSnapshot("acme/widgets", 15 * 60_000, base, now), null);
  put([], 1_700_000_100);
  assert.deepEqual(repoSnapshot("acme/widgets", 15 * 60_000, base, now).issues, []);
});
