import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { repoSlug } from "../workflow/lib/state.mjs";
import { checkCell, checkCorrections, checkVerifierRows, parseCorrections } from "../workflow/lib/corrections.mjs";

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

const rf = (finding, fixed, check, head = "| # | Finding | Fixed in / why not | Check |") =>
  `## Reviewer findings\n\n${head}\n|---|---|---|---|\n| 1 | ${finding} | ${fixed} | ${check} |\n`;
const T = "test: test/corrections.test.mjs";

test("AC-4: a Reviewer findings test: row needs an evidence statement", () => {
  const p = run(rf("off by one", "abc123", T));
  assert.equal(p.length, 1);
  assert.match(p[0], /^Reviewer findings row 1: .*failed before the fix.*argued from the diff/);
  assert.deepEqual(run(rf("x", "abc123, case A failed before the fix", T)), []);
  assert.deepEqual(run(rf("x", "abc123, ARGUED  FROM\tTHE DIFF", T)), []);
  assert.deepEqual(run(rf("x", "abc123", `${T} (case A failed before the fix)`)), []);
});

test("AC-4: a phrase only in the Finding cell does not count; column order is free", () => {
  assert.equal(run(rf("the test failed before the fix", "abc123", T)).length, 1);
  const head = "| # | Check | Finding | Fixed in / why not |";
  const body = `## Reviewer findings\n\n${head}\n|---|---|---|---|\n| 1 | ${T} | x | argued from the diff |\n`;
  assert.deepEqual(run(body), []);
  assert.equal(run(body.replace("argued from the diff", "abc")).length, 1);
  assert.equal(run(rf("x", "abc123, not failed before the fixes", T)).length, 1);
});

test("a phrase inside the cited file name does not count as evidence", () => {
  const files = ["test/failed before the fix.test.mjs"];
  const check = (c) => checkCorrections(parseCorrections(rf("x", "abc123", c)), files);
  assert.equal(check("test: test/failed before the fix.test.mjs").length, 1);
  assert.deepEqual(check("test: test/failed before the fix.test.mjs (case A failed before the fix)"), []);
  // Without a file list the first word is the path.
  assert.equal(checkCorrections(parseCorrections(rf("x", "abc123", "test: argued-from-the-diff.test.mjs")), null).length, 1);
});

test("AC-5: other kinds, Corrections rows and invalid paths keep their behavior", () => {
  assert.deepEqual(run(rf("x", "abc", "type: workflow/lib/corrections.mjs")), []);
  assert.deepEqual(run(rf("x", "abc", "none: docs only")), []);
  assert.deepEqual(run(good), []);
  assert.match(run(rf("x", "failed before the fix", "test: test/other.test.mjs"))[0], /not a file in the PR's diff/);
});

test("the draft CLI exits 1 for a Reviewer findings test: row without evidence", () => {
  const dir = path.join(process.cwd(), ".apm", "tmp", `corrections-ev-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    // A fixture repository whose diff against HEAD~1 holds the cited test file, so the path check passes first.
    const repo = path.join(dir, "repo");
    fs.mkdirSync(path.join(repo, "test"), { recursive: true });
    const git = (...a) => {
      const g = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
      assert.equal(g.status, 0, g.stderr);
    };
    git("init", "-q");
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    fs.writeFileSync(path.join(repo, T.replace("test: ", "")), "x");
    git("add", ".");
    git("commit", "-q", "-m", "change");
    const bin = path.resolve("bin/apm-flow.mjs");
    // The draft form looks up the branch's PR for verifier fails; the stub says the fixture branch has none.
    const stubs = path.join(dir, "bin");
    fs.mkdirSync(stubs);
    fs.writeFileSync(path.join(stubs, "gh"), "#!/usr/bin/env node\nconsole.error(\"no pull requests found for branch\");\nprocess.exitCode = 1;\n", { mode: 0o755 });
    const cli = (body) => {
      const f = path.join(dir, "b.md");
      fs.writeFileSync(f, body);
      return spawnSync(process.execPath, [bin, "corrections", "--body-file", f, "--base", "HEAD~1"],
        { cwd: repo, encoding: "utf8", env: { ...process.env, PATH: stubs + path.delimiter + process.env.PATH } });
    };
    const r = cli(rf("x", "abc", T));
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /Reviewer findings row 1: .*failed before the fix.*argued from the diff/);
    assert.doesNotMatch(r.stdout, /not a file in the PR's diff/);
    const ok = cli(rf("x", "abc, argued from the diff", T));
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("apm-flow corrections --body-file exits 1 with problems and 0 when valid", () => {
  const dir = path.join(process.cwd(), ".apm", "tmp", `corrections-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const bin = path.resolve("bin/apm-flow.mjs");
    const gh = path.join(dir, "gh");
    fs.writeFileSync(gh, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "pr" && args.includes("number")) {
  if (process.env.MODE === "pr") console.log('{"number":42}');
  else {
    console.error(process.env.MODE === "none" ? "no pull requests found for branch" : "network error");
    process.exitCode = 1;
  }
} else if (args[0] === "pr") {
  console.log(JSON.stringify({ body: process.env.BODY }));
} else if (args[1].includes("/files")) {
  console.log(JSON.stringify(process.env.FILES.split(",").map(filename => ({ filename }))));
} else {
  console.log(process.env.COMMENTS);
}
`, { mode: 0o755 });
    const fail = (login, run, items) => ({
      user: { login, type: "User" },
      body: "<!-- apm:report -->\n### Blocking\n" + items + "\n### Nits\n- typo\n```apm-report\n" +
        JSON.stringify({ v: 1, run, role: "verifier", status: "fail", issue: 1, pr: 42, head: "a".repeat(40), summary: "fail", next: "implementer", needs: null }) + "\n```",
    });
    const owner = repoSlug(process.cwd()).split("/")[0];
    const comments = [fail(owner, "first", "- one\n- two"), fail(owner, "second", ""), fail("stranger", "fake", "- extra")];
    const cli = (file, MODE = "none", remote = false) => spawnSync(process.execPath,
      [bin, "corrections", ...(remote ? ["42"] : ["--body-file", file, "--base", "HEAD"])],
      { encoding: "utf8", env: { ...process.env, PATH: path.resolve(dir) + path.delimiter + process.env.PATH, MODE, BODY: fs.readFileSync(file, "utf8"), FILES: FILES.join(","), COMMENTS: JSON.stringify(comments) } });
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
    for (const args of [["new", "test"], ["use", "test"]]) {
      const profile = spawnSync(process.execPath, [bin, "profile", ...args], { encoding: "utf8" });
      assert.equal(profile.status, 0, profile.stderr);
    }
    fs.writeFileSync(ok, "");
    const trusted = comments.splice(0, 2);
    const clean = cli(ok, "pr", true);
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.stdout.trim(), "ok");
    comments.unshift(...trusted);
    const row = good.split("\n").find(line => line.includes("verifier fail")).replace("test: test/corrections.test.mjs", "doctor: check");
    const header = good.slice(0, good.indexOf("| 1 |"));
    for (const count of [-1, 0, 1, 3, 4]) {
      fs.writeFileSync(ok, count < 0 ? "" : header + (row + "\n").repeat(count));
      const local = cli(ok, "pr");
      if (count < 0) assert.match(cli(ok, "error").stderr, /network error/);
      const remote = cli(ok, "pr", true);
      assert.equal(local.status, count < 3 ? 1 : 0, local.stderr);
      assert.equal(remote.status, local.status, remote.stderr);
      assert.equal(remote.stdout, local.stdout);
      if (count <= 0) assert.match(local.stdout, /no table.*2 verifier.*3 blocking/);
      else if (count === 1) assert.match(local.stdout, /1 verifier.*3.*first, second/);
      else assert.equal(local.stdout.trim(), "ok");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checkVerifierRows counts top-level blocking items only, not nested sub-bullets", () => {
  const cfg = { maintainers: ["boss"], identity: "app", appSlug: "apm-bot" };
  const body = "<!-- apm:report -->\n### Blocking\n1. first\n   - a\n   - b\n   - c\n2. second\n   - d\n   - e\n### Nits\n- typo\n```apm-report\n" +
    JSON.stringify({ v: 1, run: "r1", role: "verifier", status: "fail", issue: 1, pr: 1, head: "a".repeat(40), summary: "fail", next: "implementer", needs: null }) + "\n```";
  const comments = [{ body, at: "2026-12-02T00:00:00Z", login: "apm-bot[bot]", bot: true }];
  const rows = (n) => parseCorrections(good.slice(0, good.indexOf("| 1 |")) + "| 2 | verifier fail | x | abc | none: reason |\n".repeat(n));
  assert.deepEqual(checkVerifierRows(rows(2), comments, cfg), []);
  assert.match(checkVerifierRows(rows(1), comments, cfg)[0], /1 verifier row.*need 2/);
});

test("checkCorrections skips only the test-evidence check with { evidence: false }", () => {
  const tables = parseCorrections(rf("x", "abc", T));
  assert.equal(checkCorrections(tables, FILES).length, 1);
  assert.equal(checkCorrections(tables, FILES, [], { evidence: true }).length, 1);
  assert.deepEqual(checkCorrections(tables, FILES, [], { evidence: false }), []);
  // Other problems stay: a path outside the diff is still reported.
  assert.match(checkCorrections(parseCorrections(rf("x", "abc", "test: test/other.test.mjs")), FILES, [], { evidence: false })[0], /not a file in the PR's diff/);
});

test("the CLI skips the evidence check only for a control-arm issue, for <pr> and --body-file", async () => {
  const { rulesAssignment } = await import("../workflow/lib/handover-experiment.mjs");
  const dir = path.join(process.cwd(), ".apm", "tmp", `corrections-arm-${process.pid}`);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, "test"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  try {
    const sh = (...a) => {
      const g = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd: repo, encoding: "utf8" });
      assert.equal(g.status, 0, g.stderr);
    };
    // The slug comes from the origin URL, so a linked worktree of the repository has the same one.
    const slug = "acme/widgets";
    const issue = (arm) => Array.from({ length: 60 }, (_, i) => i + 1).find((i) => rulesAssignment(slug, i).arm === arm);
    const [control, treatment] = [issue("control"), issue("treatment")];
    sh("init", "-q");
    sh("remote", "add", "origin", "https://github.com/acme/widgets.git");
    fs.writeFileSync(path.join(repo, "a.txt"), "a");
    sh("add", ".");
    sh("commit", "-q", "-m", "base");
    fs.writeFileSync(path.join(repo, "test", "corrections.test.mjs"), "x");
    sh("add", ".");
    sh("commit", "-q", "-m", "change");
    const stubs = path.join(dir, "bin");
    fs.mkdirSync(stubs);
    const ghLog = path.join(dir, "gh.log");
    fs.writeFileSync(path.join(stubs, "gh"), `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghLog)}, args.join(" ") + "\\n");
if (args[0] === "pr" && args.includes("number")) { console.error("no pull requests found for branch"); process.exitCode = 1; }
else if (args[0] === "pr") console.log(JSON.stringify({ body: process.env.BODY, baseRefName: "main", headRefName: process.env.HEAD_REF }));
else if (args[1].includes("/files")) console.log(JSON.stringify([{ filename: "test/corrections.test.mjs" }]));
else console.log("[]");
`, { mode: 0o755 });
    const body = rf("x", "abc", T);
    const bodyFile = path.join(dir, "b.md");
    fs.writeFileSync(bodyFile, body);
    const env = { ...process.env, PATH: stubs + path.delimiter + process.env.PATH, BODY: body };
    const bin = path.resolve("bin/apm-flow.mjs");
    const viaFile = (n) => {
      sh("checkout", "-q", "-B", `agent/issue-${n}`);
      return spawnSync(process.execPath, [bin, "corrections", "--body-file", bodyFile, "--base", "HEAD~1"], { cwd: repo, encoding: "utf8", env });
    };
    const viaPr = (n) => spawnSync(process.execPath, [bin, "corrections", "7"], { cwd: repo, encoding: "utf8", env: { ...env, HEAD_REF: `agent/issue-${n}` } });
    const setKey = (on) => fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), `branchPrefix: agent/issue-\nhandoverRulesExperiment: ${on}\n`);
    // Key off: the check stays on for every issue and the PR view makes the same calls as before.
    setKey(false);
    for (const n of [control, treatment]) {
      const f = viaFile(n), p = viaPr(n);
      assert.equal(f.status, 1, f.stderr + f.stdout);
      assert.equal(p.status, 1, p.stderr + p.stdout);
    }
    // Key on: only the control arm skips the check; an unknown branch keeps it.
    setKey(true);
    assert.equal(viaFile(control).status, 0);
    assert.equal(viaPr(control).status, 0);
    assert.equal(viaFile(treatment).status, 1);
    assert.equal(viaPr(treatment).status, 1);
    assert.equal(viaFile(`${control}-x`).status, 1);
    assert.equal(spawnSync(process.execPath, [bin, "corrections", "7"], { cwd: repo, encoding: "utf8", env: { ...env, HEAD_REF: "feature/other" } }).status, 1);
    // The dashed branch name and a `Closes #n` line find the issue too.
    sh("checkout", "-q", "-B", `agent-issue-${control}`);
    assert.equal(spawnSync(process.execPath, [bin, "corrections", "--body-file", bodyFile, "--base", "HEAD~1"], { cwd: repo, encoding: "utf8", env }).status, 0);
    const closing = { ...env, BODY: `${body}\nCloses #${control}\n`, HEAD_REF: "feature/other" };
    assert.equal(spawnSync(process.execPath, [bin, "corrections", "7"], { cwd: repo, encoding: "utf8", env: closing }).status, 0);
    // A linked worktree of an older branch has no key in its own copy; the key of the primary checkout counts.
    const linked = path.join(dir, "linked");
    sh("checkout", "-q", "-B", "spare");
    sh("worktree", "add", "-q", "-B", `agent/issue-${control}`, linked, "HEAD");
    assert.equal(fs.existsSync(path.join(linked, ".github", "apm", "config.yml")), false);
    const fromLinked = spawnSync(process.execPath, [bin, "corrections", "--body-file", bodyFile, "--base", "HEAD~1"], { cwd: linked, encoding: "utf8", env });
    assert.equal(fromLinked.status, 0, fromLinked.stdout + fromLinked.stderr);
    // The PR view reads the head branch in its one call: no extra gh call for the experiment.
    const calls = fs.readFileSync(ghLog, "utf8").split("\n").filter((l) => l.startsWith("pr view 7"));
    assert.ok(calls.length > 0 && calls.every((l) => l === "pr view 7 --json body,baseRefName,headRefName"), calls.join("\n"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
