import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { designSkillsCheck, mergeHookCheck, postMergeCheck } from "../workflow/lib/doctor.mjs";
import { checkIssues, planSync } from "../workflow/lib/labels.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const repoConfig = fs.readFileSync(path.join(KIT_ROOT, "..", ".github", "apm.example.yml"), "utf8");

test("config: the template and this repository's own config are valid", () => {
  for (const text of [template, repoConfig]) assert.deepEqual(parseConfig(text).errors, []);
  const { config } = parseConfig(template);
  assert.equal(config.dispatch.maxImplementers, 5);
  assert.equal(config.quota.enabled, false);
  assert.deepEqual(config.schedule.jobs, []);
});

test("config: every problem is listed, including protocol states and unquoted colors", () => {
  const { errors } = parseConfig("maintainers: []\nidentity: robot\ndependsPattern: '#'\nschedule: {jobs: [nightly]}\nlabels:\n  - {name: Backlog, group: state, color: 000000}\n  - {name: backlog, group: kind, color: 'zzz'}\n");
  const text = errors.join("\n");
  for (const want of ["maintainers", "identity", "dependsPattern", "schedule.jobs", "quoted six-digit", "duplicate name", "group must be", "PendingPick, Working"]) assert.match(text, new RegExp(want));
  assert.match(parseConfig("[1, 2]").errors[0], /mapping/);
  assert.match(parseConfig("a: [").errors[0], /YAML/);
});

test("config: preMerge is empty or a Markdown path inside the repository, checked like postMerge", () => {
  assert.equal(parseConfig(template).config.preMerge, "");
  const errorsFor = (value) => parseConfig(template.replace('preMerge: ""', `preMerge: ${value}`)).errors;
  assert.deepEqual(errorsFor(".github/apm/pre-merge.md"), []);
  for (const bad of ["/etc/pre-merge.md", "../pre-merge.md", "scripts/hold.sh", "42"]) assert.match(errorsFor(bad).join(), /preMerge/, bad);
  const c = mergeHookCheck("preMerge", "p.md", null);
  assert.equal(c.level, "warn");
  assert.match(c.fix, /pre-merge steps.*preMerge: ""/);
});

test("config: postMerge is empty or a path inside the repository", () => {
  assert.equal(parseConfig(template).config.postMerge, "");
  const errorsFor = (value) => parseConfig(template.replace('postMerge: ""', `postMerge: ${value}`)).errors;
  assert.deepEqual(errorsFor(".github/apm/post-merge.md"), []);
  for (const bad of ["/etc/post-merge.md", "../post-merge.md", ".", '"  "', "scripts/deploy.sh", "[a]", "42"]) assert.match(errorsFor(bad).join(), /postMerge/, bad);
  // Doctor: a missing or empty file warns (only landing needs it), a present one passes.
  assert.equal(postMergeCheck("p.md", null).level, "warn");
  assert.equal(postMergeCheck("p.md", null).ok, false);
  assert.match(postMergeCheck("p.md", " \n").detail, /empty/);
  assert.equal(postMergeCheck("p.md", "1. Deploy\n").ok, true);
  assert.equal(postMergeCheck("p.md", "1. Deploy\n", true).ok, true);
  // Present locally but not on the default branch, where the lander reads it.
  assert.match(postMergeCheck("p.md", "1. Deploy\n", false).detail, /not on the default branch/);
});

test("config: an unknown dispatch provider needs a command", () => {
  const base = template.replace("provider: claude", "provider: future-agent");
  assert.match(parseConfig(base).errors.join(), /providers.future-agent.command/);
  assert.deepEqual(parseConfig(base.replace("providers: {}", 'providers: {future-agent: {command: [fa, run, "{prompt}"]}}')).errors, []);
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
      ...["Backlog", "PendingPick", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state" })),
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

test("Verifying is an optional state label: a catalog without it is valid, a closed issue keeps none", () => {
  const catalog = YAML.parse(fs.readFileSync(path.join(KIT_ROOT, "templates/apm.example.yml"), "utf8")).labels;
  assert.ok(catalog.some((l) => l.name === "Verifying" && l.group === "state"));
  const { errors } = parseConfig(YAML.stringify({ labels: catalog.filter((l) => l.name !== "Verifying") }));
  assert.deepEqual(errors.filter((e) => e.includes("state labels")), []);
  const config = { issueTypes: [], labels: catalog };
  assert.deepEqual(checkIssues([{ number: 1, state: "open", labels: ["Verifying"], type: null }], config), []);
  assert.match(checkIssues([{ number: 2, state: "closed", labels: ["Verifying"], type: null }], config).join(), /closed but still has state Verifying/);
});

test("labels check: reports an open PR still Blocked while its linked issue is not", () => {
  const config = {
    issueTypes: [],
    labels: ["PendingPick", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state" })),
  };
  const issues = [
    { number: 10, state: "open", labels: ["PendingPick"], type: null },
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
    "PR #11: Blocked while issue #10 is PendingPick (run apm-flow pr-label 11 <state>)",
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
  const errorsFor = (yaml) => parseConfig(template.replace(/^designSkills:\n(  .*\n)+/m, `${yaml}\n`)).errors.join();
  assert.equal(errorsFor("designSkills: {primary: oil-ui, secondary: [oil-motion-effect, figma:figma-use]}"), "");
  assert.match(errorsFor("designSkills: {primary: oil-ui, secondary: [a, b, c]}"), /at most two/);
  assert.match(errorsFor("designSkills: {secondary: [a]}"), /set designSkills.primary first/);
  assert.match(errorsFor("designSkills: {primary: 'rm -rf /'}"), /designSkills.primary/);
  // Doctor: nothing configured, nothing to say; a missing skill warns; a plugin skill is not checked.
  assert.equal(designSkillsCheck("claude", [], () => true), null);
  const have = new Set(["oil-ui"]);
  const find = (n) => (n.includes(":") ? null : have.has(n));
  assert.equal(designSkillsCheck("claude", ["oil-ui"], find).ok, true);
  const miss = designSkillsCheck("claude", ["oil-ui", "oil-motion-effect", "figma:figma-use"], find);
  assert.equal(miss.ok, false);
  assert.equal(miss.level, "warn");
  assert.match(miss.detail, /not installed for claude: oil-motion-effect; not checked: figma:figma-use/);
});

test("config: provider tiers, models and roles", () => {
  const withProviders = (yaml) => parseConfig(template.replace("providers: {}", `providers: ${yaml}`)).errors.join();
  assert.equal(withProviders("{claude: {tiers: {light: haiku, deep: opus}, models: {S: light, default: deep}, roles: {verifier: light, reviewer: deep, deployer: light}}}"), "");
  assert.match(withProviders("{claude: {tiers: {light: ''}}}"), /providers.claude.tiers/);
  assert.match(withProviders("{claude: {tiers: [haiku]}}"), /providers.claude.tiers/);
  assert.match(withProviders("{claude: {roles: {lander: deep}}}"), /"lander" is not one of verifier, reviewer, planner, deployer, setup/);
  assert.equal(withProviders("{claude: {models: {S: [sonnet, haiku]}}}"), "");
  assert.match(withProviders("{claude: {models: {S: []}}}"), /providers.claude.models/);
  assert.match(withProviders("{claude: {tiers: {standard: deep, deep: opus}}}"), /tiers.standard: "deep" is another tier/);
  // A key whose body is commented out is unset, not an error.
  assert.equal(withProviders("{claude: {tiers: null, models: null, roles: null}}"), "");
});
