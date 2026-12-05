import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { nextJob, promoteBlocked } from "../workflow/lib/dispatch.mjs";
import { pool, promote } from "../workflow/lib/ops.mjs";
import { backlogCandidates } from "../workflow/lib/protocol.mjs";
import { stateDir } from "../workflow/lib/state.mjs";
import { backlogBudget } from "../workflow/lib/watch.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const withArea = template.replace(/^labels:\n/m, 'labels:\n  - {name: "Area:design", group: area, color: "FFFFFF"}\n');
// A non-git root, so the state directory is local/<name> under a temporary XDG_STATE_HOME.
process.env.XDG_STATE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "apm-state-"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repo-"));
const base = { ...parseConfig(withArea.replace("[octocat]", "[alice]")).config, root };
const config = { ...base, dispatch: { ...base.dispatch, backlog: { ...base.dispatch.backlog, exclude: ["Area:design"] } } };
// Opened by the maintainer unless `user` says otherwise.
const issue = (number, labels, type = "Bug", body = "", user = { login: "alice", type: "User" }) => ({ number, title: `t${number}`, labels: labels.map((name) => ({ name })), type: type && { name: type }, body, user });
const opts = (issues, over = {}) => ({ open: new Set(issues.map((i) => i.number)), dependsPattern: config.dependsPattern, catalog: config.labels, issueTypes: config.issueTypes, exclude: ["Area:design"], trust: config, ...over });

test("backlog: eligibility is labels, body and lists only", () => {
  const issues = [
    issue(1, ["Backlog", "Priority:P1", "Size:S"]),
    issue(2, ["PendingPick", "Size:S"]),
    issue(3, ["Backlog"]),
    issue(4, ["Backlog"]),
    issue(5, ["Backlog"], "Bug", "Depends on #1"),
    issue(6, ["Backlog"], null),
    issue(7, ["Backlog", "Area:design"]),
    issue(8, ["Backlog", "Size:L"]),
  ];
  const got = backlogCandidates(issues, opts(issues, { skip: new Set([3]), linked: new Set([4]) }));
  assert.deepEqual(got.map((c) => [c.issue.number, c.plan]), [[1, false], [8, true]]);
  assert.equal(got[0].why, "Priority:P1, Bug, Size:S");
  // The dependency is closed: #5 qualifies. Without issueTypes the untyped #6 does too. No size sorts after Size:L.
  const closed = backlogCandidates(issues, opts(issues, { open: new Set([5, 6]), skip: new Set([3]), linked: new Set([4]), issueTypes: [] }));
  assert.deepEqual(closed.map((c) => c.issue.number), [1, 8, 5, 6]);
  assert.throws(() => backlogCandidates(issues, { ...opts(issues), catalog: undefined }), /label catalog/);
});

test("backlog: only trusted work, by author or by who last added Backlog", () => {
  const stranger = { login: "mallory", type: "User" };
  const issues = [
    issue(1, ["Backlog"]), // the maintainer opened it
    issue(2, ["Backlog"], "Bug", "", stranger), // a maintainer moved it to Backlog
    issue(3, ["Backlog"], "Bug", "", stranger), // the App moved it to Backlog
    issue(4, ["Backlog"], "Bug", "", stranger), // the stranger labeled it themselves
    issue(5, ["Backlog"], "Bug", "", { login: "agent-app[bot]", type: "Bot" }), // the App opened it
    issue(6, ["Triage"], "Bug", "", stranger),
  ];
  const by = { 2: { login: "Alice", bot: false }, 3: { login: "agent-app[bot]", bot: true }, 4: { login: "mallory", bot: false } };
  const asked = [];
  const labeler = (n) => (asked.push(n), by[n] ?? null);
  const human = backlogCandidates(issues, opts(issues, { labeler }));
  assert.deepEqual(human.map((c) => c.issue.number), [1, 2]);
  assert.deepEqual(asked, [2, 3, 4, 5]); // events are read only for issues not opened by a maintainer
  const app = backlogCandidates(issues, opts(issues, { labeler, trust: { ...config, identity: "app", appSlug: "agent-app" } }));
  assert.deepEqual(app.map((c) => c.issue.number), [1, 2, 3, 5]);
  const otherApp = backlogCandidates(issues, opts(issues, { labeler, trust: { ...config, identity: "app", appSlug: "other-app" } }));
  assert.deepEqual(otherApp.map((c) => c.issue.number), [1, 2]); // another bot is not trusted
  assert.deepEqual(backlogCandidates(issues, opts(issues)).map((c) => c.issue.number), [1]); // no labeler: authors only
  assert.throws(() => backlogCandidates(issues, { ...opts(issues), trust: undefined }), /trust/);
});

test("backlog: priority, then type order, then smaller size, then oldest", () => {
  const issues = [
    issue(10, ["Backlog", "Priority:P1", "Size:S"], "Task"),
    issue(11, ["Backlog", "Priority:P1", "Size:M"]),
    issue(12, ["Backlog", "Priority:P1", "Size:S"]),
    issue(13, ["Backlog", "Size:S"]),
    issue(14, ["Backlog", "Priority:P0", "Size:L"], "Feature"),
    issue(9, ["Backlog", "Priority:P1", "Size:S"]),
    issue(15, ["Backlog", "Priority:P1"], "Feature"),
  ];
  assert.deepEqual(backlogCandidates(issues, opts(issues)).map((c) => c.issue.number), [14, 9, 12, 11, 15, 10, 13]);
});

const writeQuota = (usedPercent, extra = {}) => fs.writeFileSync(path.join(stateDir(root), "quota.json"), JSON.stringify({ windows: [{ name: "5h", usedPercent }], ...extra, readAt: Date.now() }));
const quotaOn = { ...config, quota: { enabled: true, pausePercent: 90 } };

test("backlog: quota gate below quotaPercent, cap only when unknown", () => {
  const dir = stateDir(root);
  assert.deepEqual(backlogBudget({ ...config, dispatch: { ...config.dispatch, backlog: { ...config.dispatch.backlog, enabled: false } } }, dir).ok, false);
  assert.deepEqual(backlogBudget(config, dir), { ok: true, note: "quota guard off, cap only" });
  writeQuota(50);
  assert.deepEqual(backlogBudget(quotaOn, dir), { ok: true, note: "quota 5h 50%, below 70%" });
  writeQuota(75);
  assert.deepEqual(backlogBudget(quotaOn, dir), { ok: false, note: "quota 5h 75%, at or above 70%" });
  writeQuota(0, { error: "limit reached" });
  assert.equal(backlogBudget(quotaOn, dir).ok, false);
  fs.rmSync(path.join(dir, "quota.json"));
  // A provider without a quota reader: unreadable, so only the cap applies.
  const noReader = { ...quotaOn, dispatch: { ...quotaOn.dispatch, provider: "plain" }, providers: { plain: { command: ["plain", "{prompt}"] } } };
  assert.deepEqual(backlogBudget(noReader, dir), { ok: true, note: "quota unreadable, cap only" });
});

test("backlog: config defaults and validation", () => {
  assert.deepEqual(base.dispatch.backlog, { enabled: true, quotaPercent: 70, maxPerRun: null, exclude: [] });
  const withBacklog = (backlog) => {
    const doc = YAML.parse(withArea.replace("[octocat]", "[alice]"));
    doc.dispatch.backlog = backlog;
    return parseConfig(YAML.stringify(doc));
  };
  const { errors } = withBacklog({ enabled: "yes-please", quotaPercent: 0, maxPerRun: 0, exclude: ["Area:nope"] });
  for (const re of [/backlog.enabled/, /backlog.quotaPercent/, /backlog.maxPerRun/, /"Area:nope" is not in labels; list the repository's own labels there with group custom or area/]) assert.ok(errors.some((e) => re.test(e)), re);
  const partial = withBacklog({ exclude: ["Area:design"] });
  assert.deepEqual(partial.errors, []);
  assert.deepEqual(partial.config.dispatch.backlog, { enabled: true, quotaPercent: 70, maxPerRun: null, exclude: ["Area:design"] });
});

test("dispatch: Backlog only when PendingPick has nothing ready, never the largest size", () => {
  const s = { prs: [], blocked: [], waiting: [], unanswered: [] };
  const ready = [{ number: 6, labels: [{ name: "Size:S" }] }];
  const backlog = [{ issue: { number: 20 }, plan: true, why: "Size:L" }, { issue: { number: 21 }, plan: false, why: "Bug" }];
  assert.equal(nextJob({ ...s, ready, backlog }, {}, config).phase, "implement");
  assert.deepEqual(nextJob({ ...s, ready: [], backlog }, {}, config), { phase: "promote", issue: 21, why: "Bug" });
  assert.equal(nextJob({ ...s, ready: [], backlog: backlog.slice(0, 1) }, {}, config), null);
});

test("dispatch: a promotion counts Working issues against the cap, like pool", () => {
  const ok = { ok: true, note: "quota guard off, cap only" };
  const cap = { ...config, dispatch: { ...config.dispatch, maxImplementers: 2, backlog: { ...config.dispatch.backlog, maxPerRun: null } } };
  assert.equal(promoteBlocked({ working: 1 }, 0, ok, cap), null);
  assert.equal(promoteBlocked({ working: 2 }, 0, ok, cap), "Backlog not used: 2 of 2 implementers Working");
  assert.equal(promoteBlocked({ working: 0 }, 2, ok, cap), "2 Backlog issue(s) promoted this run");
  assert.equal(promoteBlocked({ working: 0 }, 0, { ok: false, note: "quota 5h 80%, at or above 70%" }, cap), "Backlog not used: quota 5h 80%, at or above 70%");
});

const fakeGh = (issues, prs = []) => {
  const calls = [];
  return {
    calls,
    openIssues: () => issues,
    openPrs: () => prs,
    setState: (n, _states, to) => calls.push(["state", n, to]),
    comment: (n, body) => calls.push(["comment", n, body]),
    labeler: () => null,
  };
};

test("pool: PendingPick, then ranked Backlog up to the capacity left, with the reason", () => {
  const issues = [issue(1, ["PendingPick"]), issue(2, ["Working"]), issue(3, ["Backlog", "Size:S"]), issue(4, ["Backlog", "Priority:P0", "Size:L"]), issue(5, ["Backlog"]), issue(6, ["Backlog"])];
  const gh = fakeGh(issues, [{ headRefName: `${config.branchPrefix}6` }]);
  const small = { ...config, dispatch: { ...config.dispatch, maxImplementers: 4 } };
  const out = pool(small, gh, { ok: true, note: "quota guard off, cap only" });
  // An issue without a Size label is marked: its model would come from models.default.
  assert.deepEqual(out.items, ["#1 t1 [no Size label]", "#4 (from Backlog, plan and split first: Priority:P0, Bug, Size:L) t4", "#3 (from Backlog: Bug, Size:S) t3"]);
  assert.deepEqual(out.notes, ["capacity: 3 of 4 free (1 Working)", "Backlog: up to 2, quota guard off, cap only"]);
  assert.deepEqual(pool(small, gh, { ok: false, note: "quota 5h 80%, at or above 70%" }).items, ["#1 t1 [no Size label]"]);
  assert.match(pool({ ...config, dispatch: { ...config.dispatch, maxImplementers: 2 } }, gh, { ok: true, note: "x" }).notes[1], /no capacity left after PendingPick/);
  // A mode label picks the model alone, so it is not marked.
  assert.deepEqual(pool(small, fakeGh([issue(1, ["PendingPick", "Design"])]), { ok: true, note: "x" }).items, ["#1 t1"]);
  // A PendingPick issue waiting on an open one holds no capacity.
  const waiting = fakeGh([issue(1, ["PendingPick"], "Bug", "Depends on #2"), issue(2, ["Working"]), issue(3, ["Backlog"])]);
  assert.deepEqual(pool({ ...config, dispatch: { ...config.dispatch, maxImplementers: 2 } }, waiting, { ok: true, note: "x" }).items, ["#1 t1 [no Size label]", "#3 (from Backlog: Bug) t3 [no Size label]"]);
});

test("promote: label move plus one apm:promoted line, candidates only", () => {
  const gh = fakeGh([issue(3, ["Backlog", "Priority:P1", "Size:S"]), issue(4, ["Backlog", "Size:L"]), issue(5, ["Triage"])]);
  promote(config, gh, 3, "[claude] ");
  assert.deepEqual(gh.calls, [["state", 3, "PendingPick"], ["comment", 3, "<!-- apm:promoted -->\n[claude] Picked from Backlog with capacity free; rank inputs: Priority:P1, Bug, Size:S."]]);
  assert.throws(() => promote(config, gh, 4), /planner/);
  assert.throws(() => promote(config, gh, 5), /not a Backlog candidate/);
});

test("config: identity app needs the App's slug", () => {
  const doc = YAML.parse(withArea.replace("[octocat]", "[alice]"));
  doc.identity = "app";
  assert.ok(parseConfig(YAML.stringify(doc)).errors.some((e) => e.startsWith("appSlug:")));
  doc.appSlug = "agent-app";
  assert.deepEqual(parseConfig(YAML.stringify(doc)).errors, []);
});

test("gh.labeler reads every page of events, newest labeled wins, once per run", async () => {
  const { makeGh } = await import("../workflow/lib/github.mjs");
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "apm-gh-"));
  const log = path.join(bin, "calls.txt");
  const labeled = (login, type = "User") => ({ event: "labeled", label: { name: "Backlog" }, actor: { login, type } });
  // --paginate --slurp: one array per page; the maintainer's label is on page 2, after 100 older events.
  const pages = [[labeled("mallory"), ...Array.from({ length: 99 }, () => ({ event: "commented" }))], [labeled("alice"), { event: "labeled", label: { name: "Size:S" }, actor: { login: "bob" } }]];
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\ncat ${JSON.stringify(path.join(bin, "pages.json"))}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "pages.json"), JSON.stringify(pages));
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  try {
    const gh = makeGh(root);
    assert.deepEqual(gh.labeler(7, "Backlog"), { login: "alice", bot: false });
    assert.deepEqual(gh.labeler(7, "Backlog"), { login: "alice", bot: false });
    const calls = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.equal(calls.length, 1);
    assert.match(calls[0], /issues\/7\/events.*--paginate --slurp/);
  } finally {
    process.env.PATH = oldPath;
  }
});
