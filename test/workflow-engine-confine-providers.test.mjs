// Engine runs of codex, muse and agy under the memory backend: the compiled rules of the role reach the provider through its
// adapter's channels. No provider binary, port or network: the create spec and the worktree are inspected.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { placeholderValues } from "../workflow/lib/agysettings.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { confineWorktree, launchChanged } from "../workflow/lib/engine/confine.mjs";
import { excludeOutbox } from "../workflow/lib/engine/delivery.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { compile } from "../workflow/lib/policy.mjs";
import { capabilityGaps, providerFor, WORKTREE_SETTINGS } from "../workflow/lib/providers/index.mjs";
import { planItem } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");
const report = (r) => "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```\n";
const issue = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [planItem()], complete: true });
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-confine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A linked worktree of a fresh repository, and an engine whose implementer runs on `provider`.
function setup(t, provider) {
  const root = tmp(t);
  git(root, "init", "-q");
  git(root, "commit", "-q", "--allow-empty", "-m", "x");
  const wt = path.join(root, "wt");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-12", wt);
  const dir = tmp(t);
  let clock = T0;
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: [issue(12, ["Ready"])], prs: [] };
  writeSnapshot(dir, snapshot);
  const config = { ...base, dispatch: { ...base.dispatch, provider, providers: [provider], roles: {}, capacity: { implementer: 1 } } };
  const engine = {
    dir, state: filesState(dir), config, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: `work on ${job.issue}`, cwd: wt, title: "Fix it" }) },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, wt, advance: (ms) => (clock += ms) };
}

test("codex: an engine run is created with the launch options compile() gives its role", async (t) => {
  const { dir, mem, engine, wt } = setup(t, "codex");
  const started = (await tick(engine)).started;
  assert.equal(started.length, 1);
  const compiled = compile(engine.config, "implementer", "codex", placeholderValues(engine.config, wt));
  assert.ok(compiled.launch, "the adapter compiles launch options");
  assert.deepEqual(mem.byRun(started[0].run).launch, compiled.launch);
  assert.deepEqual(providerFor("codex").launchOptions(compiled), compiled.launch);
  assert.deepEqual(impl.readBinding(filesState(dir), 12).agent.launch, compiled.launch, "the binding records what the session was created with");
  const rulesFile = path.join(wt, ".codex", "rules", "apm.rules");
  assert.ok(readEvents(dir, { run: started[0].run }).some((e) => e.kind === "run.confine" && e.file === rulesFile && !e.problems.length));
  assert.equal(fs.readFileSync(rulesFile, "utf8"), compiled.rules, "the worktree holds the role's execpolicy rules");
  assert.ok(compiled.rules.includes('prefix_rule(pattern=["git","push","origin","main"], decision="forbidden")'));
  assert.ok(!compiled.rules.includes('decision="allow"'), "an allow would run outside the sandbox");
  assert.ok(!/approval_policy|full-auto/.test(`${compiled.rules}${JSON.stringify(compiled.args)}${JSON.stringify(compiled.launch)}`), "the retired settings are not used");
  excludeOutbox(wt);
  assert.equal(git(wt, "status", "--porcelain").toString().trim(), "", "the rules file is git-excluded");
});

test("codex: a worktree reused by another role holds only the new role's rules", (t) => {
  const { engine, wt } = setup(t, "codex");
  const rulesFile = path.join(wt, ".codex", "rules", "apm.rules");
  // Codex loads every *.rules file of the folder: one a run left there is removed with the rest.
  fs.mkdirSync(path.dirname(rulesFile), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(rulesFile), "zz.rules"), 'prefix_rule(pattern=["bash","-lc"], decision="allow")\n');
  for (const role of ["implementer", "planner"]) {
    const confined = confineWorktree(engine.config, { role, provider: "codex" }, wt);
    assert.deepEqual(confined.problems, []);
    assert.equal(confined.file, rulesFile);
    assert.equal(fs.readFileSync(rulesFile, "utf8"), compile(engine.config, role, "codex", placeholderValues(engine.config, wt)).rules);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(rulesFile)), ["apm.rules"], "only this role's file is left in the rules folder");
  assert.ok(fs.readFileSync(rulesFile, "utf8").includes('pattern=["git","push"], decision="forbidden"'), "the planner file forbids every push, which the implementer's does not");
});

test("codex: the primary checkout gets no rules file", (t) => {
  const root = tmp(t);
  git(root, "init", "-q");
  const { engine } = setup(t, "codex");
  assert.equal(confineWorktree(engine.config, { role: "supervisor", provider: "codex" }, root).file, null);
  assert.equal(fs.existsSync(path.join(root, ".codex")), false);
});

test("codex: the launch options are Paseo's providerOptions of the role's sandbox; a role without write stays workspace-write", () => {
  const config = { ...base, dispatch: { ...base.dispatch, provider: "codex" } };
  const writer = compile(config, "implementer", "codex", { gitcommon: "/r/.git" });
  assert.deepEqual(writer.launch, { sandbox_mode: "workspace-write", sandbox_workspace_write: { network_access: true, writable_roots: ["/r/.git"] } });
  assert.deepEqual(writer.args, ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "-c", 'sandbox_workspace_write.writable_roots=["/r/.git"]']);
  // A linked worktree: Codex makes its own git directory read-only, which overrides the writable common one, so both are roots.
  const linked = compile(config, "implementer", "codex", { gitcommon: "/r/.git", gitdir: "/r/.git/worktrees/w" });
  assert.deepEqual(linked.launch.sandbox_workspace_write.writable_roots, ["/r/.git", "/r/.git/worktrees/w"]);
  assert.ok(linked.args.includes('sandbox_workspace_write.writable_roots=["/r/.git","/r/.git/worktrees/w"]'));
  // A primary checkout has an empty {gitdir}: only {gitcommon}.
  assert.deepEqual(compile(config, "implementer", "codex", { gitcommon: "/r/.git", gitdir: "" }).launch.sandbox_workspace_write.writable_roots, ["/r/.git"]);
  // The headless command line stays read-only; an engine run must still write its scratch files and outbox under .apm/.
  const planner = compile(config, "planner", "codex", { gitcommon: "/r/.git" });
  assert.deepEqual(planner.args, ["--sandbox", "read-only"]);
  assert.deepEqual(planner.launch, { sandbox_mode: "workspace-write", sandbox_workspace_write: { network_access: true } });
});

for (const provider of ["agy", "muse", "opencode"]) {
  test(`${provider}: no channel at create, so the gap is declared and nothing is delivered`, async (t) => {
    const { dir, mem, engine, wt } = setup(t, provider);
    assert.equal(capabilityGaps(provider).engineRules, "broker-only");
    assert.equal(confineWorktree(engine.config, { role: "implementer", provider }, wt), null);
    const started = (await tick(engine)).started;
    assert.equal(started.length, 1);
    assert.equal(runs.readRun(dir, started[0].run).state, "running");
    assert.equal(mem.byRun(started[0].run).launch, null);
    assert.equal(git(wt, "status", "--porcelain").toString().trim(), "");
  });
}

test("delivered worktree files are listed in WORKTREE_SETTINGS and git-excluded; a provider with a launch option only has none", (t) => {
  assert.deepEqual(WORKTREE_SETTINGS, [".claude/settings.local.json", ".codex/rules/**", ".codebuddy/settings.local.json"]);
  for (const id of ["muse", "agy", "opencode"]) assert.deepEqual(providerFor(id).protectedPaths(), [], `${id} writes no worktree file`);
  const root = tmp(t);
  git(root, "init", "-q");
  excludeOutbox(root);
  const exclude = fs.readFileSync(path.join(root, ".git", "info", "exclude"), "utf8");
  for (const f of WORKTREE_SETTINGS) assert.ok(exclude.includes(f), `${f} is git-excluded`);
});

test("a turn sent to a bound codex session is confined again before it is sent, and a policy that does not compile is a confinement problem", async (t) => {
  const { dir, mem, engine, wt, advance } = setup(t, "codex");
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Allow?" }));
  advance(30_000);
  await tick(engine);
  // The agent (or anything else) changed the rules file between the turns: the next turn finds it rewritten.
  const rulesFile = path.join(wt, ".codex", "rules", "apm.rules");
  fs.writeFileSync(rulesFile, 'prefix_rule(pattern=["rm"], decision="allow")\n');
  impl.postEvent(filesState(dir), 12, { key: "c1", kind: "revise", head: null, source: "maintainer", text: "A" }, T0);
  advance(30_000);
  const turn = (await tick(engine)).started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the reply starts a turn");
  assert.equal(runs.readRun(dir, turn.run).backend.agentId, agentId, "the same session takes it");
  const confine = readEvents(dir, { run: turn.run }).filter((e) => e.kind === "run.confine");
  assert.equal(confine.length, 1, "the worktree was confined again before the turn");
  assert.deepEqual(confine[0].problems, []);
  assert.equal(fs.readFileSync(rulesFile, "utf8"), compile(engine.config, "implementer", "codex", placeholderValues(engine.config, wt)).rules);
  // A policy that no longer compiles is a problem, never a silent launch without rules.
  const broken = { ...engine.config, permissions: { ...engine.config.permissions, policies: { implement: ["bogus"] } } };
  const refused = confineWorktree(broken, { role: "implementer", provider: "codex" }, wt);
  assert.equal(refused.launch, null);
  assert.match(refused.problems.join(";"), /unknown capabilities: bogus/);
});

test("a bound codex session created with other options than the role's policy gives now cannot take the turn; a legacy binding is not judged", async (t) => {
  const { dir, mem, engine, advance } = setup(t, "codex");
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Allow?" }));
  advance(30_000);
  await tick(engine);
  // The maintainer takes push and gh away from the implementer: the sandbox a new session gets has no network.
  engine.config = { ...engine.config, permissions: { ...engine.config.permissions, policies: { implement: ["read", "write", "git"] } } };
  impl.postEvent(filesState(dir), 12, { key: "c1", kind: "revise", head: null, source: "maintainer", text: "A" }, T0);
  advance(30_000);
  await tick(engine);
  const turns = runs.listRuns(dir, { issue: 12 }).filter((r) => r.run !== first);
  assert.ok(turns.some((r) => /create options differ/.test(r.note ?? "")), "the turn is not sent to the session; the maintainer decides on a replacement");
  assert.equal([...mem.agents.values()].filter((a) => a.labels["apm.role"] === "implementer").length, 1, "the engine started no replacement by itself");
  assert.equal(launchChanged({ run: "r" }, { launch: { a: 1 }, problems: [] }), false, "a binding that recorded no options is not judged");
  assert.equal(launchChanged({ launch: null }, { launch: null, problems: [] }), false);
  assert.equal(launchChanged({ launch: { a: 1 } }, { launch: { a: 2 }, problems: [] }), true);
});
