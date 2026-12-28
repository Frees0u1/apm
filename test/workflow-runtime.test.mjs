import YAML from "yaml";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseConfig, resolveMaintainers } from "../workflow/lib/config.mjs";
import { atLeast, evaluateSkills, parseVersion, skillsDrift } from "../workflow/lib/doctor.mjs";
import { CLI_COMMANDS, lintAll, lintText } from "../workflow/lib/lint.mjs";
import { commentBody } from "../workflow/lib/engine/comment-body.mjs";
import { nativeStatusFor } from "../workflow/lib/ops.mjs";
import { marker } from "../workflow/lib/protocol.mjs";
import { expandCommand, resolveProvider } from "../workflow/lib/providers.mjs";
import { jobPath, renderCron, renderLaunchd, renderSystemd, unitName } from "../workflow/lib/schedule.mjs";
import * as skills from "../workflow/lib/skills.mjs";
import { formatSummary, isBuried, isUnanswered, needsUser, prSignal, summarize } from "../workflow/lib/status.mjs";

const template = fs.readFileSync(path.join(skills.PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
const config = parseConfig(template.replace("[octocat]", "[alice]")).config;
const opts = { maintainers: ["alice"], agents: ["claude", "codex"] };
const c = (at, body, login = "alice", extra = {}) => ({ at: `2026-12-01T00:00:${String(at).padStart(2, "0")}Z`, body, login, ...extra });

test("maintainers: @owner is the repository owner", () => {
  assert.deepEqual(resolveMaintainers(["@owner", "bob", "acme"], "acme/widgets"), ["acme", "bob"]);
});

test("providers: adapter table, config overrides, future providers by command only", () => {
  const claude = resolveProvider(config, "claude");
  assert.equal(claude.prefix, "[claude]");
  assert.equal(claude.tiers[claude.models.S], "sonnet");
  assert.equal(resolveProvider({ providers: { codex: { models: { S: "mini" } } } }, "codex").models.S, "mini");
  assert.deepEqual(resolveProvider({ providers: { other: { command: ["o", "{prompt}"] } } }, "other").command, ["o", "{prompt}"]);
  assert.throws(() => resolveProvider({ providers: {} }, "nobody"), /Unknown provider/);
});

test("expandCommand: fills placeholders and drops arguments that expand to nothing", () => {
  assert.deepEqual(expandCommand(["claude", "-p", "{prompt}", "--model={model}"], { prompt: "do it", model: "" }), ["claude", "-p", "do it"]);
  assert.deepEqual(expandCommand(["codex", "exec", "-C", "{cwd}", "--model={model}", "{prompt}"], { prompt: "x", model: "m", cwd: "/w" }), ["codex", "exec", "-C", "/w", "--model=m", "x"]);
  assert.deepEqual(expandCommand(["notify-send", "{title}", "{message}"], { title: "T", message: "a {b} c" }), ["notify-send", "T", "a {b} c"]);
});

test("expandCommand: the template's macOS notify example keeps title and message as data", () => {
  const settingsTemplate = fs.readFileSync(path.join(skills.PACKAGE_ROOT, "workflow", "templates", "settings.yml"), "utf8");
  const line = settingsTemplate.split("\n").find((l) => l.startsWith("# macOS: ["));
  assert.ok(line, "the settings template must keep a commented macOS notify example");
  const example = YAML.parse(line.replace(/^#\s*macOS:\s*/, ""));
  assert.ok(!example.some((a) => /do shell script|run script/.test(a)), "the script must not shell out");
  const evil = 'x" & (do shell script "touch /tmp/probe") & "';
  const out = expandCommand(example, { title: "APM needs you", message: evil });
  assert.deepEqual(out.slice(-2), ["APM needs you", evil]);
  assert.ok(!out.slice(0, -2).some((a) => a.includes(evil)));
  assert.deepEqual(expandCommand(example, { title: "T", message: "" }).slice(-1), ["T"]);
});

test("schedule: units carry an explicit PATH and absolute program", () => {
  const spec = { name: unitName("acme/widgets", "report"), program: ["/opt/node", "/opt/apm/bin/apm-flow.mjs", "report"], cwd: "/src/widgets", pathEnv: "/opt/bin:/usr/bin", intervalMinutes: 10, logFile: "/state/logs/report.log" };
  assert.equal(spec.name, "apm-flow.acme-widgets.report");
  const plist = renderLaunchd(spec);
  assert.match(plist, /<key>PATH<\/key>\s*<string>\/opt\/bin:\/usr\/bin<\/string>/);
  assert.match(plist, /<integer>600<\/integer>/);
  const { service, timer } = renderSystemd({ ...spec, cwd: "/src/my widgets" });
  assert.match(service, /^Environment=PATH=\/opt\/bin:\/usr\/bin$/m);
  assert.match(service, /^ExecStart=\/opt\/node \/opt\/apm\/bin\/apm-flow.mjs report$/m);
  assert.match(timer, /OnUnitActiveSec=10min/);
  assert.equal(renderCron(spec), "*/10 * * * * cd '/src/widgets' && PATH='/opt/bin:/usr/bin' '/opt/node' '/opt/apm/bin/apm-flow.mjs' 'report' >> '/state/logs/report.log' 2>&1");
  assert.equal(jobPath(["gh", "missing", "node"], (t) => ({ gh: "/opt/homebrew/bin/gh", node: "/opt/homebrew/bin/node" })[t] || ""), "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
});

test("skills: install binds the agent, stamps the version, translates agents per provider; uninstall only removes ours", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-skills-"));
  try {
    const claude = skills.install(config, "claude", "project", root);
    const work = fs.readFileSync(path.join(root, ".claude/skills/apm-work-issue/SKILL.md"), "utf8");
    assert.equal(skills.stampOf(work), skills.VERSION);
    assert.equal(skills.contractOf(work), skills.CONTRACT);
    assert.match(work, /means `\[claude\]`/);
    for (const ref of ["design", "ci-and-sync", "blocked"]) assert.ok(fs.existsSync(path.join(root, `.claude/skills/apm-work-issue/references/${ref}.md`)), `claude gets references/${ref}.md`);
    assert.ok(fs.existsSync(path.join(root, ".claude/agents/apm-verifier.md")));
    assert.equal(claude.length, skills.sourceSkills().length + 1);

    skills.install(config, "codex", "project", root);
    const toml = fs.readFileSync(path.join(root, ".codex/agents/apm-verifier.toml"), "utf8");
    assert.match(toml, /^name = "apm-verifier"$/m);
    assert.match(toml, /^developer_instructions = ".*\[codex\]/m);
    assert.equal(skills.stampOf(toml), skills.VERSION);
    assert.equal(skills.contractOf(toml), skills.CONTRACT);
    assert.ok(fs.existsSync(path.join(root, ".agents/skills/apm-supervisor/SKILL.md")));
    for (const ref of ["design", "ci-and-sync", "blocked"]) assert.ok(fs.existsSync(path.join(root, `.agents/skills/apm-work-issue/references/${ref}.md`)), `a .agents provider gets references/${ref}.md`);

    // CodeBuddy Code keeps the Markdown agent but drops the Claude model alias from its frontmatter.
    skills.install(config, "codebuddy", "project", root);
    const cb = fs.readFileSync(path.join(root, ".codebuddy/agents/apm-verifier.md"), "utf8");
    assert.match(cb, /means `\[codebuddy\]`/);
    assert.equal(skills.stampOf(cb), skills.VERSION);
    assert.doesNotMatch(cb, /^model:/m, "a codebuddy agent must not carry the Claude model alias");
    assert.match(fs.readFileSync(path.join(root, ".claude/agents/apm-verifier.md"), "utf8"), /^model: sonnet$/m, "claude keeps its model alias");

    // A provider without an agent format gets the agent as a skill with portable frontmatter only.
    const other = { ...config, providers: { other: { command: ["o"], skillsDir: { project: ".other/skills" } } } };
    skills.install(other, "other", "project", root);
    const asSkill = fs.readFileSync(path.join(root, ".other/skills/apm-verifier/SKILL.md"), "utf8");
    assert.doesNotMatch(asSkill, /^tools:/m);

    // Someone else's folder with the same name is left alone unless forced.
    fs.rmSync(path.join(root, ".claude/skills/apm-setup"), { recursive: true });
    fs.mkdirSync(path.join(root, ".claude/skills/apm-setup"));
    fs.writeFileSync(path.join(root, ".claude/skills/apm-setup/SKILL.md"), "---\nname: apm-setup\ndescription: mine\n---\n");
    assert.throws(() => skills.install(config, "claude", "project", root), /Not installed by apm-flow/);
    const removed = skills.uninstall(config, "claude", "project", root);
    assert.ok(!removed.some((r) => r.endsWith("apm-setup")));
    assert.ok(fs.existsSync(path.join(root, ".claude/skills/apm-setup/SKILL.md")));
    assert.ok(!fs.existsSync(path.join(root, ".claude/agents/apm-verifier.md")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("kit contract: changes with a skill text, a CLI command or the state version, and with nothing else", () => {
  const sources = [{ name: "skills/a/SKILL.md", text: "a\n" }, { name: "agents/v.md", text: "v\n" }];
  const manifest = { help: { caps: [], roles: ["implementer"] } };
  const base = skills.kitContract({ sources, manifest, stateVersion: 5 });
  assert.match(base, /^[0-9a-f]{12}$/);
  assert.equal(skills.kitContract({ sources: sources.map((f) => ({ ...f, text: f.text.replace(/\n/g, "\r\n") })), manifest, stateVersion: 5 }), base, "line endings are no change");
  assert.notEqual(skills.kitContract({ sources: [{ ...sources[0], text: "a2\n" }, sources[1]], manifest, stateVersion: 5 }), base);
  assert.notEqual(skills.kitContract({ sources, manifest: { ...manifest, merge: { caps: [], roles: [] } }, stateVersion: 5 }), base);
  assert.notEqual(skills.kitContract({ sources, manifest: { helper: manifest.help }, stateVersion: 5 }), base, "a renamed command is a change");
  assert.notEqual(skills.kitContract({ sources, manifest, stateVersion: 6 }), base);
  // This build's contract covers its shipped skills and agents, and nothing outside them (a board file, say).
  assert.equal(skills.CONTRACT, skills.kitContract());
  // Dotfiles (left out by npm pack) are not hashed, so a checkout and its packed build agree; nested files are.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-kit-"));
  try {
    fs.mkdirSync(path.join(root, "skills", "a", "references"), { recursive: true });
    fs.mkdirSync(path.join(root, "agents"));
    fs.writeFileSync(path.join(root, "skills", "a", "SKILL.md"), "a");
    fs.writeFileSync(path.join(root, "skills", "a", "references", "r.md"), "r");
    fs.writeFileSync(path.join(root, "agents", "v.md"), "v");
    const clean = skills.kitSources(root).map((f) => f.name);
    fs.writeFileSync(path.join(root, "skills", "a", ".DS_Store"), "x");
    fs.mkdirSync(path.join(root, "skills", ".cache"));
    fs.writeFileSync(path.join(root, "skills", ".cache", "y.md"), "y");
    assert.deepEqual(skills.kitSources(root).map((f) => f.name), clean);
    assert.deepEqual(clean, ["agents/v.md", "skills/a/SKILL.md", "skills/a/references/r.md"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("skills: muse installs at user scope into its own directory and never overwrites Codex's copy", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-skills-home-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-skills-root-"));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, ".config");
    skills.install(config, "muse", "user", root);
    const museFile = path.join(home, ".config", "muse", "skills", "apm-supervisor", "SKILL.md");
    assert.match(fs.readFileSync(museFile, "utf8"), /means `\[muse\]`/);
    assert.ok(!fs.existsSync(path.join(home, ".agents", "skills", "apm-supervisor")), "muse writes nothing into Codex's user directory");
    skills.install(config, "codex", "user", root);
    const codexFile = path.join(home, ".agents", "skills", "apm-supervisor", "SKILL.md");
    const codexText = fs.readFileSync(codexFile, "utf8");
    assert.match(codexText, /means `\[codex\]`/);
    skills.install(config, "muse", "user", root, { force: true });
    assert.equal(fs.readFileSync(codexFile, "utf8"), codexText, "reinstalling muse leaves Codex's copy byte for byte");
    // An agent sandbox may deny reads of the skills directory (Muse denies its own): installed() reports
    // unreadable, never absent, so doctor can warn instead of failing the run's gate.
    const museDir = path.join(home, ".config", "muse", "skills");
    fs.chmodSync(museDir, 0o000);
    try {
      const units = skills.installed(config, "muse", "user", root);
      assert.ok(units.length > 0);
      assert.ok(units.every((u) => u.version === null && u.unreadable === true));
    } finally {
      fs.chmodSync(museDir, 0o755);
    }
    assert.ok(skills.installed(config, "muse", "user", root).every((u) => u.version === skills.VERSION));
  } finally {
    if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
    if (saved.XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.XDG_CONFIG_HOME;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("skills: shared-directory coexistence (both orders, updates, uninstall, custom adapters, legacy conflict repair)", () => {
  // 1. Both install orders at project scope (.agents/skills shared by codex and muse), plus repeated updates.
  for (const order of [["codex", "muse"], ["muse", "codex"]]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-shared-"));
    try {
      skills.install(config, order[0], "project", root);
      skills.install(config, order[1], "project", root);

      const sharedFile = path.join(root, ".agents/skills/apm-work-issue/SKILL.md");
      const text = fs.readFileSync(sharedFile, "utf8");
      assert.deepEqual(skills.ownersOf(text), ["codex", "muse"]);
      assert.match(text, /shared by codex, muse/);
      assert.doesNotMatch(text, /Every `\[<agent>\]` in this text means/);
      assert.equal(skills.splitFrontmatter(text).data.metadata.providers, "codex,muse");

      // Repeated updates never flip a shared unit back to a single provider.
      skills.install(config, "codex", "project", root);
      assert.deepEqual(skills.ownersOf(fs.readFileSync(sharedFile, "utf8")), ["codex", "muse"]);
      skills.install(config, "muse", "project", root);
      assert.deepEqual(skills.ownersOf(fs.readFileSync(sharedFile, "utf8")), ["codex", "muse"]);

      // Both providers pass installed() without conflicts.
      assert.ok(skills.installed(config, "codex", "project", root).every((u) => u.version === skills.VERSION && !u.conflict));
      assert.ok(skills.installed(config, "muse", "project", root).every((u) => u.version === skills.VERSION && !u.conflict));

      // Unrelated user file in the shared skills directory is never touched.
      const userSkill = path.join(root, ".agents/skills/my-custom/SKILL.md");
      fs.mkdirSync(path.dirname(userSkill), { recursive: true });
      fs.writeFileSync(userSkill, "---\nname: my-custom\ndescription: user\n---\n");

      // Uninstall muse: shared units downgrade to codex only; muse's apm-verifier skill is removed;
      // codex's TOML verifier and unrelated user files survive.
      const res = skills.uninstallDetailed(config, "muse", "project", root);
      assert.ok(res.updated.some((p) => p.endsWith("apm-work-issue/SKILL.md")));
      assert.ok(res.removed.some((p) => p.endsWith("apm-verifier")));
      assert.ok(fs.existsSync(sharedFile));
      assert.deepEqual(skills.ownersOf(fs.readFileSync(sharedFile, "utf8")), ["codex"]);
      assert.match(fs.readFileSync(sharedFile, "utf8"), /means `\[codex\]`/);
      assert.ok(fs.existsSync(path.join(root, ".codex/agents/apm-verifier.toml")));
      assert.ok(!fs.existsSync(path.join(root, ".agents/skills/apm-verifier/SKILL.md")));
      assert.ok(fs.existsSync(userSkill));

      // Uninstalling muse a second time leaves codex-only units untouched.
      const second = skills.uninstallDetailed(config, "muse", "project", root);
      assert.deepEqual(second, { removed: [], updated: [] });
      assert.ok(fs.existsSync(sharedFile));
      assert.ok(fs.existsSync(path.join(root, ".codex/agents/apm-verifier.toml")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // 2. Custom adapters sharing the same skillsDir at user and project scope.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-custom-home-"));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-custom-root-"));
  const savedHome = process.env.HOME;
  try {
    process.env.HOME = home;
    const customConfig = {
      ...config,
      providers: {
        alpha: { command: ["alpha"], skillsDir: { user: "~/.shared-custom/skills", project: ".shared-custom/skills" } },
        beta: { command: ["beta"], skillsDir: { user: "~/.shared-custom/skills", project: ".shared-custom/skills" } },
      },
    };
    skills.install(customConfig, "alpha", "user", root);
    skills.install(customConfig, "beta", "user", root);
    const uFile = path.join(home, ".shared-custom/skills/apm-work-issue/SKILL.md");
    assert.deepEqual(skills.ownersOf(fs.readFileSync(uFile, "utf8")), ["alpha", "beta"]);
    skills.uninstall(customConfig, "alpha", "user", root);
    assert.deepEqual(skills.ownersOf(fs.readFileSync(uFile, "utf8")), ["beta"]);
    assert.match(fs.readFileSync(uFile, "utf8"), /means `\[beta\]`/);

    // 3. Legacy same-version conflict: muse copy sitting in ~/.agents/skills (codex's user dir).
    skills.install(config, "codex", "user", root);
    const codexWork = path.join(home, ".agents/skills/apm-work-issue/SKILL.md");
    const legacyMuseText = fs.readFileSync(codexWork, "utf8")
      .replace(/^ {2}providers:.*\n/m, "")
      .replace(/for codex\. Every `\[<agent>\]` in this text means `\[codex\]`\./, "for muse. Every `[<agent>]` in this text means `[muse]`.");
    fs.writeFileSync(codexWork, legacyMuseText);
    const codexUnits = skills.installed(config, "codex", "user", root);
    const conflicted = codexUnits.find((u) => u.entry === codexWork);
    assert.equal(conflicted.version, skills.VERSION);
    assert.deepEqual(conflicted.providers, ["muse"]);
    assert.equal(conflicted.conflict, true);

    const check = evaluateSkills("codex", [{ scope: "user", units: codexUnits }, { scope: "project", units: [] }], skills.VERSION, true);
    assert.equal(check.ok, false);
    assert.match(check.detail, /bound to muse, not codex/);
    assert.equal(check.fix, "apm-flow skills update --provider codex --scope user");

    // Repair via install/update drops stale user-scope muse owner (muse no longer maps to ~/.agents/skills)
    // and cleanly reclaims the unit for codex.
    skills.install(config, "codex", "user", root);
    assert.deepEqual(skills.ownersOf(fs.readFileSync(codexWork, "utf8")), ["codex"]);
    assert.match(fs.readFileSync(codexWork, "utf8"), /means `\[codex\]`/);
    assert.ok(skills.installed(config, "codex", "user", root).every((u) => !u.conflict));
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("doctor: versions and skill drift evaluation", () => {
  assert.deepEqual(parseVersion("gh version 2.69.0 (2025-03-19)"), [2, 69, 0]);
  assert.ok(atLeast([2, 69, 0], [2, 48, 0]) && !atLeast([2, 47, 9], [2, 48, 0]) && atLeast([22, 0, 0], [22, 0, 0]));
  const u = (version) => ({ entry: "x", version });
  const ok = evaluateSkills("claude", [{ scope: "user", units: [u("0.2.0"), u("0.2.0")] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", true);
  assert.ok(ok.ok);
  const drift = evaluateSkills("claude", [{ scope: "user", units: [u("0.1.0"), u("0.1.0")] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", true);
  // Skills of an older build of the same major version still work: a warning that names the fix, not an error.
  assert.ok(!drift.ok && drift.level === "warn" && drift.fix === "apm-flow skills update --provider claude --scope user");
  // Newer skills, another major version and a version that does not parse fail closed.
  for (const v of ["0.3.0", "1.0.0", "garbage"]) {
    const closed = evaluateSkills("claude", [{ scope: "user", units: [u(v), u(v)] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", true);
    assert.deepEqual([closed.ok, closed.level, closed.fix], [false, "error", "apm-flow skills update --provider claude --scope user"], v);
  }
  const quiet = { until: "2026-12-21T14:00:00.000Z", reason: "upgrade" };
  const driftQuiet = evaluateSkills("claude", [{ scope: "user", units: [u("0.3.0"), u("0.3.0")] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", true, null, null, quiet);
  assert.equal(driftQuiet.ok, false);
  assert.equal(driftQuiet.level, "error");
  assert.match(driftQuiet.detail, /^hot update in progress \(engine quiesced until 2026-12-21T14:00:00\.000Z: upgrade\); 2 installed unit\(s\) built for 0\.3\.0, CLI is 0\.2\.0$/);
  assert.match(driftQuiet.fix, /wait for the hot update to finish/);
  assert.match(driftQuiet.fix, /apm-flow doctor --offline/);
  // Same base, different builds (a git checkout CLI at 0.2.0 and a CI tarball CLI at 0.2.0-ci.NNN): no drift either way.
  const ciStamp = evaluateSkills("claude", [{ scope: "user", units: [u("0.2.0-ci.5.gabcdef1"), u("0.2.0-ci.5.gabcdef1")] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", true);
  assert.ok(ciStamp.ok);
  const plainStamp = evaluateSkills("claude", [{ scope: "user", units: [u("0.2.0"), u("0.2.0")] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0-ci.5.gabcdef1", true);
  assert.ok(plainStamp.ok);
  const otherBase = evaluateSkills("claude", [{ scope: "user", units: [u("0.1.0-ci.5.gabcdef1")] }, { scope: "project", units: [u(null)] }], "0.2.0-ci.6.g1234567", true);
  assert.ok(!otherBase.ok);
  assert.equal(evaluateSkills("codex", [{ scope: "user", units: [u(null)] }, { scope: "project", units: [u(null)] }], "0.2.0", false), null);
  const missing = evaluateSkills("claude", [{ scope: "user", units: [u(null)] }, { scope: "project", units: [u(null)] }], "0.2.0", true);
  assert.match(missing.fix, /skills install --provider claude/);
  const partial = evaluateSkills("codex", [{ scope: "user", units: [u("0.2.0"), u(null)] }, { scope: "project", units: [u(null), u(null)] }], "0.2.0", false);
  assert.equal(partial.detail, "partly installed");
  // A scope the session cannot read (an agent sandbox denying its own skills directory) warns instead of failing:
  // unknown, never absent, so the run is judged on what it can do.
  const blocked = evaluateSkills("muse", [{ scope: "user", units: [{ entry: "x", version: null, unreadable: true }] }, { scope: "project", units: [u(null)] }], "0.2.0", true);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.level, "warn");
  assert.match(blocked.fix, /outside the sandbox/);
  // Same-version binding conflict fails required provider with an actionable update command,
  // while an unconfigured optional provider sharing the same directory is ignored when it owns no units.
  const conflict = evaluateSkills("codex", [{ scope: "project", units: [{ entry: "x", version: "0.2.0", providers: ["muse"], conflict: true }] }], "0.2.0", true);
  assert.equal(conflict.ok, false);
  assert.match(conflict.detail, /bound to muse, not codex/);
  assert.equal(conflict.fix, "apm-flow skills update --provider codex --scope project");
  assert.equal(evaluateSkills("muse", [{ scope: "project", units: [{ entry: "x", version: "0.2.0", providers: ["codex"], conflict: true }] }], "0.2.0", false), null);

  // skillsDrift: synchronous, subprocess-free drift detection across providers, ignoring missing/unreadable optional units.
  const driftCfg = { root: "/tmp/repo", dispatch: { provider: "claude", providers: ["claude"], roles: {} }, providers: {} };
  const byProvider = {
    claude: { user: [u("0.1.0"), u("0.1.0")], project: [u(null)] },
    codex: { user: [u("0.2.0")], project: [u(null)] },
    muse: { user: [{ entry: "x", version: null, unreadable: true }], project: [u(null)] },
  };
  const found = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0",
    installedFn: (_cfg, name, scope) => {
      if (name === "opencode") throw new Error("no skillsDir");
      return byProvider[name]?.[scope] ?? [u(null)];
    },
  });
  assert.equal(found.length, 1);
  assert.equal(found[0].provider, "claude");
  assert.equal(found[0].scope, "user");
  assert.equal(found[0].count, 2);
  assert.equal(found[0].installed, "0.1.0");
  assert.equal(found[0].cli, "0.2.0");
  assert.match(found[0].detail, /claude.*0\.1\.0.*0\.2\.0/);
  // Older skills of the same major version are not blocking (admission goes on); newer, another major version and unparseable ones block.
  assert.equal(found[0].blocking, false);
  for (const v of ["0.3.0", "1.0.0", "garbage"]) {
    const blocking = skillsDrift(driftCfg, "/tmp/repo", { version: "0.2.0", installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [u(v)] : [u(null)]) });
    assert.deepEqual(blocking.map((d) => d.blocking), [true], v);
  }
  // A matching kit contract does not excuse a newer, another-major or unparseable stamp, in both checks.
  const withC1 = (v) => ({ ...u(v), contract: "c1" });
  for (const v of ["1.0.0", "0.3.0", "0.2.0-"]) {
    const entries = skillsDrift(driftCfg, "/tmp/repo", { version: "0.2.0", contract: "c1", installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [withC1(v)] : [u(null)]) });
    assert.deepEqual(entries.map((d) => d.blocking), [true], v);
    const check = evaluateSkills("claude", [{ scope: "user", units: [withC1(v)] }, { scope: "project", units: [u(null)] }], "0.2.0", true, null, "c1");
    assert.deepEqual([check.ok, check.level], [false, "error"], v);
  }
  // Older skills in one scope and newer ones in the other: one entry for each, and each fix names its own scope.
  const split = skillsDrift(driftCfg, "/tmp/repo", { version: "0.2.0", installedFn: (_cfg, name, scope) => (name === "claude" ? (scope === "user" ? [u("0.1.0")] : [u("0.3.0")]) : [u(null)]) });
  assert.deepEqual(split.map((d) => [d.scope, d.blocking, d.installed]), [["user", false, "0.1.0"], ["project", true, "0.3.0"]]);
  assert.match(split[1].detail, /--scope project/);
  assert.match(split[0].detail, /--scope user/);
  const synced = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [u("0.2.0")] : [u(null)]),
  });
  assert.deepEqual(synced, []);
  // The admit gate's view: a checkout engine (0.2.0) accepts CI-stamped units, and a CI CLI accepts plain stamps.
  const ciSynced = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [u("0.2.0-ci.5.gabcdef1")] : [u(null)]),
  });
  assert.deepEqual(ciSynced, []);
  const plainSynced = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0-ci.5.gabcdef1",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [u("0.2.0")] : [u(null)]),
  });
  assert.deepEqual(plainSynced, []);
  const baseDrift = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0-ci.5.gabcdef1",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [u("0.1.0-ci.4.g1111111")] : [u(null)]),
  });
  assert.equal(baseDrift.length, 1);
  // The engine at another commit than the CLI's stamps is drift even at one base, and the detail names the fix.
  const commitDrift = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0",
    commit: "8d3b3e3",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [u("0.2.0-ci.5.gabcdef1")] : [u(null)]),
  });
  assert.equal(commitDrift.length, 1);
  assert.match(commitDrift[0].detail, /fix: apm-flow skills update --provider claude --scope user, run with the apm-flow the engine uses/);
  const sameCommit = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0",
    commit: "abcdef1",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [u("0.2.0-ci.5.gabcdef1")] : [u(null)]),
  });
  assert.deepEqual(sameCommit, []);
  const cliCommit = evaluateSkills("claude", [{ scope: "user", units: [u("0.2.0-ci.5.gabcdef1")] }, { scope: "project", units: [u(null)] }], "0.2.0", true, "1111111");
  assert.ok(!cliCommit.ok);
  // units stamped with the engine's kit contract are no drift at another commit; another contract is.
  const k = (version, contract) => ({ ...u(version), contract });
  const sameContract = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0",
    commit: "8d3b3e3",
    contract: "c1",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [k("0.2.0-ci.5.gabcdef1", "c1")] : [u(null)]),
  });
  assert.deepEqual(sameContract, []);
  const otherContract = skillsDrift(driftCfg, "/tmp/repo", {
    version: "0.2.0",
    commit: "abcdef1",
    contract: "c2",
    installedFn: (_cfg, name, scope) => (name === "claude" && scope === "user" ? [k("0.2.0-ci.5.gabcdef1", "c1")] : [u(null)]),
  });
  assert.equal(otherContract.length, 1);
  assert.ok(evaluateSkills("claude", [{ scope: "user", units: [k("0.2.0-ci.5.gabcdef1", "c1")] }, { scope: "project", units: [u(null)] }], "0.2.0", true, "1111111", "c1").ok);
  assert.ok(!evaluateSkills("claude", [{ scope: "user", units: [k("0.2.0-ci.5.gabcdef1", "c1")] }, { scope: "project", units: [u(null)] }], "0.2.0", true, "abcdef1", "c2").ok);
});

test("status: design accepted, buried replies, unanswered comments", () => {
  const items = [c(1, `${marker("design-review")}\ndraft`)];
  assert.equal(prSignal(items, { isDraft: true, author: "agent" }, opts), null);
  assert.equal(prSignal(items, { isDraft: false, author: "agent" }, opts).action, "design-ok");
  // The comments the publisher produces: design accepted, then a later awaiting-approval report ends design-ok.
  const draft = { v: 1, run: "r1", role: "implementer", issue: 1, pr: 2, status: "design-review", next: "maintainer", needs: null, summary: "d" };
  const handed = { ...draft, status: "awaiting-approval", next: "verify" };
  const published = (r) => c(r === draft ? 1 : 2, commentBody("Details.", r), "agent", { bot: true });
  assert.equal(prSignal([published(draft)], { isDraft: false, author: "agent" }, opts).action, "design-ok");
  assert.equal(prSignal([published(draft), published(handed)], { isDraft: false, author: "agent" }, opts), null);
  assert.ok(isBuried([c(1, "here is the answer"), c(2, `${marker("needs-user")}\nwaiting`)], opts));
  assert.ok(!isBuried([c(1, `${marker("needs-user")}\nwaiting`), c(2, "answer")], opts));
  assert.ok(isUnanswered([c(1, `${marker("done")}\ndone`), c(2, "no posters at all, check again")], opts));
  assert.ok(!isUnanswered([c(1, "question"), c(2, `${marker("note")}\nanswer`)], opts));
});

const scanOf = (over = {}) => ({ prs: [], blocked: [], ready: [], waiting: [], unanswered: [], ...over });

test("a PR still labeled Working (CI gate running) is not awaiting the maintainer's review", () => {
  const sum = summarize(scanOf({ prs: [{ number: 30, issue: 3, signal: null, working: true }, { number: 31, issue: 4, signal: null, verdict: "pass", ci: "green" }, { number: 32, issue: 5, signal: { action: "revise", at: "t" }, working: true }] }));
  assert.deepEqual(sum.awaitingReview.map((p) => p.number), [31]);
  // A maintainer signal on it still counts.
  assert.deepEqual(sum.toAct.map((a) => a.number), [32]);
});

test("status: an issue that waits on an open decision is listed under it, not as revise, Blocked or Unanswered (#573)", () => {
  const blocked = [{ number: 12, title: "t", signal: { action: "revise", at: "t" }, reply: null, buried: true }, { number: 13, title: "u", signal: null, reply: null, buried: false }];
  const s = scanOf({ blocked, unanswered: [{ number: 12, title: "t", at: "2026-01-01T00:00:00Z" }, { number: 14, title: "v", at: "2026-01-01T00:00:00Z" }] });
  const before = summarize(s);
  assert.deepEqual(before.toAct.map((a) => a.number), [12]);
  assert.deepEqual(before.blocked.map((b) => b.number), [13]);
  assert.ok(needsUser(before));
  const ask = { id: "d-7", kind: "ask", question: "Rename or\nkeep an alias?", maintainerOnly: true, ref: { issue: 12, pr: null }, context: { role: "implementer" } };
  const sum = summarize(s, { decisions: [ask] });
  assert.deepEqual(sum.toAct, []);
  assert.deepEqual(sum.blocked.map((b) => b.number), [13]);
  assert.deepEqual(sum.unanswered.map((u) => u.number), [14]);
  assert.deepEqual(sum.decisions, [{ id: "d-7", kind: "ask", issue: 12, pr: null, question: "Rename or\nkeep an alias?", role: "implementer", maintainerOnly: true }]);
  // One line, right after To act (the notification preview takes the first lines).
  assert.deepEqual(formatSummary(sum).split("\n").slice(0, 2).map((l) => l.split(" ")[0]), ["To", "Decisions"]);
  assert.match(formatSummary(sum), /Decisions {4}issue #12 d-7 \(ask, implementer\): Rename or keep an alias\?/);
  // Only a maintainer-only decision waits: needsUser is true for it alone; a stalled card (the supervisor's) is not.
  const only = summarize(scanOf({ blocked: [blocked[0]] }), { decisions: [ask] });
  assert.ok(needsUser(only));
  assert.ok(!needsUser(summarize(scanOf(), { decisions: [{ ...ask, kind: "stalled", maintainerOnly: false }] })));
  assert.deepEqual(summarize(s).decisions, []);
  assert.doesNotMatch(formatSummary(summarize(s)), /Decisions/);
});

test("Your review follows the merge queue: only entries waiting on the maintainer; no entry or no record keeps the old rule", () => {
  const prs = [30, 31, 32, 33, 34, 35, 36].map((n) => ({ number: n, issue: n - 20, signal: null, headSha: "h", verdict: "pass", ci: "green" }));
  // v2: the PRs outside the queue are in `holds`; a queued one (34's stage next) is read too and waits on nobody.
  const queue = { prs: [{ pr: 34, head: "h", stage: "next", needsYou: false }], holds: [
    { pr: 30, head: "h", stage: "awaiting-approval", needsYou: false },
    { pr: 31, head: "h", stage: "waiting", needsYou: false },
    { pr: 32, head: "h", stage: "stale-approval", needsYou: false },
    { pr: 33, head: "h", stage: "waiting", needsYou: true },
    { pr: 35, head: "old", stage: "waiting", needsYou: false },
    { pr: 36, head: "h", stage: "unknown", needsYou: false },
  ] };
  // 35: the entry is for an older head; 36: unknown judged nothing; both fall back to the earlier rule.
  assert.deepEqual(summarize(scanOf({ prs }), { queue }).awaitingReview.map((p) => p.number), [30, 32, 33, 35, 36]);
  assert.deepEqual(summarize(scanOf({ prs })).awaitingReview.map((p) => p.number), [30, 31, 32, 33, 34, 35, 36]);
});

test("Your review with no usable entry: only a PR that really waits on the maintainer", () => {
  const ok = { verdict: "pass", ci: "green", conflicting: false, isDraft: false };
  const prs = [
    [40, ok], [41, { ...ok, ci: "red" }], [42, { ...ok, ci: "pending" }], [43, { ...ok, conflicting: true }], [44, { ...ok, verdict: null }],
    [45, { ...ok, verdict: "fail" }], [46, { ...ok, verdict: "needs-user", ci: "red" }], [47, { ...ok, approved: true }],
    [48, { isDraft: true, phase: "design-review" }], [50, { ...ok, approved: false, reviewDecision: "APPROVED" }], [49, { isDraft: true, phase: "awaiting-approval", verdict: "pass", ci: "green" }],
  ].map(([n, o]) => ({ number: n, issue: n - 20, signal: null, headSha: "h", ...o }));
  assert.deepEqual(summarize(scanOf({ prs })).awaitingReview.map((p) => p.number), [40, 46, 48, 50]);
});

test("native Status from labels and agent PRs", () => {
  assert.equal(nativeStatusFor(["Triage"], []), "Backlog");
  assert.equal(nativeStatusFor(["Ready"], []), "Todo");
  assert.equal(nativeStatusFor(["Blocked"], ["MERGED"]), "In progress");
  assert.equal(nativeStatusFor(["PendingReview"], ["MERGED"]), "In review");
  assert.equal(nativeStatusFor(["PendingReview"], ["MERGED", "OPEN"]), "In progress");
  assert.equal(nativeStatusFor([], []), null);
});

test("lint: apm-work-issue never sets Blocked itself (the engine owns the label)", () => {
  const skill = (body) => lintText(`---\nname: apm-work-issue\ndescription: Does a thing. Use when asked.\n---\n${body}\n`, { kind: "skill", dirName: "apm-work-issue", commands: CLI_COMMANDS });
  assert.match(skill("Then run `apm-flow issue-state <n> Blocked`.").join("\n"), /sets Blocked itself/);
  assert.deepEqual(skill("Run `apm-flow issue-state <n> Working`. Hand back `needs-user`."), []);
  const other = lintText("---\nname: x\ndescription: Does a thing. Use when asked.\n---\nRun `apm-flow issue-state <n> Blocked`.\n", { kind: "skill", dirName: "x", commands: CLI_COMMANDS });
  assert.deepEqual(other, [], "only apm-work-issue is held to it");
});

test("lint: format rules, links and command references", () => {
  const ok = "---\nname: my-skill\ndescription: Does a thing. Use when asked.\n---\nRun `apm-flow doctor`. See [ref](references/a.md).\n";
  assert.deepEqual(lintText(ok, { kind: "skill", dirName: "my-skill", commands: CLI_COMMANDS }), []);
  const bad = "---\nname: My_Skill\ndescription: ''\nmodel: opus\nmetadata: {version: '1'}\n---\nRun `apm-flow upgrade`. [x](missing.md)\n";
  const p = lintText(bad, { kind: "skill", dirName: "other", exists: () => false, commands: CLI_COMMANDS }).join("\n");
  for (const want of ["name:", "folder name", "description", "portable set: model", "stamped at install", "broken link: missing.md", "unknown command: apm-flow upgrade"]) assert.ok(p.includes(want), want);
  assert.deepEqual(lintText("no frontmatter", { kind: "skill", dirName: "x" }), ["frontmatter must start on line 1 with ---"]);
  const withBody = (body, kind = "skill") => lintText(`---\nname: x\ndescription: Does a thing. Use when asked.\n---\n${body}\n`, { kind, dirName: "x", commands: CLI_COMMANDS });
  assert.match(withBody("Run `npm run screenshots`.").join("\n"), /APM-repository command: npm run screenshots/);
  assert.match(withBody("Look in `client/app.js`.", "agent").join("\n"), /APM-repository path: client\/app\.js/);
  assert.match(withBody("client/ is the UI").join("\n"), /APM-repository path/);
  assert.deepEqual(withBody("See https://github.com/user-attachments/x and apm-client/ and `npm ci`."), []);
  assert.deepEqual(lintAll(skills.SKILLS_SRC, skills.AGENTS_SRC, CLI_COMMANDS), []);
});
