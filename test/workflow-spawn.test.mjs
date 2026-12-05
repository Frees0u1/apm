import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { prompt } from "../workflow/lib/dispatch.mjs";
import { endedAgents, parseCommandFor, recordLine } from "../workflow/lib/report.mjs";
import { spawnJob, spawnWorker, startDetached, withBrief } from "../workflow/lib/spawn.mjs";
import { stateDir } from "../workflow/lib/state.mjs";
import { watch } from "../workflow/lib/watch.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const configFor = (root) => ({ ...parseConfig(template.replace("[octocat]", "[alice]")).config, root });

async function withState(fn) {
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
  try {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-")));
    execFileSync("git", ["init", "-q"], { cwd: root });
    return await fn(root);
  } finally {
    process.env.XDG_STATE_HOME = saved;
  }
}

test("agents.md: a spawned agent carries its pid; a report replaces the line without it", () => {
  let text = recordLine("", { ref: "#7", role: "implementer", status: "running", next: "report", id: "a1", provider: "claude", pid: 4242 }, "T1");
  assert.equal(text, "#7 implementer running -> report · since T1 · id:a1 · provider:claude · pid:4242\n");
  text = recordLine(text, { ref: "#7", role: "implementer", status: "awaiting-approval", next: "verify" }, "T2");
  assert.equal(text, "#7 implementer awaiting-approval -> verify · since T2 · id:a1 · provider:claude\n");
});

test("agents.md: only running lines with a dead pid count as ended", () => {
  const text = [
    "#7 implementer running -> report · since T · id:a1 · provider:claude · pid:11",
    "#8 implementer running -> report · since T · id:a2 · provider:claude · pid:12",
    "#9 implementer running -> report · since T · id:a3 · provider:claude",
    "#10 implementer awaiting-approval -> verify · since T · id:a4 · provider:claude · pid:13",
    "PR #30 lander running -> report · since T · id:a5 · pid:14",
  ].join("\n");
  const ended = endedAgents(text, (pid) => pid === 12);
  assert.deepEqual(ended.map((a) => a.ref), ["#7", "PR #30"]);
  assert.equal(parseCommandFor(ended[0]), "apm-flow report parse --issue 7 --record --role implementer --agent a1 --provider claude");
  assert.equal(parseCommandFor(ended[1]), "apm-flow report parse --pr 30 --record --role lander --agent a5");
});

test("spawn: the phase decides what is required", () => {
  assert.deepEqual(spawnJob({ issue: 5, phase: "implement" }), { phase: "implement", issue: 5, pr: null });
  assert.deepEqual(spawnJob({ issue: 5, pr: 9, phase: "land" }), { phase: "land", issue: 5, pr: 9 });
  assert.throws(() => spawnJob({ issue: 5, phase: "land" }), /--pr <n> is required/);
  assert.throws(() => spawnJob({ pr: 9, phase: "land" }), /--issue <n> is required/);
  assert.throws(() => spawnJob({ issue: 5, phase: "verify" }), /--phase is one of/);
});

test("spawn: the prompt asks the worker to post its report and clean up itself; the brief comes last", () => {
  const config = configFor("/r");
  const text = withBrief(prompt({ phase: "implement", issue: 5 }, config, "/w", { spawned: true }), "  Keep the README in step.  ");
  assert.match(text, /apm-flow report post --issue 5/);
  assert.match(text, /remove the worktree and branch yourself/);
  assert.doesNotMatch(text, /The dispatcher removes/);
  assert.match(text, /\n\nBrief from the overseer:\nKeep the README in step\.$/);
  assert.doesNotMatch(prompt({ phase: "implement", issue: 5 }, config, "/w"), /report post/);
});

test("spawn: refused without the overseer's claim", async () => {
  await withState(async (root) => {
    const config = configFor(root);
    const err = await spawnWorker(config, {}, { id: "x", issue: 5, phase: "implement" }, { currentClaim: () => ({ id: "y" }) }).catch((e) => e);
    assert.equal(err.code, "NOT_CLAIM");
    assert.match(err.message, /overseer y does/);
  });
});

test("spawn: starts detached, records running with its pid, moves the issue to Working", async () => {
  await withState(async (root) => {
    const config = configFor(root);
    const states = [];
    const gh = { json: () => ({ number: 5, labels: [] }), setState: (n, _s, to) => states.push([n, to]) };
    let ledger = "";
    let started;
    const r = await spawnWorker(config, gh, {
      id: "ov1", issue: 5, pr: 9, phase: "revise", brief: "be brief",
      editLedger: (edit) => { ledger = edit(ledger).text; },
    }, {
      currentClaim: () => ({ id: "ov1" }),
      ensureWorktree: () => "/w/issue-5",
      startDetached: async (args, o) => { started = { args, ...o }; return 4321; },
    });
    assert.equal(r.pid, 4321);
    assert.equal(started.cwd, "/w/issue-5");
    assert.equal(started.env.APM_ROLE, undefined);
    assert.ok(started.args.some((a) => /run its "revise" phase for PR #9 \(issue #5\)[\s\S]*Brief from the overseer:\nbe brief/.test(a)));
    assert.match(ledger, new RegExp(`^#5 implementer running -> report · since \\S+ · id:${r.id} · provider:claude · run:[0-9a-f]{12} · pid:4321\\n$`));
    assert.deepEqual(states, [[5, "Working"], [9, "Working"]]);
    assert.equal(r.parse, `apm-flow report parse --issue 5 --record --role implementer --agent ${r.id} --provider claude --run ${r.run}`);
    assert.match(r.run, /^[0-9a-f]{12}$/);
    assert.equal(started.env.APM_RUN_ID, undefined);
    assert.ok(started.args.some((a) => a.includes(`report post --issue 5 --run ${r.run}`)));
    assert.ok(r.logFile.startsWith(path.join(stateDir(root), "logs")));
  });
});

test("spawn: the dry run names the model, effort and where the size came from, so an unlabeled issue shows", async () => {
  await withState(async (root) => {
    const config = configFor(root);
    const run = (labels, extra = {}) => spawnWorker(config, { json: () => ({ number: 5, labels }) }, { id: "ov1", issue: 5, phase: "implement", provider: "claude", dryRun: true, ...extra }, { currentClaim: () => ({ id: "ov1" }) });
    const none = await run([]);
    assert.equal(none.pid, null);
    assert.deepEqual([none.model, none.effort, none.sizeFrom, none.size], ["opus", "medium", "default", "no Size label: models.default -> M"]);
    const small = await run([{ name: "Size:S" }]);
    assert.deepEqual([small.model, small.effort, small.sizeFrom, small.size], ["sonnet", "medium", "label", "size from label Size:S"]);
    const given = await run([], { model: "haiku", effort: "low" });
    assert.deepEqual([given.model, given.effort, given.size], ["haiku", "low", "model given; no Size label: models.default -> M"]);
  });
});

test("spawn: a detached process outlives its starter and writes to the log; a missing CLI is an error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-spawn-"));
  const logFile = path.join(dir, "run.log");
  const pid = await startDetached([process.execPath, "-e", "console.log('hello from the worker')"], { cwd: dir, env: process.env, logFile });
  assert.ok(pid > 0);
  for (let i = 0; i < 50 && !fs.readFileSync(logFile, "utf8").includes("hello"); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(fs.readFileSync(logFile, "utf8"), /hello from the worker/);
  await assert.rejects(startDetached(["apm-no-such-cli-xyz"], { cwd: dir, env: process.env, logFile }), /failed to start/);
});

test("watch: wakes when a spawned worker's process has ended", async () => {
  await withState(async (root) => {
    const config = configFor(root);
    const dir = stateDir(root);
    fs.mkdirSync(dir, { recursive: true });
    // A pid far above any real one: the process is gone.
    fs.writeFileSync(path.join(dir, "agents.md"), "#5 implementer running -> report · since T · id:a1 · provider:claude · pid:2147483000\n");
    const gh = { openIssues: () => [], openPrs: () => [], issueItems: () => [] };
    assert.match(await watch(config, gh, [], { intervalMs: 1 }), /^agent ended: #5 implementer \(pid 2147483000 gone\); record it: apm-flow report parse --issue 5 --record --role implementer --agent a1 --provider claude$/);
  });
});

// Quota and cooldown sharing with dispatch (issue #116).
const spawnOpts = (extra = {}) => ({ id: "ov1", issue: 5, phase: "implement", dryRun: true, ...extra });
const spawnDeps = { currentClaim: () => ({ id: "ov1" }) };
const gh5 = { json: () => ({ number: 5, labels: [] }) };
const cool = (dir, target, until = Date.now() + 3600_000) => fs.writeFileSync(path.join(dir, "dispatch.json"), JSON.stringify({ handled: {}, cooldownUntil: 0, providerCooldowns: { [target]: { until, reason: "429 too many requests", setAt: Date.now() } } }));

test("spawn: an explicit --provider in cooldown is an error that names why, never swapped for another", async () => {
  await withState(async (root) => {
    const config = configFor(root);
    cool(stateDir(root), "claude");
    const err = await spawnWorker(config, gh5, spawnOpts({ provider: "claude" }), spawnDeps).catch((e) => e);
    assert.equal(err.code, "QUOTA_EXHAUSTED");
    assert.match(err.message, /cannot spawn implementer on claude: rate-limited \(429 too many requests\)/);
    assert.match(err.message, /Not switching to another provider.*--force/);
    // Another provider is fine, and so is the same one after the cooldown is gone.
    assert.equal((await spawnWorker(config, gh5, spawnOpts({ provider: "codex" }), spawnDeps)).provider, "codex");
  });
});

test("spawn: --force bypasses the cooldown of an explicit provider and of automatic selection", async () => {
  await withState(async (root) => {
    const config = configFor(root);
    cool(stateDir(root), "claude");
    assert.equal((await spawnWorker(config, gh5, spawnOpts({ provider: "claude", force: true }), spawnDeps)).provider, "claude");
    assert.equal((await spawnWorker(config, gh5, spawnOpts({ force: true }), spawnDeps)).fallback, false);
  });
});

test("spawn: landing waves through the soft quota threshold for an explicit provider but not a cooldown", async () => {
  await withState(async (root) => {
    const config = configFor(root);
    cool(stateDir(root), "claude");
    const err = await spawnWorker(config, { json: () => ({ number: 5, labels: [], headRefOid: "abc" }) }, spawnOpts({ phase: "land", pr: 9, provider: "claude" }), spawnDeps).catch((e) => e);
    assert.equal(err.code, "QUOTA_EXHAUSTED");
  });
});

test("cooldowns: a detached worker's exit on a rate limit records one for its provider; a clean log records none", async () => {
  const { recordWorkerExit, readProviderCooldowns } = await import("../workflow/lib/watch.mjs");
  await withState(async (root) => {
    const config = configFor(root);
    const dir = stateDir(root);
    const log = path.join(dir, "logs", "spawn-issue-5-implement-ab12cd34-2026.log");
    fs.writeFileSync(log, "working\nError: 429 Too Many Requests: RESOURCE_EXHAUSTED\n");
    const cd = recordWorkerExit(config, dir, { agent: "ab12cd34", provider: "agy:gemini" });
    assert.equal(cd.target, "agy:gemini");
    assert.match(cd.reason, /429 Too Many Requests/);
    assert.ok(readProviderCooldowns(dir).cooldowns["agy:gemini"].until > Date.now());
    fs.writeFileSync(log, "all fine\n");
    assert.equal(recordWorkerExit(config, dir, { agent: "ab12cd34", provider: "claude" }), null);
    assert.equal(recordWorkerExit(config, dir, { agent: "other", provider: "claude" }), null);
    assert.deepEqual(Object.keys(readProviderCooldowns(dir).cooldowns), ["agy:gemini"]);
  });
});

test("cooldowns: concurrent writers under the state lock keep every cooldown; a held lock is waited for", async () => {
  const { withDispatchState, recordRateLimit, readProviderCooldowns } = await import("../workflow/lib/watch.mjs");
  const { withMutex } = await import("../workflow/lib/overseer.mjs");
  await withState(async (root) => {
    const config = configFor(root);
    const dir = stateDir(root);
    // Two writers one after the other inside a held lock's release window: both survive.
    recordRateLimit(config, dir, "claude", ["429 too many requests"]);
    withDispatchState(dir, (s) => { s.providerCooldowns.codex = { until: Date.now() + 1000, reason: "x", setAt: Date.now() }; });
    assert.deepEqual(Object.keys(readProviderCooldowns(dir).cooldowns).sort(), ["claude", "codex"]);
    // While another process holds the mutex the write waits for it, then lands.
    let inner;
    const held = withMutex(dir, Date.now(), () => {
      inner = withDispatchState(dir, (s) => { s.providerCooldowns.late = { until: Date.now() + 1000, reason: "x", setAt: Date.now() }; }, { now: Date.now(), retries: 1 });
      return { ok: true };
    }, "dispatch.json.lock");
    assert.ok(held.ok);
    assert.equal(inner, null, "busy while held");
    assert.equal(readProviderCooldowns(dir).cooldowns.late, undefined, "the blocked write did not land");
    assert.ok(withDispatchState(dir, (s) => { s.providerCooldowns.late = { until: Date.now() + 1000, reason: "x", setAt: Date.now() }; }));
    assert.ok(readProviderCooldowns(dir).cooldowns.late, "after release it does");
  });
});

test("cooldowns: dispatch's state save keeps a cooldown a worker exit recorded meanwhile, and a resume still wins", async () => {
  const { saveState } = await import("../workflow/lib/dispatch.mjs");
  const { recordRateLimit, readProviderCooldowns } = await import("../workflow/lib/watch.mjs");
  await withState(async (root) => {
    const config = configFor(root);
    const dir = stateDir(root);
    const file = path.join(dir, "dispatch.json");
    const old = { until: Date.now() + 3600_000, reason: "old", setAt: Date.now() - 10_000 };
    fs.writeFileSync(file, JSON.stringify({ handled: {}, cooldownUntil: 0, providerCooldowns: { gone: old, kept: old } }));
    // Dispatch started (loaded the file) ...
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    state.lastRunAt = Date.now() - 1000;
    // ... a quota resume removed `gone`, and a spawned worker's exit recorded `claude`, before dispatch saved.
    const disk = JSON.parse(fs.readFileSync(file, "utf8"));
    delete disk.providerCooldowns.gone;
    fs.writeFileSync(file, JSON.stringify(disk));
    recordRateLimit(config, dir, "claude", ["429 too many requests"]);
    saveState(file, state);
    assert.deepEqual(Object.keys(readProviderCooldowns(dir).cooldowns).sort(), ["claude", "kept"]);
  });
});
