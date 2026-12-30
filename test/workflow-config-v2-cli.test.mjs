import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CLI_COMMANDS } from "../workflow/lib/lint.mjs";
import { pauseResume } from "../workflow/lib/cli/config.mjs";
import { CliExit } from "../workflow/lib/cli-exit.mjs";
import { BY, HOMES, cli, config, identitySettings, lib, loadConfig, ok, profile, repo, stateDirOf, stateOf, storeFor } from "./config-v2-cli-helper.mjs";

test("cli v2: migrate (dry run, then apply), then loadConfig reads the profile; .github/apm.yml is never read again", () => {
  const root = repo("migrate");
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  capacity:\n    implementer: 2\nidentity: app\nappSlug: acme-bot\n");
  assert.throws(() => loadConfig(root), /no active local profile[\s\S]*apm-flow migrate/);
  const refused = cli(root, "status");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /run apm-flow migrate/);
  assert.match(ok(cli(root, "migrate")), /would write local profile default/);
  assert.equal(fs.existsSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "migrate", "active")), false);
  // The v1 import runs first, then the layout step moves the profile to the machine profiles.
  const applied = ok(cli(root, "migrate", "--apply"));
  assert.match(applied, /wrote local profile default/);
  assert.match(applied, /layout: acme\/migrate: switched to the new layout/);
  // With a profile selected the v1 import is skipped unless asked for with --force or another --name, and the layout step has nothing to do.
  const again = ok(cli(root, "migrate", "--apply"));
  assert.doesNotMatch(again, /profile default/);
  assert.match(again, /layout: nothing to do/);
  fs.writeFileSync(path.join(root, ".github", "apm.yml"), "dispatch:\n  capacity:\n    implementer: 9\n");
  const c = loadConfig(root);
  assert.equal(c.dispatch.capacity.implementer, 2);
  assert.match(c.files.profile, /profiles\/default\.yml$/);
  assert.equal(c.v2.profile.name, "default");
  assert.match(c.v2.revision, /^[0-9a-f]{12}$/);
  assert.deepEqual(identitySettings(root), { identity: "app" });
  assert.ok(!Object.keys(c).includes("v2"), "v2 details stay off the enumerable config");
  const out = cli(root, "config");
  assert.match(out.stdout, /# profile: {2}default \(/);
  assert.doesNotMatch(out.stderr, /apm\.yml/);
  const json = JSON.parse(ok(cli(root, "config", "--json")));
  assert.equal(json.profile.name, "default");
  assert.equal(json.config.dispatch.capacity.implementer, 2);
});

test("cli v2: pause works when the config cannot load; resume warns when the base cannot be fetched and still resumes", () => {
  const root = repo("unloadable");
  fs.rmSync(path.join(HOMES.APM_CONFIG_HOME, "settings.yml"));
  assert.throws(() => loadConfig(root), /no active local profile/);
  // A rejection still in force would arm the pause for it; with an unloadable config the pause is unarmed, as warned.
  stateOf(stateDirOf("acme/unloadable")).doc("quota-rejections").set({ agy: { retryAt: Date.now() + 3600_000 } });
  const paused = cli(root, "pause", "--reason", "state rename");
  assert.equal(paused.status, 0, paused.stderr);
  assert.match(paused.stdout, /dispatch paused/);
  assert.match(paused.stderr, /quota auto-resume not armed: .*no active local profile/);
  const entry = storeFor(root).runtime({ kind: "pause" }).find((e) => !e.provider);
  assert.equal(entry.autoResumeOnQuota, true);
  assert.ok(!entry.quotaArmed && !entry.quotaTargets?.length, "no quota targets");
  const resumed = cli(root, "resume");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /resumed: dispatch\nwarning: the default branch could not be recorded/);
  assert.equal(storeFor(root).runtime({ kind: "pause" }).length, 0);
  ok(cli(root, "pause", "--provider", "agy", "--reason", "quota"));
  assert.doesNotMatch(ok(cli(root, "resume", "--provider", "agy")), /default branch/);
});

test("cli v2: the new commands are known to the linter and documented in help", () => {
  const help = ok(cli(os.tmpdir(), "help"));
  for (const c of ["profile", "override", "pause", "resume", "defer", "undefer", "rules", "runtime", "migrate"]) {
    assert.ok(CLI_COMMANDS.includes(c), c);
    assert.match(help, new RegExp(`\\n  ${c} `), c);
  }
  assert.ok(!CLI_COMMANDS.includes("post-merge"));
  assert.doesNotMatch(help, /post-merge plan/);
  const bad = cli(os.tmpdir(), "profile", "use", "x", "--nope");
  assert.equal(bad.status, 2);
});

test("cli v2: quota set writes the active local profile, not .github/apm.yml", () => {
  const root = repo("quotaset");
  ok(profile(root, "new", ["mine"]));
  ok(profile(root, "use", ["mine"]));
  ok(cli(root, "quota", "set", "--enabled", "true", "--pause", "80"));
  const invalid = cli(root, "quota", "restored", "unknown-provider", "--json");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown provider/);
  assert.equal(fs.existsSync(path.join(root, ".github", "apm.yml")), false);
  const c = loadConfig(root);
  assert.equal(c.quota.pausePercent, 80);
  assert.equal(c.quota.enabled, true);
  assert.match(fs.readFileSync(path.join(HOMES.APM_CONFIG_HOME, "settings.yml"), "utf8"), /pausePercent: 80/);
});

test("cli v2: a broken runtime.json leaves the config readable without its overrides, and every write refuses", () => {
  const root = repo("brokenruntime");
  ok(profile(root, "new", ["default"], { force: true }));
  ok(profile(root, "use", ["default"]));
  ok(lib(root, "overrideAdd", "dispatch.capacity.implementer", "1", { for: "2h", reason: "land one", by: BY }));
  assert.equal(ok(config(root, "get", "dispatch.capacity.implementer")).trim(), "1");
  assert.equal(loadConfig(root).dispatch.capacity.implementer, 1);
  fs.writeFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "brokenruntime", "runtime.json"), "{broken");
  const c = loadConfig(root);
  assert.equal(c.dispatch.capacity.implementer, 5);
  assert.ok(c.v2.warnings.some((w) => /runtime overrides not applied/.test(w)));
  const r = cli(root, "defer", "5", "--reason", "later");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Nothing was changed/);
  assert.equal(fs.readFileSync(path.join(HOMES.APM_CONFIG_HOME, "repos", "acme", "brokenruntime", "runtime.json"), "utf8"), "{broken");
});

test("cli v2: resume --provider refreshes usage, keeps pause when still over, warns when Paseo is unreachable, and leaves dispatch-wide resume unchanged (#2073)", async () => {
  const root = repo("resume-refresh");
  ok(profile(root, "new", ["default"], { force: true }));
  ok(profile(root, "use", ["default"]));
  ok(cli(root, "quota", "set", "--enabled", "true", "--pause", "90"));
  const store = storeFor(root);
  const dir = stateDirOf("acme/resume-refresh");
  const reset = new Date(Date.now() + 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");

  async function runResume({ provider, withBackend }) {
    const stdout = [];
    const stderr = [];
    let code = 0;
    const fakeCli = {
      cmd: "resume",
      sub: undefined,
      flag: () => false,
      option: (name, fallback) => (name === "--provider" ? provider : fallback),
      fail: (msg) => { throw Object.assign(new Error(msg), { exitCode: 2 }); },
      usage: async () => "usage",
      kit: async () => ({
        v2ctx: () => ({ store, root, primary: root }),
        ctx: () => ({ config: loadConfig(root) }),
        stateDir: () => dir,
        byLogin: () => BY,
      }),
      withBackend,
      print: (...a) => stdout.push(a.join(" ")),
      errPrint: (...a) => stderr.push(a.join(" ")),
      exit: (c) => { throw new CliExit(c); },
    };
    try {
      await pauseResume(fakeCli);
    } catch (e) {
      if (e instanceof CliExit) code = e.code;
      else throw e;
    }
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  // 1. Still over pausePercent: keeps pause, exits non-zero, prints window, percent and reset.
  ok(lib(root, "pause", { provider: "claude", by: BY, reason: "quota: 5h 95% >= 90%" }));
  const overRes = await runResume({
    provider: "claude",
    withBackend: async (_opts, fn) => fn({
      usage: async () => ({
        fetchedAt: new Date().toISOString(),
        providers: [{ providerId: "claude", status: "available", fetchedAt: new Date().toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 95, resetsAt: reset }] }],
      }),
    }),
  });
  assert.equal(overRes.code, 1);
  assert.match(overRes.stderr, new RegExp(`kept pause for claude: 5h 95% >= 90%, resets ${reset}`));
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 1, "pause stays");

  // 2. Below pausePercent after force-refresh: clears pause and writes fresh usage.json.
  const okRes = await runResume({
    provider: "claude",
    withBackend: async (_opts, fn) => fn({
      usage: async (opts) => {
        assert.deepEqual(opts.force, ["claude"]);
        return {
          fetchedAt: new Date().toISOString(),
          providers: [{ providerId: "claude", status: "available", fetchedAt: new Date().toISOString(), windows: [{ id: "5h", label: "5h", usedPct: 10, resetsAt: reset }] }],
        };
      },
    }),
  });
  assert.equal(okRes.code, 0);
  assert.match(okRes.stdout, /resumed: claude/);
  assert.equal(okRes.stderr, "");
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 0);

  // 3. Paseo unreachable: warns with reason and resumes as now.
  ok(lib(root, "pause", { provider: "claude", by: BY, reason: "quota" }));
  const warnRes = await runResume({
    provider: "claude",
    withBackend: async (opts, fn) => {
      opts.onOptionalError?.(new Error("connect ECONNREFUSED"));
      return fn(null);
    },
  });
  assert.equal(warnRes.code, 0);
  assert.match(warnRes.stderr, /warning: usage not refreshed \(connect ECONNREFUSED\); resuming with the cached usage/);
  assert.match(warnRes.stdout, /resumed: claude/);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 0);

  // 4. No usage report: warns with reason and resumes as now.
  ok(lib(root, "pause", { provider: "claude", by: BY, reason: "quota" }));
  const noRepRes = await runResume({
    provider: "claude",
    withBackend: async (_opts, fn) => fn({ usage: async () => null }),
  });
  assert.equal(noRepRes.code, 0);
  assert.match(noRepRes.stderr, /warning: usage not refreshed \(no usage report\); resuming with the cached usage/);
  assert.match(noRepRes.stdout, /resumed: claude/);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude").length, 0);

  // 5. Dispatch-wide resume (no --provider) does not connect to Paseo.
  ok(lib(root, "pause", { by: BY, reason: "away" }));
  let backendCalled = false;
  const wideRes = await runResume({
    provider: undefined,
    withBackend: async () => { backendCalled = true; },
  });
  assert.equal(wideRes.code, 0);
  assert.equal(backendCalled, false);
  assert.match(wideRes.stdout, /resumed: dispatch/);
});
