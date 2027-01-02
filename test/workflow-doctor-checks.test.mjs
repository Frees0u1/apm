import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { atLeast, blockedCheck, checksCheck, commandsTestCheck, coreContractsCheck, depsCheck, depsState, fseventsdCheck, MIN_NODE, MIN_NODE_LABEL, nodeCheck, parseVersion, pluginPinCheck, providerUserRulesCheck, reviewPathsCheck, runDoctor, toolsOxipngCheck, verificationUiCheck } from "../workflow/lib/doctor.mjs";
import { checkTools } from "../workflow/lib/cli/setup.mjs";
import { identityScopeCheck } from "../workflow/lib/doctor-identity-scope.mjs";
import { DEFAULT_DOMAINS } from "../shared/config-schema.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const wf = (...runs) => ({ file: ".github/workflows/ci.yml", text: `jobs:\n  t:\n    steps:\n${runs.map((r) => `      - run: ${JSON.stringify(r)}\n`).join("")}` });
const found = (c) => (c === "missing" ? "" : `/bin/${c}`);
const opts = (workflows, over = {}) => ({ root: "/repo", which: found, exists: () => true, workflows, ...over });
const byId = (results, id) => results.find((r) => r.id === id);

test("depsCheck: a missing or stale npm install is a warning naming the setup command; a fresh one passes", () => {
  const cfg = { commands: { test: "npm test", setup: "npm ci --cache .apm/npm-cache" }, checks: { typecheck: "npm run typecheck" } };
  const files = (present, times = {}) => ({ root: "/repo", exists: (f) => present.has(path.relative("/repo", f)), mtime: (f) => times[path.relative("/repo", f)] ?? null });
  const all = new Set(["package.json", "package-lock.json", "node_modules", "node_modules/.package-lock.json"]);
  const fresh = byId(depsCheck(cfg, files(all, { "package-lock.json": 100, "node_modules/.package-lock.json": 200 })), "deps");
  assert.deepEqual([fresh.ok, fresh.level], [true, "warn"]);
  const missing = byId(depsCheck(cfg, files(new Set(["package.json", "package-lock.json"]))), "deps");
  assert.equal(missing.ok, false);
  assert.match(missing.detail, /node_modules is missing/);
  assert.match(missing.fix, /npm ci --cache/);
  const stale = byId(depsCheck(cfg, files(all, { "package-lock.json": 300, "node_modules/.package-lock.json": 200 })), "deps");
  assert.equal(stale.ok, false);
  assert.match(stale.detail, /changed after the last install/);
  assert.equal(depsState({ commands: { test: "go test ./..." }, checks: {} }, files(all)), null, "a repository that never runs npm is not judged");
  assert.deepEqual(depsCheck({ commands: { test: "go test ./..." }, checks: {} }, files(new Set([]))), [], "no package.json: nothing to judge");
  const warning = depsCheck({ testContainer: {} }, files(new Set(["go.mod", "web/package.json"])))[0];
  assert.match(warning.detail, /testContainer.image.*testContainer.dockerfile.*host/);
  assert.match(warning.fix, /testContainer.setup.*commands.setup/);
});

test("commandsTestCheck: an empty or blank commands.test is one warning with the fix; a set one is ok (#1850)", () => {
  for (const cfg of [{}, { commands: {} }, { commands: { test: "" } }, { commands: { test: "   " } }]) {
    const r = commandsTestCheck(cfg);
    assert.deepEqual([r.id, r.ok, r.level], ["commands.test", false, "warn"], JSON.stringify(cfg));
    assert.match(r.fix, /set commands\.test in the repository config/);
  }
  const set = commandsTestCheck({ commands: { test: "go test ./..." } });
  assert.deepEqual([set.ok, set.level, set.fix], [true, "warn", null]);
  assert.match(set.detail, /go test \.\/\.\.\./);
});

test("#2834 AC-5: verificationCaptureCheck warns and names the key for a browser entry with no capture", async () => {
  const { verificationCaptureCheck } = await import("../workflow/lib/doctor.mjs");
  assert.equal(verificationCaptureCheck({}), null);
  assert.equal(verificationCaptureCheck({ verification: [{ name: "a", browser: false }] }), null);
  const entry = { name: "ok", browser: true, capture: { command: "npm run x", sources: ["a"] } };
  const warn = verificationCaptureCheck({ verification: [{ name: "shots", browser: true }, entry] });
  assert.equal(warn.id, "verification.capture");
  assert.equal(warn.ok, false);
  assert.equal(warn.level, "warn");
  assert.match(warn.detail, /shots has browser: true and no capture key/);
  assert.match(warn.fix, /init --propose/);
  assert.equal(verificationCaptureCheck({ verification: [entry] }).ok, true);
});

test("verificationUiCheck: a web UI with no matching verification entry is a warning naming init --propose; a match or no UI passes (#2070 AC-3)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-vui-"));
  try {
    assert.equal(verificationUiCheck({ verification: [] }, dir).ok, true);
    fs.mkdirSync(path.join(dir, "client"));
    fs.writeFileSync(path.join(dir, "client", "app.js"), "");
    const warn = verificationUiCheck({ verification: [] }, dir);
    assert.equal(warn.id, "verification.ui");
    assert.equal(warn.ok, false);
    assert.equal(warn.level, "warn");
    assert.match(warn.fix, /apm-flow init --propose/);
    const other = [{ name: "x", paths: ["docs/**"], artifact: "a", command: "c" }];
    assert.equal(verificationUiCheck({ verification: other }, dir).ok, false);
    const match = [{ name: "shots", paths: ["client/**"], artifact: "a", command: "npm run screenshots" }];
    assert.equal(verificationUiCheck({ verification: match }, dir).ok, true);
    assert.equal(verificationUiCheck({}, dir).ok, false);
    // An extension-scoped entry covers the folder.
    const ext = [{ name: "shots", paths: ["client/**/*.tsx", "client/**/*.css"], artifact: "a", command: "npm run screenshots" }];
    assert.equal(verificationUiCheck({ verification: ext }, dir).ok, true);
    // A covering entry whose ./ script is missing warns, and passes once the script exists.
    const script = [{ name: "shots", paths: ["client/**"], artifact: "a", command: "./scripts/screenshots.sh" }];
    const gone = verificationUiCheck({ verification: script }, dir);
    assert.equal(gone.ok, false);
    assert.match(gone.detail, /\.\/scripts\/screenshots\.sh. does not exist/);
    fs.mkdirSync(path.join(dir, "scripts"));
    fs.writeFileSync(path.join(dir, "scripts", "screenshots.sh"), "");
    assert.equal(verificationUiCheck({ verification: script }, dir).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("toolsOxipngCheck: a screenshot repository without oxipng gets a warning with the install command; otherwise ok or no line (#2406)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-oxi-"));
  try {
    const none = (c) => (c === "oxipng" ? "" : `/bin/${c}`);
    const have = (c) => `/bin/${c}`;
    const shots = { verification: [{ name: "shots", paths: ["x/**"], artifact: "a", command: "c" }] };
    // AC-3: no verification entry, no primary design skill, no web UI: no line.
    assert.equal(toolsOxipngCheck({}, dir, { which: none, platform: "darwin" }), null);
    // AC-1 and AC-4: a verification entry and no oxipng. The fix line depends on the platform.
    const mac = toolsOxipngCheck(shots, dir, { which: none, platform: "darwin" });
    assert.deepEqual([mac.id, mac.ok, mac.level], ["tools.oxipng", false, "warn"]);
    assert.match(mac.fix, /brew install oxipng/);
    const linux = toolsOxipngCheck(shots, dir, { which: none, platform: "linux" });
    assert.match(linux.fix, /cargo install oxipng/);
    // AC-1: a primary design skill or a detected web UI also counts.
    assert.equal(toolsOxipngCheck({ designSkills: { primary: "oil-ui" } }, dir, { which: none, platform: "linux" }).ok, false);
    fs.mkdirSync(path.join(dir, "client"));
    fs.writeFileSync(path.join(dir, "client", "app.js"), "");
    assert.equal(toolsOxipngCheck({}, dir, { which: none, platform: "linux" }).ok, false);
    // AC-2: oxipng on PATH is ok.
    assert.equal(toolsOxipngCheck(shots, dir, { which: have, platform: "linux" }).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("checksCheck: a program that does not resolve is a warning naming the check", () => {
  const r = checksCheck({ typecheck: "tsc --noEmit", lint: "missing run", build: "FOO=1 ./gradlew test" }, opts([wf("tsc --noEmit", "missing run", "FOO=1 ./gradlew test")], { exists: () => false }));
  const res = byId(r, "checks.resolve");
  assert.equal(res.ok, false);
  assert.equal(res.level, "warn");
  assert.match(res.detail, /lint, build/);
  assert.doesNotMatch(res.detail, /typecheck/);
  assert.equal(byId(r, "checks.ci").ok, true);
});

test("checksCheck: a check no workflow step runs is a warning, also with no workflow at all", () => {
  const some = checksCheck({ typecheck: "tsc", lint: "eslint ." }, opts([wf("tsc")]));
  const ci = byId(some, "checks.ci");
  assert.equal(ci.ok, false);
  assert.equal(ci.level, "warn");
  assert.match(ci.detail, /lint/);
  assert.doesNotMatch(ci.detail, /typecheck/);
  const none = byId(checksCheck({ lint: "eslint ." }, opts([])), "checks.ci");
  assert.equal(none.ok, false);
  assert.match(none.detail, /no workflow file/);
  const bad = byId(checksCheck({ lint: "eslint ." }, opts([{ file: ".github/workflows/x.yml", text: "jobs: [unclosed" }])), "checks.ci");
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /could not parse \.github\/workflows\/x\.yml/);
});

test("checksCheck: ok for single lines, multi-line blocks, && chains and extra arguments; nothing without checks", () => {
  const checks = { a: "npm run typecheck", b: "npm run lint", c: "npm test" };
  const workflows = [{ file: ".github/workflows/ci.yml", text: "jobs:\n  t:\n    steps:\n      - run: npm run typecheck\n      - run: |\n          echo hi\n          npm run lint -- --max-warnings 0\n      - run: cd x && npm test\n" }];
  const r = checksCheck(checks, opts(workflows));
  assert.deepEqual(r.map((x) => [x.id, x.ok]), [["checks.resolve", true], ["checks.ci", true]]);
  assert.deepEqual(checksCheck({}, opts([])), []);
  assert.deepEqual(checksCheck(undefined, opts([])), []);
  // A longer command is not a match: `npm run lint:skills` does not run `npm run lint`.
  assert.equal(byId(checksCheck({ b: "npm run lint" }, opts([wf("npm run lint:skills")])), "checks.ci").ok, false);
});

test("runDoctor includes the checks results, using the injected probe", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-checks-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/repo.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const base = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), `${base}\nchecks:\n  lint: npm run lint\n`);
  useLocalProfile(repo, { text: "dispatch:\n  provider: claude\n" });
  const probe = {
    run: (c) => (c === "git" ? { ok: true, out: "git version 2.45.0" } : c === "gh" ? { ok: true, out: "gh version 2.69.0" } : { ok: true, out: "1.0.0" }),
    which: () => "/usr/local/bin/x",
    whichAll: () => [],
    exists: () => false,
    read: () => null,
    listWorkflows: () => [wf("npm run lint")],
  };
  const r = runDoctor({ cwd: repo, offline: true, probe });
  assert.equal(byId(r, "checks.resolve")?.ok, true);
  assert.equal(byId(r, "checks.ci")?.ok, true);
  const none = runDoctor({ cwd: repo, offline: true, probe: { ...probe, listWorkflows: () => [] } });
  assert.equal(byId(none, "checks.ci")?.ok, false);
});

function orderRepo(prefix, yml = "", profile = "") {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/repo.git"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
  const base = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
  fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), base + yml);
  useLocalProfile(repo, { text: `dispatch:\n  provider: claude\n${profile}` });
  return repo;
}
const orderProbe = {
  run: (c) => (c === "git" ? { ok: true, out: "git version 2.45.0" } : c === "gh" ? { ok: true, out: "gh version 2.69.0" } : { ok: true, out: "1.0.0" }),
  which: () => "/usr/local/bin/x",
  whichAll: () => [],
  exists: () => false,
  read: () => null,
  listWorkflows: () => [],
};

test("runDoctor returns its checks in a fixed order (#1476)", () => {
  // Schedule jobs and the quota guard on, so scheduleChecks and quotaChecks emit results and their place is pinned.
  const repo = orderRepo("apm-doctor-order-", "", "schedule:\n  jobs: [report]\nquota:\n  enabled: true\n");
  try {
    const r = runDoctor({ cwd: repo, offline: true, probe: orderProbe });
    const ids = r.map((x) => x.id);
    assert.deepEqual(ids.slice(0, 6), ["node", "cli.copies", "git", "gh", "config", "memory"]);
    const at = (id) => ids.indexOf(id);
    for (const [a, b] of [["memory", "skills.claude"], ["skills.claude", "provider.claude"], ["provider.claude", "schedule.report"], ["schedule.report", "quota"], ["quota", "rules.gaps"], ["rules.gaps", "provider.capabilities"]]) {
      assert.ok(at(a) >= 0 && at(b) >= 0 && at(a) < at(b), `${a} comes before ${b}`);
    }
    assert.equal(new Set(ids).size, ids.length, "no check id twice");
    assert.equal(byId(r, "quota.weekly-threshold"), undefined, "default weeklyAskPercent >= pausePercent emits no migration warning");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runDoctor warns when weeklyAskPercent is below pausePercent (#2872)", () => {
  const repo = orderRepo("apm-doctor-weekly-", "", "quota:\n  enabled: true\n  pausePercent: 90\n  providers:\n    claude:\n      weeklyAskPercent: 50\n");
  try {
    const r = runDoctor({ cwd: repo, offline: true, probe: orderProbe });
    const w = byId(r, "quota.weekly-threshold");
    assert.ok(w, "expected quota.weekly-threshold warning");
    assert.equal(w.ok, false);
    assert.equal(w.level, "warn");
    assert.match(w.detail, /quota\.weeklyAskPercent now pauses the provider/);
    assert.match(w.detail, /claude \(weekly 50% < session 90%\)/);
    assert.match(w.fix, /raise quota\.weeklyAskPercent/);
    assert.match(w.fix, /settings\.yml/);
    assert.match(w.fix, /apm-flow settings set/);
    assert.match(w.fix, /Machine page provider card/);
    assert.doesNotMatch(w.fix, /quota set/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runDoctor with an unreadable config returns only the tool checks and the failing config check (#1476)", () => {
  const repo = orderRepo("apm-doctor-badcfg-", "\nchecks: [unclosed\n");
  try {
    const r = runDoctor({ cwd: repo, offline: true, probe: orderProbe });
    assert.deepEqual(r.map((x) => x.id), ["node", "cli.copies", "git", "gh", "config"]);
    assert.equal(byId(r, "config").ok, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runDoctor threads active and expired quiesce markers into skills drift checks (#1341)", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-quiesce-"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-quiesce-state-"));
  const skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-quiesce-skills-"));
  try {
    spawnSync("git", ["init", "-q"], { cwd: repo });
    spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/repo.git"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
    const base = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
    fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), base);
    useLocalProfile(repo, {
      text: `dispatch:\n  provider: claude\nproviders:\n  claude:\n    skillsDir:\n      user: ${skillsDir}\n      project: .claude/skills\n`,
    });
    const skillPath = path.join(skillsDir, "apm-work-issue", "SKILL.md");
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, "---\nname: apm-work-issue\nmetadata:\n  version: 99.0.0\n  contract: old\n---\n");
    const probe = {
      run: (c) => (c === "git" ? { ok: true, out: "git version 2.45.0" } : c === "gh" ? { ok: true, out: "gh version 2.69.0" } : { ok: true, out: "1.0.0" }),
      which: () => "/usr/local/bin/x",
      whichAll: () => [],
      exists: () => false,
      read: () => null,
      listWorkflows: () => [],
    };
    const now = Date.parse("2026-12-21T13:00:00.000Z");
    fs.writeFileSync(path.join(dir, "quiesce.json"), JSON.stringify({ v: 1, by: "test", reason: "upgrade", at: "2026-12-21T12:59:00.000Z", until: "2026-12-21T13:15:00.000Z" }));
    const active = byId(runDoctor({ cwd: repo, offline: true, probe, dir, now }), "skills.claude");
    assert.equal(active?.ok, false);
    assert.equal(active?.level, "error");
    assert.match(active?.detail || "", /^hot update in progress \(engine quiesced until 2026-12-21T13:15:00\.000Z: upgrade\); /);
    assert.match(active?.fix || "", /wait for the hot update to finish/);

    fs.writeFileSync(path.join(dir, "quiesce.json"), JSON.stringify({ v: 1, by: "test", reason: "upgrade", at: "2026-12-21T12:00:00.000Z", until: "2026-12-21T12:15:00.000Z" }));
    const expired = byId(runDoctor({ cwd: repo, offline: true, probe, dir, now }), "skills.claude");
    assert.equal(expired?.ok, false);
    assert.equal(expired?.level, "error");
    assert.doesNotMatch(expired?.detail || "", /hot update in progress/);
    assert.match(expired?.fix || "", /^apm-flow skills update --provider claude/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(skillsDir, { recursive: true, force: true });
  }
});

test("blockedCheck lists a Blocked issue the engine has no record for, and passes when there is none (#572 AC-4)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-blocked-"));
  try {
    const config = { branchPrefix: "agent/issue-" };
    const issues = (...items) => ({ ok: true, out: JSON.stringify([items.map(([number, ...labels]) => ({ number, labels: labels.map((name) => ({ name })) }))]) });
    // The list call gets the issues; the per-issue comment and dependency reads get `extra[path]`, else an empty page.
    const probe = (list, extra = {}) => ({ run: (cmd, args) => (args[0] !== "api" ? { ok: true, out: "[]" } : /\/issues\/\d+\//.test(args[1]) ? { ok: true, out: JSON.stringify([extra[args[1].replace("repos/{owner}/{repo}/issues/", "")] ?? []]) } : list) });
    const store = { runtime: () => [] };
    const found = blockedCheck(config, probe(issues([7, "Blocked"], [8, "Working"], [9, "Blocked", "Manual"])), { dir, root: "/repo", slug: "acme/widgets", store });
    assert.equal(found.ok, false);
    assert.equal(found.level, "warn");
    assert.match(found.detail, /^#7 Blocked with no record/);
    assert.doesNotMatch(found.detail, /#8|#9/);
    assert.match(found.fix, /apm-flow decide list/);
    assert.equal(blockedCheck(config, probe(issues([8, "Working"])), { dir, root: "/repo", slug: "acme/widgets", store }).ok, true);
    // The engine's two other explanations: an open native dependency, and a valid current blocker note.
    const cfg = { ...config, maintainers: ["alice"], identity: "human", dependsPattern: "Depends on #(\\d+)" };
    const note = { body: "<!-- apm:blocked -->\n[claude] x\n\n**Reason**\n\nwaiting\n\n**Needed**\n\nan answer", created_at: "2026-12-06T09:00:00Z", user: { login: "alice", type: "User" } };
    const run = (extra) => blockedCheck(cfg, probe(issues([7, "Blocked"], [8, "Working"]), extra), { dir, root: "/repo", slug: "acme/widgets", store });
    assert.equal(run({ "7/dependencies/blocked_by": [{ number: 8 }] }).ok, true, "open dependency");
    assert.equal(run({ "7/comments": [note] }).ok, true, "valid note");
    assert.equal(run({ "7/comments": [note, { ...note, body: "ok go", created_at: "2026-12-06T10:00:00Z" }] }).ok, false, "answered note");
    assert.equal(run({ "7/dependencies/blocked_by": [{ number: 99 }] }).ok, false, "dependency not open");
    assert.equal(run({}).ok, false, "genuinely unexplained");
    // More comments than the engine snapshot keeps: cut off, as in the engine, so the note does not count.
    const filler = (n) => ({ body: `c${n}`, created_at: `2026-12-06T09:${String(10 + n).padStart(2, "0")}:00Z`, user: { login: "carol", type: "User" } });
    const many = (n) => [note, ...Array.from({ length: n }, (_, k) => filler(k))];
    assert.equal(run({ "7/comments": many(49) }).ok, true, "50 comments: complete");
    assert.equal(run({ "7/comments": many(50) }).ok, false, "51 comments: the engine would see only the newest 50");
    assert.equal(blockedCheck(config, probe({ ok: false, out: "" }), { dir, root: "/repo", slug: "acme/widgets", store }).ok, true, "not checked offline or without access");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pluginPinCheck: the plugin must be at the CLI's commit; unknown commit or plugin is skipped", () => {
  const list = (commit) => JSON.stringify([{ id: "other", commit: "1111111" }, { id: "apm", commit }]);
  assert.equal(pluginPinCheck(list("57bf59ee0000000000000000000000000000000a"), "57bf59e").ok, true);
  const behind = pluginPinCheck(list("8d3b3e37f84c4ce7095dd7d1fdd6c967a6df88b7"), "57bf59e");
  assert.deepEqual([behind.ok, behind.level], [false, "warn"]);
  assert.match(behind.fix, /paseo plugin update apm --ref 57bf59e/);
  assert.equal(pluginPinCheck(list("8d3b3e3"), null), null);
  assert.equal(pluginPinCheck("not json", "57bf59e"), null);
  assert.equal(pluginPinCheck(JSON.stringify([{ id: "other" }]), "57bf59e"), null);
});

test("host.dns: doctor names a process with no name resolution and its fix; --offline and a resolving host do not", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "apm-doctor-dns-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const asked = [];
  const probe = (answer) => ({ run: () => ({ ok: false, out: "" }), which: () => "", resolves: (host) => (asked.push(host), answer) });
  const dns = (opts) => runDoctor({ cwd, ...opts }).find((r) => r.id === "host.dns");
  const down = dns({ probe: probe(false) });
  assert.equal(down.ok, false);
  assert.match(down.detail, /cannot resolve api\.github\.com/);
  assert.match(down.fix, /start it again from the current login session/);
  assert.equal(dns({ probe: probe(true) }).ok, true);
  assert.deepEqual(asked, ["api.github.com", "api.github.com"]);
  assert.equal(dns({ probe: probe(false), offline: true }), undefined);
  assert.equal(dns({ probe: { run: () => ({ ok: false, out: "" }), which: () => "" } }), undefined, "a probe without the resolver skips the check");
});

test("host.fseventsd: doctor warns over the limit and names the fix and root; it never fails doctor (#2264)", (t) => {
  const cwd = orderRepo("apm-doctor-fsevents-");
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const probe = (fseventsdRss) => ({ ...orderProbe, ...(fseventsdRss ? { fseventsdRss } : {}) });
  const found = (p) => runDoctor({ cwd, probe: p, offline: true }).find((r) => r.id === "host.fseventsd");
  const big = found(probe(() => ({ rssMB: 9216 })));
  assert.equal(big.ok, false);
  assert.equal(big.level, "warn");
  assert.match(big.detail, /9216 MB.*limit 1024 MB/);
  assert.match(big.fix, /sudo killall fseventsd/);
  assert.match(big.fix, /needs root/);
  assert.equal(found(probe(() => ({ rssMB: 300 }))).ok, true, "under the limit");
  assert.equal(found(probe(() => null)), undefined, "no reading: no result");
  assert.equal(found(probe()), undefined, "a probe without the reader skips the check");
  assert.equal(fseventsdCheck({ engine: { hostLoad: { fseventsdMaxMB: 0 } } }, probe(() => ({ rssMB: 9216 }))), null, "limit 0 turns it off");
  assert.equal(fseventsdCheck({ engine: { hostLoad: { fseventsdMaxMB: 100 } } }, probe(() => ({ rssMB: 150 }))).ok, false, "the key sets the limit");
});

test("reviewPathsCheck: warns for a critical path or an own domain glob that matches no tracked file", () => {
  const files = ["src/app.py", "docs/a.md", "demos/web/index.html"];
  const ok = reviewPathsCheck({ criticalPaths: ["src/**", "demos/web/index.html"], domains: [{ name: "web", paths: ["demos/web/**"], focus: "f" }] }, files);
  assert.equal(ok.id, "review.paths");
  assert.equal(ok.ok, true);
  const bad = reviewPathsCheck({ criticalPaths: ["workflow/lib/engine/**", "src/**"], domains: [{ name: "api", paths: ["server/**", "src/**"], focus: "f" }] }, files);
  assert.equal(bad.ok, false);
  assert.equal(bad.level, "warn");
  assert.match(bad.detail, /review\.criticalPaths `workflow\/lib\/engine\/\*\*`/);
  assert.match(bad.detail, /review\.domains\.api `server\/\*\*`/);
  assert.doesNotMatch(bad.detail, /`src\/\*\*`/);
  // A bare folder name matches no file below it, also in the plan check (pathsOverlap): the warning is true.
  assert.equal(reviewPathsCheck({ criticalPaths: ["demos/web"] }, files).ok, false);
});

test("reviewPathsCheck: no line for the built-in domains, no globs, or an unreadable file list", () => {
  assert.equal(reviewPathsCheck({ criticalPaths: [], domains: DEFAULT_DOMAINS }, ["src/app.py"]), null);
  assert.equal(reviewPathsCheck({}, ["src/app.py"]), null);
  assert.equal(reviewPathsCheck({ criticalPaths: ["nothing/**"] }, null), null);
});

test("coreContractsCheck: warns when coreContracts.paths or coreContracts.tests is empty and passes when both are nonempty (#2835 AC-5)", () => {
  for (const cfg of [{}, { coreContracts: {} }, { coreContracts: { paths: [], tests: [] } }]) {
    const r = coreContractsCheck(cfg);
    assert.deepEqual([r.id, r.ok, r.level], ["core-contracts", false, "warn"], JSON.stringify(cfg));
    assert.match(r.detail, /coreContracts\.paths/);
    assert.match(r.detail, /coreContracts\.tests/);
    assert.match(r.fix, /test\/\*\*\/\*\.\{js,mjs,cjs,ts,mts,cts,jsx,tsx\}/);
  }
  const pathsEmptyOnly = coreContractsCheck({ coreContracts: { paths: [], tests: ["specs/**/*.ts"] } });
  assert.deepEqual([pathsEmptyOnly.id, pathsEmptyOnly.ok, pathsEmptyOnly.level], ["core-contracts", false, "warn"]);
  assert.match(pathsEmptyOnly.detail, /coreContracts\.paths/);
  assert.match(pathsEmptyOnly.fix, /\.github\/apm\/config\.yml/);

  const testsEmptyOnly = coreContractsCheck({ coreContracts: { paths: ["src/core/**"], tests: [] } });
  assert.deepEqual([testsEmptyOnly.id, testsEmptyOnly.ok, testsEmptyOnly.level], ["core-contracts", false, "warn"]);
  assert.match(testsEmptyOnly.detail, /coreContracts\.tests/);
  assert.match(testsEmptyOnly.fix, /test\/\*\*\/\*\.\{js,mjs,cjs,ts,mts,cts,jsx,tsx\}/);

  const ok = coreContractsCheck({ coreContracts: { paths: ["src/core/**"], tests: ["specs/**/*.ts"] } });
  assert.deepEqual([ok.id, ok.ok], ["core-contracts", true]);
  assert.match(ok.detail, /1 path glob/);
  assert.match(ok.detail, /1 contract-test glob/);
});

test("codex.userRules: asks the broker per Codex role, warns on unapproved allow rules across stacks, and never modifies the file", (t) => {
  const repo = orderRepo("apm-doctor-codex-rules-");
  useLocalProfile(repo, { text: "dispatch:\n  provider: codex\n" });
  const rulesDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-codex-rules-"));
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(rulesDir, { recursive: true, force: true });
  });
  const rulesFile = path.join(rulesDir, "default.rules");
  const content = [
    'prefix_rule(pattern=["git", "status"], decision="allow")',
    'prefix_rule(pattern=["git", "diff"], decision="allow")',
    'prefix_rule(pattern=["git", "push"], decision="allow")',
    'prefix_rule(pattern=["git", "commit", "-m"], decision="allow")',
    'prefix_rule(pattern=["npm", "publish"], decision="allow")',
    'prefix_rule(pattern=["cargo", "publish"], decision="allow")',
    'prefix_rule(pattern=["docker", "push"], decision="allow")',
    'prefix_rule(pattern=["gh", "pr", "merge"], decision="forbidden")',
    'prefix_rule(pattern=["apm-flow", "request", "file"], decision="prompt")',
  ].join("\n");
  fs.writeFileSync(rulesFile, content);

  // Skipped when Codex is not configured.
  const claudeOnly = { root: repo, dispatch: { provider: "claude", providers: ["claude"], roles: {} }, review: { providers: ["claude"] }, permissions: {} };
  assert.equal(providerUserRulesCheck(claudeOnly, "codex", { rulesDir }), null);

  // When Codex runs all roles, warns on every rule the broker does not approve and names the roles.
  const allCodex = { root: repo, dispatch: { provider: "codex", providers: ["codex"], roles: {} }, review: { providers: ["codex"] }, permissions: {} };
  const warn = providerUserRulesCheck(allCodex, "codex", { rulesDir, cwd: repo });
  assert.equal(warn.id, "codex.userRules");
  assert.equal(warn.ok, false);
  assert.equal(warn.level, "warn");
  assert.doesNotMatch(warn.detail, /`git status`/);
  assert.doesNotMatch(warn.detail, /`gh pr merge`/);
  assert.doesNotMatch(warn.detail, /`apm-flow request file`/);
  // `git diff` is approved by the broker as a bare command, but a prefix also allows `--output=<path>` outside the sandbox.
  assert.match(warn.detail, /`git diff` \([^)]*implementer[^)]*\)/);
  assert.match(warn.detail, /`git push` \([^)]*planner[^)]*reviewer[^)]*verifier[^)]*\)/);
  assert.match(warn.detail, /`npm publish` \([^)]*implementer[^)]*\)/);
  assert.match(warn.detail, /`cargo publish` \([^)]*implementer[^)]*\)/);
  assert.match(warn.detail, /`docker push` \([^)]*implementer[^)]*\)/);
  // `git commit -m` is approved for implementer and setup, so only the non-git roles are named.
  const commitMatch = /`git commit -m` \(([^)]+)\)/.exec(warn.detail);
  assert.ok(commitMatch, "git commit -m is listed for read-only roles");
  assert.match(commitMatch[1], /planner/);
  assert.match(commitMatch[1], /reviewer/);
  assert.match(commitMatch[1], /verifier/);
  assert.doesNotMatch(commitMatch[1], /\bimplementer\b/);
  assert.doesNotMatch(commitMatch[1], /\bsetup\b/);
  // Fix text states the cost and that APM never edits the rules file; no private path leaks.
  assert.match(warn.fix, /Codex asks again for that command in every project, also outside APM/);
  assert.match(warn.fix, /APM never edits the rules file/);
  assert.doesNotMatch(warn.detail, new RegExp(rulesDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(warn.fix, new RegExp(rulesDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // AC-4: fixture rules file stays untouched.
  assert.equal(fs.readFileSync(rulesFile, "utf8"), content);
  assert.deepEqual(fs.readdirSync(rulesDir), ["default.rules"]);

  // Per-role config: when only reviewer uses Codex (plus supervisor fallback), only those roles are named.
  const reviewerOnly = { root: repo, dispatch: { provider: "claude", providers: ["claude"], roles: { reviewer: ["codex"] } }, review: { providers: ["codex"] }, supervisor: { provider: "claude" }, permissions: {} };
  const revWarn = providerUserRulesCheck(reviewerOnly, "codex", { rulesDir, cwd: repo });
  assert.equal(revWarn.ok, false);
  assert.match(revWarn.detail, /`git push` \(reviewer, supervisor\)/);
  assert.doesNotMatch(revWarn.detail, /\b(?:implementer|planner|verifier|setup|follow-up)\b/);

  // Local grant approving a rule clears it for the granted role.
  const granted = providerUserRulesCheck(reviewerOnly, "codex", {
    rulesDir,
    cwd: repo,
    grants: [{ id: "g1", role: "reviewer", pattern: "docker push", decision: "allow" }],
  });
  assert.match(granted.detail, /`docker push` \(supervisor\)/);

  // Rules file with only safe read prefixes passes.
  const safeDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-codex-safe-"));
  t.after(() => fs.rmSync(safeDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(safeDir, "default.rules"),
    [
      'prefix_rule(pattern=["git", "status"], decision="allow")',
      'prefix_rule(pattern=["git", "rev-parse"], decision="allow")',
      'prefix_rule(pattern=["git", "merge-base"], decision="allow")',
      'prefix_rule(pattern=["git", "ls-files"], decision="allow")',
    ].join("\n") + "\n",
  );
  const ok = providerUserRulesCheck(allCodex, "codex", { rulesDir: safeDir, cwd: repo });
  assert.deepEqual([ok.id, ok.ok, ok.level, ok.fix], ["codex.userRules", true, "warn", null]);

  // An unreadable .rules file warns and names the file instead of reporting ok.
  const unreadable = providerUserRulesCheck(allCodex, "codex", {
    rulesDir: safeDir,
    cwd: repo,
    read: () => { throw new Error("EACCES"); },
  });
  assert.equal(unreadable.id, "codex.userRules");
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.level, "warn");
  assert.match(unreadable.detail, /could not read 1 file\(s\) in \$CODEX_HOME\/rules: default\.rules/);
});

test("runDoctor emits codex.userRules when Codex is configured", (t) => {
  const repo = orderRepo("apm-doctor-codex-run-");
  useLocalProfile(repo, { text: "dispatch:\n  provider: codex\n" });
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "apm-codex-home-"));
  const rulesDir = path.join(codexHome, "rules");
  fs.mkdirSync(rulesDir, { recursive: true });
  fs.writeFileSync(path.join(rulesDir, "default.rules"), 'prefix_rule(pattern=["docker", "push"], decision="allow")\n');
  const prev = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => {
    if (prev === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev;
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(codexHome, { recursive: true, force: true });
  });
  const probe = {
    ...orderProbe,
    exists: (f) => f === rulesDir || f === path.join(rulesDir, "default.rules"),
    read: (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null),
  };
  const r = runDoctor({ cwd: repo, offline: true, probe });
  const c = byId(r, "codex.userRules");
  assert.ok(c, "codex.userRules is included in runDoctor output");
  assert.equal(c.ok, false);
  assert.equal(c.level, "warn");
  assert.match(c.detail, /`docker push`/);
});

test("identityScopeCheck: identity: app at the top level of settings.yml or in the default profile warns; under repos.<slug> it does not (#2393)", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ids-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-ids-repo-"));
  try {
    const env = { APM_CONFIG_HOME: home, HOME: "/nonexistent" };
    const settings = path.join(home, "settings.yml");
    const cfg = { root, appSlug: "my-bot" };
    assert.equal(identityScopeCheck(cfg, env), null, "no settings.yml");
    fs.writeFileSync(settings, "repos:\n  acme/web:\n    identity: app\n    appSlug: my-bot\n");
    assert.equal(identityScopeCheck(cfg, env), null, "identity only under repos");
    fs.writeFileSync(settings, "identity: app\n");
    const top = identityScopeCheck(cfg, env);
    assert.deepEqual([top.id, top.ok, top.level], ["config.identityScope", false, "warn"]);
    assert.match(top.detail, /top level of settings\.yml/);
    assert.match(top.fix, /apm-flow settings edit --repo local\/apm-ids-repo-\S+ --changes '\{"identity":"app","appSlug":"my-bot"\}'/);
    assert.match(top.fix, /apm-flow settings unset identity/);
    fs.mkdirSync(path.join(home, "profiles"));
    fs.writeFileSync(settings, "profiles:\n  default: top3\n");
    fs.writeFileSync(path.join(home, "profiles", "top3.yml"), "identity: app\n");
    const prof = identityScopeCheck(cfg, env);
    assert.match(prof.detail, /profile top3 \(profiles\.default\)/);
    fs.writeFileSync(path.join(home, "profiles", "top3.yml"), "identity: human\n");
    assert.equal(identityScopeCheck(cfg, env), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("minimum Node.js version: MIN_NODE matches package.json engines.node, doctor nodeCheck and setup checkTools reject 22.5.0 and accept 22.6.0 (#2455)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
  const expectedEngine = `>=${MIN_NODE[0]}.${MIN_NODE[1]}${MIN_NODE[2] ? `.${MIN_NODE[2]}` : ""}`;
  assert.equal(pkg.engines.node, expectedEngine);
  assert.equal(MIN_NODE_LABEL, expectedEngine.slice(2));

  const old = nodeCheck("22.5.0");
  assert.deepEqual([old.id, old.ok, old.level], ["node", false, "error"]);
  assert.equal(old.fix, `install Node.js ${MIN_NODE_LABEL} or newer`);

  const ok = nodeCheck("22.6.0");
  assert.deepEqual([ok.id, ok.ok, ok.fix], ["node", true, null]);

  const repo = orderRepo("apm-doctor-node-ver-");
  try {
    const bad = byId(runDoctor({ cwd: repo, offline: true, probe: { ...orderProbe, nodeVersion: "22.5.0" } }), "node");
    assert.equal(bad.ok, false);
    assert.equal(bad.fix, `install Node.js ${MIN_NODE_LABEL} or newer`);
    const good = byId(runDoctor({ cwd: repo, offline: true, probe: { ...orderProbe, nodeVersion: "22.6.0" } }), "node");
    assert.equal(good.ok, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }

  const stopped = [];
  const STOP = Symbol("stop");
  assert.throws(
    () => checkTools(
      { ok: () => {}, stop: (title, todo) => { stopped.push({ title, todo }); throw STOP; } },
      { atLeast, parseVersion, MIN_NODE, MIN_NODE_LABEL },
      { discoverableProviders: () => [], wanted: null, nodeVersion: "22.5.0" },
    ),
    (err) => err === STOP,
  );
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].title, "Node.js 22.5.0 is too old");
  assert.ok(stopped[0].todo.includes(`install Node.js ${MIN_NODE_LABEL} or newer`));

  const accepted = [];
  const DONE = Symbol("done");
  assert.throws(
    () => checkTools(
      { ok: (title) => { accepted.push(title); throw DONE; }, stop: (title, todo) => { throw new Error(`unexpected stop: ${title}: ${todo}`); } },
      { atLeast, parseVersion, MIN_NODE, MIN_NODE_LABEL },
      { discoverableProviders: () => [], wanted: null, nodeVersion: "22.6.0" },
    ),
    (err) => err === DONE,
  );
  assert.deepEqual(accepted, ["Node.js 22.6.0"]);
});

test("#2843 AC-3: coreContractGlobsCheck warns for a coreContracts or docPaths glob that matches no tracked file", async () => {
  const { coreContractGlobsCheck } = await import("../workflow/lib/doctor.mjs");
  const files = ["api/a.proto", "test/a.test.mjs", "docs/a.md"];
  const ok = coreContractGlobsCheck({ coreContracts: { paths: ["**/*.proto"], tests: ["test/**"] }, docPaths: ["docs/**"] }, files);
  assert.deepEqual([ok.id, ok.ok, ok.level], ["core-contracts.globs", true, "warn"]);
  const bad = coreContractGlobsCheck({ coreContracts: { paths: ["workflow/lib/x.mjs", "api/**"], tests: ["tests/**"] }, docPaths: ["manual/**"] }, files);
  assert.equal(bad.ok, false);
  assert.equal(bad.level, "warn");
  assert.match(bad.detail, /coreContracts\.paths `workflow\/lib\/x\.mjs`/);
  assert.match(bad.detail, /coreContracts\.tests `tests\/\*\*`/);
  assert.match(bad.detail, /docPaths `manual\/\*\*`/);
  assert.doesNotMatch(bad.detail, /`api\/\*\*`/);
  // An absent docPaths key (the kit default) is not checked; nothing to check or no file list gives no line.
  assert.equal(coreContractGlobsCheck({ docPaths: ["docs/**", "README*", "CONTRIBUTING*"] }, files, { docPathsSet: false }), null);
  assert.equal(coreContractGlobsCheck({}, files), null);
  assert.equal(coreContractGlobsCheck({ coreContracts: { paths: ["x/**"] } }, null), null);
});

test("#2843 AC-4: verificationCaptureCommandCheck warns for a missing ./ script or npm script and passes when they exist", async () => {
  const { verificationCaptureCommandCheck } = await import("../workflow/lib/doctor.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-capture-"));
  try {
    const entry = (name, command) => ({ name, browser: true, capture: { command, sources: ["x/**"], flags: [] } });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { shots: "node a.mjs" } }));
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(path.join(root, "scripts", "shots.sh"), "");
    const pass = verificationCaptureCommandCheck({ verification: [entry("a", "npm run shots"), entry("b", "./scripts/shots.sh")] }, root);
    assert.deepEqual([pass.id, pass.ok, pass.level], ["verification.captureCommand", true, "warn"]);
    const bad = verificationCaptureCommandCheck({ verification: [entry("a", "npm run nope"), entry("b", "./scripts/none.sh"), entry("c", "npm run shots")] }, root);
    assert.equal(bad.ok, false);
    assert.match(bad.detail, /a: capture command `npm run nope`/);
    assert.match(bad.detail, /b: capture command `\.\/scripts\/none\.sh`/);
    assert.doesNotMatch(bad.detail, /c:/);
    fs.rmSync(path.join(root, "package.json"));
    assert.equal(verificationCaptureCommandCheck({ verification: [entry("a", "npm run shots")] }, root).ok, false, "no package.json: the npm script does not resolve");
    assert.equal(verificationCaptureCommandCheck({ verification: [{ name: "n", command: "x" }] }, root), null, "no capture declared");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("#2843 AC-4: assetBranchCheck warns for an invalid branch name and passes a valid one", async () => {
  const { assetBranchCheck } = await import("../workflow/lib/doctor.mjs");
  assert.equal(assetBranchCheck({}), null);
  const ok = assetBranchCheck({ assetBranch: "ci/pr-assets" });
  assert.deepEqual([ok.id, ok.ok, ok.level], ["assetBranch", true, "warn"]);
  for (const bad of ["pr assets", "a..b", "x.lock", "/x", 7]) {
    const r = assetBranchCheck({ assetBranch: bad });
    assert.equal(r.ok, false, String(bad));
    assert.match(r.detail, /assetBranch/);
  }
});

test("#2843 AC-8: the repository's own coreContracts, docPaths and capture command raise no new warning", async () => {
  const { coreContractGlobsCheck, verificationCaptureCommandCheck } = await import("../workflow/lib/doctor.mjs");
  const YAML = (await import("yaml")).default;
  const config = YAML.parse(fs.readFileSync(path.join(PACKAGE_ROOT, ".github", "apm", "config.yml"), "utf8"));
  const files = spawnSync("git", ["ls-files", "-z"], { cwd: PACKAGE_ROOT, encoding: "utf8" }).stdout.split("\0").filter(Boolean);
  assert.equal(coreContractGlobsCheck(config, files).ok, true, coreContractGlobsCheck(config, files).detail);
  assert.equal(verificationCaptureCommandCheck(config, PACKAGE_ROOT).ok, true);
});

test("#2843 review: coreContractGlobsCheck matches each glob with the matcher that uses it", async () => {
  const { coreContractGlobsCheck } = await import("../workflow/lib/doctor.mjs");
  // A folder-style glob on a file name: the gate finds no file, so doctor must not report a match.
  const a = coreContractGlobsCheck({ coreContracts: { paths: ["api/schema.proto/**"] } }, ["api/schema.proto"]);
  assert.equal(a.ok, false);
  // The document check reads hidden folders under `**`, so docs/** matches docs/.vitepress/config.md.
  const b = coreContractGlobsCheck({ docPaths: ["docs/**"] }, ["docs/.vitepress/config.md"]);
  assert.equal(b.ok, true);
  // An explicit docPaths equal to the kit default is checked; an absent key is not.
  const defaults = { docPaths: ["docs/**", "README*", "CONTRIBUTING*"] };
  const set = coreContractGlobsCheck(defaults, ["README.md"], { docPathsSet: true });
  assert.equal(set.ok, false);
  assert.match(set.detail, /docPaths `docs\/\*\*`/);
  assert.match(set.detail, /docPaths `CONTRIBUTING\*`/);
  assert.equal(coreContractGlobsCheck(defaults, ["README.md"], { docPathsSet: false }), null);
});

test("#2843 review: runDoctor checks an explicit default-valued docPaths and skips an omitted one (the docPaths is not set signal)", () => {
  const run = (edit) => {
    const repo = orderRepo("apm-doctor-docpaths-");
    const file = path.join(repo, ".github", "apm", "config.yml");
    fs.writeFileSync(file, edit(fs.readFileSync(file, "utf8")));
    try {
      return runDoctor({ cwd: repo, offline: true, probe: { ...orderProbe, trackedFiles: () => ["README.md"] } });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  };
  // The template sets docPaths to the kit default values: explicit, so both unmatched globs warn.
  const set = byId(run((t) => t), "core-contracts.globs");
  assert.equal(set?.ok, false);
  assert.match(set.detail, /docPaths `docs\/\*\*`/);
  assert.match(set.detail, /docPaths `CONTRIBUTING\*`/);
  // Without the key the repository layer gives the `docPaths is not set` warning, and doctor checks no docPaths glob.
  const omitted = run((t) => t.replace(/^docPaths:\n(?: {2}- .*\n)+/m, ""));
  assert.match(byId(omitted, "config.warn")?.detail ?? "", /docPaths is not set;/);
  assert.equal(byId(omitted, "core-contracts.globs"), undefined);
});

test("#2843 review: runDoctor names an invalid assetBranch and warns for unmatched globs through the entry point", () => {
  const withConfig = (edit) => {
    const repo = orderRepo("apm-doctor-asset-");
    const file = path.join(repo, ".github", "apm", "config.yml");
    fs.writeFileSync(file, edit(fs.readFileSync(file, "utf8")));
    return repo;
  };
  const bad = withConfig((t) => t.replace(/^assetBranch:.*$/m, 'assetBranch: "pr assets"'));
  try {
    const r = runDoctor({ cwd: bad, offline: true, probe: orderProbe });
    assert.equal(byId(r, "config").ok, false);
    const named = byId(r, "assetBranch");
    assert.deepEqual([named?.ok, named?.level], [false, "warn"]);
  } finally {
    fs.rmSync(bad, { recursive: true, force: true });
  }
  const dead = withConfig((t) => `${t}\ncoreContracts:\n  paths:\n    - nothing/here/**\n`);
  try {
    const r = runDoctor({ cwd: dead, offline: true, probe: { ...orderProbe, trackedFiles: () => ["src/a.js"] } });
    const globs = byId(r, "core-contracts.globs");
    assert.equal(globs?.ok, false);
    assert.match(globs.detail, /coreContracts\.paths `nothing\/here\/\*\*`/);
  } finally {
    fs.rmSync(dead, { recursive: true, force: true });
  }
});
