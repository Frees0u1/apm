import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, docSkillFor, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { clearResolvedConfig, resolveConfig } from "../workflow/lib/config/resolve.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { configChecks, designSkillsCheck, docSkillsCheck, selfReviewSkillCheck } from "../workflow/lib/doctor.mjs";
import { checkIssues, planSync } from "../workflow/lib/labels.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const repoConfig = fs.readFileSync(path.join(KIT_ROOT, "..", ".github", "apm", "config.yml"), "utf8");

test("config: the template and this repository's own config are valid", () => {
  for (const text of [template, repoConfig]) assert.deepEqual(parseConfig(text).errors, []);
  const { config } = parseConfig(template);
  assert.equal(config.dispatch.capacity.implementer, 5);
  assert.equal(config.dispatch.maxImplementers, undefined);
  assert.equal(config.quota.enabled, false);
  assert.deepEqual(config.schedule.jobs, []);
});

test("config: every problem is listed, including protocol states and unquoted colors", () => {
  const { errors } = parseConfig("maintainers: []\nidentity: robot\ndependsPattern: '#'\nschedule: {jobs: [nightly]}\nlabels:\n  - {name: Backlog, group: state, color: 000000}\n  - {name: backlog, group: kind, color: 'zzz'}\n");
  const text = errors.join("\n");
  for (const want of ["maintainers", "identity", "dependsPattern", "schedule.jobs", "quoted six-digit", "duplicate name", "group must be", "Ready, Working"]) assert.match(text, new RegExp(want));
  assert.match(parseConfig("[1, 2]").errors[0], /mapping/);
  assert.match(parseConfig("a: [").errors[0], /YAML/);
});

test("config: an unknown dispatch provider needs a command", () => {
  // The template holds no dispatch.provider and no providers: this test adds them itself.
  const base = template.replace("dispatch:\n", "dispatch:\n  provider: future-agent\n");
  assert.match(parseConfig(base).errors.join(), /providers.future-agent.command/);
  assert.deepEqual(parseConfig(`${base}providers: {future-agent: {command: [fa, run, "{prompt}"]}}\n`).errors, []);
});

const catalog = [
  { name: "Backlog", group: "state", color: "cfd3d7", description: "Recorded" },
  { name: "Priority:P1", group: "priority", color: "D93F0B", description: "Pain", aliases: ["P1"] },
  { name: "Area:Board", group: "area", color: "5319E7", description: "" },
];

test("labels sync: create, update, rename through aliases, keep or prune unknown", () => {
  const live = [
    { name: "backlog", color: "CFD3D7", description: "Recorded" },
    { name: "P1", color: "ffffff", description: "" },
    { name: "wontfix", color: "eeeeee", description: "" },
    { name: "question", color: "eeeeee", description: "" },
  ];
  const usage = new Map([["question", 2]]);
  const { steps, warnings } = planSync(live, catalog, { prune: true, usage });
  assert.deepEqual(steps.map((s) => `${s.op}:${s.from || ""}>${s.name}`), ["update:backlog>Backlog", "rename:P1>Priority:P1", "create:>Area:Board", "delete:>wontfix"]);
  assert.match(warnings.join(), /question.*on 2 issue/);
  assert.deepEqual(planSync([...live.slice(0, 1), { name: "Priority:P1", color: "d93f0b", description: "Pain" }, { name: "Area:Board", color: "5319E7" }].map((l) => ({ ...l, name: l.name === "backlog" ? "Backlog" : l.name })), catalog).steps, []);
});

test("labels check: states, exclusivity, types, Blocked needs a blocker comment", () => {
  const config = {
    issueTypes: ["Bug", "Task"],
    labels: [
      ...["Backlog", "Ready", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state" })),
      { name: "Priority:P1", group: "priority" },
      { name: "Priority:P2", group: "priority" },
    ],
  };
  const issues = [
    { number: 1, state: "open", labels: ["Backlog"], type: "Bug" },
    { number: 2, state: "open", labels: [], type: "Bug" },
    { number: 3, state: "open", labels: ["Backlog", "Working"], type: "Task" },
    { number: 4, state: "closed", labels: ["Backlog"], type: "Task" },
    { number: 5, state: "open", labels: ["Backlog", "Priority:P1", "Priority:P2", "bug"], type: null },
    { number: 6, state: "open", labels: ["Blocked"], type: "Task", comments: [{ body: "just a reply" }] },
    { number: 7, state: "open", labels: ["Blocked"], type: "Task", comments: [{ body: "<!-- apm:needs-user -->\n**Reason**" }] },
    { number: 8, state: "open", pr: true, labels: ["Working", "PendingReview"] },
    { number: 9, state: "open", pr: true, labels: [] },
  ];
  const p = checkIssues(issues, config).join("\n");
  assert.doesNotMatch(p, /issue #1:|issue #7:|PR #9/);
  for (const want of ["issue #2: needs exactly one state", "issue #3: needs exactly one state", "issue #4: closed but still has state", "issue #5: more than one priority", "issue #5: issue type missing", "issue #6: Blocked without a blocker comment", "PR #8: more than one state"]) assert.ok(p.includes(want), want);
  assert.deepEqual(checkIssues([{ number: 1, state: "open", labels: ["Backlog"], type: null }], { ...config, issueTypes: [] }), []);
});

test("labels check: reports an open PR still Blocked while its linked issue is not", () => {
  const config = {
    issueTypes: [],
    labels: ["Ready", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state" })),
  };
  const issues = [
    { number: 10, state: "open", labels: ["Ready"], type: null },
    { number: 11, state: "open", pr: true, issue: 10, labels: ["Blocked"] },
    { number: 12, state: "closed", labels: [], type: null },
    { number: 13, state: "open", pr: true, issue: 12, labels: ["Blocked"] },
    { number: 14, state: "open", labels: ["Blocked"], type: null, comments: [{ body: "<!-- apm:blocked -->\n**Reason**" }] },
    { number: 15, state: "open", pr: true, issue: 14, labels: ["Blocked"] },
    { number: 16, state: "open", pr: true, issue: 10, labels: ["Working"] },
    { number: 17, state: "open", pr: true, issue: null, labels: ["Blocked"] },
  ];
  const problems = checkIssues(issues, config);
  assert.deepEqual(problems, [
    "PR #11: Blocked while issue #10 is Ready (run apm-flow pr-label 11 <state>)",
    "PR #13: Blocked while issue #12 is closed (run apm-flow pr-label 13 <state>)",
  ]);
});

test("labels: custom and area belong to the repository; kit keys and duplicate names conflict", async () => {
  const { keyConflicts } = await import("../workflow/lib/config.mjs");
  const base = parseConfig(template).config.labels;
  const add = (...extra) => YAML.stringify({ ...YAML.parse(template), labels: [...base, ...extra] });
  const ok = add(
    { name: "Area:影视", group: "area", color: "1d76db" },
    { name: "Area:书库", group: "area", color: "1d76db" },
    { name: "Platform:iOS", group: "custom", color: "c5def5" },
    { name: "needs-repro", group: "custom", color: "c5def5" },
  );
  assert.deepEqual(parseConfig(ok).errors, []);
  const clash = parseConfig(add({ name: "Priority:High", group: "custom", color: "ffffff" })).errors;
  assert.ok(clash.some((e) => /Priority:High \(group custom\) uses the key of group priority: put it in group priority, or rename its key/.test(e)), clash.join("\n"));
  assert.ok(parseConfig(add({ name: "size:xl", group: "area", color: "ffffff" })).errors.some((e) => /uses the key of group size/.test(e)));
  assert.ok(parseConfig(add({ name: "backlog", group: "custom", color: "ffffff" })).errors.some((e) => /duplicate name/.test(e)));
  assert.ok(parseConfig(add({ name: "Odd", group: "misc", color: "ffffff" })).errors.some((e) => /group must be one of .*area, custom/.test(e)));
  assert.deepEqual(keyConflicts([{ name: "Area:x", group: "area" }, { name: "Platform:y", group: "custom" }]), []);
});

test("labels check: unlisted labels on GitHub and on issues are left alone; unlisted kit keys warn", () => {
  const catalog = parseConfig(template).config.labels;
  const live = [...catalog, { name: "bug", color: "d73a4a" }, { name: "Priority:Urgent", color: "ffffff" }];
  const { steps, warnings } = planSync(live, catalog);
  assert.deepEqual(steps, []);
  assert.ok(warnings.some((w) => w.includes('"bug" is not in the list')));
  assert.ok(warnings.some((w) => w.includes('"Priority:Urgent" uses a key of the kit\'s groups')));
  assert.deepEqual(checkIssues([{ number: 1, state: "open", labels: ["Backlog", "bug", "Platform:iOS"], type: null }], { labels: catalog, issueTypes: [] }), []);
});

test("config: designSkills recommends one primary and up to two secondary skills, never required", () => {
  assert.deepEqual(parseConfig(template).config.designSkills, { primary: "", secondary: [] });
  assert.equal(parseConfig(repoConfig).config.designSkills.primary, "oil-ui");
  const errorsFor = (yaml) => parseConfig(template.replace(/^designSkills:\n( {2}.*\n)+/m, `${yaml}\n`)).errors.join();
  assert.equal(errorsFor("designSkills: {primary: oil-ui, secondary: [oil-motion-effect, figma:figma-use]}"), "");
  assert.match(errorsFor("designSkills: {primary: oil-ui, secondary: [a, b, c]}"), /at most two/);
  assert.match(errorsFor("designSkills: {secondary: [a]}"), /set designSkills.primary first/);
  assert.match(errorsFor("designSkills: {primary: 'rm -rf /'}"), /designSkills.primary/);
  // Doctor: nothing configured, nothing to say; a missing skill fails with error; a plugin skill is not checked.
  assert.equal(designSkillsCheck("claude", [], () => true), null);
  const have = new Set(["oil-ui"]);
  const find = (n) => (n.includes(":") ? null : have.has(n));
  assert.equal(designSkillsCheck("claude", ["oil-ui"], find).ok, true);
  const miss = designSkillsCheck("claude", ["oil-ui", "oil-motion-effect", "figma:figma-use"], find);
  assert.equal(miss.ok, false);
  assert.equal(miss.level, "error");
  assert.equal(miss.id, "design.skills.claude");
  assert.match(miss.detail, /not installed for claude: oil-motion-effect; not checked: figma:figma-use/);
});

test("config: docSkills maps a language to a writing skill, enforced by doctor", () => {
  assert.deepEqual(parseConfig(template).config.docSkills, {});
  assert.deepEqual(parseConfig(repoConfig).config.docSkills, { en: "asd-ste100", zh: "stc" });
  assert.equal(docSkillFor(parseConfig(repoConfig).config.docSkills, "zh-CN"), "stc");
  const errorsFor = (yaml) => parseConfig(template.replace(/^docSkills:.*$/m, yaml)).errors.join();
  assert.equal(errorsFor("docSkills: {en: asd-ste100, zh-CN: my-zh-skill, en-US: ''}"), "");
  assert.match(errorsFor("docSkills: {english: asd-ste100}"), /docSkills\.english: a language tag/);
  assert.match(errorsFor("docSkills: {en: 'rm -rf /'}"), /docSkills\.en: a skill name/);
  assert.match(errorsFor("docSkills: [asd-ste100]"), /docSkills:/);
  // Language matching: an exact tag wins, then the base language; an empty value and no entry mean no skill.
  const skills = { en: "asd-ste100", "en-US": "my-us-skill", "zh-CN": "" };
  assert.equal(docSkillFor(skills, "en-US"), "my-us-skill");
  assert.equal(docSkillFor(skills, "en-GB"), "asd-ste100");
  assert.equal(docSkillFor(skills, "zh-CN"), "");
  assert.equal(docSkillFor(skills, "fr"), "");
  assert.equal(docSkillFor(skills, ""), "");
  // Doctor: nothing configured, nothing to say; a missing skill fails with error; a plugin skill is not checked.
  assert.equal(docSkillsCheck("claude", [], () => true), null);
  assert.equal(docSkillsCheck("claude", [{ language: "en", skill: "" }], () => true), null);
  const have = new Set(["asd-ste100"]);
  const find = (n) => (n.includes(":") ? null : have.has(n));
  assert.equal(docSkillsCheck("claude", [{ language: "en", skill: "asd-ste100" }], find).ok, true);
  const miss = docSkillsCheck("claude", [{ language: "en", skill: "asd-ste100" }, { language: "zh-CN", skill: "my-zh-skill" }, { language: "fr", skill: "ns:fr-skill" }], find);
  assert.equal(miss.ok, false);
  assert.equal(miss.level, "error");
  assert.equal(miss.id, "doc.skills.claude");
  assert.match(miss.detail, /not installed for claude: zh-CN: my-zh-skill; not checked: fr: ns:fr-skill/);
});

test("config: selfReview.enabled toggles ponytail-review and doctor enforces it", () => {
  assert.deepEqual(parseConfig(template).config.selfReview, { enabled: false, skill: "ponytail-review" });
  assert.deepEqual(parseConfig(repoConfig).config.selfReview, { enabled: true, skill: "ponytail-review" });
  const errorsFor = (yaml) => parseConfig(template.replace(/^selfReview:\n {2}skill:.*\n {2}enabled:.*$/m, yaml)).errors.join();
  assert.equal(errorsFor("selfReview: {enabled: true}"), "");
  assert.equal(errorsFor("selfReview: {enabled: false}"), "");
  assert.match(errorsFor("selfReview: {enabled: 'yes'}"), /selfReview\.enabled: use true or false/);
  assert.match(errorsFor("selfReview: true"), /selfReview: a mapping/);
  for (const name of ["team-review", "team:review"]) {
    assert.equal(errorsFor(`selfReview: {skill: "${name}"}`), "");
  }
  for (const name of ["", "..", "../review", "a/b", "a\\b", "*", "team:*", "a b"]) {
    assert.match(errorsFor(`selfReview: {skill: '${name}'}`), /selfReview\.skill/);
  }
  const find = (name) => name === "team-review";
  assert.equal(selfReviewSkillCheck("claude", true, find, "team-review").ok, true);
  assert.match(selfReviewSkillCheck("claude", true, () => null, "team-review").detail, /not checked.*team-review/);
  assert.match(selfReviewSkillCheck("claude", true, find, "other").fix, /install other/);
  assert.equal(selfReviewSkillCheck("claude", false, () => false), null);
  assert.equal(selfReviewSkillCheck("claude", true, () => true).ok, true);
  const miss = selfReviewSkillCheck("claude", true, () => false);
  assert.equal(miss.ok, false);
  assert.equal(miss.level, "error");
  assert.equal(miss.id, "self-review.skill.claude");
  assert.match(miss.detail, /not installed for claude: ponytail-review/);
});

test("config: provider tiers, models and roles", () => {
  const withProviders = (yaml) => parseConfig(`${template}providers: ${yaml}\n`).errors.join();
  assert.equal(withProviders("{claude: {tiers: {light: haiku, deep: opus}, models: {S: light, default: deep}, roles: {verifier: light, reviewer: deep}}}"), "");
  assert.match(withProviders("{claude: {tiers: {light: ''}}}"), /providers.claude.tiers/);
  assert.match(withProviders("{claude: {tiers: [haiku]}}"), /providers.claude.tiers/);
  assert.equal(withProviders("{claude: {roles: {setup: light}}}"), "");
  // No lander: the engine merges, so a lander tier is an unknown role.
  assert.match(withProviders("{claude: {roles: {lander: light}}}"), /"lander" is not one of verifier, reviewer, planner, setup/);
  assert.equal(withProviders("{claude: {models: {S: [sonnet, haiku]}}}"), "");
  assert.match(withProviders("{claude: {models: {S: []}}}"), /providers.claude.models/);
  assert.match(withProviders("{claude: {tiers: {standard: deep, deep: opus}}}"), /tiers.standard: "deep" is another tier/);
  // A key whose body is commented out is unset, not an error.
  assert.equal(withProviders("{claude: {tiers: null, models: null, roles: null}}"), "");
});

test("supervisor defaults apply with no supervisor key; explicit values stay (#2124 AC-1)", () => {
  for (const { config } of [parseConfig(""), validateConfig({})]) {
    assert.deepEqual([config.supervisor.rotateAfterBriefs, config.supervisor.rotateAfterHours], [20, 12]);
  }
  const { config } = parseConfig("supervisor:\n  rotateAfterBriefs: 0\n  provider: claude\n");
  assert.deepEqual([config.supervisor.rotateAfterBriefs, config.supervisor.rotateAfterHours, config.supervisor.provider], [0, 12, "claude"]);
});

test("config: docPaths validates in direct parseConfig and warns in doctor when omitted (AC-1, AC-5)", (t) => {
  assert.deepEqual(parseConfig(template).config.docPaths, ["docs/**", "README*", "CONTRIBUTING*"]);
  assert.deepEqual(parseConfig("maintainers: [alice]\nlabels: []\n").config.docPaths, ["docs/**", "README*", "CONTRIBUTING*"]);
  assert.deepEqual(parseConfig("maintainers: [alice]\nlabels: []\ndocPaths: []\n").config.docPaths, []);
  assert.match(parseConfig("maintainers: [alice]\nlabels: []\ndocPaths: docs/**\n").errors.join(), /docPaths:/);
  for (const bad of ["", "   ", "/abs/**", "../escape/**", ".git/**"]) {
    assert.match(parseConfig(`maintainers: [alice]\nlabels: []\ndocPaths: [${JSON.stringify(bad)}]\n`).errors.join(), /docPaths\[0\]/);
  }
  const baseRepoYaml = template.replace(/\n# Repository-relative globs[\s\S]*?(?=\n\n)/, "");
  const makeRepo = (docPathsYaml) => {
    clearResolvedConfig();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-docpaths-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-docpaths-home-"));
    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    });
    fs.mkdirSync(path.join(dir, ".github", "apm"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: dir });
    fs.writeFileSync(path.join(dir, ".github", "apm", "config.yml"), `${baseRepoYaml}\n${docPathsYaml}`);
    fs.mkdirSync(path.join(home, "profiles"), { recursive: true });
    fs.writeFileSync(path.join(home, "settings.yml"), "profiles:\n  default: p\n");
    fs.writeFileSync(path.join(home, "profiles", "p.yml"), "dispatch:\n  provider: claude\n");
    const env = { ...process.env, APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") };
    const store = new ConfigStore({ root: dir, slug: "acme/widgets", env });
    return { dir, env, store };
  };
  // Omitted docPaths warns with changed coverage and migration guidance.
  const omitted = makeRepo("");
  const resolved = resolveConfig(omitted.store);
  const omitWarn = resolved.warnings.find((w) => /docPaths is not set/.test(w));
  assert.ok(omitWarn, resolved.warnings.join("\n"));
  assert.match(omitWarn, /workflow\/spec\/\*\*/);
  assert.match(omitWarn, /lowercase readme\*\/contributing\*\.md/);
  assert.match(omitWarn, /CONTRIBUTING\*/);
  assert.match(omitWarn, /by PR/);
  // Doctor surfaces the warning as config.warn.
  const prevHome = process.env.APM_CONFIG_HOME;
  const prevState = process.env.XDG_STATE_HOME;
  process.env.APM_CONFIG_HOME = omitted.env.APM_CONFIG_HOME;
  process.env.XDG_STATE_HOME = omitted.env.XDG_STATE_HOME;
  t.after(() => {
    if (prevHome === undefined) delete process.env.APM_CONFIG_HOME;
    else process.env.APM_CONFIG_HOME = prevHome;
    if (prevState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevState;
  });
  const docRes = configChecks(omitted.dir).results;
  const warnCheck = docRes.find((c) => c.id === "config.warn");
  assert.ok(warnCheck && warnCheck.level === "warn", JSON.stringify(docRes));
  assert.match(warnCheck.detail, /docPaths is not set/);
  // Explicit list (including empty) suppresses the warning.
  assert.equal(resolveConfig(makeRepo("docPaths:\n  - docs/**\n").store).warnings.some((w) => /docPaths is not set/.test(w)), false);
  assert.equal(resolveConfig(makeRepo("docPaths: []\n").store).warnings.some((w) => /docPaths is not set/.test(w)), false);
});
