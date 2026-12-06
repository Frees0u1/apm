import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { overlay, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { agyEffortProblem, commandPassesEffort, effortForIssue, effortForRole, effortFromModel, modelChoice } from "../workflow/lib/protocol.mjs";
import { runDoctor } from "../workflow/lib/doctor.mjs";
import {
  allParticipatingProviders,
  applyPermissionMode,
  discoverableProviders,
  filterAgyQuota,
  isUnsandboxed,
  parseAgyQuota,
  PROVIDERS,
  resolveProvider,
  roleProviders,
} from "../workflow/lib/providers.mjs";
import { reviewProviders, reviewTool } from "../workflow/lib/review.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { backlogBudget, quotaGate, selectProvider } from "../workflow/lib/watch.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const baseYaml = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");

test("agy provider: built-in safe defaults, permission mode mapping and quota parsing", () => {
  assert.ok(PROVIDERS.agy, "agy must be a built-in provider");
  assert.equal(isUnsandboxed(PROVIDERS.agy.command), false);
  assert.equal(commandPassesEffort(PROVIDERS.agy.command), false, "built-in agy command must not pass --effort");
  assert.equal(commandPassesEffort(PROVIDERS.agy.review.command), false, "built-in agy review command must not pass --effort");
  const autoAgy = applyPermissionMode(PROVIDERS.agy.command, PROVIDERS.agy, "auto");
  assert.equal(autoAgy[autoAgy.indexOf("--mode") + 1], "auto");
  const autoClaude = applyPermissionMode(PROVIDERS.claude.command, PROVIDERS.claude, "auto");
  assert.equal(autoClaude[autoClaude.indexOf("--permission-mode") + 1], "auto");
  const safeClaude = applyPermissionMode(PROVIDERS.claude.command, PROVIDERS.claude, "accept-edits");
  assert.equal(safeClaude[safeClaude.indexOf("--permission-mode") + 1], "acceptEdits");

  const sample = [
    "Quota:",
    "Gemini Models          Weekly Limit Remaining     98%   2026-12-11 23:02 +08",
    "Gemini Models          Five Hour Limit Remaining  15%   2026-12-05 04:02 +08",
    "Claude and GPT models  Weekly Limit Remaining     100%  1970-01-01 07:30 +0730",
    "Claude and GPT models  Five Hour Limit Remaining  100%  1970-01-01 07:30 +0730",
  ].join("\n");
  const parsed = parseAgyQuota(sample);
  assert.equal(parsed.error, null);
  assert.deepEqual(
    parsed.windows.map((w) => [w.name, w.usedPercent, w.resetsAt !== null]),
    [
      ["gemini:7d", 2, true],
      ["gemini:5h", 85, true],
      ["claude-gpt:7d", 0, false],
      ["claude-gpt:5h", 0, false],
    ],
  );
  const geminiOnly = filterAgyQuota(parsed, PROVIDERS.agy);
  assert.deepEqual(geminiOnly.windows.map((w) => w.name), ["gemini:7d", "gemini:5h"]);
  const claudeOnly = filterAgyQuota(parsed, { tiers: { deep: "claude-opus-5-5-high" }, models: {}, roles: {} });
  assert.deepEqual(claudeOnly.windows.map((w) => w.name), ["claude-gpt:7d", "claude-gpt:5h"]);

  // Piped non-TTY format (TSV + ISO-8601 UTC timestamps).
  const tsv = [
    "Gemini Models\tWeekly Limit Remaining\t92%\t2026-12-11T15:02:57Z",
    "Gemini Models\tFive Hour Limit Remaining\t70%\t2026-12-04T20:02:57Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z",
  ].join("\n");
  const parsedTsv = parseAgyQuota(tsv);
  assert.deepEqual(
    parsedTsv.windows.map((w) => [w.name, w.usedPercent, w.resetsAt !== null]),
    [
      ["gemini:7d", 8, true],
      ["gemini:5h", 30, true],
      ["claude-gpt:7d", 0, false],
    ],
  );
});

test("efforts: resolves override, role, label, tier and default for --effort providers, and model-implied depth for agy", () => {
  const { config } = parseConfig(baseYaml);
  const claude = resolveProvider(
    {
      ...config,
      providers: {
        claude: {
          tiers: { light: "haiku", standard: "sonnet", deep: "opus" },
          models: { S: "standard", Design: "deep", default: "deep" },
          roles: { planner: "deep", verifier: "standard", reviewer: "standard" },
          efforts: { light: "low", standard: "medium", deep: "high", planner: "xhigh", default: "medium" },
        },
      },
    },
    "claude",
  );
  assert.equal(effortForRole(claude, "planner"), "xhigh");
  assert.equal(effortForRole(claude, "verifier"), "medium");
  assert.equal(effortForRole(claude, "verifier", "max"), "max");
  assert.equal(effortForIssue({ labels: ["Size:S"] }, claude, config.labels), "medium");
  assert.equal(effortForIssue({ labels: ["Design"] }, claude, config.labels), "high");
  assert.equal(effortForIssue({ labels: ["Size:S"] }, claude, config.labels, "low"), "low");

  // Built-in agy commands do not pass --effort: effort is implied by the chosen model name, not unused efforts entries.
  const agy = resolveProvider(
    {
      ...config,
      providers: {
        agy: {
          efforts: { light: "low", standard: "low", deep: "low", planner: "xhigh", M: "high", default: "low" },
        },
      },
    },
    "agy:gemini",
  );
  assert.equal(effortForRole(agy, "planner"), "high", "gemini-4-neon-high implies high, not unused efforts.planner");
  assert.equal(effortForRole(agy, "verifier"), "medium", "gemini-4-neon-medium implies medium");
  assert.equal(effortForRole(agy, "setup"), "low", "gemini-4-carbon-low implies low");
  assert.equal(effortForRole(agy, "verifier", "max"), "max", "explicit override still wins");
  assert.equal(effortForIssue({ labels: ["Size:M"] }, agy, config.labels), "medium", "gemini-4-neon-medium implies medium");
  assert.equal(effortForIssue({ labels: ["Size:L"] }, agy, config.labels), "xhigh", "gemini-4-neon-xhigh implies xhigh");
  assert.equal(effortForIssue({ labels: ["Design"] }, agy, config.labels), "high", "gemini-4-neon-high implies high");
  assert.equal(effortForIssue({ labels: ["Size:S"] }, agy, config.labels, "low"), "low");
});

test("config validation: dispatch.providers, dispatch.roles, permissionMode, efforts and quota.providers", () => {
  const base = parseConfig(baseYaml).config;
  const ok = validateConfig(
    overlay(base, {
      dispatch: {
        provider: "agy",
        providers: ["agy", "claude"],
        roles: { planner: ["claude", "agy"], implementer: ["agy", "claude"], reviewer: "claude" },
        permissionMode: "auto",
      },
      quota: {
        enabled: true,
        pausePercent: 90,
        providers: { claude: { enabled: true, pausePercent: 85 }, agy: { pausePercent: 92 } },
      },
      providers: {
        agy: { efforts: { light: "low", standard: "medium", deep: "high", planner: "xhigh" } },
      },
    }),
  );
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(roleProviders(ok.config, "planner"), ["claude", "agy"]);
  assert.deepEqual(roleProviders(ok.config, "implementer"), ["agy", "claude"]);
  assert.deepEqual(roleProviders(ok.config, "lander"), ["agy", "claude"]);
  assert.deepEqual(roleProviders(ok.config, "reviewer"), ["claude"]);
  assert.deepEqual(reviewProviders(ok.config), ["claude"]);
  assert.deepEqual(allParticipatingProviders(ok.config), ["agy", "claude"]);
  const sliceTool = reviewTool(ok.config, "claude", { base: "main", head: "HEAD", files: "a.js", focus: "tests" });
  assert.equal(sliceTool.effort, "medium");

  const bad = validateConfig(
    overlay(base, {
      dispatch: {
        permissionMode: "yolo",
        providers: ["unknown-cli"],
        roles: { bogus: ["claude"], planner: [] },
      },
      quota: {
        providers: { claude: { pausePercent: 150, enabled: "yes" } },
      },
      providers: {
        claude: { efforts: { deep: "turbo" } },
      },
    }),
  );
  for (const re of [/permissionMode/, /dispatch\.providers/, /dispatch\.roles: "bogus"/, /dispatch\.roles\.planner/, /quota\.providers\.claude\.pausePercent/, /quota\.providers\.claude\.enabled/, /providers\.claude\.efforts\.deep/]) {
    assert.ok(bad.errors.some((e) => re.test(e)), `expected error matching ${re}, got ${bad.errors.join("; ")}`);
  }
});

test("multi-provider quota: automatic quota-wall fallback across role providers before pausing", () => {
  const { config } = validateConfig(
    overlay(parseConfig(baseYaml).config, {
      dispatch: {
        provider: "agy",
        providers: ["agy", "claude"],
        roles: { planner: ["claude", "agy"], implementer: ["agy", "claude"] },
      },
      quota: {
        enabled: true,
        pausePercent: 90,
        providers: { claude: { pausePercent: 85 }, agy: { pausePercent: 90 } },
      },
    }),
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-mp-quota-"));
  const writeQ = (name, usedPercent) => fs.writeFileSync(path.join(dir, `quota-${name}.json`), JSON.stringify({ windows: [{ name: "5h", usedPercent }], error: null, readAt: Date.now() }));

  // Both healthy: each role gets its primary provider.
  writeQ("agy", 40);
  writeQ("claude", 30);
  assert.equal(selectProvider(config, dir, "implementer").provider, "agy");
  assert.equal(selectProvider(config, dir, "implementer").fallback, false);
  assert.equal(selectProvider(config, dir, "planner").provider, "claude");
  assert.equal(quotaGate(config, dir, "implementer"), "ok");
  assert.equal(backlogBudget(config, dir).ok, true);

  // agy hits its 90% wall: implementer automatically falls back to claude; planner still uses claude.
  writeQ("agy", 95);
  const implFallback = selectProvider(config, dir, "implementer");
  assert.equal(implFallback.provider, "claude");
  assert.equal(implFallback.fallback, true);
  assert.match(implFallback.reason, /agy exceeded.*falling back to claude/);
  assert.equal(quotaGate(config, dir, "implementer"), "ok");
  assert.equal(backlogBudget(config, dir).ok, true);

  // claude also hits its 85% wall (custom per-provider limit!): now both are full -> paused.
  writeQ("claude", 86);
  const allFull = selectProvider(config, dir, "implementer");
  assert.equal(allFull.provider, null);
  assert.match(quotaGate(config, dir, "implementer"), /^paused:/);
  assert.ok(fs.existsSync(path.join(dir, "PAUSED")));
  assert.equal(backlogBudget(config, dir).ok, false);

  // Per-provider override resumes claude without changing agy.
  fs.rmSync(path.join(dir, "PAUSED"));
  fs.writeFileSync(path.join(dir, "override-claude.json"), JSON.stringify({ until: Date.now() + 3600_000 }));
  assert.equal(selectProvider(config, dir, "planner").provider, "claude");
  assert.equal(selectProvider(config, dir, "implementer").provider, "claude");
  assert.equal(quotaGate(config, dir, "implementer"), "ok");
});

test("cli: quota set edits the active local profile and clears PAUSED; model --json reports effort and permissionMode", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-mp-"));
  const stateHome = path.join(repo, ".state");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), baseYaml);
  const profile = useLocalProfile(repo).profileFile("default");
  const run = (...args) =>
    spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), ...args], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, XDG_STATE_HOME: stateHome },
    });

  let r = run("quota", "set", "--enabled", "true", "--pause", "85", "--backlog", "65");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /quota\.enabled=true, pausePercent=85%, backlog=65%/);

  r = run("quota", "set", "--provider", "agy", "--pause", "92");
  assert.equal(r.status, 0, r.stderr);
  const personal = fs.readFileSync(profile, "utf8");
  assert.match(personal, /pausePercent:\s*92/);

  const bad = run("quota", "set", "--pause", "105");
  assert.notEqual(bad.status, 0);

  const m = run("model", "planner", "--provider", "agy:claude-gpt", "--effort", "xhigh", "--json");
  assert.equal(m.status, 0, m.stderr);
  const parsed = JSON.parse(m.stdout);
  assert.equal(parsed.provider, "agy:claude-gpt");
  assert.equal(parsed.pool, "claude-gpt");
  assert.equal(parsed.model, "claude-opus-5-5-high");
  assert.deepEqual(parsed.models, ["claude-opus-5-5-high"]);
  assert.equal(parsed.effort, "xhigh");
  assert.equal(parsed.permissionMode, "accept-edits");

  const gemPlan = run("model", "planner", "--provider", "agy:gemini", "--json");
  assert.equal(gemPlan.status, 0, gemPlan.stderr);
  const gp = JSON.parse(gemPlan.stdout);
  assert.equal(gp.model, "gemini-4-neon-high");
  assert.equal(gp.effort, "high", "agy model --json reports effort implied by chosen model name");

  const gemSetup = run("model", "setup", "--provider", "agy:gemini", "--json");
  assert.equal(gemSetup.status, 0, gemSetup.stderr);
  assert.equal(JSON.parse(gemSetup.stdout).effort, "low");

  const rPool = run("quota", "set", "--provider", "agy:gemini", "--pause", "88");
  assert.equal(rPool.status, 0, rPool.stderr);
  assert.match(fs.readFileSync(profile, "utf8"), /agy:gemini[\s\S]*pausePercent:\s*88/);
  assert.equal(fs.existsSync(path.join(repo, ".github", "apm.yml")), false);
});

test("provider pools: agy:gemini and agy:claude-gpt track separate quota buckets from one cached agy usage file", () => {
  const { config, errors } = validateConfig(
    overlay(parseConfig(baseYaml).config, {
      dispatch: {
        provider: "agy:gemini",
        providers: ["agy:gemini", "agy:claude-gpt", "claude"],
        roles: {
          planner: ["claude", "agy:claude-gpt", "agy:gemini"],
          implementer: ["agy:gemini", "agy:claude-gpt", "claude"],
          reviewer: ["claude"],
        },
      },
      quota: {
        enabled: true,
        pausePercent: 90,
        providers: { "agy:gemini": { pausePercent: 85 }, "agy:claude-gpt": { pausePercent: 90 }, claude: { pausePercent: 90 } },
      },
    }),
  );
  assert.deepEqual(errors, []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-pool-quota-"));
  // One cached agy probe holds both buckets: gemini is at 88% (over agy:gemini's 85% limit), claude-gpt is at 10%.
  fs.writeFileSync(
    path.join(dir, "quota-agy.json"),
    JSON.stringify({
      windows: [
        { name: "gemini:5h", group: "gemini", usedPercent: 88, resetsAt: null },
        { name: "claude-gpt:5h", group: "claude-gpt", usedPercent: 10, resetsAt: null },
      ],
      error: null,
      readAt: Date.now(),
    }),
  );
  fs.writeFileSync(path.join(dir, "quota-claude.json"), JSON.stringify({ windows: [{ name: "5h", usedPercent: 95, resetsAt: null }], error: null, readAt: Date.now() }));

  // implementer: agy:gemini (88% >= 85%) falls back to agy:claude-gpt (10% < 90%)!
  const impl = selectProvider(config, dir, "implementer");
  assert.equal(impl.provider, "agy:claude-gpt");
  assert.equal(impl.fallback, true);
  // planner: claude (95% >= 90%) falls back to agy:claude-gpt (10% < 90%)!
  const plan = selectProvider(config, dir, "planner");
  assert.equal(plan.provider, "agy:claude-gpt");
  assert.equal(plan.fallback, true);
  assert.equal(quotaGate(config, dir, "implementer"), "ok");

  // Model lists on pools resolve cleanly.
  const gem = resolveProvider(config, "agy:gemini");
  assert.deepEqual(gem.models.S, ["gemini-4-neon-medium", "gemini-4-carbon-high"]);
  assert.deepEqual(gem.models.M, ["gemini-4-neon-medium", "gemini-4-neon-high"]);
  assert.deepEqual(gem.models.L, ["gemini-4-neon-xhigh", "gemini-4-neon-high"]);
});

test("doctor: warns when a configured agy command passes --effort with a depth-suffixed model", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-agy-effort-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/repo.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), baseYaml);
  const probe = {
    run: (c) => (c === "git" ? { ok: true, out: "git version 2.45.0" } : c === "gh" ? { ok: true, out: "gh version 2.69.0" } : { ok: true, out: "1.0.0" }),
    which: () => "/usr/local/bin/gh",
    whichAll: () => [],
    exists: () => false,
    read: () => null,
  };

  // Built-in agy defaults: no agy.effort warning.
  useLocalProfile(repo, { text: "dispatch:\n  provider: agy:gemini\n" });
  const clean = runDoctor({ cwd: repo, offline: true, probe });
  assert.equal(clean.some((c) => c.id.startsWith("agy.effort.")), false);

  // Overriding agy command with --effort alongside depth-suffixed models triggers a warning.
  useLocalProfile(repo, {
    text: 'dispatch:\n  provider: agy:gemini\nproviders:\n  agy:\n    command: [agy, -p, "{prompt}", "--model={model}", "--effort={effort}", --mode, accept-edits]\n',
  });
  const warned = runDoctor({ cwd: repo, offline: true, probe });
  const w = warned.find((c) => c.id === "agy.effort.agy:gemini");
  assert.ok(w, "expected agy.effort.agy:gemini warning");
  assert.equal(w.ok, false);
  assert.equal(w.level, "warn");
  assert.match(w.detail, /--effort/);
  assert.match(w.detail, /gemini-4-neon-/);
  assert.match(w.fix, /providers\.agy\.command/, "fix points to the base providers.agy.command where --effort was set");
});

test("codebuddy provider: built-in safe defaults, permission mode mapping and model resolution", () => {
  assert.ok(PROVIDERS.codebuddy, "codebuddy must be a built-in provider");
  assert.equal(isUnsandboxed(PROVIDERS.codebuddy.command), false);
  assert.equal(commandPassesEffort(PROVIDERS.codebuddy.command), true, "built-in codebuddy command must pass --effort");
  assert.equal(commandPassesEffort(PROVIDERS.codebuddy.review.command), true, "built-in codebuddy review command must pass --effort");

  const auto = applyPermissionMode(PROVIDERS.codebuddy.command, PROVIDERS.codebuddy, "auto");
  assert.equal(auto[auto.indexOf("--permission-mode") + 1], "auto");
  const safe = applyPermissionMode(PROVIDERS.codebuddy.command, PROVIDERS.codebuddy, "accept-edits");
  assert.equal(safe[safe.indexOf("--permission-mode") + 1], "acceptEdits");

  const p = resolveProvider({ providers: {} }, "codebuddy");
  assert.equal(p.name, "codebuddy");
  assert.equal(p.tiers.standard, "hy4std");
  assert.deepEqual(p.models.M, ["deep", "standard"]);
  assert.equal(p.roles.verifier, "standard");
  assert.equal(p.skillsDir.project, ".codebuddy/skills");
  assert.match(p.command[0], /^codebuddy$/);
});

test("setup auto-discovery probes the adapter registry, so a CodeBuddy-only machine is found", () => {
  const candidates = discoverableProviders();
  assert.ok(candidates.includes("codebuddy"), "codebuddy must be a setup auto-discovery candidate");
  assert.equal(PROVIDERS.codebuddy.command[0], "codebuddy", "the discovery probe runs `codebuddy --version`");
});

