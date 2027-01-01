import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collect, compare, experimentFolder, gitCommits, summarize, usage } from "../scripts/context-experiment.mjs";

const counts = { input_tokens: 2, output_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 10,
  cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 2 } };

test("cache lifetime rates and missing attribution", () => {
  assert.equal(usage(counts).usd, 122 / 1e6);
  assert.throws(() => usage({ ...counts, cache_creation: null }), /unknown cache lifetime/);
});

test("match the exact turn, deduplicate split responses, isolate profiles and flag missing logs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-"));
  const projects = path.join(dir,"projects");
  const folder = path.join(projects,"-tmp-w");
  fs.mkdirSync(folder,{ recursive: true });
  const stamp = n => new Date(n*1000).toISOString();
  const run = "abcdef123456", cwd = "/tmp/w";
  const base = { run, cwd, times: { admitted: stamp(2), ended: stamp(6) }, ref: { issue: 1 },
    profile: "local", provider: "claude", role: "implementer", model: "sonnet", phase: "revise" };
  for (const r of [base, { ...base, run: "aaaaaaaaaaaa", profile: "other" },
    { ...base, run: "bbbbbbbbbbbb", cwd: "/tmp/missing" },
    { ...base, run: "cccccccccccc", times: { admitted: stamp(8) } },
    { ...base, run: "dddddddddddd", role: "verifier", result: { status: "fail" } },
    { ...base, run: "eeeeeeeeeeee", role: "verifier", times: { admitted: stamp(4) }, result: { status: "pass" } }]) {
    fs.writeFileSync(path.join(dir,r.run+".json"), JSON.stringify(r));
  }
  const message = { type: "assistant", cwd, message: { model: "claude-sonnet-5-5", usage: counts } };
  const lines = [
    { ...message, timestamp: stamp(1), requestId: "previous" },
    { type: "user", cwd, message: { content: [{ type: "text", text: '## This turn: revise "run": "abcdef123456" private' }] } },
    ...[3,3,4,6].map(i => ({ ...message, timestamp: stamp(i), requestId: "req"+i })),
  ];
  fs.writeFileSync(path.join(folder,"test.jsonl"),lines.map(l => JSON.stringify(l)).join("\n"));
  const sample = await collect(dir, projects, "local", stamp(2), stamp(8));
  assert.equal(sample.rows.length, 2);
  assert.equal(sample.rows[0].gapSeconds, 2);
  assert.equal(sample.rows[0].firstWrite, 5);
  assert.equal(sample.rows[0].requests, 2);
  assert.equal(sample.rows[0].write, 10);
  assert.doesNotMatch(JSON.stringify(sample),/private|tmp\/w/);
  const s = summarize(sample);
  assert.equal(s.excluded, 1);
  assert.equal(s.firstPass, 0);
  assert.equal(s.firstVerdicts, 1);
  assert.equal(s.verifierFails, 1);
});

test("other-session time counts only another transcript, never the turn's own session", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-"));
  const projects = path.join(dir, "projects");
  const folder = path.join(projects, "-tmp-w");
  fs.mkdirSync(folder, { recursive: true });
  const stamp = n => new Date(n * 1000).toISOString();
  const cwd = "/tmp/w";
  const base = { cwd, ref: { issue: 1 }, profile: "local", provider: "claude", role: "implementer", model: "sonnet", phase: "revise" };
  const window = { run1: [10, 20], run2: [30, 40], run3: [50, 60] };
  for (const [name, [a, b]] of Object.entries(window)) {
    const run = name.replace("run", "00000000000");
    fs.writeFileSync(path.join(dir, run + ".json"), JSON.stringify({ ...base, run, times: { admitted: stamp(a), ended: stamp(b) } }));
  }
  const request = (run, at) => [
    { type: "user", cwd, message: { content: [{ type: "text", text: `## This turn: revise "run": "${run}"` }] } },
    { type: "assistant", cwd, timestamp: stamp(at), requestId: "req" + at, message: { model: "claude-sonnet-5-5", usage: counts } },
  ];
  const write = (name, lines) => fs.writeFileSync(path.join(folder, name), lines.map(l => JSON.stringify(l)).join("\n"));
  write("a.jsonl", [...request("000000000001", 12), ...request("000000000002", 32)]);
  write("b.jsonl", request("000000000003", 52));
  const sample = await collect(dir, projects, "local", stamp(0), stamp(100));
  const byRun = Object.fromEntries(sample.rows.map(r => [r.run, r.otherSessionSeconds]));
  assert.deepEqual(byRun, { "000000000001": null, "000000000002": null, "000000000003": 20 });
  assert.doesNotMatch(JSON.stringify(sample), /tmp\/w|a\.jsonl|b\.jsonl|firstAt|"file"/);
});

test("compare only similar phases, gaps, effort and position within the window", () => {
  const row = { issue: 1, phase: "revise", model: "sonnet", effort: "low", gapSeconds: 65, firstWrite: 100, usd: 1 };
  const before = { rows: [row, { ...row, firstWrite: 20 }] };
  const after = { rows: [{ ...row, firstWrite: 50 }, { ...row, firstWrite: 10 },
    { ...row, gapSeconds: 3600 }, { ...row, effort: "medium" }, { ...row, phase: "ci-fix" }] };
  const c = compare(before, after);
  assert.equal(c.matched, 2);
  assert.equal(c.unmatched, 3);
  assert.equal(c.firstWriteChangePercent, -50);
  assert.equal(c.costPerTurnChangePercent, 0);
  assert.equal(compare(before, { rows: [] }).costPerTurnChangePercent, null);
});

test("named studies keep existing baselines separate and reject path components", () => {
  const root = os.tmpdir();
  const base = path.join(root, ".apm", "context-experiment");
  assert.equal(experimentFolder(root), base);
  assert.equal(experimentFolder(root, "prefix-1"), path.join(base, "studies", "prefix-1"));
  assert.notEqual(experimentFolder(root, "prefix-1"), experimentFolder(root, "prefix-2"));
  for (const name of ["", "..", "/tmp", "a/b", "a\\b", "a".repeat(65)]) {
    assert.throws(() => experimentFolder(root, name), /experiment name/);
  }
});

test("read dated run folders and keep other providers visible but unpriced", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "context-"));
  fs.mkdirSync(path.join(dir, "2026-12-14"));
  const stamp = n => new Date(n * 1000).toISOString();
  const base = { cwd: "/tmp/w", times: { admitted: stamp(2), ended: stamp(6) }, ref: { issue: 1 },
    profile: "local", role: "implementer", model: "m", phase: "implement" };
  fs.writeFileSync(path.join(dir, "2026-12-14", "a.json"), JSON.stringify({ ...base, run: "aaaaaaaaaaaa", provider: "codex" }));
  fs.writeFileSync(path.join(dir, "2026-12-14", "b.json"), JSON.stringify({ ...base, run: "bbbbbbbbbbbb", provider: "muse" }));
  const sample = await collect(dir, path.join(dir, "none"), "local", stamp(2), stamp(8));
  const s = summarize(sample);
  assert.deepEqual(s.providers, { codex: 1, muse: 1 });
  assert.equal(s.turns, 0);
  assert.equal(s.excluded, 2);
  assert.deepEqual(s.excludedReasons, { "no usage source for codex": 1, "no usage source for muse": 1 });
});

test("gitCommits reads the local history and gives null when git cannot", () => {
  const commits = gitCommits(process.cwd(), 0);
  assert.ok(Array.isArray(commits) && commits.length > 0);
  assert.match(commits[0].sha, /^[0-9a-f]{40}$/);
  assert.ok(Number.isFinite(Date.parse(commits[0].at)));
  assert.equal(typeof commits[0].subject, "string");
  assert.equal(gitCommits(path.join(os.tmpdir(), "context-no-such-folder"), 0), null);
});
