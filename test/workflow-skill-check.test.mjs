import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { skillCheck, skillDirs, skillHints, skillsOf } from "../workflow/lib/skill-check.mjs";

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

test("skillCheck: the file-name tag wins over submit.language; the document kinds are recognised", () => {
  assert.deepEqual(check({ files: ["README.zh-CN.md"] }).required, ["zh-writer"]);
  assert.deepEqual(check({ files: ["README.md", "CONTRIBUTING.md", "skills/x/SKILL.md", "agents/v.md", "workflow/spec/a.md"] }).required, ["asd-ste100"]);
  assert.deepEqual(check({ files: ["server/docs.ts", "client/README.tsx"] }).required, []);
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
