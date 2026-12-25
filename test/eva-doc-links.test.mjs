import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBudget, resolveLimits } from "../scripts/eva/budget.mjs";
import { DETECTOR_ID, DETECTOR_VERSION, SAMPLE_CLASS, docLinksCollector, extractLinks, scanLinks } from "../scripts/eva/doc-links.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { serializeSample, validateSample } from "../scripts/eva/sample.mjs";

const REPO_NAME = "owner/repo";
const FIXED_NOW = "2026-12-20T00:00:00.000Z";

let tmp;
let netCalls;
const saved = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-doc-links-"));
  netCalls = 0;
  saved.fetch = globalThis.fetch;
  globalThis.fetch = () => {
    netCalls++;
    throw new Error("network is not allowed in this test");
  };
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(netCalls, 0);
});

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initRepo(name = "repo") {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  return dir;
}

function commitFiles(dir, files, message = "commit") {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    if (content === null) {
      fs.rmSync(full, { force: true });
    } else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

test("extractLinks extracts inline links, images and reference definitions with line numbers", () => {
  const md = [
    "# Guide",
    "See [spec](../workflow/spec/report.md) and ![logo](assets/logo.png \"Logo\").",
    "Angle <dest>: [other](<sub/file.md> 'title') and [parens](doc(1).md).",
    "Nested [![badge](img.svg)](target.md).",
    "",
    "[ref-local]: ./notes.md#top",
    "[ref-angle]: <../workflow/spec/states.md> \"States\"",
    "[Note]: see the section below for details.",
  ].join("\n");

  const r = extractLinks(md);
  assert.equal(r.code, 0);
  assert.deepEqual(r.links, [
    { line: 2, raw: "../workflow/spec/report.md", kind: "relative", syntax: "inline" },
    { line: 2, raw: "assets/logo.png", kind: "relative", syntax: "image" },
    { line: 3, raw: "sub/file.md", kind: "relative", syntax: "inline" },
    { line: 3, raw: "doc(1).md", kind: "relative", syntax: "inline" },
    { line: 4, raw: "img.svg", kind: "relative", syntax: "image" },
    { line: 4, raw: "target.md", kind: "relative", syntax: "inline" },
    { line: 6, raw: "./notes.md#top", kind: "relative", syntax: "reference" },
    { line: 7, raw: "../workflow/spec/states.md", kind: "relative", syntax: "reference" },
  ]);
});

test("extractLinks skips fenced, indented and inline code and counts skipped code", () => {
  const md = [
    "Inline `[fake](missing-inline.md)` and ``[fake2](missing-inline2.md)`` then [real](ok.md).",
    "",
    "```md",
    "[fenced-backtick](missing-fenced-1.md)",
    "[ref-fenced]: missing-fenced-ref.md",
    "```",
    "",
    "~~~",
    "[fenced-tilde](missing-fenced-2.md)",
    "~~~",
    "",
    "    [indented-spaces](missing-indented-1.md)",
    "    [indented-ref]: missing-indented-2.md",
    "",
    "\t[indented-tab](missing-indented-3.md)",
    "",
    "Back to prose: [after](after.md).",
  ].join("\n");

  const r = extractLinks(md);
  assert.equal(r.code, 6);
  assert.deepEqual(
    r.links.map((l) => [l.line, l.raw]),
    [
      [1, "ok.md"],
      [17, "after.md"],
    ],
  );
});

test("extractLinks classifies external, fragment-only and root-absolute links", () => {
  const md = [
    "[http](https://example.com/a)",
    "[mail](mailto:user@example.com)",
    "[proto](//cdn.example.com/x.png)",
    "[frag](#section-1)",
    "[root](/docs/guide.md)",
    "[rel](guide.md)",
    "[drive](C:/Windows/win.ini)",
  ].join("\n");

  const r = extractLinks(md);
  assert.deepEqual(
    r.links.map((l) => [l.raw, l.kind]),
    [
      ["https://example.com/a", "external"],
      ["mailto:user@example.com", "external"],
      ["//cdn.example.com/x.png", "external"],
      ["#section-1", "fragmentOnly"],
      ["/docs/guide.md", "rootAbsolute"],
      ["guide.md", "relative"],
      ["C:/Windows/win.ini", "relative"],
    ],
  );
});

test("scanLinks handles valid, fragment/query, percent-encoded, ./ ../ and directory targets", () => {
  const dir = initRepo();
  const sha = commitFiles(dir, {
    "docs/guide.md": [
      "[spec](../workflow/spec/report.md#delivery-sample)",
      "[query](./sub/page.md?raw=1#top)",
      "[encoded](sub/%70age.md)",
      "[dir-slash](../workflow/spec/)",
      "[dir-plain](../workflow/spec)",
      "[ext](https://example.com/nope)",
      "[frag](#missing-anchor-is-ignored)",
      "[root](/does/not/exist.md)",
      "Code `[ignored](nope.md)`",
    ].join("\n"),
    "docs/sub/page.md": "# Page\n",
    "workflow/spec/report.md": "# Report\n",
  });

  const res = scanLinks({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW });
  assert.equal(res.complete, true);
  assert.equal("reason" in res, false);
  assert.equal(res.revision, sha);
  assert.deepEqual(res.samples, []);
  assert.deepEqual(res.targets, []);
  assert.deepEqual(res.counts, {
    files: 3,
    links: 8,
    missing: 0,
    external: 1,
    code: 1,
    fragmentOnly: 1,
    rootAbsolute: 1,
    outOfTree: 0,
    truncated: 0,
  });
});

test("scanLinks rejects out-of-tree, encoded escapes, backslashes and unsafe paths without emitting samples", () => {
  const dir = initRepo();
  const sha = commitFiles(dir, {
    "docs/bad.md": [
      "[escape-1](../../etc/passwd)",
      "[escape-2](%2e%2e/%2e%2e/secret.txt)",
      "[escape-3](%2fetc%2fpasswd)",
      "[backslash](sub\\file.md)",
      "[enc-backslash](sub%5cfile.md)",
      "[drive](C:/secret.txt)",
      "[bad-pct](%ZZ.md)",
      "[tilde](~/notes.md)",
      "[space](has%20space.md)",
    ].join("\n"),
  });

  const res = scanLinks({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW });
  assert.equal(res.complete, true);
  assert.equal(res.counts.outOfTree, 9);
  assert.equal(res.counts.missing, 0);
  assert.deepEqual(res.samples, []);
  assert.deepEqual(res.targets, []);
});

test("scanLinks lists a private-looking missing target by hash only", () => {
  const dir = initRepo();
  const token = `ghp_${"a1B2c3D4e5".repeat(3)}`;
  const sha = commitFiles(dir, {
    "docs/a.md": ["[home](../Users/alice/notes.md)", `[tok](${token}.md)`, "[plain](gone.md)"].join("\n"),
  });
  const res = scanLinks({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW });
  assert.equal(res.counts.missing, 3);
  assert.equal(res.samples.length, 3);
  assert.deepEqual(res.targets.map((t) => t.target).slice(0, 2).map((t) => t.startsWith("redacted:")), [true, true]);
  assert.equal(res.targets[2].target, "docs/gone.md");
  const text = JSON.stringify(res);
  assert.equal(text.includes("alice"), false);
  assert.equal(text.includes(token), false);
});

test("extractLinks skips fenced code inside list items and blockquotes", () => {
  const md = [
    "1. Run:",
    "    ```",
    "    [x](missing-1.md)",
    "    ```",
    "",
    "> ```",
    "> [y](missing-2.md)",
    "> ```",
    "",
    "- item",
    "",
    "      [z](missing-3.md)",
    "",
    "[real](missing-4.md)",
  ].join("\n");
  const { links } = extractLinks(md);
  assert.deepEqual(links.map((l) => l.raw), ["missing-4.md"]);
});

test("extractLinks scans a line that only looks like a reference definition for inline links", () => {
  const { links } = extractLinks("[Step 1]: run [setup](missing.md)");
  assert.deepEqual(links.map((l) => [l.raw, l.syntax]), [["missing.md", "inline"]]);
});

test("scanLinks detects missing and moved targets across revisions and ignores working-tree edits", () => {
  const dir = initRepo();
  const sha1 = commitFiles(
    dir,
    {
      "docs/guide.md": "See [spec](../workflow/spec/old.md) and [missing](missing.md).\n",
      "workflow/spec/old.md": "# Old\n",
    },
    "initial",
  );
  const sha2 = commitFiles(
    dir,
    {
      "workflow/spec/old.md": null,
      "workflow/spec/new.md": "# New\n",
    },
    "move spec",
  );

  // At sha1: old.md exists, only missing.md is reported.
  const r1 = scanLinks({ root: dir, revision: sha1, repository: REPO_NAME, now: FIXED_NOW });
  assert.equal(r1.complete, true);
  assert.equal(r1.samples.length, 1);
  assert.deepEqual(r1.targets, [{ source: "docs/guide.md", line: 1, target: "docs/missing.md" }]);

  // At sha2: old.md was moved, so both workflow/spec/old.md and docs/missing.md are reported.
  const r2 = scanLinks({ root: dir, revision: sha2, repository: REPO_NAME, now: FIXED_NOW });
  assert.equal(r2.complete, true);
  assert.equal(r2.samples.length, 2);
  assert.deepEqual(r2.targets, [
    { source: "docs/guide.md", line: 1, target: "workflow/spec/old.md" },
    { source: "docs/guide.md", line: 1, target: "docs/missing.md" },
  ]);

  // Verify sample fields and schema compliance.
  for (const s of r2.samples) {
    const v = validateSample(s);
    assert.equal(v.ok, true);
    assert.equal(s.class, SAMPLE_CLASS);
    assert.equal(s.source, DETECTOR_ID);
    assert.equal(s.domain, "docs");
    assert.equal(s.size, "unknown");
    assert.deepEqual(s.detector, { id: DETECTOR_ID, version: DETECTOR_VERSION });
    assert.equal(s.observation.revision, sha2);
    assert.equal(s.observation.at, FIXED_NOW);
    assert.deepEqual(s.input, { kind: "git.tree", v: 1 });
    assert.equal(s.target.path, "docs/guide.md");
    assert.equal(s.target.line, 1);
    assert.match(s.target.symbol, /^link:[0-9a-f]{16}$/);
    assert.equal(s.evidence.length, 1);
  }
  assert.notEqual(r2.samples[0].id, r2.samples[1].id);

  // Modify the working tree (fix the link and create missing.md) and rescan sha2: serialized samples stay identical.
  fs.writeFileSync(path.join(dir, "docs/guide.md"), "# Clean in working tree\n");
  fs.writeFileSync(path.join(dir, "docs/missing.md"), "# Created in working tree\n");
  const r2Again = scanLinks({ root: dir, revision: sha2, repository: REPO_NAME, now: FIXED_NOW });
  assert.deepEqual(r2Again.samples.map(serializeSample), r2.samples.map(serializeSample));

  // Moving the broken link to a later line preserves the sample id.
  const sha3 = commitFiles(dir, { "docs/guide.md": "\n\n\nSee [missing](missing.md).\n", "docs/missing.md": null }, "shift line");
  const r3 = scanLinks({ root: dir, revision: sha3, repository: REPO_NAME, now: FIXED_NOW });
  assert.equal(r3.samples[0].target.line, 4);
  assert.equal(r3.samples[0].id, r1.samples[0].id);
});

test("scanLinks treats a file with trailing slash as missing directory target", () => {
  const dir = initRepo();
  const sha = commitFiles(dir, {
    "docs/a.md": "Bad dir link [not-a-dir](b.md/).\n",
    "docs/b.md": "# B\n",
  });
  const res = scanLinks({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW });
  assert.equal(res.complete, true);
  assert.equal(res.counts.missing, 1);
  assert.deepEqual(res.targets, [{ source: "docs/a.md", line: 1, target: "docs/b.md" }]);
});

test("scanLinks returns stale-revision with no samples for unresolvable rev or moved ref", () => {
  const dir = initRepo();
  commitFiles(dir, { "docs/a.md": "[missing](nope.md)\n" }, "c1");

  // Unresolvable revision and flag-like revision.
  for (const bad of ["does-not-exist", "--all", ""]) {
    const r = scanLinks({ root: dir, revision: bad, repository: REPO_NAME, now: FIXED_NOW });
    assert.equal(r.complete, false);
    assert.equal(r.reason, "stale-revision");
    assert.equal(r.revision, null);
    assert.deepEqual(r.samples, []);
    assert.deepEqual(r.targets, []);
  }

  // Ref moves during scan: advance HEAD when take() is called for the first file.
  let moved = false;
  const cov = { files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 };
  const fakeCtx = {
    signal: new AbortController().signal,
    coverage: cov,
    take() {
      if (!moved) {
        moved = true;
        commitFiles(dir, { "docs/b.md": "# Added mid-scan\n" }, "c2");
      }
      cov.records++;
      return true;
    },
  };
  const stale = scanLinks({ root: dir, revision: "HEAD", repository: REPO_NAME, now: FIXED_NOW, ctx: fakeCtx });
  assert.equal(stale.complete, false);
  assert.equal(stale.reason, "stale-revision");
  assert.deepEqual(stale.samples, []);
  assert.deepEqual(stale.targets, []);
});

test("docLinksCollector runs under runCollectors: clean vs maxRecords partial vs maxFileBytes partial", async () => {
  const dir = initRepo();
  const sha = commitFiles(dir, {
    "docs/a.md": "Valid [b](b.md).\n",
    "docs/b.md": "Valid [c](../workflow/spec/c.md).\n",
    "workflow/spec/c.md": `# C\n${"x".repeat(200)}\n`,
  });

  // 1. Clean complete run.
  const store1 = path.join(tmp, "store1");
  const scratch1 = path.join(tmp, "scratch1");
  const clean = await runCollectors({
    snapshot: { revision: sha },
    collectors: [docLinksCollector({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW })],
    storeDir: store1,
    scratchRoot: scratch1,
  });
  assert.equal(clean.complete, true);
  assert.equal(clean.collectors[0].status, "ok");
  assert.equal(clean.collectors[0].coverage.records, 3);
  assert.deepEqual(clean.files, ["report.json"]);
  const report = JSON.parse(fs.readFileSync(path.join(store1, "report.json"), "utf8"));
  assert.equal(report.collectors[0].result.complete, true);
  assert.deepEqual(report.collectors[0].result.samples, []);

  // 2. maxRecords cap (1 take() per file): 2 records for 3 files -> partial/incomplete.
  const store2 = path.join(tmp, "store2");
  const scratch2 = path.join(tmp, "scratch2");
  const cappedRecords = await runCollectors({
    snapshot: { revision: sha },
    collectors: [docLinksCollector({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW })],
    limits: { maxRecords: 2 },
    storeDir: store2,
    scratchRoot: scratch2,
  });
  assert.equal(cappedRecords.complete, false);
  assert.equal(cappedRecords.collectors[0].status, "partial");
  assert.equal(cappedRecords.collectors[0].reason, "budget:truncated");
  assert.equal(cappedRecords.collectors[0].coverage.truncated, 1);
  assert.deepEqual(cappedRecords.files, ["incomplete.json"]);

  // 3. maxFileBytes cap: workflow/spec/c.md exceeds 100 bytes -> checked before read, partial/incomplete.
  const store3 = path.join(tmp, "store3");
  const scratch3 = path.join(tmp, "scratch3");
  const sharedBudget = createBudget(resolveLimits({ maxFileBytes: 100 }));
  const cappedBytes = await runCollectors({
    snapshot: { revision: sha },
    collectors: [docLinksCollector({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW, budget: sharedBudget })],
    budget: sharedBudget,
    storeDir: store3,
    scratchRoot: scratch3,
  });
  assert.equal(cappedBytes.complete, false);
  assert.equal(cappedBytes.collectors[0].status, "partial");
  assert.equal(cappedBytes.collectors[0].reason, "budget:truncated");
  assert.equal(cappedBytes.collectors[0].coverage.truncated, 1);
  assert.deepEqual(cappedBytes.files, ["incomplete.json"]);
});

test("scanLinks checks ctx.signal between files", () => {
  const dir = initRepo();
  const sha = commitFiles(dir, {
    "docs/a.md": "[missing-a](missing-a.md)\n",
    "docs/b.md": "[missing-b](missing-b.md)\n",
  });

  const ctl = new AbortController();
  const cov = { files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 };
  const ctx = {
    signal: ctl.signal,
    coverage: cov,
    take() {
      cov.records++;
      if (cov.records === 1) ctl.abort("cancelled");
      return true;
    },
  };
  const res = scanLinks({ root: dir, revision: sha, repository: REPO_NAME, now: FIXED_NOW, ctx });
  assert.equal(res.complete, false);
  assert.equal(res.reason, "cancelled");
  assert.equal(res.counts.files, 1);
});
