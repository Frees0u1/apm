// Epics: the Epic label, the engine exclusions and the two-level tracker sweep.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EPIC_LABEL, EPIC_LABEL_DEF } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { admit } from "../workflow/lib/engine/admit.mjs";
import { unexplainedBlocked } from "../workflow/lib/engine/blocked.mjs";
import { planJobs, readySkipped } from "../workflow/lib/engine/planning.mjs";
import { trackerProblems, trackerSweep, TRACKER_DEPTH } from "../workflow/lib/engine/trackers.mjs";
import { trackerDepthCheck } from "../workflow/lib/doctor.mjs";
import { readyFromSnapshot } from "../workflow/lib/engine/tick.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { backlogCandidates, backlogTypeExclusions, isEpic } from "../workflow/lib/protocol.mjs";
import { planned } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const repoExample = fs.readFileSync(path.join(KIT_ROOT, "..", ".github", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude"], roles: {}, capacity: { implementer: 2, planner: 2 } } };
const issue = (number, labels = ["Ready"], extra = {}) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), created_at: "2025-12-01T00:00:00Z", updated_at: "2025-12-01T00:00:00Z", items: [], complete: true, user: { login: "alice", type: "User" }, type: { name: "Task" }, ...extra });
const box = (n, key, done = false) => `- [${done ? "x" : " "}] #${n} T${n} <!-- apm:child ${key} -->\n`;

function engineFor(t, issues) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-epic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, engine: { dir, state: filesState(dir), config, store: null, now: () => Date.parse("2026-03-01T00:00:00Z") }, snap: { issues, prs: [] } };
}

test("AC-1: Epic is in the mode group of the template, the repo example and the schema; isEpic reads the label", () => {
  for (const [name, raw] of [["template", template], [".github/apm.example.yml", repoExample]]) {
    const { config: c, errors } = parseConfig(raw.replace("[octocat]", "[alice]"));
    assert.deepEqual(errors, [], name);
    assert.deepEqual(c.labels.find((l) => l.name === EPIC_LABEL), EPIC_LABEL_DEF, name);
  }
  assert.equal(EPIC_LABEL_DEF.group, "mode");
  assert.equal(isEpic(issue(1, ["Backlog", "Epic"])), true);
  assert.equal(isEpic(issue(1, ["Backlog"])), false);
  assert.equal(isEpic(null), false);
});

test("AC-2: Backlog promotion skips an epic, and the type exclusions do not list it", () => {
  const issues = [issue(1, ["Backlog", "Epic"]), issue(2, ["Backlog"]), issue(3, ["Backlog", "Epic"], { type: null })];
  const opts = { open: new Set([1, 2, 3]), dependsPattern: config.dependsPattern, catalog: config.labels, issueTypes: config.issueTypes, exclude: [], trust: config };
  assert.deepEqual(backlogCandidates(issues, opts).map((c) => c.issue.number), [2]);
  assert.deepEqual(backlogTypeExclusions(issues, opts).map((c) => c.issue.number), []);
});

test("AC-2: the Ready list and the planner selection skip an epic; readySkipped gives the reason epic", (t) => {
  const epic = issue(1, ["Ready", "Epic"]);
  const plain = issue(2, ["Ready"]);
  const backlogEpic = issue(3, ["Backlog", "Epic"]);
  const { engine, snap } = engineFor(t, [epic, plain, backlogEpic]);
  assert.deepEqual(readyFromSnapshot(snap, config).map((i) => i.number), [2]);
  assert.deepEqual(planJobs(engine, snap, []).map((j) => j.issue), [2]);
  assert.deepEqual(readySkipped(engine, snap, readyFromSnapshot(snap, config), []).map((s) => [s.issue, s.reason]), [[1, "epic"]]);
});

test("AC-2: admission refuses a planner and an implementer on an epic, not on an item", () => {
  const ctx = (labels) => ({ config, active: {}, activeRuns: [], providerStatus: () => ({ available: true }), deferred: new Map(), held: [], issue: { number: 7, labels: labels.map((name) => ({ name })), body: "" }, pr: null, openIssues: new Set(), plan: { ok: true } });
  for (const role of ["planner", "implementer"]) {
    const d = admit({ role, issue: 7 }, ctx(["Ready", "Epic"]));
    assert.equal(d.ok, false, role);
    assert.ok(d.reasons.includes("epic: #7 is an epic: its items are the work"), role);
    assert.equal(admit({ role, issue: 7 }, ctx(["Ready"])).ok, true, `${role} on an item`);
  }
});

test("AC-3: an epic in Blocked with no blocker note has no unexplained entry; the same issue without Epic has", (t) => {
  const { dir } = engineFor(t, []);
  const now = Date.parse("2026-12-06T10:00:00Z");
  const found = (labels) => unexplainedBlocked({ config, issues: [issue(12, labels)], prs: [], dir, now }).length;
  assert.equal(found(["Blocked", "Epic"]), 0);
  assert.equal(found(["Blocked"]), 1);
});

test("AC-4: an item with the largest size gets a planner job; a PR-sized item with a valid plan is ready", (t) => {
  const large = issue(10, ["Ready", "Size:L"], { body: "Part of #1.\n" });
  const sized = planned(issue(11, ["Ready", "Size:S"], { body: "Part of #1.\n" }));
  const { engine, snap } = engineFor(t, [issue(1, ["Backlog", "Epic"], { body: `Epic.\n\n## Children\n\n${box(10, "a")}${box(11, "b")}` }), large, sized]);
  assert.deepEqual(planJobs(engine, snap, []).map((j) => j.issue), [10]);
  assert.deepEqual(readyFromSnapshot(snap, config).map((i) => i.number), [10, 11]);
});

function trackerGh(issues) {
  const calls = [];
  return {
    calls,
    json: (...a) => {
      if (a[1] === "-X") {
        issues[Number(a[3].split("/").pop())].body = a[5].replace(/^body=/, "");
        return {};
      }
      return issues[Number(a[1].split("/").pop())];
    },
    gh: (...a) => {
      calls.push(a.join(" "));
      if (a[0] === "issue" && a[1] === "close") issues[Number(a[2])].state = "closed";
    },
    comment: () => {},
    setState: () => {},
  };
}

test("AC-5: TRACKER_DEPTH is 2; one sweep closes the item tracker and then its epic", (t) => {
  assert.equal(TRACKER_DEPTH, 2);
  const { dir } = engineFor(t, []);
  const issues = {
    1: { number: 1, state: "open", labels: [{ name: "Epic" }], body: `Epic.\n\n## Children\n\n${box(2, "a")}` },
    2: { number: 2, state: "open", labels: [], body: `Item.\n\nPart of #1.\n\n## Children\n\n${box(3, "b")}` },
    3: { state: "closed", body: "Part of #2." },
  };
  const gh = trackerGh(issues);
  const open = () => ({ issues: Object.values(issues).filter((i) => i.state === "open") });
  assert.deepEqual(trackerSweep({ gh, dir, now: () => Date.now() }, open()), [2, 1]);
  assert.equal(issues[1].state, "closed");
  assert.equal(issues[2].state, "closed");
});

test("AC-6: trackerProblems names an epic that lists an epic and a third tracker level; a clean tree has none", () => {
  const epic = (n, body = "") => issue(n, ["Backlog", "Epic"], { body });
  const nested = [epic(1, `E.\n\n${box(2, "a")}`), epic(2, `Part of #1.\n\n${box(3, "b")}`)];
  assert.match(trackerProblems(nested).join("\n"), /#1: epic lists epic #2/);
  const third = [epic(1, `E.\n\n${box(2, "a")}`), issue(2, ["Backlog"], { body: `Part of #1.\n\n${box(3, "b")}` }), issue(3, ["Backlog"], { body: `Part of #2.\n\n${box(4, "c")}` })];
  assert.match(trackerProblems(third).join("\n"), /#3: tracker is a third level \(under #2, under #1\)/);
  // An epic filed under a closed planning issue (not open, not listing it) does not make its items a third level.
  const orphanParent = [epic(1, `E.\n\nPart of #99.\n\n${box(2, "a")}`), issue(2, ["Backlog"], { body: `Part of #1.\n\n${box(3, "b")}` })];
  assert.deepEqual(trackerProblems(orphanParent), []);
  const unlisted = [issue(5, ["Backlog"], { body: `Top.\n\n${box(9, "z")}` }), ...orphanParent.map((i) => (i.number === 1 ? { ...i, body: `E.\n\nPart of #5.\n\n${box(2, "a")}` } : i))];
  assert.deepEqual(trackerProblems(unlisted), [], "a grandparent that does not list the parent");
  const clean = [epic(1, `E.\n\n${box(2, "a")}`), issue(2, ["Backlog"], { body: `Part of #1.\n\n${box(3, "b")}` }), issue(3, ["Backlog"], { body: "Part of #2." })];
  assert.deepEqual(trackerProblems(clean), []);
});

test("AC-6: the doctor check warns on a nested epic and passes on a clean list", () => {
  const raw = (...items) => ({ ok: true, out: JSON.stringify([items.map(([number, labels, body]) => ({ number, labels: labels.map((name) => ({ name })), body }))]) });
  const probe = (list) => ({ run: () => list });
  const bad = trackerDepthCheck(probe(raw([1, ["Epic"], `E\n\n${box(2, "a")}`], [2, ["Epic"], `Part of #1.\n\n${box(3, "b")}`])));
  assert.equal(bad.ok, false);
  assert.equal(bad.level, "warn");
  assert.match(bad.detail, /epic lists epic #2/);
  assert.equal(trackerDepthCheck(probe(raw([1, ["Epic"], `E\n\n${box(2, "a")}`], [2, [], "Part of #1."]))).ok, true);
  assert.equal(trackerDepthCheck(probe({ ok: false, out: "" })).ok, true, "not checked without access");
});
