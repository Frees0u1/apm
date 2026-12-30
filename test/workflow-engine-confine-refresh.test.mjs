// A rule change after a deploy reaches a live session: the engine rewrites a stale settings file on its next tick, and
// doctor names a file it cannot rewrite. Temp folders only: no provider binary, port or network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { confineStaleCheck } from "../workflow/lib/doctor.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { confineStale, confineWorktree } from "../workflow/lib/engine/confine.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { readRun } from "../workflow/lib/engine/runs.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { readSession } from "../workflow/lib/supervisor-session.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { briefSupervisor } from "../workflow/lib/engine/supervisor-agent.mjs";
import { planItem } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");
const RULE = "Bash(apm-flow request file:*)";
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
const SETTINGS = ".claude/settings.local.json";

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-refresh-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repo(t) {
  const root = tmp(t);
  git(root, "init", "-q");
  git(root, "commit", "-q", "--allow-empty", "-m", "x");
  return root;
}

const read = (cwd) => JSON.parse(fs.readFileSync(path.join(cwd, SETTINGS), "utf8"));
// The file as a session confined before the rule change holds it: the rule is a deny, not an ask.
function age(cwd) {
  const cur = read(cwd);
  const p = cur.permissions;
  fs.writeFileSync(path.join(cwd, SETTINGS), JSON.stringify({ ...cur, permissions: { ...p, deny: [...p.deny, RULE], ask: (p.ask ?? []).filter((x) => x !== RULE) } }, null, 2));
}

test("a primary checkout's file with the request-file rule under deny is stale; confining again moves it to ask (AC-1, AC-3)", (t) => {
  const root = repo(t);
  const r = { role: "supervisor", provider: "claude" };
  confineWorktree(config, r, root);
  assert.equal(confineStale(config, r, root).stale, false, "a file just written is current");
  assert.ok(read(root).permissions.ask.includes(RULE));
  age(root);
  const stale = confineStale(config, r, root);
  assert.equal(stale.stale, true);
  assert.match(stale.detail, /deny holds Bash\(apm-flow request file:\*\)/);
  confineWorktree(config, r, root);
  const after = read(root).permissions;
  assert.ok(after.ask.includes(RULE) && !after.deny.includes(RULE));
  assert.equal(confineStale(config, r, root).stale, false);
});

test("both providers replace old admin denies and keep unrelated settings", (t) => {
  for (const provider of ["claude", "codebuddy"]) {
    const root = repo(t);
    const r = { role: "supervisor", provider };
    confineWorktree(config, r, root);
    const file = path.join(root, `.${provider}/settings.local.json`);
    const settings = JSON.parse(fs.readFileSync(file, "utf8"));
    const old = ["Bash(apm-flow settings set:*)", "Bash(apm-flow engine handoff:*)"];
    settings.permissions.deny.push(...old);
    settings.permissions.ask = settings.permissions.ask.filter((x) => !old.includes(x));
    settings.custom = true;
    fs.writeFileSync(file, JSON.stringify(settings));
    confineWorktree(config, r, root);
    const result = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(result.custom, true);
    assert.ok(result.permissions.deny.includes("Bash(apm-flow merge:*)"));
    for (const rule of old) {
      assert.ok(result.permissions.ask.includes(rule));
      assert.ok(!result.permissions.deny.includes(rule));
    }
    confineWorktree(config, r, root);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), result);
  }
});

test("a file with invalid JSON is not stale and is never written; doctor names it (AC-4, AC-5)", (t) => {
  const root = repo(t);
  const r = { role: "supervisor", provider: "claude" };
  fs.mkdirSync(path.join(root, ".claude"));
  fs.writeFileSync(path.join(root, SETTINGS), "{ not json");
  const c = confineStale(config, r, root);
  assert.equal(c.stale, false);
  assert.match(c.problem, /cannot read/);
  const before = fs.readFileSync(path.join(root, SETTINGS), "utf8");
  assert.ok(confineWorktree(config, r, root).problems.length, "the writer refuses it as well");
  assert.equal(fs.readFileSync(path.join(root, SETTINGS), "utf8"), before, "the bytes stay");
  const doctor = confineStaleCheck(config, { supervisor: { provider: "claude" }, root });
  assert.equal(doctor.ok, false);
  assert.equal(doctor.level, "warn");
  assert.match(doctor.detail, /supervisor: cannot read/);
  assert.match(doctor.fix, /repair the JSON/);
});

test("doctor warns for a stale file of the supervisor and of a live run, and is ok once rewritten (AC-5)", (t) => {
  const root = repo(t);
  const wt = path.join(root, "wt");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  const run = { run: "r1", role: "implementer", provider: "claude", cwd: wt, ref: { issue: 12 } };
  confineWorktree(config, { role: "supervisor", provider: "claude" }, root);
  confineWorktree(config, run, wt);
  assert.equal(confineStaleCheck(config, { runs: [run], supervisor: { provider: "claude" }, root }).ok, true);
  age(root);
  age(wt);
  const warn = confineStaleCheck(config, { runs: [run], supervisor: { provider: "claude" }, root });
  assert.equal(warn.ok, false);
  assert.match(warn.detail, /supervisor: /);
  assert.match(warn.detail, /run r1 \(implementer #12\): /);
  assert.match(warn.fix, /next engine tick/);
});

// An engine whose implementer run is live in a linked worktree of a fresh repository.
async function liveRun(t) {
  const root = repo(t);
  const wt = path.join(root, "wt");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  const dir = tmp(t);
  let clock = T0;
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: [{ number: 12, title: "Issue 12", body: "", labels: [{ name: "Ready" }], items: [planItem()], complete: true }], prs: [] };
  writeSnapshot(dir, snapshot);
  const cfg = { ...config, root, dispatch: { ...config.dispatch, provider: "claude", providers: ["claude"], roles: {}, capacity: { implementer: 1 } } };
  const engine = {
    dir, state: filesState(dir), config: cfg, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: `work on ${job.issue}`, cwd: wt, title: "Fix it" }) },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  const started = (await tick(engine)).started;
  assert.equal(started.length, 1);
  return { dir, engine, wt, root, run: started[0].run, advance: (ms) => (clock += ms) };
}

test("one tick rewrites the stale file of a live run, records refreshed, and leaves a current file alone (AC-2)", async (t) => {
  const { dir, engine, wt, run, advance } = await liveRun(t);
  const confines = () => readEvents(dir, { run }).filter((e) => e.kind === "run.confine");
  const initial = confines().length;
  advance(30_000);
  await tick(engine);
  assert.equal(confines().length, initial, "a current file is not written again");
  age(wt);
  advance(30_000);
  await tick(engine);
  const refreshed = confines().filter((e) => e.refreshed);
  assert.equal(refreshed.length, 1);
  assert.ok(!read(wt).permissions.deny.includes(RULE));
  assert.ok(read(wt).permissions.ask.includes(RULE));
  advance(30_000);
  await tick(engine);
  assert.equal(confines().filter((e) => e.refreshed).length, 1, "written once, not every tick");
  assert.ok(readRun(dir, run).rulesRefreshedAt, "the run records that its session still runs on the old rules");
});

test("one tick rewrites the primary checkout's file of a live supervisor (AC-1)", async (t) => {
  const root = repo(t);
  const dir = tmp(t);
  let clock = T0;
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: [], prs: [] };
  writeSnapshot(dir, snapshot);
  const cfg = { ...config, root, dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".config"), XDG_STATE_HOME: path.join(dir, ".state") }, now: () => clock });
  const engine = { dir, state: filesState(dir), config: cfg, store, repo: "acme/widgets", now: () => clock, backends: { memory: mem }, launcher: { backend: "memory", build: () => ({ prompt: "x", cwd: root, title: "x" }) }, github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) } };
  requestDecision(dir, { kind: "stalled", key: "run:r1:lost", target: "run:r1:lost", ref: { issue: 12 }, question: "What?", options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds" }] }, T0);
  assert.equal((await briefSupervisor(engine)).created, true, "the supervisor exists and its file was written");
  assert.ok(read(root).permissions.ask.includes(RULE));
  age(root);
  assert.ok(read(root).permissions.deny.includes(RULE));
  clock += 30_000;
  await tick(engine);
  const after = read(root).permissions;
  assert.ok(after.ask.includes(RULE) && !after.deny.includes(RULE));
  assert.ok(readEvents(dir).some((e) => e.kind === "supervisor.confine" && e.refreshed));
  assert.ok(readSession(dir).agent.rulesRefreshedAt, "the session record says its session still runs on the old rules");
  assert.match(confineStaleCheck(config, { supervisor: readSession(dir).agent, root }).detail, /supervisor: its file was rewritten at .*read its rules at start/);
});

test("the primary checkout's allow list is not judged and stays when the file is rewritten", async (t) => {
  const root = repo(t);
  const r = { role: "supervisor", provider: "claude" };
  confineWorktree(config, r, root);
  const mine = "Bash(my-own-tool:*)";
  const cur = read(root);
  fs.writeFileSync(path.join(root, SETTINGS), JSON.stringify({ ...cur, permissions: { ...cur.permissions, allow: [...cur.permissions.allow, mine] } }));
  assert.equal(confineStale(config, r, root).stale, false, "an added allow entry alone is not stale");
  age(root);
  assert.equal(confineStale(config, r, root).stale, true);
  confineWorktree(config, r, root, { keepAllow: true });
  const after = read(root).permissions;
  assert.ok(after.allow.includes(mine), "the maintainer's entry stays");
  assert.ok(after.ask.includes(RULE) && !after.deny.includes(RULE));
});

test("a maintainer's claimed session is not rewritten by a tick", async (t) => {
  const root = repo(t);
  const dir = tmp(t);
  let clock = T0;
  const mem = memoryBackend();
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: [], prs: [] });
  const cfg = { ...config, root, dispatch: { ...config.dispatch, provider: "claude", providers: [] } };
  const engine = { dir, state: filesState(dir), config: cfg, repo: "acme/widgets", now: () => clock, backends: { memory: mem } };
  const agent = mem.create({ title: "mine", provider: "claude", cwd: root, labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, metadata: { "apm.role": "supervisor", "apm.repo": "acme/widgets" }, prompt: "x" });
  await agent;
  confineWorktree(config, { role: "supervisor", provider: "claude" }, root);
  age(root);
  const aged = fs.readFileSync(path.join(root, SETTINGS), "utf8");
  clock += 30_000;
  await tick(engine);
  assert.equal(fs.readFileSync(path.join(root, SETTINGS), "utf8"), aged, "no engine-created supervisor is recorded, so no file is written");
});

test("doctor names two live runs that share a folder separately, with their own fix", (t) => {
  const root = repo(t);
  const wt = path.join(root, "wt");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  const a = { run: "r1", role: "implementer", provider: "claude", cwd: wt, ref: { issue: 12 } };
  const b = { run: "r2", role: "reviewer", provider: "claude", cwd: wt, ref: { issue: 12 } };
  confineWorktree(config, a, wt);
  age(wt);
  const out = confineStaleCheck(config, { runs: [a, b], root });
  assert.equal(out.ok, false);
  assert.match(out.detail, /shares its folder with another live run, so the engine does not rewrite it/);
  assert.doesNotMatch(out.fix, /next engine tick rewrites the file/);
});

test("a tick leaves an invalid settings file of a live run untouched (AC-4)", async (t) => {
  const { engine, wt, advance } = await liveRun(t);
  fs.writeFileSync(path.join(wt, SETTINGS), "{ not json");
  advance(30_000);
  await tick(engine);
  assert.equal(fs.readFileSync(path.join(wt, SETTINGS), "utf8"), "{ not json");
});

test("a tick removes the four old admin denies from the primary checkout, adds their asks and keeps unrelated settings and required denies (#2460 AC-4)", async (t) => {
  const ADMIN_RULES = [
    "Bash(apm-flow profile set:*)",
    "Bash(apm-flow profile unset:*)",
    "Bash(apm-flow profile edit:*)",
    "Bash(apm-flow engine handoff:*)",
  ];
  const root = repo(t);
  const dir = tmp(t);
  let clock = T0;
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: [], prs: [] };
  writeSnapshot(dir, snapshot);
  const cfg = { ...config, root, dispatch: { ...config.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: path.join(dir, ".config"), XDG_STATE_HOME: path.join(dir, ".state") }, now: () => clock });
  const engine = { dir, state: filesState(dir), config: cfg, store, repo: "acme/widgets", now: () => clock, backends: { memory: mem }, launcher: { backend: "memory", build: () => ({ prompt: "x", cwd: root, title: "x" }) }, github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) } };
  requestDecision(dir, { kind: "stalled", key: "run:r1:lost", target: "run:r1:lost", ref: { issue: 12 }, question: "What?", options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds" }] }, T0);
  assert.equal((await briefSupervisor(engine)).created, true);
  // Simulate an old primary-checkout settings file with all four rules under deny (not ask) plus unrelated keys.
  const cur = read(root);
  const customAllow = "Bash(my-local-tool:*)";
  fs.writeFileSync(path.join(root, SETTINGS), JSON.stringify({
    ...cur,
    env: { CUSTOM_FLAG: "keep-me" },
    permissions: {
      ...cur.permissions,
      allow: [...cur.permissions.allow, customAllow],
      deny: [...cur.permissions.deny, ...ADMIN_RULES],
      ask: (cur.permissions.ask ?? []).filter((r) => !ADMIN_RULES.includes(r)),
    },
  }, null, 2));
  clock += 30_000;
  await tick(engine);
  const after = read(root);
  for (const rule of ADMIN_RULES) {
    assert.ok(!after.permissions.deny.includes(rule), `removed from deny: ${rule}`);
    assert.ok(after.permissions.ask.includes(rule), `added to ask: ${rule}`);
  }
  assert.deepEqual(after.env, { CUSTOM_FLAG: "keep-me" }, "unrelated settings preserved");
  assert.ok(after.permissions.allow.includes(customAllow), "maintainer allow entry preserved");
  for (const required of ["Bash(gh pr merge:*)", "Bash(apm-flow merge:*)"]) {
    assert.ok(after.permissions.deny.includes(required), `required deny preserved: ${required}`);
  }
});
