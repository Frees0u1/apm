// `apm-flow request file` waits on a permission card for every engine role: the manifest marks it an ask, the
// broker holds it, the card carries the draft, and a decline reaches the run as a message, not a failure.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { answerPermission, brokerRequests, buildAskRecord, denialMessage } from "../workflow/lib/engine/permissions.mjs";
import { createRun, newRun, readRun, transition } from "../workflow/lib/engine/runs.mjs";
import { rolePolicy, compile, POLICY_ROLES } from "../workflow/lib/policy.mjs";
import { draftFacts } from "../workflow/lib/request.mjs";

const ROLES = ["implementer", "setup", "verifier", "reviewer", "planner", "supervisor"];
const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", commands: { test: "npm test", setup: "npm ci" } };
const bash = (command, id = "p1") => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
const decideFor = (role, command, extra = {}) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request: bash(command), ctx: { ...ctx, ...extra } });
const FILE = "apm-flow request file --file .apm/tmp/draft.json";

test("intake ask: every role waits with held reason intake-file; unattended-allow does not settle it", () => {
  for (const role of ROLES) {
    for (const command of [FILE, "apm-flow request file --upstream --title t --body b", "node bin/apm-flow.mjs request file --file d.json"]) {
      const d = decideFor(role, command);
      assert.deepEqual([d.decision, d.rule, d.held, d.response], ["pending", "rule:intake-file", "intake-file", null], `${role}: ${command}`);
      const unattended = decideFor(role, command, { unattended: true });
      assert.deepEqual([unattended.decision, unattended.held], ["pending", "intake-file"], `${role} unattended: ${command}`);
    }
    // The read-only sub-commands stay allowed, and the ask is neither a deny nor an allow of the manifest.
    assert.equal(decideFor(role, "apm-flow request check --file .apm/tmp/draft.json").decision, "approve", role);
  }
});

test("intake ask: a maintainer's grant or a deny elsewhere on the line still decides as before", () => {
  // The deny of another unit on the same line wins over the wait.
  assert.equal(decideFor("implementer", `${FILE} && gh pr merge 5`).decision, "deny");
  // The wait stays held when another unit of the line waits too.
  const both = decideFor("implementer", `${FILE} && npm view react version`);
  assert.deepEqual([both.decision, both.held], ["pending", "intake-file"]);
});

test("intake ask: a line with a command substitution is held, not denied", () => {
  for (const role of ROLES) {
    const d = decideFor(role, 'apm-flow request file --file d.json --body "$(cat notes.md)"');
    assert.deepEqual([d.decision, d.rule, d.held], ["pending", "rule:intake-file", "intake-file"], role);
  }
});

test("intake ask: no compiled allow covers request file, none denies it, and the provider asks", () => {
  for (const provider of ["claude", "codebuddy"]) {
    for (const role of POLICY_ROLES) {
      const { settings } = compile({}, role, provider, { worktree: "/w", repo: "/r", state: "/s", home: "/h" });
      const { allow, deny = [], ask = [] } = settings.permissions;
      assert.ok(!allow.some((r) => /^Bash\(apm-flow request(?::\*|\s*\*)?\)$/.test(r)), `${provider}/${role}: a prefix allow covers request file`);
      assert.ok(allow.includes("Bash(apm-flow request check:*)") && allow.includes("Bash(apm-flow request verify:*)"), `${provider}/${role}`);
      assert.ok(!deny.some((r) => r.includes("request file")), `${provider}/${role}: deny list holds request file`);
      assert.deepEqual(ask, ["Bash(apm-flow request file:*)"], `${provider}/${role}`);
    }
  }
  // Codex and agy: no allow covers it either (the broker answers).
  for (const provider of ["codex", "agy"]) for (const role of POLICY_ROLES) {
    const out = compile({}, role, provider, { worktree: "/w", repo: "/r", state: "/s", home: "/h" });
    const text = JSON.stringify(out.settings ?? out.rules ?? "");
    assert.ok(!/request file/.test(text), `${provider}/${role}`);
  }
});

function setup(t, { cwd = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" } });
  let clock = Date.parse("2026-12-22T10:00:00Z");
  const now = () => clock;
  const engine = { dir, config: { commands: { test: "npm test" }, root: dir }, store, now };
  const r = newRun({ repo: "acme/widgets", issue: 98, role: "planner", provider: "claude", backend: { kind: "memory" } }, now());
  createRun(dir, r, now());
  transition(dir, r.run, "starting", {}, now());
  transition(dir, r.run, "running", { backend: { kind: "memory", agentId: "mem-1" }, ...(cwd ? { cwd } : {}) }, now());
  const responses = [];
  const backend = { kind: "memory", async respondToPermission(handle, id, response) { responses.push({ id, response }); } };
  return { dir, engine, run: r.run, responses, backend };
}

test("intake ask: the card carries the draft; Always allow writes no grant; a decline with a note is a message, not a failure", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-wt-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(path.join(work, ".apm", "tmp"), { recursive: true });
  fs.writeFileSync(path.join(work, ".apm", "tmp", "draft.json"), JSON.stringify({ title: "From file", body: "Body", type: "Bug", labels: ["Area:Kit"] }));
  const { dir, engine, run, responses, backend } = setup(t, { cwd: work });
  const q = bash(`apm-flow request file --file .apm/tmp/draft.json --title "Overridden" --label Priority:P1`, "perm-1");
  await brokerRequests(engine, readRun(dir, run), { requests: [q] }, backend);
  const cur = readRun(dir, run);
  assert.equal(cur.permissions["perm-1"], "pending");
  const ask = cur.asks["perm-1"];
  assert.equal(ask.held, "intake-file");
  assert.equal(ask.pattern, null);
  assert.deepEqual(ask.draft, { repo: "local/" + path.basename(dir), title: "Overridden", type: "Bug", labels: ["Area:Kit", "Priority:P1"], body: "Body" });
  assert.equal(responses.length, 0, "the run waits");
  const res = await answerPermission(engine, run, "perm-1", "deny", { by: "alice", backend, note: "Not now: file it by hand." });
  assert.equal(res.answer, "deny");
  assert.deepEqual(responses, [{ id: "perm-1", response: { behavior: "deny", message: "The maintainer (alice) declined filing this issue. Note: Not now: file it by hand. Continue your work and do not run `apm-flow request file` again for this draft." } }]);
  const after = readRun(dir, run);
  assert.notEqual(after.state, "failed");
  assert.equal(after.permissions["perm-1"], "deny");
});

test("intake ask: Always allow answers once and writes no grant", async (t) => {
  const { dir, engine, run, responses, backend } = setup(t);
  await brokerRequests(engine, readRun(dir, run), { requests: [bash(FILE, "perm-2")] }, backend);
  const res = await answerPermission(engine, run, "perm-2", "always", { by: "alice", backend });
  assert.equal(res.grant, null);
  assert.equal(engine.store.grants().length, 0);
  assert.deepEqual(responses.map((r) => r.response), [{ behavior: "allow" }]);
});

test("intake ask: a decline without a note, and the draft that cannot be read", () => {
  assert.equal(denialMessage("alice", { held: "intake-file" }, "x"), "The maintainer (alice) declined filing this issue. Continue your work and do not run `apm-flow request file` again for this draft.");
  assert.equal(denialMessage("alice", { rule: "unknown" }, "Say so.", { note: "ignored" }), "The maintainer (alice) denied this. Say so.");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-draft-"));
  try {
    const facts = (cmd) => draftFacts(cmd.split(" "), { cwd: work, repo: "acme/widgets", kitRepoName: "kit/apm" });
    assert.match(facts("apm-flow request file --file missing.json").error, /ENOENT/);
    assert.match(facts("apm-flow request file --file -").error, /stdin/);
    assert.match(facts("apm-flow request file --file ../outside.json").error, /outside|ENOENT/);
    fs.writeFileSync(path.join(work, "bad.json"), "[1]");
    assert.match(facts("apm-flow request file --file bad.json").error, /JSON object/);
    assert.match(facts('apm-flow request file --title "$(cat t)"').error, /shell expansion/);
    assert.deepEqual(facts("apm-flow request file --upstream --title T --body B"), { repo: "kit/apm", title: "T", type: null, labels: [], body: "B" });
    assert.equal(facts("apm-flow request file --title T").repo, "acme/widgets");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("intake ask: buildAskRecord of another request has no draft and keeps its pattern", () => {
  const rec = buildAskRecord(bash("npm pack react"), { subject: "npm pack react", rule: "needs:command/npm" }, "claude", Date.now());
  assert.equal(rec.held, undefined);
  assert.equal(rec.draft, undefined);
  assert.equal(rec.pattern, "npm pack *");
});

