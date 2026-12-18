// The supervisor reads the state directory by its real path and the run worktrees the engine recorded.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { explain } from "../workflow/lib/explain.mjs";
import { brokerContext } from "../workflow/lib/engine/permissions.mjs";
import { createRun, newRun } from "../workflow/lib/engine/runs.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-reads-")));
const real = path.join(base, "real-state");
const state = path.join(base, "link-state");
const root = path.join(base, "repo");
const wt = path.join(base, "worktrees", "issue-7");
fs.mkdirSync(path.join(real, "runs"), { recursive: true });
fs.mkdirSync(wt, { recursive: true });
fs.writeFileSync(path.join(wt, "x"), "x");
fs.writeFileSync(path.join(base, "secret"), "key");
fs.symlinkSync(path.join(base, "secret"), path.join(wt, "notes"));
fs.symlinkSync(real, state);
createRun(state, { ...newRun({ role: "implementer", run: "r1", issue: 7 }), cwd: wt });
createRun(state, { ...newRun({ role: "planner", run: "r2", issue: 8 }), cwd: root });

const config = { root, commands: {}, checks: {}, permissions: {} };
const bash = (command) => ({ id: "p", provider: "claude", name: "Bash", kind: "tool", input: { command } });
// No provider, so the kit (the apm-flow package, which holds this suite's temporary files) makes nothing readable.
const ctxFor = (role) => brokerContext(config, { role, provider: null, cwd: path.join(base, "wt"), state });
const ask = (role, command) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request: bash(command), ctx: ctxFor(role) });

test("supervisor reads: the real state path and the recorded run worktrees are approved with a named rule (AC-1)", () => {
  for (const cmd of [`cat ${real}/runs/x.json`, `grep -oE '"state": ?"[a-z_]+"' ${real}/runs/x.json`, `ls -d ${wt}`, `git -C ${wt} status --short`, `cat ${wt}/x`]) {
    const d = ask("supervisor", cmd);
    assert.equal(d.decision, "approve", cmd);
    assert.ok(d.rule, cmd);
  }
  assert.equal(ask("supervisor", `ls -d ${wt}; git -C ${wt} status --short`).decision, "approve");
});

test("supervisor reads: writes and credentials stay refused (AC-2)", () => {
  for (const cmd of [`rm ${state}/runs/x.json`, `rm ${real}/runs/x.json`, `echo x > ${state}/runs/x.json`, `echo x > ${real}/runs/x.json`, `echo x > ${wt}/x`, `rm ${wt}/x`, `git -C ${wt} reset --hard`, "cat ~/.config/apm/x"]) {
    assert.notEqual(ask("supervisor", cmd).decision, "approve", cmd);
  }
});

test("supervisor git-sync: a plain fetch and fast-forward pull are approved; -C and cd forms are not (#961)", () => {
  for (const cmd of ["git fetch", "git pull --ff-only"]) assert.equal(ask("supervisor", cmd).rule, "rule:git-sync", cmd);
  for (const cmd of [`git -C ${wt} fetch`, `git -C ${wt} pull --ff-only`, `cd ${wt}; git pull --ff-only`, `cd ${wt} && git pull --ff-only`, "git pull --ff-only origin main"]) assert.notEqual(ask("supervisor", cmd).rule, "rule:git-sync", cmd);
  for (const cmd of [`git -C ${wt} pull --ff-only`, `cd ${wt}; git pull --ff-only`]) assert.notEqual(ask("supervisor", cmd).decision, "approve", cmd);
});

test("supervisor reads: a symlink or a `..` out of a run worktree is not readable", () => {
  for (const cmd of [`cat ${wt}/notes`, `cat ${wt}/../secret`]) assert.notEqual(ask("supervisor", cmd).decision, "approve", cmd);
  assert.equal(ask("supervisor", `cat ${wt}/x`).decision, "approve");
});

test("supervisor reads: other roles gain nothing from the run worktrees (AC-3)", () => {
  for (const role of ["implementer", "verifier", "planner", "reviewer"]) {
    assert.equal(ctxFor(role).worktrees, undefined, role);
    assert.notEqual(ask(role, `cat ${wt}/x`).decision, "approve", role);
  }
});

test("supervisor reads: explain and the engine build the same context (AC-4)", () => {
  const ctx = ctxFor("supervisor");
  assert.deepEqual(ctx.worktrees, [wt]);
  assert.equal(ctx.worktree, null);
  for (const [cmd, want] of [[`cat ${real}/runs/x.json`, "allow"], [`git -C ${wt} status --short`, "allow"], [`rm ${state}/runs/x.json`, "deny"], [`git -C ${wt} reset --hard`, "deny"]]) {
    const e = explain({ config, role: "supervisor", command: cmd, cwd: path.join(base, "elsewhere"), state });
    const d = ask("supervisor", cmd);
    assert.equal(e.decision, d.decision === "approve" ? "allow" : d.decision === "pending" ? "ask" : "deny", cmd);
    if (want === "allow") assert.equal(e.decision, "allow", cmd);
    else assert.notEqual(e.decision, "allow", cmd);
  }
});
