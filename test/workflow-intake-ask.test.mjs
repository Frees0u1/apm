// `apm-flow request file` of a worker run: the manifest marks it an ask and the broker holds it, but the engine keeps a
// copy of the draft, answers the agent at once and files the issue itself after the maintainer approves. A decline is a
// record, not a failure.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { answerPermission, brokerRequests, buildAskRecord, denialMessage, formatPermissionAnswer, notePermission, onPermission, parseDraftOption } from "../workflow/lib/engine/permissions.mjs";
import { HELD_TEXT, heldFilings, readFilings } from "../workflow/lib/engine/filings.mjs";
import { pendingPermissions } from "../workflow/lib/engine/panel.mjs";
import { createRun, newRun, readRun, transition, updateRun } from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { rolePolicy, compile, POLICY_ROLES } from "../workflow/lib/policy.mjs";
import { draftFacts, fileRequest } from "../workflow/lib/request.mjs";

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
const KIT = path.resolve(import.meta.dirname, "..", "bin", "apm-flow.mjs");
const INLINE_NODE = `node ${KIT} request file --title 'Fix parser' --body 'Details' --type Bug --state Triage --label Area:Kit`;
// A bin/apm-flow.mjs in the worktree is not the kit script: it is no apm-flow command for the inline approval.
const INLINE_WORKTREE = "node bin/apm-flow.mjs request file --title 'Fix parser' --body 'Details' --type Bug --state Triage --label Area:Kit";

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
  for (const provider of ["claude", "codebuddy", "codex", "agy"]) {
    const d = decideFor("planner", INLINE_WORKTREE, {}, provider);
    assert.notEqual(d.decision, "approve", provider);
    assert.notEqual(d.rule, "rule:intake-file inline", provider);
  }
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
      assert.ok(ask.includes("Bash(apm-flow request file:*)"), `${provider}/${role}`);
    }
  }
  // Codex and agy: no allow covers it either (the broker answers).
  for (const provider of ["codex", "agy"]) for (const role of POLICY_ROLES) {
    const out = compile({}, role, provider, { worktree: "/w", repo: "/r", state: "/s", home: "/h" });
    const text = JSON.stringify(out.settings ?? out.rules ?? "");
    assert.ok(!/request file/.test(text), `${provider}/${role}`);
  }
});

const FILE_CONFIG = {
  issueTypes: ["Bug", "Feature", "Task"],
  intake: { state: "Triage", guidance: "" },
  submit: { language: "en" },
  dependsPattern: "Depends on #(\\d+)",
  labels: [
    { name: "Triage", group: "state" },
    { name: "Backlog", group: "state" },
    { name: "Priority:P1", group: "priority" },
    { name: "Area:Kit", group: "area" },
    { name: "Epic", group: "mode" },
  ],
};

// A fake gh over an in-memory repository: no real network.
function fakeRepo() {
  const issues = [];
  const calls = [];
  const gh = (args, input) => {
    calls.push({ args, input });
    const a = args.join(" ");
    if (a.startsWith("api user")) return "bot";
    if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
      const p = JSON.parse(input);
      const n = 100 + issues.length;
      issues.push({ number: n, html_url: `https://github.com/acme/widgets/issues/${n}`, title: p.title, body: p.body, labels: p.labels, type: p.type ?? null });
      return JSON.stringify({ number: n, html_url: `https://github.com/acme/widgets/issues/${n}` });
    }
    if (args[1] === "graphql") {
      const n = Number(args.find((x) => x.startsWith("number=")).slice(7));
      const i = issues.find((x) => x.number === n);
      return JSON.stringify({ data: { repository: { issue: { number: i.number, url: i.html_url, title: i.title, state: "OPEN", body: i.body, issueType: i.type ? { name: i.type } : null, labels: { nodes: i.labels.map((name) => ({ name })) }, milestone: null, parent: null, projectItems: { nodes: [] } } } } });
    }
    if (args[0] === "api" && String(args[1]).includes("/issues?")) return JSON.stringify([issues]);
    throw new Error(`unexpected gh call: ${a}`);
  };
  return { gh, issues, calls };
}

function setup(t, { cwd = null, role = "planner" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-home-"));
  t.after(() => [dir, home].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" } });
  let clock = Date.parse("2026-12-22T10:00:00Z");
  const now = () => clock;
  const repo = fakeRepo();
  const engine = { dir, config: { ...FILE_CONFIG, commands: { test: "npm test" }, root: dir }, store, now, filingGh: async () => repo.gh };
  const r = newRun({ repo: "acme/widgets", issue: 98, role, provider: "claude", backend: { kind: "memory" } }, now());
  createRun(dir, r, now());
  transition(dir, r.run, "starting", {}, now());
  transition(dir, r.run, "running", { backend: { kind: "memory", agentId: "mem-1" }, ...(cwd ? { cwd } : {}) }, now());
  const responses = [];
  const backend = { kind: "memory", async respondToPermission(handle, id, response) { responses.push({ id, response }); } };
  return { dir, engine, run: r.run, responses, backend, repo };
}

// A work directory with a draft file, and a run of `role` that asked to file with `command`.
async function held(t, command, { draft = { title: "T", body: "B", type: "Bug", labels: ["Area:Kit"], state: "Triage" }, role = "implementer", cwd = true } = {}) {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-wt-")));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(path.join(work, ".apm", "tmp"), { recursive: true });
  fs.writeFileSync(path.join(work, ".apm", "tmp", "draft.json"), JSON.stringify(draft));
  const s = setup(t, { cwd: cwd ? work : null, role });
  await brokerRequests(s.engine, readRun(s.dir, s.run), { requests: [bash(command, "perm-e")] }, s.backend);
  return { ...s, work, filings: () => readFilings(filesState(s.dir)) };
}

test("held filing: a verifier's request file is answered at once, its run stays running with no ask, and the draft is kept (#1903 AC-1, AC-5)", async (t) => {
  const h = await held(t, `${FILE} --title "Overridden" --label Priority:P1`, { role: "verifier" });
  const cur = readRun(h.dir, h.run);
  // On main the request stays pending and the run goes `waiting`.
  assert.equal(cur.state, "running");
  assert.equal(cur.permissions["perm-e"], "deny");
  assert.deepEqual(cur.asks ?? {}, {});
  assert.deepEqual(h.responses, [{ id: "perm-e", response: { behavior: "deny", message: HELD_TEXT } }]);
  const [f] = h.filings();
  assert.equal(f.status, "held");
  assert.deepEqual([f.run, f.request, f.role, f.repo, f.upstream], [h.run, "perm-e", "verifier", `local/${path.basename(h.dir)}`, false]);
  assert.deepEqual(f.draft, { title: "Overridden", body: "B", type: "Bug", labels: ["Area:Kit", "Priority:P1"], state: "Triage" });
  assert.match(f.requestId, /^[0-9a-f-]{36}$/);
  const events = filesState(h.dir).events.read({ kind: "filing.held" });
  assert.equal(events.length, 1);
  assert.equal(filesState(h.dir).signals.all().filter((s) => s.kind === "permission").length, 1, "the maintainer sees a signal");
});

test("held filing: implementer, reviewer and an inline filing are held the same way", async (t) => {
  for (const [role, command] of [["implementer", FILE], ["reviewer", FILE], ["implementer", "apm-flow request file --upstream --title T --body B"]]) {
    const h = await held(t, command, { role });
    assert.equal(readRun(h.dir, h.run).state, "running", `${role}: ${command}`);
    assert.equal(h.filings().length, 1, `${role}: ${command}`);
    assert.deepEqual(h.responses.map((r) => r.response.message), [HELD_TEXT], `${role}: ${command}`);
  }
});

test("held filing: a second tick over the same request neither answers nor records again", async (t) => {
  const h = await held(t, FILE);
  await brokerRequests(h.engine, readRun(h.dir, h.run), { requests: [bash(FILE, "perm-e")] }, h.backend);
  assert.equal(h.responses.length, 1);
  assert.equal(h.filings().length, 1);
});

test("held filing: a failed send of the held answer, then a decline, then the next pass: the decline stays and nothing is held again", async (t) => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-intake-wt-")));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(path.join(work, ".apm", "tmp"), { recursive: true });
  fs.writeFileSync(path.join(work, ".apm", "tmp", "draft.json"), JSON.stringify({ title: "T", body: "B", type: "Bug", state: "Triage" }));
  const s = setup(t, { cwd: work, role: "verifier" });
  const broken = { ...s.backend, async respondToPermission() { throw new Error("socket closed"); } };
  await brokerRequests(s.engine, readRun(s.dir, s.run), { requests: [bash(FILE, "perm-e")] }, broken);
  assert.equal(readFilings(filesState(s.dir)).length, 1);
  await answerPermission(s.engine, s.run, "perm-e", "deny", { by: "alice", note: "No." });
  await brokerRequests(s.engine, readRun(s.dir, s.run), { requests: [bash(FILE, "perm-e")] }, s.backend);
  const [f] = readFilings(filesState(s.dir));
  assert.deepEqual([readFilings(filesState(s.dir)).length, f.status, f.note], [1, "declined", "No."]);
  assert.equal(filesState(s.dir).events.read({ kind: "filing.held" }).length, 1);
  assert.deepEqual(s.responses.map((r) => r.response.message), [HELD_TEXT], "the agent still gets the held answer once the send works");
  assert.equal(heldFilings(filesState(s.dir)).length, 0);
});

test("held filing: an epic whose items stop part way stays held, and the same answer finds the epic by the stored request id", async (t) => {
  const h = await held(t, FILE, { draft: { title: "Epic", body: "B", type: "Task", state: "Triage", items: [{ key: "a", title: "Item A", body: "A" }, { key: "b", title: "Item B", body: "B" }] } });
  const gh = h.engine.filingGh;
  let broken = true;
  h.engine.filingGh = async () => { const inner = await gh(); return (args, input) => { if (broken && h.repo.issues.length >= 2) throw new Error("boom"); return inner(args, input); }; };
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" }), { code: "FILING_FAILED", message: /filing the items stopped/ });
  const [f] = h.filings();
  assert.equal(f.status, "held");
  assert.match(f.deliveryError.message, /filing the items stopped/);
  const epicCount = h.repo.issues.filter((i) => i.title === "Epic").length;
  assert.equal(epicCount, 1);
  // The same answer again resumes fileEpic with the stored request id: it finds the epic by its marker (this fake cannot
  // create child issues, so it stops at the items again).
  broken = false;
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" }), { code: "FILING_FAILED" });
  assert.equal(h.repo.issues.filter((i) => i.title === "Epic").length, 1, "the epic is found by its marker, not created again");
  assert.equal(h.filings()[0].status, "held");
});

test("held filing: the board and `engine asks` list it in the Ask shape, also after the run ended", async (t) => {
  const h = await held(t, FILE);
  transition(h.dir, h.run, "lost", { note: "timed out" }, h.engine.now());
  const asks = pendingPermissions([], null, [], heldFilings(filesState(h.dir)));
  assert.equal(asks.length, 1);
  assert.deepEqual([asks[0].run, asks[0].request, asks[0].role, asks[0].held, asks[0].pattern], [h.run, "perm-e", "implementer", "intake-file", null]);
  assert.deepEqual(asks[0].draft, { repo: `local/${path.basename(h.dir)}`, title: "T", type: "Bug", labels: ["Area:Kit"], body: "B" });
});

test("held filing: `once` after the run ended files the issue with the stored draft, and a repeated answer files no second issue (#1903 AC-2)", async (t) => {
  const h = await held(t, FILE);
  transition(h.dir, h.run, "lost", { note: "timed out after 20 min" }, h.engine.now());
  const res = await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" });
  assert.deepEqual([res.answer, res.number], ["once", 100]);
  assert.equal(h.repo.issues.length, 1);
  assert.equal(h.repo.issues[0].title, "T");
  assert.match(h.repo.issues[0].body, /<!-- apm:request [0-9a-f-]{36} -->/);
  const [f] = h.filings();
  assert.deepEqual([f.status, f.number], ["filed", 100]);
  assert.equal(filesState(h.dir).events.read({ kind: "filing.filed" }).length, 1);
  assert.equal(heldFilings(filesState(h.dir)).length, 0);
  const again = await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" });
  assert.deepEqual([again.number, again.again], [100, true]);
  assert.equal(h.repo.issues.length, 1);
  assert.equal(formatPermissionAnswer(res, `run ${h.run}`), `filed #100 for request perm-e of run ${h.run}`);
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "deny", { by: "alice" }), { code: "NOT_PENDING" });
  assert.equal(h.responses.length, 1, "the agent is told once, when the engine holds the filing");
});

test("held filing: an edit goes over the stored draft; other keys stay, and the file in the worktree is not touched", async (t) => {
  const h = await held(t, FILE);
  const file = path.join(h.work, ".apm", "tmp", "draft.json");
  const before = fs.readFileSync(file, "utf8");
  await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", draft: { title: "New title", labels: ["Priority:P1"], body: "New body" } });
  assert.deepEqual(h.repo.issues.map((i) => [i.title, i.labels, i.type]), [["New title", ["Triage", "Priority:P1"], "Bug"]]);
  assert.match(h.repo.issues[0].body, /^New body/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("held filing: a bad edit, `always`, a question answer and a draft on a decline are refused and the filing stays held", async (t) => {
  for (const [answer, draft, code] of [["once", { title: 1 }, "INVALID_DRAFT"], ["once", { labels: "a" }, "INVALID_DRAFT"], ["once", { state: "Ready" }, "INVALID_DRAFT"], ["once", [1], "INVALID_DRAFT"], ["once", { body: "x".repeat(300 * 1024) }, "INVALID_DRAFT"], ["always", null, "INVALID_ANSWER"], ["deny", { title: "X" }, "INVALID_ANSWER"]]) {
    const h = await held(t, FILE);
    await assert.rejects(answerPermission(h.engine, h.run, "perm-e", answer, { by: "alice", draft }), { code }, `${answer} ${JSON.stringify(draft)}`);
    assert.equal(heldFilings(filesState(h.dir)).length, 1);
    assert.equal(h.repo.issues.length, 0);
  }
});

test("held filing: two answers at the same time file one issue", async (t) => {
  const h = await held(t, FILE);
  const answers = await Promise.allSettled([answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" }), answerPermission(h.engine, h.run, "perm-e", "once", { by: "bob" })]);
  assert.deepEqual(answers.map((a) => a.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(answers.find((a) => a.status === "rejected").reason.code, "NOT_PENDING");
  assert.equal(h.repo.issues.length, 1);
});

test("held filing: --upstream files on the kit repository with the kit's config and the environment lines", async (t) => {
  const h = await held(t, "apm-flow request file --upstream --title T --body B --type Bug --state Triage");
  const [f] = h.filings();
  assert.equal(f.upstream, true);
  const kitConfig = fs.readFileSync(new URL("../.github/apm/config.yml", import.meta.url), "utf8");
  const gh = h.engine.filingGh;
  h.engine.filingGh = async () => {
    const inner = await gh();
    return (args, input) => {
      return args.some((a) => /contents\//.test(a)) ? kitConfig : inner(args, input);
    };
  };
  await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" });
  const post = h.repo.calls.find((c) => c.input !== undefined);
  assert.ok(post.args.some((a) => a === `repos/${f.repo}/issues`));
  assert.match(JSON.parse(post.input).body, /### Environment/);
});

test("held filing: `engine permission` answers it through the CLI with no agent connection", async (t) => {
  const { runEngineActionCli } = await import("../workflow/lib/engine/cli.mjs");
  const h = await held(t, FILE);
  transition(h.dir, h.run, "lost", { note: "timed out" }, h.engine.now());
  const call = (answer, extra = {}) => runEngineActionCli({ sub: "permission", id: h.run, request: "perm-e", answer, dir: h.dir, root: h.dir, by: "alice", option: (name, def) => extra[name] ?? def, flag: () => false, fail: (m) => { throw new Error(m); }, connect: async () => { throw new Error("no agent connection"); }, loadConfig: () => h.engine.config, store: h.engine.store, filingGh: h.engine.filingGh });
  await assert.rejects(call("always"), /no grant/);
  assert.equal(await call("once", { "--draft": '{"title":"Via CLI"}' }), `filed #100 for request perm-e of run ${h.run}`);
  assert.deepEqual(h.repo.issues.map((i) => i.title), ["Via CLI"]);
});

for (const provider of ["claude", "agy"]) {
  test(`held filing (${provider}): a supervisor filing is held, then \`engine permission supervisor\` files it with no agent connection and no live session, once (#1939 AC-3)`, async (t) => {
    const { runEngineActionCli } = await import("../workflow/lib/engine/cli.mjs");
    const { brokerSupervisor } = await import("../workflow/lib/engine/supervisor-agent.mjs");
    const { setMode } = await import("../workflow/lib/supervisor-mode.mjs");
    const { editSession } = await import("../workflow/lib/supervisor-session.mjs");
    const s = setup(t);
    fs.mkdirSync(path.join(s.dir, ".apm", "tmp"), { recursive: true });
    fs.writeFileSync(path.join(s.dir, ".apm", "tmp", "draft.json"), JSON.stringify({ title: "From the supervisor", body: "B", type: "Bug", labels: ["Area:Kit"], state: "Triage" }));
    setMode(s.dir, "copilot", { by: "alice", now: s.engine.now() });
    editSession(s.dir, (cur) => ({ ...(cur || {}), agent: { agentId: "sup", provider } }), s.engine.now());
    const request = { id: "perm-s", name: provider === "agy" ? "run_command" : "Bash", kind: "tool", input: { command: FILE }, ...(provider === "agy" ? { actions: [{ id: "deny-once", behavior: "deny" }] } : {}) };
    const sent = [];
    await brokerSupervisor(s.engine, { handle: { agentId: "sup" }, view: { labels: { "apm.role": "supervisor" }, requests: [request] } }, { respondToPermission: async (h, id, response) => sent.push(response) });
    assert.deepEqual(sent.map((r) => r.message), [HELD_TEXT]);
    assert.equal(sent[0].selectedActionId, provider === "agy" ? "deny-once" : undefined);
    assert.equal(heldFilings(filesState(s.dir)).length, 1);
    // The supervisor session is gone and no agent connection exists.
    const call = (answer) => runEngineActionCli({ sub: "permission", id: "supervisor", request: "perm-s", answer, dir: s.dir, root: s.dir, by: "alice", option: (name, def) => def, flag: () => false, fail: (m) => { throw new Error(m); }, connect: async () => { throw new Error("no agent connection"); }, loadConfig: () => s.engine.config, store: s.engine.store, filingGh: s.engine.filingGh });
    assert.equal(await call("once"), "filed #100 for request perm-s of the supervisor");
    assert.equal(await call("once"), "filed #100 (it was already filed) for request perm-s of the supervisor");
    assert.deepEqual(s.repo.issues.map((i) => i.title), ["From the supervisor"]);
    assert.equal(filesState(s.dir).events.read({ kind: "filing.filed" }).length, 1);
    assert.equal(heldFilings(filesState(s.dir)).length, 0);
  });
}

test("held filing: the supervisor cannot answer it", async (t) => {
  const h = await held(t, FILE);
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "supervisor:abc", resolutionBy: "supervisor" }), { code: "INVALID_ANSWER" });
  assert.equal(h.repo.issues.length, 0);
});

test("held filing: `deny --note` closes it with filing.declined and sends nothing to the ended run (#1903 AC-3)", async (t) => {
  const h = await held(t, FILE);
  transition(h.dir, h.run, "lost", { note: "timed out" }, h.engine.now());
  const res = await answerPermission(h.engine, h.run, "perm-e", "deny", { by: "alice", note: "Not now." });
  assert.equal(res.answer, "deny");
  assert.equal(formatPermissionAnswer(res, `run ${h.run}`), `declined the filing perm-e of run ${h.run}`);
  assert.equal(h.responses.length, 1, "only the held answer of the broker");
  const [f] = h.filings();
  assert.deepEqual([f.status, f.by, f.note], ["declined", "alice", "Not now."]);
  assert.deepEqual(filesState(h.dir).events.read({ kind: "filing.declined" }).map((e) => [e.by, e.note]), [["alice", "Not now."]]);
  assert.equal(h.repo.issues.length, 0);
  assert.equal(heldFilings(filesState(h.dir)).length, 0);
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" }), { code: "NOT_PENDING" });
});

test("held filing: when GitHub or the identity fails the filing stays held with a deliveryError, and the same answer files it later", async (t) => {
  const h = await held(t, FILE);
  let broken = true;
  const gh = h.engine.filingGh;
  h.engine.filingGh = async () => { if (broken) throw new Error("no bot identity"); return gh(); };
  await assert.rejects(answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice", draft: { title: "Edited" } }), { code: "FILING_FAILED", message: /no bot identity/ });
  const [f] = h.filings();
  assert.equal(f.status, "held");
  assert.equal(f.deliveryError.message, "no bot identity");
  assert.equal(f.draft.title, "Edited", "the edit is kept for the retry");
  broken = false;
  await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" });
  assert.deepEqual(h.repo.issues.map((i) => i.title), ["Edited"]);
  assert.equal(h.filings()[0].deliveryError, null);
});

test("held filing: a retry after an uncertain create finds the issue by its stored request id and files no second one", async (t) => {
  const h = await held(t, FILE);
  const [f] = h.filings();
  // The first attempt created the issue but the engine lost the answer: the marker is on GitHub.
  fileRequest(f.draft, { gh: h.repo.gh, config: h.engine.config, repo: f.repo, requestId: f.requestId });
  assert.equal(h.repo.issues.length, 1);
  const res = await answerPermission(h.engine, h.run, "perm-e", "once", { by: "alice" });
  assert.equal(res.number, 100);
  assert.equal(h.repo.issues.length, 1);
});

test("held filing: an unreadable draft is denied at once with the reason and nothing is held (#1903 AC-4)", async (t) => {
  const cases = [
    ["apm-flow request file --file missing.json", /ENOENT/],
    ["apm-flow request file --file -", /stdin/],
    ["apm-flow request file --file ../outside.json", /outside|ENOENT/],
    ['apm-flow request file --title "$(cat t)"', /shell expansion/],
    [`cd notes && ${FILE}`, /changes directory/],
  ];
  for (const [command, why] of cases) {
    const h = await held(t, command);
    assert.equal(h.filings().length, 0, command);
    assert.equal(h.responses.length, 1, command);
    assert.equal(h.responses[0].response.behavior, "deny", command);
    assert.match(h.responses[0].response.message, why, command);
    assert.match(h.responses[0].response.message, /^The engine cannot read this filing: /, command);
    assert.equal(readRun(h.dir, h.run).state, "running", command);
  }
  const none = await held(t, FILE, { cwd: false });
  assert.equal(none.filings().length, 0);
  assert.match(none.responses[0].response.message, /no working directory/);
});

test("held filing: a draft the privacy check refuses is denied at once with the category, and a generic temp path is held", async (t) => {
  const refused = await held(t, "apm-flow request file --title T --body 'log in /var/folders/ab/T/x.log' --type Bug --state Triage");
  assert.equal(refused.filings().length, 0);
  assert.equal(refused.responses.length, 1);
  assert.equal(refused.responses[0].response.behavior, "deny");
  assert.match(refused.responses[0].response.message, /\(local configuration\)/);
  assert.ok(!refused.responses[0].response.message.includes("folders"));
  assert.equal(readRun(refused.dir, refused.run).state, "running");
  const epic = await held(t, FILE, { draft: { title: "E", body: "B", type: "Task", state: "Triage", labels: ["Epic"], items: [{ key: "a", title: "A", body: "see /var/folders/ab/T/x.log", type: "Task" }] } });
  assert.equal(epic.filings().length, 0, "an epic item is checked too");
  const generic = await held(t, "apm-flow request file --title T --body 'echo -o /tmp/x | xargs sort' --type Bug --state Triage");
  assert.equal(generic.filings().length, 1);
  assert.equal(generic.filings()[0].status, "held");
});

test("held filing: onPermission of a worker returns the held answer and does not move the run to waiting", async (t) => {
  const h = await held(t, FILE);
  const d = onPermission(h.engine, { run: h.run }, bash(FILE, "perm-x"), { worktree: readRun(h.dir, h.run).cwd, repo: h.dir });
  assert.equal(d.decision, "deny");
  assert.equal(d.filing, "held");
  assert.equal(readRun(h.dir, h.run).state, "running");
  assert.deepEqual(readRun(h.dir, h.run).denials ?? [], [], "a held filing is no denial of the run");
});

test("intake ask: another request keeps waiting on a card, and a draft on it is refused", async (t) => {
  const s = setup(t);
  await brokerRequests(s.engine, readRun(s.dir, s.run), { requests: [bash("npm pack react", "perm-n")] }, s.backend);
  assert.equal(readRun(s.dir, s.run).permissions["perm-n"], "pending");
  await assert.rejects(answerPermission(s.engine, s.run, "perm-n", "once", { by: "alice", backend: s.backend, draft: { title: "X" } }), { code: "INVALID_ANSWER" });
  assert.equal(s.responses.length, 0);
});

test("a request of an ended run is closed: the answer fails with ENDED and nothing is sent (#1744)", async (t) => {
  const { dir, engine, run, responses, backend } = setup(t);
  const WAIT = "npm pack react";
  await brokerRequests(engine, readRun(dir, run), { requests: [bash(WAIT, "perm-end")] }, backend);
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
  await brokerRequests(engine, readRun(dir, run), { requests: [bash("npm pack react", "perm-race")] }, backend);
  const racing = { ...backend, async respondToPermission() { transition(dir, run, "lost", { note: "timed out after 20 min" }, engine.now()); } };
  await assert.rejects(answerPermission(engine, run, "perm-race", "once", { by: "alice", backend: racing }), { code: "ENDED", message: /while its answer to request perm-race was sent; the answer is not recorded/ });
  const got = readRun(dir, run);
  assert.equal(got.state, "lost");
  assert.equal(got.permissions["perm-race"], undefined, "the end closed the ask and the answer wrote nothing");
  assert.equal(got.asks["perm-race"], undefined);
  assert.equal(filesState(dir).events.read({ kind: "permission.answer" }).length, 0);
  assert.deepEqual(filesState(dir).events.read({ kind: "permission.resolved" }).map((e) => e.resolution), ["run-lost"]);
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
    fs.writeFileSync(path.join(work, "big.md"), "x".repeat(256 * 1024 + 1));
    assert.match(facts("apm-flow request file --title T --body-file big.md").error, /too large/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// The draft the supervisor's card shows for a held line, through the engine path (the parse decides what counts as an expansion).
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
  assert.match(draftFacts(["apm-flow", "request", "file", "--file", "~/d.json"], { cwd: os.tmpdir() }).error ?? "", /expansion/);
});

test("intake ask: buildAskRecord of another request has no draft and keeps its pattern", () => {
  const rec = buildAskRecord(bash("npm pack react"), { subject: "npm pack react", rule: "needs:command/npm" }, "claude", Date.now());
  assert.equal(rec.held, undefined);
  assert.equal(rec.draft, undefined);
  assert.equal(rec.pattern, "npm pack *");
});

test("intake edit: the engine permission usage line names --draft, and the option parses to an object or INVALID_DRAFT", () => {
  assert.match(fs.readFileSync(new URL("../workflow/lib/cli/engine.mjs", import.meta.url), "utf8"), /permission <run\|supervisor> <request> deny\|once\|always \[--by <who>\] \[--note <text>\] \[--draft '<json>'/);
  assert.equal(parseDraftOption(null), null);
  assert.deepEqual(parseDraftOption('{"title":"T"}'), { title: "T" });
  assert.throws(() => parseDraftOption("{"), { code: "INVALID_DRAFT" });
});

test("intake ask: the follow-up role is denied every filing form, with no held card", () => {
  const forms = [INLINE, INLINE_NODE, FILE, "apm-flow request file --title 'x' --body 'y' --type Bug --state Triage --upstream o/r", `cd .apm/tmp && ${FILE}`, 'apm-flow request file --file d.json --body "$(cat notes.md)"'];
  for (const provider of ["claude", "codebuddy", "codex", "agy"]) {
    for (const command of forms) {
      for (const extra of [{}, { unattended: true }]) {
        const d = decideFor("follow-up", command, extra, provider);
        assert.equal(d.decision, "deny", `${provider}: ${command}`);
        assert.equal(d.rule, "rule:intake-file", `${provider}: ${command}`);
        assert.equal(d.held, undefined, `${provider}: ${command}`);
      }
    }
  }
  assert.equal(decideFor("follow-up", "apm-flow request check --title t --body b --type Bug --state Triage").decision, "approve");
});
