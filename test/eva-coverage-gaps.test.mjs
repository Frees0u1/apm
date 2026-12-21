import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { coverageGapsCollector, detectCoverageGaps, measureComplexity, parseLcov, pathExclusion } from "../scripts/eva/coverage-gaps.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { serializeSample, validateSample } from "../scripts/eva/sample.mjs";

const REV = "a".repeat(40);
const REPO = "owner/name";
const NOW = Date.parse("2026-12-20T00:00:00Z");

// A function with ten `if` branches (complexity 11) on lines 2-11.
const ifs = (n) => Array.from({ length: n }, (_, i) => `  if (a === ${i}) return ${i};`).join("\n");
const complexSource = (head = "") => `${head}export function complex(a) {\n${ifs(10)}\n  return 0;\n}\n`;
const simpleSource = "export function simple(a) {\n  if (a) return 1;\n  return 0;\n}\n";

// BRDA lines for the `if` lines 2-11 (offset moves them); `miss` is the list of line numbers with an untaken branch.
const lcov = (file, { offset = 0, miss = [] } = {}) => {
  const rows = [`SF:${file}`];
  for (let l = 2; l <= 11; l++) {
    const ln = l + offset;
    rows.push(`BRDA:${ln},0,0,1`, `BRDA:${ln},0,1,${miss.includes(ln) ? "-" : 1}`);
  }
  rows.push("end_of_record");
  return rows.join("\n");
};

const run = (over = {}) =>
  detectCoverageGaps({
    repository: REPO,
    revision: REV,
    files: [{ path: "scripts/a.mjs", text: complexSource() }],
    coverage: { revision: REV, lcov: lcov("scripts/a.mjs", { miss: [5] }) },
    now: NOW,
    ...over,
  });

test("measureComplexity counts decisions and gives a nested function its own count", () => {
  const text = "function f(a, b) {\n  const g = () => a && b;\n  return a ? (b ?? 1) : 2;\n}\n";
  const out = measureComplexity(text);
  assert.deepEqual(
    out.map((x) => [x.symbol, x.cc]),
    [
      ["f", 3],
      ["f:g", 2],
    ],
  );
  assert.equal(measureComplexity("switch (1) {}\nfunction h(x){ switch (x) { case 1: break; case 2: break; default: break; } }")[0].cc, 3);
});

test("a callback keeps its symbol when another callback is added before it", () => {
  const body = "function outer(xs) {\n  return xs.map((x) => x).filter((x) => x);\n}\n";
  const a = measureComplexity(body).map((x) => x.symbol);
  assert.deepEqual(a, ["outer", "outer:map", "outer:filter"]);
  const b = measureComplexity(`const z = [1].map(() => 1);\n${body}`).map((x) => x.symbol);
  assert.deepEqual(b, ["map", "outer", "outer:map", "outer:filter"]);
  assert.equal(new Set(a).size, a.length);
});

test("a repeated long name still gets a symbol that validates", () => {
  const name = "f".repeat(100);
  const text = `function ${name}() {}\nclass C { ${name}() {} }\nfunction g() { function ${name}() {} }\n`;
  const syms = measureComplexity(text).map((x) => x.symbol);
  assert.equal(new Set(syms).size, syms.length);
  for (const s of syms) assert.match(s, /^[\w.$#:-]{1,100}$/);
  const dup = measureComplexity(`function ${name}() {}\nvar ${name} = function () {};\n`).map((x) => x.symbol);
  assert.equal(dup[1], `${"f".repeat(98)}#2`);
});

test("measureComplexity names methods and keeps symbols unique", () => {
  const out = measureComplexity("class A { m() {} constructor() {} }\nconst x = () => 1;\nfunction x2() {}\nconst y = [() => 1, () => 2];");
  assert.deepEqual(
    out.map((x) => x.symbol),
    ["A.m", "A.constructor", "x", "x2", "anonymous", "anonymous#2"],
  );
});

test("a complex function with an uncovered branch gives one sample that validates", () => {
  const r = run();
  assert.equal(r.samples.length, 1);
  const s = r.samples[0];
  assert.equal(validateSample(s).ok, true);
  assert.deepEqual(s.target, { path: "scripts/a.mjs", line: 1, symbol: "complex" });
  assert.deepEqual(s.evidence, ["branches-20", "cc-11", "threshold-10", "uncovered-1"]);
  assert.equal(s.class, "complex-uncovered-branch");
  assert.deepEqual(s.observation, { at: "2026-12-20T00:00:00.000Z", revision: REV });
  assert.deepEqual(r.unknown, { missing: 0, stale: 0, notInstrumented: 0 });
});

test("a covered complex control and a simple uncovered function give no sample", () => {
  const covered = run({ coverage: { revision: REV, lcov: lcov("scripts/a.mjs") } });
  assert.equal(covered.samples.length, 0);
  const simple = run({ files: [{ path: "scripts/a.mjs", text: simpleSource }], coverage: { revision: REV, lcov: "SF:scripts/a.mjs\nBRDA:2,0,0,0\nBRDA:2,0,1,0\nend_of_record" } });
  assert.equal(simple.samples.length, 0);
});

test("a complex function with no branch entry has no measurable gap", () => {
  const da = Array.from({ length: 13 }, (_, i) => `DA:${i + 1},1`).join("\n");
  const r = run({ coverage: { revision: REV, lcov: `SF:scripts/a.mjs\n${da}\nend_of_record` } });
  assert.equal(r.samples.length, 0);
  assert.equal(r.unknown.stale, 0);
});

test("a file that grew after the coverage run is stale, not a gap in the wrong function", () => {
  const da = Array.from({ length: 13 }, (_, i) => `DA:${i + 1},1`).join("\n");
  const body = lcov("scripts/a.mjs", { miss: [5] }).replace("end_of_record", `${da}\nend_of_record`);
  const same = run({ coverage: { revision: REV, lcov: body } });
  assert.equal(same.samples.length, 1);
  const grew = run({ files: [{ path: "scripts/a.mjs", text: complexSource("// one\n// two\n") }], coverage: { revision: REV, lcov: body } });
  assert.equal(grew.samples.length, 0);
  assert.equal(grew.unknown.stale, 1);
});

test("an empty, blank or hex hit count is ignored, not read as an uncovered branch", () => {
  for (const bad of ["BRDA:5,0,1,", "BRDA:5,0,1, ", "BRDA:5,0,1,0x0", "BRDA:5,0,1,1e0", "BRDA:0x5,0,1,1", "BRDA:5,0,1,-1"]) {
    const p = parseLcov(`SF:scripts/a.mjs\n${bad}\nend_of_record`);
    assert.equal(p.files.get("scripts/a.mjs").brda.size, 0, bad);
    assert.equal(p.ignored, 1, bad);
  }
  const body = lcov("scripts/a.mjs").replace("end_of_record", "BRDA:5,0,2,\nend_of_record");
  assert.equal(run({ coverage: { revision: REV, lcov: body } }).samples.length, 0);
});

test("missing coverage gives unknown and no sample", () => {
  for (const coverage of [null, { revision: REV, lcov: null }]) {
    const r = run({ coverage });
    assert.equal(r.samples.length, 0);
    assert.deepEqual(r.unknown, { missing: 1, stale: 0, notInstrumented: 0 });
  }
});

test("coverage of another revision is stale: no sample", () => {
  const r = run({ coverage: { revision: "b".repeat(40), lcov: lcov("scripts/a.mjs", { miss: [5] }) } });
  assert.equal(r.samples.length, 0);
  assert.equal(r.unknown.stale, 1);
});

test("a file with no SF record is not instrumented", () => {
  const r = run({ coverage: { revision: REV, lcov: lcov("scripts/other.mjs", { miss: [5] }) } });
  assert.equal(r.samples.length, 0);
  assert.equal(r.unknown.notInstrumented, 1);
});

test("a line count that disagrees with the lcov is stale", () => {
  const r = run({ coverage: { revision: REV, lcov: `${lcov("scripts/a.mjs", { miss: [5] })}\n`.replace("end_of_record", "BRDA:99,0,0,0\nend_of_record") } });
  assert.equal(r.samples.length, 0);
  assert.equal(r.unknown.stale, 1);
});

test("a very large lcov record does not overflow the stack and still gives the right result", () => {
  const n = 300_000;
  const text = `${complexSource()}${"\n".repeat(n)}`;
  const da = Array.from({ length: n + 13 }, (_, i) => `DA:${i + 1},1`).join("\n");
  const body = lcov("scripts/a.mjs", { miss: [5] }).replace("end_of_record", `${da}\nend_of_record`);
  const r = run({ files: [{ path: "scripts/a.mjs", text }], coverage: { revision: REV, lcov: body } });
  assert.equal(r.samples.length, 1);
  assert.deepEqual(r.unknown, { missing: 0, stale: 0, notInstrumented: 0 });
  const past = run({ files: [{ path: "scripts/a.mjs", text }], coverage: { revision: REV, lcov: body.replace("end_of_record", `DA:${n + 100},1\nend_of_record`) } });
  assert.equal(past.unknown.stale, 1);
});

test("excluded files are counted by reason", () => {
  const text = complexSource();
  const gen = `// @generated\n${text}`;
  const r = run({
    files: ["node_modules/x/a.js", "dist/a.js", "build/a.js", "test/fixtures/a.js", "scripts/a.min.js", "../a.js", "/etc/a.js"].map((p) => ({ path: p, text })).concat([{ path: "scripts/g.mjs", text: gen }, { path: "scripts/d.mjs", text: `// x\n// DO NOT EDIT\n${text}` }]),
    coverage: { revision: REV, lcov: "" },
  });
  assert.equal(r.samples.length, 0);
  assert.deepEqual(r.excluded, { node_modules: 1, dist: 1, build: 1, fixtures: 1, minified: 1, "unsafe-path": 2, generated: 2 });
  assert.equal(pathExclusion("scripts/a.mjs"), null);
});

test("lcov paths that are absolute outside the root, unsafe or malformed are ignored and counted", () => {
  const root = path.resolve("repo-root");
  const text = ["SF:/elsewhere/a.mjs", "BRDA:2,0,0,0", "end_of_record", "SF:../a.mjs", "end_of_record", "SF:~/a.mjs", "end_of_record", `SF:${path.join(root, "scripts/a.mjs")}`, "BRDA:x,0,0,0", "BRDA:2,0,0", "end_of_record"].join("\n");
  const p = parseLcov(text, root);
  assert.deepEqual([...p.files.keys()], ["scripts/a.mjs"]);
  assert.equal(p.ignored, 5);
  const r = run({ coverage: { revision: REV, lcov: text }, root });
  assert.equal(r.excluded["lcov-path"], 5);
});

test("the output is stable and a moved function keeps its id", () => {
  const a = run();
  const b = run();
  assert.deepEqual(a.samples.map(serializeSample), b.samples.map(serializeSample));
  const moved = run({ files: [{ path: "scripts/a.mjs", text: complexSource("// one\n// two\n") }], coverage: { revision: REV, lcov: lcov("scripts/a.mjs", { offset: 2, miss: [7] }) } });
  assert.equal(moved.samples.length, 1);
  assert.equal(moved.samples[0].id, a.samples[0].id);
  assert.equal(moved.samples[0].target.line, 3);
});

test("samples are sorted by id", () => {
  const files = ["b", "a", "c"].map((n) => ({ path: `scripts/${n}.mjs`, text: complexSource() }));
  const cov = ["b", "a", "c"].map((n) => lcov(`scripts/${n}.mjs`, { miss: [5] })).join("\n");
  const ids = run({ files, coverage: { revision: REV, lcov: cov } }).samples.map((s) => s.id);
  assert.equal(ids.length, 3);
  assert.deepEqual(ids, [...ids].sort());
});

test("bad arguments throw", () => {
  assert.throws(() => run({ revision: "xyz" }), /revision/);
  assert.throws(() => run({ repository: "bad" }), /repository/);
  assert.throws(() => run({ thresholds: { complexity: 0 } }), /threshold/);
});

// Collector, through runCollectors, on a fixture tree in a temporary directory.
let tmp;
let src;
let store;
let scratchRoot;
let spawned;

const hashTree = (dir) => {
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
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-cov-"));
  src = path.join(tmp, "src");
  store = path.join(tmp, "store");
  scratchRoot = path.join(tmp, "scratch");
  fs.mkdirSync(path.join(src, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(src, "node_modules/x"), { recursive: true });
  fs.writeFileSync(path.join(src, "scripts/a.mjs"), complexSource());
  fs.writeFileSync(path.join(src, "scripts/b.mjs"), complexSource());
  fs.writeFileSync(path.join(src, "node_modules/x/c.js"), complexSource());
  fs.writeFileSync(path.join(tmp, "coverage.lcov"), [lcov(path.join(src, "scripts/a.mjs"), { miss: [5] }), lcov(path.join(src, "scripts/b.mjs"), { miss: [6] })].join("\n"));
  spawned = 0;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(spawned, 0);
});

const exec = (options = {}, limits = {}) => {
  const collector = coverageGapsCollector({ repository: REPO, revision: REV, root: src, roots: ["scripts/", "node_modules/"], coverageFile: path.join(tmp, "coverage.lcov"), coverageRevision: REV, now: NOW, ...options });
  return runCollectors({ snapshot: { revision: REV }, collectors: [collector], storeDir: store, scratchRoot, limits });
};

test("the collector reports gaps through the harness, writes nothing to the source tree and runs nothing", async () => {
  const before = hashTree(src);
  const out = await exec();
  assert.equal(out.complete, true);
  const report = JSON.parse(fs.readFileSync(path.join(store, "report.json"), "utf8"));
  const result = report.collectors[0].result;
  assert.deepEqual(result.samples.map((s) => s.target.path).sort(), ["scripts/a.mjs", "scripts/b.mjs"]);
  assert.equal(result.excluded.node_modules, 1);
  assert.equal(hashTree(src), before);
});

test("the collector without coverage gives unknown and no sample", async () => {
  await exec({ coverageFile: null });
  const result = JSON.parse(fs.readFileSync(path.join(store, "report.json"), "utf8")).collectors[0].result;
  assert.equal(result.samples.length, 0);
  assert.equal(result.unknown.missing, 2);
});

test("the collector skips a symlink and a file outside the root", async () => {
  fs.writeFileSync(path.join(tmp, "outside.mjs"), complexSource());
  fs.symlinkSync(path.join(tmp, "outside.mjs"), path.join(src, "scripts/link.mjs"));
  const out = await exec();
  assert.equal(out.complete, true);
  const result = JSON.parse(fs.readFileSync(path.join(store, "report.json"), "utf8")).collectors[0].result;
  assert.equal(result.excluded.symlink, 1);
  const listed = await exec({ files: ["scripts/link.mjs"] });
  assert.equal(listed.complete, true);
  const r2 = JSON.parse(fs.readFileSync(path.join(store, "report.json"), "utf8")).collectors[0].result;
  assert.equal(r2.excluded["unsafe-path"], 1);
});

test("a root reached through a symlink still matches an lcov that names the real path", async () => {
  const link = path.join(tmp, "checkout");
  fs.symlinkSync(src, link);
  const real = fs.realpathSync(src);
  fs.writeFileSync(path.join(tmp, "real.lcov"), [lcov(path.join(real, "scripts/a.mjs"), { miss: [5] }), lcov(path.join(real, "scripts/b.mjs"), { miss: [6] })].join("\n"));
  const out = await exec({ root: link, coverageFile: path.join(tmp, "real.lcov") });
  assert.equal(out.complete, true);
  const result = JSON.parse(fs.readFileSync(path.join(store, "report.json"), "utf8")).collectors[0].result;
  assert.equal(result.samples.length, 2);
  assert.equal(result.unknown.notInstrumented, 0);
  assert.equal(result.excluded["lcov-path"], undefined);
});

test("a maxFileBytes limit makes the run incomplete, not a list that looks complete", async () => {
  const out = await exec({}, { maxFileBytes: 100 });
  assert.equal(out.complete, false);
  assert.equal(out.collectors[0].status, "partial");
  assert.equal(fs.existsSync(path.join(store, "report.json")), false);
  assert.equal(fs.existsSync(path.join(store, "incomplete.json")), true);
});

test("a maxRecords limit makes the run partial", async () => {
  const out = await exec({}, { maxRecords: 1 });
  assert.equal(out.complete, false);
  assert.equal(out.collectors[0].status, "partial");
});
