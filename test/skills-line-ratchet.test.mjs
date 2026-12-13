import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CLI_COMMANDS, lintAll, TOTAL_LINES_LIMIT } from "../workflow/lib/lint.mjs";
import * as skills from "../workflow/lib/skills.mjs";

const body = (name, lines) => `---\nname: ${name}\ndescription: Does a thing when asked.\n---\n${"a line\n".repeat(lines)}`;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ratchet-"));
  fs.mkdirSync(path.join(root, "skills", "one"), { recursive: true });
  fs.mkdirSync(path.join(root, "agents"));
  fs.writeFileSync(path.join(root, "skills", "one", "SKILL.md"), body("one", 10));
  fs.writeFileSync(path.join(root, "agents", "two.md"), body("two", 10));
  return { skillsDir: path.join(root, "skills"), agentsDir: path.join(root, "agents") };
}

test("skills line ratchet: a total over the pinned limit fails lint, at the limit passes", () => {
  const { skillsDir, agentsDir } = fixture();
  const total = 2 * (4 + 10 + 1); // frontmatter 4 lines + body + the trailing empty split element
  assert.deepEqual(lintAll(skillsDir, agentsDir, CLI_COMMANDS, total), []);
  const problems = lintAll(skillsDir, agentsDir, CLI_COMMANDS, total - 1);
  assert.equal(problems.length, 1);
  assert.match(problems[0], new RegExp(`total ${total} lines; the pinned limit is ${total - 1}`));
});

test("skills line ratchet: the shipped skills and agents sit within the pin", () => {
  assert.deepEqual(lintAll(skills.SKILLS_SRC, skills.AGENTS_SRC, CLI_COMMANDS), []);
  assert.ok(TOTAL_LINES_LIMIT > 0);
});
