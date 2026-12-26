import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { pool, promote } from "../workflow/lib/ops.mjs";
import { backlogCandidates } from "../workflow/lib/protocol.mjs";
import { backlogBudget } from "../workflow/lib/engine/quota.mjs";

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
    issue(2, ["Ready", "Size:S"]),
    issue(3, ["Backlog"]),
    issue(4, ["Backlog"]),
    issue(5, ["Backlog"], "Bug", "Depends on #1"),
    issue(6, ["Backlog"], null),
    issue(7, ["Backlog", "Area:design"]),
    issue(8, ["Backlog", "Size:L"]),
  ];
  const got = backlogCandidates(issues, opts(issues, { skip: new Set([3]), linked: new Set([4]) }));
  assert.deepEqual(got.map((c) => [c.issue.number, c.plan]), [[1, false], [8, true]]);
  assert.equal(got[0].why, "Priority:P1, then lowest issue number");
  // The dependency is closed: issue 5 qualifies. Without issueTypes the untyped issue 6 does too. Size does not rank.
  const closed = backlogCandidates(issues, opts(issues, { open: new Set([5, 6]), skip: new Set([3]), linked: new Set([4]), issueTypes: [] }));
  assert.deepEqual(closed.map((c) => c.issue.number), [1, 5, 6, 8]);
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

test("backlog: priority, then lowest issue number; type and size do not change the rank", () => {
  const issues = [
    issue(10, ["Backlog", "Priority:P1", "Size:S"], "Task"),
    issue(11, ["Backlog", "Priority:P1", "Size:M"]),
    issue(12, ["Backlog", "Priority:P1", "Size:S"]),
    issue(13, ["Backlog", "Size:S"]),
    issue(14, ["Backlog", "Priority:P0", "Size:L"], "Feature"),
    issue(9, ["Backlog", "Priority:P1", "Size:S"]),
    issue(15, ["Backlog", "Priority:P1"], "Feature"),
  ];
  assert.deepEqual(backlogCandidates(issues, opts(issues)).map((c) => c.issue.number), [14, 9, 10, 11, 12, 15, 13]);
  assert.deepEqual(backlogCandidates(issues, opts(issues)).map((c) => c.rank), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(backlogCandidates(issues, opts(issues))[0].why, "Priority:P0, then lowest issue number");
});

const quotaOn = { ...config, quota: { enabled: true, pausePercent: 90 } };

test("backlog: Paseo usage below quotaPercent opens Backlog; unknown usage or the guard off leaves the cap only", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const usage = (used) => ({ v: 1, at: new Date(now).toISOString(), providers: { claude: { status: "available", fetchedAt: new Date(now - 60_000).toISOString(), windows: [{ id: "five_hour", label: "5h", usedPct: used, resetsAt: "2026-12-06T15:00:00Z" }], error: null } } });
  assert.equal(backlogBudget({ ...config, dispatch: { ...config.dispatch, backlog: { ...config.dispatch.backlog, enabled: false } } }, usage(10), now).ok, false);
  assert.deepEqual(backlogBudget(config, null, now), { ok: true, note: "claude: guard off, below 70% for Backlog work" });
  assert.deepEqual(backlogBudget(quotaOn, usage(50), now), { ok: true, note: "claude: 5h 50%, below 70% for Backlog work" });
  assert.deepEqual(backlogBudget(quotaOn, usage(75), now), { ok: false, note: "every implementer provider at or above 70% (claude: 5h 75% >= 70%, resets 2026-12-06T15:00:00Z)" });
  // No report, or one older than an hour: unknown, so only the cap applies.
  assert.equal(backlogBudget(quotaOn, null, now).ok, true);
  assert.equal(backlogBudget(quotaOn, usage(99), now + 2 * 3600_000).ok, true);
  // startWorkPercent lower than backlog.quotaPercent tightens the limit; a paused provider is unavailable.
  const frugal = { ...quotaOn, quota: { ...quotaOn.quota, startWorkPercent: 60 } };
  assert.equal(backlogBudget(frugal, usage(65), now).ok, false);
  assert.equal(backlogBudget(frugal, usage(50), now).ok, true);
  assert.equal(backlogBudget(quotaOn, usage(20), now, { pausedProviders: { claude: "cooldown" } }).ok, false);

  // Weekly window at 77%-91% stops Backlog promotion while session window is low.
  const withWeekly = (session, weekly) => ({
    v: 1,
    at: new Date(now).toISOString(),
    providers: {
      claude: {
        status: "available",
        fetchedAt: new Date(now - 60_000).toISOString(),
        windows: [
          { id: "five_hour", label: "5h", usedPct: session, resetsAt: "2026-12-06T15:00:00Z" },
          { id: "seven_day", label: "7d", usedPct: weekly, resetsAt: "2026-12-12T15:00:00Z" },
        ],
        error: null,
      },
    },
  });
  assert.equal(backlogBudget(quotaOn, withWeekly(20, 77), now).ok, false);
  assert.match(backlogBudget(quotaOn, withWeekly(20, 91), now).note, /7d 91% >= 70%/);
  assert.equal(backlogBudget(quotaOn, withWeekly(20, 69), now).ok, true);

  // A pending turn leaves too little room for the next promotion.
  assert.equal(backlogBudget(quotaOn, withWeekly(61, 30), now, { runs: [] }).ok, true);
  const running = [{ run: "r1", state: "running", role: "implementer", provider: "claude" }];
  const withRunning = backlogBudget(quotaOn, withWeekly(61, 30), now, { runs: running });
  assert.equal(withRunning.ok, false);
  assert.match(withRunning.note, /estimate 5% .* >= 70%/);

  // Model-specific Fable weekly window at 75% does not block Backlog when claude does not use a Fable model,
  // but still blocks at 100%, or at 75% when claude's configured models include Fable.
  const withFable = (fablePct) => ({
    v: 1,
    at: new Date(now).toISOString(),
    providers: {
      claude: {
        status: "available",
        fetchedAt: new Date(now - 60_000).toISOString(),
        windows: [
          { id: "five_hour", label: "5h", usedPct: 20, resetsAt: "2026-12-06T15:00:00Z" },
          { id: "seven_day", label: "7d", usedPct: 30, resetsAt: "2026-12-12T15:00:00Z" },
          { id: "weekly_model_fable", label: "Weekly · Fable", usedPct: fablePct, resetsAt: "2026-12-12T15:00:00Z" },
        ],
        error: null,
      },
    },
  });
  assert.equal(backlogBudget(quotaOn, withFable(75), now).ok, true, "high Fable weekly does not stop non-Fable claude Backlog");
  assert.equal(backlogBudget(quotaOn, withFable(100), now).ok, false, "exhausted 100% Fable weekly still blocks");
  const fableCfg = { ...quotaOn, providers: { ...quotaOn.providers, claude: { ...(quotaOn.providers?.claude || {}), tiers: { standard: "claude-fable" } } } };
  assert.equal(backlogBudget(fableCfg, withFable(75), now).ok, false, "Fable model bills to Fable weekly window at Backlog limit");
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

test("pool: a Ready epic is no pick, holds no capacity and is named in a note", () => {
  const issues = [issue(1, ["Ready", "Epic"]), issue(2, ["Ready", "Size:S"])];
  const small = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 4 } } };
  const out = pool(small, fakeGh(issues), { ok: false, note: "off" });
  assert.deepEqual(out.items, ["#2 t2"]);
  assert.deepEqual(out.notes.slice(0, 2), ["capacity: 4 of 4 free (0 Working)", "Ready skipped: #1: epic"]);
});

test("pool: Ready, then ranked Backlog up to the capacity left, with the reason", () => {
  const issues = [issue(1, ["Ready"]), issue(2, ["Working"]), issue(3, ["Backlog", "Size:S"]), issue(4, ["Backlog", "Priority:P0", "Size:L"]), issue(5, ["Backlog"]), issue(6, ["Backlog"])];
  const gh = fakeGh(issues, [{ headRefName: `${config.branchPrefix}6` }]);
  const small = { ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 4 } } };
  const out = pool(small, gh, { ok: true, note: "quota guard off, cap only" });
  // An issue without a Size label is marked: its model would come from models.default.
  assert.deepEqual(out.items, ["#1 t1 [no Size label]", "#4 (from Backlog, plan and split first, rank 1: Priority:P0, then lowest issue number) t4", "#3 (from Backlog, rank 2: no priority, then lowest issue number) t3"]);
  assert.deepEqual(out.notes, ["capacity: 3 of 4 free (1 Working)", "Backlog: up to 2, quota guard off, cap only"]);
  assert.deepEqual(pool(small, gh, { ok: false, note: "quota 5h 80%, at or above 70%" }).items, ["#1 t1 [no Size label]"]);
  assert.match(pool({ ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 2 } } }, gh, { ok: true, note: "x" }).notes[1], /no capacity left after Ready/);
  // A mode label picks the model alone, so it is not marked.
  assert.deepEqual(pool(small, fakeGh([issue(1, ["Ready", "Design"])]), { ok: true, note: "x" }).items, ["#1 t1"]);
  // A Ready issue waiting on an open one holds no capacity.
  const waiting = fakeGh([issue(1, ["Ready"], "Bug", "Depends on #2"), issue(2, ["Working"]), issue(3, ["Backlog"])]);
  assert.deepEqual(pool({ ...config, dispatch: { ...config.dispatch, capacity: { ...config.dispatch.capacity, implementer: 2 } } }, waiting, { ok: true, note: "x" }).items, ["#1 t1 (waiting on #2) [no Size label]", "#3 (from Backlog, rank 1: no priority, then lowest issue number) t3 [no Size label]"]);
});

test("promote: label move plus one apm:promoted line, candidates only", () => {
  const gh = fakeGh([issue(3, ["Backlog", "Priority:P1", "Size:S"]), issue(4, ["Backlog", "Size:L"]), issue(5, ["Triage"])]);
  promote(config, gh, 3, "[claude] ");
  assert.deepEqual(gh.calls, [["state", 3, "Ready"], ["comment", 3, "<!-- apm:promoted -->\n[claude] Picked from Backlog with capacity free; rank 1 of 2: Priority:P1, then lowest issue number."]]);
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

test("pool: Ready in queue order from newest-first input, waiting issues last and marked", () => {
  const issues = [issue(9, ["Ready"]), issue(8, ["Ready", "Priority:P0"], "Bug", "Depends on #7"), issue(7, ["Ready", "Priority:P1"]), issue(6, ["Ready", "Priority:P0"])];
  const out = pool(config, fakeGh(issues), { ok: false, note: "off" });
  assert.deepEqual(out.items.map((x) => x.slice(0, 2)), ["#6", "#7", "#9", "#8"]);
  assert.match(out.items[3], /^#8 t8 \(waiting on #7\)/);
});

test("backlog type diagnostics: untyped P1 is excluded with reason and remedy, pool names it", async () => {
  const { typeProblem, backlogTypeExclusions, typeReasonText } = await import("../workflow/lib/protocol.mjs");
  const { checkIssues } = await import("../workflow/lib/labels.mjs");
  const { normalizeIssue } = await import("../workflow/lib/engine/snapshot.mjs");
  const types = ["Bug", "Feature", "Task"];
  const issues = [
    issue(1, ["Backlog", "Priority:P1"], null),
    issue(2, ["Backlog", "Priority:P3"], "Bug"),
  ];
  const o = (list, over = {}) => opts(list, { ...over, issueTypes: types, exclude: [] });
  assert.deepEqual(backlogCandidates(issues, o(issues)).map((c) => c.issue.number), [2]);
  const excluded = backlogTypeExclusions(issues, o(issues));
  assert.equal(excluded.length, 1);
  assert.equal(excluded[0].issue.number, 1);
  assert.equal(excluded[0].priority, "Priority:P1");
  assert.equal(excluded[0].reason, "missing");
  assert.equal(excluded[0].remedy, "set one of Bug, Feature, Task");
  assert.match(typeReasonText({ reason: "missing" }, types), /issue type missing/);
  const gh = fakeGh(issues, []);
  const out = pool({ ...config, issueTypes: types, dispatch: { ...config.dispatch, backlog: { ...config.dispatch.backlog, exclude: [] } } }, gh, { ok: true, note: "quota guard off, cap only" });
  assert.deepEqual(out.items.map((x) => x.slice(0, 2)), ["#2"]);
  assert.ok(out.notes.some((n) => n.includes("Backlog excluded: #1 (Priority:P1)") && n.includes("issue type missing") && n.includes("set one of Bug, Feature, Task")), JSON.stringify(out.notes));
  assert.throws(() => promote({ ...config, issueTypes: types, dispatch: { ...config.dispatch, backlog: { ...config.dispatch.backlog, exclude: [] } } }, fakeGh(issues, []), 1), /issue type missing/);
  assert.ok(checkIssues([{ number: 1, state: "open", labels: ["Backlog"], type: null, pr: false, comments: [] }], { labels: config.labels, issueTypes: types }).some((p) => p.includes("issue type missing")));
  assert.ok(checkIssues([{ number: 2, state: "open", labels: ["Backlog"], type: "Weird", pr: false, comments: [] }], { labels: config.labels, issueTypes: types }).some((p) => p.includes('"Weird"') && p.includes("is not one of")));
  assert.ok(checkIssues([{ number: 3, state: "open", labels: ["Backlog"], type: undefined, pr: false, comments: [] }], { labels: config.labels, issueTypes: types }).some((p) => p.includes("unavailable")));
  assert.deepEqual(typeProblem({ type: undefined }, types), { reason: "unavailable", type: null });
  assert.deepEqual(typeProblem({ type: null }, types), { reason: "missing", type: null });
  assert.deepEqual(typeProblem({ type: "Weird" }, types), { reason: "unsupported", type: "Weird" });
  assert.deepEqual(typeProblem({ type: { name: "Bug" } }, types), null);
  assert.equal(normalizeIssue({ number: 1, title: "t", labels: { nodes: [] }, author: null, createdAt: "2026-01-01", updatedAt: "2026-01-01" }, { withType: false }).type, undefined);
});

test("backlog type diagnostics: excluded line stays when budget or capacity stops Backlog, and clears after the fix", async () => {
  const { backlogTypeExclusions } = await import("../workflow/lib/protocol.mjs");
  const types = ["Bug", "Feature", "Task"];
  const base = { ...config, issueTypes: types, dispatch: { ...config.dispatch, backlog: { ...config.dispatch.backlog, exclude: [] } } };
  const issues = [issue(1, ["Backlog", "Priority:P1"], null), issue(2, ["Backlog", "Priority:P3"], "Bug")];
  const noBudget = pool(base, fakeGh(issues, []), { ok: false, note: "quota 5h 80%, at or above 70%" });
  assert.deepEqual(noBudget.items.map((x) => x.slice(0, 2)), []);
  assert.ok(noBudget.notes.some((n) => n.includes("#1") && n.includes("issue type missing")));
  const noRoom = pool({ ...base, dispatch: { ...base.dispatch, capacity: { ...base.dispatch.capacity, implementer: 1 } } }, fakeGh([issue(9, ["Ready"]), ...issues], []), { ok: true, note: "x" });
  assert.ok(noRoom.notes.some((n) => n.includes("#1") && n.includes("issue type missing")));
  const fixed = [issue(1, ["Backlog", "Priority:P1"], "Bug"), issue(2, ["Backlog", "Priority:P3"], "Bug")];
  assert.deepEqual(backlogTypeExclusions(fixed, opts(fixed, { issueTypes: types, exclude: [] })), []);
  const out = pool(base, fakeGh(fixed, []), { ok: true, note: "x" });
  assert.deepEqual(out.items.map((x) => x.slice(0, 2)), ["#1", "#2"]);
  assert.ok(!out.notes.some((n) => n.startsWith("Backlog excluded")));
  const emptyTypes = pool({ ...base, issueTypes: [] }, fakeGh(issues, []), { ok: true, note: "x" });
  assert.ok(!emptyTypes.notes.some((n) => n.startsWith("Backlog excluded")));
});
  assert.equal(backlogBudget(quotaOn, withWeekly(65, 30), now).ok, false);
