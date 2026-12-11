import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkCell, checkCorrections, parseCorrections } from "../workflow/lib/corrections.mjs";

const FILES = ["workflow/lib/corrections.mjs", "test/corrections.test.mjs", "eslint.config.mjs"];
const run = (body) => checkCorrections(parseCorrections(body), FILES);

const good = `## Summary
text

## Corrections

| # | From | Correction | Fixed in | Check |
|---|---|---|---|---|
| 1 | maintainer comment | use the shared helper | abc123 | lint: eslint.config.mjs |
| 2 | verifier fail | cover the empty case | def456 | test: test/corrections.test.mjs |
| 3 | maintainer comment | wording | abc123 | none: a one-off wording choice |

## Reviewer findings

| # | Finding | Fixed in / why not | Check |
|---|---|---|---|
| 1 | off by one | abc123 | type: workflow/lib/corrections.mjs |

Closes #1
`;

test("a body with valid Check cells passes", () => {
  assert.deepEqual(run(good), []);
});

test("a body with no tables, or empty tables, passes", () => {
  assert.deepEqual(run("Just a description.\n\nCloses #1"), []);
  assert.deepEqual(run(""), []);
  assert.deepEqual(run("## Corrections\n\nnone\n\n## Self-review\n"), []);
  assert.deepEqual(run("## Corrections\n\n| # | From | Correction | Fixed in | Check |\n|---|---|---|---|---|\n"), []);
});

test("AC-1: a row with an empty Check cell, no reason or an unknown kind is a problem naming table and row", () => {
  const body = good
    .replace("lint: eslint.config.mjs", "")
    .replace("none: a one-off wording choice", "none:")
    .replace("type: workflow/lib/corrections.mjs", "magic: x");
  const problems = run(body);
  assert.equal(problems.length, 3);
  assert.match(problems[0], /^Corrections row 1: .*empty/);
  assert.match(problems[1], /^Corrections row 3: `none:` names no reason/);
  assert.match(problems[2], /^Reviewer findings row 1: unknown check kind "magic"/);
});

test("AC-2: a test: or lint: path outside the diff is a problem; other kinds need no file", () => {
  assert.match(run(good.replace("test/corrections.test.mjs |", "test/other.test.mjs |"))[0], /not a file in the PR's diff/);
  assert.deepEqual(run(good.replace("lint: eslint.config.mjs", "doctor: some.check")), []);
  assert.deepEqual(run(good.replace("lint: eslint.config.mjs", "api: renamed.field")), []);
  assert.equal(checkCell("test: a/b.test.mjs", null), "");
  assert.equal(checkCell("`test: test/corrections.test.mjs` (case 2)", FILES), "");
  assert.equal(checkCell("test: test/corrections.test.mjs", FILES), "");
});

test("a table without a Check column, or a short row, is reported instead of crashing", () => {
  const old = "## Reviewer findings\n\n| # | Finding | Fixed in / why not |\n|---|---|---|\n| 1 | x | y |\n";
  assert.deepEqual(run(old), ["Reviewer findings: the table has no Check column"]);
  const short = "## Corrections\n\n| # | From | Correction | Fixed in | Check |\n|---|---|---|---|---|\n| 1 | a |\n";
  assert.match(run(short)[0], /Corrections row 1: 2 cells, the header has 5/);
});

test("bold headings and CRLF bodies are read", () => {
  const body = "**Corrections**\r\n\r\n| # | From | Correction | Fixed in | Check |\r\n|---|---|---|---|---|\r\n| 1 | a | b | c | |\r\n";
  assert.equal(run(body).length, 1);
});

test("apm-flow corrections --body-file exits 1 with problems and 0 when valid", () => {
  const dir = path.join(process.cwd(), ".apm", "tmp", `corrections-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const bin = path.resolve("bin/apm-flow.mjs");
    const cli = (file) => spawnSync(process.execPath, [bin, "corrections", "--body-file", file, "--base", "HEAD"], { encoding: "utf8" });
    const bad = path.join(dir, "bad.md");
    fs.writeFileSync(bad, "## Corrections\n\n| # | From | Correction | Fixed in | Check |\n|---|---|---|---|---|\n| 1 | a | b | c | |\n");
    const r = cli(bad);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /Corrections row 1/, r.stderr);
    const ok = path.join(dir, "ok.md");
    fs.writeFileSync(ok, "No corrections here.\n");
    const r2 = cli(ok);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stdout.trim(), "ok");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
