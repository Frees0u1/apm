import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaCounts } from "../workflow/lib/cli/eva.mjs";
import { FAILURE_CLASSES, MAX_ISSUES_PER_CLASS, publicReport, targetNumber } from "../workflow/lib/eva-public.mjs";
import { addPrevious, eva, hashTree, makeState, put, REPO, SCRIPTS, useEvaTmp } from "./eva-report-helper.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { PACKAGE_ROOT, cliIn } from "./workflow-cli-helper.mjs";

useEvaTmp();

const BOUNDS = { since: "2026-12-10T00:00:00Z", until: "2026-12-12T00:00:00Z", previousSince: "2026-12-08T00:00:00Z" };
const HEAD40 = "a".repeat(40);

const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()) : []);

// Plants a file path, a symbol, a run ID, a head and a command example in the places a collector reads.
function plant(stateDir) {
  const run = (id, role, state, result, at, phase = role) => ({
    run: id, role, phase, attempt: 1, state, ref: { issue: 5, pr: 7 }, profile: "claude", provider: "claude", model: "claude-x",
    times: { admitted: at, reported: at, ended: at, updated: at }, ...(result ? { result } : {}),
  });
  put(stateDir, {
    "runs/2026-12-10/zz-run-id-9f3a.json": JSON.stringify(run("zz-run-id-9f3a", "verifier", "reported", { status: "fail", head: HEAD40, command: "npm run planted-command --force", symbol: "plantedSymbol" }, "2026-12-10T11:00:00Z")),
    "events/2026-12-11.jsonl": `${JSON.stringify({ at: "2026-12-11T10:00:00Z", kind: "merged", pr: 9, issue: 8, sha: "1234567abcdef", base: "main", files: ["src/planted/secret-path.mjs"], symbol: "plantedSymbol" })}\n`,
  });
}

test("AC-1, AC-4: both windows are read and the output carries windows and coverage", async () => {
  const stateDir = addPrevious(makeState());
  const tmp = path.join(eva.tmp, "work");
  const doc = await evaCounts({ stateDir, repository: REPO, ...BOUNDS, tmp });
  assert.equal(doc.complete, true, doc.reason);
  assert.equal(doc.kind, "eva.counts");
  assert.deepEqual(doc.windows.current, { since: "2026-12-10T00:00:00.000Z", until: "2026-12-12T00:00:00.000Z" });
  assert.deepEqual(doc.windows.previous, { since: "2026-12-08T00:00:00.000Z", until: "2026-12-10T00:00:00.000Z" });
  assert.ok(doc.coverage.current.runs.read > 0 && doc.coverage.previous.runs.read > 0);
  assert.equal(doc.coverage.current.recordsCut, 0);
  assert.equal(doc.reviewOutcomes.byClass["review-findings"], 1);
  assert.equal(doc.reviewOutcomes.byClass["verify-fail"], 1);
  assert.ok(doc.comparison.quality.rows.length > 0 && doc.comparison.failures.length > 0);
  assert.equal("permissions" in doc, false);
  assert.equal("permissions" in doc.comparison, false);
});

test("AC-2, AC-3: a run leaves the state directory and the store unchanged and runs no scan or proposal", async () => {
  const stateDir = addPrevious(makeState());
  const before = hashTree(stateDir);
  const tmp = path.join(eva.tmp, "work");
  const doc = await evaCounts({ stateDir, repository: REPO, ...BOUNDS, tmp });
  assert.equal(doc.complete, true, doc.reason);
  assert.equal(hashTree(stateDir), before);
  assert.deepEqual(files(tmp), []);
  // The import lines name every collector module the command loads.
  const src = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "lib", "cli", "eva.mjs"), "utf8");
  const loaded = [...src.matchAll(/eva\("([\w-]+)"\)/g)].map((m) => m[1]).filter((n, i, a) => a.indexOf(n) === i).sort();
  assert.deepEqual(loaded, ["budget", "ci-recovery", "compare", "failures", "intervention", "quality", "review-outcomes", "run", "snapshot"]);
  assert.equal(/evidenceFile|write: true|openHistory/.test(src), false);
});

test("AC-4: a read that reaches a limit is incomplete and names the limit", async () => {
  const stateDir = addPrevious(makeState());
  const doc = await evaCounts({ stateDir, repository: REPO, ...BOUNDS, limits: { maxRecords: 1 }, tmp: path.join(eva.tmp, "work") });
  assert.equal(doc.complete, false);
  assert.match(doc.reason, /^budget:/);
  assert.equal("quality" in doc, false);
  assert.ok(doc.coverage.current.recordsCut > 0);
});

test("AC-5: the output holds no path, symbol, run ID, head or command text", async () => {
  const stateDir = addPrevious(makeState());
  plant(stateDir);
  const doc = await evaCounts({ stateDir, repository: REPO, ...BOUNDS, tmp: path.join(eva.tmp, "work") });
  assert.equal(doc.complete, true, doc.reason);
  const text = JSON.stringify(doc);
  for (const secret of ["planted", "secret-path", "zz-run-id", "src/", ".mjs", "npm run", "abcdef1234567", "1234567abcdef", HEAD40, "ci-fix:"]) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.equal(/"r\d"/.test(text), false);
});

test("AC-5: the projection keeps listed names and numbers only", () => {
  assert.equal(targetNumber("issues/12"), 12);
  assert.equal(targetNumber("prs/7"), 7);
  assert.equal(targetNumber("prs/7/../../etc"), null);
  assert.equal(targetNumber(9), 9);
  assert.equal(targetNumber("src/a.mjs"), null);
  const issues = Array.from({ length: 9 }, (_, i) => i + 1);
  const doc = publicReport({
    complete: true,
    current: {
      failures: {
        affectedIssues: 9,
        candidates: [
          { class: "rework", tier: "quality", cause: "attributed", affected: 9, exposed: 20, rate: { count: 9, denominator: 20, rate: 0.45 }, recurring: true, issues, evidence: ["run:abc"], subCauses: [{ id: "x" }] },
          { class: "src/a.mjs", tier: "quality", cause: "attributed", affected: 1, issues: [1] },
          { class: "rework", tier: "npm run x", cause: "attributed", affected: 1, issues: [1] },
        ],
      },
      quality: { cohort: 3, groups: { domain: { values: { "Area:Board": { cohort: 1 }, "src/secret/path.mjs": { cohort: 2 }, "a b": { cohort: 1 } } } } },
    },
    comparison: { failures: [{ measure: "class:rework", previous: {}, current: {}, change: 0 }, { measure: "class:src/a.mjs", previous: {}, current: {}, change: 1 }] },
  });
  assert.equal(doc.failures.candidates.length, 1);
  assert.deepEqual(doc.failures.candidates[0].issues, issues.slice(0, MAX_ISSUES_PER_CLASS));
  assert.deepEqual(Object.keys(doc.failures.candidates[0]).sort(), ["affected", "cause", "class", "exposed", "issues", "rate", "recurring", "tier"]);
  assert.deepEqual(Object.keys(doc.quality.groups.domain), ["Area:Board"]);
  assert.equal(doc.quality.omittedGroups, 2);
  assert.deepEqual(doc.comparison.failures.map((r) => r.measure), ["class:rework"]);
  assert.ok(FAILURE_CLASSES.includes("rework"));
});

test("AC-1, AC-2: intervention carries the seven outcome buckets of decision cards and permission asks, and nothing else", () => {
  const keys = ["automatic", "dismissed", "open", "person", "total", "unattributed", "unknownActor"];
  const raw = { total: 9, person: 4, automatic: 2, dismissed: 1, open: 1, unknownActor: 1, unattributed: "src/a.mjs", entries: [{ runId: "run:abc" }], note: "npm run x" };
  const doc = publicReport({ complete: true, current: { intervention: { decisions: { decisionCards: raw, permissionAsks: { ...raw, total: 5 } } } } });
  const { decisionCards, permissionAsks } = doc.intervention;
  assert.deepEqual(Object.keys(decisionCards).sort(), keys);
  assert.deepEqual(Object.keys(permissionAsks).sort(), keys);
  assert.deepEqual(decisionCards, { total: 9, person: 4, automatic: 2, dismissed: 1, open: 1, unknownActor: 1, unattributed: null });
  assert.equal(permissionAsks.total, 5);
  const empty = publicReport({ complete: true, current: {} }).intervention;
  assert.deepEqual(Object.values(empty.decisionCards), keys.map(() => null));
  assert.deepEqual(Object.keys(empty.permissionAsks).sort(), keys);
  const text = JSON.stringify(doc);
  for (const secret of ["run:abc", "npm run", "src/a.mjs"]) assert.equal(text.includes(secret), false, secret);
});

test("AC-5: a coverage object from a caller passes only its counts", () => {
  const raw = { runs: { read: 4, cut: 1, files: ["src/secret.mjs"] }, events: { read: "x", cut: -1 }, decisions: { read: 2, cut: 0 }, path: "/home/u/state", extra: "npm run x" };
  const doc = publicReport({ complete: false, reason: "budget:maxRecords", coverage: { current: raw, previous: "src/a.mjs" } });
  assert.deepEqual(doc.coverage.current, { runs: { read: 4, cut: 1 }, events: { read: null, cut: null }, decisions: { read: 2, cut: 0 }, recordsCut: 1 });
  assert.equal(doc.coverage.previous, null);
  const text = JSON.stringify(doc);
  for (const secret of ["secret", "/home", "npm run", "src/a.mjs"]) assert.equal(text.includes(secret), false, secret);
});

test("AC-6: the command is in the manifest and in the usage text", async () => {
  const { COMMANDS, lookup, allows } = await import("../workflow/lib/manifest.mjs");
  assert.ok(COMMANDS.includes("eva"));
  assert.deepEqual({ ...lookup("eva"), key: null }, { ...lookup("stats"), key: null });
  assert.ok(allows(lookup("eva"), "implementer"));
  const { usage } = await import("../workflow/lib/help.mjs");
  assert.match(usage("eva"), /--previous-since <ISO>/);
});

test("AC-7: the package ships every module that the Eva scripts import", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
  const shipped = (rel) => pkg.files.some((f) => (f.endsWith("/") ? `${rel}`.startsWith(f) : rel === f));
  const modules = fs.readdirSync(SCRIPTS).filter((n) => n.endsWith(".mjs"));
  assert.ok(modules.length > 0);
  for (const name of [...modules.map((n) => `scripts/eva/${n}`), "workflow/lib/cli/eva.mjs", "workflow/lib/eva-public.mjs"]) {
    assert.ok(shipped(name), name);
    const text = fs.readFileSync(path.join(PACKAGE_ROOT, name), "utf8");
    for (const m of text.matchAll(/from "(\.[^"]+)"/g)) {
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(name), m[1]));
      assert.ok(shipped(rel), `${name} imports ${rel}`);
    }
  }
});

function repoWithState(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-eva-repo-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const template = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), template.replace("[octocat]", "[alice]"));
  useLocalProfile(repo);
  return repo;
}

test("cli: a missing or misordered bound exits with a usage error", (t) => {
  const repo = repoWithState(t);
  const run = (...args) => cliIn(repo, "eva", ...args, { XDG_STATE_HOME: repo });
  assert.notEqual(run("--since", BOUNDS.since).status, 0);
  assert.notEqual(run("--json", "--since", BOUNDS.since, "--until", BOUNDS.until).status, 0);
  assert.notEqual(run("--json", "--since", BOUNDS.since, "--until", BOUNDS.until, "--previous-since", "2026-12-11T00:00:00Z").status, 0);
  assert.notEqual(run("--json", "--since", "2026-12-10", "--until", BOUNDS.until, "--previous-since", BOUNDS.previousSince).status, 0);
  assert.notEqual(run("--json", "--since", BOUNDS.since, "--until", BOUNDS.until, "--previous-since", BOUNDS.previousSince, "--max-elapsed-ms", "0").status, 0);
});

test("cli: prints the document, writes nothing in the checkout and removes its temporary folder", (t) => {
  const repo = repoWithState(t);
  const stateDir = path.join(repo, "apm", `local-${path.basename(repo)}`);
  fs.mkdirSync(stateDir, { recursive: true });
  put(stateDir, { "runs/2026-12-10/r1.json": JSON.stringify({ run: "r1", role: "implementer", phase: "implement", attempt: 1, state: "done", ref: { issue: 5, pr: 7 }, times: { admitted: "2026-12-10T07:00:00Z", updated: "2026-12-10T07:00:00Z" } }) });
  const checkout = hashTree(repo);
  const stateBefore = hashTree(stateDir);
  const r = cliIn(repo, "eva", "--json", "--since", BOUNDS.since, "--until", BOUNDS.until, "--previous-since", BOUNDS.previousSince, { XDG_STATE_HOME: repo });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.kind, "eva.counts");
  assert.equal(doc.complete, true, doc.reason);
  assert.equal(hashTree(stateDir), stateBefore);
  assert.equal(fs.existsSync(path.join(repo, ".apm", "eva")), false);
  assert.equal(hashTree(repo), checkout);
});
