import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { skillCandidates, findSkillScript, MISSING_MESSAGE } from "../scripts/motion-check.mjs";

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
