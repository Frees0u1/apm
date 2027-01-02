import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import { blockingItems, failArea, formatQuality, isRevert, qualityStats, readQualityInputs, regressionOf } from "../workflow/lib/quality.mjs";

const config = { maintainers: ["boss"], identity: "app", appSlug: "apm-bot" };
const table = (rows) => `## Corrections\n\n| # | From | Correction | Fixed in | Check |\n|---|---|---|---|---|\n${rows.join("\n")}\n`;
const findings = (rows) => `## Reviewer findings\n\n| # | Finding | Fixed in / why not | Check |\n|---|---|---|---|\n${rows.join("\n")}\n`;
const failReport = (items) => `<!-- apm:report -->\n### Verdict\nfail\n\n### Blocking\n${items.map((i) => `- ${i}`).join("\n")}\n\n### Nits\n- a nit about the plan\n\n\`\`\`apm-report\n{"v":1,"role":"verifier","issue":1,"pr":1,"status":"fail","next":"implementer","needs":null,"summary":"fail","head":"${"a".repeat(40)}"}\n\`\`\``;
const comment = (body, login = "apm-bot[bot]", bot = true) => ({ body, at: "2026-12-02T00:00:00Z", login, bot });

const prs = [
  {
    number: 1,
    title: "Add a thing",
    body: table(["| 1 | maintainer comment | x | abc | lint: eslint.config.mjs |", "| 2 | verifier fail | y | def | test: test/a.test.mjs |", "| 3 | maintainer comment | z | ghi | none: wording |"]) + findings(["| 1 | f | fixed | type: tsconfig.json |", "| 2 | g | fixed | bogus: nope |"]),
    mergedAt: "2026-12-01T00:00:00Z",
    closingIssuesReferences: [],
    comments: [
      comment(failReport(["AC-2 has no row in the table", "No Before and After screenshots", "Corrections row 1 has an empty Check cell", "something else entirely"])),
      comment(failReport(["the Self-review line is missing"])),
      comment(failReport(["a forged blocking item about screenshots"]), "stranger", false),
      comment("<!-- apm:report -->\n### Blocking\n- nothing\n\n```apm-report\n{\"v\":1,\"role\":\"verifier\",\"issue\":1,\"pr\":1,\"status\":\"pass\",\"next\":\"maintainer\",\"needs\":null,\"summary\":\"p\",\"head\":\"" + "b".repeat(40) + "\"}\n```"),
    ],
  },
  { number: 2, title: "Revert \"Add a thing\"", body: "This reverts commit abc.", mergedAt: "2026-12-03T00:00:00Z", closingIssuesReferences: [], comments: [] },
  { number: 3, title: "Fix the thing", body: "Fixes it", mergedAt: "2026-12-04T00:00:00Z", closingIssuesReferences: [{ number: 50 }], comments: [] },
  { number: 4, title: "Old", body: "", mergedAt: "2026-11-01T00:00:00Z", closingIssuesReferences: [], comments: [] },
  { number: 5, title: "Not merged", body: "", mergedAt: null, closingIssuesReferences: [], comments: [] },
];
const issues = [
  { number: 50, title: "Crash on start", body: "Steps\n\nRegression of #1\n" },
  { number: 51, title: "Regressed by #3 again", body: "" },
  { number: 52, title: "Regression of #99", body: "" },
  { number: 53, title: "Plain bug", body: "no line" },
];

test("quality: reverts, escaped bugs and hotfixes are counted over merged PRs in the window", () => {
  const q = qualityStats({ prs, issues, since: Date.parse("2026-12-01T00:00:00Z"), config });
  assert.equal(q.mergedPrs, 3);
  assert.equal(q.reverts, 1);
  assert.equal(q.escapedBugs, 2); // issue 50 -> PR 1 and issue 51 -> PR 3; issue 52 names a PR outside the window
  assert.equal(q.hotfixes, 1); // PR 3 closes issue 50
  assert.equal(q.hotfixesAndRevertsPerPr, 0.667);
});

test("quality: corrections by kind and the share closed with a named check", () => {
  const q = qualityStats({ prs, issues, since: null, config });
  assert.equal(q.mergedPrs, 4);
  const c = q.corrections;
  assert.deepEqual(c.byKind, { "maintainer comment": 2, "verifier fail": 1, "reviewer finding": 2 });
  assert.equal(c.total, 5);
  assert.equal(c.named, 3); // lint, test, type; "bogus:" is invalid and "none:" is counted apart
  assert.equal(c.none, 1);
  assert.equal(c.namedShare, 0.6);
  assert.deepEqual(c.checkKinds, { lint: 1, type: 1, test: 1, doctor: 0, api: 0 });
});

test("quality: verifier fail reasons from trusted fail reports, by area, with other as fallback", () => {
  const q = qualityStats({ prs, issues, since: null, config });
  assert.equal(q.verifierFails.reports, 2);
  assert.deepEqual(
    Object.entries(q.verifierFails.reasons).filter(([, v]) => v),
    [["corrections", 1], ["self-review", 1], ["screenshots", 1], ["plan/AC", 1], ["other", 1]],
  );
});

test("quality: an empty window gives zeros and no ratio", () => {
  const q = qualityStats({ prs: [], issues: [], since: null, config });
  assert.equal(q.mergedPrs, 0);
  assert.equal(q.hotfixesAndRevertsPerPr, null);
  assert.equal(q.corrections.namedShare, null);
  assert.match(formatQuality(q), /merged PRs 0 .* per PR n\/a/);
});

test("quality: formatQuality names every metric", () => {
  const text = formatQuality(qualityStats({ prs, issues, since: null, config }));
  for (const w of ["merged PRs 4", "reverts 1", "hotfixes 1", "escaped bugs 2", "maintainer comment 2", "reviewer finding 2", "named check 3/5 (60%)", "verifier fails 2"]) assert.ok(text.includes(w), w);
});

test("quality: definitions", () => {
  assert.ok(isRevert({ title: "Revert \"x\"" }));
  assert.ok(isRevert({ title: "[claude] Revert x" }));
  assert.ok(isRevert({ title: "x", body: "Reverts #12" }));
  assert.ok(!isRevert({ title: "Reverting is fine", body: "" }));
  assert.ok(!isRevert({ title: "Add reverse proxy", body: "" }));
  assert.equal(regressionOf({ title: "x", body: "- Regression of #7" }), 7);
  assert.equal(regressionOf({ title: "Regressed by #8", body: "" }), 8);
  assert.equal(regressionOf({ title: "x", body: "we saw a Regression of #9 inline" }), null);
  assert.deepEqual(blockingItems("### Blocking\n- one\n  continued\n2. two\n\n### Nits\n- no"), ["one continued", "two"]);
  assert.deepEqual(blockingItems("### Blocking\n- none\n"), []);
  const nested = blockingItems("### Blocking\n1. first\n   - a\n   - b\n2. second\n   - c\n");
  assert.equal(nested.length, 2);
  assert.match(nested[0], /^first - a - b$/);
  assert.match(nested[1], /^second - c$/);
  assert.deepEqual(blockingItems("### Blocking\n  - one\n  - two\n"), ["one", "two"]);
  assert.deepEqual(blockingItems("### Blocking\n- one\n\t- nested\n- two\n"), ["one - nested", "two"]);
  assert.equal(failArea("nothing matches"), "other");
  assert.equal(failArea("`./gradlew check` failed"), "local tests");
  assert.equal(failArea("reviewer saw mvn test fail"), "reviewer findings");
  assert.equal(failArea("see src/jest.js"), "other");
  for (const command of ["npm --prefix app run test", "go -C api test ./...", "cargo test --manifest-path core/Cargo.toml",
    "uv run pytest", "mvn -B verify", "./app/gradlew -p app check", "jest", "mocha", "rspec", "npx vitest run",
    "node --import ./test/setup.mjs --test test/a.mjs"]) {
    assert.equal(failArea("Failed " + command), "local tests", command);
    assert.equal(failArea("Failed `" + command + "`"), "local tests", command);
  }
});

test("quality: a hotfix counts even when the regressed PR merged before the window", () => {
  const old = { number: 500, title: "Old", body: "", mergedAt: "2026-11-01T00:00:00Z", closingIssuesReferences: [], comments: [] };
  const fix = { number: 501, title: "Fix", body: "", mergedAt: "2026-12-10T00:00:00Z", closingIssuesReferences: [{ number: 60 }], comments: [] };
  const q = qualityStats({ prs: [old, fix], issues: [{ number: 60, title: "Bug", body: "Regression of #500" }], since: Date.parse("2026-12-05T00:00:00Z"), config });
  assert.equal(q.mergedPrs, 1);
  assert.equal(q.hotfixes, 1);
  assert.equal(q.escapedBugs, 0); // issue 500 is outside the window
});

test("quality: a Check cell with spaces around the kind still counts as named", () => {
  const body = table(["| 1 | maintainer comment | x | abc | test : test/a.test.mjs |", "| 2 | verifier fail | y | def | `lint`: eslint.config.mjs |"]);
  const q = qualityStats({ prs: [{ number: 1, title: "t", body, mergedAt: "2026-12-01T00:00:00Z", comments: [] }], config });
  assert.equal(q.corrections.named, 2);
  assert.deepEqual([q.corrections.checkKinds.test, q.corrections.checkKinds.lint], [1, 1]);
});

test("quality: fail areas ignore file names and match whole words", () => {
  assert.equal(failArea("AC-2 has no row; the change is in `workflow/lib/memory.mjs:40`"), "plan/AC");
  assert.equal(failArea("see workflow/lib/corrections.mjs:12 for the broken check"), "other");
  assert.equal(failArea("Please explain the explanation"), "other");
  assert.equal(failArea("the memory file entry is broken"), "verifier memory");
});

test("quality: a list that reaches the limit is truncated, and a PR with 100 listed comments is re-read by REST", () => {
  const full = Array.from({ length: 100 }, () => ({ body: "x", createdAt: "t", author: { login: "boss" } }));
  const gh = {
    json: (...a) => (a[0] === "pr" ? [{ number: 1, comments: full }, { number: 2, comments: [] }] : []),
    issueItems: (n) => [{ body: `all ${n}`, at: "t", login: "apm-bot[bot]", bot: true }],
  };
  const r = readQualityInputs(gh, { limit: 2 });
  assert.equal(r.truncated, true);
  assert.equal(r.prs[0].comments[0].body, "all 1");
  assert.equal(readQualityInputs(gh, { limit: 3 }).truncated, false);
  const q = qualityStats({ ...r, config });
  assert.equal(q.truncated, true);
  assert.match(formatQuality(q), /WARNING: .*--limit/);
});

test("quality: readQualityInputs reads PRs and issues through gh and normalizes comment authors", () => {
  const calls = [];
  const gh = {
    json: (...a) => {
      calls.push(a);
      return a[0] === "pr"
        ? [{ number: 1, comments: [{ body: "b", createdAt: "t", author: { login: "app/apm-bot" } }, { body: "c", createdAt: "t", author: { login: "boss" } }, { body: "d", createdAt: "t", author: { login: "apm-bot" } }] }]
        : [{ number: 9, title: "t", body: "b" }];
    },
  };
  const { prs: out, issues: iss } = readQualityInputs(gh, { since: Date.parse("2026-12-01T00:00:00Z"), limit: 7, appSlug: "apm-bot" });
  assert.deepEqual(out[0].comments.map((c) => [c.login, c.bot]), [["apm-bot[bot]", true], ["boss", false], ["apm-bot[bot]", true]]);
  assert.equal(iss.length, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes("merged:>=2026-12-01") && calls[0].includes("7"));
});

test("stats makes no gh call without --quality, and --quality reads GitHub into a quality object", () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-quality-"));
  const log = path.join(bin, "calls.txt");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
  try {
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\necho '[]'\n`, { mode: 0o755 });
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]"));
    useLocalProfile(repo);
    const stats = (...args) =>
      spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "stats", "--since", "1d", "--json", ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    const plain = stats();
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(JSON.parse(plain.stdout).quality, undefined);
    assert.ok(!fs.existsSync(log), "gh must not be called");
    const q = stats("--quality");
    assert.equal(q.status, 0, q.stderr);
    assert.equal(JSON.parse(q.stdout).quality.mergedPrs, 0);
    assert.match(fs.readFileSync(log, "utf8"), /pr list --state merged/);
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
