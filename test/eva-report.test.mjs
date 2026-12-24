import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { privateContent } from "../server/github-privacy.mjs";
import { ORIGINS, generateReport, main, renderProposals, renderSummary } from "../scripts/eva/report.mjs";

const SINCE = "2026-12-10T00:00:00Z";
const UNTIL = "2026-12-12T00:00:00Z";
const REPO = "owner/fixture";
const HEAD40 = "a".repeat(40);
const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "eva");

let tmp;
let netCalls;
let savedFetch;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-report-"));
  netCalls = 0;
  savedFetch = globalThis.fetch;
  globalThis.fetch = () => {
    netCalls++;
    throw new Error("network is not allowed in this test");
  };
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(netCalls, 0);
});

const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function put(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}
function commitAll(dir) {
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "initial"]);
}
function hashTree(dir) {
  const h = crypto.createHash("sha256");
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else h.update(path.relative(dir, p)).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

const ifs = (n) => Array.from({ length: n }, (_, i) => `  if (a === ${i}) return ${i};`).join("\n");
const complex = (name) => `export function ${name}(a) {\n${ifs(10)}\n  return 0;\n}\n`;
const lcov = (file, miss) => {
  const rows = [`SF:${file}`];
  for (let l = 2; l <= 11; l++) rows.push(`BRDA:${l},0,0,1`, `BRDA:${l},0,1,${miss.includes(l) ? "-" : 1}`);
  rows.push("end_of_record");
  return `${rows.join("\n")}\n`;
};

// A repository with one positive case and one clean control for each repository source.
function makeRepo({ positive = true } = {}) {
  const dir = path.join(tmp, positive ? "repo" : "clean-repo");
  put(dir, {
    "eslint.config.mjs": 'export default [{ files: ["**/*.mjs"], rules: { "no-empty": "error" } }];\n',
    "eslint-suppressions.json": `${JSON.stringify(positive ? { "src/violation.mjs": { "no-empty": { count: 1 } }, "src/clean.mjs": { "no-empty": { count: 1 } } } : {})}\n`,
    "src/violation.mjs": "if (globalThis.ok) {}\n",
    "src/clean.mjs": "export const value = 42;\n",
    "docs/a.md": positive ? "[good](b.md) and [bad](missing.md)\n" : "[good](b.md)\n",
    "docs/b.md": "# b\n",
    "scripts/gap.mjs": complex("gap"),
    "scripts/covered.mjs": complex("covered"),
  });
  commitAll(dir);
  const file = path.join(tmp, positive ? "lcov.info" : "clean-lcov.info");
  fs.writeFileSync(file, positive ? `${lcov("scripts/gap.mjs", [5])}${lcov("scripts/covered.mjs", [])}` : lcov("scripts/covered.mjs", []));
  return { dir, lcov: file };
}

const runRec = (id, role, state, result, at, phase = role === "implementer" ? "implement" : role) => ({
  run: id,
  role,
  phase,
  attempt: 1,
  state,
  ref: { issue: 5, pr: 7 },
  profile: "claude",
  provider: "claude",
  model: "claude-x",
  times: { admitted: at, reported: at, ended: at, updated: at },
  ...(result ? { result } : {}),
});

// An engine state directory with one reviewer finding, one verifier failure, one merged PR and one CI failure.
function makeState({ empty = false } = {}) {
  const dir = path.join(tmp, empty ? "empty-state" : "state");
  fs.mkdirSync(dir, { recursive: true });
  if (empty) return dir;
  const files = {
    "runs/2026-12-10/r1.json": runRec("r1", "implementer", "done", null, "2026-12-10T07:00:00Z"),
    "runs/2026-12-10/r2.json": runRec("r2", "reviewer", "reported", { status: "reviewed", findings: 2, head: HEAD40 }, "2026-12-10T08:00:00Z"),
    "runs/2026-12-10/r3.json": runRec("r3", "verifier", "reported", { status: "fail", head: HEAD40 }, "2026-12-10T09:00:00Z"),
    "runs/2026-12-10/r4.json": runRec("r4", "implementer", "recorded", { status: "awaiting-approval" }, "2026-12-10T06:30:00Z", "ci-fix"),
  };
  for (const [rel, rec] of Object.entries(files)) put(dir, { [rel]: JSON.stringify(rec) });
  const lines = [
    { at: "2026-12-10T10:00:00Z", kind: "merged", pr: 7, issue: 5, sha: "abcdef1234567", base: "main", files: ["src/a.mjs"] },
    { at: "2026-12-10T06:00:00Z", kind: "implementer.event", event: "ci-fix", issue: 5, pr: 7, head: "abcdef1234567", key: "ci-fix:abcdef1234567:1001,1002", source: "ci" },
  ];
  put(dir, { "events/2026-12-10.jsonl": `${lines.map((l) => JSON.stringify(l)).join("\n")}\n` });
  return dir;
}

const gen = (over = {}) => {
  const repo = over.repo ?? makeRepo();
  return generateReport({
    since: SINCE,
    until: UNTIL,
    stateDir: over.stateDir ?? makeState(),
    repository: REPO,
    root: repo.dir,
    storeDir: over.storeDir ?? path.join(tmp, "store"),
    scratchRoot: path.join(tmp, "scratch"),
    lcov: repo.lcov,
    ...over.rest,
  });
};
const store = (name = "store") => path.join(tmp, name);
const read = (rel, s = store()) => fs.readFileSync(path.join(s, rel), "utf8");
const result = (report, id) => report.collectors.find((c) => c.id === id).result;

test("summary: shows the quality and person-required groups with their unknown rows, from the JSON values", () => {
  const tally = { cohort: 3, rates: { firstPass: 0.5, rework: 0.25, blocked: null, abandoned: 0, regression: null } };
  const report = {
    repository: REPO, window: { since: SINCE, until: UNTIL }, snapshot: "s", revision: "r", coverage: { complete: true, collectors: [] }, snapshotCoverage: {},
    deliveries: { byOrigin: { human: 1, generated: 2, unknown: 3, other: 0, total: 6 } },
    samples: { harvested: { bySource: {}, total: 0 } }, history: { retained: {} },
    collectors: [
      { id: "quality", result: { cohort: 3, groups: { origin: { coverage: { unknown: 1 }, values: { generated: tally, unknown: { ...tally, cohort: 1 } } } } } },
      { id: "intervention", result: { decisions: { admittedIssues: 2, groups: { size: { coverage: { labeled: 1, unknown: 1 }, values: { M: { admittedIssues: 1, person: 1, perAdmittedIssue: 1 }, unknown: { admittedIssues: 1, person: 0, perAdmittedIssue: 0 } } } } } } },
    ],
  };
  const s = renderSummary(report);
  assert.match(s, /\| generated \| 3 \| 50% \| 25% \| none \| 0% \| none \|/);
  assert.match(s, /\| unknown \| 1 \|/);
  assert.match(s, /Person required by size \(unknown: 1\)/);
  assert.match(s, /\| M \| 1 \| 1 \| 1 \|/);
  assert.match(s, /\| unknown \| 1 \| 0 \| 0 \|/);
});

test("AC-1, AC-2, AC-3: one run writes report.json and summary.md with the five sources and every count in step", async () => {
  const r = await gen();
  assert.equal(r.complete, true);
  assert.deepEqual(fs.readdirSync(store()).sort(), ["history", "report.json", "summary.md"]);
  const report = JSON.parse(read("report.json"));
  assert.equal(read("summary.md"), renderSummary(report));
  // Each selected proposal appears in the summary with the counts of report.json.
  const picked = result(report, "proposals").proposals;
  assert.ok(picked.length > 0);
  for (const x of picked) {
    assert.ok(read("summary.md").includes(`### ${x.kind === "diagnosis" ? "Diagnosis task" : "Repair"}: ${x.target.path ?? x.target.symbol}`));
    if (x.affected > 0) assert.ok(read("summary.md").includes(`- affected issues: ${x.affected} (${x.issues.slice(0, 5).map((n) => `#${n}`).join(", ")}`));
  }
  assert.equal(report.coverage.complete, true);
  assert.deepEqual(
    report.coverage.collectors.map((c) => [c.id, c.status]),
    ["eslint-suppressions", "doc-links", "coverage-gaps", "review-outcomes", "ci-recovery", "quality", "intervention", "permissions", "failures", "proposals"].map((id) => [id, "ok"]),
  );

  // All five sources give a positive result.
  assert.deepEqual(result(report, "eslint-suppressions").counts, { active: 1, obsolete: 1, failed: 0 });
  assert.equal(result(report, "doc-links").samples.length, 1);
  assert.equal(result(report, "coverage-gaps").samples.length, 1);
  assert.equal(result(report, "review-outcomes").samples.length, 2);
  assert.ok(result(report, "ci-recovery").summary.chains >= 1);
  assert.deepEqual(report.samples.harvested.bySource, { "eslint-suppressions": 2, "doc-links": 1, "coverage-gaps": 1, "review-outcomes": 2 });
  assert.equal(report.samples.harvested.total, 6);
  assert.deepEqual(report.history.retained, report.samples.harvested.bySource);

  // The origin of a merged delivery is unknown today and is never counted as human.
  assert.deepEqual(report.deliveries.byOrigin, { human: 0, generated: 0, unknown: 1, other: 0, total: 1 });
  assert.deepEqual(ORIGINS, ["human", "generated", "unknown", "other"]);

  // Quality, intervention, failures and proposals results are in the report, and the summary shows their counts.
  const summary = read("summary.md");
  const counts = result(report, "proposals").counts;
  assert.match(summary, new RegExp(`- candidates: ${counts.candidates}\\n- selected: ${counts.selected}\\n- excluded: ${counts.excluded}\\n- invalid: ${counts.invalid}\\n`));
  assert.equal(counts.candidates, counts.selected + counts.excluded);
  for (const c of report.coverage.collectors) assert.ok(summary.includes(`| ${c.id} | ${c.status} | ${c.coverage.records} | ${c.coverage.files} | ${c.coverage.bytes} |`));
  assert.match(summary, /## Merged deliveries by origin\n\n\| human \| generated \| unknown \| other \| total \|\n\|---\|---\|---\|---\|---\|\n\| 0 \| 0 \| 1 \| 0 \| 1 \|/);
  assert.equal(result(report, "failures").candidates.length, summary.match(/^\| [\w-]+ \| [\w-]+ \| \d+ \| (true|false) \| [\w-]+ \|$/gm).length);
  assert.ok(result(report, "quality").denominators);
  assert.ok(result(report, "intervention").decisions);
});

test("AC-3: empty inputs and clean controls give zero findings", async () => {
  const r = await gen({ repo: makeRepo({ positive: false }), stateDir: makeState({ empty: true }) });
  assert.equal(r.complete, true);
  const report = JSON.parse(read("report.json"));
  assert.equal(report.samples.harvested.total, 0);
  assert.deepEqual(result(report, "eslint-suppressions").counts, { active: 0, obsolete: 0, failed: 0 });
  assert.equal(result(report, "failures").candidates.length, 0);
  assert.equal(result(report, "proposals").counts.selected, 0);
  assert.deepEqual(report.deliveries.byOrigin, { human: 0, generated: 0, unknown: 0, other: 0, total: 0 });
});

test("AC-4: a failed write keeps the previous report.json and summary.md and names the reason", async () => {
  const repo = makeRepo();
  const stateDir = makeState();
  await gen({ repo, stateDir });
  const before = { report: read("report.json"), summary: read("summary.md") };
  const later = (extra) => generateReport({ since: SINCE, until: "2026-12-12T12:00:00Z", stateDir, repository: REPO, root: repo.dir, storeDir: store(), scratchRoot: path.join(tmp, "scratch"), lcov: repo.lcov, ...extra });
  const failOn = (name) => ({ rename: (from, to) => (to.endsWith(name) ? (() => { throw new Error("disk"); })() : fs.renameSync(from, to)) });
  for (const name of ["summary.md", "report.json"]) {
    await assert.rejects(later({ io: failOn(name) }), /disk/);
    assert.equal(read("report.json"), before.report, name);
    assert.equal(read("summary.md"), before.summary, name);
    assert.equal(JSON.parse(read("incomplete.json")).coverage.reason, "write:failed");
  }
  assert.deepEqual(fs.readdirSync(store()).filter((n) => n.endsWith(".tmp")), []);
  // A later good run replaces the pair and removes incomplete.json.
  const ok = await later({});
  assert.equal(ok.complete, true);
  assert.notEqual(read("report.json"), before.report);
  assert.equal(fs.existsSync(path.join(store(), "incomplete.json")), false);
});

test("AC-4: an outer abort and each exhausted budget keep the previous pair and write incomplete.json", async () => {
  const repo = makeRepo();
  const stateDir = makeState();
  await gen({ repo, stateDir });
  const before = { report: read("report.json"), summary: read("summary.md") };
  const ctl = new AbortController();
  ctl.abort("cancelled");
  const cases = [
    [{ signal: ctl.signal }, "cancelled"],
    [{ limits: { maxRecords: 3 } }, /^budget:/],
    [{ limits: { maxOutputBytes: 200 } }, "budget:maxOutputBytes"],
    [{ limits: { maxElapsedMs: 0 } }, /^budget:/],
  ];
  for (const [rest, reason] of cases) {
    const r = await gen({ repo, stateDir, rest });
    assert.equal(r.complete, false, JSON.stringify(rest));
    const inc = JSON.parse(read("incomplete.json"));
    assert.equal(inc.coverage.complete, false);
    if (typeof reason === "string") assert.equal(inc.coverage.reason, reason);
    else assert.match(inc.coverage.reason, reason);
    assert.equal(read("report.json"), before.report);
    assert.equal(read("summary.md"), before.summary);
  }
});

test("an incomplete run commits nothing to the history, also when only the snapshot is truncated", async () => {
  const r = await gen({ rest: { limits: { maxFileBytes: 200 } } });
  assert.equal(r.complete, false);
  assert.match(JSON.parse(read("incomplete.json")).coverage.reason, /^budget:/);
  assert.equal(fs.existsSync(path.join(store(), "history", "samples")), false);
  assert.equal(fs.existsSync(path.join(store(), "history", "checkpoints")), false);
});

test("the run limits reach the eslint-suppressions and doc-links collectors", async () => {
  // Only the two git blobs are over the limit: the other collectors read nothing that large.
  const dir = path.join(tmp, "big-blobs");
  put(dir, {
    "eslint.config.mjs": 'export default [{ files: ["**/*.mjs"], rules: {} }];\n',
    "eslint-suppressions.json": `{"src/a.mjs":{"no-empty":{"count":1}}}${" ".repeat(2000)}\n`,
    "docs/a.md": `[b](b.md)\n${"x".repeat(2000)}\n`,
    "docs/b.md": "# b\n",
  });
  commitAll(dir);
  const r = await gen({ repo: { dir, lcov: null }, stateDir: makeState({ empty: true }), rest: { limits: { maxFileBytes: 1000 } } });
  assert.equal(r.complete, false);
  const statuses = Object.fromEntries(JSON.parse(read("incomplete.json")).coverage.collectors.map((c) => [c.id, c.status]));
  assert.equal(statuses["eslint-suppressions"], "partial");
  assert.equal(statuses["doc-links"], "partial");
  assert.equal(statuses["coverage-gaps"], "ok");
  // With the default limits the same repository gives a complete run.
  const ok = await gen({ repo: { dir, lcov: null }, stateDir: makeState({ empty: true }) });
  assert.equal(ok.complete, true);
});

test("the evidence file is read with a size bound and the errors name no path", async () => {
  const repo = makeRepo();
  const stateDir = makeState();
  const missing = path.join(tmp, "no-such-evidence.jsonl");
  await assert.rejects(gen({ repo, stateDir, rest: { evidence: missing } }), (e) => /evidence file is missing/.test(e.message) && !e.message.includes(tmp));
  const big = path.join(tmp, "evidence.jsonl");
  fs.writeFileSync(big, "x".repeat(500));
  await assert.rejects(gen({ repo, stateDir, rest: { evidence: big, limits: { maxFileBytes: 100 } } }), (e) => /evidence file is not a regular file under 100 bytes/.test(e.message) && !e.message.includes(tmp));
});

test("AC-5: a run interrupted while it commits resumes to the same report as a fresh run, and a repeat adds no samples", async () => {
  const repo = makeRepo();
  const stateDir = makeState();
  // The first run fails when it commits the second source; the first source is already committed.
  const failing = { rename: (from, to) => (to.endsWith(path.join("checkpoints", "doc-links.json")) ? (() => { throw new Error("disk"); })() : fs.renameSync(from, to)) };
  await assert.rejects(gen({ repo, stateDir, rest: { historyIo: failing } }), /disk/);
  assert.equal(fs.existsSync(path.join(store(), "report.json")), false);
  assert.equal(JSON.parse(read("incomplete.json")).coverage.reason, "history:failed");
  assert.ok(fs.existsSync(path.join(store(), "history", "checkpoints", "eslint-suppressions.json")));

  const resumed = await gen({ repo, stateDir });
  assert.equal(resumed.complete, true);
  const fresh = await gen({ repo, stateDir, storeDir: store("fresh") });
  assert.equal(fresh.complete, true);
  assert.equal(read("report.json"), read("report.json", store("fresh")));
  assert.equal(read("summary.md"), read("summary.md", store("fresh")));

  const samples = hashTree(path.join(store(), "history", "samples"));
  const again = await gen({ repo, stateDir });
  assert.equal(again.complete, true);
  assert.equal(hashTree(path.join(store(), "history", "samples")), samples);
  assert.equal(read("report.json"), read("report.json", store("fresh")));
  for (const c of Object.values(again.committed)) assert.equal(c.appended, 0);
});

test("AC-6: the run writes no engine state, publishes no private text, and the module graph has no network or engine import", async () => {
  const stateDir = makeState();
  const before = hashTree(stateDir);
  const repo = makeRepo();
  const status = git(repo.dir, ["status", "--porcelain"]);
  await gen({ repo, stateDir });
  assert.equal(hashTree(stateDir), before);
  assert.equal(git(repo.dir, ["status", "--porcelain"]), status);
  for (const f of ["report.json", "summary.md"]) {
    const text = read(f);
    assert.deepEqual(privateContent(text), [], f);
    assert.equal(text.includes(tmp), false, f);
    assert.doesNotMatch(text, /(^|[\s"(])\/(Users|home|tmp|var)\//, f);
  }

  const banned = new Set(["node:http", "node:https", "node:http2", "node:net", "node:dgram", "node:tls", "node:dns"]);
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/^(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/gm)) {
      const spec = m[1] ?? m[2];
      assert.equal(banned.has(spec), false, `${path.relative(SCRIPTS, file)} imports ${spec}`);
      if (spec.startsWith(".")) {
        const target = path.resolve(path.dirname(file), spec);
        // quality.mjs reads one pure statistics module of workflow/lib; the walk checks that module's imports too.
        const rel = path.relative(path.resolve(SCRIPTS, "..", ".."), target).split(path.sep).join("/");
        if (rel !== "workflow/lib/delivery-stats.mjs") assert.doesNotMatch(rel, /^workflow\/lib/, `${file} imports engine code`);
        walk(target);
      }
    }
  };
  walk(path.join(SCRIPTS, "report.mjs"));
  assert.ok(seen.size > 10);
});

test("main parses the options, prints the file names and refuses a missing window or an unknown flag", async () => {
  const repo = makeRepo();
  const stateDir = makeState();
  let out = "";
  const sink = { write: (s) => (out += s) };
  const args = ["--since", SINCE, "--until", UNTIL, "--state-dir", stateDir, "--repo", REPO, "--root", repo.dir, "--store-dir", store(), "--lcov", repo.lcov];
  const r = await main(args, { out: sink });
  assert.equal(r.complete, true);
  assert.match(out, /report: .*report\.json\nsummary: .*summary\.md\n/);
  await assert.rejects(main(["--since", SINCE], { out: sink }), /--since and --until are required/);
  await assert.rejects(main([...args, "--bogus", "1"], { out: sink }), /usage/);
  const bad = await main([...args, "--max-output-bytes", "10"], { out: sink });
  assert.equal(bad.complete, false);
  assert.match(out, /incomplete \(budget:maxOutputBytes\)/);
});

test("summary.md writes each proposal as readable text with counts from the proposal", () => {
  const mk = (kind, symbol, hypothesis, issues) => ({
    class: "rework", detector: "failures", kind, target: { path: null, symbol }, affected: issues.length, issues,
    hypothesis, acceptance: "ac-diagnose-rework", risk: "risk-medium", rollback: "revert-change",
  });
  const proposals = [
    mk("repair", "rework:revise-without-verify-fail", "hyp-rework-revise-without-verify-fail", [1, 2, 3, 4, 5, 6, 7]),
    mk("diagnosis", "verify-fail", "hyp-diagnose-verify-fail", [8, 9, 10]),
  ];
  const text = renderProposals(proposals);
  assert.match(text, /### Repair: rework:revise-without-verify-fail/);
  assert.match(text, /- affected issues: 7 \(#1, #2, #3, #4, #5 and 2 more\)/);
  assert.match(text, /- change: These pull requests needed revise rounds/);
  assert.match(text, /### Diagnosis task: verify-fail/);
  assert.match(text, /- task: No recorded sub-cause explains/);
});

test("AC-5: summary.md shows the quality cohort as the number in report.json", async () => {
  await gen();
  const report = JSON.parse(read("report.json"));
  const cohort = result(report, "quality").cohort;
  assert.equal(typeof cohort, "number");
  assert.match(read("summary.md"), new RegExp(`^- cohort: ${cohort}$`, "m"));
});

// The previous window is [2026-12-08, 2026-12-10). Two more runs and a merged delivery sit in it.
function addPrevious(dir) {
  const files = {
    "runs/2026-12-09/p1.json": runRec("p1", "implementer", "done", null, "2026-12-09T07:00:00Z"),
    "runs/2026-12-09/p2.json": { ...runRec("p2", "implementer", "done", null, "2026-12-09T08:00:00Z"), ref: { issue: 6, pr: 8 } },
    "runs/2026-12-09/p3.json": { ...runRec("p3", "verifier", "reported", { status: "pass", head: HEAD40 }, "2026-12-09T09:00:00Z"), ref: { issue: 6, pr: 8 } },
  };
  for (const [rel, rec] of Object.entries(files)) put(dir, { [rel]: JSON.stringify(rec) });
  const lines = [{ at: "2026-12-09T10:00:00Z", kind: "merged", pr: 8, issue: 6, sha: "fedcba7654321", base: "main", files: ["src/b.mjs"] }];
  put(dir, { "events/2026-12-09.jsonl": `${lines.map((l) => JSON.stringify(l)).join("\n")}\n` });
  return dir;
}
const rowOf = (rows, measure) => rows.find((r) => r.measure === measure);

test("AC-1, AC-2: report.json holds both windows and the comparison, and summary.md shows each count in step", async () => {
  const stateDir = addPrevious(makeState());
  assert.equal((await gen({ stateDir })).complete, true);
  const report = JSON.parse(read("report.json"));
  assert.deepEqual(report.windows, {
    current: { since: "2026-12-10T00:00:00.000Z", until: "2026-12-12T00:00:00.000Z" },
    previous: { since: "2026-12-08T00:00:00.000Z", until: "2026-12-10T00:00:00.000Z" },
  });
  assert.deepEqual(report.previous.coverage.collectors.map((c) => c.id), ["ci-recovery", "quality", "intervention", "permissions", "failures"]);
  assert.equal(report.previous.coverage.complete, true);
  const c = report.comparison;
  const cohort = rowOf(c.quality.rows, "cohort");
  assert.equal(cohort.current.numerator, result(report, "quality").cohort);
  assert.ok(Number.isInteger(cohort.previous.numerator));
  assert.equal(cohort.change, cohort.current.value - cohort.previous.value);
  const admitted = rowOf(c.intervention, "admittedIssues");
  assert.equal(admitted.current.value, 1);
  assert.equal(admitted.previous.value, 2);
  assert.equal(admitted.change, -1);
  assert.ok(c.coverage.previous.quality.exclusions);
  const summary = read("summary.md");
  assert.equal(summary, renderSummary(report));
  assert.match(summary, /\| admittedIssues \| 2 \| 1 \| -1 \|/);
  assert.match(summary, new RegExp(`\\| cohort \\| ${cohort.previous.value} \\| ${cohort.current.value} \\|`));
  for (const t of ["### Quality", "### Intervention", "### CI recovery", "### Failure ranking", "#### Quality by origin: unknown"]) assert.ok(summary.includes(t), t);
  assert.ok(c.quality.groups.origin.unknown);
});

// Raw broker permission lines whose `subject` holds command text, an absolute path, a ~ path and a URL with a token. The
// snapshot projection drops them; the report must not show them.
const SEEDS = {
  command: "git push --force origin main && rm -rf build-SEED-CMD",
  abs: "/Users/someone/private/SEED-ABS.txt",
  home: "cat ~/private/SEED-HOME-key",
  url: "curl https://example.com/x?token=ghp_SEEDTOKENabcdefghijklmnopqrstuvwxyz0123",
};
function addPermissions(dir) {
  const perm = (at, run, role, provider, issue, request, decision, rule, tier, subject, extra = {}) => ({ at, kind: "permission", run, role, provider, issue, request, decision, rule, tier, subject, ...extra });
  const current = [
    perm("2026-12-10T07:10:00Z", "r1", "implementer", "claude", 5, "a1", "approve", "policy:implementer/read", 1, SEEDS.command),
    perm("2026-12-10T07:20:00Z", "r1", "implementer", "claude", 5, "p1", "pending", "needs:network", 3, SEEDS.abs),
    { at: "2026-12-10T07:21:00Z", kind: "permission.answer", run: "r1", issue: 5, request: "p1", answer: "always", by: "someone", subject: SEEDS.home, waitMs: 60000, resolution: "maintainer:always", grant: "g-1" },
    perm("2026-12-10T08:10:00Z", "r2", "reviewer", "codex", 5, "p2", "pending", "needs:network", 3, SEEDS.url),
    { at: "2026-12-10T08:10:30Z", kind: "permission.resolved", run: "r2", request: "p2", subject: SEEDS.url, waitMs: 30000, resolution: "paseo" },
    perm("2026-12-10T08:20:00Z", "r2", "reviewer", "codex", 5, "d1", "deny", "policy:reviewer/no-write", 2, "unrecognized command (write)"),
    perm("2026-12-10T08:21:00Z", "r2", "reviewer", "codex", 5, "d2", "deny", "rule:read-outside", 0, SEEDS.home),
  ];
  const previous = [
    perm("2026-12-09T07:10:00Z", "p1", "implementer", "claude", 5, "a1", "approve", "policy:implementer/read", 1, SEEDS.command),
    perm("2026-12-09T09:10:00Z", "p3", "verifier", "claude", 6, "d1", "deny", "policy:verifier/no-write", 2, SEEDS.abs),
  ];
  const append = (day, lines) => fs.appendFileSync(path.join(dir, "events", `${day}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  append("2026-12-10", current);
  append("2026-12-09", previous);
  return dir;
}

test("AC-1, AC-2, AC-3: the permission section and comparison come from report.json and hold no command text", async () => {
  const stateDir = addPermissions(addPrevious(makeState()));
  assert.equal((await gen({ stateDir })).complete, true);
  const report = JSON.parse(read("report.json"));
  const summary = read("summary.md");
  assert.equal(summary, renderSummary(report));
  const pm = result(report, "permissions");
  assert.deepEqual(pm.dimensions, ["provider", "role", "providerRole"]);
  assert.equal(pm.measures.volume.decisions, 5);
  assert.deepEqual(Object.keys(pm.measures.volume.by.provider), ["claude", "codex"]);

  // AC-1: the section shows the blind spot, the denominator and the same figures as the JSON.
  assert.ok(summary.includes("## Permissions\n"));
  assert.ok(summary.includes(`- blind spot: ${pm.blindSpot}`));
  assert.match(summary, /- denominator: broker decisions per run admitted in the window/);
  assert.ok(summary.includes(`- events: ${pm.counts.events}`));
  const v = pm.measures.volume;
  assert.ok(summary.includes(`| all | ${v.decisions} | ${v.numerator} | ${v.denominator} |`));
  for (const dim of pm.dimensions) for (const [value, n] of Object.entries(v.by[dim])) assert.ok(summary.includes(`| ${dim}: ${value} | ${n.decisions} | ${n.numerator} |`), `${dim}: ${value}`);
  assert.ok(summary.includes("- `unrecognized command (write)`: 1"));
  assert.ok(summary.includes("- `needs:network`: 2"));

  // AC-2: comparison rows against the previous window, overall and per provider, role and provider x role.
  const c = report.comparison.permissions;
  const decisions = rowOf(c.rows, "volume.decisions");
  assert.deepEqual([decisions.previous.value, decisions.current.value, decisions.change], [2, 5, 3]);
  assert.deepEqual(Object.keys(c.groups), ["provider", "role", "providerRole"]);
  assert.deepEqual(Object.keys(c.groups.role), ["implementer", "reviewer", "verifier"]);
  assert.equal(rowOf(c.groups.provider.codex, "volume.decisions").previous.value, 0);
  assert.equal(rowOf(c.groups.provider.codex, "outcome:deny").change, null);
  assert.ok(report.comparison.coverage.previous.permissions.counts);
  for (const t of ["### Permissions", "#### Permissions by provider: codex", "#### Permissions by role: verifier", "#### Permissions by providerRole: claude/implementer"]) assert.ok(summary.includes(t), t);
  assert.match(summary, /\| volume\.decisions \| 2 \| 5 \| \+3 \|/);

  // AC-3: no seeded subject text, path, token or host reaches either file.
  for (const [name, text] of [["report.json", read("report.json")], ["summary.md", summary]]) {
    for (const seed of [...Object.values(SEEDS), "SEED-CMD", "SEED-ABS", "SEED-HOME", "SEEDTOKEN", "example.com", "someone"]) assert.equal(text.includes(seed), false, `${name}: ${seed}`);
    assert.deepEqual(privateContent(text), [], name);
  }
});

test("AC-3: an empty previous window gives unknown for every rate, never 0", async () => {
  assert.equal((await gen()).complete, true);
  const report = JSON.parse(read("report.json"));
  const rates = report.comparison.quality.rows.filter((r) => r.measure !== "cohort");
  assert.ok(rates.length > 0);
  for (const r of rates) assert.equal(r.change, null, r.measure);
  assert.equal(rowOf(report.comparison.intervention, "personRequired").change, null);
  assert.equal(rowOf(report.comparison.ciRecovery, "repairs").change, null);
  assert.match(read("summary.md"), /\| firstPass \| 0\/0 \(unknown\) \| .* \| unknown \|/);
  // A statistic over chains shows how many chains it has.
  assert.match(read("summary.md"), /\| elapsedMs\.median \| unknown \(n=0\) \| \d+ \(n=1\) \| unknown \|/);
});

test("AC-5: two runs of the same window give the same report.json", async () => {
  const stateDir = addPrevious(makeState());
  const repo = makeRepo();
  await gen({ repo, stateDir });
  const first = read("report.json");
  await gen({ repo, stateDir, storeDir: store("store2") });
  assert.equal(read("report.json", store("store2")), first);
});

const PREV_IDS = ["ci-recovery", "quality", "intervention", "permissions", "failures"];

// Two more runs in [2026-12-06, 2026-12-08): only the snapshot of the previous window reads them (its lookback).
function addBeforePrevious(dir) {
  for (const id of ["b1", "b2", "b3"]) put(dir, { [`runs/2026-12-07/${id}.json`]: JSON.stringify(runRec(id, "implementer", "done", null, "2026-12-07T07:00:00Z")) });
  return dir;
}

test("AC-6: an exhausted budget in the previous window keeps the pair and commits nothing", async () => {
  const repo = makeRepo();
  const stateDir = makeState();
  // The smallest record limit that the run passes without the data that only the previous window reads.
  let limit = 1;
  for (; limit < 400; limit++) {
    const r = await gen({ repo, stateDir, storeDir: store(`probe-${limit}`), rest: { limits: { maxRecords: limit } } });
    if (r.complete) break;
  }
  assert.ok(limit < 400);
  await gen({ repo, stateDir });
  const before = { report: read("report.json"), summary: read("summary.md") };
  const samples = fs.readdirSync(path.join(store(), "history", "samples")).length;
  addBeforePrevious(stateDir);
  const r = await gen({ repo, stateDir, rest: { limits: { maxRecords: limit } } });
  assert.equal(r.complete, false);
  const inc = JSON.parse(read("incomplete.json"));
  assert.match(inc.coverage.reason, /^budget:/);
  // The file says that the previous window failed: its five collectors and the mark.
  assert.equal(inc.window, "previous");
  assert.deepEqual(inc.coverage.collectors.map((c) => c.id), PREV_IDS);
  assert.equal(read("report.json"), before.report);
  assert.equal(read("summary.md"), before.summary);
  assert.equal(fs.readdirSync(path.join(store(), "history", "samples")).length, samples);
});

test("AC-6: a run cancelled during the previous window keeps the pair and says which window stopped", async () => {
  const repo = makeRepo();
  const stateDir = addPrevious(makeState());
  await gen({ repo, stateDir });
  const before = read("report.json");
  // A signal that reports "aborted" from its k-th read on. Some k falls in the previous window.
  let found = null;
  for (let k = 1; k < 80 && !found; k++) {
    let n = 0;
    const signal = { get aborted() { return ++n > k; }, addEventListener() {}, removeEventListener() {} };
    const r = await gen({ repo, stateDir, rest: { signal } });
    if (!r.complete) {
      const inc = JSON.parse(read("incomplete.json"));
      if (inc.window === "previous") found = inc;
    }
  }
  assert.ok(found, "a cancel reached the previous window");
  assert.equal(found.coverage.reason, "cancelled");
  assert.equal(read("report.json"), before);
});

test("an output that is too large because of the previous window commits nothing to the history", async () => {
  const repo = makeRepo();
  const stateDir = addPrevious(makeState());
  // The largest output limit that fails: find the size of a complete report, then stay under it.
  await gen({ repo, stateDir, storeDir: store("full") });
  const size = Buffer.byteLength(read("report.json", store("full")));
  const r = await gen({ repo, stateDir, rest: { limits: { maxOutputBytes: size - 1 } } });
  assert.equal(r.complete, false);
  assert.equal(JSON.parse(read("incomplete.json")).coverage.reason, "budget:maxOutputBytes");
  assert.equal(fs.existsSync(path.join(store(), "history", "samples")), false);
  assert.equal(fs.existsSync(path.join(store(), "history", "checkpoints")), false);
});

test("default limits complete a two-window run whose snapshots read more than 64 MiB", async () => {
  const repo = makeRepo();
  const stateDir = addPrevious(makeState());
  const pad = "x".repeat(6 * 1024 * 1024);
  const archive = (id, at) => JSON.stringify({ v: 1, day: at.slice(0, 10), runs: { [id]: { ...runRec(id, "implementer", "done", null, at), pad } } });
  const eventLine = `${JSON.stringify({ kind: "noop", pad })}\n`;
  // Each archive and event file is ~6 MiB (under maxFileBytes = 8 MiB).
  // Current window [2026-12-10, 2026-12-12) reads lookback [2026-12-08, 2026-12-12): ~48 MiB.
  // Previous window [2026-12-08, 2026-12-10) reads lookback [2026-12-06, 2026-12-10): ~48 MiB.
  // Together the two snapshots read ~96 MiB (> 64 MiB) while each window stays under 64 MiB.
  for (const day of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]) {
    put(stateDir, { [`runs/archive/${day}.json`]: archive(`arch-${day}`, `${day}T05:00:00Z`) });
    fs.appendFileSync(path.join(stateDir, "events", `${day}.jsonl`), eventLine);
  }
  const r = await gen({ repo, stateDir });
  assert.equal(r.complete, true);
  const report = JSON.parse(read("report.json"));
  const snapBytes = (s) => s.runs.bytes + s.events.bytes + s.decisions.bytes;
  const currentBytes = snapBytes(report.snapshotCoverage);
  const previousBytes = snapBytes(report.previous.snapshotCoverage);
  assert.ok(currentBytes < 64 * 1024 * 1024, `current window stays under 64 MiB: ${currentBytes}`);
  assert.ok(currentBytes + previousBytes > 64 * 1024 * 1024, `both windows exceed 64 MiB: ${currentBytes + previousBytes}`);
});
