// Epics: the Epic label, the engine exclusions and the two-level tracker sweep.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EPIC_LABEL, EPIC_LABEL_DEF } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { enqueueJobs, fill } from "../workflow/lib/engine/queue.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { openDecisions } from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { readNotifyLog } from "../workflow/lib/notify.mjs";
import { PARKED_LABEL, parkedReason, parkedWork } from "../workflow/lib/parked.mjs";
import { unexplainedBlocked } from "../workflow/lib/engine/blocked.mjs";
import { planJobs, readySkipped } from "../workflow/lib/engine/planning.mjs";
import { closeFinishedTracker, hasExitCriteria, trackerProblems, trackerSweep, TRACKER_DEPTH } from "../workflow/lib/engine/trackers.mjs";
import { allDecisions as decisionsAll, decide, readDecision } from "../workflow/lib/engine/decisions.mjs";
import { askStep } from "../workflow/lib/engine/asks.mjs";
import { trackerDepthCheck } from "../workflow/lib/doctor.mjs";
import { readyFromSnapshot } from "../workflow/lib/engine/tick.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { backlogCandidates, backlogTypeExclusions, isEpic } from "../workflow/lib/protocol.mjs";
import { planned } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const repoExample = fs.readFileSync(path.join(KIT_ROOT, "..", ".github", "apm", "config.yml"), "utf8");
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
  for (const [name, raw] of [["template", template], [".github/apm/config.yml", repoExample]]) {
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

const parkedTree = (epicLabels = ["Backlog", "Epic", "Epic:Parked"]) => [
  issue(1, epicLabels, { body: `Epic.\n\n## Children\n\n${box(10, "a")}${box(11, "b")}` }),
  issue(10, ["Ready"], { body: "Part of #1.\n" }),
  issue(11, ["Backlog", "Size:L"], { body: `Part of #1.\n\n## Children\n\n${box(12, "c")}` }),
  issue(12, ["Ready"], { body: "Part of #11.\n" }),
  issue(20, ["Ready"]),
  issue(21, ["Backlog"]),
];

test("AC-1: Epic:Parked is a custom label in both catalogs; only an open epic with both labels parks items and split children", () => {
  for (const [name, raw] of [["template", template], [".github/apm/config.yml", repoExample]]) {
    const { config: c, errors } = parseConfig(raw.replace("[octocat]", "[alice]"));
    assert.deepEqual(errors, [], name);
    assert.equal(c.labels.find((l) => l.name === PARKED_LABEL)?.group, "custom", name);
  }
  assert.deepEqual([...parkedWork(parkedTree())], [[10, 1], [11, 1], [12, 1]]);
  assert.equal(parkedWork(parkedTree(["Backlog", "Epic"])).size, 0, "an epic without the label parks nothing");
  assert.equal(parkedWork(parkedTree(["Backlog", "Epic:Parked"])).size, 0, "the label on a non-epic parks nothing");
  assert.equal(parkedWork(parkedTree().slice(1)).size, 0, "a closed epic is not in the open list");
  assert.deepEqual([...parkedWork(parkedTree().filter((i) => i.number !== 12))], [[10, 1], [11, 1]], "a closed child is left out");
  assert.equal(parkedReason(parkedWork(parkedTree()), 12), "parked epic #1");
  assert.equal(parkedReason(parkedWork(parkedTree()), 20), null);
});

test("AC-2: admission refuses new planner and implementer starts on parked work at both levels, also with force; turns and others go on", () => {
  const parked = parkedWork(parkedTree());
  const ctx = (n, extra = {}) => ({ config, active: {}, activeRuns: [], providerStatus: () => ({ available: true }), deferred: new Map(), held: [], issue: { number: n, labels: [{ name: "Ready" }], body: "" }, pr: null, openIssues: new Set(), plan: { ok: true }, parked, ...extra });
  for (const role of ["planner", "implementer"]) {
    for (const n of [10, 12]) {
      for (const force of [false, true]) {
        const d = admit({ role, issue: n, force }, ctx(n));
        assert.equal(d.ok, false, `${role} #${n} force=${force}`);
        assert.match(d.reasons.join("\n"), new RegExp(`parked epic #1: new work on #${n}`));
      }
    }
    assert.equal(admit({ role, issue: 20 }, ctx(20)).ok, true, `${role} on unrelated work`);
    assert.equal(admit({ role, issue: 10 }, ctx(10, { parked: new Map() })).ok, true, `${role} after release`);
  }
  assert.equal(admit({ role: "implementer", issue: 10, phase: "revise", turn: { kind: "revise", events: [] } }, ctx(10)).ok, true, "a bound turn is not new work");
  const unknown = admit({ role: "planner", issue: 20 }, ctx(20, { parked: null, parkedUnknown: true }));
  assert.match(unknown.reasons.join("\n"), /parked: cannot read the open issues/);
});

test("AC-2: live admission reads the open issues itself and reports a failed read", () => {
  const live = (openIssues) => gatherAdmitContext(config, os.tmpdir(), { gh: { json: () => null, openIssues }, job: { role: "planner", issue: 10 }, issue: { number: 10, labels: [], body: "" }, providerStatus: () => ({ available: true }) });
  assert.equal(live(() => parkedTree()).parked.get(10), 1);
  const failed = live(() => { throw new Error("offline"); });
  assert.equal(failed.parkedUnknown, true);
  assert.equal(failed.parked, null);
});

test("AC-3: parked work takes no Ready rank, planner slot or Backlog promotion; readySkipped names the epic; release restores it", (t) => {
  const tree = parkedTree();
  const { engine, snap } = engineFor(t, tree);
  assert.deepEqual(readyFromSnapshot(snap, config).map((i) => i.number), [20]);
  assert.deepEqual(readyFromSnapshot(snap, config, [], { bound: new Set([10]) }).map((i) => i.number), [10, 20], "a bound issue keeps its place for its turns");
  assert.deepEqual(planJobs(engine, snap, []).map((j) => j.issue), [20, 21], "the unrelated Ready and Backlog issues are planned; the parked ones are not");
  assert.deepEqual(readySkipped(engine, snap, readyFromSnapshot(snap, config), []).map((s) => [s.issue, s.reason]), [[10, "parked epic #1"], [12, "parked epic #1"]]);
  const opts = { open: new Set(tree.map((i) => i.number)), dependsPattern: config.dependsPattern, catalog: config.labels, issueTypes: config.issueTypes, exclude: [], trust: config };
  assert.deepEqual(backlogCandidates(tree, { ...opts, parked: parkedWork(tree) }).map((c) => c.issue.number), [21], "the Backlog size L item is parked too");
  assert.deepEqual(backlogTypeExclusions(tree, { ...opts, parked: parkedWork(tree) }).map((c) => c.issue.number), []);
  // Restart: the state is the label alone. Release: remove it and the same code ranks the items again.
  const released = engineFor(t, parkedTree(["Backlog", "Epic"]));
  assert.deepEqual(readyFromSnapshot(released.snap, config).map((i) => i.number), [10, 12, 20]);
  assert.deepEqual(readySkipped(released.engine, released.snap, readyFromSnapshot(released.snap, config), []), []);
});

test("AC-3: a queued planner for parked work takes no planner slot", (t) => {
  const { engine, snap } = engineFor(t, parkedTree());
  const queued = [{ role: "planner", issue: 10 }];
  const small = { ...engine, config: { ...config, dispatch: { ...config.dispatch, capacity: { implementer: 2, planner: 1 } } } };
  assert.deepEqual(planJobs(small, snap, [], queued).map((j) => j.issue), [20]);
  const unrelated = [{ role: "planner", issue: 21 }];
  assert.deepEqual(planJobs(small, snap, [], unrelated), []);
});

test("AC-2: fill refuses a queued start on parked work, with force too, and names the epic", async (t) => {
  const { engine, snap } = engineFor(t, parkedTree());
  const filled = await fill({ ...engine, dryRun: true }, [{ role: "planner", issue: 10, phase: "plan" }, { role: "implementer", issue: 12, phase: "implement", force: true }], { ...snap, at: "2026-03-01T00:00:00Z", prs: [] });
  assert.deepEqual(filled.refused.map((r) => [r.job.issue, r.reasons.some((x) => x.startsWith("parked epic #1:"))]), [[10, true], [12, true]]);
});

test("review: a planner start with a PR is judged too, and with no snapshot and no reader eligibility is unknown", async (t) => {
  const parked = parkedWork(parkedTree());
  const ctx = { config, active: {}, activeRuns: [], providerStatus: () => ({ available: true }), deferred: new Map(), held: [], issue: { number: 10, labels: [{ name: "Ready" }], body: "" }, pr: null, openIssues: new Set(), plan: { ok: true }, parked };
  assert.match(admit({ role: "planner", issue: 10, pr: 30 }, ctx).reasons.join("\n"), /parked epic #1/);
  assert.equal(admit({ role: "implementer", issue: 10, pr: 30 }, ctx).ok, true, "an implementer attached to a PR is not new work");
  const { engine } = engineFor(t, parkedTree());
  const filled = await fill({ ...engine, dryRun: true }, [{ role: "planner", issue: 20, phase: "plan" }], null);
  assert.match(filled.refused[0].reasons.join("\n"), /parked: cannot read the open issues/);
  const live = await fill({ ...engine, dryRun: true, gh: { json: () => null, openIssues: () => parkedTree() } }, [{ role: "planner", issue: 10, phase: "plan" }], null);
  assert.match(live.refused[0].reasons.join("\n"), /parked epic #1/);
});

test("review: a snapshot a verifier check refreshes gives the later jobs its own parked map", async (t) => {
  const { engine } = engineFor(t, []);
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const pr = (head) => ({ number: 30, title: "PR", headRefName: "agent/issue-5", headRefOid: head, labels: [], isDraft: false });
  const before = { at: "2026-03-01T00:00:00Z", issues: parkedTree(["Backlog", "Epic"]), prs: [pr(A)] };
  const after = { at: "2026-03-01T00:00:01Z", issues: parkedTree(), prs: [pr(B)] };
  const e = { ...engine, dryRun: true, gh: { json: () => ({ headRefOid: B }) }, github: { refresh: async () => after } };
  const filled = await fill(e, [{ role: "verifier", pr: 30, issue: 5, phase: "verify" }, { role: "planner", issue: 10, phase: "plan" }], before);
  assert.match(filled.refused.find((r) => r.job.role === "planner").reasons.join("\n"), /parked epic #1/);
});

test("review: a Ready split child that is also Manual still names the parked epic in readySkipped", (t) => {
  const tree = parkedTree().map((i) => (i.number === 10 ? { ...i, labels: [{ name: "Ready" }, { name: "Manual" }] } : i));
  const { engine, snap } = engineFor(t, tree);
  assert.deepEqual(readySkipped(engine, snap, readyFromSnapshot(snap, config), []).map((s) => [s.issue, s.reason]).find(([n]) => n === 10), [10, "Manual; parked epic #1"]);
});

test("AC-5: a tick on a parked epic leaves a running run alone and makes no decision card and no notification", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-parked-tick-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = Date.parse("2026-12-06T10:00:00Z");
  const mem = memoryBackend();
  const handle = await mem.create({ run: "r-live", title: "Implementer", cwd: "/tmp/wt", prompt: "go", provider: "claude", model: "sonnet", labels: { "apm.repo": "acme/widgets", "apm.run": "r-live" } });
  runs.createRun(dir, runs.newRun({ run: "r-live", repo: "acme/widgets", issue: 10, role: "implementer", backend: { ...handle, kind: "memory" } }, clock), clock);
  runs.transition(dir, "r-live", "starting", {}, clock);
  runs.transition(dir, "r-live", "running", {}, clock);
  const tree = parkedTree().map((i) => (i.number === 10 ? { ...i, labels: [{ name: "Working" }] } : i));
  const snap = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: tree, prs: [] };
  writeSnapshot(dir, snap);
  // A queued planner for parked item 12: it waits, it does not start and it asks nobody.
  enqueueJobs(dir, [{ role: "planner", issue: 12, phase: "plan" }], clock);
  const engine = {
    dir, state: filesState(dir), config, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: `work ${job.role}`, cwd: "/tmp/wt", title: "Work" }) },
    github: { refresh: () => ({ ...snap }) },
    gh: {},
  };
  const res = await tick(engine);
  assert.equal(runs.readRun(dir, "r-live").state, "running", "the running run continues");
  assert.equal(res.started.some((s) => s.job.issue === 12), false, "no new start on parked work");
  assert.ok(res.refused.some((r) => r.job.issue === 12 && r.reasons.some((x) => x.startsWith("parked epic #1:"))));
  assert.equal(readQueue(dir).length, 1, "the job stays queued for the release");
  assert.deepEqual(openDecisions(engine.state), [], "parking alone opens no decision card");
  assert.deepEqual(readNotifyLog(dir), [], "parking alone sends no notification");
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

// Exit criteria: an epic with an exit-criteria section stays open for a maintainer check.
const EXIT_BODY = "Epic.\n\n## Exit criteria\n\n- the check runs on a real repository\n\n## Children\n\n";
function exitGh(issues) {
  const g = trackerGh(issues);
  g.comments = [];
  g.comment = (n, body) => g.comments.push({ n, body });
  g.issueItems = (n) => g.comments.filter((c) => c.n === n);
  g.states = [];
  g.setState = (n) => g.states.push(n);
  return g;
}
const exitTree = (extra = {}) => ({
  1: { number: 1, state: "open", labels: [{ name: "Epic" }], body: `${EXIT_BODY}${box(2, "a")}`, ...extra },
  2: { number: 2, state: "closed", labels: [], body: "Part of #1." },
});
const openOf = (issues) => ({ issues: Object.values(issues).filter((i) => i.state === "open") });
const cards = (engine) => decisionsAll(engine.state).filter((d) => d.key === "epic-exit:1");

test("#2938 hasExitCriteria: heading level 2 or 3, any case, optional colon, needs text below", () => {
  assert.equal(hasExitCriteria("## Exit criteria\n- x"), true);
  assert.equal(hasExitCriteria("### EXIT CRITERIA:\n\nx"), true);
  assert.equal(hasExitCriteria("## Exit criteria\n\n## Children\n- x"), false, "empty section");
  assert.equal(hasExitCriteria("# Exit criteria\nx"), false, "level 1");
  assert.equal(hasExitCriteria("#### Exit criteria\nx"), false, "level 4");
  assert.equal(hasExitCriteria("The exit criteria are below\nx"), false, "not a heading");
  assert.equal(hasExitCriteria(""), false);
});

test("#2938 AC-1/2/3/6: the sweep and the cascade keep the epic open; one comment and one card across sweeps and a new engine state", (t) => {
  const { dir } = engineFor(t, []);
  const issues = exitTree();
  const gh = exitGh(issues);
  const mk = (d) => ({ gh, dir: d, state: filesState(d), now: () => Date.now() });
  const engine = mk(dir);
  assert.deepEqual(trackerSweep(engine, openOf(issues)), []);
  assert.deepEqual(trackerSweep(engine, openOf(issues)), []);
  assert.equal(issues[1].state, "open");
  assert.match(issues[1].body, /\[x\] #2/, "boxes are ticked");
  assert.equal(gh.comments.length, 1);
  assert.match(gh.comments[0].body, /apm:epic-exit/);
  assert.match(gh.comments[0].body, /#2/);
  assert.equal(cards(engine).length, 1);
  assert.equal(cards(engine)[0].maintainerOnly, true);
  assert.deepEqual(gh.calls, [], "no close call");
  // A new engine state: the comment is found on GitHub, so it is not posted again; the card is new.
  const fresh = engineFor(t, []).dir;
  const engine2 = mk(fresh);
  trackerSweep(engine2, openOf(issues));
  assert.equal(gh.comments.length, 1);
  assert.equal(cards(engine2).length, 1);
  // The merge cascade stops at the held epic.
  assert.deepEqual(closeFinishedTracker(gh, 2, { body: "Part of #1." }), []);
  assert.equal(issues[1].state, "open");
});

test("#2938 AC-3: keep and close answers; no new card after either", async (t) => {
  for (const option of ["keep", "close-epic"]) {
    const { dir } = engineFor(t, []);
    const issues = exitTree();
    const gh = exitGh(issues);
    const engine = { gh, mergeGh: gh, dir, state: filesState(dir), config, store: null, now: () => Date.now() };
    trackerSweep(engine, openOf(issues));
    const [d] = cards(engine);
    decide(dir, d.id, option, { by: "alice" });
    await askStep(engine, openOf(issues));
    assert.equal(readDecision(dir, d.id).answer.applied.what, option);
    assert.equal(issues[1].state, option === "close-epic" ? "closed" : "open", option);
    assert.equal(gh.comments.filter((c) => /apm:done/.test(c.body)).length, option === "close-epic" ? 1 : 0);
    assert.deepEqual(gh.states, option === "close-epic" ? [1] : [], "state labels clear only on close");
    trackerSweep(engine, openOf(issues));
    assert.equal(cards(engine).length, 1, `no second card after ${option}`);
    assert.equal(gh.comments.filter((c) => /apm:epic-exit -->/.test(c.body)).length, 1);
    assert.equal(gh.comments.filter((c) => /apm:epic-exit-answered/.test(c.body)).length, option === "keep" ? 1 : 0, "keep leaves a marker on GitHub");
  }
});

test("#2938 AC-4/5: an epic without the section and a tracker without Epic close; a Manual epic is untouched", (t) => {
  const cases = [
    ["no section", { body: `Epic.\n\n${box(2, "a")}` }, true],
    ["no Epic label", { labels: [] }, true],
    ["Manual", { labels: [{ name: "Epic" }, { name: "Manual" }] }, false],
  ];
  for (const [name, patch, closes] of cases) {
    const { dir } = engineFor(t, []);
    const issues = exitTree(patch);
    const gh = exitGh(issues);
    const engine = { gh, dir, state: filesState(dir), now: () => Date.now() };
    trackerSweep(engine, openOf(issues));
    assert.equal(issues[1].state, closes ? "closed" : "open", name);
    assert.equal(gh.comments.some((c) => /apm:epic-exit/.test(c.body)), false, name);
    assert.equal(cards(engine).length, 0, name);
  }
});

test("the cascade holds a fresh epic with no comment and no card; the next sweep posts one comment and opens one card", (t) => {
  const { dir } = engineFor(t, []);
  const issues = exitTree();
  const gh = exitGh(issues);
  const engine = { gh, dir, state: filesState(dir), now: () => Date.now() };
  assert.deepEqual(closeFinishedTracker(gh, 2, { body: "Part of #1." }), []);
  assert.equal(issues[1].state, "open");
  assert.equal(gh.comments.length, 0);
  assert.equal(cards(engine).length, 0);
  trackerSweep(engine, openOf(issues));
  assert.equal(gh.comments.length, 1);
  assert.match(gh.comments[0].body, /apm:epic-exit -->/);
  assert.equal(cards(engine).length, 1);
  assert.equal(issues[1].state, "open");
});

test("a kept epic opens no card after the answered card is gone from the engine state (pruned)", async (t) => {
  const { dir } = engineFor(t, []);
  const issues = exitTree();
  const gh = exitGh(issues);
  const engine = { gh, mergeGh: gh, dir, state: filesState(dir), config, store: null, now: () => Date.now() };
  trackerSweep(engine, openOf(issues));
  decide(dir, cards(engine)[0].id, "keep", { by: "alice" });
  await askStep(engine, openOf(issues));
  const pruned = engineFor(t, []).dir;
  trackerSweep({ gh, dir: pruned, state: filesState(pruned), now: () => Date.now() }, openOf(issues));
  assert.equal(decisionsAll(filesState(pruned)).length, 0, "no second card on a state without the old card");
  assert.equal(gh.comments.filter((c) => /apm:epic-exit -->/.test(c.body)).length, 1);
});

test("a close answer with an item that is no longer closed closes nothing and asks again", async (t) => {
  const { dir } = engineFor(t, []);
  const issues = exitTree();
  const gh = exitGh(issues);
  const engine = { gh, mergeGh: gh, dir, state: filesState(dir), config, store: null, now: () => Date.now() };
  trackerSweep(engine, openOf(issues));
  const [d] = cards(engine);
  issues[2].state = "open";
  decide(dir, d.id, "close-epic", { by: "alice" });
  await askStep(engine, openOf(issues));
  assert.equal(issues[1].state, "open");
  assert.equal(readDecision(dir, d.id).status, "open", "the card is open again");
  assert.equal(gh.comments.some((c) => /apm:done/.test(c.body)), false);
  issues[2].state = "closed";
  decide(dir, d.id, "close-epic", { by: "alice" });
  await askStep(engine, openOf(issues));
  assert.equal(issues[1].state, "closed", "the second answer closes it");
});
