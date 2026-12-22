import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLASSES,
  DETECTOR_ID,
  DETECTOR_VERSION,
  checkId,
  createCollector,
  decodeRuleSymbol,
  encodeRuleSymbol,
  scanSuppressions,
} from "../scripts/eva/eslint-suppressions.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { serializeSample, validateSample } from "../scripts/eva/sample.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_NAME = "owner/fixture";
const NOW = "2026-12-20T00:00:00Z";
const PRIVACY_OPTS = { home: "/Users/someone", hostname: "build-host-1" };

let tmp;
let netCalls;
let savedFetch;

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

function commitAll(root, message) {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

function makeFixture(files, name = "repo") {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init"]);
  writeFiles(dir, files);
  const sha = commitAll(dir, "initial");
  return { dir, sha };
}

// A self-contained flat config with core rules and a local custom plugin, importing nothing outside the fixture.
const BASIC_CONFIG = `
const custom = {
  rules: {
    "no-console-call": {
      create(context) {
        return {
          CallExpression(node) {
            if (node.callee.type === "MemberExpression" && node.callee.object.name === "console") {
              context.report({ node, message: "no console" });
            }
          },
        };
      },
    },
  },
};

export default [
  {
    files: ["**/*.mjs"],
    plugins: { custom },
    rules: {
      "no-empty": "error",
      "no-unused-vars": "error",
      "custom/no-console-call": "error",
      "no-debugger": "off",
    },
  },
];
`;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-eslint-sup-"));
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

test("rule symbol encoding is reversible for core, plugin, and scoped rules and rejects bad IDs", () => {
  for (const rule of ["no-empty", "apm/no-silent-catch", "@typescript-eslint/no-unused-vars", "@scope/plugin/rule-1"]) {
    const encoded = encodeRuleSymbol(rule);
    assert.ok(encoded, rule);
    assert.equal(decodeRuleSymbol(encoded), rule);
  }
  assert.equal(encodeRuleSymbol("apm/no-silent-catch"), "apm:no-silent-catch");
  assert.equal(encodeRuleSymbol("@typescript-eslint/no-unused-vars"), "$typescript-eslint:no-unused-vars");

  for (const bad of ["", "has space", "a:b", "a$b", "../rule", "plugin/../rule", "a".repeat(101), null]) {
    assert.equal(encodeRuleSymbol(bad), null, String(bad));
  }
});

test("AC-1, AC-2, AC-3, AC-7: real violation gives active-violation, clean control gives obsolete-suppression, and repo stays untouched", async () => {
  const suppressionsText = `${JSON.stringify(
    {
      "src/violation.mjs": {
        "no-empty": { count: 1 },
        "custom/no-console-call": { count: 1 },
      },
      "src/clean.mjs": {
        "no-empty": { count: 1 },
      },
    },
    null,
    2,
  )}\n`;

  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": suppressionsText,
    "src/violation.mjs": "if (globalThis.ok) {}\nconsole.log(1);\n",
    "src/clean.mjs": "export const value = 42;\n",
  });

  const beforeStatus = git(dir, ["status", "--porcelain"]);
  assert.equal(beforeStatus, "");

  const r1 = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  const r2 = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });

  // Determinism: identical input produces identical serialized samples.
  assert.deepEqual(r1.samples.map(serializeSample), r2.samples.map(serializeSample));

  assert.equal(r1.revision, sha);
  assert.deepEqual(r1.counts, { active: 2, obsolete: 1, failed: 0 });
  assert.deepEqual(r1.failed, []);
  assert.equal(r1.samples.length, 3);

  for (const sample of r1.samples) {
    const v = validateSample(sample, PRIVACY_OPTS);
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(sample.detector, { id: DETECTOR_ID, version: DETECTOR_VERSION });
    assert.equal(sample.source, DETECTOR_ID);
    assert.equal(sample.observation.revision, sha);
    assert.equal(sample.observation.at, "2026-12-20T00:00:00.000Z");
    assert.deepEqual(sample.input, { kind: "eslint.suppressions", v: 1 });
  }

  const byKey = new Map(r1.samples.map((s) => [`${s.target.path}#${s.target.symbol}`, s]));
  const cleanSample = byKey.get("src/clean.mjs#no-empty");
  assert.equal(cleanSample.class, CLASSES.OBSOLETE);
  assert.deepEqual(cleanSample.evidence, [checkId(sha, "src/clean.mjs", "no-empty")]);
  assert.equal("line" in cleanSample.target, false);

  const emptySample = byKey.get("src/violation.mjs#no-empty");
  assert.equal(emptySample.class, CLASSES.ACTIVE);
  assert.equal(emptySample.target.line, 1);
  assert.deepEqual(emptySample.evidence, [checkId(sha, "src/violation.mjs", "no-empty")]);

  const consoleSample = byKey.get("src/violation.mjs#custom:no-console-call");
  assert.equal(consoleSample.class, CLASSES.ACTIVE);
  assert.equal(consoleSample.target.line, 2);
  assert.deepEqual(consoleSample.evidence, [checkId(sha, "src/violation.mjs", "custom/no-console-call")]);

  // AC-7: fixture git status is clean and eslint-suppressions.json is byte-identical.
  assert.equal(git(dir, ["status", "--porcelain"]), "");
  assert.equal(fs.readFileSync(path.join(dir, "eslint-suppressions.json"), "utf8"), suppressionsText);
});

test("AC-3: reads file content from the pinned revision, not the working tree", async () => {
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({ "src/a.mjs": { "no-empty": { count: 1 } } }),
    "src/a.mjs": "if (globalThis.ok) {}\n",
  });

  // Clean the working tree file without committing; scanning the pinned revision still sees the committed violation.
  fs.writeFileSync(path.join(dir, "src/a.mjs"), "export const clean = 1;\n");

  const r = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(r.counts, { active: 1, obsolete: 0, failed: 0 });
  assert.equal(r.samples[0].class, CLASSES.ACTIVE);
});

test("AC-4: unresolvable revision gives stale-revision failed check and no samples", async () => {
  const { dir } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({ "src/a.mjs": { "no-empty": { count: 1 } } }),
    "src/a.mjs": "if (globalThis.ok) {}\n",
  });

  for (const badRev of ["deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "nonexistent-branch", "--help"]) {
    const r = await scanSuppressions({ root: dir, revision: badRev, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
    assert.equal(r.revision, null);
    assert.deepEqual(r.samples, []);
    assert.deepEqual(r.counts, { active: 0, obsolete: 0, failed: 1 });
    assert.equal(r.failed[0].reason, "stale-revision");
  }
});

test("AC-4: ESLint config changed after the pinned revision gives stale-revision for every entry and no samples", async () => {
  const { dir, sha: pinnedSha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({
      "src/a.mjs": { "no-empty": { count: 1 } },
      "src/b.mjs": { "no-empty": { count: 1 } },
    }),
    "src/a.mjs": "if (globalThis.ok) {}\n",
    "src/b.mjs": "export const ok = 1;\n",
  });

  // Commit a config change after pinnedSha.
  writeFiles(dir, {
    "eslint.config.mjs": `${BASIC_CONFIG}\n// changed after pinned revision\n`,
  });
  commitAll(dir, "update eslint config");

  const r = await scanSuppressions({ root: dir, revision: pinnedSha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.equal(r.revision, pinnedSha);
  assert.deepEqual(r.samples, []);
  assert.deepEqual(r.counts, { active: 0, obsolete: 0, failed: 2 });
  assert.deepEqual(
    r.failed.map((f) => [f.path, f.rule, f.reason]),
    [
      ["src/a.mjs", "no-empty", "stale-revision"],
      ["src/b.mjs", "no-empty", "stale-revision"],
    ],
  );
});

test("AC-4: uncommitted edit or untracked file under eslint/ triggers stale-revision", async () => {
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({ "src/a.mjs": { "no-empty": { count: 1 } } }),
    "src/a.mjs": "if (globalThis.ok) {}\n",
  });

  // Untracked file under eslint/rules/
  writeFiles(dir, { "eslint/rules/extra.mjs": "export default {};\n" });

  const r = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(r.samples, []);
  assert.deepEqual(r.counts, { active: 0, obsolete: 0, failed: 1 });
  assert.equal(r.failed[0].reason, "stale-revision");
});

test("AC-5: undefined or disabled rule gives rule-unavailable without running npm or npx", async () => {
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({
      "src/a.mjs": {
        "missing-plugin/no-magic": { count: 1 },
        "no-debugger": { count: 1 },
        "no-nonexistent-core-rule": { count: 1 },
      },
    }),
    "src/a.mjs": "export const x = 1;\n",
  });

  // Verify the module source never invokes npm or npx.
  const source = fs.readFileSync(path.join(REPO_ROOT, "scripts/eva/eslint-suppressions.mjs"), "utf8");
  assert.doesNotMatch(source, /\b(npm|npx)\b/);

  const r = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(r.samples, []);
  assert.deepEqual(r.counts, { active: 0, obsolete: 0, failed: 3 });
  assert.deepEqual(
    r.failed.map((f) => [f.rule, f.reason]),
    [
      ["missing-plugin/no-magic", "rule-unavailable"],
      ["no-debugger", "rule-unavailable"],
      ["no-nonexistent-core-rule", "rule-unavailable"],
    ],
  );
});

test("AC-6: empty suppression file gives zero candidates and zero failed checks", async () => {
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": "{}\n",
    "src/a.mjs": "export const x = 1;\n",
  });

  const r = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(r.samples, []);
  assert.deepEqual(r.failed, []);
  assert.deepEqual(r.counts, { active: 0, obsolete: 0, failed: 0 });
  assert.equal(r.coverage.truncated, 0);

  // Also check this repository's own empty eslint-suppressions.json at HEAD.
  const repoResult = await scanSuppressions({ root: REPO_ROOT, revision: "HEAD", repository: "Frees0u1/apm", now: NOW });
  assert.deepEqual(repoResult.samples, []);
  assert.deepEqual(repoResult.failed, []);
  assert.deepEqual(repoResult.counts, { active: 0, obsolete: 0, failed: 0 });
});

test("file-missing, parse-error, too-large, and bad-entry are classified safely without leaking private text", async () => {
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({
      "src/missing.mjs": { "no-empty": { count: 1 } },
      "src/broken.mjs": { "no-empty": { count: 1 } },
      "src/huge.mjs": { "no-empty": { count: 1 } },
      "../escape.mjs": { "no-empty": { count: 1 } },
      "/Users/someone/secret.mjs": { "no-empty": { count: 1 } },
      "src/bad-rule.mjs": { "bad rule name": { count: 1 }, "no-empty": { count: 0 } },
    }),
    "src/broken.mjs": "export const = ;;;\n",
    "src/huge.mjs": `export const pad = "${"x".repeat(500)}";\n`,
    "src/bad-rule.mjs": "export const ok = 1;\n",
  });

  const r = await scanSuppressions({
    root: dir,
    revision: sha,
    repository: REPO_NAME,
    now: NOW,
    limits: { maxFileBytes: 400 },
    privacyOptions: PRIVACY_OPTS,
  });

  assert.deepEqual(r.samples, []);
  assert.equal(r.counts.failed, 7);

  const byReason = new Map();
  for (const f of r.failed) {
    byReason.set(f.reason, (byReason.get(f.reason) ?? 0) + 1);
    // No absolute path or private content in any failed check field.
    const serialized = JSON.stringify(f);
    assert.doesNotMatch(serialized, /\/Users\/someone/);
    assert.doesNotMatch(serialized, /\.\.\//);
    assert.doesNotMatch(serialized, /bad rule name/);
  }
  assert.equal(byReason.get("file-missing"), 1);
  assert.equal(byReason.get("parse-error"), 1);
  assert.equal(byReason.get("too-large"), 1);
  assert.equal(byReason.get("bad-entry"), 4);
});

test("AC-8: runs under runCollectors with shared budget, 1 take() per entry, and counts truncated entries past maxRecords", async () => {
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({
      "src/a.mjs": { "no-empty": { count: 1 } },
      "src/b.mjs": { "no-empty": { count: 1 } },
      "src/c.mjs": { "no-empty": { count: 1 } },
      "src/d.mjs": { "no-empty": { count: 1 } },
    }),
    "src/a.mjs": "if (globalThis.ok) {}\n",
    "src/b.mjs": "export const b = 1;\n",
    "src/c.mjs": "if (globalThis.ok) {}\n",
    "src/d.mjs": "export const d = 1;\n",
  });

  const store = path.join(tmp, "store");
  const scratchRoot = path.join(tmp, "scratch");
  const snapshot = { revision: "snap123" };

  // Under cap: complete run writes report.json.
  const full = await runCollectors({
    snapshot,
    collectors: [createCollector({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS })],
    limits: { maxRecords: 10 },
    storeDir: store,
    scratchRoot,
  });
  assert.equal(full.complete, true);
  assert.equal(full.collectors[0].status, "ok");
  assert.equal(full.collectors[0].coverage.records, 4);
  assert.equal(full.collectors[0].coverage.truncated, 0);
  const report = JSON.parse(fs.readFileSync(path.join(store, "report.json"), "utf8"));
  assert.deepEqual(report.collectors[0].result.counts, { active: 2, obsolete: 2, failed: 0 });

  // Over cap (maxRecords: 2 for 4 entries): partial run, 2 processed, 2 truncated, writes incomplete.json.
  const capped = await runCollectors({
    snapshot,
    collectors: [createCollector({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS })],
    limits: { maxRecords: 2 },
    storeDir: store,
    scratchRoot,
  });
  assert.equal(capped.complete, false);
  assert.equal(capped.collectors[0].status, "partial");
  assert.equal(capped.collectors[0].reason, "budget:truncated");
  assert.equal(capped.collectors[0].coverage.records, 2);
  assert.equal(capped.collectors[0].coverage.truncated, 2);
  assert.deepEqual(capped.files, ["incomplete.json"]);
});

test("aborted signal stops between entries and counts unreached entries as truncated", async () => {
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": BASIC_CONFIG,
    "eslint-suppressions.json": JSON.stringify({
      "src/a.mjs": { "no-empty": { count: 1 } },
      "src/b.mjs": { "no-empty": { count: 1 } },
    }),
    "src/a.mjs": "if (globalThis.ok) {}\n",
    "src/b.mjs": "export const b = 1;\n",
  });

  const ctl = new AbortController();
  ctl.abort("cancelled");
  const r = await scanSuppressions({
    root: dir,
    revision: sha,
    repository: REPO_NAME,
    now: NOW,
    signal: ctl.signal,
    privacyOptions: PRIVACY_OPTS,
  });
  assert.deepEqual(r.samples, []);
  assert.deepEqual(r.failed, []);
  assert.equal(r.coverage.truncated, 2);
});

test("type-aware configs (projectService or project) require checkout to match the pinned SHA, else fail with stale-revision", async () => {
  const TYPE_AWARE_CONFIG = `
export default [
  {
    files: ["src/plain.mjs"],
    rules: { "no-empty": "error" },
  },
  {
    files: ["src/service.mjs"],
    languageOptions: { parserOptions: { projectService: true } },
    rules: { "no-empty": "error" },
  },
  {
    files: ["src/project.mjs"],
    languageOptions: { parserOptions: { project: "./tsconfig.json" } },
    rules: { "no-empty": "error" },
  },
];
`;
  const { dir, sha } = makeFixture({
    "eslint.config.mjs": TYPE_AWARE_CONFIG,
    "eslint-suppressions.json": JSON.stringify({
      "src/plain.mjs": { "no-empty": { count: 1 } },
      "src/service.mjs": { "no-empty": { count: 1 } },
      "src/project.mjs": { "no-empty": { count: 1 } },
    }),
    "src/plain.mjs": "if (globalThis.ok) {}\n",
    "src/service.mjs": "if (globalThis.ok) {}\n",
    "src/project.mjs": "if (globalThis.ok) {}\n",
  });

  // Clean checkout at sha: all three files scan cleanly.
  const clean = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(clean.counts, { active: 3, obsolete: 0, failed: 0 });

  // Deleting a file in the checkout makes type-aware files fail with stale-revision (not parse-error),
  // while the non-type-aware file still scans from the pinned revision.
  fs.unlinkSync(path.join(dir, "src/service.mjs"));
  const deleted = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(deleted.counts, { active: 1, obsolete: 0, failed: 2 });
  assert.equal(deleted.samples[0].target.path, "src/plain.mjs");
  assert.deepEqual(
    deleted.failed.map((f) => [f.path, f.reason]),
    [
      ["src/project.mjs", "stale-revision"],
      ["src/service.mjs", "stale-revision"],
    ],
  );

  // Restore deleted file, then add an untracked file: type-aware files still fail with stale-revision.
  writeFiles(dir, { "src/service.mjs": "if (globalThis.ok) {}\n", "src/untracked.mjs": "export const u = 1;\n" });
  const untracked = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(untracked.counts, { active: 1, obsolete: 0, failed: 2 });
  assert.deepEqual(
    untracked.failed.map((f) => [f.path, f.reason]),
    [
      ["src/project.mjs", "stale-revision"],
      ["src/service.mjs", "stale-revision"],
    ],
  );

  // Remove untracked file and commit a change to a tracked source file after sha: type-aware files fail with stale-revision.
  fs.unlinkSync(path.join(dir, "src/untracked.mjs"));
  writeFiles(dir, { "src/plain.mjs": "export const moved = 1;\n" });
  commitAll(dir, "advance head past pinned sha");
  const movedHead = await scanSuppressions({ root: dir, revision: sha, repository: REPO_NAME, now: NOW, privacyOptions: PRIVACY_OPTS });
  assert.deepEqual(movedHead.counts, { active: 1, obsolete: 0, failed: 2 });
  assert.deepEqual(
    movedHead.failed.map((f) => [f.path, f.reason]),
    [
      ["src/project.mjs", "stale-revision"],
      ["src/service.mjs", "stale-revision"],
    ],
  );
});
