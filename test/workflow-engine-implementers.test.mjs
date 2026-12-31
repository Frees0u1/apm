// The implementer binding (docs/architecture-v3 section 5): one session per issue, a per-issue inbox, one turn at a
// time, the pinned model, the permission-mode switch, bounded loops and stall facts.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import { readStalls, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { applyDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { startJob } from "../workflow/lib/engine/launcher.mjs";
import { ciRedEvents, readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
const report = (r) => "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```\n";
const issue = (number, labels) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [planItem()], complete: true });
import { planItem } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { implementerHoldOf } from "../workflow/lib/engine/merge.mjs";
import { queuedList } from "../workflow/lib/engine/cli.mjs";
const pr = (number, issueNo, head, extra = {}) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: head, labels: [], comments: [], reviewItems: [], complete: true, ...extra });
const H0 = "0".repeat(40);
const H1 = "1".repeat(40);
const T0 = Date.parse("2026-12-06T10:00:00Z");

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-impl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t, { issues = [], prs = [], dispatch = {} } = {}) {
  const dir = tmp(t);
  let clock = T0;
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, state: filesState(dir), config: { ...config, dispatch: { ...config.dispatch, ...dispatch } }, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: [`work on ${job.issue}`, ...impl.turnText(job.turn)].join("\n"), cwd: "/tmp/wt", title: "Fix it" }) },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, snapshot, advance: (ms) => (clock += ms) };
}

test("inbox: duplicate keys are ignored, stale heads dropped, the merged turn takes the most urgent kind", (t) => {
  const dir = tmp(t);
  impl.postEvent(filesState(dir), 12, { key: "a", kind: "review-fix", head: H1, source: "reviewer", text: "findings" }, T0);
  assert.equal(impl.postEvent(filesState(dir), 12, { key: "a", kind: "review-fix", head: H1 }, T0).added, false, "same key: once");
  impl.postEvent(filesState(dir), 12, { key: "b", kind: "ci-fix", head: H1, source: "ci", text: "red" }, T0);
  impl.postEvent(filesState(dir), 12, { key: "c", kind: "revise", head: null, source: "maintainer", text: "comment" }, T0);
  impl.postEvent(filesState(dir), 12, { key: "old", kind: "revise", head: H0, source: "verifier", text: "old fail" }, T0);
  const b = impl.readBinding(filesState(dir), 12);
  const plan = impl.planTurn(b, H1);
  assert.deepEqual(plan.events.map((e) => e.key), ["a", "b", "c"]);
  assert.deepEqual(plan.stale.map((e) => e.key), ["old"]);
  assert.equal(plan.kind, "ci-fix");
  impl.dropStale(filesState(dir), 12, ["old"], T0);
  assert.equal(impl.postEvent(filesState(dir), 12, { key: "old", kind: "revise", head: H0 }, T0).added, false, "a dropped event does not come back");
  // A turn takes the events out of the inbox; an event that arrives meanwhile waits for the next turn.
  impl.beginTurn(filesState(dir), 12, { run: "r1", kind: plan.kind, head: H1, events: plan.events }, T0);
  impl.postEvent(filesState(dir), 12, { key: "d", kind: "revise", head: H1, source: "maintainer", text: "more" }, T0);
  const during = impl.readBinding(filesState(dir), 12);
  assert.equal(during.turn.run, "r1");
  assert.deepEqual(during.inbox.map((e) => e.key), ["d"]);
  assert.equal(during.counts.ciFix[H1], 1);
});

test("turn text names the current head, what to handle and the previous handover head", () => {
  const text = impl.turnText({ kind: "revise", head: H1, previousHandoverHead: H0, events: [{ source: "verifier", head: H1, text: "Fix the blocking items." }] }).join("\n");
  assert.match(text, new RegExp(`Current head: ${H1}`));
  assert.match(text, new RegExp(`Previous handover head: ${H0}`));
  assert.match(text, /Start by reading the current GitHub state/);
  assert.match(text, /\[verifier, head 111111111111\] Fix the blocking items\./);
  assert.match(impl.turnText({ kind: "implement", head: null, previousHandoverHead: null, events: [] }).join("\n"), /Previous handover head: none/);
});

test("accept turn: the accept event and a sync-main event on one PR tell the implementer to build the design (#2716)", (t) => {
  const dir = tmp(t);
  const accept = impl.eventFromJob({ role: "implementer", issue: 12, pr: 30, phase: "implement", cause: "signal:pr-30@2026-12-31T00:00:00Z" });
  assert.equal(accept.kind, "implement");
  assert.match(accept.text, /accepted the design on PR #30/);
  assert.match(accept.text, /Build the accepted design on this same PR/);
  assert.match(accept.text, /address every open maintainer comment on PR #30/);
  assert.match(accept.text, /not the build/);
  assert.match(accept.text, /Design-only reason:/);
  // Other events keep their old text.
  assert.match(impl.eventFromJob({ role: "implementer", issue: 12, pr: 30, phase: "revise", cause: "signal:pr-30@x" }).text, /address every open maintainer comment/);
  assert.match(impl.eventFromJob({ role: "implementer", issue: 12, phase: "implement", cause: "signal:issue-12@x" }).text, /continue with that answer/);
  assert.doesNotMatch(impl.eventFromJob({ role: "implementer", issue: 12, pr: 30, phase: "implement", cause: "start:alice" }).text, /accepted the design/);
  impl.postEvent(filesState(dir), 12, { ...accept, head: null, pr: 30 }, T0);
  impl.postEvent(filesState(dir), 12, { key: "sync", kind: "sync-main", head: H1, source: "engine", text: impl.syncMainText("PR #30 conflicts with main.", "main"), pr: 30 }, T0);
  const plan = impl.planTurn(impl.readBinding(filesState(dir), 12), H1);
  assert.equal(plan.kind, "sync-main");
  const text = impl.turnText({ kind: plan.kind, head: H1, previousHandoverHead: null, events: plan.events }).join("\n");
  assert.match(text, /Build the accepted design on this same PR/);
  assert.match(text, /A merge alone does not build an accepted design/);
  assert.ok(text.indexOf("A merge alone does not build") < text.indexOf("Then push, and hand back"), "the build line comes before the hand-back instruction");
});

test("budgets: past a bounded loop the binding stalls; the maintainer's next event lifts it", (t) => {
  const dir = tmp(t);
  const ci = [{ key: "x", kind: "ci-fix", head: H1, source: "ci" }];
  for (let i = 0; i < impl.LIMITS.ciFixPerHead; i++) {
    assert.equal(impl.overBudget(impl.readBinding(filesState(dir), 12) ?? impl.newBinding(12), { events: ci, head: H1 }), null);
    impl.beginTurn(filesState(dir), 12, { run: `r${i}`, kind: "ci-fix", head: H1, events: [{ ...ci[0], key: `ci${i}` }] }, T0);
    impl.endTurn(filesState(dir), 12, `r${i}`, "awaiting-approval", T0);
  }
  const b = impl.readBinding(filesState(dir), 12);
  assert.match(impl.overBudget(b, { events: ci, head: H1 }), /CI fix budget spent/);
  assert.equal(impl.overBudget(b, { events: ci, head: H0 }), null, "the CI budget is per head");
  assert.match(impl.overBudget({ ...b, counts: { ...b.counts, turns: impl.LIMITS.turns } }, { events: [], head: H1 }), /turn budget spent/);
  assert.equal(impl.overBudget({ ...b, counts: { ...b.counts, turns: 1 } }, { events: [{ kind: "revise", source: "verifier" }], head: H1 }), null, "a verifier fail has no revision budget: the decision card bounds it (verifier-loop.mjs)");
  assert.match(impl.overBudget({ ...b, counts: { ...b.counts, syncMain: 3 } }, { events: [{ kind: "sync-main" }], head: H1 }), /merge sync budget/);
  impl.stallBinding(filesState(dir), 12, "CI fix budget spent", T0);
  assert.deepEqual(readStalls(filesState(dir)).map((s) => [s.key, s.reason]), [["implementer:12", "CI fix budget spent"]]);
  impl.postEvent(filesState(dir), 12, { key: "m", kind: "revise", source: "maintainer", text: "try once more" }, T0);
  assert.equal(impl.readBinding(filesState(dir), 12).stall, null);
  assert.equal(impl.readBinding(filesState(dir), 12).counts.ciFix[H1], undefined, "the budgets start over");
  assert.deepEqual(readStalls(filesState(dir)), []);
});

test("start causes: an agent's start is source agent and never lifts a stall; a local start does", (t) => {
  assert.equal(impl.sourceOf({ cause: "start:agent:paseo-ag" }), "agent");
  assert.equal(impl.sourceOf({ cause: "start:alice" }), "maintainer");
  assert.equal(impl.sourceOf({ cause: "signal:abc" }), "maintainer");
  assert.equal(impl.sourceOf({ cause: "route:x" }), "engine");
  const dir = tmp(t);
  impl.stallBinding(filesState(dir), 12, "CI fix budget spent", T0);
  impl.postEvent(filesState(dir), 12, impl.eventFromJob({ role: "implementer", issue: 12, pr: 30, cause: "start:agent:paseo-ag" }), T0);
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /CI fix budget/, "an agent start leaves the stall");
  impl.postEvent(filesState(dir), 12, impl.eventFromJob({ role: "implementer", issue: 12, pr: 30, cause: "start:alice" }), T0);
  assert.equal(impl.readBinding(filesState(dir), 12).stall, null, "a maintainer's local start lifts it");
});

test("start causes: a repeated start is a new event, and a person's start replaces an agent's queued one", (t) => {
  const dir = tmp(t);
  const job = (at) => startJob({ role: "implementer", target: "12", pr: 30, by: "alice", now: at, snapshot: null });
  const first = impl.eventFromJob(job(T0));
  impl.postEvent(filesState(dir), 12, first, T0);
  impl.beginTurn(filesState(dir), 12, { run: "r1", kind: "revise", head: null, events: impl.readBinding(filesState(dir), 12).inbox }, T0);
  impl.endTurn(filesState(dir), 12, "r1", "awaiting-approval", T0);
  impl.stallBinding(filesState(dir), 12, "CI fix budget spent", T0);
  assert.equal(impl.postEvent(filesState(dir), 12, impl.eventFromJob(job(T0 + 60_000)), T0 + 60_000).added, true, "the same start again is not dropped as seen");
  assert.equal(impl.readBinding(filesState(dir), 12).stall, null);
  const q = tmp(t);
  const agentJob = startJob({ role: "implementer", target: "12", pr: 30, by: "agent:paseo-ag", now: T0 });
  enqueueJobs(q, [agentJob], T0);
  enqueueJobs(q, [job(T0 + 1000)], T0 + 1000);
  const queued = readQueue(q);
  assert.equal(queued.length, 1);
  assert.match(queued[0].job.cause, /^start:alice@/);
});

test("ci red: one ci-fix event per failing head of a bound PR", (t) => {
  const dir = tmp(t);
  impl.postEvent(filesState(dir), 12, { key: "s", kind: "implement", source: "engine" }, T0);
  impl.beginTurn(filesState(dir), 12, { run: "r1", kind: "implement", events: impl.readBinding(filesState(dir), 12).inbox, pr: 30 }, T0);
  const engine = { dir, state: filesState(dir), config, now: () => T0 };
  const snap = { issues: [issue(12, ["Working"])], prs: [pr(30, 12, H1, { statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }, { name: "lint", conclusion: "SUCCESS" }] })] };
  assert.deepEqual(ciRedEvents(engine, snap), [{ issue: 12, pr: 30, head: H1, failed: ["test"] }]);
  assert.deepEqual(ciRedEvents(engine, snap), [], "once per head");
  assert.deepEqual(impl.readBinding(filesState(dir), 12).inbox.map((e) => [e.kind, e.head, e.source]), [["ci-fix", H1, "ci"]]);
});

function idleBinding(dir) {
  impl.postEvent(filesState(dir), 12, { key: "s", kind: "implement", source: "engine" }, T0);
  impl.beginTurn(filesState(dir), 12, { run: "r1", kind: "implement", events: impl.readBinding(filesState(dir), 12).inbox, pr: 30 }, T0);
  impl.endTurn(filesState(dir), 12, "r1", "awaiting-approval", T0);
}

test("ci red: red only on checks main also fails parks the binding on main-green, no ci-fix, no stall; main green resumes once", async (t) => {
  const dir = tmp(t);
  idleBinding(dir);
  const engine = { dir, state: filesState(dir), config, now: () => T0 + 1000 };
  const prs = [pr(30, 12, H1, { statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }] })];
  const snap = { at: new Date(T0 + 1000).toISOString(), defaultBranch: "main", issues: [issue(12, ["PendingReview"])], prs, main: { oid: "a".repeat(40), ci: "red", failed: ["test", "lint"] } };
  assert.deepEqual(ciRedEvents(engine, snap), [{ issue: 12, pr: 30, head: H1, failed: ["test"], parked: true }]);
  let b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.wait.signal, "main-green");
  assert.equal(b.wait.by, "engine");
  assert.equal(b.stall, null);
  assert.deepEqual(b.inbox, []);
  assert.deepEqual(ciRedEvents(engine, snap), [], "parked once; no ci-fix while main stays red");
  assert.equal(decisions.allDecisions(dir).length, 0);
  // main turns green: the same tick's ci-red step posts nothing, the waits step sends one resume.
  const green = { ...snap, main: { oid: "a".repeat(40), ci: "green", failed: [] } };
  assert.deepEqual(ciRedEvents(engine, green), []);
  const { waitStep } = await import("../workflow/lib/engine/waits.mjs");
  const resumed = await waitStep(engine, green);
  assert.equal(resumed.length, 1);
  assert.match(resumed[0].text, /main is green at aaaaaaa/);
  b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.wait, null);
  assert.equal(b.inbox.length, 1);
  assert.match(b.inbox[0].text, /Merge main into the branch/);
  assert.deepEqual(await waitStep(engine, green), []);
});

test("ci red: a parked PR that fails on its own check leaves the park and gets its ci-fix; a queued resume suppresses the ci-fix; an agent's own main-green wait stays", async (t) => {
  const main = { oid: "a".repeat(40), ci: "red", failed: ["test"] };
  const at = new Date(T0 + 1000).toISOString();
  const dir = tmp(t);
  idleBinding(dir);
  const engine = { dir, state: filesState(dir), config, now: () => T0 + 1000 };
  const inherited = { at, issues: [], prs: [pr(30, 12, H1, { statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }, { name: "lint", status: "IN_PROGRESS", __typename: "CheckRun" }] })], main };
  assert.equal(ciRedEvents(engine, inherited)[0].parked, true);
  const own = { at, issues: [], prs: [pr(30, 12, H1, { statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }, { name: "lint", conclusion: "FAILURE" }] })], main };
  assert.deepEqual(ciRedEvents(engine, own), [{ issue: 12, pr: 30, head: H1, failed: ["test", "lint"] }]);
  assert.equal(impl.readBinding(filesState(dir), 12).wait, null);
  // A resume still in the inbox: main is green again but the head is red; no ci-fix beside the resume.
  const dir2 = tmp(t);
  idleBinding(dir2);
  const engine2 = { dir: dir2, state: filesState(dir2), config, now: () => T0 + 1000 };
  impl.postEvent(filesState(dir2), 12, { key: `wait:12:${at}`, kind: "revise", source: "engine", text: "resume" }, T0 + 1000);
  const green = { ...inherited, main: { ...main, ci: "green", failed: [] } };
  assert.deepEqual(ciRedEvents(engine2, green), []);
  assert.deepEqual(impl.readBinding(filesState(dir2), 12).inbox.map((e) => e.kind), ["revise"]);
  // An implementer's own main-green wait is left alone and its resume carries no merge-main instruction.
  const dir3 = tmp(t);
  idleBinding(dir3);
  const engine3 = { dir: dir3, state: filesState(dir3), config, now: () => T0 + 1000 };
  impl.setWait(filesState(dir3), 12, { on: "main-green", by: "implementer", why: "main is red" }, T0 + 500);
  assert.deepEqual(ciRedEvents(engine3, own), []);
  assert.equal(impl.readBinding(filesState(dir3), 12).wait.by, "implementer");
  const { waitStep } = await import("../workflow/lib/engine/waits.mjs");
  await waitStep(engine3, green);
  assert.doesNotMatch(impl.readBinding(filesState(dir3), 12).inbox[0].text, /Merge main/);
});

test("ci red: a check main passes, a mixed set or a rollup naming no check still gets its ci-fix", (t) => {
  const main = { oid: "a".repeat(40), ci: "red", failed: ["test"] };
  const cases = [
    [{ statusCheckRollup: [{ name: "lint", conclusion: "FAILURE" }] }, ["lint"]],
    [{ statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }, { name: "lint", conclusion: "FAILURE" }] }, ["test", "lint"]],
    [{ statusCheckRollup: [], checkState: "FAILURE" }, ["a check GitHub reports failed (see gh pr checks)"]],
  ];
  for (const [extra, failed] of cases) {
    const dir = tmp(t);
    idleBinding(dir);
    const engine = { dir, state: filesState(dir), config, now: () => T0 + 1000 };
    const snap = { at: new Date(T0 + 1000).toISOString(), issues: [], prs: [pr(30, 12, H1, extra)], main };
    assert.deepEqual(ciRedEvents(engine, snap), [{ issue: 12, pr: 30, head: H1, failed }]);
    assert.equal(impl.readBinding(filesState(dir), 12).wait ?? null, null);
    assert.equal(impl.readBinding(filesState(dir), 12).inbox[0].kind, "ci-fix");
  }
});

test("tick: a verifier fail goes to the same session as a revise turn, on the pinned model, with the mode switched back", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  snapshot.prs.push(pr(30, 12, H1));
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", head: H1 }));
  advance(30_000);
  await tick(engine);
  assert.equal(impl.readBinding(filesState(dir), 12).lastHandoverHead, H1, "the handover head the report names is recorded");
  const verifier = runs.listRuns(dir, { role: "verifier" })[0];
  // The profile puts another provider first (still using claude) and the agent's mode drifts: neither replaces the issue's session.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "codex", providers: ["codex", "claude"] } };
  const wanted = mem.agents.get(agentId).modeId;
  mem.setMode({ agentId }, "plan");
  mem.finish(verifier.run, report({ role: "verifier", issue: null, pr: 30, status: "fail", next: "implementer", head: H1 }));
  advance(30_000);
  const t3 = await tick(engine);
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "a revise turn starts");
  const next = runs.readRun(dir, turn.run);
  assert.equal(next.provider, "claude", "the model is pinned while the profile still uses its provider");
  assert.equal(next.backend.agentId, agentId, "the same session");
  assert.equal([...mem.agents.values()].filter((a) => a.labels["apm.role"] === "implementer").length, 1, "no new implementer agent");
  assert.equal(mem.agents.get(agentId).modeId, wanted, "the permission mode is switched, not refused");
  assert.ok(readEvents(dir, { run: next.run }).some((e) => e.kind === "run.mode"));
  const sent = mem.sent.filter((m) => m.agentId === agentId && m.text).at(-1).text;
  assert.match(sent, new RegExp(`Current head: ${H1}\\. Previous handover head: ${H1}`));
  assert.match(sent, /The verifier failed head 111111111111/);
  assert.deepEqual(decisions.openDecisions(dir), []);
  const b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.turn.run, next.run);
  assert.equal(b.turn.kind, "revise");
  assert.equal(b.provider, "claude");
});

test("tick: events arriving while a turn runs wait and merge into one next turn; events for an old head are dropped", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  snapshot.prs.push(pr(30, 12, H1));
  impl.postEvent(filesState(dir), 12, { key: "m1", kind: "revise", head: null, source: "maintainer", text: "Rename the flag." }, engine.now());
  impl.postEvent(filesState(dir), 12, { key: "ci1", kind: "ci-fix", head: H1, source: "ci", text: "CI red." }, engine.now());
  impl.postEvent(filesState(dir), 12, { key: "v0", kind: "revise", head: H0, source: "verifier", text: "Old fail." }, engine.now());
  advance(30_000);
  assert.equal((await tick(engine)).started.length, 0, "one turn at a time");
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "needs-user", next: "maintainer", needs: "Which name?" }));
  advance(30_000);
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 1, "one merged turn");
  const b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.turn.kind, "ci-fix");
  assert.deepEqual(b.turn.events.map((e) => e.key), ["m1", "ci1"]);
  assert.deepEqual(b.inbox, []);
  assert.ok(b.seen.includes("v0"), "the stale event was dropped");
  assert.equal(runs.readRun(dir, t3.started[0].run).backend.agentId, mem.byRun(first).handle.agentId);
});

test("tick: dispatch.maxOpenIssues counts the active queue: a standby after a handover holds a slot, a binding waiting on the maintainer does not (#298)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["Ready"]), issue(14, ["Ready"])], dispatch: { maxOpenIssues: 1 } });
  const first = (await tick(engine)).started[0].run;
  // Issue 12 hands over and stands by: it stays in the active queue, so issue 13 waits for room.
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", needs: null, head: H1 }));
  advance(30_000);
  const t2 = await tick(engine);
  assert.ok(!t2.started.some((s) => s.job.role === "implementer" && s.job.issue === 13));
  assert.ok(t2.refused.some((r) => r.job.issue === 13 && r.reasons.some((x) => /open issues: 1 of 1/.test(x))));
  // Issue 12 now needs the maintainer: it moves to the wait queue and frees its slot for issue 13.
  impl.editBinding(filesState(dir), 12, (b) => { b.history.push({ at: new Date(T0).toISOString(), what: "turn.end", run: "x", outcome: "needs-user" }); return b; });
  assert.equal(impl.bindingWaits(impl.readBinding(filesState(dir), 12)), true);
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.started.filter((s) => s.job.role === "implementer").map((s) => s.job.issue), [13]);
  // The maintainer's reply puts issue 12 back in the active queue (it takes its turn whatever the count).
  impl.postEvent(filesState(dir), 12, { key: "c1", kind: "revise", head: null, source: "maintainer", text: "Use the v2 API" }, T0);
  assert.equal(impl.bindingWaits(impl.readBinding(filesState(dir), 12)), false);
  // A stall and a quota-suspended turn wait too.
  assert.equal(impl.bindingWaits({ stall: { reason: "x" }, inbox: [], history: [] }), true);
  assert.equal(impl.bindingWaits({ turn: { run: "r9" }, inbox: [], history: [] }, () => "suspended"), true);
  assert.equal(impl.bindingWaits({ turn: { run: "r9" }, inbox: [], history: [] }, () => "running"), false);
});

test("budgets: a recovered turn counts once; verifier fails have no revision budget here (the decision card bounds them)", (t) => {
  const dir = tmp(t);
  const fail = (n) => impl.postEvent(filesState(dir), 12, { key: `v${n}`, kind: "revise", head: H1, source: "verifier", text: `fail ${n}` }, T0);
  const turn = (run) => {
    const b = impl.readBinding(filesState(dir), 12);
    const plan = impl.planTurn(b, H1);
    const over = impl.overBudget(b, { events: plan.events, head: H1 });
    if (over) return over;
    impl.beginTurn(filesState(dir), 12, { run, kind: plan.kind, head: H1, events: plan.events }, T0);
    return null;
  };
  fail(1);
  assert.equal(turn("r1"), null);
  // The session is lost: the turn goes back to the inbox with the budgets it used, and is sent again.
  impl.requeueTurn(filesState(dir), { run: "r1", role: "implementer", phase: "revise", ref: { issue: 12, pr: 30 } }, "lost", T0);
  assert.equal(impl.readBinding(filesState(dir), 12).counts.turns, 0);
  assert.equal(turn("r1b"), null);
  impl.endTurn(filesState(dir), 12, "r1b", "awaiting-approval", T0);
  assert.equal(impl.readBinding(filesState(dir), 12).counts.turns, 1, "one real turn");
  for (const n of [2, 3, 4]) {
    fail(n);
    assert.equal(turn(`r${n}`), null, `fail ${n} gets its revision`);
    impl.endTurn(filesState(dir), 12, `r${n}`, "awaiting-approval", T0);
  }
});

test("ci red: a new failure on the same head is a new event; failures left red after a ci-fix turn stall the issue", (t) => {
  const dir = tmp(t);
  let clock = T0;
  const engine = { dir, state: filesState(dir), config, now: () => clock };
  impl.postEvent(filesState(dir), 12, { key: "s", kind: "implement", source: "engine" }, clock);
  impl.beginTurn(filesState(dir), 12, { run: "r1", kind: "implement", events: impl.readBinding(filesState(dir), 12).inbox, pr: 30 }, clock);
  const snap = (checks) => ({ at: new Date(clock).toISOString(), issues: [issue(12, ["Working"])], prs: [pr(30, 12, H1, { statusCheckRollup: checks })] });
  const red = (id) => [{ name: "test", conclusion: "FAILURE", databaseId: id, completedAt: new Date(clock).toISOString() }];
  assert.equal(ciRedEvents(engine, snap(red(1))).length, 1);
  impl.endTurn(filesState(dir), 12, "r1", "awaiting-approval", clock);
  // The ci-fix turn runs and ends without a push; the failure is still the same check run.
  const plan = impl.planTurn(impl.readBinding(filesState(dir), 12), H1);
  impl.beginTurn(filesState(dir), 12, { run: "r2", kind: plan.kind, head: H1, events: plan.events }, clock);
  assert.deepEqual(ciRedEvents(engine, snap(red(1))), [], "the turn runs: nothing to add");
  clock += 60_000;
  impl.endTurn(filesState(dir), 12, "r2", "awaiting-approval", clock);
  // A re-run of the check that fails again is a new failure: a new event, and the per-head budget counts it.
  clock += 60_000;
  assert.equal(ciRedEvents(engine, snap(red(2))).length, 1);
  assert.equal(impl.readBinding(filesState(dir), 12).inbox.length, 1);
  const again = impl.planTurn(impl.readBinding(filesState(dir), 12), H1);
  impl.beginTurn(filesState(dir), 12, { run: "r3", kind: again.kind, head: H1, events: again.events }, clock);
  assert.equal(impl.readBinding(filesState(dir), 12).counts.ciFix[H1], 2);
  clock += 60_000;
  impl.endTurn(filesState(dir), 12, "r3", "awaiting-approval", clock);
  // The same failure still red in a snapshot after that turn ended: nobody is on it, a recorded stall.
  clock += 60_000;
  const stalled = ciRedEvents(engine, snap(red(2)));
  assert.equal(stalled[0].stalled, true);
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /CI is still red on head 111111111111 \(test\) after a ci-fix turn/);
  assert.deepEqual(readStalls(filesState(dir)).map((s) => s.key), ["implementer:12"]);
});

test("ci red: a binding that waits on main CI is not stalled for the red its ci-fix turn already saw", (t) => {
  const dir = tmp(t);
  const engine = { dir, state: filesState(dir), config, now: () => T0 };
  impl.postEvent(filesState(dir), 12, { key: "s", kind: "implement", source: "engine" }, T0);
  impl.beginTurn(filesState(dir), 12, { run: "r1", kind: "implement", events: impl.readBinding(filesState(dir), 12).inbox, pr: 30 }, T0);
  const snap = { at: new Date(T0).toISOString(), issues: [issue(12, ["Working"])], prs: [pr(30, 12, H1, { statusCheckRollup: [{ name: "test", conclusion: "FAILURE", databaseId: 1, completedAt: new Date(T0).toISOString() }] })] };
  assert.equal(ciRedEvents(engine, snap).length, 1);
  impl.endTurn(filesState(dir), 12, "r1", "awaiting-approval", T0);
  const plan = impl.planTurn(impl.readBinding(filesState(dir), 12), H1);
  impl.beginTurn(filesState(dir), 12, { run: "r2", kind: plan.kind, head: H1, events: plan.events }, T0);
  impl.endTurn(filesState(dir), 12, "r2", "awaiting-approval", T0 + 60_000);
  impl.setWait(filesState(dir), 12, { on: "main-green", by: "implementer", why: "main is red" }, T0 + 60_000);
  assert.deepEqual(ciRedEvents({ ...engine, now: () => T0 + 120_000 }, snap), []);
  assert.equal(impl.readBinding(filesState(dir), 12).stall, null);
});

test("tick: a session whose permission mode cannot be switched stalls; the maintainer's retry replaces it on the same model with its conversation", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  snapshot.prs.push(pr(30, 12, H1));
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", head: H1 }));
  advance(30_000);
  await tick(engine);
  const verifier = runs.listRuns(dir, { role: "verifier" })[0];
  // The agent's mode drifted and the backend cannot switch it back.
  mem.setMode({ agentId }, "plan");
  mem.setMode = () => null;
  mem.finish(verifier.run, report({ role: "verifier", issue: null, pr: 30, status: "fail", next: "implementer", head: H1 }));
  advance(30_000);
  const t2 = await tick(engine);
  const waiting = t2.started.find((s) => s.job.role === "implementer");
  assert.equal(runs.readRun(dir, waiting.run).state, "cancelled", "no replacement by itself");
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /cannot take the next turn/);
  assert.equal(impl.readBinding(filesState(dir), 12).inbox.length, 1, "the verifier's fail waits in the inbox");
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.options[0].label, "Continue in a new session");
  assert.doesNotMatch(d.question, /accept-edits|bypassPermissions|promptUnmatched/);
  assert.equal(d.options[0].maintainerOnly, true, "a replacement is a new agent: the maintainer's");
  assert.throws(() => decisions.decide(dir, d.id, "retry", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, d.id, "retry", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the revise turn starts");
  const next = runs.readRun(dir, turn.run);
  assert.equal(next.state, "running");
  assert.notEqual(next.backend.agentId, agentId, "a replacement session");
  assert.equal(next.provider, "claude", "on the same model");
  const replacement = mem.agents.get(next.backend.agentId);
  assert.equal(replacement.spec.attachments?.length, 1, "it carries the old conversation (forkContext)");
  assert.equal(mem.agents.get(agentId).archived, true, "the replaced session is archived: one writer");
  assert.ok(readEvents(dir, { run: next.run }).some((e) => e.kind === "run.handoff" && e.context === "fork"));
  const b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.agent.agentId, next.backend.agentId);
  assert.equal(b.stall, null);
  assert.equal(b.replaceApproved, undefined, "the approval is used once");
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("tick: a closed session (not running) takes the next turn itself: no replacement, no decision (#414)", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  snapshot.prs.push(pr(30, 12, H1));
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", head: H1 }));
  advance(30_000);
  await tick(engine);
  const verifier = runs.listRuns(dir, { role: "verifier" })[0];
  mem.byRun(first).status = "closed"; // Paseo's resting state after a turn; a message wakes the agent
  mem.finish(verifier.run, report({ role: "verifier", issue: null, pr: 30, status: "fail", next: "implementer", head: H1 }));
  mem.byRun(first).status = "closed";
  advance(30_000);
  const t2 = await tick(engine);
  const next = runs.readRun(dir, t2.started.find((s) => s.job.role === "implementer").run);
  assert.equal(next.state, "running", "the turn was delivered, not left in starting (#458)");
  assert.equal(next.backend.agentId, agentId, "the same session");
  assert.equal(impl.readBinding(filesState(dir), 12).stall ?? null, null);
  assert.deepEqual(decisions.openDecisions(dir), []);
});

test("handover head: from the implementer's report, else settled by the verifier's checked head; never a guessed one", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  // The snapshot still shows an older head than the one the implementer handed over.
  snapshot.prs.push(pr(30, 12, H0));
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify" }));
  advance(30_000);
  await tick(engine);
  let b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.lastHandoverHead, null, "no head guessed from the snapshot");
  assert.equal(b.handoverPending, true);
  assert.match(impl.turnText({ kind: "revise", head: H1, previousHandoverHead: null, handoverPending: true, events: [] }).join("\n"), /Previous handover head: not recorded/);
  const verifier = runs.listRuns(dir, { role: "verifier" })[0];
  mem.finish(verifier.run, report({ role: "verifier", issue: 12, pr: 30, status: "fail", next: "implementer", head: H1 }));
  advance(30_000);
  await tick(engine);
  b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.lastHandoverHead, H1, "the verifier's checked head");
  assert.equal(b.handoverPending, false);
});

test("pinned model: a maintainer re-pin moves the next turn to a replacement on the new model; an unusable pinned provider stalls", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  snapshot.prs.push(pr(30, 12, H1));
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "needs-user", next: "maintainer", needs: "Which API?" }));
  advance(30_000);
  await tick(engine);
  // The maintainer's re-pin goes to a provider the profile uses.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: [...(engine.config.dispatch.providers ?? []), "codex"] } };
  impl.repinBinding(filesState(dir), 12, { provider: "codex", model: null }, "alice", engine.now());
  impl.approveReplacement(filesState(dir), 12, "alice", engine.now());
  impl.postEvent(filesState(dir), 12, { key: "m1", kind: "revise", source: "maintainer", text: "Use the new API." }, engine.now());
  advance(30_000);
  const t2 = await tick(engine);
  const next = runs.readRun(dir, t2.started.find((s) => s.job.role === "implementer").run);
  assert.equal(next.provider, "codex");
  assert.notEqual(next.backend.agentId, agentId, "a replacement on the new model");
  assert.equal(mem.agents.get(agentId).archived, true);
  assert.equal(impl.readBinding(filesState(dir), 12).agent.provider, "codex");
  mem.finish(next.run, report({ role: "implementer", issue: 12, pr: 30, status: "needs-user", next: "maintainer", needs: "Again?" }));
  advance(30_000);
  await tick(engine);
  // The pinned provider is no longer defined: waiting cannot fix it, so the issue stalls with a recorded reason.
  impl.repinBinding(filesState(dir), 12, { provider: "nosuch" }, "alice", engine.now());
  impl.postEvent(filesState(dir), 12, { key: "m2", kind: "revise", source: "maintainer", text: "Go on." }, engine.now());
  advance(30_000);
  const t4 = await tick(engine);
  assert.ok(t4.refused.some((r) => r.job.issue === 12 && r.reasons.some((x) => /Unknown provider "nosuch"/.test(x))));
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /pinned provider nosuch cannot be used/);
  assert.deepEqual(readStalls(filesState(dir)).map((s) => s.key), ["implementer:12"]);
});

test("decisions: a stalled implementer gets a stalled decision; the supervisor's retry sends the next turn to the same session", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  const agentId = impl.readBinding(filesState(dir), 12).agent.agentId;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "failed", next: "retry", summary: "tests would not run" }));
  advance(30_000);
  await tick(engine);
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /reported failed/);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual([d.kind, d.target, d.options.map((o) => o.id)], ["stalled", "issue-12", ["retry", "fresh", "hold", "drop", "close"]]);
  assert.deepEqual(d.options.filter((o) => o.maintainerOnly).map((o) => o.id), ["fresh", "drop", "close"], "the same session's retry is the supervisor's too");
  assert.equal(d.maintainerOnly, undefined, "the supervisor may answer it");
  assert.equal(d.facts.original, impl.readBinding(filesState(dir), 12).provider + (impl.readBinding(filesState(dir), 12).model ? `/${impl.readBinding(filesState(dir), 12).model}` : ""));
  assert.equal(d.facts.proposed, d.facts.original, "retry stays on the pinned model");
  assert.match(d.facts.quota, /available/);
  assert.equal(d.title, "Issue 12");
  assert.match(d.question, /^The implementer stopped:/);
  assert.match(d.options[0].effect, /resumes the current session .* for #12 to try again/);
  assert.doesNotMatch(d.options[0].effect, /turn budgets start over/);
  setMode(dir, "autopilot");
  decisions.decide(dir, d.id, "retry", { by: "supervisor:1", fromAgent: true });
  advance(30_000);
  const t3 = await tick(engine);
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the next turn starts");
  assert.equal(runs.readRun(dir, turn.run).backend.agentId, agentId, "the same session takes it");
  const b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.stall, null);
  assert.deepEqual(readStalls(filesState(dir)), []);
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
});

test("decisions: fresh starts a new session on the same model without the old conversation; the supervisor cannot choose it", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  const old = impl.readBinding(filesState(dir), 12).agent.agentId;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "failed", next: "retry", summary: "stuck in a loop" }));
  advance(30_000);
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.throws(() => decisions.decide(dir, d.id, "fresh", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  assert.match(decisions.describeDecision(d), /fresh \(Start fresh from GitHub, maintainer only\)/);
  decisions.decide(dir, d.id, "fresh", { by: "alice" });
  advance(30_000);
  const t3 = await tick(engine);
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the next turn starts");
  const b = impl.readBinding(filesState(dir), 12);
  assert.notEqual(b.agent.agentId, old, "a new session");
  assert.equal(b.provider, "claude", "on the same model");
  assert.equal(b.freshSession, undefined);
  assert.equal(b.history.findLast((h) => h.what === "bind").how, "fresh");
  assert.equal(mem.agents.get(old).archived, true, "the old session is archived");
  assert.equal(readEvents(dir, { kind: "run.handoff" }).at(-1).context, "github", "no conversation carried over");
  assert.equal(b.stall, null);
});

test("decisions: drop gives the work up: runs cancelled, the session released, the PR closed and the issue back in Triage", async (t) => {
  const { dir, mem, engine, advance, snapshot } = setup(t, { issues: [issue(12, ["Ready"])] });
  const calls = [];
  engine.mergeGh = { comment: (n, body) => calls.push(["comment", n, body.split("\n")[0]]), gh: (...a) => calls.push(a), setState: (n, _s, to) => calls.push(["state", n, to]) };
  const first = (await tick(engine)).started[0].run;
  const agentId = impl.readBinding(filesState(dir), 12).agent.agentId;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 40, status: "failed", next: "retry", summary: "wrong approach" }));
  snapshot.prs.push(pr(40, 12, H1));
  advance(30_000);
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.throws(() => decisions.decide(dir, d.id, "drop", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, d.id, "drop", { by: "alice", note: "not worth it" });
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(t3.givenUp, [{ issue: 12, pr: 40, done: true }]);
  assert.equal(impl.readBinding(filesState(dir), 12), null, "the session is released");
  assert.equal(mem.agents.get(agentId).archived, true);
  assert.deepEqual(readStalls(filesState(dir)), []);
  assert.deepEqual(calls, [
    ["comment", 40, "<!-- apm:dropped -->"], ["pr", "close", "40"],
    ["state", 12, "Triage"], ["comment", 12, "<!-- apm:dropped -->"],
  ]);
  assert.equal(t3.started.filter((s) => s.job.issue === 12).length, 0, "nothing starts on it");
});

test("recovery step 4: a pinned provider that is gone stalls with a maintainer-only model decision; its answer re-pins", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Which API?" }));
  advance(30_000);
  await tick(engine);
  // The profile no longer defines the provider issue 12 is pinned to.
  impl.editBinding(filesState(dir), 12, (b) => ({ ...b, provider: "nosuch", model: null }));
  impl.postEvent(filesState(dir), 12, { key: "m1", kind: "implement", source: "maintainer", text: "Use v2." }, engine.now());
  advance(30_000);
  await tick(engine);
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /pinned provider nosuch cannot be used/);
  const d = decisions.openDecisions(dir).find((x) => x.kind === "implementer-handoff");
  assert.ok(d, "the stall offers the model change");
  assert.deepEqual(d.options.map((o) => o.id), ["model-1", "wait"]);
  assert.equal(d.maintainerOnly, true);
  assert.throws(() => decisions.decide(dir, d.id, "model-1", { by: "supervisor", fromAgent: true }), /maintainer-only/);
  decisions.decide(dir, d.id, "model-1", { by: "alice", now: engine.now() });
  advance(30_000);
  const t3 = await tick(engine);
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the next turn starts on the chosen model");
  assert.equal(runs.readRun(dir, turn.run).provider, "claude");
  const b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.provider, "claude");
  assert.equal(b.model, runs.readRun(dir, turn.run).model, "the replacement's model is pinned");
  assert.equal(b.stall, null);
  assert.ok(b.history.some((h) => h.what === "repin" && h.by === "alice"));
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
});

test("recovery step 4b: a pinned provider the profile dropped stalls with a handoff decision while it waits on a pause", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Which API?" }));
  advance(30_000);
  await tick(engine);
  // The profile drops codex (it resolves, but no role uses it) while codex is paused: the turn cannot run and the
  // wait cannot end by waiting, so the maintainer gets the same handoff choice as for a gone provider.
  impl.editBinding(filesState(dir), 12, (b) => ({ ...b, provider: "codex", model: null }));
  impl.postEvent(filesState(dir), 12, { key: "m1", kind: "implement", source: "maintainer", text: "Use v2." }, engine.now());
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-handoff-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { ConfigStore } = await import("../workflow/lib/config/store.mjs");
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  engine.store = store;
  store.addRuntime({ kind: "pause", provider: "codex", reason: "quota", by: "alice" });
  advance(30_000);
  await tick(engine);
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /not in the active profile/);
  const d = decisions.openDecisions(dir).find((x) => x.kind === "implementer-handoff");
  assert.ok(d, "the stall offers the model change");
  assert.deepEqual(d.options.map((o) => o.id), ["model-1", "wait"]);
  assert.equal(d.maintainerOnly, true);
  decisions.decide(dir, d.id, "model-1", { by: "alice", now: engine.now() });
  advance(30_000);
  const t3 = await tick(engine);
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the next turn starts on the chosen model");
  assert.equal(runs.readRun(dir, turn.run).provider, "claude");
  assert.equal(impl.readBinding(filesState(dir), 12).stall, null);
});

test("recovery step 4c: a pin stall keeps waiting on a wait answer without reopening, and lifts itself once the provider is back", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Which API?" }));
  advance(30_000);
  await tick(engine);
  impl.moveImplementer(engine, 12, "codex", { by: "alice", why: "try codex" }, engine.now());
  impl.postEvent(filesState(dir), 12, { key: "m1", kind: "implement", source: "maintainer", text: "Use v2." }, engine.now());
  advance(30_000);
  await tick(engine);
  assert.match(impl.readBinding(filesState(dir), 12).stall.reason, /not in the active profile/);
  const d = decisions.openDecisions(dir).find((x) => x.kind === "implementer-handoff");
  assert.ok(d, "the stall offers the model change");
  // A wait answer keeps the stall: the next ticks admit nothing and open no second card.
  decisions.decide(dir, d.id, "wait", { by: "alice", now: engine.now() });
  advance(30_000);
  await tick(engine);
  assert.ok(impl.readBinding(filesState(dir), 12).stall, "wait keeps the stall");
  assert.equal(decisions.openDecisions(dir).filter((x) => x.kind === "implementer-handoff").length, 0, "no duplicate card");
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
  // The profile uses the provider again: the stall lifts itself and the waiting turn runs.
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, providers: ["claude", "codex"] } };
  advance(30_000);
  const t3 = await tick(engine);
  assert.equal(impl.readBinding(filesState(dir), 12).stall, null);
  assert.ok(readEvents(dir).some((e) => e.kind === "stall.resolved"), "the lift is recorded");
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the waiting turn runs once the provider is back");
  assert.equal(runs.readRun(dir, turn.run).provider, "codex");
});

test("recovery: a backend that cannot tell whether the bound session is alive makes the turn wait, never replaces it", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Which API?" }));
  advance(30_000);
  await tick(engine);
  const status = mem.status;
  let disconnected = true;
  mem.status = (h) => {
    if (h?.agentId === agentId && disconnected) throw new Error("websocket disconnected");
    return status(h);
  };
  impl.postEvent(filesState(dir), 12, { key: "m1", kind: "implement", source: "maintainer", text: "Use v2." }, engine.now());
  advance(30_000);
  const t2 = await tick(engine);
  const run = t2.started.find((s) => s.job.role === "implementer").run;
  let r = runs.readRun(dir, run);
  assert.equal(r.state, "starting");
  assert.match(r.note, /cannot tell whether the bound session is alive/);
  assert.equal(r.startIntent.job.handoffFrom.agentId, agentId);
  advance(30_000);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "starting", "still unknown on the next tick: still waiting");
  advance(30_000);
  disconnected = false;
  await tick(engine);
  r = runs.readRun(dir, run);
  assert.equal(r.state, "running");
  assert.equal(r.backend.agentId, agentId, "the turn goes to the bound session once the backend answers");
  assert.equal(r.startIntent, null);
  assert.equal(mem.agents.get(agentId).archived, false);
  assert.equal([...mem.agents.values()].filter((a) => a.labels["apm.role"] === "implementer").length, 1, "no replacement");
  assert.equal(impl.readBinding(filesState(dir), 12).agent.agentId, agentId);
});

test("stalls: an update to a Ready issue never lifts a stall; the maintainer's reply on the issue does", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Which API?" }));
  advance(30_000);
  await tick(engine);
  impl.stallBinding(filesState(dir), 12, "turn budget spent (15 turns on this issue)", engine.now());
  // Somebody (a bot, a stranger, the engine) changes the issue: it is Ready and newer than the last turn.
  advance(30_000);
  snapshot.issues[0] = { ...snapshot.issues[0], updated_at: new Date(engine.now()).toISOString(), items: [{ body: "+1", at: new Date(engine.now()).toISOString(), login: "stranger", bot: false }] };
  advance(30_000);
  const t2 = await tick(engine);
  let b = impl.readBinding(filesState(dir), 12);
  assert.ok(b.stall, "still stalled");
  assert.deepEqual(b.inbox, []);
  assert.equal(t2.started.length, 0);
  // The maintainer replies on the issue (whatever its label): the maintainer's event, the stall lifts, a turn starts.
  snapshot.issues[0] = { ...snapshot.issues[0], labels: [{ name: "Working" }], items: [...snapshot.issues[0].items, { body: "Use v2.", at: new Date(engine.now()).toISOString(), login: "alice", bot: false }] };
  advance(30_000);
  const t3 = await tick(engine);
  b = impl.readBinding(filesState(dir), 12);
  assert.equal(b.stall, null);
  assert.deepEqual(readStalls(filesState(dir)), []);
  const turn = t3.started.find((s) => s.job.role === "implementer");
  assert.ok(turn);
  assert.equal(turn.job.turn.events[0].source, "maintainer");
  assert.match(turn.job.turn.events[0].key, /^reply:12@/);
  assert.equal(b.counts.turns, 1, "the budgets started over");
});

test("split: the parent's binding is released and its session archived once it has no open PR", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])], dispatch: { maxOpenIssues: 1 } });
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "split", next: "dispatch" }));
  advance(30_000);
  await tick(engine);
  assert.ok(impl.readBinding(filesState(dir), 12).split, "the split is recorded");
  advance(30_000);
  await tick(engine);
  advance(3 * 60_000);
  await tick(engine);
  assert.equal(impl.readBinding(filesState(dir), 12), null, "the tracker no longer holds a binding (nor a dispatch.maxOpenIssues slot)");
  assert.equal(mem.agents.get(agentId).archived, true);
});

test("tick: a turn sent to the bound session rewrites the worktree's provider settings first (#298)", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const wt = tmp(t);
  execFileSync("git", ["init", "-q"], { cwd: wt });
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.launcher = { ...engine.launcher, build: (job) => ({ prompt: `work on ${job.issue}`, cwd: wt, title: "Fix it" }) };
  const first = (await tick(engine)).started[0].run;
  const agentId = mem.byRun(first).handle.agentId;
  const file = path.join(wt, ".claude", "settings.local.json");
  // The settings a session was confined with go stale (an older policy denied the worktree itself).
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: [], deny: ["Read(~/.paseo/**)"] } }));
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Allow reads?" }));
  advance(30_000);
  await tick(engine);
  impl.postEvent(filesState(dir), 12, { key: "c1", kind: "revise", head: null, source: "maintainer", text: "A" }, T0);
  advance(30_000);
  const turn = (await tick(engine)).started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the reply starts a turn");
  assert.equal(runs.readRun(dir, turn.run).backend.agentId, agentId, "the same session takes it");
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(!s.permissions.deny.includes("Read(~/.paseo/**)") && s.permissions.allow.includes("Read"), "the current policy is written");
  assert.ok(readEvents(dir, { run: turn.run }).some((e) => e.kind === "run.confine"));
});

test("recovery: a bound session on a pre-v3 Paseo branch (agent-issue-<n>) takes its turn; an unusable one says why (#298)", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { liveSession } = await import("../workflow/lib/engine/recovery.mjs");
  const wt = tmp(t);
  execFileSync("git", ["init", "-q", "-b", "agent-issue-218"], { cwd: wt });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"], { cwd: wt });
  const engine = { config: { branchPrefix: "agent/issue-" } };
  const b = { issue: 218, provider: "claude", model: "sonnet", worktree: wt, agent: { kind: "paseo", agentId: "a1", provider: "claude", model: "sonnet" } };
  const backend = (agent) => ({ kind: "paseo", status: async () => agent });
  assert.equal((await liveSession(engine, b, backend({ id: "a1", status: "idle" }))).agent.id, "a1", "the dashed branch is the issue's branch");
  assert.equal((await liveSession(engine, b, backend({ id: "a1", status: "closed" }))).agent.id, "a1", "closed is Paseo's resting state: usable");
  execFileSync("git", ["checkout", "-q", "-b", "other"], { cwd: wt });
  assert.equal((await liveSession(engine, b, backend({ id: "a1", status: "idle" }))).why, "its worktree is on branch other, not agent/issue-218");
  assert.match((await liveSession(engine, b, backend(null))).why, /no longer exists/);
  assert.match((await liveSession(engine, b, backend({ id: "a1", status: "idle", archived: true }))).why, /archived/);
  assert.match((await liveSession(engine, { ...b, model: "opus" }, backend({ id: "a1" }))).why, /runs claude\/sonnet, but the issue is pinned to claude\/opus/);
});

// A git worktree with one commit on the branch of issue 513.
async function reattachFixture(t) {
  const { execFileSync } = await import("node:child_process");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
  const wt = fs.realpathSync(tmp(t));
  git(wt, "init", "-q", "-b", "agent/issue-513");
  git(wt, "commit", "-q", "--allow-empty", "-m", "x");
  const dir = tmp(t);
  const engine = { dir, state: filesState(dir), config: { branchPrefix: "agent/issue-" }, now: () => T0 };
  const b = { issue: 513, provider: "claude", model: "sonnet", worktree: wt, agent: { kind: "paseo", agentId: "a1", provider: "claude", model: "sonnet" } };
  const backend = { kind: "paseo", status: async () => ({ id: "a1", status: "idle" }) };
  const branch = () => { try { return git(wt, "symbolic-ref", "--short", "HEAD"); } catch { return null; } };
  return { git, wt, dir, engine, b, backend, branch };
}

test("recovery: a worktree detached at its branch tip is put back on the branch and takes the turn (#513)", async (t) => {
  const { liveSession } = await import("../workflow/lib/engine/recovery.mjs");
  const f = await reattachFixture(t);
  const tip = f.git(f.wt, "rev-parse", "HEAD");
  f.git(f.wt, "checkout", "-q", "--detach");
  assert.equal(f.branch(), null);
  assert.equal((await liveSession(f.engine, f.b, f.backend)).agent.id, "a1");
  assert.equal(f.branch(), "agent/issue-513");
  assert.deepEqual(readEvents(f.dir).filter((e) => e.kind === "worktree.reattached").map((e) => [e.issue, e.branch, e.head]), [[513, "agent/issue-513", tip]]);
});

test("recovery: a detached worktree at another commit, with local changes, or whose branch is elsewhere stays unusable (#513)", async (t) => {
  const { liveSession } = await import("../workflow/lib/engine/recovery.mjs");
  // Another commit.
  let f = await reattachFixture(t);
  f.git(f.wt, "checkout", "-q", "--detach");
  f.git(f.wt, "commit", "-q", "--allow-empty", "-m", "y");
  const moved = f.git(f.wt, "rev-parse", "HEAD");
  assert.match((await liveSession(f.engine, f.b, f.backend)).why, /not on a branch/);
  assert.equal(f.git(f.wt, "rev-parse", "HEAD"), moved);
  assert.equal(f.branch(), null);
  // Local changes.
  f = await reattachFixture(t);
  f.git(f.wt, "checkout", "-q", "--detach");
  fs.writeFileSync(path.join(f.wt, "dirty.txt"), "x");
  assert.match((await liveSession(f.engine, f.b, f.backend)).why, /not on a branch/);
  assert.equal(f.branch(), null);
  // The branch is checked out in another worktree.
  f = await reattachFixture(t);
  f.git(f.wt, "checkout", "-q", "--detach");
  const other = path.join(fs.realpathSync(tmp(t)), "other");
  f.git(f.wt, "worktree", "add", "-q", other, "agent/issue-513");
  assert.match((await liveSession(f.engine, f.b, f.backend)).why, /not on a branch/);
  assert.equal(f.branch(), null);
  assert.equal(readEvents(f.dir).filter((e) => e.kind === "worktree.reattached").length, 0);
});

test("tick: a bound implementer's next turn stalls with a handoff decision while the profile drops its pinned provider", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Which API?" }));
  advance(30_000);
  await tick(engine);
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "codex", providers: ["codex"], roles: {} }, review: { ...engine.config.review, providers: ["codex"] } };
  impl.postEvent(filesState(dir), 12, { key: "m1", kind: "implement", source: "maintainer", text: "Use v2." }, engine.now());
  advance(30_000);
  const t2 = await tick(engine);
  assert.ok(!t2.started.some((s) => s.job.role === "implementer"), "the claude-pinned turn does not start");
  assert.ok(t2.refused.some((r) => r.job.issue === 12 && r.reasons.some((x) => /claude is not in the active profile/.test(x))));
  // Contract change: a profile-dropped provider stalls with the handoff choice instead of parking silently
  // with no board or CLI control to move the binding; answering "wait" keeps waiting.
  const b = impl.readBinding(filesState(dir), 12);
  assert.match(b.stall.reason, /not in the active profile/);
  assert.equal(b.inbox.length, 1, "the event stays in the inbox");
  const d = decisions.openDecisions(dir).find((x) => x.kind === "implementer-handoff");
  assert.ok(d, "the stall offers the model change");
  assert.deepEqual(d.options.map((o) => o.id), ["model-1", "wait"]);
});

test("refusal: a waiting event keeps admission's reasons on the binding; written on change only, gone when the turn starts (#940)", async (t) => {
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"]), issue(13, ["PendingReview"])], prs: [pr(31, 13, H1)] });
  const state = filesState(dir);
  const first = (await tick(engine)).started.find((s) => s.job.issue === 12).run; // the only implementer slot is busy now
  // An issue the engine started has begun a turn before (no hand-back card).
  impl.editBinding(state, 13, (b) => ({ ...b, history: [{ at: new Date(T0).toISOString(), what: "turn" }] }), T0);
  impl.postEvent(state, 13, { key: "r1", kind: "revise", head: null, source: "verifier", pr: 31, text: "fix" }, T0);
  // A dry run writes nothing.
  await tick({ ...engine, dryRun: true });
  assert.equal(impl.readBinding(state, 13).refusal, undefined);
  const t1 = await tick(engine);
  assert.match(t1.refused.find((r) => r.job.issue === 13).reasons.join(), /capacity: 1 of 1 implementer slots busy/);
  const b1 = impl.readBinding(state, 13);
  assert.equal(b1.refusal.kind, "revise");
  assert.equal(impl.refusalText(b1), "not sent: capacity: 1 of 1 implementer slots busy");
  // The merge queue entry names the waiting events and the busy slots; the queued list has one entry for the turn.
  assert.equal(implementerHoldOf(engine, pr(31, 13, H1)).why, "the implementer has 1 event(s) waiting (revise); not sent: capacity: 1 of 1 implementer slots busy");
  assert.deepEqual(queuedList(dir).filter((q) => q.role === "implementer").map((q) => [q.issue, q.pr, q.phase, q.selfClearing]), [[13, 31, "revise", false]]);
  // The same refusal on the next tick writes nothing: `at` stays the time of the change.
  advance(30_000);
  await tick(engine);
  assert.equal(impl.readBinding(state, 13).refusal.at, b1.refusal.at);
  // Another cause comes first: a pause, stall or turn hides the old reason.
  assert.equal(impl.refusalOf({ ...b1, paused: { why: "x" } }), null);
  assert.equal(impl.refusalOf({ ...b1, stall: { reason: "x" } }), null);
  assert.equal(impl.refusalOf({ ...b1, turn: { run: "r" } }), null);
  // The slot frees: the turn starts and the refusal is gone.
  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "q" }));
  advance(30_000);
  const t3 = await tick(engine);
  assert.ok(t3.started.some((s) => s.job.issue === 13));
  assert.equal(impl.readBinding(state, 13).refusal, undefined);
  assert.equal(implementerHoldOf(engine, pr(31, 13, H1)).why, "the implementer is in a revise turn");
});

test("refusal: an emptied inbox drops the refusal; a self-clearing refusal says it resumes by itself (#940)", (t) => {
  const dir = tmp(t);
  const state = filesState(dir);
  impl.postEvent(state, 12, { key: "r1", kind: "revise", head: H1, source: "verifier", text: "fix" }, T0);
  impl.setRefusal(state, 12, { kind: "revise", reasons: ["quota: claude 95%"], selfClearing: true }, T0);
  assert.equal(impl.refusalText(impl.readBinding(state, 12)), "not sent: quota: claude 95%; resumes by itself");
  impl.dropStale(state, 12, ["r1"], T0);
  assert.equal(impl.readBinding(state, 12).refusal, undefined);
  assert.equal(impl.refusalText(impl.readBinding(state, 12)), null);
  // A changed reason is a new write; an unchanged one is not.
  impl.postEvent(state, 12, { key: "r2", kind: "revise", head: H1, source: "verifier", text: "fix" }, T0);
  impl.setRefusal(state, 12, { kind: "revise", reasons: ["a"], selfClearing: false }, T0);
  impl.setRefusal(state, 12, { kind: "revise", reasons: ["a"], selfClearing: false }, T0 + 5000);
  assert.equal(impl.readBinding(state, 12).refusal.at, new Date(T0).toISOString());
  impl.setRefusal(state, 12, { kind: "revise", reasons: ["b"], selfClearing: false }, T0 + 6000);
  assert.equal(impl.readBinding(state, 12).refusal.at, new Date(T0 + 6000).toISOString());
  impl.clearRefusal(state, 12, T0);
  assert.equal(impl.readBinding(state, 12).refusal, undefined);
});

test("refusal: a stall, pause or wait ends it for good; lifting one brings no old reason back", (t) => {
  const dir = tmp(t);
  const state = filesState(dir);
  impl.postEvent(state, 12, { key: "r1", kind: "revise", head: H1, source: "verifier", text: "fix" }, T0);
  const refuse = () => impl.setRefusal(state, 12, { kind: "revise", reasons: ["capacity: 2 of 2 implementer slots busy"], selfClearing: false }, T0);
  refuse();
  impl.editBinding(state, 12, (b) => Object.assign(b, { paused: { by: "m", at: "x", reason: "r" } }));
  impl.editBinding(state, 12, (b) => { delete b.paused; return b; });
  assert.equal(impl.readBinding(state, 12).refusal, undefined);
  refuse();
  impl.stallBinding(state, 12, "needs a decision", T0);
  impl.editBinding(state, 12, (b) => { b.stall = null; return b; });
  assert.equal(impl.readBinding(state, 12).refusal, undefined);
  refuse();
  impl.setWait(state, 12, { signal: "main-green", target: null, by: "engine", why: "w" }, T0);
  impl.editBinding(state, 12, (b) => { b.wait = null; return b; });
  assert.equal(impl.readBinding(state, 12).refusal, undefined);
  // Admission refusing again for the same reasons now records a new time.
  impl.setRefusal(state, 12, { kind: "revise", reasons: ["capacity: 2 of 2 implementer slots busy"], selfClearing: false }, T0 + 9000);
  assert.equal(impl.readBinding(state, 12).refusal.at, new Date(T0 + 9000).toISOString());
});

test("decisions: repin supersedes open stalled card on profile change and re-pins binding in a fresh session", async (t) => {
  const exploreIssue = issue(12, ["Ready", "Explore"]);
  const { dir, mem, engine, advance } = setup(t, {
    issues: [exploreIssue],
    dispatch: { provider: "codex", providers: ["codex"], roles: { implementer: ["codex"] } },
  });
  engine.config = {
    ...engine.config,
    providers: {
      ...engine.config.providers,
      codex: {
        ...engine.config.providers?.codex,
        command: ["codex", "exec", "-c", "model_reasoning_effort={effort}"],
        tiers: { light: "gpt-6-luna", standard: "gpt-6.2-sol", deep: "gpt-6.3-astra" },
        models: { Explore: "light", M: "standard", default: "M" },
        efforts: { light: "low", standard: "high", default: "medium" },
      },
    },
  };

  // Start on light tier (gpt-6-luna) and stall.
  const first = (await tick(engine)).started[0].run;
  const b0 = impl.readBinding(filesState(dir), 12);
  const oldAgentId = b0.agent.agentId;
  assert.equal(b0.provider, "codex");
  assert.equal(b0.model, "gpt-6-luna");
  assert.equal(b0.thinking, "low");
  assert.equal(b0.worktree, "/tmp/wt");

  mem.finish(first, report({ role: "implementer", issue: 12, pr: null, status: "failed", next: "retry", summary: "light model failed" }));
  advance(30_000);
  await tick(engine);

  const [d1] = decisions.openDecisions(dir);
  assert.equal(d1.kind, "stalled");
  assert.equal(d1.facts.original, "codex/gpt-6-luna");
  assert.equal(d1.facts.proposed, "codex/gpt-6-luna");
  assert.equal(d1.options.some((o) => o.id === "repin"), false, "no repin when resolved model equals pinned model");

  // Update profile mapping for Explore from light to standard (gpt-6.2-sol).
  engine.config.providers.codex.models.Explore = "standard";
  advance(30_000);
  await tick(engine);

  const oldCard = decisions.readDecision(dir, d1.id);
  const openAfterChange = decisions.openDecisions(dir);
  assert.equal(openAfterChange.length, 1);
  const d2 = openAfterChange[0];
  assert.notEqual(d2.id, d1.id);
  assert.equal(oldCard.status, "superseded");
  assert.equal(oldCard.supersededBy, d2.id);
  assert.equal(d2.facts.original, "codex/gpt-6-luna");
  assert.equal(d2.facts.proposed, "codex/gpt-6.2-sol");
  assert.deepEqual(d2.context.repin, { provider: "codex", model: "gpt-6.2-sol", thinking: "high" });
  const repinOpt = d2.options.find((o) => o.id === "repin");
  assert.ok(repinOpt, "repin option offered");
  assert.equal(repinOpt.maintainerOnly, true);
  assert.match(decisions.describeDecision(d2), /repin \(Use codex\/gpt-6\.2-sol, maintainer only\)/);

  // Unchanged profile does not churn the open card.
  advance(30_000);
  await tick(engine);
  assert.deepEqual(decisions.openDecisions(dir).map((d) => d.id), [d2.id], "no churn when profile unchanged");

  // Missing snapshot does not churn or remove repin.
  assert.deepEqual(openStallDecisions(engine, null, engine.now()), []);
  assert.deepEqual(decisions.openDecisions(dir).map((d) => d.id), [d2.id]);

  // Supervisor may recommend repin, but cannot answer it.
  const rec = decisions.recommend(dir, d2.id, "repin", { why: "profile now maps Explore to standard", by: "supervisor:1" });
  assert.equal(rec.recommendation.option, "repin");
  assert.throws(() => decisions.decide(dir, d2.id, "repin", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  assert.throws(() => decisions.decide(dir, d2.id, "repin", { by: "stranger", maintainers: ["alice"] }), (e) => e.code === "MAINTAINER_ONLY");

  // Unauthorized answer reaching applyDecision is reopened without modifying the binding.
  const unauth = { ...d2, status: "answered", answer: { option: "repin", by: "stranger", at: new Date(engine.now()).toISOString(), applied: null } };
  engine.state.decisions.put(unauth);
  applyDecision(engine, unauth, { authorized: false, now: engine.now() });
  assert.equal(decisions.readDecision(dir, d2.id).status, "open");
  assert.equal(impl.readBinding(filesState(dir), 12).model, "gpt-6-luna");

  // Maintainer answers repin: binding re-pins, stall lifts, fresh session starts on standard model in same worktree.
  decisions.decide(dir, d2.id, "repin", { by: "alice", maintainers: ["alice"] });
  advance(30_000);
  const tNext = await tick(engine);
  const turn = tNext.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "next turn starts after repin");
  const nextRun = runs.readRun(dir, turn.run);
  assert.equal(nextRun.provider, "codex");
  assert.equal(nextRun.model, "gpt-6.2-sol");
  assert.equal(nextRun.thinking, "high");

  const b1 = impl.readBinding(filesState(dir), 12);
  assert.equal(b1.provider, "codex");
  assert.equal(b1.model, "gpt-6.2-sol");
  assert.equal(b1.thinking, "high");
  assert.equal(b1.worktree, "/tmp/wt", "worktree stays");
  assert.equal(b1.stall, null, "stall lifted");
  assert.equal(b1.freshSession, undefined, "freshSession consumed");
  assert.notEqual(b1.agent.agentId, oldAgentId, "fresh agent started");
  assert.equal(b1.history.findLast((h) => h.what === "bind").how, "fresh");
  assert.equal(mem.agents.get(oldAgentId).archived, true, "old agent archived");
  assert.equal(readEvents(dir, { kind: "run.handoff" }).at(-1).context, "github");
  assert.equal(readEvents(dir, { kind: "implementer.repin" }).at(-1).model, "gpt-6.2-sol");
  assert.equal(decisions.readDecision(dir, d2.id).answer.applied.what, "repin:codex/gpt-6.2-sol");
});

test("decisions: repin edge cases and backward compatibility for legacy stalled cards", (t) => {
  const exploreIssue = issue(21, ["Ready", "Explore"]);
  const { dir, engine, snapshot } = setup(t, {
    issues: [exploreIssue],
    dispatch: { provider: "codex", providers: ["codex"], roles: { implementer: ["codex"] } },
  });
  engine.config = {
    ...engine.config,
    providers: {
      ...engine.config.providers,
      codex: {
        command: ["codex", "exec"],
        tiers: { light: "gpt-6-luna", standard: "gpt-6.2-sol" },
        models: { Explore: "light", M: "standard", default: "M" },
        efforts: { light: "low", standard: "high", default: "medium" },
      },
    },
  };

  // Legacy binding and legacy open stalled card without context.repin load and behave cleanly.
  impl.bindAgent(engine.state, 21, {
    agent: { kind: "memory", agentId: "ag-21" }, provider: "codex", model: "gpt-6-luna", thinking: "low", worktree: "/tmp/wt",
  }, "create", T0);
  recordStall(engine.state, {
    key: "implementer:21", kind: "implementer", issue: 21, provider: "codex", model: "gpt-6-luna",
    reason: "failed", at: new Date(T0).toISOString(),
  }, T0);
  const { decision: legacy } = decisions.requestDecision(engine.state, {
    kind: "stalled", key: `stall:implementer:21@${new Date(T0).toISOString()}`, target: "issue-21",
    ref: { issue: 21, pr: null }, question: "The implementer stopped: failed.",
    facts: { original: "codex/gpt-6-luna", proposed: "codex/gpt-6-luna", quota: "codex available" },
    options: [
      { id: "retry", label: "Retry", effect: "retries" },
      { id: "fresh", label: "Start fresh from GitHub", effect: "fresh", maintainerOnly: true },
      { id: "hold", label: "Park it", effect: "holds" },
    ],
    context: { stall: "implementer:21", at: new Date(T0).toISOString(), kind: "implementer" },
  }, T0);

  // Effort-only change (same resolved model id) does not offer repin or supersede the open card.
  engine.config.providers.codex.efforts.light = "high";
  assert.deepEqual(openStallDecisions(engine, snapshot, T0 + 1000), []);
  assert.deepEqual(decisions.openDecisions(dir).map((d) => d.id), [legacy.id]);

  // Profile model change supersedes the legacy open card to offer repin.
  engine.config.providers.codex.models.Explore = "standard";
  const [replacedId] = openStallDecisions(engine, snapshot, T0 + 2000);
  assert.ok(replacedId && replacedId !== legacy.id);
  assert.equal(decisions.readDecision(dir, legacy.id).status, "superseded");
  assert.equal(decisions.readDecision(dir, replacedId).facts.proposed, "codex/gpt-6.2-sol");

  // Snapshot lacking the issue (while its PR is still open) does not churn or remove repin.
  recordStall(engine.state, {
    key: "implementer:21", kind: "implementer", issue: 21, pr: 210, provider: "codex", model: "gpt-6-luna",
    reason: "failed", at: new Date(T0).toISOString(),
  }, T0);
  assert.deepEqual(openStallDecisions(engine, { ...snapshot, issues: [], prs: [pr(210, 21, H1)] }, T0 + 2500), []);
  assert.deepEqual(decisions.openDecisions(dir).map((d) => d.id), [replacedId]);

  // Reverting profile back to pinned model supersedes the repin card and removes repin.
  engine.config.providers.codex.models.Explore = "light";
  const [revertedId] = openStallDecisions(engine, snapshot, T0 + 3000);
  assert.ok(revertedId && revertedId !== replacedId);
  const reverted = decisions.readDecision(dir, revertedId);
  assert.equal(reverted.facts.proposed, "codex/gpt-6-luna");
  assert.equal(reverted.options.some((o) => o.id === "repin"), false);

  // Answered card is never superseded when profile changes again.
  decisions.decide(dir, revertedId, "hold", { by: "alice" });
  engine.config.providers.codex.models.Explore = "standard";
  assert.deepEqual(openStallDecisions(engine, snapshot, T0 + 4000), []);
  assert.equal(decisions.readDecision(dir, revertedId).status, "answered");

  // Binding with no pinned model or unresolvable provider: facts.proposed === facts.original and no repin.
  impl.bindAgent(engine.state, 22, {
    agent: { kind: "memory", agentId: "ag-22" }, provider: "codex", model: null, worktree: "/tmp/wt2",
  }, "create", T0);
  recordStall(engine.state, {
    key: "implementer:22", kind: "implementer", issue: 22, provider: "codex", model: null,
    reason: "failed", at: new Date(T0).toISOString(),
  }, T0);
  impl.bindAgent(engine.state, 23, {
    agent: { kind: "memory", agentId: "ag-23" }, provider: "unknown-provider", model: "x", worktree: "/tmp/wt3",
  }, "create", T0);
  recordStall(engine.state, {
    key: "implementer:23", kind: "implementer", issue: 23, provider: "unknown-provider", model: "x",
    reason: "failed", at: new Date(T0).toISOString(),
  }, T0);
  const snap2 = {
    ...snapshot,
    issues: [exploreIssue, issue(22, ["Ready", "Explore"]), issue(23, ["Ready", "Explore"])],
  };
  const opened = openStallDecisions(engine, snap2, T0 + 5000).map((id) => decisions.readDecision(dir, id));
  const d22 = opened.find((d) => d.ref.issue === 22);
  const d23 = opened.find((d) => d.ref.issue === 23);
  assert.equal(d22.facts.proposed, d22.facts.original);
  assert.equal(d22.options.some((o) => o.id === "repin"), false);
  assert.equal(d23.facts.proposed, d23.facts.original);
  assert.equal(d23.options.some((o) => o.id === "repin"), false);
});

test("decisions: replaceOpenId skips replacement if the open card was answered before the lock", (t) => {
  const dir = tmp(t);
  const state = filesState(dir);
  const req = {
    kind: "stalled", key: "stall:implementer:31@2026-12-06T10:00:00.000Z", target: "issue-31",
    ref: { issue: 31, pr: null }, question: "The implementer stopped: failed.",
    facts: { original: "codex/gpt-6-luna", proposed: "codex/gpt-6-luna", quota: "codex available" },
    options: [
      { id: "retry", label: "Retry", effect: "retries" },
      { id: "hold", label: "Park it", effect: "holds" },
    ],
    context: { stall: "implementer:31", at: "2026-12-06T10:00:00.000Z", kind: "implementer" },
  };
  const { decision: d1 } = decisions.requestDecision(state, req, T0);
  // Stale id does not replace an open card.
  const stale = decisions.requestDecision(state, { ...req, replaceOpen: true, replaceOpenId: "d-999" }, T0 + 500);
  assert.equal(stale.created, false);
  assert.deepEqual(decisions.openDecisions(state).map((d) => d.id), [d1.id]);

  // Answering d1 before the replacement takes the lock prevents creating a duplicate card.
  decisions.decide(state, d1.id, "retry", { by: "alice" });
  const raced = decisions.requestDecision(state, { ...req, replaceOpen: true, replaceOpenId: d1.id }, T0 + 1000);
  assert.equal(raced.created, false);
  assert.equal(raced.superseded, null);
  assert.deepEqual(decisions.openDecisions(state), []);
  assert.equal(decisions.readDecision(state, d1.id).status, "answered");
  assert.equal(decisions.allDecisions(state).length, 1);
});

test("decisions: repin is not offered when the pinned provider is dropped from the active profile unless draining", (t) => {
  const exploreIssue = issue(32, ["Ready", "Explore"]);
  const { dir, engine, snapshot } = setup(t, {
    issues: [exploreIssue],
    dispatch: { provider: "claude", providers: ["claude"], roles: { implementer: ["claude"] } },
  });
  engine.config = {
    ...engine.config,
    review: { ...engine.config.review, providers: ["claude"] },
    providers: {
      ...engine.config.providers,
      codex: {
        command: ["codex", "exec", "-c", "model_reasoning_effort={effort}"],
        tiers: { light: "gpt-6-luna", standard: "gpt-6.2-sol" },
        models: { Explore: "standard", M: "standard", default: "M" },
        efforts: { standard: "high", default: "medium" },
      },
    },
  };
  impl.bindAgent(engine.state, 32, {
    agent: { kind: "memory", agentId: "ag-32" }, provider: "codex", model: "gpt-6-luna", thinking: "low", worktree: "/tmp/wt32",
  }, "create", T0);
  recordStall(engine.state, {
    key: "implementer:32", kind: "implementer", issue: 32, provider: "codex", model: "gpt-6-luna",
    reason: "failed", at: new Date(T0).toISOString(),
  }, T0);

  // Without codex in the active profile or draining, repin is not offered.
  const [d1Id] = openStallDecisions(engine, snapshot, T0 + 1000);
  const d1 = decisions.readDecision(dir, d1Id);
  assert.equal(d1.facts.proposed, "codex/gpt-6-luna");
  assert.equal(d1.options.some((o) => o.id === "repin"), false);

  // Adding a runtime drain entry for codex enables repin and supersedes the open card.
  engine.store = { runtime: () => [{ kind: "drain", provider: "codex" }] };
  const [d2Id] = openStallDecisions(engine, snapshot, T0 + 2000);
  assert.ok(d2Id && d2Id !== d1Id);
  const d2 = decisions.readDecision(dir, d2Id);
  assert.equal(decisions.readDecision(dir, d1Id).status, "superseded");
  assert.equal(d2.facts.proposed, "codex/gpt-6.2-sol");
  assert.ok(d2.options.some((o) => o.id === "repin" && o.maintainerOnly));
});

test("requeueTurn: a requeued revise turn continues on a new PR head without dropping as stale (#2575)", async (t) => {
  const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  snapshot.prs.push(pr(30, 12, H0));
  mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", head: H0 }));
  advance(30_000);
  await tick(engine);
  const turnsBefore = impl.readBinding(engine.state, 12).counts.turns;
  impl.postEvent(engine.state, 12, { key: "revise:88c011bdb265", kind: "revise", head: H0, source: "verifier", text: "Fix the failing check.", pr: 30 }, engine.now());
  advance(30_000);
  const t1 = await tick(engine);
  const startedRevise = t1.started.find((s) => s.job.role === "implementer");
  assert.ok(startedRevise, "revise turn starts on head H0");
  const reviseRun = runs.readRun(dir, startedRevise.run);
  assert.equal(impl.readBinding(engine.state, 12).turn.head, H0);
  assert.equal(impl.readBinding(engine.state, 12).counts.turns, turnsBefore + 1);
  // The turn pushed a new commit (head moves from H0 to H1), then stopped before reporting.
  snapshot.prs[0].headRefOid = H1;
  runs.transition(dir, reviseRun.run, "lost", { note: "The original agent is no longer available.", routed: { at: new Date(engine.now()).toISOString(), next: "retry" } }, engine.now());
  impl.requeueTurn(engine.state, reviseRun, "The original agent is no longer available.", engine.now());
  const requeued = impl.readBinding(engine.state, 12);
  assert.equal(requeued.inbox[0].head, null);
  assert.equal(requeued.counts.turns, turnsBefore, "turn budget is returned on requeue");
  assert.equal(requeued.counts.recoveries, 1, "recovery budget is kept on requeue");
  // The next tick dispatches the requeued revise turn on head H1 with the same event key and no drop.
  advance(30_000);
  const t2 = await tick(engine);
  const resumed = t2.started.find((s) => s.job.role === "implementer");
  assert.ok(resumed, "requeued revise turn dispatches on the new head");
  const after = impl.readBinding(engine.state, 12);
  assert.equal(after.turn.kind, "revise");
  assert.equal(after.turn.head, H1);
  assert.deepEqual(after.turn.events.map((e) => e.key), ["revise:88c011bdb265"]);
  assert.equal(after.counts.turns, turnsBefore + 1, "requeued turn counts one time across the head change");
  assert.equal(after.counts.recoveries, 1, "recovery budget stays recorded until the turn settles");
  assert.deepEqual(readEvents(dir, { kind: "implementer.drop" }), []);
});

test("requeueTurn: keeps recovery budget and returns turn budget across a head change (#2575)", (t) => {
  const dir = tmp(t);
  const state = filesState(dir);
  impl.postEvent(state, 12, { key: "revise:budget", kind: "revise", head: H0, source: "verifier", text: "Fix it.", pr: 30 }, T0);
  const planA = impl.planTurn(impl.readBinding(state, 12), H0);
  impl.beginTurn(state, 12, { run: "r1", kind: planA.kind, head: H0, events: planA.events, pr: 30 }, T0);
  assert.equal(impl.readBinding(state, 12).counts.turns, 1);
  assert.equal(impl.readBinding(state, 12).counts.recoveries, 0);
  impl.requeueTurn(state, { run: "r1", role: "implementer", phase: "revise", ref: { issue: 12, pr: 30 } }, "lost", T0 + 1000);
  const afterRequeue = impl.readBinding(state, 12);
  assert.equal(afterRequeue.counts.turns, 0, "turn budget is returned");
  assert.equal(afterRequeue.counts.recoveries, 1, "recovery budget is incremented and kept");
  assert.deepEqual(afterRequeue.inbox.map((e) => [e.key, e.head]), [["revise:budget", null]]);
  const planB = impl.planTurn(afterRequeue, H1);
  assert.deepEqual(planB.stale, []);
  assert.deepEqual(planB.events.map((e) => e.key), ["revise:budget"]);
  impl.beginTurn(state, 12, { run: "r2", kind: planB.kind, head: H1, events: planB.events, pr: 30 }, T0 + 2000);
  const afterDispatch = impl.readBinding(state, 12);
  assert.equal(afterDispatch.counts.turns, 1, "requeued turn counts one time across the head change");
  assert.equal(afterDispatch.counts.recoveries, 1, "recovery budget stays at 1 until the turn settles");
});

test("requeueTurn: an unused inbox event on an old head still drops with implementer.drop (#2575)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Working"])], prs: [pr(30, 12, H1)] });
  impl.postEvent(engine.state, 12, { key: "revise:unused-old-head", kind: "revise", head: H0, source: "verifier", text: "Old fail.", pr: 30 }, engine.now());
  const t1 = await tick(engine);
  assert.equal(t1.started.length, 0);
  const b = impl.readBinding(engine.state, 12);
  assert.deepEqual(b.inbox, []);
  assert.ok(b.seen.includes("revise:unused-old-head"));
  const drops = readEvents(dir, { kind: "implementer.drop" });
  assert.equal(drops.length, 1);
  assert.equal(drops[0].issue, 12);
  assert.deepEqual(drops[0].keys, ["revise:unused-old-head"]);
});

test("requeueTurn: requeued ci-fix and sync-main events keep head and drop on a new PR head (#2575)", async (t) => {
  for (const kind of ["ci-fix", "sync-main"]) {
    const { dir, mem, engine, snapshot, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
    const first = (await tick(engine)).started[0].run;
    snapshot.prs.push(pr(30, 12, H0));
    mem.finish(first, report({ role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", head: H0 }));
    advance(30_000);
    await tick(engine);
    const key = `${kind}:head-bound`;
    impl.postEvent(engine.state, 12, { key, kind, head: H0, source: "engine", text: `${kind} on H0`, pr: 30 }, engine.now());
    advance(30_000);
    const t1 = await tick(engine);
    const started = t1.started.find((s) => s.job.role === "implementer");
    assert.ok(started, `${kind} turn starts on head H0`);
    const run = runs.readRun(dir, started.run);
    snapshot.prs[0].headRefOid = H1;
    runs.transition(dir, run.run, "lost", { note: "lost", routed: { at: new Date(engine.now()).toISOString(), next: "retry" } }, engine.now());
    impl.requeueTurn(engine.state, run, "lost", engine.now());
    assert.equal(impl.readBinding(engine.state, 12).inbox[0].head, H0, `${kind} keeps its head on requeue`);
    advance(30_000);
    const t2 = await tick(engine);
    assert.equal(t2.started.filter((s) => s.job.role === "implementer").length, 0, `${kind} does not dispatch on new head`);
    const drops = readEvents(dir, { kind: "implementer.drop" });
    assert.equal(drops.length, 1);
    assert.deepEqual(drops[0].keys, [key]);
  }
});
