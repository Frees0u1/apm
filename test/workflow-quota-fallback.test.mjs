import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deriveOverseer } from "../server/overseer.ts";
import { overlay, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { dispatch, nextJob } from "../workflow/lib/dispatch.mjs";
import { isRateLimited, parseRetryAt, rateLimitReason } from "../workflow/lib/protocol.mjs";
import { TEMPLATE as MEMORY_TEMPLATE } from "../workflow/lib/memory.mjs";
import { PACKAGE_ROOT, install as installSkills } from "../workflow/lib/skills.mjs";
import { spawnWorker } from "../workflow/lib/spawn.mjs";
import { stateDir, writeJson } from "../workflow/lib/state.mjs";
import { useLocalProfile } from "./profile-helper.mjs";
import {
  backlogBudget,
  evaluateQuotaGate,
  providerQuotaStatus,
  quotaGate,
  readQuotaState,
  resumeQuota,
  selectProvider,
  watch,
} from "../workflow/lib/watch.mjs";

const baseYaml = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");

function makeSingleConfig(root, extra = {}, probes = null) {
  const base = parseConfig(baseYaml).config;
  const { config, errors } = validateConfig(
    overlay(base, {
      dispatch: { provider: "claude", providers: ["claude"], roles: {} },
      quota: { enabled: true, pausePercent: 90, providers: {} },
      ...extra,
    }),
  );
  assert.deepEqual(errors, []);
  const providers = { ...(config.providers || {}) };
  if (probes) {
    for (const [k, fn] of Object.entries(probes)) providers[k] = { ...(providers[k] || {}), quota: fn };
  }
  return { ...config, providers, root };
}

function makeConfig(root, extra = {}, probes = null) {
  const base = parseConfig(baseYaml).config;
  const defaults = {
    dispatch: {
      provider: "agy:gemini",
      providers: ["agy:gemini", "agy:claude-gpt", "claude"],
      roles: {
        implementer: ["agy:gemini", "agy:claude-gpt", "claude"],
        planner: ["claude"],
        lander: ["agy:gemini", "claude"],
      },
    },
    quota: {
      enabled: true,
      pausePercent: 90,
      providers: {
        "agy:gemini": { pausePercent: 90 },
        "agy:claude-gpt": { pausePercent: 90 },
        claude: { pausePercent: 90 },
      },
    },
  };
  const { config, errors } = validateConfig(overlay(overlay(base, defaults), extra));
  assert.deepEqual(errors, []);
  const providers = { ...(config.providers || {}) };
  if (probes) {
    for (const [k, fn] of Object.entries(probes)) providers[k] = { ...(providers[k] || {}), quota: fn };
  }
  return { ...config, providers, root };
}

const realGit = ["/usr/bin/git", "/opt/homebrew/bin/git"].find((p) => fs.existsSync(p)) || "git";

async function withTempRepo(fn) {
  const saved = process.env.XDG_STATE_HOME;
  const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "apm-qfb-state-"));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-qfb-repo-")));
  process.env.XDG_STATE_HOME = stateHome;
  try {
    execFileSync(realGit, ["init", "-q"], { cwd: root });
    fs.mkdirSync(path.join(root, ".github"), { recursive: true });
    fs.writeFileSync(path.join(root, ".github", "apm.example.yml"), baseYaml);
    return await fn(root, stateDir(root));
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    fs.rmSync(stateHome, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const okReport = (issue, pr = 99) =>
  `Done.\n\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "implementer", issue, pr, status: "awaiting-approval", next: "verify", needs: null, summary: "implemented" })}\n\`\`\`\n`;

test("protocol: windowed rate-limit detection, epoch/ISO retry parsing and reason extraction", () => {
  assert.ok(isRateLimited("err\nYou've hit your 5-hour limit. Resets at 2026-12-05T15:00:00Z"));
  assert.ok(isRateLimited("err\nYou've hit your weekly limit."));
  assert.ok(isRateLimited("status: RESOURCE_EXHAUSTED"));
  assert.ok(!isRateLimited("Documented the 5-hour window and 429 handling.\nAll tests pass."));

  assert.equal(parseRetryAt("Claude AI usage limit reached|1733300000"), 1733300000 * 1000);
  assert.equal(parseRetryAt("Quota exceeded; resets at 2026-12-05T15:00:00Z"), Date.parse("2026-12-05T15:00:00Z"));
  assert.equal(rateLimitReason("", "line1\nYou've hit your 5-hour limit"), "You've hit your 5-hour limit");
});

test("quota exhaustion: names every provider, skip reason and earliest reset time (single and multi-provider)", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    const agyData = {
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 95, resetsAt: Math.floor((t0 + 60 * 60_000) / 1000) },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 10, resetsAt: Math.floor((t0 + 180 * 60_000) / 1000) },
      ],
      error: null,
    };
    const claudeData = { windows: [], error: "hit your 5-hour limit" };
    const cfg = makeConfig(root, {}, { agy: () => agyData, claude: () => claudeData });

    // agy:gemini over threshold (resets +60m), agy:claude-gpt in runtime cooldown (+20m), claude probe error.
    writeJson(path.join(dir, "quota-agy.json"), { provider: "agy", ...agyData, readAt: t0 });
    writeJson(path.join(dir, "quota-claude.json"), { provider: "claude", ...claudeData, readAt: t0 });
    writeJson(path.join(dir, "dispatch.json"), {
      handled: {},
      cooldownUntil: 0,
      providerCooldowns: {
        "agy:claude-gpt": { until: t0 + 20 * 60_000, reason: "429 Too Many Requests", setAt: t0 },
      },
    });

    const sel = selectProvider(cfg, dir, "implementer", { now: t0 });
    assert.equal(sel.provider, null);
    assert.equal(sel.earliestResetAt, t0 + 20 * 60_000);
    assert.deepEqual(sel.checked.map((c) => [c.provider, c.skipKind]), [
      ["agy:gemini", "threshold"],
      ["agy:claude-gpt", "cooldown"],
      ["claude", "error"],
    ]);
    assert.match(sel.reason, /agy:gemini \(gemini:5h 95% >= 90%, resets 2026-12-05T15:00:00Z\)/);
    assert.match(sel.reason, /agy:claude-gpt \(rate-limited \(429 Too Many Requests\), cooldown until 2026-12-05T14:20:00Z\)/);
    assert.match(sel.reason, /claude \(probe error: hit your 5-hour limit\)/);
    assert.match(sel.reason, /earliest reset 2026-12-05T14:20:00Z/);

    const gate = evaluateQuotaGate(cfg, dir, "implementer", { now: t0 });
    assert.equal(gate.status, "paused");
    const pausedContent = fs.readFileSync(path.join(dir, "PAUSED"), "utf8");
    assert.match(pausedContent, /all providers unavailable:.*earliest reset 2026-12-05T14:20:00Z/);

    // Board OverseerSheet reads PAUSED verbatim (read-only contract).
    const board = deriveOverseer("acme/widgets", dir, {
      pausedDispatch: null, paused: pausedContent, overseer: null, watch: null, dispatch: null, dispatchLog: null, agents: [], handled: [], quotas: [],
    }, t0);
    assert.equal(board.state, "paused");
    assert.equal(board.quota, pausedContent.trim());

    // Auto-recovery once earliest reset (+20m) passes: PAUSED is cleared automatically!
    const stillPaused = evaluateQuotaGate(cfg, dir, "implementer", { now: t0 + 10 * 60_000 });
    assert.equal(stillPaused.status, "paused");
    assert.ok(fs.existsSync(path.join(dir, "PAUSED")));

    const recovered = evaluateQuotaGate(cfg, dir, "implementer", { now: t0 + 21 * 60_000 });
    assert.equal(recovered.status, "ok");
    assert.equal(recovered.resumedFromPause, true);
    assert.equal(recovered.provider, "agy:claude-gpt");
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));

    // Single-provider config still names the provider, skip reason and reset time in PAUSED.
    const single = makeSingleConfig(root);
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 94, resetsAt: Math.floor((t0 + 45 * 60_000) / 1000) }],
      error: null,
      readAt: t0,
    });
    const singleGate = quotaGate(single, dir, "implementer", { now: t0 });
    assert.match(singleGate, /^paused: all providers unavailable: claude \(5h 94% >= 90%, resets 2026-12-05T14:45:00Z\) — earliest reset 2026-12-05T14:45:00Z$/);
  });
});

test("narrow role exhaustion does not clobber PAUSED when implementer still has an available provider", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    const cfg = makeConfig(root); // planner: [claude], implementer: [agy:gemini, agy:claude-gpt, claude]
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy",
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 20, resetsAt: null },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 10, resetsAt: null },
      ],
      error: null,
      readAt: t0,
    });
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 95, resetsAt: Math.floor((t0 + 30 * 60_000) / 1000) }],
      error: null,
      readAt: t0,
    });
    const plannerGate = evaluateQuotaGate(cfg, dir, "planner", { now: t0 });
    assert.equal(plannerGate.status, "paused");
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")), "planner exhaustion must not pause implementer");

    // When planner is healthy and PAUSED does not exist, evaluating planner does not unnecessarily probe implementer providers.
    let agyProbes = 0;
    const probeCfg = makeConfig(root, {}, {
      agy: () => { agyProbes++; return { windows: [{ name: "gemini:5h", group: "gemini", usedPercent: 10 }], error: null }; },
      claude: () => ({ windows: [{ name: "5h", usedPercent: 10 }], error: null }),
    });
    fs.rmSync(path.join(dir, "quota-agy.json"), { force: true });
    writeJson(path.join(dir, "quota-claude.json"), { provider: "claude", windows: [{ name: "5h", usedPercent: 10 }], error: null, readAt: t0 });
    assert.equal(evaluateQuotaGate(probeCfg, dir, "planner", { now: t0 }).status, "ok");
    assert.equal(agyProbes, 0);
  });
});

test("cooldown-aware fallback works even when quota.enabled is false; pool cooldowns stay isolated", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    const cfg = makeConfig(root, {
      quota: { enabled: false, pausePercent: 90, providers: {} },
    });
    writeJson(path.join(dir, "dispatch.json"), {
      handled: {},
      cooldownUntil: 0,
      providerCooldowns: {
        "agy:gemini": { until: t0 + 30 * 60_000, reason: "Quota exceeded", setAt: t0 },
      },
    });
    const sel = selectProvider(cfg, dir, "implementer", { now: t0 });
    assert.equal(sel.provider, "agy:claude-gpt");
    assert.equal(sel.fallback, true);
    assert.match(sel.reason, /agy:gemini rate-limited.*falling back to agy:claude-gpt/);
    assert.equal(backlogBudget(cfg, dir, { now: t0 }).ok, true);

    // Put all three in runtime cooldown -> backlogBudget and quotaGate both pause even with quota.enabled: false.
    writeJson(path.join(dir, "dispatch.json"), {
      handled: {},
      cooldownUntil: 0,
      providerCooldowns: {
        "agy:gemini": { until: t0 + 30 * 60_000, reason: "Quota exceeded", setAt: t0 },
        "agy:claude-gpt": { until: t0 + 15 * 60_000, reason: "Quota exceeded", setAt: t0 },
        claude: { until: t0 + 45 * 60_000, reason: "hit your limit", setAt: t0 },
      },
    });
    assert.equal(backlogBudget(cfg, dir, { now: t0 }).ok, false);
    const gate = evaluateQuotaGate(cfg, dir, "implementer", { now: t0 });
    assert.equal(gate.status, "paused");
    assert.equal(gate.earliestResetAt, t0 + 15 * 60_000);
    assert.ok(fs.existsSync(path.join(dir, "PAUSED")));

    // Once agy:claude-gpt's cooldown expires (+16m), PAUSED clears automatically.
    const rec = evaluateQuotaGate(cfg, dir, "implementer", { now: t0 + 16 * 60_000 });
    assert.equal(rec.status, "ok");
    assert.equal(rec.resumedFromPause, true);
    assert.equal(rec.provider, "agy:claude-gpt");
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));
  });
});

test("dispatch: pre-dispatch fallback resolves the fallback provider's own model and effort (not primary's)", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    const cfg = makeConfig(root);
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy",
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 95, resetsAt: Math.floor((t0 + 60 * 60_000) / 1000) },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 92, resetsAt: Math.floor((t0 + 60 * 60_000) / 1000) },
      ],
      error: null,
      readAt: t0,
    });
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 10, resetsAt: null }],
      error: null,
      readAt: t0,
    });

    // nextJob reflects roleProviders(implementer)[0] (agy:gemini), NOT blindly locking claude to gemini's model.
    const issue = { number: 73, title: "Fallback", labels: [{ name: "PendingPick" }, { name: "Size:S" }], body: "" };
    assert.equal(nextJob({ prs: [], blocked: [], ready: [issue], backlog: [] }, {}, cfg).model, "gemini-4-neon-medium");

    const runs = [];
    let stateLabel = "PendingPick";
    const gh = {
      openIssues: () => (stateLabel === "PendingPick" ? [{ ...issue, labels: [{ name: stateLabel }, { name: "Size:S" }] }] : []),
      openPrs: () => [],
      issueItems: () => [],
      json: (cmd, arg) => {
        if (cmd === "pr" && arg === "view") return { state: "OPEN", isDraft: false, author: { login: "bot" }, reviewRequests: [{ login: "alice" }] };
        return issue;
      },
      setState: (_n, _s, to) => { stateLabel = to; },
      comment: () => {},
    };
    const logs = [];
    await dispatch(cfg, {
      deps: {
        now: () => t0,
        log: (l) => logs.push(l),
        notify: () => {},
        claimDispatcher: () => ({ ok: true }),
        gh,
        ensureWorktree: () => root,
        agentArgs: (_c, _r, provider, job, _cwd, text) => [provider.target, job.model, job.effort, text],
        runAgent: async (provider, args) => {
          runs.push({ target: provider.target, model: args[1], effort: args[2] });
          return { code: 0, output: okReport(73, 101) };
        },
      },
    });
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0], { target: "claude", model: "sonnet", effort: "medium" });
    assert.equal(stateLabel, "PendingReview");
    assert.ok(logs.some((l) => /provider fallback \(implementer\):.*falling back to claude/.test(l)));
  });
});

test("dispatch: runtime rate-limit fallback immediately retries next configured provider, then pauses & auto-resumes on reset", async () => {
  await withTempRepo(async (root, dir) => {
    let clock = Date.parse("2026-12-05T14:00:00Z");
    const cfg = makeConfig(root, { dispatch: { cooldownMinutes: 30 } });
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy",
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 20, resetsAt: null },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 20, resetsAt: null },
      ],
      error: null,
      readAt: clock,
    });
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 95, resetsAt: Math.floor((clock + 45 * 60_000) / 1000) }],
      error: null,
      readAt: clock,
    });

    const issue = { number: 73, title: "Runtime fallback", labels: [{ name: "PendingPick" }, { name: "Size:S" }], body: "" };
    let issueState = "PendingPick";
    const ghComments = [];
    const gh = {
      openIssues: () => (issueState === "PendingPick" ? [{ ...issue, labels: [{ name: issueState }, { name: "Size:S" }] }] : []),
      openPrs: () => [],
      issueItems: () => [],
      json: (cmd, arg) => {
        if (cmd === "pr" && arg === "view") return { state: "OPEN", isDraft: false, author: { login: "bot" }, reviewRequests: [{ login: "alice" }] };
        return issue;
      },
      setState: (_n, _s, to) => { issueState = to; },
      comment: (n, body) => ghComments.push([n, body]),
    };

    // Pass 1: agy:gemini hits a runtime limit (resets +60m), immediately retries agy:claude-gpt,
    // which ALSO hits a runtime limit (resets +20m); claude is already over quota (+45m).
    // All 3 exhausted -> no GitHub comments (3A), issue restored to PendingPick, PAUSED written with earliest reset (+20m).
    const cfgWithProbes = makeConfig(
      root,
      { dispatch: { cooldownMinutes: 30 } },
      {
        agy: () => ({
          windows: [
            { name: "gemini:5h", group: "gemini", usedPercent: 20, resetsAt: null },
            { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 20, resetsAt: null },
          ],
          error: null,
        }),
        claude: () => ({
          windows: [{ name: "5h", usedPercent: 95, resetsAt: Math.floor((Date.parse("2026-12-05T14:00:00Z") + 45 * 60_000) / 1000) }],
          error: null,
        }),
      },
    );
    const attempts = [];
    const notifications = [];
    const logs = [];
    const runPass = (mode, opts = {}) =>
      dispatch(cfgWithProbes, {
        ...opts,
        deps: {
          now: () => clock,
          log: (l) => logs.push(l),
          notify: (key, title, message) => notifications.push({ key, title, message }),
          claimDispatcher: () => ({ ok: true }),
          gh,
          ensureWorktree: () => root,
          agentArgs: (_c, _r, provider, job, _cwd, text) => [provider.target, job.model, job.effort, text],
          runAgent: async (provider, args) => {
            attempts.push({ target: provider.target, model: args[1], prompt: args[3] });
            if (mode === "all-limited") {
              if (provider.target === "agy:gemini") return { code: 1, output: "Error: Quota exceeded, resets at 2026-12-05T15:00:00Z" };
              if (provider.target === "agy:claude-gpt") return { code: 1, output: "Error: 429 Too Many Requests, resets at 2026-12-05T14:20:00Z" };
            }
            if (mode === "fallback-succeeds") {
              if (provider.target === "agy:gemini") return { code: 1, output: "Error: Quota exceeded" };
              return { code: 0, output: okReport(73, 200) };
            }
            return { code: 0, output: okReport(73, 201) };
          },
        },
      });

    await runPass("all-limited");
    assert.deepEqual(attempts.map((a) => [a.target, a.model]), [
      ["agy:gemini", "gemini-4-neon-medium"],
      ["agy:claude-gpt", "claude-sonnet-5-5-high"],
    ]);
    assert.match(attempts[1].prompt, /previous run on agy:gemini hit a usage limit; check git status and git log/);
    assert.equal(issueState, "PendingPick", "issue returns to PendingPick so it auto-dispatches on reset");
    assert.equal(ghComments.length, 0, "Decision 3A: no GitHub comments posted on quota exhaustion");
    assert.ok(fs.existsSync(path.join(dir, "PAUSED")));
    const pausedText = fs.readFileSync(path.join(dir, "PAUSED"), "utf8");
    assert.match(pausedText, /agy:gemini.*2026-12-05T15:00:00Z/);
    assert.match(pausedText, /agy:claude-gpt.*2026-12-05T14:20:00Z/);
    assert.match(pausedText, /claude.*95% >= 90%/);
    assert.match(pausedText, /earliest reset 2026-12-05T14:20:00Z/);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].key, "quota");

    // Pass 2 (+10m, before earliest reset +20m): stays paused, launches 0 agents.
    clock += 10 * 60_000;
    attempts.length = 0;
    await runPass("succeed");
    assert.equal(attempts.length, 0);
    assert.ok(fs.existsSync(path.join(dir, "PAUSED")));

    // Pass 3 (+21m, after agy:claude-gpt cooldown expires): auto-clears PAUSED and dispatches on agy:claude-gpt!
    clock += 11 * 60_000;
    await runPass("succeed");
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));
    assert.equal(attempts.length, 1);
    assert.deepEqual([attempts[0].target, attempts[0].model], ["agy:claude-gpt", "claude-sonnet-5-5-high"]);
    assert.equal(issueState, "PendingReview");
    assert.ok(logs.some((l) => /quota recovered: PAUSED cleared, resuming dispatch on agy:claude-gpt/.test(l)));
  });
});

test("dispatch --force bypasses pause and cooldowns for an immediate one-shot run", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    const cfg = makeConfig(root);
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy",
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 98, resetsAt: Math.floor((t0 + 60 * 60_000) / 1000) },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 98, resetsAt: Math.floor((t0 + 60 * 60_000) / 1000) },
      ],
      error: null,
      readAt: t0,
    });
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 98, resetsAt: Math.floor((t0 + 60 * 60_000) / 1000) }],
      error: null,
      readAt: t0,
    });
    writeJson(path.join(dir, "dispatch.json"), {
      handled: {},
      cooldownUntil: t0 + 30 * 60_000,
      providerCooldowns: { "agy:gemini": { until: t0 + 30 * 60_000, reason: "limit", setAt: t0 } },
    });
    fs.writeFileSync(path.join(dir, "PAUSED"), `${new Date(t0).toISOString()} all providers unavailable`);

    const issue = { number: 73, title: "Forced", labels: [{ name: "PendingPick" }, { name: "Size:S" }], body: "" };
    let issueState = "PendingPick";
    const attempts = [];
    const gh = {
      openIssues: () => (issueState === "PendingPick" ? [{ ...issue, labels: [{ name: issueState }, { name: "Size:S" }] }] : []),
      openPrs: () => [],
      issueItems: () => [],
      json: (cmd, arg) => (cmd === "pr" && arg === "view" ? { state: "OPEN", isDraft: false, author: { login: "bot" }, reviewRequests: [{ login: "alice" }] } : issue),
      setState: (_n, _s, to) => { issueState = to; },
      comment: () => {},
    };
    await dispatch(cfg, {
      force: true,
      deps: {
        now: () => t0,
        log: () => {},
        notify: () => {},
        claimDispatcher: () => ({ ok: true }),
        gh,
        ensureWorktree: () => root,
        agentArgs: (_c, _r, provider, job) => [provider.target, job.model],
        runAgent: async (provider) => {
          attempts.push(provider.target);
          // Even in --force, if primary hits a real runtime limit, fall back to the next provider!
          if (provider.target === "agy:gemini") return { code: 1, output: "Error: Quota exceeded" };
          return { code: 0, output: okReport(73, 300) };
        },
      },
    });
    assert.deepEqual(attempts, ["agy:gemini", "agy:claude-gpt"]);
    assert.equal(issueState, "PendingReview");
  });
});

test("dispatch: land phase falls back to another lander provider on a runtime rate limit", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    const cfg = makeConfig(root, { quota: { enabled: false } });
    const pr = { number: 55, title: "PR", isDraft: false, author: { login: "bot" }, headRefOid: "aaaa1111", headRefName: "agent/issue-73", baseRefName: "main", isCrossRepository: false, labels: [] };
    let landed = false;
    const attempts = [];
    const gh = {
      openIssues: () => (landed ? [] : [{ number: 73, title: "T", labels: [{ name: "PendingReview" }] }]),
      openPrs: () => (landed ? [] : [pr]),
      prItems: () => [{ at: "2026-12-05T13:00:00Z", body: "", login: "alice", bot: false, approved: true, commit: "aaaa1111" }],
      issueItems: () => [],
      json: (cmd, arg) => {
        if (cmd === "pr" && arg === "view") return { state: landed ? "MERGED" : "OPEN", headRefOid: "aaaa1111" };
        return { number: 73, state: landed ? "closed" : "open", labels: [{ name: "Size:S" }] };
      },
      setState: () => {},
      comment: () => {},
    };
    await dispatch(cfg, {
      deps: {
        now: () => t0,
        log: () => {},
        notify: () => {},
        claimDispatcher: () => ({ ok: true }),
        cleanup: () => {},
        gh,
        ensureWorktree: () => root,
        agentArgs: (_c, _r, provider) => [provider.target],
        runAgent: async (provider) => {
          attempts.push(provider.target);
          if (provider.target === "agy:gemini") return { code: 1, output: "Error: usage limit reached" };
          landed = true;
          return { code: 0, output: '```apm-report\n{"v":1,"role":"lander","issue":73,"pr":55,"status":"done","next":"none","needs":null,"summary":"merged"}\n```' };
        },
      },
    });
    assert.deepEqual(attempts, ["agy:gemini", "claude"]);
  });
});

test("start-work quota reserve keeps pending work queued without globally pausing", async () => {
  await withTempRepo(async (root, dir) => {
    const now = Date.now();
    const quota = { enabled: true, pausePercent: 90, startWorkPercent: 75 };
    const cfg = makeSingleConfig(root, { quota });
    const issue = { number: 73, title: "Work", labels: [{ name: "PendingPick" }, { name: "Size:S" }] };
    const gh = { openIssues: () => [issue], openPrs: () => [], issueItems: () => [], json: () => issue };
    const cacheUsage = (usedPercent) => writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude", windows: [{ name: "5h", usedPercent }], error: null, readAt: now,
    });
    cacheUsage(75);
    assert.equal(evaluateQuotaGate(cfg, dir, "implementer").status, "ok");
    assert.equal(evaluateQuotaGate(cfg, dir, "implementer", { startWork: true }).status, "reserved");
    assert.equal(evaluateQuotaGate(makeSingleConfig(root), dir, "implementer", { startWork: true }).status, "ok");
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));

    const multi = makeConfig(root, {
      quota, dispatch: { roles: { implementer: ["claude", "agy:gemini"] } },
    });
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy", windows: [{ name: "gemini:5h", group: "gemini", usedPercent: 50 }], error: null, readAt: now,
    });
    assert.equal(evaluateQuotaGate(multi, dir, "implementer").provider, "claude");
    assert.equal(evaluateQuotaGate(multi, dir, "implementer", { startWork: true }).provider, "agy:gemini");

    const log = [];
    await dispatch(cfg, { dryRun: true, deps: { gh, now: () => now, log: (line) => log.push(line) } });
    assert.ok(log.some((line) => line.includes("new work deferred")));

    const spawn = (extra) => spawnWorker(cfg, gh, {
      id: "ov1", issue: 73, phase: "implement", dryRun: true, ...extra,
    }, { currentClaim: () => ({ id: "ov1" }) });
    await assert.rejects(spawn({}), { code: "QUOTA_EXHAUSTED" });
    await assert.rejects(spawn({ provider: "claude" }), { code: "QUOTA_EXHAUSTED" });
    assert.equal((await spawn({ continuation: true })).provider, "claude");
    assert.equal((await spawn({ phase: "revise", pr: 74 })).provider, "claude");
    assert.equal((await spawn({ force: true })).provider, "claude");
    cacheUsage(90);
    await assert.rejects(spawn({ continuation: true }), { code: "QUOTA_EXHAUSTED" });
    cacheUsage(75);

    let passes = 0;
    const wake = await watch(cfg, gh, [], {
      intervalMs: 1, now: () => now,
      guard: () => {
        if (++passes === 2) cacheUsage(74);
        if (passes > 2) throw new Error("Watch did not wake below the start threshold");
      },
    });
    assert.equal(passes, 2);
    assert.equal(wake, "ready to dispatch: #73");
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));
  });
});

test("watch: wakes once when entering pause, sleeps while paused, and wakes on quota recovery", async () => {
  await withTempRepo(async (root, dir) => {
    let clock = Date.parse("2026-12-05T14:00:00Z");
    const resetAt = Math.floor((clock + 5 * 60_000) / 1000);
    const cfg = makeSingleConfig(
      root,
      {},
      { claude: () => ({ windows: [{ name: "5h", usedPercent: clock >= resetAt * 1000 ? 0 : 95, resetsAt: resetAt }], error: null }) },
    );
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 95, resetsAt: resetAt }],
      error: null,
      readAt: clock,
    });
    const gh = {
      openIssues: () => [{ number: 73, title: "Work", labels: [{ name: "PendingPick" }] }],
      openPrs: () => [],
      issueItems: () => [],
    };

    // First watch: PAUSED does not exist yet -> enters pause, writes PAUSED, wakes overseer once.
    const entered = await watch(cfg, gh, [], { intervalMs: 1, now: () => clock });
    assert.match(entered, /^quota guard: paused: all providers unavailable: claude .*earliest reset 2026-12-05T14:05:00Z$/);
    assert.ok(fs.existsSync(path.join(dir, "PAUSED")));

    // Second watch: PAUSED already exists -> stays waiting while paused (no immediate exit or ready-to-dispatch spin),
    // then wakes with `quota recovered` once the reset window passes!
    let passes = 0;
    const recovered = await watch(cfg, gh, [], {
      intervalMs: 1,
      now: () => clock,
      guard: () => {
        passes++;
        if (passes === 3) clock += 6 * 60_000;
      },
    });
    assert.equal(passes, 3);
    assert.match(recovered, /^quota recovered: claude available; ready to dispatch: #73$/);
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));
  });
});

test("cached probe error expires and re-probes once its stated retry time passes", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    let probes = 0;
    const cfg = makeSingleConfig(
      root,
      {},
      {
        claude: () => {
          probes++;
          return { windows: [{ name: "5h", usedPercent: 5, resetsAt: null }], error: null };
        },
      },
    );
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [],
      error: "hit your usage limit, resets at 2026-12-05T14:04:00Z",
      readAt: t0,
    });
    // Before 14:04: uses cached error without probing.
    const before = evaluateQuotaGate(cfg, dir, "implementer", { now: t0 + 2 * 60_000 });
    assert.equal(before.status, "paused");
    assert.equal(before.earliestResetAt, Date.parse("2026-12-05T14:04:00Z"));
    assert.equal(probes, 0);

    // At 14:05 (still within 10m cache window, but past the stated 14:04 retry time!): expires error, re-probes, clears PAUSED!
    const after = evaluateQuotaGate(cfg, dir, "implementer", { now: t0 + 5 * 60_000 });
    assert.equal(probes, 1);
    assert.equal(after.status, "ok");
    assert.equal(after.resumedFromPause, true);
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));
  });
});

test("spawnWorker: picks fallback pool/provider and refuses when all providers are exhausted", async () => {
  await withTempRepo(async (root, dir) => {
    const cfg = makeConfig(root);
    const now = Date.now();
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy",
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 96, resetsAt: Math.floor((now + 3600_000) / 1000) },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 15, resetsAt: null },
      ],
      error: null,
      readAt: now,
    });
    writeJson(path.join(dir, "quota-claude.json"), { provider: "claude", windows: [{ name: "5h", usedPercent: 20 }], error: null, readAt: now });
    const gh = { json: () => ({ number: 73, labels: [{ name: "Size:S" }] }), setState: () => {} };

    // Falls back from agy:gemini to agy:claude-gpt, keeping pool target & pool model!
    const picked = await spawnWorker(cfg, gh, { id: "ov1", issue: 73, phase: "implement", dryRun: true }, { currentClaim: () => ({ id: "ov1" }) });
    assert.equal(picked.provider, "agy:claude-gpt");
    assert.equal(picked.fallback, true);
    assert.equal(picked.model, "claude-sonnet-5-5-high");
    assert.match(picked.parse, /--provider agy:claude-gpt --run [0-9a-f]{12}$/);

    // Exhaust all providers -> refuses with QUOTA_EXHAUSTED instead of silently launching config.dispatch.provider!
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy",
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 96, resetsAt: Math.floor((now + 3600_000) / 1000) },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 95, resetsAt: Math.floor((now + 1800_000) / 1000) },
      ],
      error: null,
      readAt: now,
    });
    writeJson(path.join(dir, "quota-claude.json"), { provider: "claude", windows: [{ name: "5h", usedPercent: 99 }], error: null, readAt: now });
    const err = await spawnWorker(cfg, gh, { id: "ov1", issue: 73, phase: "implement", dryRun: true }, { currentClaim: () => ({ id: "ov1" }) }).catch((e) => e);
    assert.equal(err.code, "QUOTA_EXHAUSTED");
    assert.match(err.message, /all providers unavailable:.*agy:gemini.*agy:claude-gpt.*claude/);
  });
});

test("resumeQuota and readQuotaState: clears PAUSED, cooldowns and cached probe errors; readQuotaState never probes", async () => {
  await withTempRepo(async (root, dir) => {
    const t0 = Date.parse("2026-12-05T14:00:00Z");
    const cfg = makeConfig(root);
    writeJson(path.join(dir, "quota-agy.json"), { provider: "agy", windows: [], error: "agy usage failed", readAt: t0 });
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 95, resetsAt: Math.floor((t0 + 30 * 60_000) / 1000) }],
      error: null,
      readAt: t0,
    });
    writeJson(path.join(dir, "dispatch.json"), {
      handled: {},
      cooldownUntil: t0 + 30 * 60_000,
      providerCooldowns: {
        "agy:gemini": { until: t0 + 20 * 60_000, reason: "limit", setAt: t0 },
        claude: { until: t0 + 40 * 60_000, reason: "limit", setAt: t0 },
      },
      notified: { quota: t0 },
    });
    fs.writeFileSync(path.join(dir, "PAUSED"), `${new Date(t0).toISOString()} all providers unavailable`);

    // readQuotaState reads files only without spawning live probes.
    const st = readQuotaState(cfg, dir, "implementer", { now: t0 });
    assert.equal(st.paused, true);
    assert.equal(st.recovered, false);
    assert.equal(st.earliestResetAt, "2026-12-05T14:20:00Z");

    // Per-provider resume clears PAUSED, agy:gemini cooldown, and quota-agy.json error, leaving claude cooldown intact.
    const partial = resumeQuota(cfg, dir, { provider: "agy:gemini", hours: 2, now: t0 });
    assert.equal(partial.clearedPause, true);
    assert.deepEqual(partial.clearedCooldowns, ["agy:gemini"]);
    assert.deepEqual(partial.clearedErrors, ["quota-agy.json"]);
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));
    assert.ok(!fs.existsSync(path.join(dir, "quota-agy.json")));
    assert.ok(fs.existsSync(path.join(dir, "quota-claude.json")), "non-error quota file is preserved");
    const afterPartial = JSON.parse(fs.readFileSync(path.join(dir, "dispatch.json"), "utf8"));
    assert.equal(afterPartial.providerCooldowns["agy:gemini"], undefined);
    assert.ok(afterPartial.providerCooldowns.claude, "other provider cooldown remains");

    // Active override ignores generic probe failure ("probe failed"), while hard rate-limit refusal still counts.
    writeJson(path.join(dir, "quota-agy.json"), { provider: "agy", windows: [], error: "agy usage failed", readAt: t0 + 1000 });
    assert.equal(providerQuotaStatus(cfg, dir, "agy:gemini", { now: t0 + 2000 }).available, true);
    writeJson(path.join(dir, "quota-agy.json"), { provider: "agy", windows: [], error: "You've hit your usage limit", readAt: t0 + 1000 });
    assert.equal(providerQuotaStatus(cfg, dir, "agy:gemini", { now: t0 + 2000 }).available, false);

    // Global resume clears remaining cooldowns (including claude and legacy cooldownUntil).
    const full = resumeQuota(cfg, dir, { hours: 4, now: t0 + 5000 });
    assert.deepEqual(full.clearedCooldowns.sort(), ["claude", "global"]);
    assert.deepEqual(full.clearedErrors, ["quota-agy.json"]);

    // When quota.enabled is false and all runtime cooldowns have expired while PAUSED still exists on disk,
    // readQuotaState recognizes recovery instead of reporting paused forever.
    const guardOff = makeConfig(root, { quota: { enabled: false, pausePercent: 90, providers: {} } });
    writeJson(path.join(dir, "dispatch.json"), {
      handled: {},
      cooldownUntil: 0,
      providerCooldowns: {
        "agy:gemini": { until: t0 + 10 * 60_000, reason: "limit", setAt: t0 },
        "agy:claude-gpt": { until: t0 + 10 * 60_000, reason: "limit", setAt: t0 },
        claude: { until: t0 + 10 * 60_000, reason: "limit", setAt: t0 },
      },
    });
    fs.writeFileSync(path.join(dir, "PAUSED"), `${new Date(t0).toISOString()} all providers unavailable — earliest reset 2026-12-05T14:10:00Z`);
    const beforeExpiry = readQuotaState(guardOff, dir, "implementer", { now: t0 + 5 * 60_000 });
    assert.equal(beforeExpiry.paused, true);
    assert.equal(beforeExpiry.recovered, false);
    const afterExpiry = readQuotaState(guardOff, dir, "implementer", { now: t0 + 15 * 60_000 });
    assert.equal(afterExpiry.paused, false);
    assert.equal(afterExpiry.recovered, true);
    assert.equal(afterExpiry.provider, "agy:gemini");
  });
});

test("cli: quota check, quota resume [--dispatch], dispatch --force --dry-run, and status quota display", async () => {
  const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-qfb-state-"));
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-qfb-home-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-qfb-repo-"));
  const stubBin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-qfb-bin-"));
  try {
    execFileSync(realGit, ["init", "-q"], { cwd: repo });
    execFileSync(realGit, ["remote", "add", "origin", "https://github.com/acme/qfb.git"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), baseYaml);
    fs.writeFileSync(path.join(repo, ".github", "apm", "verifier-memory.md"), MEMORY_TEMPLATE);
    useLocalProfile(repo, {
      text: [
        "dispatch:",
        "  provider: agy:gemini",
        "  providers: [agy:gemini, claude]",
        "review:",
        "  providers: [claude]",
        "quota:",
        "  enabled: true",
        "  pausePercent: 90",
      ].join("\n"),
    });
    // Install skills at user scope inside fakeHome (avoids project .agents/skills triggering codex partly-installed check).
    const savedHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const cfg = parseConfig(baseYaml).config;
      installSkills(cfg, "agy", "user", repo);
      installSkills(cfg, "claude", "user", repo);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }

    // Stub gh, agy and claude on PATH so doctor and CLI subcommands run deterministically offline.
    fs.writeFileSync(
      path.join(stubBin, "gh"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gh version 2.69.0"; exit 0; fi
case "$*" in
  *"issues?state=open"*) echo '[[{"number":73,"title":"Quota fallback","labels":[{"name":"PendingPick"},{"name":"Size:S"}],"body":"","user":{"login":"alice","type":"User"}}]]' ;;
  *) echo '[]' ;;
esac
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(stubBin, "agy"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agy 1.5.25"; exit 0; fi\nexit 0\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(stubBin, "claude"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi\nexit 0\n`, { mode: 0o755 });
    const env = { ...process.env, HOME: fakeHome, XDG_STATE_HOME: stateHome, PATH: `${stubBin}${path.delimiter}/usr/bin${path.delimiter}/bin${path.delimiter}${process.env.PATH}` };
    const run = (...args) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], { cwd: repo, encoding: "utf8", env });

    const dir = run("state").stdout.trim();
    const now = Date.now();
    const resetAt = Math.floor((now + 40 * 60_000) / 1000);
    writeJson(path.join(dir, "quota-agy.json"), {
      provider: "agy",
      windows: [{ name: "gemini:5h", group: "gemini", usedPercent: 95, resetsAt: resetAt }],
      error: null,
      readAt: now,
    });
    writeJson(path.join(dir, "quota-claude.json"), {
      provider: "claude",
      windows: [{ name: "5h", usedPercent: 92, resetsAt: resetAt + 600 }],
      error: null,
      readAt: now,
    });

    // 1. quota check reports all exhausted (exit 3) with earliestResetAt and writes PAUSED.
    const qc = run("quota", "--json");
    assert.equal(qc.status, 3, qc.stderr);
    const qcJson = JSON.parse(qc.stdout);
    assert.equal(qcJson.provider, null);
    assert.equal(qcJson.earliestResetAt, new Date(resetAt * 1000).toISOString().replace(/\.\d+Z$/, "Z"));
    assert.equal(qcJson.checked[0].resetsAt, qcJson.earliestResetAt);
    assert.match(qcJson.gate, /all providers unavailable:.*agy:gemini.*claude.*earliest reset/);

    // 2. status (text and --json) surfaces PAUSED without running live probes.
    const st = run("status", "--fast");
    assert.equal(st.status, 0, st.stderr);
    assert.match(st.stdout, /Quota\s+PAUSED — all providers unavailable:.*earliest reset/);
    const stJson = JSON.parse(run("status", "--fast", "--json").stdout);
    assert.equal(stJson.quota.paused, true);
    assert.equal(stJson.quota.earliestResetAt, qcJson.earliestResetAt);

    // 3. dispatch --dry-run sees paused; dispatch --force --dry-run bypasses pause and previews the job.
    const dryPaused = run("dispatch", "--dry-run");
    assert.equal(dryPaused.status, 0, dryPaused.stderr);
    assert.match(dryPaused.stdout, /\[dry-run\] quota guard: paused:/);
    const dryForced = run("dispatch", "--force", "--dry-run");
    assert.equal(dryForced.status, 0, dryForced.stderr);
    assert.match(dryForced.stdout, /\[dry-run\] would run .*"issue":73.*"provider":"agy:gemini"/);

    // 4. quota resume clears PAUSED, cooldowns and cached probe errors.
    writeJson(path.join(dir, "dispatch.json"), { handled: {}, cooldownUntil: 0, providerCooldowns: { "agy:gemini": { until: now + 600_000, reason: "limit" } } });
    const res = run("quota", "resume", "--hours", "2");
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /cleared PAUSED, cooldowns \(agy:gemini\)/);
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));

    // 5. quota check now passes (exit 0) with override active.
    const qcAfter = run("quota", "--json");
    assert.equal(qcAfter.status, 0, qcAfter.stderr);
    assert.equal(JSON.parse(qcAfter.stdout).provider, "agy:gemini");

    // 6. quota resume --dispatch clears PAUSED and immediately invokes dispatch (returns "nothing to do" when queue empty).
    fs.writeFileSync(path.join(dir, "PAUSED"), `${new Date(now).toISOString()} paused`);
    fs.writeFileSync(path.join(stubBin, "gh"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gh version 2.69.0"; exit 0; fi\necho '[]'\n`, { mode: 0o755 });
    const resDisp = run("quota", "resume", "--dispatch");
    assert.equal(resDisp.status, 0, resDisp.stderr);
    assert.match(resDisp.stdout, /resumed; cleared PAUSED/);
    assert.match(resDisp.stdout, /nothing to do/);
    assert.ok(!fs.existsSync(path.join(dir, "PAUSED")));
  } finally {
    fs.rmSync(stateHome, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(stubBin, { recursive: true, force: true });
  }
});
