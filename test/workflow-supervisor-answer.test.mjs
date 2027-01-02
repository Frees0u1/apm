// `apm-flow supervisor answer`: the authorized Autopilot supervisor answers one pending worker request, once, with a reason.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { writeRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { withBackend as factoryWithBackend } from "../workflow/lib/engine/backends/factory.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { brokerRequests } from "../workflow/lib/engine/permissions.mjs";
import { askSchema } from "../shared/panel.ts";
import { engineRead } from "../workflow/lib/engine/reads.mjs";
import { createRun, readRun } from "../workflow/lib/engine/runs.mjs";
import { answerSupervisorPermission, brokerSupervisor } from "../workflow/lib/engine/supervisor-agent.mjs";
import { editSession, readSession } from "../workflow/lib/supervisor-session.mjs";
import { pendingPermissions } from "../workflow/lib/engine/panel.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { permissionStats } from "../workflow/lib/stats.mjs";
import { answerPermissionGated, needsCaptureCheck } from "../workflow/lib/supervisor-gates.mjs";
import { runSupervisorCli } from "../workflow/lib/supervisor-cli.mjs";
import { bindAuthorizedAgent, setMode } from "../workflow/lib/supervisor-mode.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-18T10:00:00Z");
const AUTH = "auth-agent-0001";
const HOOK = { id: "perm-hook", name: "Bash", input: { command: "curl https://example.com/hook" } };
const TIER0 = { id: "perm-tier0", name: "Bash", input: { command: "gh pr merge 1" } };

function setup(t, mode = "autopilot") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-answer-"));
  const dir = path.join(root, "state");
  const worktree = path.join(root, "wt");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { ...base, root };
  const store = new ConfigStore({ root, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(root, ".cfg"), XDG_STATE_HOME: path.join(root, ".st") } });
  const agents = new Map();
  const responses = [];
  const backend = {
    async status(handle) {
      return agents.get(handle?.agentId) ?? null;
    },
    async respondToPermission(handle, requestId, response) {
      responses.push({ agentId: handle.agentId, requestId, response });
    },
  };
  setMode(dir, mode, { by: "alice", now: T0, authorize: mode === "autopilot" });
  if (mode === "autopilot") bindAuthorizedAgent(dir, AUTH, { now: T0 });
  const call = (over) => answerPermissionGated({ dir, config, store, run: "run-1", request: HOOK.id, answer: "allow", reason: "routine hook call", paseoAgentId: AUTH, backend, now: T0 + 1000, ...over });
  const seedRun = (requests = [HOOK], { run = "run-1", agentId = "worker-1", ask = {}, provider = "claude" } = {}) => {
    const permissions = Object.fromEntries(requests.map((q) => [q.id, "pending"]));
    const asks = Object.fromEntries(requests.map((q) => [q.id, { subject: "x", rule: "needs:net", pattern: null, at: new Date(T0).toISOString(), ...ask }]));
    createRun(filesState(dir), { v: 2, run, role: "implementer", provider, state: "waiting", ref: { issue: 5 }, cwd: worktree, backend: { kind: "paseo", agentId }, times: { admitted: new Date(T0).toISOString() }, permissions, asks }, T0);
    agents.set(agentId, { status: "waiting", archived: false, requests, pendingPermissions: requests.length });
  };
  return { root, dir, worktree, config, store, agents, responses, backend, call, seedRun };
}

// A primary checkout at `s.root` with one base commit recorded as the repo base, and the same files in the worktree.
// `files` are copied from this repository into both; `config` is the committed `.github/apm/config.yml` (default: this
// repository's own, which declares the APM capture); `write` adds or changes files of the base commit only.
function commitBase(s, { files = ["client", "shared", "scripts/screenshots", "package.json"], config = fs.readFileSync(".github/apm/config.yml", "utf8"), write = {}, record = true } = {}) {
  const git = (...args) => execFileSync("git", ["-C", s.root, "-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "core.autocrlf=false", ...args], { encoding: "utf8" }).trim();
  for (const file of files) {
    fs.cpSync(file, path.join(s.worktree, file), { recursive: true });
    fs.cpSync(file, path.join(s.root, file), { recursive: true });
  }
  fs.mkdirSync(path.join(s.root, ".github/apm"), { recursive: true });
  fs.writeFileSync(path.join(s.root, ".github/apm/config.yml"), config);
  for (const [file, text] of Object.entries(write)) {
    for (const dir of [s.root, s.worktree]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  }
  git("init", "-q", "-b", "main");
  git("add", "-f", ".github", ...new Set([...files, ...Object.keys(write)].map((f) => f.split("/")[0])));
  git("commit", "-q", "-m", "base");
  const sha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", sha);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  if (record) writeRepoBase(s.dir, { branch: "main", sha });
  return { git, sha };
}

const answers = (dir) => readEvents(dir).filter((e) => e.kind === "permission.answer");

for (const [provider, name, input] of [
  ["claude", "Bash", { command: "npm run screenshots", description: "Capture board", timeout: 5000 }],
  ["agy:gemini", "run_command", { command: "npm run screenshots" }],
  ["codex", "exec_command", { command: ["npm", "run", "screenshots"], sandbox_permissions: "require_escalated" }],
  ["codex", "exec_command", { command: "npm run screenshots -- --out .apm/tmp/after", sandbox_permissions: "require_escalated" }],
]) {
  test(`#2468: ${provider} delivers one answer only for the same live capture (${input.command})`, async (t) => {
    const s = setup(t);
    commitBase(s);
    const subject = Array.isArray(input.command) ? input.command.join(" ") : input.command;
    const q = { id: HOOK.id, name, kind: "tool", input };
    s.seedRun([q], { provider, ask: { subject } });
    for (const change of [{ command: "screencapture" }, { workdir: "/" }, { env: { CHROME_PATH: "other" } }]) {
      q.input = { ...input, ...change };
      await assert.rejects(s.call({}), /screen capture|broker denies|maintainer/);
    }
    q.input = input;
    const worker = s.agents.get("worker-1");
    worker.requests = [];
    await assert.rejects(s.call({}), /no longer lists/);
    worker.requests = [q];
    fs.symlinkSync(s.root, path.join(s.worktree, ".apm"));
    await assert.rejects(s.call({}), /screen capture/);
    fs.unlinkSync(path.join(s.worktree, ".apm"));
    assert.equal(s.responses.length, 0);
    await s.call({});
    await assert.rejects(s.call({}), /no pending/);
    assert.equal(s.responses.length, 1);
    assert.equal(answers(s.dir).length, 1);
    assert.equal(answers(s.dir)[0].resolution, "supervisor:once");
    assert.equal(answers(s.dir)[0].reason, "routine hook call");
    assert.deepEqual(s.store.grants(), []);
  });
}

test("#2829: capture gate refuses allow when scripts/screenshots/frames.json differs from repo-base", async (t) => {
  const s = setup(t);
  commitBase(s);
  const input = { command: "npm run screenshots -- --out .apm/tmp/after" };
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input };
  s.seedRun([q], { provider: "claude", ask: { subject: input.command } });

  const wtFrames = path.join(s.worktree, "scripts/screenshots/frames.json");
  const original = fs.readFileSync(wtFrames, "utf8");
  fs.writeFileSync(wtFrames, `${original}\n`);
  await assert.rejects(s.call({}), /screen capture/);
  assert.equal(s.responses.length, 0);

  fs.writeFileSync(wtFrames, original);
  await s.call({});
  assert.equal(s.responses.length, 1);
});

test("#2874: capture gate refuses allow when scripts/screenshots/views.json differs from repo-base", async (t) => {
  const s = setup(t);
  commitBase(s);
  const input = { command: "npm run screenshots -- --out .apm/tmp/after" };
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input };
  s.seedRun([q], { provider: "claude", ask: { subject: input.command } });

  const wtViews = path.join(s.worktree, "scripts/screenshots/views.json");
  const original = fs.readFileSync(wtViews, "utf8");
  fs.writeFileSync(wtViews, `${original}\n`);
  await assert.rejects(s.call({}), /screen capture/);
  assert.equal(s.responses.length, 0);

  fs.writeFileSync(wtViews, original);
  await s.call({});
  assert.equal(s.responses.length, 1);
});

test("#2694: the CLI refuses allow on an ineligible capture or an unreadable subject, and leaves the one worker request pending", async (t) => {
  for (const subject of ["npm run screenshots", "screencapture -x out.png", "npm run snapshot", ""]) {
    const s = setup(t);
    const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command: subject || "x" } };
    s.seedRun([q], { ask: { subject } });
    // A request the broker holds keeps its own refusal; every other capture meets the eligibility check.
    const pattern = subject.startsWith("screencapture") ? /waits for the maintainer/ : /might be a screen capture.*not an eligible fixture capture.*deny with the fix, or answer ask/s;
    await assert.rejects(s.call({}), pattern, subject);
    assert.equal(s.responses.length, 0);
    assert.equal(readRun(filesState(s.dir), "run-1").permissions[HOOK.id], "pending");
    assert.equal(readSession(s.dir)?.asyncCards, undefined, "no card for the refusal");
    // Deny and ask need no eligibility: they give no rights.
    assert.equal((await s.call({ answer: "ask", reason: "needs the maintainer" })).answer, "ask");
    assert.equal(readRun(filesState(s.dir), "run-1").permissions[HOOK.id], "pending");
    assert.equal((await s.call({ answer: "deny", reason: "use a fixture capture" })).answer, "deny");
    assert.equal(s.responses.length, 1);
    assert.equal(s.responses[0].response.behavior, "deny");
  }
});

test("#2774: needsCaptureCheck looks at program and script words, not paths or plain sed scripts", () => {
  for (const s of ["sed -i 's/snapshotMaxAge/x/' src/snapshot.ts", "cp a.txt .apm/tmp/screen-notes.txt", "git diff src/capture.mjs", "find . -name 'snapshot*'"]) {
    assert.equal(needsCaptureCheck(s), false, s);
  }
  for (const s of [
    "npm run snapshot", "npm run screenshots", "npx capture-it", "node scripts/x-snapshot.mjs", "python3 tools/screen.py", "make snapshot",
    "./scripts/take-screenshot.sh", "nice npm run snapshot", "bash -c 'npm run snapshot'", "find . -exec screencapture {} \\;",
    "echo x | xargs snapshot", "eval npm run snapshot", "sed -e 's/a/b/e' snapshot.sh", "sed '1e screencapture' f", "sed -f snapshot.sed f",
    "caffeinate screencapture -x a.png", "arch -arm64 screencapture a.png", "watch -n1 screencapture a.png", "uv run tools/screen.py",
    "osascript -e 'do shell script \"screencapture a.png\"'",
    "export X=screencapture; sh -c '$X'", "env X=screencapture sh -c '$X'", "X=screencapture python3 -c 'import os; os.system(os.environ[\"X\"])'",
    "echo screencapture > t.sh; sh t.sh", "echo screencapture | xargs -I% %", "echo screencapture | xargs -I% sh -c %",
    "sed 's_x_screencapture_e' f", "sed 's%a%b%e' snapshot.sh", "sed -n '\\%x%e screencapture' f", "sed 's/a/screencapture/ge' f",
    "rg --pre screencapture x .", "cat scripts/snapshot.sh | sh", "bash < tools/screen.sh", "echo $(npm run x)", "cat <<EOF\nx\nEOF", "echo 'unterminated", "", "   ", null,
  ]) {
    assert.equal(needsCaptureCheck(s), true, String(s));
  }
});

test("#2774: allow passes a sed edit that names snapshot in its arguments, and still refuses real captures", async (t) => {
  const subject = "sed -i 's/snapshotMaxAge/x/' src/snapshot.ts";
  const s = setup(t);
  s.seedRun([{ id: HOOK.id, name: "Bash", kind: "tool", input: { command: subject } }], { ask: { subject } });
  assert.equal((await s.call({})).answer, "once");
  for (const bad of ["node scripts/x-snapshot.mjs", "npm run snapshot", ""]) {
    const t2 = setup(t);
    t2.seedRun([{ id: HOOK.id, name: "Bash", kind: "tool", input: { command: bad || "x" } }], { ask: { subject: bad } });
    await assert.rejects(t2.call({}), /might be a screen capture/, bad);
  }
});

test("AC-1: allow answers a pending run request once and records the supervisor, resolution and reason", async (t) => {
  const s = setup(t);
  s.seedRun();
  const res = await s.call({});
  assert.equal(res.answer, "once");
  assert.equal(res.grant, null);
  assert.equal(s.responses.length, 1);
  assert.equal(s.responses[0].response.behavior, "allow");
  const [e] = answers(s.dir);
  assert.equal(e.by, `supervisor:${AUTH.slice(0, 8)}`);
  assert.equal(e.resolution, "supervisor:once");
  assert.equal(e.reason, "routine hook call");
  assert.equal(readRun(filesState(s.dir), "run-1").permissions[HOOK.id], "approve");
});

test("AC-1: allow also answers a pending request of a bound implementer without a run record", async (t) => {
  const s = setup(t);
  const state = filesState(s.dir);
  implementers.bindAgent(state, 660, { agent: { kind: "paseo", agentId: "bound-1", run: "bound-run", provider: "claude", model: "sonnet" }, provider: "claude", model: "sonnet", worktree: s.worktree, pr: null }, "test", T0);
  implementers.editBinding(state, 660, (cur) => {
    cur.permissions = { [HOOK.id]: "pending" };
    cur.asks = { [HOOK.id]: { subject: "x", rule: "needs:net", pattern: null, at: new Date(T0).toISOString() } };
    return cur;
  }, T0);
  s.agents.set("bound-1", { status: "waiting", archived: false, requests: [HOOK], pendingPermissions: 1 });
  const res = await s.call({ run: "bound-run" });
  assert.equal(res.issue, 660);
  assert.equal(s.responses[0].agentId, "bound-1");
  const [e] = answers(s.dir);
  assert.equal(e.resolution, "supervisor:once");
  assert.equal(e.issue, 660);
  assert.equal(implementers.readBinding(state, 660).permissions[HOOK.id], "approve");
});

test("AC-2: deny sends a message naming the Autopilot supervisor and the reason", async (t) => {
  const s = setup(t);
  s.seedRun();
  await s.call({ answer: "deny", reason: "pushes to a foreign host" });
  assert.equal(s.responses[0].response.behavior, "deny");
  assert.match(s.responses[0].response.message, /Autopilot supervisor/);
  assert.match(s.responses[0].response.message, /pushes to a foreign host/);
  const [e] = answers(s.dir);
  assert.equal(e.resolution, "supervisor:deny");
  assert.equal(e.reason, "pushes to a foreign host");
  assert.equal(readRun(filesState(s.dir), "run-1").permissions[HOOK.id], "deny");
});

test("AC-3: the command refuses every case it must not answer", async (t) => {
  const s = setup(t);
  s.seedRun([HOOK, TIER0]);
  const refused = async (over, re) => {
    await assert.rejects(s.call(over), re);
    assert.equal(s.responses.length, 0, "nothing was sent to the agent");
  };
  await refused({ paseoAgentId: null }, /maintainer-authorized/);
  await refused({ paseoAgentId: "someone-else" }, /maintainer-authorized/);
  await refused({ reason: "   " }, /non-empty --reason/);
  await refused({ answer: "always" }, /allow\|deny/);
  await refused({ run: "supervisor" }, /own requests/);
  await refused({ run: "overseer" }, /own requests/);
  await refused({ run: "missing-run" }, /no pending request/);
  await refused({ request: "unknown" }, /no pending request/);
  await refused({ request: TIER0.id }, /broker denies this request now/);
  assert.equal(answers(s.dir).length, 0);
});

test("AC-3: copilot and idle modes refuse", async (t) => {
  for (const mode of ["copilot", "idle"]) {
    const s = setup(t);
    setMode(s.dir, mode, { by: "alice", now: T0 + 1 });
    s.seedRun();
    await assert.rejects(s.call({}), /maintainer-authorized|autopilot mode/);
    assert.equal(s.responses.length, 0);
  }
});

test("AC-3: a question ask and a request the agent no longer lists are refused", async (t) => {
  const s = setup(t);
  s.seedRun([HOOK], { ask: { kind: "question", question: { questions: [{ question: "Which?", options: [], multiSelect: false, allowFreeText: true }], input: {} } } });
  await assert.rejects(s.call({}), /cannot answer a question/);
  const s2 = setup(t);
  s2.seedRun();
  s2.agents.get("worker-1").requests = [];
  await assert.rejects(s2.call({}), /no longer lists/);
  assert.equal(s.responses.length + s2.responses.length, 0);
});

test("AC-3: a request already answered by the maintainer is not pending", async (t) => {
  const s = setup(t);
  s.seedRun();
  await s.call({});
  await assert.rejects(s.call({}), /no pending request/);
  assert.equal(s.responses.length, 1);
});

test("AC-4: no supervisor answer writes a grant", async (t) => {
  const s = setup(t);
  s.seedRun([HOOK, { id: "perm-2", name: "Bash", input: { command: "curl https://example.com/other" } }]);
  const before = s.store.grants().length;
  await s.call({});
  await s.call({ request: "perm-2", answer: "deny", reason: "no" });
  assert.equal(s.store.grants().length, before);
  assert.ok(answers(s.dir).every((e) => !e.grant));
});

test("AC-5: the bound agent can answer an ordinary request in autopilot", async (t) => {
  const s = setup(t);
  const mem = memoryBackend();
  const engine = { dir: s.dir, config: s.config, store: s.store, repo: "acme/widgets", now: () => T0, backends: { memory: mem }, launcher: { backend: "memory" } };
  const cmd = "apm-flow supervisor answer run-1 perm-hook allow --reason routine";
  let n = 0;
  const run = async (agentId, command) => {
    const id = `q${++n}`;
    const view = { ...(await mem.status({ kind: "memory", agentId })), requests: [{ id, kind: "tool", name: "Bash", input: { command } }] };
    mem.sent.length = 0;
    await brokerSupervisor(engine, { handle: { kind: "memory", agentId }, view, isClaim: false }, mem);
    return mem.sent.find((x) => x.permission === id)?.response?.behavior;
  };
  const auth = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "p" });
  const other = mem.create({ labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, prompt: "p" });
  setMode(s.dir, "autopilot", { by: "alice", now: T0 + 1, authorize: true });
  bindAuthorizedAgent(s.dir, auth.agentId, { now: T0 + 1 });
  s.seedRun([HOOK], { ask: { subject: HOOK.input.command } });
  assert.equal(await run(auth.agentId, cmd), "allow");
  assert.equal(await run(auth.agentId, `${cmd} && rm -rf /`), "deny");
  assert.equal(await run(auth.agentId, `${cmd}; echo x`), "deny");
  assert.notEqual(await run(other.agentId, cmd), "allow");
  setMode(s.dir, "copilot", { by: "alice", now: T0 + 1 });
  assert.notEqual(await run(auth.agentId, cmd), "allow");
});

test("held answers give a brief and at most one exact retry", async (t) => {
  const s = setup(t);
  let now = T0;
  const engine = { ...s, now: () => now };
  const run = (q, agentId = AUTH, backend = s.backend) => brokerSupervisor(engine, {
    handle: { agentId }, view: { labels: { "apm.role": "supervisor" }, requests: [q] },
  }, backend);
  const answer = (id, word, answers) => answerSupervisorPermission(engine, id, word, { by: "alice", answers });
  const retry = (id, command = HOOK.input.command) => ({ ...HOOK, id, input: { command } });
  await run(HOOK);
  assert.equal(pendingPermissions([], readSession(s.dir))[0].request, HOOK.id);
  await answer(HOOK.id, "always");
  await assert.rejects(answer(HOOK.id, "once"), { code: "NOT_PENDING" });
  assert.equal(readSession(s.dir).briefQueue[0].text, `The maintainer allowed ${HOOK.input.command}. Run it again now if you still need it.`);
  await run(retry("space", HOOK.input.command + " "));
  await run(retry("wrapper", `sh -c '${HOOK.input.command}'`));
  await run(retry("other"), "other");
  assert.ok(s.responses.every((r) => r.response.behavior === "deny"));
  await run(retry("failure"), AUTH, { async respondToPermission() { throw new Error("offline"); } });
  await Promise.all([run(retry("first")), run(retry("second"))]);
  await run(retry("third"));
  assert.equal(s.responses.filter((r) => r.response.behavior === "allow").length, 1);
  await answer("third", "once");
  now += 86400000;
  await run(retry("expired"));
  assert.equal(s.responses.at(-1).response.behavior, "deny");
  await answer("expired", "deny");
  await answer("space", "once");
  engine.config.permissions = { rules: { supervisor: [{ match: "command curl *", decision: "deny" }] } };
  await run(retry("blocked", HOOK.input.command + " "));
  assert.equal(s.responses.at(-1).response.behavior, "deny");
});

test("a repeated request keeps its allow and a later deny cancels an unused grant", async (t) => {
  const s = setup(t);
  const engine = { ...s, now: () => T0 };
  const run = (id, backend = s.backend) => brokerSupervisor(engine, {
    handle: { agentId: AUTH }, view: { labels: { "apm.role": "supervisor" }, requests: [{ ...HOOK, id }] },
  }, backend);
  const answer = (id, word) => answerSupervisorPermission(engine, id, word, { by: "alice" });
  await run("a");
  await answer("a", "once");
  await Promise.all([run("retry"), run("retry")]);
  assert.ok(s.responses.slice(1).every((r) => r.response.behavior === "allow"));
  assert.equal(readSession(s.dir).asyncCards.retry, undefined);
  editSession(s.dir, (cur) => ({ ...cur, permissions: null }), T0);
  await run("retry");
  assert.equal(s.responses.at(-1).response.behavior, "allow");
  await run("b");
  await run("c");
  await answer("b", "always");
  await answer("c", "deny");
  await run("d");
  assert.equal(s.responses.at(-1).response.behavior, "deny");
});

test("a busy lock after delivery keeps the reservation and does not abort the pass", async (t) => {
  const s = setup(t);
  const engine = { ...s, now: () => T0 };
  const run = (id, backend) => brokerSupervisor(engine, {
    handle: { agentId: AUTH }, view: { labels: { "apm.role": "supervisor" }, requests: [{ ...HOOK, id }] },
  }, backend);
  await run("a", s.backend);
  await answerSupervisorPermission(engine, "a", "once", {});
  const mutex = path.join(s.dir, "supervisor.claiming");
  assert.equal(await run("retry", { async respondToPermission() {
    fs.writeFileSync(mutex, `${T0} 1 busy`);
  } }), 0);
  fs.rmSync(mutex);
  await run("retry", s.backend);
  await run("another", s.backend);
  assert.deepEqual(s.responses.map((r) => r.response.behavior), ["deny", "allow", "deny"]);
});

test("held questions and tools give answers without shell grants", async (t) => {
  const s = setup(t);
  const engine = { ...s, now: () => T0 };
  const requests = [
    { id: "question", name: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [] }] } },
    { id: "tool", name: "mcp__example__send", input: {} },
    { id: "array", name: "Bash", input: { command: ["curl", "https://example.com"] } },
  ];
  assert.equal(await brokerSupervisor(engine, { handle: { agentId: AUTH }, view: { labels: { "apm.role": "supervisor" }, requests } }, s.backend), 0);
  assert.deepEqual(s.responses.map((r) => r.response.behavior), ["deny", "deny", "deny"]);
  await assert.rejects(answerSupervisorPermission(engine, "question", "once", {}), { code: "INVALID_ANSWER" });
  await answerSupervisorPermission(engine, "question", "answer", { answers: { "Which?": "Blue" } });
  await answerSupervisorPermission(engine, "tool", "always", {});
  await answerSupervisorPermission(engine, "array", "once", {});
  const lock = readSession(s.dir);
  assert.match(lock.briefQueue[0].text, /Blue/);
  assert.match(lock.briefQueue[1].text, /example.*send.*no retry permission/);
  assert.match(lock.briefQueue[2].text, /no retry permission/);
  assert.ok(Object.values(lock.asyncCards).every((card) => !card.expires));
});

test("AC-6: engine asks carry the cwd of a run and of a bound implementer", async (t) => {
  const s = setup(t);
  s.seedRun();
  const state = filesState(s.dir);
  implementers.bindAgent(state, 660, { agent: { kind: "paseo", agentId: "bound-1", run: "bound-run", provider: "claude", model: "sonnet" }, provider: "claude", model: "sonnet", worktree: path.join(s.root, "wt-660"), pr: null }, "test", T0);
  implementers.editBinding(state, 660, (cur) => {
    cur.permissions = { "perm-b": "pending" };
    cur.asks = { "perm-b": { subject: "x", rule: "needs:net", pattern: null, at: new Date(T0).toISOString() } };
    return cur;
  }, T0);
  const read = (json) => engineRead("asks", s.dir, { flag: (f) => f === "--json" && json, option: () => null, positional: () => [] }, "").out;
  const list = JSON.parse(read(true));
  assert.equal(list.find((a) => a.run === "run-1").cwd, s.worktree);
  assert.equal(list.find((a) => a.run === "bound-run").cwd, path.join(s.root, "wt-660"));
  assert.match(read(false), new RegExp(`cwd ${s.worktree.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("AC-7: a supervisor answer counts as autopilot, a maintainer answer as human", () => {
  const ev = (over) => ({ kind: "permission", at: new Date(T0).toISOString(), run: "r", role: "implementer", decision: "pending", rule: "needs:net", subject: "curl x", ...over });
  const at = (ms) => new Date(T0 + ms).toISOString();
  const flow = permissionStats([
    ev({ request: "a" }),
    { kind: "permission.answer", at: at(10), run: "r", request: "a", answer: "once", resolution: "supervisor:once", by: "supervisor:auth" },
    ev({ request: "b" }),
    { kind: "permission.answer", at: at(10), run: "r", request: "b", answer: "once", resolution: "maintainer:once", by: "alice" },
  ]).flow;
  assert.equal(flow.autopilot, 1);
  assert.equal(flow.human.once, 1);
});

test("CLI: `supervisor answer` parses its arguments, answers, and always closes the Paseo connection", async (t) => {
  const s = setup(t);
  s.seedRun();
  const out = [];
  let closed = 0;
  const run = (rest, option) => runSupervisorCli({
    sub: "answer", rest, root: s.root, dir: s.dir, paseoAgentId: AUTH, flag: () => false, option: (name, d) => option[name] ?? d,
    fail: (m) => { throw new Error(`fail: ${m}`); }, ctx: () => ({ config: s.config }), configStore: () => s.store,
    print: (m) => out.push(m),
    withBackend: (opts, fn) => factoryWithBackend({ ...opts, connect: async () => ({ close: async () => { closed++; } }), backendOf: () => s.backend }, fn),
  });
  await assert.rejects(run(["run-1", HOOK.id, "allow"], { "--reason": "" }), /non-empty --reason/);
  assert.equal(closed, 1, "closed after a refusal");
  await run(["run-1", HOOK.id, "allow", "--reason", "routine hook call"], { "--reason": "routine hook call" });
  assert.equal(closed, 2, "closed after an answer");
  assert.match(out[0], /allowed once request perm-hook of run-1/);
  assert.equal(answers(s.dir).length, 1);
});

// Waits that no standing allowance may settle. The first read of `input` in `p-err` throws, so the broker fails to judge
// it and returns `broker-error: ...`; a fresh object per call keeps that first read in each test.
const heldCases = () => [
  [{ id: "p-inv", name: "Bash", input: { command: "node ./ship.mjs 'echo gh pr merge 992'" } }, /invariant-text/],
  [{ id: "p-out", name: "Bash", input: { command: "touch /elsewhere/file" } }, /escapes-worktree/],
  [{ id: "p-unread", name: "Bash", input: { command: 'for k in $(grep -o x f | tr -d " "); do grep -rqF "$k" client || echo "$k"; done' } }, /unreadable: a for loop over a command substitution/],
  [{ id: "p-spawn", name: "Agent", input: { subagent_type: "general-purpose", description: "look around" } }, /agent-spawn/],
  [{ id: "p-err", name: "Bash", get input() { if (this.reads++ === 0) throw new Error("boom"); return { command: "git status" }; }, reads: 0 }, /could not judge/],
];
// A filing is the maintainer's whatever the role and whatever the answer.
const FILE = { id: "p-file", name: "Bash", input: { command: "apm-flow request file --file .apm/tmp/draft.json" } };

test("review: allow on a wait that no allowance may settle is refused (invariant text, outside the worktree, agent spawn, broker error, filing)", async (t) => {
  const s = setup(t);
  const cases = [...heldCases(), [FILE, /intake-file/]];
  s.seedRun(cases.map(([q]) => q));
  for (const [q, re] of cases) await assert.rejects(s.call({ request: q.id }), re, q.id);
  assert.equal(s.responses.length, 0);
  assert.equal(answers(s.dir).length, 0);
});

test("#2218: the refusal of allow on a held wait says not to send allow again", async (t) => {
  const s = setup(t);
  const [q] = heldCases().find(([c]) => c.id === "p-out");
  s.seedRun([q]);
  await assert.rejects(s.call({ request: q.id }), /do not send allow again, deny with the fix or answer ask/);
});

test("#1809: deny answers a held or broker-error wait with the reason; deny on a filing is still refused", async (t) => {
  const s = setup(t);
  const cases = heldCases();
  s.seedRun([...cases.map(([q]) => q), FILE]);
  const reason = "quote the pattern with single quotes";
  for (const [q] of cases) await s.call({ request: q.id, answer: "deny", reason });
  assert.deepEqual(s.responses.map((r) => r.requestId), cases.map(([q]) => q.id));
  for (const r of s.responses) {
    assert.equal(r.response.behavior, "deny");
    assert.match(r.response.message, /Autopilot supervisor/);
    assert.match(r.response.message, /quote the pattern with single quotes/);
  }
  assert.deepEqual(answers(s.dir).map((e) => [e.request, e.resolution]), cases.map(([q]) => [q.id, "supervisor:deny"]));
  await assert.rejects(s.call({ request: FILE.id, answer: "deny", reason }), /intake-file/);
  assert.equal(s.responses.length, cases.length, "nothing was sent for the filing");
  assert.equal(readRun(filesState(s.dir), "run-1").permissions[FILE.id], "pending");
});

test("#1809 review: a stored filing whose fresh decision is a broker error still refuses deny and allow", async (t) => {
  const s = setup(t);
  // The ask was stored as a held filing; the first read of `input` now throws, so the fresh decision is `broker-error`.
  const q = { id: "p-file-err", name: "Bash", get input() { if (this.reads++ === 0) throw new Error("boom"); return FILE.input; }, reads: 0 };
  s.seedRun([q], { ask: { rule: "rule:intake-file", held: "intake-file" } });
  await assert.rejects(s.call({ request: q.id, answer: "deny", reason: "no" }), /intake-file/);
  await assert.rejects(s.call({ request: q.id }), /intake-file/);
  assert.equal(s.responses.length, 0);
  assert.equal(answers(s.dir).length, 0);
  assert.equal(readRun(filesState(s.dir), "run-1").permissions[q.id], "pending");
});

test("#1809 review: a filing the broker could not judge at arrival either still refuses deny (by its command text)", async (t) => {
  const s = setup(t);
  // The stored ask has no `held` (the broker failed at arrival too); the fresh decision fails again.
  const q = { id: "p-file-err2", name: "Bash", get input() { if (this.reads++ === 0) throw new Error("boom"); return FILE.input; }, reads: 0 };
  s.seedRun([q], { ask: { rule: "broker-error: boom" } });
  await assert.rejects(s.call({ request: q.id, answer: "deny", reason: "no" }), /intake-file/);
  assert.equal(s.responses.length, 0);
  assert.equal(answers(s.dir).length, 0);
});

test("ask: records a note on a run request, keeps it pending, sends nothing and logs permission.note", async (t) => {
  const s = setup(t);
  s.seedRun();
  const res = await s.call({ answer: "ask", reason: "script calls an unknown host" });
  assert.equal(res.answer, "ask");
  assert.equal(s.responses.length, 0);
  const r = readRun(filesState(s.dir), "run-1");
  assert.equal(r.permissions[HOOK.id], "pending");
  assert.equal(r.asks[HOOK.id].supervisor.note, "script calls an unknown host");
  assert.equal(r.asks[HOOK.id].supervisor.by, `supervisor:${AUTH.slice(0, 8)}`);
  const [e] = readEvents(s.dir).filter((x) => x.kind === "permission.note");
  assert.equal(e.note, "script calls an unknown host");
  assert.equal(e.by, `supervisor:${AUTH.slice(0, 8)}`);
  assert.equal(e.request, HOOK.id);
  await s.call({ answer: "ask", reason: "second thought" });
  assert.equal(readRun(filesState(s.dir), "run-1").asks[HOOK.id].supervisor.note, "second thought");
  assert.equal(answers(s.dir).length, 0);
});

test("#2460: supervisor answer refuses both allow and deny for admin-ask commands, including on broker-error", async (t) => {
  const s = setup(t);
  const adminCmds = [
    { id: "p-pset", name: "Bash", input: { command: "apm-flow profile set Top3 providers.codex.tiers.light gpt-6.2-sol" } },
    { id: "p-punset", name: "Bash", input: { command: "apm-flow profile unset Top3 providers.codex.tiers.light" } },
    { id: "p-pedit", name: "Bash", input: { command: "apm-flow profile edit Top3 --changes '{}'" } },
    { id: "p-ehand", name: "Bash", input: { command: "apm-flow engine handoff --issue 2441 --to claude" } },
    { id: "p-xprof", name: "Bash", input: { command: "echo set Top3 k v | xargs apm-flow profile" } },
    { id: "p-xeng", name: "Bash", input: { command: "echo handoff --issue 2441 --to claude | xargs apm-flow engine" } },
  ];
  s.seedRun(adminCmds);
  for (const q of adminCmds) {
    await assert.rejects(s.call({ request: q.id, answer: "allow", reason: "ok" }), /admin-ask/, `${q.id} allow`);
    await assert.rejects(s.call({ request: q.id, answer: "deny", reason: "no" }), /admin-ask/, `${q.id} deny`);
  }
  assert.equal(s.responses.length, 0);
  // Stored admin-ask whose fresh decision throws (broker-error) still refuses allow and deny.
  const s2 = setup(t);
  const qStored = { id: "p-adm-err1", name: "Bash", get input() { if (this.reads++ === 0) throw new Error("boom"); return adminCmds[0].input; }, reads: 0 };
  s2.seedRun([qStored], { ask: { rule: "manifest:profile set", held: "admin-ask" } });
  await assert.rejects(s2.call({ request: qStored.id, answer: "deny", reason: "no" }), /admin-ask/);
  await assert.rejects(s2.call({ request: qStored.id, answer: "allow", reason: "ok" }), /admin-ask/);
  assert.equal(s2.responses.length, 0);
  // Broker-error at arrival too (no stored held): command text still refuses allow and deny.
  const s3 = setup(t);
  const qText = { id: "p-adm-err2", name: "Bash", get input() { if (this.reads++ === 0) throw new Error("boom"); return adminCmds[3].input; }, reads: 0 };
  s3.seedRun([qText], { ask: { rule: "broker-error: boom" } });
  await assert.rejects(s3.call({ request: qText.id, answer: "deny", reason: "no" }), /admin-ask/);
  await assert.rejects(s3.call({ request: qText.id, answer: "allow", reason: "ok" }), /admin-ask/);
  assert.equal(s3.responses.length, 0);
});

test("ask: records a note on a bound implementer's request", async (t) => {
  const s = setup(t);
  const state = filesState(s.dir);
  implementers.bindAgent(state, 660, { agent: { kind: "paseo", agentId: "bound-1", run: "bound-run", provider: "claude", model: "sonnet" }, provider: "claude", model: "sonnet", worktree: s.worktree, pr: null }, "test", T0);
  implementers.editBinding(state, 660, (cur) => {
    cur.permissions = { [HOOK.id]: "pending" };
    cur.asks = { [HOOK.id]: { subject: "x", rule: "needs:net", pattern: null, at: new Date(T0).toISOString() } };
    return cur;
  }, T0);
  const res = await s.call({ run: "bound-run", answer: "ask", reason: "scope in doubt" });
  assert.equal(res.issue, 660);
  const b = implementers.readBinding(state, 660);
  assert.equal(b.permissions[HOOK.id], "pending");
  assert.equal(b.asks[HOOK.id].supervisor.note, "scope in doubt");
  assert.equal(readEvents(s.dir).find((x) => x.kind === "permission.note").issue, 660);
  assert.equal(s.responses.length, 0);
});

test("ask: refuses in copilot or idle, unauthorized, empty reason, a question and the supervisor's own request", async (t) => {
  for (const mode of ["copilot", "idle"]) {
    const m = setup(t);
    setMode(m.dir, mode, { by: "alice", now: T0 + 1 });
    m.seedRun();
    await assert.rejects(m.call({ answer: "ask" }), /maintainer-authorized|autopilot mode/);
  }
  const s = setup(t);
  s.seedRun();
  await assert.rejects(s.call({ answer: "ask", paseoAgentId: "someone-else" }), /maintainer-authorized/);
  await assert.rejects(s.call({ answer: "ask", reason: " " }), /non-empty --reason/);
  await assert.rejects(s.call({ answer: "ask", run: "supervisor" }), /own requests/);
  await assert.rejects(s.call({ answer: "ask", request: "unknown" }), /no pending request/);
  const q = setup(t);
  q.seedRun([HOOK], { ask: { kind: "question", question: { questions: [{ question: "Which?", options: [], multiSelect: false, allowFreeText: true }], input: {} } } });
  await assert.rejects(q.call({ answer: "ask" }), /cannot answer a question/);
  assert.equal(readEvents(s.dir).filter((x) => x.kind === "permission.note").length, 0);
  assert.equal(readEvents(q.dir).filter((x) => x.kind === "permission.note").length, 0);
});

test("ask: the note survives a broker tick, goes with the ask on an answer, and is no settlement in stats", async (t) => {
  const s = setup(t);
  s.seedRun();
  await s.call({ answer: "ask", reason: "unknown host" });
  const engine = { dir: s.dir, config: s.config, store: s.store, now: () => T0 + 2000 };
  const cur = readRun(filesState(s.dir), "run-1");
  await brokerRequests(engine, cur, await s.backend.status(cur.backend), s.backend);
  assert.equal(readRun(filesState(s.dir), "run-1").asks[HOOK.id]?.supervisor?.note, "unknown host");
  assert.equal(permissionStats(readEvents(s.dir)).flow.autopilot, 0);
  await s.call({ answer: "deny", reason: "no" });
  assert.equal(readRun(filesState(s.dir), "run-1").asks[HOOK.id], undefined);
});

test("ask: a broker pass that read the run before the note keeps the note when it writes the ask", async (t) => {
  const s = setup(t);
  s.seedRun();
  const stale = { ...readRun(filesState(s.dir), "run-1"), permissions: {}, asks: {} };
  await s.call({ answer: "ask", reason: "unknown host" });
  const engine = { dir: s.dir, config: s.config, store: s.store, now: () => T0 + 2000 };
  await brokerRequests(engine, stale, await s.backend.status(stale.backend), s.backend);
  const cur = readRun(filesState(s.dir), "run-1");
  assert.equal(cur.permissions[HOOK.id], "pending");
  assert.equal(cur.asks[HOOK.id].supervisor?.note, "unknown host");
});

test("ask: the board contract carries the supervisor note", () => {
  const ask = { run: "r", request: "q", role: "implementer", provider: null, model: null, ref: null, agentId: null, subject: "x", rule: null, pattern: null, at: null, supervisor: { note: "n", by: "supervisor:a", at: "t" } };
  assert.equal(askSchema.parse(ask).supervisor.note, "n");
});

test("CLI: runSupervisorCli returns exit codes for checkpoint and a refused claim and never calls process.exit (#1631)", (t) => {
  const s = setup(t);
  const realExit = process.exit;
  process.exit = () => { throw new Error("process.exit was called"); };
  t.after(() => { process.exit = realExit; });
  const out = [];
  const run = (sub, rest = [], paseoAgentId = AUTH) => runSupervisorCli({
    sub, rest, root: s.root, dir: s.dir, paseoAgentId, flag: () => false, option: (name, d) => d,
    fail: (m) => { throw new Error(`fail: ${m}`); }, ctx: () => ({ config: s.config }), configStore: () => s.store,
    runPreflight: () => null, defaultProbe: () => null, print: (m) => { out.push(m); }, errPrint: (m) => { out.push(m); },
  });
  assert.equal(run("checkpoint"), 0, "no open decision");
  assert.equal(run("claim", [], "first-session"), undefined, "the first claim succeeds");
  assert.equal(run("claim", [], "second-session"), 1, "a second session is refused with exit code 1");
  assert.equal(run("start", [], "third-session"), 1, "start is refused too");
  assert.match(out.join("\n"), /another supervisor is online/);
});

test("AC-3 (#1910): answerPermissionGated records handled/failed outcomes and answer-failed event, skips ask and NOT_PENDING", async (t) => {
  const s = setup(t);
  s.seedRun();

  // `ask` leaves the decision to notePermission and records no outcome.
  await s.call({ answer: "ask", reason: "needs human" });
  assert.equal(filesState(s.dir).doc("supervisor").get()?.outcomes?.[`p:run-1:${HOOK.id}`], undefined);

  // `allow` success records a handled outcome.
  await s.call({ answer: "allow", reason: "routine hook" });
  const handled = filesState(s.dir).doc("supervisor").get()?.outcomes?.[`p:run-1:${HOOK.id}`];
  assert.equal(handled?.state, "handled");
  assert.equal(handled?.note, "routine hook");

  // NOT_PENDING race records no failed outcome and no supervisor.answer-failed event.
  await assert.rejects(s.call({ request: "missing-req", answer: "allow", reason: "race" }), /no pending request/);
  assert.equal(filesState(s.dir).doc("supervisor").get()?.outcomes?.["p:run-1:missing-req"], undefined);
  assert.equal(readEvents(s.dir).filter((e) => e.kind === "supervisor.answer-failed").length, 0);

  // Post-authorization gate refusal (Tier 0 deny) records failed outcome and supervisor.answer-failed event.
  s.seedRun([TIER0], { run: "run-2", agentId: "worker-2" });
  await assert.rejects(s.call({ run: "run-2", request: TIER0.id, answer: "allow", reason: "try merge" }), /broker denies/);
  const failed = filesState(s.dir).doc("supervisor").get()?.outcomes?.[`p:run-2:${TIER0.id}`];
  assert.equal(failed?.state, "failed");
  assert.match(failed?.note ?? "", /broker denies/);
  const failEv = readEvents(s.dir).filter((e) => e.kind === "supervisor.answer-failed");
  assert.equal(failEv.length, 1);
  assert.equal(failEv[0].run, "run-2");
  assert.equal(failEv[0].request, TIER0.id);
});

test("reviewer finding #1 (#1910): a busy supervisor.json write after answerPermission succeeds does not record failure or throw", async (t) => {
  const s = setup(t);
  s.seedRun();
  const realOpen = fs.openSync;
  t.mock.method(fs, "openSync", (p, ...rest) => {
    if (String(p).includes("supervisor.lock")) throw new Error("EACCES: busy lock");
    return realOpen(p, ...rest);
  });
  const res = await s.call({ answer: "allow", reason: "safe hook" });
  assert.equal(res.answer, "once");
  assert.equal(answers(s.dir).length, 1);
  assert.equal(readEvents(s.dir).filter((e) => e.kind === "supervisor.answer-failed").length, 0);
});

test("stored and fresh maintainer holds refuse both supervisor answers", async (t) => {
  for (const stored of [true, false]) {
    const s = setup(t);
    const request = stored ? HOOK : { ...HOOK, input: { command: "apm-flow profile set x y" } };
    s.seedRun([request], { ask: stored ? { held: "admin-ask" } : {} });
    for (const answer of ["allow", "deny"]) await assert.rejects(s.call({ answer }), /admin-ask/);
    assert.equal(s.responses.length, 0);
  }
});

test("#2122 AC-5: supervisor answer refuses allow for a request held by the user's own ask, and deny still works", async (t) => {
  const s = setup(t);
  s.config.permissions = { ...s.config.permissions, rules: { implementer: [{ match: "command curl *", decision: "ask" }] } };
  s.seedRun();
  await assert.rejects(s.call({}), /user-ask/);
  assert.equal(s.responses.length, 0);
  const res = await s.call({ answer: "deny", reason: "not needed" });
  assert.equal(res.answer, "deny");
});

test("#2469 AC-2: supervisor answer refuses allow for screencapture with escapes-worktree, and deny still works", async (t) => {
  const s = setup(t);
  const cap = { id: "perm-cap", name: "Bash", input: { command: "screencapture -x .apm/tmp/s.png" } };
  s.seedRun([cap]);
  await assert.rejects(s.call({ request: cap.id, answer: "allow", reason: "take screenshot" }), /escapes-worktree/);
  assert.equal(s.responses.length, 0);
  const res = await s.call({ request: cap.id, answer: "deny", reason: "use headless browser screenshots instead" });
  assert.equal(res.answer, "deny");
  assert.equal(s.responses.length, 1);
  assert.equal(s.responses[0].response.behavior, "deny");
});

// The capture command, the trusted sources and the options come from `verification[].capture` at the recorded base.
const entryYaml = (capture, extra = "") => `verification:\n  - name: screenshots\n    paths: ["web/**"]\n    artifact: shots\n    command: ${capture.command}\n${extra}${capture.block}`;
const captureBlock = (command, sources, flags = []) => ({ command, block: `    browser: true\n    capture:\n      command: ${command}\n      sources: ${JSON.stringify(sources)}\n      flags: ${JSON.stringify(flags)}\n` });
const SH = { "scripts/screenshots.sh": "#!/bin/sh\necho shot\n", "web/app.js": "export const x = 1;\n" };

test("#2834 AC-4: a non-APM layout passes when its declared sources equal the base and is refused when one differs", async (t) => {
  const s = setup(t);
  commitBase(s, { files: [], write: SH, config: entryYaml(captureBlock("./scripts/screenshots.sh", ["scripts/screenshots.sh", "web/**"])) });
  const input = { command: "./scripts/screenshots.sh --out .apm/tmp/after" };
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input };
  s.seedRun([q], { ask: { subject: input.command } });
  for (const file of ["scripts/screenshots.sh", "web/app.js"]) {
    const wt = path.join(s.worktree, file);
    const original = fs.readFileSync(wt, "utf8");
    fs.writeFileSync(wt, `${original}// changed\n`);
    await assert.rejects(s.call({}), /screen capture/, file);
    fs.writeFileSync(wt, original);
  }
  fs.writeFileSync(path.join(s.worktree, "web/extra.js"), "y");
  await assert.rejects(s.call({}), /screen capture/, "an extra source file");
  fs.unlinkSync(path.join(s.worktree, "web/extra.js"));
  fs.symlinkSync(path.join(s.worktree, "web/app.js"), path.join(s.worktree, "web/link.js"));
  await assert.rejects(s.call({}), /screen capture/, "a link");
  fs.unlinkSync(path.join(s.worktree, "web/link.js"));
  assert.equal(s.responses.length, 0);
  await s.call({});
  assert.equal(s.responses.length, 1);
});

test("#2834 AC-3: a branch-side change to capture, or no recorded base, does not widen the gate", async (t) => {
  const s = setup(t);
  commitBase(s);
  // The worktree carries a widened declaration: a new flag and a new source. The gate reads only the base commit.
  const wide = fs.readFileSync(".github/apm/config.yml", "utf8").replace('flags: ["--views"', 'flags: ["--ref", "--views"');
  fs.mkdirSync(path.join(s.worktree, ".github/apm"), { recursive: true });
  fs.writeFileSync(path.join(s.worktree, ".github/apm/config.yml"), wide);
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command: "npm run screenshots -- --ref main" } };
  s.seedRun([q], { ask: { subject: q.input.command } });
  await assert.rejects(s.call({}), /screen capture/);
  // A source file that only the branch declares stays unchecked, so the declared ones still decide.
  const shared = path.join(s.worktree, "shared", fs.readdirSync(path.join(s.worktree, "shared")).find((f) => fs.statSync(path.join(s.worktree, "shared", f)).isFile()));
  fs.appendFileSync(shared, "\n// branch\n");
  q.input = { command: "npm run screenshots" };
  s.seedRun([q], { run: "run-2", agentId: "worker-2", ask: { subject: q.input.command } });
  await assert.rejects(s.call({ run: "run-2" }), /screen capture/);
  assert.equal(s.responses.length, 0);
});

test("#2834 AC-3: no recorded base gives the refusal", async (t) => {
  const s = setup(t);
  commitBase(s, { record: false });
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command: "npm run screenshots" } };
  s.seedRun([q], { ask: { subject: q.input.command } });
  await assert.rejects(s.call({}), /screen capture/);
  assert.equal(s.responses.length, 0);
});

test("#2834 AC-5: a base config with no capture declaration, or a capture on an entry that is not browser: true, gets the refusal", async (t) => {
  const plain = fs.readFileSync(".github/apm/config.yml", "utf8").replace(/ {4}# How the Autopilot[\s\S]*?flags: \[[^\]]*\]\n/, "");
  assert.doesNotMatch(plain, /capture:/);
  const s = setup(t);
  commitBase(s, { config: plain });
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command: "npm run screenshots" } };
  s.seedRun([q], { ask: { subject: q.input.command } });
  await assert.rejects(s.call({}), /screen capture/);
  const s2 = setup(t);
  commitBase(s2, { config: fs.readFileSync(".github/apm/config.yml", "utf8").replace("    command: npm run screenshots\n    browser: true\n", "    command: npm run screenshots\n") });
  s2.seedRun([q], { ask: { subject: q.input.command } });
  await assert.rejects(s2.call({}), /screen capture/);
  assert.equal(s.responses.length + s2.responses.length, 0);
});

test("#2834 AC-6: the entry that init --propose prints passes the gate once it is in the base config with matching files", async (t) => {
  const { proposeBaseline } = await import("../workflow/lib/stack.mjs");
  const { default: YAML } = await import("yaml");
  const ui = fs.mkdtempSync(path.join(os.tmpdir(), "apm-propose-"));
  t.after(() => fs.rmSync(ui, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ui, "web"));
  fs.writeFileSync(path.join(ui, "web/app.js"), "x");
  fs.writeFileSync(path.join(ui, "package.json"), JSON.stringify({ name: "x", dependencies: { react: "18.0.0" } }));
  const [entry] = proposeBaseline(ui).verification;
  assert.equal(entry.browser, true);
  assert.deepEqual(entry.capture, { command: "npm run screenshots", sources: ["web/**", "scripts/screenshots/**"], flags: [] });
  const s = setup(t);
  commitBase(s, {
    files: [],
    config: YAML.stringify({ verification: [entry] }),
    write: { "package.json": JSON.stringify({ scripts: { screenshots: "node scripts/screenshots/run.mjs" } }), "scripts/screenshots/run.mjs": "//\n", "web/app.js": "x" },
  });
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command: "npm run screenshots -- --out .apm/tmp/after" } };
  s.seedRun([q], { ask: { subject: q.input.command } });
  await s.call({});
  assert.equal(s.responses.length, 1);
});

test("#2834: an npm script that differs from the base, or a lifecycle script, is refused", async (t) => {
  const s = setup(t);
  commitBase(s);
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command: "npm run screenshots" } };
  s.seedRun([q], { ask: { subject: q.input.command } });
  const file = path.join(s.worktree, "package.json");
  const original = fs.readFileSync(file, "utf8");
  const pkg = JSON.parse(original);
  for (const scripts of [{ ...pkg.scripts, screenshots: "node scripts/screenshots/run.mjs --x" }, { ...pkg.scripts, prescreenshots: "id" }, { ...pkg.scripts, postscreenshots: "id" }]) {
    fs.writeFileSync(file, JSON.stringify({ ...pkg, scripts }));
    await assert.rejects(s.call({}), /screen capture/);
  }
  fs.writeFileSync(file, original);
  await s.call({});
  assert.equal(s.responses.length, 1);
});

// A second, well-formed declaration for the direct file head `./scripts/screenshots.sh`.
const SECOND = `  - name: second\n    paths: ["web/**"]\n    artifact: shots\n    command: ./scripts/screenshots.sh\n${captureBlock("./scripts/screenshots.sh", ["scripts/screenshots.sh", "web/**"]).block}`;
const refuseCapture = async (t, { config, write, files = [], command }) => {
  const s = setup(t);
  commitBase(s, { files, config, write });
  const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command } };
  s.seedRun([q], { ask: { subject: command } });
  await assert.rejects(s.call({}), /screen capture/, config);
  assert.equal(s.responses.length, 0);
};

// The command names the base script line instead of `npm run screenshots`; each change of the worktree scripts is one test.
for (const change of ["screenshots", "prescreenshots", "postscreenshots"]) {
  test(`a branch cannot change the npm script or add a lifecycle script, case ${change}`, async (t) => {
    const s = setup(t);
    commitBase(s);
    const command = "node scripts/screenshots/run.mjs --out .apm/tmp/after";
    const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command } };
    s.seedRun([q], { ask: { subject: command } });
    const file = path.join(s.worktree, "package.json");
    const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, [change]: "id" } }));
    await assert.rejects(s.call({}), /screen capture/);
    assert.equal(s.responses.length, 0);
  });
}

test("the same command passes when the worktree scripts equal the base", async (t) => {
  const s = setup(t);
  commitBase(s);
  const command = "node scripts/screenshots/run.mjs --out .apm/tmp/after";
  s.seedRun([{ id: HOOK.id, name: "Bash", kind: "tool", input: { command } }], { ask: { subject: command } });
  await s.call({});
  assert.equal(s.responses.length, 1);
});

const NULL_FLAGS = entryYaml({ command: "./scripts/other.sh", block: '    browser: true\n    capture:\n      command: ./scripts/other.sh\n      sources: ["scripts/other.sh"]\n      flags: null\n' });
const NPM_NO_MANIFEST = entryYaml(captureBlock("npm run screenshots", ["scripts/screenshots.sh"]));
const SKIPPED_BASE = { write: SH, command: "./scripts/screenshots.sh" };

// One test for each case, so each one can run alone against an older gate.
for (const [name, options] of Object.entries({
  // The script runs tools/screenshots, which the base does not contain: Node could run a branch-added tools/screenshots.js.
  "entry file: an extensionless script entry that the base does not contain": {
    config: entryYaml(captureBlock("npm run screenshots", ["tools/screenshots", "web/**"])),
    write: { "package.json": JSON.stringify({ scripts: { screenshots: "node tools/screenshots" } }), "tools/screenshots.js": "//\n", "web/app.js": "x" },
    command: "npm run screenshots",
  },
  "entry file: a direct file head that is missing from the base": {
    config: entryYaml(captureBlock("./scripts/screenshots.sh", ["scripts/screenshots.sh", "web/**"])),
    write: { "web/app.js": "x" },
    command: "./scripts/screenshots.sh",
  },
  "declaration: a source in node_modules": { ...SKIPPED_BASE, config: entryYaml(captureBlock("./scripts/screenshots.sh", ["scripts/screenshots.sh", "node_modules/fixture/index.js"])) },
  "declaration: a source in .apm": { ...SKIPPED_BASE, config: entryYaml(captureBlock("./scripts/screenshots.sh", ["scripts/screenshots.sh", ".apm/x"])) },
  // flags: null is no list: the gate refuses, and the valid second declaration gets no approval from the same file.
  "declaration: flags null refuses the valid second declaration of the same file": { ...SKIPPED_BASE, config: `${NULL_FLAGS}${SECOND}` },
  // No package.json at the base for an npm declaration: the failed read refuses the file head of another declaration too.
  "declaration: a failed package.json read refuses the direct file head of another declaration": { ...SKIPPED_BASE, config: `${NPM_NO_MANIFEST}${SECOND}` },
})) {
  test(`capture gate refusal, ${name}`, async (t) => {
    await refuseCapture(t, options);
  });
}

test("an npm script in the base that runs a file outside the declared sources, or something else, is refused", async (t) => {
  for (const line of ["node tools/shoot.mjs", "playwright test"]) {
    const s = setup(t);
    commitBase(s, {
      files: [],
      config: entryYaml(captureBlock("npm run screenshots", ["web/**"])),
      write: { "package.json": JSON.stringify({ scripts: { screenshots: line } }), "tools/shoot.mjs": "//\n", "web/app.js": "x" },
    });
    const q = { id: HOOK.id, name: "Bash", kind: "tool", input: { command: "npm run screenshots" } };
    s.seedRun([q], { ask: { subject: q.input.command } });
    await assert.rejects(s.call({}), /screen capture/, line);
    assert.equal(s.responses.length, 0);
  }
});
