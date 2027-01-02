import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { DEFAULT_DOC_PATHS, isRepositoryDocument, skillCheck, skillDirs, skillHints, skillsOf, skillsReport } from "../workflow/lib/skill-check.mjs";

const config = { docSkills: { en: "asd-ste100", "zh-CN": "zh-writer" }, designSkills: { primary: "oil-ui", secondary: [] }, submit: { language: "en" } };
const check = (o) => skillCheck({ config, files: ["docs/workflow.md"], skills: [], installed: () => true, ...o });

test("skillCheck: a document change without the loaded skill is missing, with a reason", () => {
  const r = check({});
  assert.deepEqual([r.required, r.loaded, r.missing], [["asd-ste100"], [], ["asd-ste100"]]);
  assert.match(r.reasons["asd-ste100"], /docs\/workflow\.md/);
});

test("skillCheck: a loaded skill is not missing (names or records)", () => {
  assert.deepEqual(check({ skills: ["asd-ste100"] }).missing, []);
  const r = check({ skills: [{ name: "asd-ste100", via: "skill-tool" }] });
  assert.deepEqual([r.loaded, r.missing], [["asd-ste100"], []]);
});

test("skillCheck: a skill that is not installed is never missing; an unknown install state still is", () => {
  const r = check({ installed: () => false });
  assert.deepEqual([r.required, r.missing], [["asd-ste100"], []]);
  assert.match(r.reasons["asd-ste100"], /not installed/);
  assert.deepEqual(check({ installed: () => null }).missing, ["asd-ste100"]);
});

test("skillCheck: nothing is required for no document change or a language with no skill", () => {
  assert.deepEqual(check({ files: ["src/a.mjs", "test/a.test.mjs"] }).required, []);
  assert.deepEqual(check({ config: { ...config, docSkills: { de: "de-writer" } } }).required, []);
  assert.deepEqual(check({ config: { ...config, docSkills: {} } }).missing, []);
});

test("skillCheck: design work requires the design primary", () => {
  const r = check({ files: [], design: true });
  assert.deepEqual([r.required, r.missing], [["oil-ui"], ["oil-ui"]]);
  assert.deepEqual(check({ files: [], design: true, skills: ["oil-ui"] }).missing, []);
  assert.deepEqual(check({ files: [], design: false }).required, []);
});

test("skillCheck: an untagged document uses submit.language, and en when it is not set", () => {
  assert.deepEqual(check({ config: { ...config, submit: { language: "zh-CN" } } }).required, ["zh-writer"]);
  assert.deepEqual(check({ config: { ...config, submit: undefined } }).required, ["asd-ste100"]);
  assert.deepEqual(check({ config: { ...config, submit: { language: "zh-CN" } }, files: ["README.md", "README.zh-CN.md"] }).required, ["zh-writer"]);
});

test("skillCheck: the file-name tag wins over submit.language; default docPaths match common docs", () => {
  assert.deepEqual(check({ files: ["README.zh-CN.md"] }).required, ["zh-writer"]);
  assert.deepEqual(check({ files: ["docs/a.md", "docs/.vitepress/config.md", "README.md", "CONTRIBUTING.md", "CONTRIBUTING.txt"] }).required, ["asd-ste100"]);
  assert.deepEqual(check({ files: ["server/docs.ts", "client/README.tsx", "skills/x/SKILL.md", "agents/v.md", "workflow/spec/a.md", "readme.md", "contributing.md"] }).required, []);
  assert.equal(isRepositoryDocument("docs/guide.md"), true);
  assert.equal(isRepositoryDocument("docs/.vitepress/config.md"), true);
  assert.equal(isRepositoryDocument("README.md"), true);
  assert.equal(isRepositoryDocument("readme.md"), false);
  assert.equal(isRepositoryDocument("CONTRIBUTING.md"), true);
  assert.equal(isRepositoryDocument("contributing.md"), false);
  assert.equal(isRepositoryDocument("skills/x/SKILL.md"), false);
});

test("skillCheck, skillsOf and skillsReport use effective docPaths (AC-2)", () => {
  const custom = { ...config, branchPrefix: "agent/issue-", docPaths: ["handbook/**"] };
  // Custom list matches handbook/guide.zh-CN.md (selecting zh-writer) and excludes docs/guide.md.
  assert.deepEqual(check({ config: custom, files: ["handbook/guide.zh-CN.md"] }).required, ["zh-writer"]);
  assert.deepEqual(check({ config: custom, files: ["docs/guide.md"] }).required, []);
  const ofCustom = skillsOf({ config: custom, files: ["handbook/guide.zh-CN.md", "docs/guide.md"], runs: [{ run: "r1", provider: "claude", skills: { skills: [] } }] });
  assert.deepEqual([ofCustom.required, ofCustom.missing], [["zh-writer"], ["zh-writer"]]);
  const gh = {
    json: (...args) => (args[0] === "pr" ? { headRefName: "agent/issue-7" } : { labels: [] }),
    list: () => [{ filename: "handbook/guide.zh-CN.md" }, { filename: "docs/guide.md" }],
  };
  const report = JSON.parse(skillsReport({ config: custom, gh, pr: "9", json: true, runsOf: () => [{ role: "implementer", ref: { issue: 7 }, run: "r1", provider: "claude", skills: { skills: [] } }] }));
  assert.deepEqual([report.required, report.missing], [["zh-writer"], ["zh-writer"]]);
  // Empty docPaths selects no repository documents.
  assert.deepEqual(check({ config: { ...config, docPaths: [] }, files: ["docs/guide.md", "README.md"] }).required, []);
});

test("APM config docPaths preserves all six former path rules (AC-4)", () => {
  const repoYaml = fs.readFileSync(path.join(KIT_ROOT, "..", ".github", "apm", "config.yml"), "utf8");
  const apmDocPaths = parseConfig(repoYaml).config.docPaths;
  assert.equal(apmDocPaths.length, 6);
  const former = [/^docs\//, /^workflow\/spec\//, /^README[^/]*$/i, /^CONTRIBUTING[^/]*\.md$/i, /^skills\/[^/]+\/SKILL\.md$/, /^agents\/[^/]+\.md$/];
  const samples = [
    // Rule 1: docs/**
    "docs/guide.md", "docs/sub/deep/guide.zh-CN.md", "docs/.vitepress/config.md", "docs/.x.md", "docs/notes.txt", "DOCS/guide.md", "my-docs/guide.md", "sub/docs/guide.md", "server/docs.ts",
    // Rule 2: workflow/spec/**
    "workflow/spec/config.md", "workflow/spec/nested/a.md", "workflow/spec/.x.md", "WORKFLOW/spec/config.md", "workflow/spec.md", "other/workflow/spec/a.md",
    // Rule 3: README* (case-insensitive, root only)
    "README", "README.md", "README.zh-CN.md", "README.txt", "readme.md", "ReadMe.MD", "client/README.tsx", "sub/README.md", "MY_README.md",
    // Rule 4: CONTRIBUTING*.md (case-insensitive, root only, .md extension)
    "CONTRIBUTING.md", "CONTRIBUTING.zh-CN.md", "contributing.md", "Contributing.MD", "CONTRIBUTING-guide.md", "CONTRIBUTING.txt", "CONTRIBUTING", "sub/CONTRIBUTING.md",
    // Rule 5: skills/*/SKILL.md (exact depth and case)
    "skills/apm-work-issue/SKILL.md", "skills/x/SKILL.md", "skills/SKILL.md", "skills/a/b/SKILL.md", "skills/x/skill.md", "skills/x/references/a.md", "other/skills/x/SKILL.md",
    // Rule 6: agents/*.md (exact depth, case and .md extension)
    "agents/apm-verifier.md", "agents/v.md", "agents/sub/v.md", "agents/v.txt", "agents/v.MD", "AGENTS/v.md", "other/agents/v.md",
  ];
  for (const file of samples) {
    const expected = former.some((re) => re.test(file));
    const actual = isRepositoryDocument(file, apmDocPaths);
    assert.equal(actual, expected, `${file}: expected ${expected}, got ${actual}`);
  }
});

test("skillCheck: an unknown record (null) is neither loaded nor missing", () => {
  const r = check({ skills: null });
  assert.deepEqual([r.loaded, r.missing], [[], []]);
  assert.match(r.reasons["asd-ste100"], /no record/);
});

test("skillsOf: no implementer run is no record, not missing; a truncated record leaves unlisted skills out of missing", () => {
  const files = ["docs/workflow.md"];
  const none = skillsOf({ config, files, runs: [] });
  assert.deepEqual([none.required, none.loaded, none.missing], [["asd-ste100"], [], []]);
  assert.match(none.reasons["asd-ste100"], /no record/);
  const full = skillsOf({ config, files, runs: [{ run: "r1", provider: "claude", skills: { skills: [] } }] });
  assert.deepEqual(full.missing, ["asd-ste100"]);
  const cut = skillsOf({ config, files, runs: [{ run: "r1", provider: "claude", skills: { skills: [], truncated: true } }] });
  assert.deepEqual(cut.missing, []);
  assert.match(cut.reasons["asd-ste100"], /truncated/);
  const loaded = skillsOf({ config, files, runs: [{ run: "r1", provider: "claude", skills: { skills: [{ name: "asd-ste100" }], truncated: true } }] });
  assert.deepEqual(loaded.loaded, ["asd-ste100"]);
  const unknown = skillsOf({ config, files, runs: [{ run: "r1", provider: "opencode", skills: null }] });
  assert.deepEqual([unknown.loaded, unknown.missing], [[], []]);
  assert.match(unknown.reasons["asd-ste100"], /no record/);
});

test("skillHints: a plugin skill (unknown install state) is named; a skill known to be missing is not", () => {
  const cfg = { ...config, root: "/nonexistent-root-1027", designSkills: { primary: "figma:figma-use", secondary: [] }, docSkills: { en: "zz-missing-1027" } };
  const h = skillHints({ config: cfg, provider: "claude", design: true });
  assert.equal(h.design, "figma:figma-use");
  assert.deepEqual(h.docs, {});
  assert.deepEqual(h.docPaths, DEFAULT_DOC_PATHS);
  const empty = skillHints({ config: { ...cfg, docSkills: { en: "figma:en-writer" }, docPaths: [] }, provider: "claude", design: false });
  assert.deepEqual(empty.docs, {});
  assert.deepEqual(empty.docPaths, []);
});

test("self-review requires the selected name even when the default was loaded", () => {
  const input = { config: { ...config, selfReview: { enabled: true, skill: "team-review" } }, files: ["src/a.mjs"] };
  assert.deepEqual(check({ ...input, skills: ["ponytail-review"] }).missing, ["team-review"]);
  assert.deepEqual(check({ ...input, skills: ["team-review"] }).loaded, ["team-review"]);
});

test("skillCheck: selfReview.enabled requires ponytail-review when true and omits it when false", () => {
  const on = check({ config: { ...config, selfReview: { enabled: true } }, files: ["src/a.mjs"], skills: [] });
  assert.deepEqual([on.required, on.loaded, on.missing], [["ponytail-review"], [], ["ponytail-review"]]);
  const loaded = check({ config: { ...config, selfReview: { enabled: true } }, files: ["src/a.mjs"], skills: ["ponytail-review"] });
  assert.deepEqual([loaded.required, loaded.loaded, loaded.missing], [["ponytail-review"], ["ponytail-review"], []]);
  const off = check({ config: { ...config, selfReview: { enabled: false } }, files: ["src/a.mjs"], skills: [] });
  assert.deepEqual([off.required, off.loaded, off.missing], [[], [], []]);
});

test("skillDirs: expands leading tilde in configured skillsDir.user (#1353)", () => {
  const home = process.env.HOME || os.homedir();
  const cfg = { providers: { agy: { skillsDir: { user: "~/.gemini/config/skills", project: ".agents/skills" } } } };
  const dirs = skillDirs(cfg, "agy:gemini", "/repo");
  assert.ok(dirs.includes(path.join(home, ".gemini/config/skills")));
  assert.ok(!dirs.some((d) => d.startsWith("~")));
});
