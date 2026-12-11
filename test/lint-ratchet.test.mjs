// The repository's own lint rules (eslint/rules/) and the ratchet on eslint-disable directives.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const eslint = new ESLint({ cwd: root });

// Spelled in two parts so this file holds no directive of its own.
const DISABLE = "eslint" + "-disable";

async function messages(code, ruleId, filePath = "workflow/lib/x.mjs") {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, filePath) });
  return result.messages.filter((m) => m.ruleId === ruleId);
}

test("no-issue-refs reports an issue number in a line comment and in a block comment", async () => {
  const line = await messages("// fixed in #123\nexport const a = 1;\n", "apm/no-issue-refs");
  assert.equal(line.length, 1);
  assert.match(line[0].message, /commit message and the PR/);
  assert.deepEqual([line[0].line, line[0].column], [1, 13]);

  const block = await messages("/* see\n   #45 and #6 */\nexport const a = 1;\n", "apm/no-issue-refs");
  assert.deepEqual(
    block.map((m) => [m.line, m.column]),
    [
      [2, 4],
      [2, 12],
    ],
  );
});

test("no-issue-refs ignores backticked examples, clean comments and a shebang", async () => {
  const code = [
    "#!/usr/bin/env node",
    "// Tracking issues list children as `- [ ] #12`; tick the closed ones.",
    "/* a `span that runs",
    "   over lines #7` is an example */",
    "// A plain comment with no reference.",
    'export const title = "#123 in a string is not a comment";',
    "",
  ].join("\n");
  assert.deepEqual(await messages(code, "apm/no-issue-refs"), []);
});

test("no-issue-refs applies to the cleaned directories only", async () => {
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "bin/x.mjs")).length, 1);
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "scripts/x.mjs")).length, 1);
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "server/x.ts")).length, 0);
});

test("disable-needs-reason reports a directive without a reason", async () => {
  for (const form of ["", "-line", "-next-line"]) {
    const found = await messages(`// ${DISABLE}${form} no-undef\nexport const a = b;\n`, "apm/disable-needs-reason");
    assert.equal(found.length, 1, `${DISABLE}${form}`);
  }
});

test("disable-needs-reason accepts a reason and ignores prose that mentions the word", async () => {
  const code = [
    `// ${DISABLE}-next-line no-undef -- the global comes from the host`,
    "export const a = b;",
    `// The ${DISABLE} directives are counted by a test.`,
    "",
  ].join("\n");
  assert.deepEqual(await messages(code, "apm/disable-needs-reason"), []);
});

// Lower BASELINE when a directive is removed; never raise it. Fix the cause instead of adding a directive.
const BASELINE = 21;

test(`tracked sources hold at most ${BASELINE} ${DISABLE} directives`, () => {
  const files = execFileSync("git", ["ls-files", "--", "*.js", "*.mjs", "*.cjs", "*.ts", "*.tsx", "*.mts"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    .filter((f) => f !== "test/lint-ratchet.test.mjs");
  const directive = new RegExp(`(?://|/\\*)\\s*${DISABLE}(?:-line|-next-line)?(?:\\s|$)`);
  let count = 0;
  for (const file of files) {
    for (const line of readFileSync(path.join(root, file), "utf8").split("\n")) if (directive.test(line)) count += 1;
  }
  assert.ok(
    count <= BASELINE,
    `${count} ${DISABLE} directives, baseline ${BASELINE}: remove the new ones (lower BASELINE in test/lint-ratchet.test.mjs when you remove old ones)`,
  );
});
