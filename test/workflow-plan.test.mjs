// The planner's plan (workflow/lib/plan.mjs), the planning trigger (engine/planning.mjs) and the plan gate (admit).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { admit } from "../workflow/lib/engine/admit.mjs";
import { commentBody } from "../workflow/lib/engine/publisher.mjs";
import { planJobs, readySkipped, readySplit } from "../workflow/lib/engine/planning.mjs";
import { stopForCancel } from "../workflow/lib/engine/stop.mjs";
import { launch } from "../workflow/lib/engine/launch.mjs";
import { decide, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { readRun } from "../workflow/lib/engine/runs.mjs";
import { bindAgent } from "../workflow/lib/engine/implementers.mjs";
import { DEFAULT_CRITICAL_PATHS, criticalHits, extractPlan, isSplit, pathsOverlap, planBlock, planOptions, planState, validatePlan } from "../workflow/lib/plan.mjs";
import { reportIn } from "../workflow/lib/engine/delivery.mjs";
import { PLAN, planItem, planned } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { normalizeIssue, snapshotQuery } from "../workflow/lib/engine/snapshot.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: ["claude"], roles: {}, capacity: { implementer: 2 } } };
const issue = (number, labels = ["Ready"], extra = {}) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), created_at: "2025-12-01T00:00:00Z", updated_at: "2025-12-01T00:00:00Z", items: [], complete: true, ...extra });

test("plan: a valid block parses; every rule of the block is checked at once", () => {
  assert.deepEqual(validatePlan(PLAN), []);
  assert.deepEqual(extractPlan(`text\n${planBlock(PLAN)}\n`).plan, PLAN);
  const bad = validatePlan({ v: 2, size: "XL", ac: [], nonGoals: "x", paths: [], review: { reviewers: [{ focus: "" }], extra: 1 }, other: true });
  const all = bad.join("\n");
  for (const re of [/unknown keys: other/, /v must be 1/, /size is one of S, M, L/, /ac lists/, /nonGoals/, /paths lists/, /reviewers\[0\]/, /review.why/, /only reviewers and why/]) assert.match(all, re);
  assert.match(extractPlan("no block").errors[0], /no ```apm-plan block/);
  assert.match(extractPlan("```apm-plan\n{oops\n```").errors[0], /not valid JSON/);
  // The last block wins, so an example quoted earlier never counts.
  assert.equal(extractPlan(`${planBlock({ ...PLAN, size: "M" })}\n${planBlock(PLAN)}`).plan.size, "S");
});

test("plan: touching review.criticalPaths needs at least one reviewer; at most review.maxReviewers", () => {
  assert.equal(pathsOverlap("workflow/lib/engine/tick.mjs", "workflow/lib/engine/**"), true);
  assert.equal(pathsOverlap("workflow/lib/**", "workflow/lib/engine/**"), true, "a wider planned glob covers the critical one");
  assert.equal(pathsOverlap("docs/x.md", "workflow/lib/engine/**"), false);
  const criticalPaths = ["workflow/lib/engine/**"];
  const engine = { ...PLAN, paths: ["workflow/lib/engine/tick.mjs"] };
  assert.deepEqual(criticalHits(engine, criticalPaths), ["workflow/lib/engine/tick.mjs"]);
  assert.match(validatePlan(engine, { criticalPaths }).join(), /criticalPaths .*at least one reviewer/);
  assert.deepEqual(validatePlan({ ...engine, review: { reviewers: [{ focus: "lease", paths: ["workflow/lib/engine/**"] }], why: "engine" } }, { criticalPaths }), []);
  const three = { focus: "f", paths: ["src/x.mjs"] };
  assert.match(validatePlan({ ...PLAN, review: { reviewers: [three, three, three], why: "w" } }, { maxReviewers: 2 }).join(), /at most review.maxReviewers \(2\)/);
});

test("plan: state is missing, invalid, stale after a maintainer comment or body edit, else valid; only trusted comments count", () => {
  assert.equal(planState(issue(5), config).state, "missing");
  assert.equal(planState(issue(5, ["Ready"], { items: [planItem({ login: "mallory" })] }), config).state, "missing", "a stranger's plan does not count");
  const invalid = issue(5, ["Ready"], { items: [{ ...planItem(), body: "<!-- apm:report -->\n<!-- apm:plan -->\n```apm-plan\n{}\n```" }] });
  assert.equal(planState(invalid, config).state, "invalid");
  const valid = planState(planned(issue(5)), config);
  assert.equal(valid.ok, true);
  assert.equal(valid.size, "Size:S");
  const commented = issue(5, ["Ready"], { items: [planItem(), { body: "Also handle the empty case.", at: "2026-02-01T00:00:00Z", login: "alice", bot: false }] });
  assert.equal(planState(commented, config).state, "stale");
  const stranger = issue(5, ["Ready"], { items: [planItem(), { body: "+1", at: "2026-02-01T00:00:00Z", login: "mallory", bot: false }] });
  assert.equal(planState(stranger, config).ok, true, "a stranger's comment does not make the plan stale");
  assert.equal(planState({ ...planned(issue(5)), lastEditedAt: "2026-02-01T00:00:00Z", editor: "alice" }, config).state, "stale");
  assert.equal(isSplit({ ...PLAN, size: "L" }, config), true);
  assert.equal(isSplit(PLAN, config), false);
});

test("plan gate: a new implementer needs a valid plan and never starts on a tracker; a bound implementer's turn is not gated", () => {
  const ctx = (plan) => ({ config, active: {}, activeRuns: [], providerStatus: () => ({ available: true }), deferred: new Map(), held: [], issue: { labels: [], body: "" }, openIssues: new Set(), plan });
  assert.match(admit({ role: "implementer", issue: 5 }, ctx({ ok: false, reason: "#5 has no plan" })).reasons.join(), /plan: #5 has no plan/);
  assert.match(admit({ role: "implementer", issue: 5 }, ctx({ ok: true, split: true, size: "Size:L" })).reasons.join(), /tracker/);
  assert.equal(admit({ role: "implementer", issue: 5 }, ctx({ ok: true })).ok, true);
  assert.equal(admit({ role: "implementer", issue: 5, phase: "revise", pr: 9 }, ctx(null)).reasons.some((r) => /^plan:/.test(r)), false);
});

function engineFor(t, issues) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-plan-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, engine: { dir, state: filesState(dir), config, store: null, now: () => Date.parse("2026-03-01T00:00:00Z") }, snap: { issues, prs: [] } };
}

test("planning: unplanned and stale issues get a planner, valid and bound ones do not; at most the free planner slots", (t) => {
  const fresh = issue(1);
  const stale = issue(2, ["Ready"], { items: [planItem(), { body: "Change of plan.", at: "2026-02-01T00:00:00Z", login: "alice", bot: false }] });
  const ok = planned(issue(3));
  const bound = issue(4);
  const manual = issue(5, ["Ready", "Manual"]);
  const { dir, engine, snap } = engineFor(t, [fresh, stale, ok, bound, manual]);
  bindAgent(filesState(dir), 4, { agent: { kind: "memory", agentId: "a4" }, provider: "claude", model: "opus" }, "new", Date.parse("2026-02-01T00:00:00Z"));
  const jobs = planJobs(engine, snap, []);
  assert.deepEqual(jobs.map((j) => [j.role, j.issue, j.phase]), [["planner", 1, "plan"], ["planner", 2, "plan"]]);
  assert.match(jobs[1].cause, /^plan:stale@/);
  // A planner run admitted after the issue's last change covers it.
  const covered = planJobs(engine, snap, [{ role: "planner", ref: { issue: 1 }, state: "running", times: { admitted: "2026-02-15T00:00:00Z" } }]);
  assert.deepEqual(covered.map((j) => j.issue), [2]);
  // Queued planner jobs take slots: capacity 2 is full.
  assert.deepEqual(planJobs(engine, snap, [], [{ role: "planner", issue: 7 }, { role: "planner", issue: 8 }]), []);
});

test("planning: a planner that asked is replanned once after the maintainer answered, not again after a second ask or a restart", (t) => {
  const { dir, engine, snap } = engineFor(t, [issue(1)]);
  const asked = { role: "planner", ref: { issue: 1 }, state: "ended", times: { admitted: "2026-01-10T00:00:00Z" } };
  // The ask alone covers the issue: no planner while the maintainer has not answered.
  assert.deepEqual(planJobs(engine, snap, [asked]), []);
  const st = filesState(dir);
  const { decision } = requestDecision(st, { kind: "ask", key: "ask:r1", ref: { issue: 1, pr: null }, context: { role: "planner" }, question: "Which?", options: [{ id: "A", label: "a", effect: "a" }, { id: "B", label: "b", effect: "b" }] }, Date.parse("2026-01-11T00:00:00Z"));
  decide(st, decision.id, "A", { by: "alice", now: Date.parse("2026-01-12T00:00:00Z") });
  assert.deepEqual(planJobs(engine, snap, [asked]).map((j) => j.issue), [1]);
  // A restart (a fresh engine over the same state dir) sees the same: still one.
  const again = { ...engine, state: filesState(dir) };
  assert.deepEqual(planJobs(again, snap, [asked]).map((j) => j.issue), [1]);
  // The replanner ran (admitted after the answer) and asked again: no loop.
  const second = { role: "planner", ref: { issue: 1 }, state: "ended", times: { admitted: "2026-01-13T00:00:00Z" } };
  assert.deepEqual(planJobs(again, snap, [asked, second]), []);
});

test("planning: an unrelated decision answer or a live planner never causes a second planner", (t) => {
  const { dir, engine, snap } = engineFor(t, [issue(1)]);
  const st = filesState(dir);
  const opts = [{ id: "A", label: "a", effect: "a" }, { id: "B", label: "b", effect: "b" }];
  const { decision } = requestDecision(st, { kind: "ask", key: "ask:merge", ref: { issue: 1, pr: 9 }, context: { role: "merge" }, question: "Retry?", options: opts }, Date.parse("2026-01-11T00:00:00Z"));
  decide(st, decision.id, "A", { by: "alice", now: Date.parse("2026-01-12T00:00:00Z") });
  const running = { role: "planner", ref: { issue: 1 }, state: "running", times: { admitted: "2026-01-10T00:00:00Z" } };
  assert.deepEqual(planJobs(engine, snap, [running]), []);
  // Even a planner admitted before a planner's own answer stops the replan while it is live.
  const { decision: own } = requestDecision(st, { kind: "ask", key: "ask:r2", ref: { issue: 1, pr: null }, context: { role: "planner" }, question: "Which?", options: opts }, Date.parse("2026-01-13T00:00:00Z"));
  decide(st, own.id, "A", { by: "alice", now: Date.parse("2026-01-14T00:00:00Z") });
  assert.deepEqual(planJobs(engine, snap, [running]), []);
});

test("readySplit: one rule with planJobs, reasons from the run's state; readySkipped adds what Ready drops", (t) => {
  const waitingRun = { role: "planner", ref: { issue: 1 }, state: "waiting", wait: { signal: "pr-merged", since: "2026-02-01T00:00:00Z" }, times: { admitted: "2026-01-01T00:00:00Z" } };
  const failedRun = { role: "planner", ref: { issue: 2 }, state: "failed", times: { admitted: "2026-02-01T00:00:00Z" } };
  const { engine } = engineFor(t, []);
  const split = readySplit([issue(1), issue(2), issue(3)], config, [waitingRun, failedRun], { queued: new Set([3]) });
  assert.deepEqual(split.skipped.map((s) => s.reason), ["planner running", "planner run failed, stalled", "planner queued"]);
  const snap = { issues: [issue(5, ["Ready", "Manual"]), issue(6, ["Ready"], { body: "Depends on #5" })], prs: [] };
  assert.deepEqual(readySkipped(engine, snap, [], []).map((s) => [s.issue, s.reason]), [[5, "Manual"], [6, "waiting on #5"]]);
});

test("planning: a cancelled planner run never covers the issue; live, ended, failed, lost and no_report runs still do (#1106)", (t) => {
  const { engine, snap } = engineFor(t, [issue(1)]);
  const run = (state, extra = {}) => ({ role: "planner", ref: { issue: 1 }, state, times: { admitted: "2026-02-15T00:00:00Z" }, ...extra });
  // AC-1: a cancelled run admitted after `since` gets a new planner and is actionable.
  assert.deepEqual(planJobs(engine, snap, [run("cancelled")]).map((j) => j.issue), [1]);
  assert.deepEqual(readySplit([issue(1)], config, [run("cancelled")]).actionable.map((i) => i.number), [1]);
  // A cancelled run whose agent could not be archived may still run: it keeps covering.
  assert.deepEqual(planJobs(engine, snap, [run("cancelled", { archiveFailed: true })]), []);
  // AC-2: live and reported runs cover it.
  for (const state of ["running", "waiting", "ended"]) assert.deepEqual(planJobs(engine, snap, [run(state)]), [], state);
  // AC-3: failed, lost and no_report keep covering, with the stall reason.
  for (const state of ["failed", "lost", "no_report"]) {
    assert.deepEqual(planJobs(engine, snap, [run(state)]), [], state);
    assert.equal(readySplit([issue(1)], config, [run(state)]).skipped[0].reason, "planner run failed, stalled", state);
  }
  // AC-4: a queued planner job or an open stall decision holds a cancelled run's issue back.
  assert.deepEqual(planJobs(engine, snap, [run("cancelled")], [{ role: "planner", issue: 1 }]), []);
  assert.equal(readySplit([issue(1)], config, [run("cancelled")], { queued: new Set([1]) }).skipped[0].reason, "planner queued");
  assert.equal(readySplit([issue(1)], config, [run("cancelled")], { waiting: new Map([[1, "stalled, waiting for the maintainer"]]) }).skipped[0].reason, "stalled, waiting for the maintainer");
});

test("stopForCancel: a failed archive is noted and flagged archiveFailed, a clean stop is not (#1106)", async () => {
  const handle = { kind: "memory", agentId: "a1" };
  const ok = await stopForCancel({ archive: async () => {} }, handle, null, "cancelled by x");
  assert.deepEqual(ok, { note: "cancelled by x" });
  const bad = await stopForCancel({ archive: async () => { throw new Error("paseo down\nmore"); } }, handle, null, "cancelled by x");
  assert.deepEqual(bad, { note: "cancelled by x (archiving its agent failed: paseo down)", archiveFailed: true });
});

test("planning: an issue with an open dependency gets no planner until the dependency closes", (t) => {
  const dependent = issue(2, ["Ready"], { body: "Depends on #1" });
  const { engine } = engineFor(t, []);
  assert.deepEqual(planJobs(engine, { issues: [issue(1, ["Working"]), dependent], prs: [] }, []).map((j) => j.issue), []);
  assert.deepEqual(planJobs(engine, { issues: [dependent], prs: [] }, []).map((j) => j.issue), [2]);
});

test("readySplit: held and asked-and-waiting issues are skipped with a reason, the rest is actionable", () => {
  const ready = planned(issue(1));
  const held = planned(issue(2));
  const waiting = issue(3);
  const asked = { role: "planner", ref: { issue: 3 }, state: "ended", times: { admitted: "2026-01-10T00:00:00Z" } };
  const { actionable, skipped } = readySplit([ready, held, waiting], config, [asked], { held: new Set([2]) });
  assert.deepEqual(actionable.map((i) => i.number), [1]);
  assert.deepEqual(skipped.map((s) => s.issue), [2, 3]);
  assert.match(skipped[1].reason, /waiting for the maintainer/);
});

test("publisher: a planned report is posted as the issue's plan comment with both markers, the plan block kept whole when trimmed", () => {
  const text = `Goal: export.\n${"x".repeat(70_000)}\n${planBlock(PLAN)}\n\n\`\`\`apm-report\n{"v":1,"role":"planner","issue":5,"pr":null,"status":"planned","next":"dispatch","needs":null,"summary":"planned"}\n\`\`\``;
  const body = commentBody(text, { v: 1, role: "planner", issue: 5, pr: null, status: "planned", next: "dispatch", needs: null, summary: "planned", run: "r1" });
  assert.match(body, /^<!-- apm:report -->\n<!-- apm:plan -->\n/);
  assert.ok(body.length <= 65_000);
  assert.deepEqual(extractPlan(body).plan, PLAN);
});

test("plan: a split (size L) names at least two children that fit one PR each, depending only on earlier ones (#298)", () => {
  const A = { key: "A", title: "Foundation", body: "Config and CI.", size: "M", dependsOn: [] };
  const B = { key: "B", title: "Fixes", body: "Fix what it finds.", size: "S", dependsOn: ["A", 218], type: "Task" };
  assert.deepEqual(validatePlan({ ...PLAN, size: "L", children: [A, B] }), []);
  const errs = (children) => validatePlan({ ...PLAN, size: "L", children }).join("; ");
  assert.match(validatePlan({ ...PLAN, size: "L" }).join(";"), /children lists the split's issues/);
  assert.match(errs([A]), /at least two/);
  assert.match(errs([A, { ...B, dependsOn: ["C"] }]), /children\[1\]\.dependsOn/);
  assert.match(errs([{ ...B, key: "B", dependsOn: ["A"] }, A]), /children\[0\]\.dependsOn/, "a dependency comes first");
  assert.match(errs([A, { ...B, size: "L" }]), /children\[1\]\.size fits one PR: S or M/);
  assert.match(errs([A, { ...A }]), /children\[1\]\.key is a short unique id/);
  assert.match(errs([A, { ...B, extra: 1 }]), /children\[1\] has only/);
  assert.match(validatePlan({ ...PLAN, children: [A, B] }).join(";"), /children belong to a plan of size L only/);
});

test("plan check: required for a Bug plan when it arrives, optional for others, and posted Bug plans stay valid", () => {
  const bug = { issueType: "Bug" };
  assert.match(validatePlan(PLAN, bug).join(), /a Bug plan names the check/);
  assert.deepEqual(validatePlan({ ...PLAN, check: "test: a plan without check fails validation" }, bug), []);
  assert.deepEqual(validatePlan({ ...PLAN, check: "none: a race only a live run shows" }, bug), []);
  assert.match(validatePlan({ ...PLAN, check: "somehow" }, bug).join(), /lint\|type\|test\|doctor\|api/);
  assert.match(validatePlan({ ...PLAN, check: "lint:" }).join(), /none: <reason>/, "a malformed check is rejected for any type");
  for (const issueType of ["Task", "Feature", null]) assert.deepEqual(validatePlan(PLAN, { issueType }), []);
  assert.deepEqual(extractPlan(planBlock(PLAN), planOptions(config)).errors, [], "planOptions without a type asks nothing");
  assert.match(extractPlan(planBlock(PLAN), planOptions(config, { issueType: "Bug" })).errors.join(), /a Bug plan names the check/);
  const posted = planState(planned(issue(5, ["Ready"], { type: { name: "Bug" } })), config);
  assert.equal(posted.ok, true, "planState passes no type, so a posted Bug plan without check stays valid");
});

test("plan check: the planner job carries the issue's type; delivery asks a Bug plan again without check", (t) => {
  const { engine, snap } = engineFor(t, [issue(7, ["Ready"], { type: { name: "Bug" } }), issue(8)]);
  const jobs = planJobs(engine, snap, []);
  assert.equal(jobs.find((j) => j.issue === 7).issueType, "Bug");
  assert.equal(jobs.find((j) => j.issue === 8).issueType, null);
  const text = `${planBlock(PLAN)}\n\n\`\`\`apm-report\n{"v":1,"role":"planner","issue":7,"pr":null,"status":"planned","next":"dispatch","needs":null,"summary":"planned","run":"r1"}\n\`\`\``;
  const run = { run: "r1", role: "planner", ref: { issue: 7, pr: null } };
  assert.match(reportIn(text, { ...run, issueType: "Bug" }, config).plan, /a Bug plan names the check/);
  assert.ok(reportIn(text, { ...run, issueType: "Task" }, config).report);
  assert.ok(reportIn(text, run, config).report, "a run queued before the upgrade has no type");
});

test("plan check: launch() records the issue type on a planner run, also for a job built without one", async (t) => {
  const { dir, snap } = engineFor(t, [issue(7, ["Ready"], { type: { name: "Bug" } }), issue(8)]);
  const built = [];
  const engine = {
    dir, state: filesState(dir), config, repo: "o/r", now: () => Date.parse("2026-03-01T00:00:00Z"), store: null, backends: { fake: { kind: "fake" } },
    launcher: { backend: "fake", build: async (job) => { built.push(job); throw new Error("stop after the record is written"); } },
  };
  const decision = { provider: "claude", model: "m", thinking: null, permission: "accept-edits", job: { phase: "plan" } };
  const bug = await launch(engine, { role: "planner", issue: 7, phase: "plan" }, decision, snap);
  assert.equal(readRun(dir, bug.run).issueType, "Bug");
  assert.equal(built[0].issueType, "Bug", "the launcher sees the type for the prompt");
  const task = await launch(engine, { role: "planner", issue: 8, phase: "plan" }, decision, snap);
  assert.equal(readRun(dir, task.run).issueType ?? null, null);
});

test("launch() records the size label a planner run started with: its name, or null for none (#906)", async (t) => {
  const { dir, snap } = engineFor(t, [issue(7, ["Ready", "Size:L"]), issue(8)]);
  const engine = {
    dir, state: filesState(dir), config, repo: "o/r", now: () => Date.parse("2026-03-01T00:00:00Z"), store: null, backends: { fake: { kind: "fake" } },
    launcher: { backend: "fake", build: async () => { throw new Error("stop after the record is written"); } },
  };
  const decision = { provider: "claude", model: "m", thinking: null, permission: "accept-edits", job: { phase: "plan" } };
  assert.equal(readRun(dir, (await launch(engine, { role: "planner", issue: 7, phase: "plan" }, decision, snap)).run).sizeAtStart, "Size:L");
  assert.equal(readRun(dir, (await launch(engine, { role: "planner", issue: 8, phase: "plan" }, decision, snap)).run).sizeAtStart, null);
  assert.equal(readRun(dir, (await launch(engine, { role: "planner", issue: 99, phase: "plan" }, decision, snap)).run).sizeAtStart, undefined, "an issue the snapshot lacks leaves it unset");
});

test("planState: a plan of size M on an issue labeled Size:M is valid (#906)", () => {
  const st = planState(planned(issue(5, ["Ready", "Size:M"]), { plan: { ...PLAN, size: "M" } }), config);
  assert.equal(st.state, "valid");
});

test("planState + planJobs: size-label mismatch marks plan stale and queues a new planner (#481)", (t) => {
  const planAt = "2026-01-02T00:00:00Z";
  const updatedAt = "2026-01-03T00:00:00Z";
  const mismatched = planned(issue(48, ["Ready", "Size:L"], { updated_at: updatedAt }), { at: planAt, plan: { ...PLAN, size: "M" } });
  const st = planState(mismatched, config);
  assert.equal(st.ok, false);
  assert.equal(st.state, "stale");
  assert.match(st.reason, /Size:L/);
  assert.match(st.reason, /Size:M/);
  assert.equal(st.since, updatedAt);

  // Missing Size label or matching Size label stays valid.
  assert.equal(planState(planned(issue(49, ["Ready"]), { at: planAt, plan: { ...PLAN, size: "M" } }), config).ok, true);
  assert.equal(planState(planned(issue(50, ["Ready", "Size:M"]), { at: planAt, plan: { ...PLAN, size: "M" } }), config).ok, true);

  // An earlier planner run (admitted before updated_at) does not cover the size-label change; a newer one does.
  const { engine, snap } = engineFor(t, [mismatched]);
  const priorRun = { role: "planner", ref: { issue: 48 }, state: "ended", times: { admitted: "2026-01-02T00:00:00Z" } };
  const jobs = planJobs(engine, snap, [priorRun]);
  assert.deepEqual(jobs.map((j) => j.issue), [48]);
  const coveringRun = { role: "planner", ref: { issue: 48 }, state: "ended", times: { admitted: updatedAt } };
  assert.deepEqual(planJobs(engine, snap, [coveringRun]), []);
});

test("planState + snapshot: trusted-bot body edit invalidates non-split plan but not a Size:L split tracker (#481)", () => {
  const appConfig = { ...config, identity: "app", appSlug: "apm-bot" };
  const planAt = "2026-01-02T00:00:00Z";
  const editAt = "2026-01-03T00:00:00Z";
  assert.match(snapshotQuery(), /editor\{__typename login\}/);
  const normBot = normalizeIssue({
    number: 10, title: "T", body: "", labels: { nodes: [] }, author: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: editAt,
    lastEditedAt: editAt, editor: { __typename: "Bot", login: "apm-bot" }, comments: { totalCount: 0, nodes: [] },
  });
  assert.equal(normBot.editor, "apm-bot[bot]");
  assert.equal(normBot.editorBot, true);

  // Non-split issue edited by trusted bot -> stale.
  const botEdited = planned(issue(10, ["Ready", "Size:M"], { lastEditedAt: editAt, editor: "apm-bot[bot]", editorBot: true }), { at: planAt, plan: { ...PLAN, size: "M" } });
  const stBot = planState(botEdited, appConfig);
  assert.equal(stBot.ok, false);
  assert.equal(stBot.state, "stale");
  assert.equal(stBot.since, editAt);

  // Non-split issue edited by unknown editor -> stale.
  const unkEdited = planned(issue(11, ["Ready", "Size:M"], { lastEditedAt: editAt, editor: null }), { at: planAt, plan: { ...PLAN, size: "M" } });
  assert.equal(planState(unkEdited, appConfig).state, "stale");

  // Non-split issue edited by stranger -> still valid.
  const strangerEdited = planned(issue(12, ["Ready", "Size:M"], { lastEditedAt: editAt, editor: "stranger", editorBot: false }), { at: planAt, plan: { ...PLAN, size: "M" } });
  assert.equal(planState(strangerEdited, appConfig).ok, true);

  // Size:L split tracker edited by trusted bot (e.g. fileChildren/finishTracker) -> stays valid.
  const splitPlan = {
    ...PLAN, size: "L",
    children: [
      { key: "A", title: "Part A", body: "Goal A", size: "M", dependsOn: [] },
      { key: "B", title: "Part B", body: "Goal B", size: "S", dependsOn: ["A"] },
    ],
  };
  const trackerEdited = planned(issue(13, ["Ready", "Size:L"], { lastEditedAt: editAt, editor: "apm-bot[bot]", editorBot: true }), { at: planAt, plan: splitPlan });
  assert.equal(planState(trackerEdited, appConfig).ok, true);
});

test("planState: a trusted apm:stage-accepted comment makes a valid plan stale, or counts as input to a missing plan; an untrusted one is ignored", () => {
  const appConfig = { ...config, identity: "app", appSlug: "apm-bot" };
  const accepted = (login, bot, at = "2026-02-01T00:00:00Z") => ({ body: "<!-- apm:decision -->\n<!-- apm:stage-accepted -->\nMaintainer decision d-1 (by alice): Accept.", at, login, bot });
  const withItem = (item) => issue(5, ["Ready"], { items: [planItem(), item] });
  const stale = planState(withItem(accepted("apm-bot[bot]", true)), appConfig);
  assert.equal(stale.state, "stale");
  assert.equal(stale.since, "2026-02-01T00:00:00Z");
  // The merge cleanup of a PR with `Refs #n` posts the marker alone, with no decision marker (merge.mjs).
  const merged = { ...accepted("apm-bot[bot]", true), body: "<!-- apm:stage-accepted -->\nMerged stage PR #30 at abc by the APM engine." };
  assert.equal(planState(withItem(merged), appConfig).state, "stale");
  assert.equal(planState(withItem(accepted("mallory", false)), appConfig).ok, true, "a stranger's marker does not count");
  // A plan posted after the acceptance is valid again.
  const replanned = issue(5, ["Ready"], { items: [accepted("apm-bot[bot]", true), planItem({ at: "2026-02-02T00:00:00Z" })] });
  assert.equal(planState(replanned, appConfig).ok, true);
  const missing = planState(issue(5, ["Ready"], { items: [accepted("apm-bot[bot]", true, "2026-03-01T00:00:00Z")] }), appConfig);
  assert.equal(missing.state, "missing");
  assert.equal(missing.since, "2026-03-01T00:00:00Z");
});

test("plan: the kit has no default critical paths, so no path needs a reviewer until the repository names one", () => {
  assert.deepEqual(DEFAULT_CRITICAL_PATHS, []);
  const engine = { ...PLAN, paths: ["workflow/lib/engine/tick.mjs"] };
  assert.deepEqual(criticalHits(engine), []);
  assert.deepEqual(validatePlan(engine), []);
  assert.deepEqual(planOptions({}).criticalPaths, []);
});

test("plan browser: an optional boolean mark that a plan without it does not need (#2466)", () => {
  assert.deepEqual(validatePlan({ ...PLAN, browser: true }), []);
  assert.deepEqual(validatePlan({ ...PLAN, browser: false }), []);
  assert.deepEqual(validatePlan(PLAN), [], "an old plan without the mark stays valid");
  assert.match(validatePlan({ ...PLAN, browser: "yes" }).join(), /browser is true or false/);
  const bug = { issueType: "Bug" };
  const both = validatePlan({ ...PLAN, browser: "yes" }, bug).join();
  assert.match(both, /browser is true or false/);
  assert.match(both, /a Bug plan names the check/, "a bad browser value does not hide the missing check");
});
