// The engine's preflight, also part of `apm-flow doctor` (03 section 3.6, acceptance A13).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { identityChecks } from "../workflow/lib/doctor.mjs";
import { quiesced, startQuiesce } from "../workflow/lib/engine/quiesce.mjs";
import { commandPaths, engineCheck, engineVersionCheck, hooksCheck, paseoRequirement, paseoVersionCheck, policiesCheck, preflight, PREFLIGHT, staleHooks } from "../workflow/lib/preflight.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { hardOffTick } from "../workflow/lib/engine/control.mjs";
import { TIER0_TOOL_DENY } from "../workflow/lib/policy.mjs";
import { writeJson } from "../workflow/lib/state.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root: "/r" };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("preflight: the Paseo version meets paseo-plugin.json's requirement", () => {
  const want = paseoRequirement();
  assert.deepEqual(want, [0, 19, 1]);
  assert.deepEqual(paseoRequirement('{"requirements":{"paseo":">=1.2.3"}}'), [1, 2, 3]);
  assert.equal(paseoRequirement("{}"), null);
  assert.equal(paseoVersionCheck(() => ({ ok: true, out: "0.19.1" })).ok, true);
  const old = paseoVersionCheck(() => ({ ok: true, out: "paseo 0.18.2" }));
  assert.deepEqual([old.ok, old.level], [false, "error"]);
  assert.match(old.fix, /update Paseo to 0\.19\.1/);
  assert.deepEqual([paseoVersionCheck(() => ({ ok: false, out: "" })).ok, paseoVersionCheck(() => ({ ok: false, out: "" })).level], [false, "warn"]);
});

test("preflight: a hook command naming a file that is gone is found, with the fix (A13)", () => {
  const home = "/home/m";
  assert.deepEqual(commandPaths('node "/opt/paseo-apm/workflow/hooks/supervisor-guard.mjs"', home), ["/opt/paseo-apm/workflow/hooks/supervisor-guard.mjs"]);
  assert.deepEqual(commandPaths("~/bin/guard.sh --x $HOME/y", home), ["/home/m/bin/guard.sh"]);
  assert.deepEqual(commandPaths("scripts/check.mjs", home), ["scripts/check.mjs"]);
  const files = { "/home/m/.claude/settings.json": JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: 'node "/opt/paseo-apm/workflow/hooks/supervisor-guard.mjs"' }, { type: "command", command: "node /kit/ok.mjs" }] }] } }) };
  const stale = staleHooks(Object.keys(files).concat("/r/.claude/settings.json"), (f) => files[f] ?? null, (p) => p === "/kit/ok.mjs", "/r");
  assert.deepEqual(stale, [{ file: "/home/m/.claude/settings.json", event: "PreToolUse", path: "/opt/paseo-apm/workflow/hooks/supervisor-guard.mjs" }]);
  const c = hooksCheck(stale);
  assert.deepEqual([c.ok, c.level], [false, "error"]);
  assert.match(c.detail, /PreToolUse hook in \/home\/m\/\.claude\/settings\.json runs \/opt\/paseo-apm/);
  assert.match(c.fix, /apm-flow hooks install --provider claude/);
  assert.equal(hooksCheck([]).ok, true);
});

test("preflight: a deny rule covering a real worktree location fails the policies check (#393)", () => {
  assert.equal(policiesCheck(config, "/r", "/home/m").ok, true);
  TIER0_TOOL_DENY.push("Read(~/.paseo/**)");
  try {
    const bad = policiesCheck(config, "/r", "/home/m");
    assert.equal(bad.ok, false);
    assert.match(bad.detail, /\/home\/m\/\.paseo\/worktrees\/x\/agent-issue-0/);
  } finally {
    TIER0_TOOL_DENY.pop();
  }
  assert.equal(policiesCheck(config, "/r", "/home/m").ok, true);
});

test("preflight: compiled policies and the engine's health", () => {
  assert.equal(policiesCheck(config, "/r").ok, true);
  const bad = policiesCheck({ ...config, permissions: { policies: { implement: ["write", "teleport"] } } }, "/r");
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /implementer on claude: policy implement names unknown capabilities: teleport/);
  const dir = tmp("apm-preflight-");
  assert.deepEqual([engineCheck(dir).ok, engineCheck(dir).level], [false, "warn"]);
  const now = Date.parse("2026-12-06T10:00:00Z");
  writeJson(path.join(dir, "engine.json"), { lastTick: "2026-12-06T09:59:30Z", host: "h", intervalSeconds: 30 });
  assert.equal(engineCheck(dir, now).ok, true);
  const stale = engineCheck(dir, now + 10 * 60_000);
  assert.deepEqual([stale.ok, stale.level, stale.fix, stale.command], [false, "error", "paseo plugin reload apm", "paseo plugin reload apm"]);
});

test("preflight: command is set only for runnable shell commands, never prose (#747)", () => {
  const dir = tmp("apm-preflight-cmd-");
  // Prose-only checks leave command undefined.
  assert.equal(paseoVersionCheck(() => ({ ok: true, out: "paseo 0.18.2" })).command, undefined);
  assert.equal(paseoVersionCheck(() => ({ ok: false, out: "" })).command, undefined);
  assert.equal(hooksCheck([{ file: "/h/.claude/settings.json", event: "PreToolUse", path: "/missing.mjs" }]).command, undefined);
  assert.equal(policiesCheck({ ...config, permissions: { policies: { implement: ["write", "teleport"] } } }, "/r").command, undefined);
  assert.equal(engineCheck(dir).command, undefined);

  // identityChecks sets command on runnable commands (identity.git, gh.auth) and omits it on prose.
  const noGh = { run: () => ({ ok: false, out: "" }), exists: () => false, which: () => "/usr/bin/gh", isAgentSession: () => true, wrapperLocations: () => [] };
  const human = identityChecks({ ...config, identity: "human" }, noGh, { root: "/r", slug: "acme/widgets" });
  assert.equal(human.find((r) => r.id === "gh.auth").command, "gh auth login");
  const app = identityChecks({ ...config, identity: "app", appSlug: "bot" }, noGh, { root: "/r", slug: "acme/widgets", offline: true });
  assert.equal(app.find((r) => r.id === "identity.git").command, "gh auth setup-git");
  assert.equal(app.find((r) => r.id === "identity.keys").command, undefined);
  assert.equal(app.find((r) => r.id === "identity.wrappers").command, undefined);
});

test("preflight: cached in the state directory; force runs it again", () => {
  const dir = tmp("apm-preflight-");
  const root = tmp("apm-preflight-repo-");
  let runs = 0;
  const probe = { run: (c) => (c === "paseo" && runs++, { ok: true, out: "0.19.2" }), exists: () => true, read: () => null, which: () => "/usr/bin/gh" };
  const now = Date.parse("2026-12-06T10:00:00Z");
  const first = preflight({ config: { ...config, root }, dir, probe, now, home: root });
  assert.equal(first.cached, false);
  assert.ok(fs.existsSync(path.join(dir, PREFLIGHT)));
  assert.deepEqual(first.results.map((r) => r.id), ["preflight.identity", "paseo.version", "hooks.paths", "policies", "engine", "engine.version", "state.version", "orphans"]);
  const second = preflight({ config: { ...config, root }, dir, probe, now: now + 60_000, home: root });
  assert.deepEqual([second.cached, runs], [true, 1]);
  assert.equal(preflight({ config: { ...config, root }, dir, probe, now: now + 60_000, force: true, home: root }).cached, false);
  assert.equal(preflight({ config: { ...config, root }, dir, probe, now: now + 11 * 60_000, home: root }).cached, false);
  assert.equal(runs, 3);
});

test("identity check: the identity checks alone (#119), as doctor makes them", () => {
  const probe = { run: (c, a) => (a[0] === "api" ? { ok: true, out: "mallory" } : { ok: true, out: "" }), exists: () => false, which: () => "/usr/bin/gh" };
  const human = identityChecks({ ...config, identity: "human" }, probe, { root: "/r", slug: "acme/widgets" });
  assert.deepEqual(human.map((r) => r.id), ["identity.bot", "gh.auth", "gh.maintainer"]);
  assert.match(human[2].detail, /mallory is not in maintainers/);
  const app = identityChecks({ ...config, identity: "app", appSlug: "bot" }, { ...probe, isAgentSession: () => true, wrapperLocations: () => [] }, { root: "/r", slug: "acme/widgets", offline: true });
  assert.ok(app.some((r) => r.id === "identity.keys" && !r.ok));
  assert.ok(app.some((r) => r.id === "identity.wrappers" && !r.ok));
});

test("preflight: engine.version detects cliVersion mismatch and skillsDrift, and panelState merges it live", () => {
  assert.equal(engineVersionCheck(null, "0.7.1").ok, true);
  assert.equal(engineVersionCheck({ v: 1, lastTick: "2026-12-06T10:00:00Z" }, "0.7.1").ok, true);
  assert.equal(engineVersionCheck({ cliVersion: "0.7.1" }, "0.7.1").ok, true);

  // A running engine of an older build of the same major version works with this CLI: a warning that names the fix.
  const older = engineVersionCheck({ cliVersion: "0.7.0" }, "0.7.1");
  assert.deepEqual([older.id, older.ok, older.level, older.fix, older.command], ["engine.version", false, "warn", "the next engine tick runs this CLI; if this stays, paseo plugin reload apm", "paseo plugin reload apm"]);
  assert.match(older.detail, /0\.7\.0.*0\.7\.1.*runs go on/);
  // A newer engine, another major version and a version that does not parse fail closed.
  for (const cliVersion of ["0.7.2", "1.0.0", "not-a-version"]) {
    const mismatch = engineVersionCheck({ cliVersion }, "0.7.1");
    assert.deepEqual([mismatch.id, mismatch.ok, mismatch.level, mismatch.fix, mismatch.command], ["engine.version", false, "error", "the next engine tick runs this CLI; if this stays, paseo plugin reload apm", "paseo plugin reload apm"], cliVersion);
    assert.match(mismatch.detail, /on-disk CLI is 0\.7\.1/);
  }

  // A matching kit contract and commit do not excuse a newer, another-major or unparseable engine; a hot update still only warns.
  const same = { commit: "57bf59e", contract: "c1" };
  for (const cliVersion of ["0.7.2", "1.0.0", "0.7.1-", "garbage"]) {
    assert.equal(engineVersionCheck({ cliVersion, ...same }, "0.7.1", null, same).level, "error", cliVersion);
    assert.equal(engineVersionCheck({ cliVersion, ...same }, "0.7.1", { until: "2026-12-06T10:15:00Z", reason: "hot-update" }, same).level, "warn", cliVersion);
  }
  assert.equal(engineVersionCheck({ cliVersion: "0.7.1", ...same }, "0.7.1", null, same).ok, true);

  // Skills of an older build (blocking: false) warn with the fix; a newer, string or blocking entry stays an error.
  const olderSkills = engineVersionCheck({ cliVersion: "0.7.1", skillsDrift: [{ provider: "agy", scope: "user", count: 1, installed: "0.7.0", cli: "0.7.1", blocking: false, detail: "agy (1 unit(s) built for 0.7.0, CLI is 0.7.1)" }] }, "0.7.1");
  assert.deepEqual([olderSkills.ok, olderSkills.level, olderSkills.fix], [false, "warn", "apm-flow skills update for each provider named above"]);
  assert.match(olderSkills.detail, /older skills still work.*agy/);
  assert.equal(engineVersionCheck({ cliVersion: "0.7.1", skillsDrift: [{ provider: "agy", installed: "0.7.2", cli: "0.7.1", blocking: true, detail: "agy" }] }, "0.7.1").level, "error");

  const drift = engineVersionCheck({ cliVersion: "0.7.1", skillsDrift: ["agy: built for 0.7.2, CLI is 0.7.1"] }, "0.7.1");
  assert.deepEqual([drift.ok, drift.fix, drift.command], [false, "apm-flow skills update for each provider named above", undefined]);
  assert.match(drift.detail, /skills drift: agy: built for 0\.7\.2, CLI is 0\.7\.1/);

  // engine.json holds the objects skillsDrift() in doctor.mjs returns: the detail names the provider and the fix.
  const objDrift = engineVersionCheck({
    cliVersion: "0.7.1",
    skillsDrift: [
      { provider: "agy", scope: "user", count: 3, installed: "0.7.0", cli: "0.7.1", detail: "agy: 3 unit(s) built for 0.7.0, CLI is 0.7.1 (apm-flow skills update --provider agy --scope user)" },
      { provider: "codex", scope: "user", count: 1, installed: "0.7.0", cli: "0.7.1" },
    ],
  }, "0.7.1");
  assert.equal(objDrift.ok, false);
  assert.doesNotMatch(objDrift.detail, /\[object Object\]/);
  assert.match(objDrift.detail, /agy: 3 unit\(s\).*apm-flow skills update --provider agy/);
  assert.match(objDrift.detail, /codex \(0\.7\.0 != 0\.7\.1\)/);

  // another build of the same kit contract warns with the pin and holds nothing; another contract is an error.
  const build = engineVersionCheck({ cliVersion: "0.7.1", commit: "8d3b3e3", contract: "c1" }, "0.7.1-ci.9.g57bf59e", null, { commit: "57bf59e", contract: "c1" });
  assert.deepEqual([build.ok, build.level, build.fix], [false, "warn", "the next engine tick runs this CLI; if this stays, paseo plugin reload apm"]);
  assert.match(build.detail, /running engine is 0\.7\.1 at 8d3b3e3.*same kit contract c1/);
  assert.equal(engineVersionCheck({ cliVersion: "0.7.1", commit: "57bf59e", contract: "c1" }, "0.7.1-ci.9.g57bf59e", null, { commit: "57bf59e", contract: "c1" }).ok, true);
  const contract = engineVersionCheck({ cliVersion: "0.7.1", commit: "57bf59e", contract: "c0" }, "0.7.1-ci.9.g57bf59e", null, { commit: "57bf59e", contract: "c1" });
  assert.deepEqual([contract.ok, contract.level], [false, "error"]);
  // The engine ticked with another copy (the plugin's bundled one, no global apm-flow found): the fix says so, no reload button.
  const bundled = engineVersionCheck({ cliVersion: "0.7.1", commit: "8d3b3e3", contract: "c0", root: "/plugin" }, "0.7.1-ci.9.g57bf59e", null, { commit: "57bf59e", contract: "c1", root: "/global/apm" });
  assert.deepEqual([bundled.level, bundled.command], ["error", undefined]);
  assert.match(bundled.detail, /from \/plugin/);
  assert.match(bundled.fix, /another apm-flow than this one \(\/plugin\)/);

  // panelState merges live engine.version failure into preflight.failed even without preflight.json
  const dir = tmp("apm-panel-drift-");
  writeJson(path.join(dir, "engine.json"), { v: 1, host: "h", pid: 1, lastTick: "2026-12-06T10:00:00Z", durationMs: 5, error: null, runs: {}, cliVersion: "0.0.1-stale" });
  const panel = panelState({ config, dir, now: Date.parse("2026-12-06T10:00:05Z") });
  assert.ok(panel.preflight);
  assert.ok(panel.preflight.failed.some((f) => f.id === "engine.version" && f.command === "paseo plugin reload apm"));
});

test("panelState: the state warning of the last tick is live, and a cached state.version entry is not shown", () => {
  const dir = tmp("apm-panel-state-");
  const now = Date.parse("2026-12-06T10:00:05Z");
  const health = { v: 1, host: "h", pid: 1, lastTick: "2026-12-06T10:00:00Z", durationMs: 5, error: null, runs: {} };
  writeJson(path.join(dir, "engine.json"), { ...health, stateWarning: "APM state is at version 4; run apm-flow migrate --apply" });
  const warned = panelState({ config, dir, now }).preflight;
  assert.deepEqual(warned.failed.filter((f) => f.id === "state.version").map((f) => f.level), ["warn"]);
  assert.match(warned.failed.find((f) => f.id === "state.version").fix, /apm-flow migrate --apply/);
  // After the migration the tick writes no warning; the cached entry of an older doctor run is dropped.
  writeJson(path.join(dir, "engine.json"), health);
  writeJson(path.join(dir, PREFLIGHT), { at: "2026-12-06T09:00:00Z", results: [{ id: "state.version", ok: false, level: "warn", detail: "old", fix: "x" }] });
  assert.deepEqual(panelState({ config, dir, now }).preflight.failed, []);
});

test("hardOffTick returns health with cliVersion and skillsDrift", async () => {
  const dir = tmp("apm-hardoff-");
  const res = await hardOffTick(
    { dir, config, now: () => Date.parse("2026-12-06T10:00:05Z"), dryRun: true, skillsDrift: () => ["agy: drift"] },
    { result: {}, started: Date.parse("2026-12-06T10:00:00Z"), errors: [], step: async (_n, fn) => fn(), readSnapshot: () => null, recordMergeQueue: () => null, readHealth: () => null, defaultInterval: 30, hostname: "h" },
  );
  assert.ok(res.health);
  assert.equal(typeof res.health.cliVersion, "string");
  assert.deepEqual(res.health.skillsDrift, ["agy: drift"]);
  assert.equal(res.durationMs, 5000);
});

test("preflight: during a hot update (quiesce marker) the engine checks warn instead of failing", () => {
  const dir = tmp("apm-preflight-quiesce-");
  const now = Date.parse("2026-12-06T10:00:00Z");
  writeJson(path.join(dir, "engine.json"), { lastTick: "2026-12-06T09:00:00Z", host: "h", intervalSeconds: 30 });
  assert.equal(engineCheck(dir, now).level, "error");
  startQuiesce(dir, { reason: "hot-update", forMs: 15 * 60_000, now });
  const stale = engineCheck(dir, now);
  assert.deepEqual([stale.ok, stale.level], [false, "warn"]);
  assert.match(stale.detail, /hot update in progress/);
  const drift = engineVersionCheck({ cliVersion: "0.7.2" }, "0.7.1", quiesced(dir, now));
  assert.deepEqual([drift.ok, drift.level], [false, "warn"]);
  assert.match(drift.detail, /hot update in progress.*running engine is 0\.7\.2/);
  // An expired marker is no excuse.
  assert.equal(engineCheck(dir, now + 20 * 60_000).level, "error");
  assert.equal(engineVersionCheck({ cliVersion: "0.7.2" }, "0.7.1", quiesced(dir, now + 20 * 60_000)).level, "error");
});
