import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { skillCandidates, findSkillScript, repoRelative, MISSING_MESSAGE } from "../scripts/motion-check.mjs";

test("repoRelative: the root as a path and as a file URL, and the home folder, never appear (#2190)", () => {
  const text = "page file:///r/w/.apm/tmp/x.html\nsheet /r/w/.apm/tmp/motion/a.png\nreport /r/w/.apm/tmp/motion/report.json\nskill /h/.agents/skills/s\nroot /r/w";
  const out = repoRelative(text, "/r/w", "/h");
  assert.equal(out, "page .apm/tmp/x.html\nsheet .apm/tmp/motion/a.png\nreport .apm/tmp/motion/report.json\nskill ~/.agents/skills/s\nroot .");
  assert.ok(!out.includes("/r/w") && !out.includes("/h/"));
});

const home = "/h";
const script = (dir) => path.join(dir, "scripts", "motion_check.mjs");

test("candidates: env override first, then agents, claude, codex", () => {
  assert.deepEqual(skillCandidates({ env: { OIL_MOTION_EFFECT: "/x" }, home }), [
    "/x",
    "/h/.agents/skills/oil-motion-effect",
    "/h/.claude/skills/oil-motion-effect",
    "/h/.codex/skills/oil-motion-effect",
  ]);
  assert.equal(skillCandidates({ env: {}, home })[0], "/h/.agents/skills/oil-motion-effect");
});

test("lookup returns the first candidate that has the script", () => {
  const have = new Set([script("/h/.claude/skills/oil-motion-effect"), script("/h/.codex/skills/oil-motion-effect")]);
  const exists = (f) => have.has(f);
  assert.equal(findSkillScript({ env: {}, home, exists }), script("/h/.claude/skills/oil-motion-effect"));
  have.add(script("/x"));
  assert.equal(findSkillScript({ env: { OIL_MOTION_EFFECT: "/x" }, home, exists }), script("/x"));
});

test("lookup returns null and the message is one line when the skill is missing", () => {
  assert.equal(findSkillScript({ env: {}, home, exists: () => false }), null);
  assert.ok(!MISSING_MESSAGE.includes("\n"));
  assert.ok(!MISSING_MESSAGE.includes(home));
});
