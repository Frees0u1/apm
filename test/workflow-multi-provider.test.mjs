import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { overlay, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { commandPassesEffort, effortForIssue, effortForRole } from "../workflow/lib/protocol.mjs";
import { runDoctor } from "../workflow/lib/doctor.mjs";
import {
  allParticipatingProviders,
  applyPermissionMode,
  discoverableProviders,
  expandCommand,
  isUnsandboxed,
  PROVIDERS,
  resolveProvider,
  roleProviders,
} from "../workflow/lib/providers.mjs";
import { reviewProviders, reviewTool } from "../workflow/lib/review.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const baseYaml = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");

test("agy provider: built-in safe defaults and permission mode mapping", () => {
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

test("cli: quota set edits the active local profile; model --json reports effort and permissionMode", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-cli-mp-"));
  const stateHome = path.join(repo, ".state");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), baseYaml);
  useLocalProfile(repo);
  const profile = path.join(process.env.APM_CONFIG_HOME, "settings.yml");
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

  assert.notEqual(run("model", "lander", "--provider", "claude", "--json").status, 0, "no lander role: the engine merges");

  const rPool = run("quota", "set", "--provider", "agy:gemini", "--pause", "88");
  assert.equal(rPool.status, 0, rPool.stderr);
  assert.match(fs.readFileSync(profile, "utf8"), /agy:gemini[\s\S]*pausePercent:\s*88/);
  assert.equal(fs.existsSync(path.join(repo, ".github", "apm.yml")), false);
});

test("doctor: warns when a configured agy command passes --effort with a depth-suffixed model", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-agy-effort-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/repo.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), baseYaml);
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
  assert.deepEqual(p.models.M, ["standard", "deep"]);
  assert.equal(p.roles.verifier, "standard");
  assert.equal(p.roles.lander, undefined);
  assert.equal(p.skillsDir.project, ".codebuddy/skills");
  assert.match(p.command[0], /^codebuddy$/);
});

test("setup auto-discovery probes the adapter registry, so a CodeBuddy-only machine is found", () => {
  const candidates = discoverableProviders();
  assert.ok(candidates.includes("codebuddy"), "codebuddy must be a setup auto-discovery candidate");
  assert.equal(PROVIDERS.codebuddy.command[0], "codebuddy", "the discovery probe runs `codebuddy --version`");
});


test("opencode is a built-in adapter with the paths and flags their CLIs use", () => {
  assert.ok(discoverableProviders().includes("opencode"));
  const oc = resolveProvider({ providers: {} }, "opencode");
  assert.deepEqual(expandCommand(oc.command, { prompt: "go", model: "" }), ["opencode", "run", "go"]);
  assert.deepEqual(expandCommand(oc.command, { prompt: "go", model: "google/gemini-4-neon" }), ["opencode", "run", "--model=google/gemini-4-neon", "go"]);
  assert.equal(oc.skillsDir.project, ".opencode/skills");
  assert.match(oc.skillsDir.user(), /opencode[\\/]skills$/);
  assert.equal(oc.agentsDir, undefined, "the verifier agent installs as a skill");
  assert.ok(oc.review.command.includes("plan"), "review runs OpenCode's read-only plan agent");

  assert.ok(isUnsandboxed(["opencode", "run", "--auto"]), "the opt-in bypass flag is flagged");

  const base = parseConfig(baseYaml).config;
  assert.deepEqual(validateConfig(overlay(base, { dispatch: { provider: "opencode", providers: ["opencode"], roles: { verifier: ["opencode"] } } })).errors, []);
});

test("gemini is a retired provider: config check names agy, a custom provider of that name still works", () => {
  const base = parseConfig(baseYaml).config;
  assert.ok(!discoverableProviders().includes("gemini"));
  const hint = /gemini: Gemini CLI was removed \(replaced by Antigravity\); use agy or agy:gemini/;
  const errorsOf = (over) => validateConfig(overlay(base, over)).errors;
  for (const over of [
    { dispatch: { provider: "gemini" } },
    { dispatch: { providers: ["claude", "gemini"] } },
    { dispatch: { roles: { verifier: ["gemini:x"] } } },
    { review: { providers: ["gemini"] } },
    { quota: { providers: { gemini: { enabled: true } } } },
    { supervisor: { provider: "gemini" } },
    { providers: { gemini: { tiers: { light: "m" } } } },
  ]) assert.ok(errorsOf(over).some((e) => hint.test(e)), JSON.stringify(over));
  assert.deepEqual(errorsOf({ dispatch: { providers: ["agy:gemini"] } }), [], "agy's gemini pool is untouched");
  assert.deepEqual(errorsOf({ dispatch: { provider: "gemini", providers: ["gemini"] }, providers: { gemini: { command: ["my-gemini", "{prompt}"] } } }), [], "a custom provider with a command is allowed");
});

test("muse is a built-in adapter with the paths and flags its CLI uses", () => {
  assert.ok(discoverableProviders().includes("muse"));
  const mu = resolveProvider({ providers: {} }, "muse");
  assert.equal(mu.command[0], "muse");
  assert.deepEqual(expandCommand(mu.command, { prompt: "go", model: "", effort: "" }), ["muse", "exec", "--disable-approval", "--trust-workspace", "--disable-request-user-input", "go"]);
  assert.deepEqual(expandCommand(mu.command, { prompt: "go", model: "muse-spark-1.3", effort: "medium" }), ["muse", "exec", "--model=muse-spark-1.3", "--effort=medium", "--disable-approval", "--trust-workspace", "--disable-request-user-input", "go"]);
  assert.ok(mu.review.command.includes("--disable-write") && mu.review.command.includes("restricted"), "review runs with file writes off and the network restricted, not on its prompt alone");
  assert.deepEqual([mu.tiers.light, mu.tiers.standard, mu.tiers.deep], ["muse-ember-1.0", "muse-spark-1.3", "muse-wonder-1.0"]);
  assert.deepEqual(mu.models.M, ["standard", "deep"], "unsized work runs as M, never the deepest setting alone");
  assert.equal(mu.skillsDir.project, ".agents/skills");
  assert.match(mu.skillsDir.user(), /muse[\\/]skills$/, "muse installs to its own user skills directory, never Codex's ~/.agents/skills");
  assert.ok(mu.extraSkillsDirs().some((d) => /agents[\\/]skills$/.test(d)), "muse still reads the shared ~/.agents/skills as foreign skills");
  assert.equal(mu.agentsDir, undefined, "the verifier agent installs as a skill");
  assert.equal(mu.permissionModes, undefined, "dispatch.permissionMode does not rewrite the muse command");
  assert.match(mu.review.command.at(-1), /Read only/, "review is a read-only prompt without a skill");
  assert.ok(isUnsandboxed(["muse", "exec", "--yolo"]), "the opt-in bypass flag is flagged");
  const base = parseConfig(baseYaml).config;
  assert.deepEqual(validateConfig(overlay(base, { dispatch: { provider: "muse", providers: ["muse"], roles: { verifier: ["muse"] } } })).errors, [], "muse");
});
