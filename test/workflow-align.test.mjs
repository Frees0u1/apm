import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryCheck } from "../workflow/lib/doctor.mjs";
import { cronTimes, renderCron } from "../workflow/lib/schedule.mjs";
import { resolveWorkflow } from "../server/workflow.ts";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.yml"), "utf8");
// The template with the given keys replaced (board keys merged into its board mapping).
const withKeys = (yaml) => {
  const doc = YAML.parse(template);
  const over = YAML.parse(yaml);
  return YAML.stringify({ ...doc, ...over, board: { ...doc.board, ...(over.board || {}) }, dispatch: { ...doc.dispatch, ...(over.dispatch || {}) } });
};

test("config: the CLI and the board accept and reject the same board keys", () => {
  const cases = [
    ["approveCommand: \"\"", true],
    ["approveCommand: /ship", false],
    ["approveCommand: \"lgtm please\"", true],
    ["board: {unblockTo: Blocked}", true],
    ["board: {unblockTo: Nowhere}", true],
    ["board: {unblockTo: Backlog}", false],
    ["board: {blockedTemplate: \"<!-- apm:needs-user -->\\n{reason} {needed}\"}", true],
    ["board: {blockedTemplate: 42}", true],
    ["board: {blockedTemplate: \"<!-- apm:blocked -->\\n{reason} {needed}\"}", false],
    ["board: {verdictPattern: \"(\"}", true],
  ];
  for (const [yaml, bad] of cases) {
    const text = withKeys(yaml);
    const cli = parseConfig(text).errors.some((e) => /^(approveCommand|board\.)/.test(e));
    const board = !!resolveWorkflow(text).error;
    assert.equal(cli, bad, `CLI on ${yaml}`);
    assert.equal(board, bad, `board on ${yaml}`);
  }
});

test("config: types of dispatch times, template and memory path are checked without throwing", () => {
  const errs = (yaml) => parseConfig(withKeys(yaml)).errors;
  assert.ok(errs("dispatch: {timeoutMinutes: \"4h\"}").some((e) => e.startsWith("dispatch.timeoutMinutes")));
  assert.ok(errs("dispatch: {cooldownMinutes: 0}").some((e) => e.startsWith("dispatch.cooldownMinutes")));
  assert.ok(errs("verifierMemory: ../outside.md").some((e) => e.startsWith("verifierMemory")));
  assert.ok(errs("verifierMemory: docs/../../x.md").some((e) => e.startsWith("verifierMemory")));
  assert.deepEqual(errs("verifierMemory: docs/verifier.md"), []);
});

test("cron: only intervals cron can express", () => {
  assert.equal(cronTimes(10), "*/10 * * * *");
  assert.equal(cronTimes(120), "0 */2 * * *");
  assert.equal(cronTimes(1440), "0 0 * * *");
  for (const n of [7, 90, 100, 300]) assert.throws(() => cronTimes(n), /cron cannot run every/);
  assert.match(renderCron({ intervalMinutes: 15, cwd: "/r", pathEnv: "/bin", program: ["node", "x"], logFile: "/l" }), /^\*\/15 \* \* \* \* cd/);
});

test("doctor: an oversize memory file warns, a missing section fails", () => {
  const big = `# Verifier memory\n\n## Invariants\n\n## Always check\n\n## Recurring pitfalls\n\n## Intentional (not bugs)\n${"- x\n".repeat(130)}`;
  assert.equal(memoryCheck("m.md", big).level, "warn");
  assert.equal(memoryCheck("m.md", "# Verifier memory\n").level, "error");
});
