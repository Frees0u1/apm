import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { replayCandidate } from "../workflow/lib/explain.mjs";
import { createRun, newRun } from "../workflow/lib/engine/runs.mjs";
import { parseSince } from "../workflow/lib/stats.mjs";

const config = { commands: { test: "npm test" }, dispatch: {}, root: "/r" };

// A state directory with one implementer run in a real temporary worktree, and one event per subject.
function setup(t, subjects, { role = "implementer", decision = "pending", at = "2026-12-06T10:00:00Z" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-candidate-"));
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-candidate-wt-")));
  t.after(() => [dir, wt].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  createRun(dir, { ...newRun({ run: "run-a", repo: "acme/widgets", role, provider: "claude", backend: { kind: "memory" } }), cwd: wt });
  const ev = (request, subject) => JSON.stringify({ at, kind: "permission", run: "run-a", role, provider: "claude", request, subject, decision, rule: "unknown" });
  fs.writeFileSync(path.join(dir, "events.jsonl"), `${subjects.map((s, i) => ev(`r${i}`, s)).join("\n")}\n`);
  return { dir, wt };
}
const count = (dir, candidate, since = null) => replayCandidate({ config, dir, since, candidate });

test("candidate replay: a local glob counts the requests it covers, whatever their decision", (t) => {
  const { dir } = setup(t, ["npm pack react", "npm pack vue", "npm view x", "npm test"], { decision: "approve" });
  const r = count(dir, { role: "implementer", match: "npm pack *", decision: "allow", scope: "local" });
  assert.deepEqual([r.matched, r.total, r.unjudged], [2, 4, 0]);
});

test("candidate replay: an ask or deny glob also matches one command of a joined line; an allow does not", (t) => {
  const { dir } = setup(t, ["git status && npm pack react"]);
  assert.equal(count(dir, { role: "implementer", match: "npm pack *", decision: "deny", scope: "local" }).matched, 1);
  assert.equal(count(dir, { role: "implementer", match: "npm pack *", decision: "ask", scope: "local" }).matched, 1);
  assert.equal(count(dir, { role: "implementer", match: "npm pack *", decision: "allow", scope: "local" }).matched, 0);
});

test("candidate replay: a repo entry uses the rule grammar, not the glob grammar", (t) => {
  const { dir } = setup(t, ["npm pack react", "npm view x"]);
  assert.equal(count(dir, { role: "implementer", match: "command npm pack *", decision: "allow", scope: "repo" }).matched, 1);
  // The glob form is no rule: a repo entry with it matches nothing.
  assert.equal(count(dir, { role: "implementer", match: "npm pack *", decision: "allow", scope: "repo" }).matched, 0);
  // A named predicate of the rule grammar is judged on the unit (a package command is no search).
  assert.equal(count(dir, { role: "implementer", match: "read-search", decision: "allow", scope: "repo" }).matched, 0);
});

test("candidate replay: the role `*` matches every role; another role matches nothing", (t) => {
  const { dir } = setup(t, ["npm pack react"]);
  assert.equal(count(dir, { role: "*", match: "npm pack *", decision: "ask", scope: "local" }).matched, 1);
  assert.equal(count(dir, { role: "reviewer", match: "npm pack *", decision: "ask", scope: "local" }).matched, 0);
});

test("candidate replay: a request whose worktree is gone is counted as unjudged", (t) => {
  const { dir, wt } = setup(t, ["npm pack react"]);
  fs.rmSync(wt, { recursive: true, force: true });
  const r = count(dir, { role: "implementer", match: "npm pack *", decision: "ask", scope: "local" });
  assert.deepEqual([r.matched, r.unjudged], [0, 1]);
});

test("candidate replay: since takes a duration; events before it are left out", (t) => {
  const { dir } = setup(t, ["npm pack react"], { at: "2020-01-01T00:00:00Z" });
  const candidate = { role: "implementer", match: "npm pack *", decision: "ask", scope: "local" };
  assert.equal(count(dir, candidate).matched, 1);
  assert.equal(count(dir, candidate, parseSince("7d")).total, 0);
});

test("candidate replay: an MCP request is rebuilt from its subject and matched by a repo rule or a local glob", (t) => {
  const { dir } = setup(t, ["mcp figma/get_design_context", "mcp paseo/list_agents"]);
  assert.equal(count(dir, { role: "implementer", match: "mcp figma/*", decision: "allow", scope: "repo" }).matched, 1);
  assert.equal(count(dir, { role: "implementer", match: "mcp figma/*", decision: "allow", scope: "local" }).matched, 1);
});

test("candidate replay: a local glob covers the command inside sh -c, as the broker judges it", (t) => {
  const { dir } = setup(t, ["sh -c 'npm pack react'", "sh -c 'npm view x'"]);
  assert.equal(count(dir, { role: "implementer", match: "npm pack *", decision: "allow", scope: "local" }).matched, 1);
  assert.equal(count(dir, { role: "implementer", match: "command npm pack *", decision: "allow", scope: "repo" }).matched, 1);
});

test("candidate replay: a denial summary with only a tool name is skipped, not judged as a shell command", (t) => {
  const { dir } = setup(t, ["Read", "npm pack react"]);
  const r = count(dir, { role: "implementer", match: "Read *", decision: "allow", scope: "local" });
  assert.deepEqual([r.matched, r.total, r.skipped], [0, 1, 1]);
});

test("candidate replay: the total counts only the requests of the entry's role", (t) => {
  const { dir } = setup(t, ["npm pack react"]);
  const other = fs.readFileSync(path.join(dir, "events.jsonl"), "utf8").replaceAll("run-a", "run-b").replace('"role":"implementer"', '"role":"reviewer"');
  fs.appendFileSync(path.join(dir, "events.jsonl"), other);
  createRun(dir, { ...newRun({ run: "run-b", repo: "acme/widgets", role: "reviewer", provider: "claude", backend: { kind: "memory" } }), cwd: dir });
  const r = count(dir, { role: "implementer", match: "npm pack *", decision: "ask", scope: "local" });
  assert.deepEqual([r.matched, r.total], [1, 1]);
  assert.equal(count(dir, { role: "*", match: "npm pack *", decision: "ask", scope: "local" }).total, 2);
});

test("candidate replay: an invalid candidate is refused with the model's reason", (t) => {
  const { dir } = setup(t, ["npm pack react"]);
  assert.throws(() => count(dir, { role: "nobody", match: "x", decision: "allow", scope: "local" }), /role: one of/);
  assert.throws(() => count(dir, { role: "*", match: "x", decision: "maybe", scope: "local" }), /decision: one of/);
  assert.throws(() => count(dir, { role: "*", match: " ", decision: "allow", scope: "repo" }), /match: required/);
});
