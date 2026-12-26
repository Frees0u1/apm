// Each worked case in skills/apm-request/references/examples.md runs against the real request functions with a fake gh.
// The draft lives in examples.md, the scenario and the expected outcome in the fixture. No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { markerOf } from "../shared/intake.mjs";
import { CLI_COMMANDS, lintText } from "../workflow/lib/lint.mjs";
import { PROVIDER_IDS } from "../workflow/lib/providers/index.mjs";
import { parseConfig } from "../workflow/lib/config.mjs";
import { checkRequest, fileRequest, formatCheck, formatFile, verifyRequest } from "../workflow/lib/request.mjs";
import * as skills from "../workflow/lib/skills.mjs";

const SKILL_DIR = path.join(skills.SKILLS_SRC, "apm-request");
const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/request-examples/cases.json", import.meta.url), "utf8"));
const config = fixture.config;
const REPO = "acme/app";

// The first json block of each "## Case: <id>" section of examples.md.
function drafts() {
  const text = fs.readFileSync(path.join(SKILL_DIR, "references", "examples.md"), "utf8");
  const out = {};
  for (const section of text.split(/^## Case: /m).slice(1)) {
    const id = section.split("\n", 1)[0].trim();
    const m = /```json\n([\s\S]*?)\n```/.exec(section);
    if (m) out[id] = JSON.parse(m[1]);
  }
  return out;
}
const DRAFTS = drafts();
const EXAMPLES_MD = fs.readFileSync(path.join(SKILL_DIR, "references", "examples.md"), "utf8");

// A fake gh over an in-memory repository. failCreate stores the issue and then throws, as a timeout does.
function fakeRepo({ failCreate = false, dropType = false, failReadback = false } = {}) {
  let readbackFailed = !failReadback;
  const issues = [];
  const calls = [];
  const gh = (args, input) => {
    calls.push({ args, input });
    if (args[0] === "api" && args[1] === "user") return "maintainer";
    if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
      const p = JSON.parse(input);
      const n = 100 + issues.length;
      issues.push({ number: n, html_url: `https://github.com/${REPO}/issues/${n}`, title: p.title, body: p.body, labels: p.labels, type: dropType ? null : (p.type ?? null) });
      if (failCreate) throw new Error("gh api failed (exit unknown): timeout");
      return JSON.stringify({ number: n, html_url: `https://github.com/${REPO}/issues/${n}` });
    }
    if (args[1] === "graphql") {
      if (!readbackFailed) {
        readbackFailed = true;
        throw new Error("gh api failed (exit unknown): timeout");
      }
      const n = Number(args.find((x) => x.startsWith("number=")).slice(7));
      const i = issues.find((x) => x.number === n);
      return JSON.stringify({ data: { repository: { issue: { number: i.number, url: i.html_url, title: i.title, state: "OPEN", body: i.body, issueType: i.type ? { name: i.type } : null, labels: { nodes: i.labels.map((name) => ({ name })) }, milestone: null, parent: null, projectItems: { nodes: [] } } } } });
    }
    if (args[0] === "api" && String(args[1]).includes("/issues?")) return JSON.stringify([issues]);
    throw new Error(`unexpected gh call: ${args.join(" ")}`);
  };
  return { gh, issues, writes: () => calls.filter((c) => c.input !== undefined).length };
}

test("examples.md and the fixture list the same cases", () => {
  assert.deepEqual(Object.keys(DRAFTS).sort(), Object.keys(fixture.cases).sort());
  assert.equal(Object.keys(DRAFTS).length, 8);
});

for (const [id, c] of Object.entries(fixture.cases)) {
  test(`example ${id}: the draft passes request check with the stated normalization`, () => {
    const r = checkRequest(DRAFTS[id], config);
    assert.equal(r.ok, c.check.ok, r.errors.join("; "));
    assert.equal(r.normalized.state, c.check.state);
    assert.deepEqual(r.normalized.labels, c.check.labels);
    assert.match(formatCheck(r), /^ok \(/);
    if (c.check.itemModes) assert.deepEqual(r.normalized.items.map((i) => i.mode), c.check.itemModes);
    if (c.check.output) {
      assert.equal(formatCheck(r), c.check.output);
      assert.ok(EXAMPLES_MD.includes(c.check.output), "examples.md states the exact check output");
    }
  });
}

for (const id of ["feature", "bug", "task"]) {
  test(`example ${id}: request file creates one issue and reads it back with no difference`, () => {
    const exp = fixture.cases[id].file;
    const repo = fakeRepo();
    const r = fileRequest(DRAFTS[id], { gh: repo.gh, config, repo: REPO, requestId: `example-${id}` });
    assert.equal(r.ok, exp.ok);
    assert.equal(r.created, exp.created);
    assert.deepEqual(r.differences, []);
    assert.equal(repo.issues.length, 1);
    assert.deepEqual(repo.issues[0].labels, exp.createLabels);
    assert.equal(repo.issues[0].type, DRAFTS[id].type);
    assert.equal(markerOf(repo.issues[0].body), `example-${id}`);
  });
}

test("example draft-only: the draft validates, and the example says to show it and not file", () => {
  const section = EXAMPLES_MD.split(/^## Case: /m).find((s) => s.startsWith("draft-only"));
  assert.equal(checkRequest(DRAFTS["draft-only"], config).ok, true);
  assert.equal(fixture.cases["draft-only"].file, null);
  assert.match(section, /Do not run `apm-flow request file`/);
});

test("example duplicate: the stated search finds the open issue, so the answer is its URL and no filing", () => {
  const dup = fixture.cases.duplicate;
  const [hit] = dup.existing;
  // A fake gh answers the search of step 3 from the fixture.
  const searched = [];
  const gh = (args) => {
    searched.push(args.join(" "));
    const words = args[args.indexOf("--search") + 1].toLowerCase().split(" ");
    return JSON.stringify(dup.existing.filter((i) => words.every((w) => i.title.toLowerCase().includes(w))));
  };
  const found = JSON.parse(gh(["issue", "list", "--state", "all", "--search", dup.search, "--json", "number,title,state,url"]));
  assert.deepEqual(found.map((i) => i.number), [hit.number]);
  assert.equal(hit.state, "open");
  assert.equal(hit.title, DRAFTS.duplicate.title.replace(/^\[agent\] /, ""));
  assert.ok(EXAMPLES_MD.includes(`gh issue list --state all --search "${dup.search}"`), "examples.md states the search");
  assert.ok(EXAMPLES_MD.includes(`#${hit.number} ${hit.title}`), "examples.md states the hit");
  assert.ok(EXAMPLES_MD.includes(hit.url), "examples.md gives the URL");
  assert.equal(dup.file, null);
});

test("example missing-type: a response with no native type is a difference with a recovery command, not success", () => {
  const exp = fixture.cases["missing-type"].file;
  const repo = fakeRepo({ dropType: exp.dropType });
  const r = fileRequest(DRAFTS["missing-type"], { gh: repo.gh, config, repo: REPO, requestId: "example-missing" });
  assert.equal(r.ok, exp.ok);
  assert.equal(r.observed.type, null);
  assert.deepEqual(r.differences.map((d) => d.field), exp.differences);
  assert.deepEqual(r.recovery, exp.recovery);
  assert.match(formatFile(r), /observed: type=none/);
  assert.match(formatFile(r), /type: requested "Feature", observed none/);
});

test("example uncertain-write: the retry with the printed request id finds the issue and creates no second one", () => {
  const exp = fixture.cases["uncertain-write"].file;
  const repo = fakeRepo({ failCreate: exp.failCreate });
  const first = fileRequest(DRAFTS["uncertain-write"], { gh: repo.gh, config, repo: REPO, requestId: exp.requestId });
  assert.equal(first.ok, false);
  assert.equal(first.uncertain, true);
  assert.match(formatFile(first), new RegExp(`request id ${exp.requestId}`));
  assert.match(formatFile(first), new RegExp(`retry: run the same command again with --request-id ${exp.requestId}`));
  const second = fileRequest(DRAFTS["uncertain-write"], { gh: repo.gh, config, repo: REPO, requestId: exp.requestId });
  assert.equal(second.ok, true);
  assert.equal(second.recovered, true);
  assert.equal(repo.writes(), 1);
  assert.equal(repo.issues.length, 1);
  assert.match(formatFile(second), /found by marker/);
});

test("a failed readback prints a retry line with a request verify command, and that command reads the issue back", () => {
  const repo = fakeRepo({ failReadback: true });
  const draft = DRAFTS.feature;
  const r = fileRequest(draft, { gh: repo.gh, config, repo: REPO, requestId: "example-readback" });
  assert.equal(r.ok, false);
  assert.equal(r.stage, "readback");
  assert.equal(r.created, true);
  assert.equal(repo.issues.length, 1);
  const out = formatFile(r);
  assert.match(out, /^#100: created \(request id example-readback\)/);
  assert.match(out, /error: readback failed:/);
  assert.match(out, /retry: apm-flow request verify 100 --type Feature --state Triage --priority Priority:P2$/m);
  // The printed command is a read: run it through verifyRequest with the same values. It finds the issue and no difference.
  const v = verifyRequest(100, { type: "Feature", state: "Triage", priority: "Priority:P2" }, { gh: repo.gh, config, repo: REPO });
  assert.equal(v.ok, true);
  assert.equal(repo.writes(), 1);
});

test("skill passes the skill linter", () => {
  const text = fs.readFileSync(path.join(SKILL_DIR, "SKILL.md"), "utf8");
  const exists = (rel) => fs.existsSync(path.resolve(SKILL_DIR, rel));
  assert.deepEqual(lintText(text, { kind: "skill", dirName: "apm-request", exists, commands: CLI_COMMANDS }), []);
});

test("skills.install places SKILL.md and references/examples.md for every supported provider", () => {
  const template = fs.readFileSync(path.join(skills.PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  const cfg = parseConfig(template.replace("[octocat]", "[alice]")).config;
  assert.ok(PROVIDER_IDS.length > 0);
  for (const provider of PROVIDER_IDS) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-request-skill-"));
    try {
      const entries = skills.install(cfg, provider, "project", root);
      const entry = entries.find((e) => e.endsWith(path.join("apm-request", "SKILL.md")));
      assert.ok(entry, `${provider}: apm-request SKILL.md installed`);
      assert.ok(fs.existsSync(path.join(path.dirname(entry), "references", "examples.md")), `${provider}: references/examples.md installed`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
