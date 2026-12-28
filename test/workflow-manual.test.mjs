import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MANUAL_LABEL, MANUAL_LABEL_DEF } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { checkIssues, planSync } from "../workflow/lib/labels.mjs";
import { backlogCandidates, hasManualLabel, sizeChoice } from "../workflow/lib/protocol.mjs";
import { admit, gatherAdmitContext } from "../workflow/lib/engine/admit.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { pendingReviewJobs } from "../workflow/lib/engine/delivery.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { githubSignals, maintainerJobs, readQueue, readyFromSnapshot, tick } from "../workflow/lib/engine/tick.mjs";
import { adoptOrphans } from "../workflow/lib/engine/work-stops.mjs";
import { enqueueJobs, fill } from "../workflow/lib/engine/queue.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const repoExample = fs.readFileSync(path.join(KIT_ROOT, "..", ".github", "apm", "config.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude"], roles: {}, capacity: { implementer: 2 } } };
const ok = () => ({ available: true, detail: "ok" });
const ctxOf = (extra = {}) => ({ config, active: {}, activeRuns: [], providerStatus: ok, deferred: new Map(), held: [], issue: { labels: [], body: "" }, pr: null, openIssues: new Set(), ...extra });

test("Manual label: defined in kit template, repo example and config-schema, synced by planSync", () => {
  for (const [name, raw] of [["template", template], [".github/apm/config.yml", repoExample]]) {
    const { config: c, errors } = parseConfig(raw.replace("[octocat]", "[alice]"));
    assert.deepEqual(errors, [], name);
    const manual = c.labels.find((l) => l.name === MANUAL_LABEL);
    assert.deepEqual(manual, MANUAL_LABEL_DEF, name);
  }
  const { steps } = planSync([], config.labels);
  assert.ok(steps.some((s) => s.op === "create" && s.name === "Manual" && s.color === "5319E7"));
});

test("Manual label: allowed alongside Design/Explore in checkIssues and ignored in sizeChoice", () => {
  assert.deepEqual(checkIssues([
    { number: 1, state: "open", labels: ["Working", "Design", "Manual"], type: "Feature" },
    { number: 2, state: "open", labels: ["PendingReview", "Manual"], type: "Task", pr: true },
  ], config), []);
  assert.match(
    checkIssues([{ number: 3, state: "open", labels: ["Working", "Explore", "Design", "Manual"], type: "Task" }], config).join("\n"),
    /more than one mode: Explore, Design/,
  );
  const models = { S: "haiku", M: "sonnet", L: "opus", Design: "opus", default: "M" };
  assert.equal(sizeChoice({ labels: ["Size:L", "Manual"] }, models, config.labels).entry, "L");
  assert.equal(sizeChoice({ labels: ["Design", "Manual"] }, models, config.labels).entry, "Design");
  assert.equal(hasManualLabel({ labels: [{ name: "Manual" }] }), true);
  assert.equal(hasManualLabel({ labels: ["Working"] }), false);
});

test("backlogCandidates: excludes Manual issues from Backlog promotion", () => {
  const issues = [
    { number: 1, labels: ["Backlog", "Priority:P0", "Manual"], type: "Bug", user: { login: "alice", type: "User" }, body: "" },
    { number: 2, labels: ["Backlog", "Priority:P1"], type: "Feature", user: { login: "alice", type: "User" }, body: "" },
  ];
  const out = backlogCandidates(issues, {
    open: new Set([1, 2]),
    dependsPattern: config.dependsPattern,
    catalog: config.labels,
    issueTypes: config.issueTypes,
    trust: config,
  });
  assert.deepEqual(out.map((c) => c.issue.number), [2]);
});

test("readyFromSnapshot: excludes Ready issues carrying Manual", () => {
  const snap = {
    issues: [
      { number: 10, labels: [{ name: "Ready" }, { name: "Manual" }], body: "", updated_at: "2026-12-06T10:00:00Z" },
      { number: 11, labels: [{ name: "Ready" }], body: "", updated_at: "2026-12-06T10:00:00Z" },
    ],
    prs: [],
  };
  assert.deepEqual(readyFromSnapshot(snap, config).map((i) => i.number), [11]);
});

test("maintainerJobs: skips Manual issues and PRs for approve, feedback, design-ok and Blocked replies", () => {
  const SHA = "a".repeat(40);
  const snap = {
    defaultBranch: "main",
    issues: [
      { number: 1, title: "Manual issue", body: "", labels: [{ name: "PendingReview" }, { name: "Manual" }], items: [], complete: true },
      { number: 2, title: "Normal issue", body: "", labels: [{ name: "PendingReview" }], items: [], complete: true },
      { number: 3, title: "Manual blocked", body: "", labels: [{ name: "Blocked" }, { name: "Manual" }], items: [
        { body: "<!-- apm:blocked -->\nneed answer", at: "2026-12-06T09:00:00Z", login: "bot[bot]", bot: true },
        { body: "go ahead", at: "2026-12-06T09:30:00Z", login: "alice", bot: false },
      ], complete: true },
      { number: 4, title: "Manual design", body: "", labels: [{ name: "PendingDesign" }, { name: "Manual" }], items: [], complete: true },
    ],
    prs: [
      // Linked to Manual issue 1 (approved) -> skipped
      { number: 10, title: "PR 10", isDraft: false, headRefName: "agent/issue-1", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "APPROVED", author: { login: "bot" }, labels: [{ name: "PendingReview" }], comments: [], reviewItems: [{ body: "LGTM", at: "2026-12-06T09:10:00Z", login: "alice", bot: false, approved: true, commit: SHA }], headAt: "2026-12-06T09:00:00Z", complete: true },
      // PR itself carries Manual (feedback comment) -> skipped
      { number: 11, title: "PR 11", isDraft: false, headRefName: "agent/issue-2", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "", author: { login: "bot" }, labels: [{ name: "PendingReview" }, { name: "Manual" }], comments: [{ body: "Please rename foo", at: "2026-12-06T09:10:00Z", login: "alice", bot: false }], reviewItems: [], headAt: "2026-12-06T09:00:00Z", complete: true },
      // Accepted design draft linked to Manual issue 4 -> skipped
      { number: 12, title: "PR 12", isDraft: false, headRefName: "agent/issue-4", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "", author: { login: "bot" }, labels: [{ name: "PendingDesign" }], comments: [{ body: "<!-- apm:design-review -->\ndraft", at: "2026-12-06T09:00:00Z", login: "bot[bot]", bot: true }], reviewItems: [], headAt: "2026-12-06T09:00:00Z", complete: true },
      // Standalone non-manual approved PR -> no job either: an approval starts no agent, the engine merges
      { number: 13, title: "PR 13", isDraft: false, headRefName: "fix-typo", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "APPROVED", author: { login: "bot" }, labels: [{ name: "PendingReview" }], comments: [], reviewItems: [{ body: "LGTM", at: "2026-12-06T09:10:00Z", login: "alice", bot: false, approved: true, commit: SHA }], headAt: "2026-12-06T09:00:00Z", complete: true },
    ],
  };
  const jobs = maintainerJobs({ config, gh: {} }, snap, []);
  assert.deepEqual(jobs, []);
});

test("pendingReviewJobs (#587): no verifier for a Manual PR outside the branch scheme or one closing a Manual issue", () => {
  const SHA = "b".repeat(40);
  const snap = {
    issues: [{ number: 1, labels: [{ name: "Manual" }] }, { number: 2, labels: [] }],
    prs: [
      { number: 30, isDraft: false, headRefName: "fix/a", headRefOid: SHA, labels: [{ name: "PendingReview" }], closes: [1], comments: [], complete: true },
      { number: 31, isDraft: false, headRefName: "fix/b", headRefOid: SHA, labels: [{ name: "PendingReview" }, { name: "Manual" }], closes: [2], comments: [], complete: true },
    ],
  };
  assert.deepEqual(pendingReviewJobs({ config }, snap, []), []);
});

test("pendingReviewJobs (#587): a synced head with a waived verdict gets a verifier once Manual is gone", () => {
  const SHA = "b".repeat(40);
  const snap = {
    issues: [{ number: 2, labels: [] }],
    prs: [{ number: 31, isDraft: false, headRefName: "fix/b", headRefOid: SHA, labels: [{ name: "PendingReview" }], closes: [2], comments: [], complete: true }],
  };
  const merges = (verdict) => ({ 31: { approval: { by: "a", sha: SHA }, syncedHead: SHA, verdict } });
  assert.deepEqual(pendingReviewJobs({ config, merges: merges("approved without a verdict") }, snap, []).map((j) => j.pr), [31]);
  assert.deepEqual(pendingReviewJobs({ config, merges: merges("pass") }, snap, []), []);
});

test("pendingReviewJobs: skips PRs carrying Manual or linked to a Manual issue", () => {
  const SHA = "b".repeat(40);
  const snap = {
    issues: [
      { number: 1, labels: [{ name: "PendingReview" }, { name: "Manual" }] },
      { number: 2, labels: [{ name: "PendingReview" }] },
      { number: 3, labels: [{ name: "PendingReview" }] },
    ],
    prs: [
      { number: 20, isDraft: false, headRefName: "agent/issue-1", headRefOid: SHA, labels: [{ name: "PendingReview" }], comments: [], complete: true },
      { number: 21, isDraft: false, headRefName: "agent/issue-2", headRefOid: SHA, labels: [{ name: "PendingReview" }, { name: "Manual" }], comments: [], complete: true },
      { number: 22, isDraft: false, headRefName: "agent/issue-3", headRefOid: SHA, labels: [{ name: "PendingReview" }], comments: [], complete: true },
    ],
  };
  const jobs = pendingReviewJobs({ config }, snap, []);
  assert.deepEqual(jobs.map((j) => j.pr), [22]);
});

test("admit: refuses Manual issue/PR unless --force is passed; gatherAdmitContext reads PR labels", (t) => {
  const dIssue = admit({ role: "implementer", issue: 42 }, ctxOf({ issue: { number: 42, labels: [{ name: "Manual" }], body: "" } }));
  assert.equal(dIssue.ok, false);
  assert.ok(dIssue.reasons.includes("manual: #42 is managed manually"));

  const dPr = admit({ role: "verifier", issue: 42, pr: 99 }, ctxOf({ issue: { number: 42, labels: [], body: "" }, pr: { number: 99, labels: [{ name: "Manual" }] } }));
  assert.equal(dPr.ok, false);
  assert.ok(dPr.reasons.includes("manual: #99 is managed manually"));

  // Explicit --force overrides Manual.
  const dForcedIssue = admit({ role: "implementer", issue: 42, force: true }, ctxOf({ issue: { number: 42, labels: [{ name: "Manual" }], body: "" }, plan: { ok: true } }));
  assert.equal(dForcedIssue.ok, true, dForcedIssue.reasons.join("; "));
  const dForcedPr = admit({ role: "verifier", issue: 42, pr: 99, force: true }, ctxOf({ issue: { number: 42, labels: [], body: "" }, pr: { number: 99, labels: [{ name: "Manual" }] } }));
  assert.equal(dForcedPr.ok, true, dForcedPr.reasons.join("; "));

  // gatherAdmitContext fetches PR labels via gh when pr is not supplied, and resolves linked issue via head.ref.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-admit-manual-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gh = {
    json: (_cmd, p) => {
      if (p.endsWith("/pulls/99")) return { number: 99, labels: [{ name: "Manual" }], head: { ref: "agent/issue-42" } };
      if (p.endsWith("/pulls/100")) return { number: 100, labels: [], head: { ref: "agent/issue-43" } };
      if (p.endsWith("/issues/43")) return { number: 43, labels: [{ name: "Manual" }], body: "" };
      return { number: 42, labels: [], body: "" };
    },
  };
  const ctx = gatherAdmitContext(config, dir, { gh, job: { role: "verifier", issue: 42, pr: 99 }, providerStatus: ok });
  const dFromGh = admit({ role: "verifier", issue: 42, pr: 99 }, ctx);
  assert.equal(dFromGh.ok, false);
  assert.ok(dFromGh.reasons.includes("manual: #99 is managed manually"));
  const ctxLinked = gatherAdmitContext(config, dir, { gh, job: { role: "verifier", pr: 100 }, providerStatus: ok });
  const dLinked = admit({ role: "verifier", pr: 100 }, ctxLinked);
  assert.equal(dLinked.ok, false);
  assert.ok(dLinked.reasons.includes("manual: #43 is managed manually"));
});

test("stopManualWork & tick: cancels active non-forced run when Manual is added, keeps forced runs, skips orphans", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-manual-tick-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const now = () => clock;
  const mem = memoryBackend();

  // Start a normal running implementer on issue 7 and a forced running verifier on PR 70 (linked to issue 7).
  const normalHandle = await mem.create({ run: "r-normal", title: "Implementer", cwd: "/tmp/wt", prompt: "go", provider: "claude", model: "sonnet", labels: { "apm.repo": "acme/widgets", "apm.run": "r-normal" } });
  const forcedHandle = await mem.create({ run: "r-forced", title: "Verifier", cwd: "/tmp/wt", prompt: "verify", provider: "claude", model: "sonnet", labels: { "apm.repo": "acme/widgets", "apm.run": "r-forced" } });
  const r1 = runs.newRun({ run: "r-normal", repo: "acme/widgets", issue: 7, role: "implementer", backend: { ...normalHandle, kind: "memory" } }, clock);
  runs.createRun(dir, r1, clock);
  runs.transition(dir, "r-normal", "starting", {}, clock);
  runs.transition(dir, "r-normal", "running", {}, clock);

  const r2 = runs.newRun({ run: "r-forced", repo: "acme/widgets", issue: 7, pr: 70, role: "verifier", startedBy: { kind: "engine", force: true }, backend: { ...forcedHandle, kind: "memory" } }, clock);
  runs.createRun(dir, r2, clock);
  runs.transition(dir, "r-forced", "starting", {}, clock);
  runs.transition(dir, "r-forced", "running", {}, clock);

  const snap = {
    v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main",
    issues: [
      { number: 7, title: "Manual issue", body: "", labels: [{ name: "Working" }, { name: "Manual" }], items: [], complete: true },
      { number: 8, title: "Manual orphan", body: "", labels: [{ name: "Working" }, { name: "Manual" }], items: [], complete: true },
    ],
    prs: [
      { number: 70, title: "PR 70", isDraft: false, headRefName: "agent/issue-7", headRefOid: "c".repeat(40), baseRefName: "main", isCrossRepository: false, author: { login: "bot" }, labels: [{ name: "PendingReview" }], comments: [], reviewItems: [], complete: true },
    ],
  };
  writeSnapshot(dir, snap);

  // Also queue a non-forced job on issue 7 and a forced job on PR 70.
  enqueueJobs(dir, [{ role: "implementer", issue: 7, phase: "revise", pr: 70 }], clock);

  const engine = {
    dir, state: filesState(dir), config, repo: "acme/widgets", now, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: `work ${job.role}`, cwd: "/tmp/wt", title: "Work" }) },
    github: { refresh: () => ({ ...snap, at: new Date(clock).toISOString() }) },
    gh: {},
  };

  assert.deepEqual(adoptOrphans(engine, snap, runs.listRuns(dir)), []);
  const res = await tick(engine);
  assert.equal(res.manualStopped.length, 1);
  assert.equal(res.manualStopped[0].run, "r-normal");
  assert.equal(runs.readRun(dir, "r-normal").state, "cancelled");
  assert.match(runs.readRun(dir, "r-normal").note, /Manual label added/);
  assert.equal(runs.readRun(dir, "r-forced").state, "running");
  assert.ok(readEvents(dir, { kind: "run.cancel" }).some((e) => e.run === "r-normal" && e.reason === "Manual label added"));
  // Non-forced queued job on Manual issue 7 was refused and dropped from the queue.
  assert.equal(readQueue(dir).length, 0);
  assert.ok(res.refused.some((r) => r.job.issue === 7 && r.reasons.some((x) => x.includes("manual: #7 is managed manually"))));
});

test("githubSignals & fill: skips Manual items in scan() and refuses issue-only job when linked PR carries Manual", async (t) => {
  const SHA = "d".repeat(40);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-manual-fill-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clock = Date.parse("2026-12-06T10:00:00Z");
  const snap = {
    v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main",
    issues: [
      { number: 5, title: "Normal issue with Manual PR", body: "", labels: [{ name: "Working" }], items: [
        { body: "Please check", at: "2026-12-06T09:10:00Z", login: "alice", bot: false },
      ], complete: true },
    ],
    prs: [
      { number: 50, title: "PR 50", isDraft: false, headRefName: "agent/issue-5", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "APPROVED", author: { login: "bot" }, labels: [{ name: "PendingReview" }, { name: "Manual" }], comments: [], reviewItems: [{ body: "LGTM", at: "2026-12-06T09:10:00Z", login: "alice", bot: false, approved: true, commit: SHA }], headAt: "2026-12-06T09:00:00Z", complete: true },
    ],
  };
  const engine = { dir, state: filesState(dir), config, repo: "acme/widgets", now: () => clock, gh: {}, dryRun: true };
  assert.deepEqual(githubSignals(engine, snap), []);
  const filled = await fill(engine, [{ role: "implementer", issue: 5, phase: "implement" }], snap);
  assert.equal(filled.admitted.length, 0);
  assert.ok(filled.refused.some((r) => r.job.issue === 5 && r.reasons.includes("manual: #50 is managed manually")));
});

test("maintainerJobs: one maintainer comment starts one implementer turn, whether the run that took it named the PR or only the issue (#298)", () => {
  const SHA = "c".repeat(40);
  const snap = {
    defaultBranch: "main",
    issues: [{ number: 2, title: "Normal issue", body: "", labels: [{ name: "PendingReview" }], items: [], complete: true }],
    prs: [{ number: 11, title: "PR 11", isDraft: false, headRefName: "agent/issue-2", headRefOid: SHA, baseRefName: "main", isCrossRepository: false, reviewDecision: "", author: { login: "bot" }, labels: [{ name: "PendingReview" }], comments: [{ body: "Please rename foo", at: "2026-12-06T09:10:00Z", login: "alice", bot: false }], reviewItems: [], headAt: "2026-12-06T09:00:00Z", complete: true }],
  };
  const run = (ref, admitted) => ({ role: "implementer", ref, times: { admitted } });
  assert.deepEqual(maintainerJobs({ config, gh: {} }, snap, []).map((j) => [j.phase, j.pr]), [["revise", 11]]);
  // The resume turn was admitted on the issue alone (ref.pr null) after the comment: the feedback is taken.
  assert.deepEqual(maintainerJobs({ config, gh: {} }, snap, [run({ issue: 2, pr: null }, "2026-12-06T09:11:00Z")]), []);
  assert.deepEqual(maintainerJobs({ config, gh: {} }, snap, [run({ issue: 2, pr: 11 }, "2026-12-06T09:11:00Z")]), []);
  // A run admitted before the comment did not see it.
  assert.equal(maintainerJobs({ config, gh: {} }, snap, [run({ issue: 2, pr: null }, "2026-12-06T09:05:00Z")]).length, 1);
});

test("readyFromSnapshot: newest-first input is dispatched by priority, then lowest number; a dependent waits", () => {
  const at = "2026-12-06T10:00:00Z";
  const pick = (number, extra = [], body = "") => ({ number, labels: [{ name: "Ready" }, ...extra.map((name) => ({ name }))], body, updated_at: at });
  const snap = { issues: [pick(14, [], "Depends on #11"), pick(13), pick(12, ["Priority:P0"]), pick(11, ["Priority:P2"])], prs: [] };
  assert.deepEqual(readyFromSnapshot(snap, config).map((i) => i.number), [12, 11, 13]);
});
