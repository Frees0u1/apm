// The supervisor edits its own Claude auto-memory directory without a question (rule memory-write).
// Temporary directories only: HOME points at one, so no real home directory is read.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { brokerContext } from "../workflow/lib/engine/permissions.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { KIT_RULES } from "../workflow/lib/rules.mjs";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memory-write-")));
const home = path.join(base, "home");
const root = path.join(base, "repo");
const state = path.join(base, "state");
const memory = path.join(home, ".claude", "projects", root.replace(/[/.]/g, "-"), "memory");
fs.mkdirSync(memory, { recursive: true });
fs.mkdirSync(root, { recursive: true });
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(path.join(memory, "file.md"), "a c\n");
fs.writeFileSync(path.join(memory, "MEMORY.md"), "a c\n");
fs.writeFileSync(path.join(base, "outside.txt"), "x\n");
fs.writeFileSync(path.join(root, "repo.md"), "x\n");
fs.symlinkSync(path.join(base, "outside.txt"), path.join(memory, "link.md"));
fs.symlinkSync(path.join(base, "missing.txt"), path.join(memory, "dangling.md"));
fs.symlinkSync(path.join(base, "state"), path.join(memory, "linkdir"));

const config = { root, commands: {}, checks: {}, permissions: {} };
const bash = (command) => ({ id: "p", provider: "claude", name: "Bash", kind: "tool", input: { command } });
const edit = (file, name = "Edit") => ({ id: "e", provider: "claude", name, kind: "tool", input: { file_path: file } });
const withHome = (fn) => {
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    return fn();
  } finally {
    process.env.HOME = saved;
  }
};
const ctxFor = (role, provider = "claude") => withHome(() => brokerContext(config, { role, provider, cwd: role === "supervisor" ? root : path.join(base, "wt"), state }));
const ask = (role, request, { provider = "claude" } = {}) => decide({ run: { role, provider }, policy: rolePolicy({}, role), grants: [], request, ctx: ctxFor(role, provider) });
const ask041 = `cd ${memory}; sed -i '' 's/a/b/' file.md; sed -i '' 's/c/d/' MEMORY.md; grep -c x file.md`;

test("memory-write: the 04:41 line of the supervisor is approved by the rule (AC-1)", () => {
  const d = ask("supervisor", bash(ask041));
  assert.equal(d.decision, "approve");
  assert.match(d.rule, /rule:memory-write/);
  assert.equal(ask("supervisor", bash(`sed -i '' 's/a/b/' ${memory}/file.md`)).decision, "approve");
  assert.equal(ask("supervisor", bash(`sed -i.bak -e 's/a/b/' -e '/c/d' ${memory}/file.md ${memory}/MEMORY.md`)).decision, "approve");
});

test("memory-write: the Edit and Write tools on a memory file are approved (AC-2)", () => {
  for (const name of ["Edit", "Write"]) {
    const d = ask("supervisor", edit(path.join(memory, "file.md"), name));
    assert.deepEqual([d.decision, d.rule], ["approve", "rule:memory-write"], name);
    assert.equal(ask("supervisor", edit(path.join(memory, "new-note.md"), name)).decision, "approve", `${name} new file`);
  }
});

test("memory-write: lines that reach outside the directory keep their decision (AC-3)", () => {
  const outside = path.join(base, "outside.txt");
  for (const cmd of [
    `cd ${memory}; sed -i '' 's/a/b/' file.md ${outside}`,
    `cd ${memory}; sed -i '' 's/a/b/' file.md ../outside.txt`,
    `sed -i '' 's/a/b/w ${outside}' ${memory}/file.md`,
    `sed -i '' 'w ${outside}' ${memory}/file.md`,
    `sed -i '' 's/a/b/' ${memory}/../x.md`,
    `sed -i '' 's/a/b/' ${memory}/link.md`,
    `sed -i '' 's/a/b/' ${memory}/dangling.md`,
    `sed -i '' 's/a/b/' ${memory}/linkdir/new.md`,
    `sed -i '' 's/a/b/' ${memory}/*.md`,
    `sed -i '' 's/a/b/' ${memory}/file.md > ${outside}`,
    `sed -i '' 's/a/b/' ${memory}/$(echo x)`,
    `sed -i -f ${outside} ${memory}/file.md`,
    // GNU sed reads the word after a bare -i as the script, and an option after the script as an option.
    `sed -i e 's/a/b/' ${memory}/MEMORY.md`,
    `sed -i wREADME 's/a/b/' ${memory}/file.md`,
    `sed -i '' 's/a/b/' ${memory}/file.md -e 'w ${outside}'`,
    `sed -i '' 's/a/b/' ${memory}/file.md -x.md`,
    `sed -i '' 's/a/b/' ${memory}`,
    `sed -i '' 's/a/b/' ${path.join(root, "repo.md")}`,
    `sed -i '' 's/a/b/' file.md`,
    `perl -pi -e 's/a/b/' ${memory}/file.md`,
    `rm ${memory}/file.md`,
  ]) assert.notEqual(ask("supervisor", bash(cmd)).decision, "approve", cmd);
  for (const file of [path.join(memory, "..", "x.md"), path.join(memory, "link.md"), path.join(memory, "dangling.md"), path.join(memory, "linkdir", "new.md"), path.join(memory, "sub", "x.md"), path.join(base, "outside.txt"), "file.md"]) {
    assert.notEqual(ask("supervisor", edit(file)).decision, "approve", file);
  }
});

test("memory-write: the other roles and a supervisor not on Claude keep their decision (AC-4)", () => {
  const requests = [edit(path.join(memory, "file.md")), bash(`sed -i '' 's/a/b/' ${memory}/file.md`)];
  for (const role of ["implementer", "verifier", "reviewer", "planner", "setup"]) {
    for (const req of requests) assert.notEqual(ask(role, req).decision, "approve", `${role}: ${req.name}`);
  }
  for (const req of requests) assert.notEqual(ask("supervisor", req, { provider: "agy" }).decision, "approve", req.name);
  assert.equal(ctxFor("supervisor", "agy").memoryDir, undefined);
});

test("memory-write: a cd to a memory directory that does not exist keeps its decision (AC-5)", () => {
  const gone = path.join(base, "home2", ".claude", "projects", root.replace(/[/.]/g, "-"), "memory");
  const ctx = { ...ctxFor("supervisor"), memoryDir: gone };
  const d = decide({ run: { role: "supervisor", provider: "claude" }, policy: rolePolicy({}, "supervisor"), grants: [], request: bash(`cd ${gone}; sed -i '' 's/a/b/' file.md`), ctx });
  assert.notEqual(d.decision, "approve");
  // A memory path that is a regular file is no directory to enter: the `cd` fails and the line runs where it was.
  const asFile = path.join(base, "memory-is-a-file");
  fs.writeFileSync(asFile, "x\n");
  const onFile = { ...ctxFor("supervisor"), memoryDir: asFile };
  const f = decide({ run: { role: "supervisor", provider: "claude" }, policy: rolePolicy({}, "supervisor"), grants: [], request: bash(`cd ${asFile}; sed -i '' 's/a/b/' file.md`), ctx: onFile });
  assert.notEqual(f.decision, "approve");
  // A directory without search permission cannot be entered either (a process that runs as root enters any directory).
  if (process.getuid?.() !== 0) {
    const closed = path.join(base, "memory-closed");
    fs.mkdirSync(closed);
    fs.chmodSync(closed, 0o000);
    const onClosed = { ...ctxFor("supervisor"), memoryDir: closed };
    const c = decide({ run: { role: "supervisor", provider: "claude" }, policy: rolePolicy({}, "supervisor"), grants: [], request: bash(`cd ${closed}; sed -i '' 's/a/b/' file.md`), ctx: onClosed });
    fs.chmodSync(closed, 0o700);
    assert.notEqual(c.decision, "approve");
  }
  // The `cd` of the real directory does not fail, so the relative file is judged there only.
  assert.equal(ask("supervisor", bash(`cd ${memory}; sed -i '' 's/a/b/' file.md`)).decision, "approve");
});

test("memory-write: brokerContext sets memoryDir for the supervisor on Claude only (AC-6)", () => {
  assert.equal(ctxFor("supervisor").memoryDir, memory);
  for (const role of ["implementer", "verifier", "reviewer", "planner", "setup"]) assert.equal(ctxFor(role).memoryDir, undefined, role);
  assert.equal(ctxFor("supervisor", null).memoryDir, undefined);
});

test("memory-write: the rule is the supervisor's, listed before its write denies, and Tier 0 still runs first (AC-7)", () => {
  const rules = KIT_RULES.supervisor.map((r) => r.match);
  assert.ok(rules.indexOf("memory-write") >= 0 && rules.indexOf("memory-write") < rules.indexOf("write worktree"));
  assert.deepEqual(KIT_RULES.supervisor.find((r) => r.match === "memory-write"), { match: "memory-write", decision: "allow", beyondPolicy: true });
  for (const role of Object.keys(KIT_RULES).filter((r) => r !== "supervisor")) assert.ok(!KIT_RULES[role].some((r) => r.match === "memory-write"), role);
  const d = ask("supervisor", bash(`cd ${memory}; sed -i '' 's/a/b/' file.md; gh pr merge 5`));
  assert.deepEqual([d.decision, d.rule], ["deny", "invariant:merge-engine-only"]);
});
