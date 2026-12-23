// The repository's own lint rules (eslint/rules/) and the ratchet on eslint-disable directives.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { isDisableDirective, needsReason } from "../../eslint/rules/disable-needs-reason.mjs";

const tsParser = tseslint.parser;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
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

test("no-issue-refs applies to every source file", async () => {
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "bin/x.mjs")).length, 1);
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "scripts/x.mjs")).length, 1);
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "server/apm.ts")).length, 1);
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "client/kit.tsx")).length, 1);
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "test/x.mjs")).length, 1);
  assert.equal((await messages("// #1\n", "apm/no-issue-refs", "shared/x.mjs")).length, 1);
});

test("no-issue-refs ignores a backtick example wrapped over two // lines, and reports one outside it", async () => {
  const wrapped = "// One line: `admit #12 implementer: ok on claude (model sonnet;\n// mode accept-edits)` or `admit ...: refused`.\n";
  assert.deepEqual(await messages(wrapped, "apm/no-issue-refs"), []);
  const after = await messages(`${wrapped}// but #9 is not an example\n`, "apm/no-issue-refs");
  assert.deepEqual(
    after.map((m) => [m.line, m.column]),
    [[3, 8]],
  );
  // Comments on lines that are not adjacent do not share a span.
  assert.equal((await messages("// open `a #1\nexport const x = 1;\n// close` b\n", "apm/no-issue-refs")).length, 1);
});

test("disable-needs-reason reports a line-comment directive without a reason", async () => {
  for (const form of ["-line", "-next-line"]) {
    const found = await messages(`// ${DISABLE}${form} no-undef\nexport const a = b;\n`, "apm/disable-needs-reason");
    assert.equal(found.length, 1, `${DISABLE}${form}`);
  }
});

test("disable-needs-reason accepts a reason (two or more dashes) and ignores prose in a line comment", async () => {
  const code = [
    `// ${DISABLE}-next-line no-undef -- the global comes from the host`,
    "export const a = b;",
    `// ${DISABLE}-next-line no-undef --- the global comes from the host`,
    "export const c = d;",
    `// ${DISABLE} directives are reported (the default); ESLint ignores this line comment`,
    `// The ${DISABLE} directives are counted by a test.`,
    "",
  ].join("\n");
  assert.deepEqual(await messages(code, "apm/disable-needs-reason"), []);
});

test("a bare directive counts only in a block comment", () => {
  const block = (value) => ({ type: "Block", value });
  const line = (value) => ({ type: "Line", value });
  assert.equal(needsReason(block(` ${DISABLE} no-console `)), true);
  assert.equal(needsReason(block(`\n  ${DISABLE} no-console -- why\n`)), false);
  assert.equal(isDisableDirective(line(` ${DISABLE} no-console`)), false);
  assert.equal(isDisableDirective(line(` ${DISABLE}-line no-console`)), true);
  assert.equal(isDisableDirective({ type: "Shebang", value: `${DISABLE}` }), false);
});

// Lower BASELINE when a directive is removed; never raise it. Fix the cause instead of adding a directive.
// The 21st is the one disable block around the drawn factory scene in client/AgentsLine.tsx (apm/no-style-literal, with its reason).
const BASELINE = 21;

test(`tracked sources hold at most ${BASELINE} ${DISABLE} directives`, () => {
  const files = execFileSync("git", ["ls-files", "--", "*.js", "*.mjs", "*.cjs", "*.ts", "*.tsx", "*.mts"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
  // Parse each file and count the comments the rule treats as directives (so strings and prose never count).
  let count = 0;
  for (const file of files) {
    const { ast } = tsParser.parseForESLint(readFileSync(path.join(root, file), "utf8"), {
      comment: true,
      jsx: file.endsWith(".tsx"),
      range: true,
      loc: true,
    });
    count += ast.comments.filter(isDisableDirective).length;
  }
  assert.ok(
    count <= BASELINE,
    `${count} ${DISABLE} directives, baseline ${BASELINE}: remove the new ones (lower BASELINE in test/scans/lint-ratchet.test.mjs when you remove old ones)`,
  );
});
