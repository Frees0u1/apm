import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { checkIssues, planSync } from "../workflow/lib/labels.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.yml"), "utf8");
const repoConfig = fs.readFileSync(path.join(KIT_ROOT, "..", ".github", "apm.yml"), "utf8");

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
  for (const want of ["issue #2: needs exactly one state", "issue #3: needs exactly one state", "issue #4: closed but still has state", "issue #5: labels not in the list: bug", "issue #5: more than one priority", "issue #5: issue type missing", "issue #6: Blocked without a blocker comment", "PR #8: more than one state"]) assert.ok(p.includes(want), want);
  assert.deepEqual(checkIssues([{ number: 1, state: "open", labels: ["Backlog"], type: null }], { ...config, issueTypes: [] }), []);
});
