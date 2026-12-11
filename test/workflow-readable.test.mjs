// permissions.readable: directories every role may read, never write or run from; credentials stay denied.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide, readableEntry } from "../workflow/lib/broker.mjs";
import { readableCheck } from "../workflow/lib/doctor.mjs";
import { explain, formatExplain } from "../workflow/lib/explain.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { invariant } from "../workflow/lib/rules.mjs";
import { readableDirs } from "../workflow/lib/skills.mjs";
import { validateValue } from "../shared/config-schema.mjs";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "readable-")));
const dir = path.join(base, "global");
const home = path.join(base, "home");
fs.mkdirSync(path.join(dir, "@getpaseo"), { recursive: true });
fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
fs.writeFileSync(path.join(dir, "x.js"), "x");
const link = path.join(base, "link");
fs.symlinkSync(dir, link);

const ctxFor = (entries) => ({ worktree: "/r/.worktrees/issue-1", repo: "/r", home, commands: {}, checks: {}, readable: readableDirs({ permissions: { readable: entries } }, home) });
const bash = (command) => ({ id: "p", provider: "claude", name: "Bash", kind: "tool", input: { command } });
const read = (file) => ({ id: "p", provider: "claude", name: "Read", kind: "tool", input: { file_path: file } });
const ask = (role, request, ctx) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request, ctx });

test("readable: a listed directory reads like the worktree, for every role (AC-1)", () => {
  const ctx = ctxFor([dir]);
  for (const role of ["implementer", "reviewer", "verifier"]) {
    const d = ask(role, bash(`grep -rl acquireCurrent ${dir}/@getpaseo`), ctx);
    assert.deepEqual([d.decision, d.rule], ["approve", "rule:read-search"], role);
    assert.equal(ask(role, read(`${dir}/x.js`), ctx).decision, "approve", role);
    assert.equal(ask(role, bash(`cat ${dir}/x.js`), ctx).decision, "approve", role);
  }
  // The symlinked entry reads through either spelling.
  const viaLink = ctxFor([link]);
  assert.equal(ask("reviewer", bash(`cat ${link}/x.js`), viaLink).decision, "approve");
  assert.equal(ask("reviewer", bash(`cat ${dir}/x.js`), viaLink).decision, "approve");
  // Without the entry the same read is not approved (AC-4).
  assert.notEqual(ask("reviewer", bash(`cat ${dir}/x.js`), ctxFor([])).decision, "approve");
  assert.notEqual(ask("reviewer", read(`${dir}/x.js`), ctxFor([])).decision, "approve");
});

test("readable: writes, deletes and running a program from it are not approved through the entry (AC-2)", () => {
  const ctx = ctxFor([dir]);
  for (const cmd of [`rm ${dir}/x.js`, `echo x > ${dir}/x.js`, `node ${dir}/x.mjs`, `cp ${dir}/x.js ${dir}/y.js`, `sed -i s/x/y/ ${dir}/x.js`]) {
    assert.notEqual(ask("implementer", bash(cmd), ctx).decision, "approve", cmd);
  }
  assert.notEqual(ask("implementer", { id: "p", provider: "claude", name: "Edit", kind: "tool", input: { file_path: `${dir}/x.js` } }, ctx).decision, "approve");
});

test("readable: `~` cannot reach the credential directories (AC-3)", () => {
  const ctx = ctxFor(["~"]);
  assert.equal(ask("implementer", bash("cat ~/notes.txt"), ctx).decision, "approve");
  for (const cmd of ["cat ~/.ssh/id_rsa", "cat ~/.config/apm/x", "cat ~/.gnupg/pubring.kbx", "cat ~/.aws/credentials", "cat ~/.netrc", "cat ~/.config/gh/hosts.yml", "cat ~/.ss*/id_rsa", `cat ${home}/.ssh/id_rsa`]) {
    const d = ask("implementer", bash(cmd), ctx);
    assert.deepEqual([d.decision, d.rule], ["deny", "invariant:credentials"], cmd);
  }
  assert.equal(ask("implementer", read(`${home}/.ssh/id_rsa`), ctx).rule, "invariant:credentials");
  // Ordinary text that only resembles a credential path stays unaffected.
  for (const cmd of ["grep -rn sshd src", "cat docs/.sshd_config", "grep aws package.json", "cat notes.aws", "grep -rn x ./not.ssh"]) {
    assert.equal(invariant({ kind: "command", words: cmd.split(/\s+/), cmd }, "implementer"), null, cmd);
  }
});

test("readable: entries resolve to real paths and relative or missing ones are dropped", () => {
  const r = readableDirs({ permissions: { readable: ["relative/x", path.join(base, "nope"), link, "~/global"] } }, base);
  assert.deepEqual(r.map((e) => e.entry), [link, "~/global"]);
  assert.deepEqual(r[0].dirs, [link, dir]);
  assert.equal(readableEntry(`${dir}/x.js`, ctxFor([link])), link);
  assert.equal(readableEntry("/etc/hosts", ctxFor([link])), null);
});

test("readable: permissions explain names the matching entry (AC-5)", () => {
  const config = { root: "/r", permissions: { readable: [dir] }, commands: {}, checks: {} };
  const e = explain({ config, role: "reviewer", command: `grep -rl x ${dir}/@getpaseo`, cwd: "/r/.worktrees/issue-1", state: "/r/.state" });
  assert.equal(e.decision, "allow");
  assert.equal(e.readable, dir);
  assert.match(formatExplain(e), /readable:\s+.*permissions\.readable/);
  assert.equal(explain({ config: { ...config, permissions: {} }, role: "reviewer", command: "ls", cwd: "/r/.worktrees/issue-1", state: "/r/.state" }).readable, null);
});

test("readable: doctor warns about /, ~, credential-holding, relative and missing entries (AC-6)", () => {
  const ok = readableCheck({ permissions: { readable: [dir] } }, home);
  assert.equal(ok.ok, true, ok.detail);
  assert.equal(readableCheck({}, home).ok, true);
  for (const [entry, why] of [["/", "whole filesystem"], ["~", "home directory"], [base, "home directory or an ancestor"], [home, "home directory"], ["~/.ssh", "contains credentials"], ["rel/x", "relative"], [path.join(base, "nope"), "missing"]]) {
    const c = readableCheck({ permissions: { readable: [entry] } }, home);
    assert.equal(c.ok, false, entry);
    assert.ok(c.detail.includes(why), `${entry}: ${c.detail}`);
  }
});

test("readable: the schema accepts the key and rejects a non-list (AC-7)", () => {
  assert.deepEqual(validateValue({ permissions: { readable: ["/opt/x", "~/y"] } }), { errors: [], warnings: [] });
  assert.ok(validateValue({ permissions: { readable: "/opt/x" } }).errors.length);
});
