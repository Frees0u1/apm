import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { generateReport } from "../scripts/eva/report.mjs";

export const SINCE = "2026-12-10T00:00:00Z";
export const UNTIL = "2026-12-12T00:00:00Z";
export const REPO = "owner/fixture";
export const HEAD40 = "a".repeat(40);
export const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "eva");

// `eva.tmp` is the tmp folder of the running test. It changes for each test, so it is a property, not an exported binding.
export const eva = { tmp: "" };
let netCalls;
let savedFetch;

// Call once at the top level of each eva-report test file: a tmp folder for each test and a guard that no test uses the network.
export function useEvaTmp() {
  beforeEach(() => {
    eva.tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-report-"));
    netCalls = 0;
    savedFetch = globalThis.fetch;
    globalThis.fetch = () => {
      netCalls++;
      throw new Error("network is not allowed in this test");
    };
  });

  afterEach(() => {
    globalThis.fetch = savedFetch;
    fs.rmSync(eva.tmp, { recursive: true, force: true });
    assert.equal(netCalls, 0);
  });
}

export const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export function put(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}
export function commitAll(dir) {
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "initial"]);
}
export function hashTree(dir) {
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
export function makeRepo({ positive = true } = {}) {
  const dir = path.join(eva.tmp,positive ? "repo" : "clean-repo");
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
  const file = path.join(eva.tmp,positive ? "lcov.info" : "clean-lcov.info");
  fs.writeFileSync(file, positive ? `${lcov("scripts/gap.mjs", [5])}${lcov("scripts/covered.mjs", [])}` : lcov("scripts/covered.mjs", []));
  return { dir, lcov: file };
}

export const runRec =(id, role, state, result, at, phase = role === "implementer" ? "implement" : role) => ({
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
export function makeState({ empty = false } = {}) {
  const dir = path.join(eva.tmp,empty ? "empty-state" : "state");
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

export const gen = (over = {}) => {
  const repo = over.repo ?? makeRepo();
  return generateReport({
    since: SINCE,
    until: UNTIL,
    stateDir: over.stateDir ?? makeState(),
    repository: REPO,
    root: repo.dir,
    storeDir: over.storeDir ?? path.join(eva.tmp, "store"),
    scratchRoot: path.join(eva.tmp, "scratch"),
    lcov: repo.lcov,
    ...over.rest,
  });
};
export const store = (name = "store") => path.join(eva.tmp, name);
export const read = (rel, s = store()) => fs.readFileSync(path.join(s, rel), "utf8");
export const result =(report, id) => report.collectors.find((c) => c.id === id).result;
// The previous window is [2026-12-08, 2026-12-10). Two more runs and a merged delivery sit in it.
export function addPrevious(dir) {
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
