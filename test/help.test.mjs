// Every command the CLI flag table accepts has an entry in `apm-flow help`.
import assert from "node:assert/strict";
import test from "node:test";
import { FLAGS } from "../workflow/lib/cli-flags.mjs";
import { HELP } from "../workflow/lib/help.mjs";

const LINES = HELP.split("\n");

// A key "cmd" matches a line "  cmd" or "  cmd ...". A key "cmd sub" matches a line "  cmd ..." where one token of
// the rest, split on "|" and without brackets, is "sub" (the forms `hold ls|list`, `identity path|token`).
function listed(key) {
  const [cmd, sub] = key.split(" ");
  return LINES.some((l) => {
    if (l !== `  ${cmd}` && !l.startsWith(`  ${cmd} `)) return false;
    if (!sub) return true;
    return l.slice(cmd.length + 3).replace(/[[\]]/g, "").split(/[\s|]+/).includes(sub);
  });
}

test("every FLAGS key has a HELP entry", () => {
  const missing = Object.keys(FLAGS).filter((k) => !listed(k));
  assert.deepEqual(missing, []);
});

test("the matcher refuses a command that HELP does not list", () => {
  assert.equal(listed("engine nosuch"), false);
  assert.equal(listed("nosuch"), false);
});

test("HELP lists codebuddy for permissions path and run", () => {
  for (const sub of ["path", "run"]) {
    const line = LINES.find((l) => l.startsWith(`  permissions ${sub} `));
    assert.match(line, /codebuddy/);
  }
});

test("HELP names the flags that FLAGS accepts but had no help", () => {
  assert.match(HELP, /supervisor mode [^\n]*--authorize/);
  assert.match(HELP, /\n {2}pause [^\n]*--auto-resume \| --no-auto-resume/);
  assert.match(HELP, /\n {2}engine permission <run\|supervisor> <request> deny\|once\|always\|answer [^\n]*--note <text>[^\n]*--answers[^\n]*--draft[^\n]*--shown/);
  assert.match(HELP, /\n {2}decide <id> <option> [^\n]*--on <signal>\[:<n>\]/);
});

test("HELP keeps the cleanup entries whole: each continuation stays with its own entry", () => {
  const at = (s) => LINES.findIndex((l) => l.startsWith(s));
  const orphans = at("  cleanup --orphans");
  const session = at("  cleanup --session-tmp");
  assert.ok(orphans >= 0 && session > orphans);
  assert.match(LINES[orphans + 4], /something; --force removes those too/);
  assert.match(LINES[orphans + 5], /Needs the engine's snapshot/);
  assert.equal(session, orphans + 6);
});
