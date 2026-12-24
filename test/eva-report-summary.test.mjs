import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { privateContent } from "../server/github-privacy.mjs";
import { ORIGINS, generateReport, main, renderProposals, renderSummary } from "../scripts/eva/report.mjs";
import { REPO, SCRIPTS, SINCE, UNTIL, commitAll, eva, gen, git, hashTree, makeRepo, makeState, put, read, result, store, useEvaTmp } from "./eva-report-helper.mjs";

useEvaTmp();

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
  const later = (extra) => generateReport({ since: SINCE, until: "2026-12-12T12:00:00Z", stateDir, repository: REPO, root: repo.dir, storeDir: store(), scratchRoot: path.join(eva.tmp, "scratch"), lcov: repo.lcov, ...extra });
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
  const dir = path.join(eva.tmp, "big-blobs");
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
  const missing = path.join(eva.tmp, "no-such-evidence.jsonl");
  await assert.rejects(gen({ repo, stateDir, rest: { evidence: missing } }), (e) => /evidence file is missing/.test(e.message) && !e.message.includes(eva.tmp));
  const big = path.join(eva.tmp, "evidence.jsonl");
  fs.writeFileSync(big, "x".repeat(500));
  await assert.rejects(gen({ repo, stateDir, rest: { evidence: big, limits: { maxFileBytes: 100 } } }), (e) => /evidence file is not a regular file under 100 bytes/.test(e.message) && !e.message.includes(eva.tmp));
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
    assert.equal(text.includes(eva.tmp), false, f);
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
