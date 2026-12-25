// `apm-flow request file` waits on a permission card for every engine role: the manifest marks it an ask, the
// broker holds it, the card carries the draft, and a decline reaches the run as a message, not a failure.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { answerPermission, brokerRequests, buildAskRecord, denialMessage, notePermission, parseDraftOption } from "../workflow/lib/engine/permissions.mjs";
import { createRun, newRun, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { rolePolicy, compile, POLICY_ROLES } from "../workflow/lib/policy.mjs";
import { draftFacts, draftNoEdit, fileRequest } from "../workflow/lib/request.mjs";

const ROLES = ["implementer", "setup", "verifier", "reviewer", "planner", "supervisor"];
const WAIT_ROLES = ["implementer", "setup", "verifier", "reviewer", "supervisor"];
const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", commands: { test: "npm test", setup: "npm ci" } };
const bash = (command, id = "p1") => ({ id, provider: "claude", name: "Bash", kind: "tool", input: { command } });
const reqFor = (provider, command, id = "p1") => {
  const name = provider === "codex" ? "exec_command" : provider === "agy" ? "run_command" : "Bash";
  return { id, provider, name, kind: "tool", input: { command } };
};
const decideFor = (role, command, extra = {}, provider = "claude") => decide({ run: { role, provider }, policy: rolePolicy({}, role), grants: [], request: reqFor(provider, command), ctx: { ...ctx, ...extra } });
const FILE = "apm-flow request file --file .apm/tmp/draft.json";
const INLINE = "apm-flow request file --title 'Fix parser' --body 'Details' --type Bug --state Triage";
const INLINE_NODE = "node bin/apm-flow.mjs request file --title 'Fix parser' --body 'Details' --type Bug --state Triage --label Area:Kit";

test("intake ask: implementer, setup, verifier, reviewer and brokered supervisor wait for every form; unattended-allow does not settle it", () => {
  for (const role of WAIT_ROLES) {
    for (const command of [INLINE, INLINE_NODE, FILE, "apm-flow request file --upstream --title t --body b", "node bin/apm-flow.mjs request file --file d.json"]) {
      const d = decideFor(role, command);
      assert.deepEqual([d.decision, d.rule, d.held, d.response], ["pending", "rule:intake-file", "intake-file", null], `${role}: ${command}`);
      const unattended = decideFor(role, command, { unattended: true });
      assert.deepEqual([unattended.decision, unattended.held], ["pending", "intake-file"], `${role} unattended: ${command}`);
    }
    // The read-only sub-commands stay allowed, and the ask is neither a deny nor an allow of the manifest.
    assert.equal(decideFor(role, "apm-flow request check --file .apm/tmp/draft.json").decision, "approve", role);
  }
});

test("intake ask: planner approves inline filings for claude, codebuddy, codex and agy with no held reason (#1697 AC-1)", () => {
  const inlineWithTextWords = "apm-flow request file --title 'Mention --file and --upstream' --body 'Not an Epic' --type Bug --state Triage";
  for (const provider of ["claude", "codebuddy", "codex", "agy"]) {
    for (const command of [INLINE, INLINE_NODE, inlineWithTextWords]) {
      const d = decideFor("planner", command, {}, provider);
      assert.equal(d.decision, "approve", `${provider}: ${command}`);
      assert.equal(d.rule, "rule:intake-file inline", `${provider}: ${command}`);
      assert.equal(d.held, undefined, `${provider}: ${command}`);
      assert.equal(d.response?.behavior, "allow", `${provider}: ${command}`);
    }
  }
  assert.equal(decideFor("planner", "apm-flow request check --title t --body b --type Bug --state Triage").decision, "approve");
});

test("intake ask: planner keeps the intake-file card for --file, --upstream, Epic label, redirect or substitution (#1697 AC-2)", () => {
  const heldCases = [
    FILE,
    "apm-flow request file --file=.apm/tmp/draft.json",
    "node bin/apm-flow.mjs request file --file d.json",
    "apm-flow request file --upstream --title t --body b --type Bug --state Triage",
    "apm-flow request file --title t --body b --type Task --state Triage --label Epic",
    "apm-flow request file --title t --body b --type Task --state Triage --label=epic",
    "apm-flow request file --title t --body b --type Task --state Triage --label Area:Kit,Epic",
    'apm-flow request file --title "$(cat notes.md)" --body b --type Bug --state Triage',
    'node bin/apm-flow.mjs request file --title "$(cat notes.md)" --body b --type Bug --state Triage',
    "apm-flow request file --title t --body b --type Bug --state Triage > .apm/tmp/out.txt",
    // An environment prefix can point the write at another repository or identity.
    "GH_REPO=other/repo apm-flow request file --title t --body b --type Bug --state Triage",
    "env GH_REPO=other/repo apm-flow request file --title t --body b --type Bug --state Triage",
    "env GH_TOKEN=x apm-flow request file --title t --body b --type Bug --state Triage",
    "timeout 30 apm-flow request file --title t --body b --type Bug --state Triage",
    "apm-flow request file --repo other/repo --title t --body b --type Bug --state Triage",
    // A data prefix is not a loader name, so the unit stays readable, but it still changes how the filing runs.
    "HTTPS_PROXY=http://proxy.example:8080 apm-flow request file --title t --body b --type Bug --state Triage",
    "CI=1 apm-flow request file --title t --body b --type Bug --state Triage",
  ];
  for (const command of heldCases) {
    const d = decideFor("planner", command);
    assert.deepEqual([d.decision, d.rule, d.held, d.response], ["pending", "rule:intake-file", "intake-file", null], command);
    const unattended = decideFor("planner", command, { unattended: true });
    assert.deepEqual([unattended.decision, unattended.held], ["pending", "intake-file"], `unattended: ${command}`);
  }
  // `request file` files on the repository of its directory: after a `cd` or `pushd` out of the worktree (the primary
  // checkout, a readable kit clone, anywhere) the filing waits on the card. Each line also waits unattended.
  const tail = "apm-flow request file --title t --body b --type Bug --state Triage";
  for (const command of [`cd /r && ${tail}`, `cd .. && ${tail}`, `cd /opt/kit; ${tail}`, `pushd /opt/kit && ${tail}`, `cd ~ && ${tail}`]) {
    for (const extra of [{}, { unattended: true }]) {
      const d = decideFor("planner", command, extra);
      assert.deepEqual([d.decision, d.held], ["pending", "intake-file"], `${JSON.stringify(extra)} ${command}`);
    }
  }
  // A `cd` that stays inside the worktree files on the same repository.
  assert.equal(decideFor("planner", `cd .apm/tmp && ${tail}`).decision, "approve");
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

function setup(t, { cwd = null, role = "planner" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" } });
  let clock = Date.parse("2026-12-22T10:00:00Z");
  const now = () => clock;
  const engine = { dir, config: { commands: { test: "npm test" }, root: dir }, store, now };
  const r = newRun({ repo: "acme/widgets", issue: 98, role, provider: "claude", backend: { kind: "memory" } }, now());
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
  assert.deepEqual(ask.draft, { repo: "local/" + path.basename(dir), title: "Overridden", type: "Bug", labels: ["Area:Kit", "Priority:P1"], body: "Body", file: ".apm/tmp/draft.json", noEdit: "the command sets --title, which is put over the draft file; edit the file instead" });
  assert.equal(responses.length, 0, "the run waits");
  const res = await answerPermission(engine, run, "perm-1", "deny", { by: "alice", backend, note: "Not now: file it by hand." });
  assert.equal(res.answer, "deny");
  assert.deepEqual(responses, [{ id: "perm-1", response: { behavior: "deny", message: "The maintainer (alice) declined filing this issue. Note: Not now: file it by hand. Continue your work and do not run `apm-flow request file` again for this draft." } }]);
  const after = readRun(dir, run);
  assert.notEqual(after.state, "failed");
  assert.equal(after.permissions["perm-1"], "deny");
});

test("a request of an ended run is closed: the answer fails with ENDED and nothing is sent (#1744)", async (t) => {
  const { dir, engine, run, responses, backend } = setup(t);
  await brokerRequests(engine, readRun(dir, run), { requests: [bash(FILE, "perm-end")] }, backend);
  assert.equal(readRun(dir, run).permissions["perm-end"], "pending");
  transition(dir, run, "lost", { note: "timed out after 20 min" }, engine.now());
  const ended = readRun(dir, run);
  assert.equal(ended.permissions["perm-end"], undefined, "the ask is closed with the run");
  await assert.rejects(answerPermission(engine, run, "perm-end", "once", { by: "alice", backend }), { code: "ENDED", message: /ended \(lost\).*not answered/ });
  assert.deepEqual(responses, []);
  assert.equal(filesState(dir).events.read({ kind: "permission.answer" }).length, 0);
  // A record from before the fix: a terminal run that still holds a pending entry.
  updateRun(dir, run, { permissions: { "perm-old": "pending" }, asks: { "perm-old": { at: "2026-12-01T00:00:00Z" } } }, engine.now());
  await assert.rejects(answerPermission(engine, run, "perm-old", "once", { by: "alice", backend }), { code: "ENDED" });
  assert.deepEqual(responses, []);
  assert.equal(readRun(dir, run).permissions["perm-old"], "pending", "nothing is recorded");
  assert.throws(() => notePermission(engine, run, "perm-old", { by: "supervisor", note: "n" }), { code: "ENDED" });
});

test("a run that ends while its answer is sent records no answer and no permission.answer event (#1744)", async (t) => {
  const { dir, engine, run, backend } = setup(t);
  await brokerRequests(engine, readRun(dir, run), { requests: [bash(FILE, "perm-race")] }, backend);
  const racing = { ...backend, async respondToPermission() { transition(dir, run, "lost", { note: "timed out after 20 min" }, engine.now()); } };
  await assert.rejects(answerPermission(engine, run, "perm-race", "once", { by: "alice", backend: racing }), { code: "ENDED", message: /while its answer to request perm-race was sent; the answer is not recorded/ });
  const got = readRun(dir, run);
  assert.equal(got.state, "lost");
  assert.equal(got.permissions["perm-race"], undefined, "the end closed the ask and the answer wrote nothing");
  assert.equal(got.asks["perm-race"], undefined);
  assert.equal(filesState(dir).events.read({ kind: "permission.answer" }).length, 0);
  assert.deepEqual(filesState(dir).events.read({ kind: "permission.resolved" }).map((e) => e.resolution), ["run-lost"]);
});

test("intake ask: Always allow answers once and writes no grant", async (t) => {
  const { dir, engine, run, responses, backend } = setup(t);
  await brokerRequests(engine, readRun(dir, run), { requests: [bash(FILE, "perm-2")] }, backend);
  const res = await answerPermission(engine, run, "perm-2", "always", { by: "alice", backend });
  assert.equal(res.grant, null);
  assert.equal(engine.store.grants().length, 0);
  assert.deepEqual(responses.map((r) => r.response), [{ behavior: "allow" }]);
});

test("intake ask: planner inline filing appends a permission event with run, role, provider, decision, rule and subject (#1697 AC-5)", async (t) => {
  const { dir, engine, run, responses, backend } = setup(t);
  await brokerRequests(engine, readRun(dir, run), { requests: [bash(INLINE, "perm-inline")] }, backend);
  assert.deepEqual(responses, [{ id: "perm-inline", response: { behavior: "allow" } }]);
  const ev = filesState(dir).events.read({ kind: "permission" }).find((e) => e.request === "perm-inline");
  assert.ok(ev, "permission event recorded");
  assert.equal(ev.run, run);
  assert.equal(ev.role, "planner");
  assert.equal(ev.provider, "claude");
  assert.equal(ev.decision, "approve");
  assert.equal(ev.rule, "rule:intake-file inline");
  assert.equal(ev.subject, INLINE);
});

test("intake ask: a filing with no card still refuses size, mode or extra state labels in request file validation (#1697 AC-6)", () => {
  const config = {
    issueTypes: ["Bug", "Feature", "Task"],
    intake: { state: "Triage" },
    labels: [
      { name: "Triage", group: "state" },
      { name: "Backlog", group: "state" },
      { name: "Ready", group: "state" },
      { name: "Priority:P2", group: "priority" },
      { name: "Size:M", group: "size" },
      { name: "Explore", group: "mode" },
      { name: "Area:Kit", group: "area" },
    ],
  };
  let calls = 0;
  const gh = () => { calls += 1; return "{}"; };
  for (const [label, draft] of [
    ["size", { title: "T", body: "B", type: "Bug", state: "Triage", labels: ["Size:M"] }],
    ["mode", { title: "T", body: "B", type: "Bug", state: "Triage", labels: ["Explore"] }],
    ["extra state", { title: "T", body: "B", type: "Bug", state: "Triage", labels: ["Ready"] }],
    ["non-intake state", { title: "T", body: "B", type: "Bug", state: "Ready", labels: [] }],
  ]) {
    const res = fileRequest(draft, { gh, config, repo: "acme/widgets" });
    assert.equal(res.ok, false, label);
    assert.equal(res.stage, "validate", label);
  }
  assert.equal(calls, 0, "no GitHub write attempted");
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
    // --body-file: the text is the body; the same guards as --file apply.
    fs.writeFileSync(path.join(work, "body.md"), "# Body\n\ntext");
    assert.deepEqual(facts("apm-flow request file --title T --body-file body.md --type Bug"), { repo: "acme/widgets", title: "T", type: "Bug", labels: [], body: "# Body\n\ntext" });
    // A real file outside the work folder, and a symlink inside it that points there: both are refused as outside.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "o.md"), "secret");
      fs.symlinkSync(path.join(outside, "o.md"), path.join(work, "link.md"));
      assert.match(facts(`apm-flow request file --title T --body-file ${path.join(outside, "o.md")}`).error, /outside/);
      assert.match(facts("apm-flow request file --title T --body-file link.md").error, /outside/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
    // A directory is not a regular file (a FIFO is refused by the same check, and a test cannot make one without a process).
    fs.mkdirSync(path.join(work, "adir"));
    assert.match(facts("apm-flow request file --title T --body-file adir").error, /not a regular file/);
    assert.match(facts("apm-flow request file --file adir").error, /not a regular file/);
    assert.match(facts("apm-flow request file --title T --body-file -").error, /stdin/);
    assert.match(facts("apm-flow request file --title T --body B --body-file body.md").error, /together/);
    assert.match(facts("apm-flow request file --title T --body-file missing.md").error, /ENOENT/);
    assert.match(draftNoEdit("apm-flow request file --title T --body-file body.md".split(" "), { cwd: work }), /--body-file/);
    fs.writeFileSync(path.join(work, "big.md"), "x".repeat(256 * 1024 + 1));
    assert.match(facts("apm-flow request file --title T --body-file big.md").error, /too large/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// The draft the card shows for a held line, through the engine path (the parse decides what counts as an expansion).
const heldDraft = (command) => buildAskRecord(bash(command), { subject: command, rule: "needs:intake", held: "intake-file" }, "claude", Date.now(), null, { cwd: os.tmpdir(), root: os.tmpdir() }).draft;

test("intake ask: backticks and $ inside single quotes are literal text, so the draft is readable (#1738 AC-1)", () => {
  const d = heldDraft("apm-flow request file --title 'T' --body 'run `npm test` and pay $5' --type Bug --state Triage");
  assert.equal(d.error, undefined);
  assert.equal(d.title, "T");
  assert.equal(d.body, "run `npm test` and pay $5");
  assert.equal(d.type, "Bug");
  const dq = heldDraft(`apm-flow request file --title "no \\$x here" --body "plain text"`);
  assert.equal(dq.body, "plain text");
});

test("intake ask: a real expansion still gives the shell expansion error (#1738 AC-2)", () => {
  for (const cmd of [
    "apm-flow request file --title T --body $x",
    "apm-flow request file --title T --body $?",
    "apm-flow request file --title T --body $((1+2))",
    `apm-flow request file --title T --body "$(cat t)"`,
    `apm-flow request file --title T --body "pay $x"`,
    "apm-flow request file --title T --body \"run `id`\"",
    `apm-flow request file --title T --body 'a'"$x"`,
    "apm-flow request file --title T --body $'a'",
  ]) {
    assert.match(heldDraft(cmd).error ?? "", /shell expansion/, cmd);
  }
});

test("intake ask: a line with two units that name request file shows the error and the raw command, not an empty draft (#1738 review)", () => {
  for (const cmd of [
    `echo request file && apm-flow request file --title "$(id)" --type Bug --state Triage`,
    "echo request file && apm-flow request file --title T --type Bug --state Triage",
  ]) {
    assert.match(heldDraft(cmd).error ?? "", /shell expansion/, cmd);
  }
  assert.equal(heldDraft("echo hi && apm-flow request file --title T --type Bug --state Triage").title, "T");
});

test("intake ask: a line that does not parse keeps the any-$-or-backtick refusal (#1738 AC-3)", () => {
  assert.match(heldDraft("apm-flow request file --title 'open $x").error ?? "", /shell expansion/);
  const facts = draftFacts(["apm-flow", "request", "file", "--title", "a`b"], { cwd: os.tmpdir() });
  assert.match(facts.error, /shell expansion/);
});

test("intake ask: an unquoted glob or leading ~ is a shell expansion; quoted, escaped and non-leading forms are text (#1906)", () => {
  const base = "apm-flow request file --type Bug --state Triage";
  for (const arg of ["--title fix*", "--title fix?", "--title 'a'[ab]", "--title 'fix'*", `--title "fix"*`, "--title *'fix'", "--title \\a*", "--file ~/d.json", "--file ~user/d.json", `--file ~/"d.json"`, "--title ~"]) {
    assert.match(heldDraft(`${base} ${arg}`).error ?? "", /shell expansion/, arg);
  }
  for (const arg of ["--title 'fix*'", `--title "fix? [a] ~/x"`, `--title 'don'\\''t use *?'`, "--title fix\\*", "--title HEAD~1", "--title ''~"]) {
    assert.equal(heldDraft(`${base} ${arg}`).error, undefined, arg);
  }
  assert.equal(heldDraft(`${base} --title 'a b*'`).title, "a b*");
  assert.equal(heldDraft(`${base} --title \\~/x`).title, "~/x");
});

test("intake ask: a line that does not parse refuses an unquoted glob or leading ~ (#1906)", () => {
  assert.match(heldDraft("apm-flow request file --title 'open fix*").error ?? "", /shell expansion/);
  assert.match(heldDraft("apm-flow request file --file ~/d.json --title 'open").error ?? "", /shell expansion/);
  const facts = (w) => draftFacts(["apm-flow", "request", "file", "--title", w], { cwd: os.tmpdir() });
  for (const w of ["fix*", "fix?", "a[b", "~/d.json"]) assert.match(facts(w).error, /shell expansion/, w);
  assert.equal(facts("HEAD~1").error, undefined);
  assert.match(draftNoEdit(["apm-flow", "request", "file", "--file", "~/d.json"], { cwd: os.tmpdir() }) ?? "", /expansion/);
});

test("intake ask: buildAskRecord of another request has no draft and keeps its pattern", () => {
  const rec = buildAskRecord(bash("npm pack react"), { subject: "npm pack react", rule: "needs:command/npm" }, "claude", Date.now());
  assert.equal(rec.held, undefined);
  assert.equal(rec.draft, undefined);
  assert.equal(rec.pattern, "npm pack *");
});

// A work directory with a draft file, and a run that waits on `command`.
async function held(t, command, { draft = { title: "T", body: "B", type: "Bug", labels: ["Area:Kit"], state: "Triage" }, link = null, role = "implementer" } = {}) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-edit-")));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(path.join(work, ".apm", "tmp"), { recursive: true });
  const file = path.join(work, ".apm", "tmp", "draft.json");
  if (link) fs.symlinkSync(link, file);
  else fs.writeFileSync(file, JSON.stringify(draft));
  const s = setup(t, { cwd: work, role });
  await brokerRequests(s.engine, readRun(s.dir, s.run), { requests: [bash(command, "perm-e")] }, s.backend);
  return { ...s, work, file, read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}

test("intake edit: the edit goes into the draft file, other keys stay, then the agent gets allow", async (t) => {
  const h = await held(t, FILE);
  assert.equal(readRun(h.dir, h.run).asks["perm-e"].draft.noEdit, null);
  const res = await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, draft: { title: "New title", labels: ["Priority:P1"], body: "New body" } });
  assert.equal(res.answer, "once");
  assert.deepEqual(h.read(), { title: "New title", body: "New body", type: "Bug", labels: ["Priority:P1"], state: "Triage" });
  assert.deepEqual(h.responses.map((r) => r.response), [{ behavior: "allow" }]);
  assert.equal(readRun(h.dir, h.run).permissions["perm-e"], "approve");
});

test("intake edit: refused, with nothing written, for every line or answer that is not an editable filing", async (t) => {
  const edit = { title: "X" };
  const cases = [
    [FILE + " --title Over", "once", "NO_EDIT"],
    [FILE + " --body Over", "once", "NO_EDIT"],
    [FILE + " --type Bug", "once", "NO_EDIT"],
    [FILE + " --label A", "once", "NO_EDIT"],
    ["apm-flow request file --file .apm/tmp/draft.json --note $HOME", "once", "NO_EDIT"],
    ["apm-flow request file --title T", "once", "NO_EDIT"],
    ["apm-flow request file --file ../outside.json", "once", "NO_EDIT"],
    [FILE, "deny", "INVALID_ANSWER"],
    [FILE, "always", "INVALID_ANSWER"],
  ];
  for (const [command, answer, code] of cases) {
    const h = await held(t, command);
    const before = fs.readFileSync(h.file, "utf8");
    await assert.rejects(answerPermission(h.engine, h.run, "perm-e", answer, { by: "alice", backend: h.backend, draft: edit }), { code }, `${answer}: ${command}`);
    assert.equal(fs.readFileSync(h.file, "utf8"), before, command);
    assert.equal(h.responses.length, 0, command);
    assert.equal(readRun(h.dir, h.run).permissions["perm-e"], "pending", command);
  }
});

test("intake edit: a draft file that is a symlink out of the work directory is not written", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-out-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const target = path.join(outside, "target.json");
  fs.writeFileSync(target, JSON.stringify({ title: "Outside" }));
  const h = await held(t, FILE, { link: target });
  const ask = readRun(h.dir, h.run).asks["perm-e"];
  assert.match(ask.draft.error, /outside the working directory/);
  assert.match(ask.draft.noEdit, /outside the working directory/);
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, draft: { title: "X" } }), { code: "NO_EDIT" });
  assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).title, "Outside");
});

test("intake edit: an edit that is not a title, type, labels and body object is refused", async (t) => {
  for (const bad of [{ title: 1 }, { labels: "a" }, { body: null }, { state: "Ready" }, [1]]) {
    const h = await held(t, FILE);
    await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, draft: bad }), { code: "INVALID_DRAFT" }, JSON.stringify(bad));
    assert.equal(h.read().title, "T");
    assert.equal(h.responses.length, 0);
  }
});

test("intake edit: a draft that changed after the card was drawn is DRAFT_CHANGED, nothing is sent, and the card refreshes", async (t) => {
  const h = await held(t, FILE);
  for (const [draft, title] of [[null, "Changed by the agent"], [{ title: "Mine" }, "Changed again"]]) {
    fs.writeFileSync(h.file, JSON.stringify({ title, body: "B" }));
    await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, draft }), { code: "DRAFT_CHANGED" });
    assert.equal(h.responses.length, 0);
    assert.equal(h.read().title, title);
    assert.equal(readRun(h.dir, h.run).asks["perm-e"].draft.title, title);
  }
  // The refreshed card is current, so the next answer goes through.
  await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, draft: { title: "Mine" } });
  assert.equal(h.read().title, "Mine");
  assert.deepEqual(h.responses.map((r) => r.response), [{ behavior: "allow" }]);
});

test("intake edit: the draft the board showed pins the answer, also after an earlier refusal refreshed the ask (review 1)", async (t) => {
  const h = await held(t, FILE);
  const shown = readRun(h.dir, h.run).asks["perm-e"].draft;
  fs.writeFileSync(h.file, JSON.stringify({ title: "Agent changed it", body: "B" }));
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, shown }), { code: "DRAFT_CHANGED" });
  assert.equal(readRun(h.dir, h.run).asks["perm-e"].draft.title, "Agent changed it", "the ask now holds the new draft");
  // The board still shows the old draft: the second click is refused too, with or without an edit.
  for (const draft of [null, { title: "Mine" }]) {
    await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, shown, draft }), { code: "DRAFT_CHANGED" });
  }
  assert.equal(h.responses.length, 0);
  assert.equal(h.read().title, "Agent changed it");
  // After the redraw the board sends the new draft and the answer goes through.
  await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, shown: readRun(h.dir, h.run).asks["perm-e"].draft });
  assert.deepEqual(h.responses.map((r) => r.response), [{ behavior: "allow" }]);
});

test("intake edit: a run with no working directory has no edit, and the card says why (review 2)", async (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.dir, ".apm", "tmp"), { recursive: true });
  const file = path.join(s.dir, ".apm", "tmp", "draft.json");
  fs.writeFileSync(file, JSON.stringify({ title: "In the checkout" }));
  await brokerRequests(s.engine, readRun(s.dir, s.run), { requests: [bash(FILE, "perm-n")] }, s.backend);
  const draft = readRun(s.dir, s.run).asks["perm-n"].draft;
  assert.equal(draft.title, "In the checkout", "still read from the repository");
  assert.equal(draft.noEdit, "the run has no working directory, so its draft cannot be edited");
  await assert.rejects(answerPermission(s.engine, s.run, "perm-n", "once", { by: "alice", backend: s.backend, draft: { title: "X" } }), { code: "NO_EDIT" });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).title, "In the checkout");
});

test("intake edit: a line that changes directory before it files shows an error and has no edit (review 4)", async (t) => {
  // (A subshell `(cd x && …)` is not an intake ask at all: the broker holds it as an unknown command, with no draft.)
  for (const command of [`cd notes && ${FILE}`, `pushd notes; ${FILE}`]) {
    const h = await held(t, command);
    const cur = readRun(h.dir, h.run);
    const draft = cur.asks["perm-e"].draft;
    assert.match(draft.error, /changes directory/, command);
    assert.match(draft.noEdit, /changes directory/, command);
    await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, draft: { title: "X" } }), { code: "NO_EDIT" }, command);
    assert.equal(h.read().title, "T", command);
  }
});

test("intake edit: the card shows the edit after it was written, so a retry after a failed delivery passes (review 5)", async (t) => {
  const h = await held(t, FILE);
  let fail = true;
  const backend = { ...h.backend, async respondToPermission(handle, id, response) { if (fail) throw new Error("socket closed"); return h.backend.respondToPermission(handle, id, response); } };
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend, draft: { title: "Edited" } }), /socket closed/);
  assert.equal(h.read().title, "Edited");
  const ask = readRun(h.dir, h.run).asks["perm-e"];
  assert.equal(ask.draft.title, "Edited");
  fail = false;
  await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend, shown: ask.draft });
  assert.deepEqual(h.responses.map((r) => r.response), [{ behavior: "allow" }]);
});

test("intake edit: a decline needs no draft check and gives the note", async (t) => {
  const h = await held(t, FILE);
  fs.writeFileSync(h.file, JSON.stringify({ title: "Changed" }));
  await answerPermission(h.engine, h.run, "perm-e", "deny", { by: "alice", backend: h.backend, note: "Later." });
  assert.match(h.responses[0].response.message, /Note: Later\./);
  assert.notEqual(readRun(h.dir, h.run).state, "failed");
});

test("intake edit: a draft on a non-intake ask is refused", async (t) => {
  const s = setup(t);
  await brokerRequests(s.engine, readRun(s.dir, s.run), { requests: [bash("npm pack react", "perm-n")] }, s.backend);
  await assert.rejects(answerPermission(s.engine, s.run, "perm-n", "once", { by: "alice", backend: s.backend, draft: { title: "X" } }), { code: "INVALID_ANSWER" });
  assert.equal(s.responses.length, 0);
});

test("intake edit: the engine permission usage line names --draft, and the option parses to an object or INVALID_DRAFT", () => {
  assert.match(fs.readFileSync(new URL("../workflow/lib/cli/engine.mjs", import.meta.url), "utf8"), /permission <run\|supervisor> <request> deny\|once\|always \[--by <who>\] \[--note <text>\] \[--draft '<json>'.*\[--shown '<json>'/);
  assert.equal(parseDraftOption(null), null);
  assert.deepEqual(parseDraftOption('{"title":"T"}'), { title: "T" });
  assert.throws(() => parseDraftOption("{"), { code: "INVALID_DRAFT" });
});

test("intake edit: writeIntakeDraft keeps a file of the limit and refuses a larger edit", async (t) => {
  const h = await held(t, FILE);
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", backend: h.backend, draft: { body: "x".repeat(300 * 1024) } }), { code: "INVALID_DRAFT" });
  assert.equal(h.read().body, "B");
});

