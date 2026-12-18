import assert from "node:assert/strict";
import test from "node:test";
import { skillCheck } from "../workflow/lib/skill-check.mjs";

const config = { docSkills: { en: "asd-ste100", "zh-CN": "zh-writer" }, designSkills: { primary: "oil-ui", secondary: [] }, intake: { language: "en" } };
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

test("skillCheck: the file-name tag wins over intake.language; the document kinds are recognised", () => {
  assert.deepEqual(check({ files: ["README.zh-CN.md"] }).required, ["zh-writer"]);
  assert.deepEqual(check({ files: ["README.md", "CONTRIBUTING.md", "skills/x/SKILL.md", "agents/v.md", "workflow/spec/a.md"] }).required, ["asd-ste100"]);
  assert.deepEqual(check({ files: ["server/docs.ts", "client/README.tsx"] }).required, []);
});

test("skillCheck: an unknown record (null) is neither loaded nor missing", () => {
  const r = check({ skills: null });
  assert.deepEqual([r.loaded, r.missing], [[], []]);
  assert.match(r.reasons["asd-ste100"], /no record/);
});
