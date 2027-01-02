import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CLI_COMMANDS, lintAll, lintText, TOTAL_LINES_LIMIT } from "../workflow/lib/lint.mjs";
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

test("skill references: linted for links and commands, with no frontmatter check, no line limit and no share of the pin", () => {
  const { skillsDir, agentsDir } = fixture();
  const refs = path.join(skillsDir, "one", "references");
  fs.mkdirSync(refs);
  fs.writeFileSync(path.join(refs, "r.md"), `# Ref\n${"a line\n".repeat(600)}See [gone](missing.md) and \`apm-flow nope\`.\n`);
  const problems = lintAll(skillsDir, agentsDir, CLI_COMMANDS);
  assert.ok(problems.some((p) => /references\/r\.md: broken link: missing\.md/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /references\/r\.md: mentions unknown command: apm-flow nope/.test(p)));
  assert.ok(!problems.some((p) => /frontmatter|lines; keep it under|total/.test(p)));
  fs.writeFileSync(path.join(refs, "r.md"), "# Ref\n");
  assert.deepEqual(lintAll(skillsDir, agentsDir, CLI_COMMANDS, 30), []);
});

test("skill references: a reference of apm-work-issue may not set Blocked", () => {
  const opts = { kind: "reference", dirName: "apm-work-issue", commands: CLI_COMMANDS };
  assert.deepEqual(lintText("Run `apm-flow issue-state 5 Working`.\n", opts), []);
  const problems = lintText("Run `apm-flow issue-state 5 Blocked`.\n", opts);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /sets Blocked itself/);
});

test("apm-supervisor lint: rejects double-quoted supervisor say values and accepts single-quoted values (#2432)", () => {
  const skillHdr = "---\nname: apm-supervisor\ndescription: Watches one repository.\n---\n";
  const cases = [
    { kind: "skill", prefix: skillHdr },
    { kind: "reference", prefix: "" },
  ];
  for (const { kind, prefix } of cases) {
    const opts = { kind, dirName: "apm-supervisor", commands: CLI_COMMANDS };
    assert.deepEqual(
      lintText(`${prefix}apm-flow supervisor say --now 'PR #2320 ($(...) and \`cmd\`)' --stuck 'none' --needs 'none'\n`, opts),
      [],
      `${kind}: single-quoted passes`,
    );
    for (const bad of [
      `apm-flow supervisor say --now "running" --stuck 'none' --needs 'none'`,
      `apm-flow supervisor say --now 'running' --stuck "blocked" --needs 'none'`,
      `apm-flow supervisor say --now 'running' --stuck 'none' --needs "approve PR #1"`,
      `apm-flow supervisor say --now="running"`,
    ]) {
      const problems = lintText(`${prefix}${bad}\n`, opts);
      assert.equal(problems.length, 1, `${kind}: ${bad}`);
      assert.match(problems[0], /double-quoted --now, --stuck or --needs value/);
    }
  }
});

test("kit citations: a kit file is cited as <kit>/<path>, and <kit> is explained in the same file (#2840)", () => {
  const opts = { kind: "reference", dirName: "x", commands: CLI_COMMANDS };
  const ok = "See `<kit>/workflow/spec/report.md`. `<kit>` is the package root of the installed kit: `apm-flow version --root` prints it.\n";
  assert.deepEqual(lintText(ok, opts), []);
  // Prefixes that only look like a kit path: an escaping `../` path and a shell variable fail like a bare path.
  for (const bare of ["See `workflow/spec/report.md`.", "See workflow/lib/core-contracts.mjs.", "Read (`workflow/spec/merge.md`, section 2).", "See `../../workflow/spec/merge.md`.", "See $KIT/workflow/spec/x.md.", "See `./workflow/lib/a.mjs`."]) {
    const problems = lintText(`${bare}\n`, opts);
    assert.equal(problems.length, 1, bare);
    assert.match(problems[0], /cites a kit file as a worktree path/);
  }
  assert.match(lintText("See `<kit>/workflow/spec/report.md`.\n", opts).join("\n"), /without saying where it is/);
  // The command named in an unrelated sentence does not say what <kit> is.
  assert.match(lintText("See `<kit>/workflow/spec/report.md`. Run `apm-flow version --root` for the path.\n", opts).join("\n"), /without saying where it is/);
  // Agents and skills get the same check; a repository path that only looks alike (docs/workflow/...) is no kit citation.
  assert.deepEqual(lintText("---\nname: x\ndescription: Does a thing when asked.\n---\nSee `docs/workflow/spec/a.md`.\n", { kind: "agent", dirName: "x", commands: CLI_COMMANDS }), []);
  assert.equal(lintText("---\nname: x\ndescription: Does a thing when asked.\n---\nSee `workflow/spec/a.md`.\n", { kind: "agent", dirName: "x", commands: CLI_COMMANDS }).length, 1);
});

test("installed links: a link that leaves the installed unit fails even when its target exists (#2840)", () => {
  const { skillsDir, agentsDir } = fixture();
  fs.mkdirSync(path.join(skillsDir, "two"));
  fs.writeFileSync(path.join(skillsDir, "two", "SKILL.md"), body("two", 1));
  fs.writeFileSync(path.join(skillsDir, "one", "local.md"), "# local\n");
  const refs = path.join(skillsDir, "one", "references");
  fs.mkdirSync(refs);
  fs.writeFileSync(path.join(refs, "up.md"), "[own skill](../SKILL.md) [local](../local.md) [site](https://example.com/a) [top](#top)\n");
  assert.deepEqual(lintAll(skillsDir, agentsDir, CLI_COMMANDS, 100), []);
  fs.writeFileSync(path.join(refs, "up.md"), "[sibling](../../two/SKILL.md) [agent](../../../agents/two.md)\n\n[def]: ../../two/SKILL.md\n  [indented]: ../../../agents/two.md\n[ok]: ../local.md\n");
  const problems = lintAll(skillsDir, agentsDir, CLI_COMMANDS, 100);
  assert.equal(problems.filter((p) => /references\/up\.md: link leaves the installed skill folder/.test(p)).length, 4, problems.join("\n"));
  // A skill entry and an agent file are units too; the agent owns no sibling path, not even an existing one.
  fs.writeFileSync(path.join(refs, "up.md"), "# ok\n");
  fs.writeFileSync(path.join(skillsDir, "one", "SKILL.md"), `${body("one", 1)}[other](../two/SKILL.md)\n`);
  fs.writeFileSync(path.join(agentsDir, "two.md"), `${body("two", 1)}[skill](../skills/one/SKILL.md)\n`);
  const more = lintAll(skillsDir, agentsDir, CLI_COMMANDS, 100);
  assert.ok(more.some((p) => /skills\/one\/SKILL\.md: link leaves/.test(p)), more.join("\n"));
  assert.ok(more.some((p) => /agents\/two\.md: link leaves/.test(p)), more.join("\n"));
});
