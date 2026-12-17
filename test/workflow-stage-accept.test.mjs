// A stage of a multi-stage issue merged with `Refs #n` outside APM's closing path: the issue waits in PendingReview with
// nothing running, and the engine opens one decision card (accept, wait, close) (workflow/spec/states.md, merge.md).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { askStep, dismissAsks } from "../workflow/lib/engine/asks.mjs";
import { decide, markStep, openDecisions, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { planJobs } from "../workflow/lib/engine/planning.mjs";
import { refersTo, stageAcceptStep, stageCandidates, WAIT_MS } from "../workflow/lib/engine/stage-accept.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { enqueueJobs } from "../workflow/lib/engine/tick.mjs";
import { createRun, newRun } from "../workflow/lib/engine/runs.mjs";
import { bindAgent, readBinding } from "../workflow/lib/engine/implementers.mjs";
import { planItem } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root: "/repo" };
const T0 = Date.parse("2026-12-17T10:00:00Z");
const issue = (extra = {}) => ({ number: 838, title: "Provider load balancer", body: "Stage 2 waits for acceptance.", labels: [{ name: "PendingReview" }], items: [], created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-16T00:00:00Z", complete: true, ...extra });
const pr = (extra = {}) => ({ number: 850, title: "Other", body: "", isDraft: false, headRefName: "feat/other", headRefOid: "a".repeat(40), labels: [], closes: [], ...extra });
const snapOf = (issues, prs = []) => ({ at: "2026-12-17T10:00:00Z", issues, prs });
const timeline = (...sources) => ({ data: { repository: { issue: { timelineItems: { nodes: sources.map((source) => ({ source })) } } } } });
const merged839 = { __typename: "PullRequest", number: 839, title: "Provider balancer", body: "Refs #838", merged: true, mergedAt: "2026-12-16T09:00:00Z", repository: { nameWithOwner: "acme/widgets" } };

function setup(t, { graphql = timeline(merged839), issueState = { state: "open", labels: [{ name: "PendingReview" }] } } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-stage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = { comments: [], states: [], gh: [], reads: 0 };
  const box = { now: T0, graphql, issueState };
  const mergeGh = {
    issueItems: () => [],
    json: (...args) => {
      if (args[1] === "graphql") { log.reads++; return box.graphql; }
      return box.issueState;
    },
    comment: (n, body) => log.comments.push([n, body]),
    setState: (n, _s, to) => log.states.push([n, to]),
    gh: (...args) => log.gh.push(args),
  };
  const engine = { dir, state: filesState(dir), config, now: () => box.now, mergeGh, store: null, repo: "acme/widgets" };
  return { engine, log, box };
}
const stageCards = (engine) => openDecisions(engine.state).filter((d) => d.context?.role === "stage");
// Two ticks: the first only records the candidate, the second reads and opens.
const twice = async (engine, snap, opts) => [await stageAcceptStep(engine, snap, opts), await stageAcceptStep(engine, snap, opts)];

test("refersTo: Refs, Part of and (#n) in the title count; a closing keyword and another number do not", () => {
  assert.equal(refersTo("Refs #838", 838), true);
  assert.equal(refersTo("Part of #838", 838), true);
  assert.equal(refersTo("", 838, { title: "Balancer (#838)" }), true);
  assert.equal(refersTo("Refs #12, #838", 838), true, "a list of references");
  assert.equal(refersTo("Refs #12 and #838", 838), true);
  assert.equal(refersTo("Refs #12, #13", 838), false);
  assert.equal(refersTo("Closes #838", 838), false);
  assert.equal(refersTo("Refs #8380", 838), false);
});

test("AC-1: a PendingReview issue with no PR and a merged Refs PR gets one maintainer-only card on the second tick", async (t) => {
  const { engine, log } = setup(t);
  const snap = snapOf([issue()]);
  const [first, second] = await twice(engine, snap);
  assert.deepEqual(first, []);
  assert.equal(second.length, 1);
  const [d] = stageCards(engine);
  assert.equal(d.key, "ask:stage:issue-838:pr-839");
  assert.equal(d.target, "issue-838");
  assert.equal(d.maintainerOnly, true);
  assert.deepEqual(d.options.map((o) => o.id), ["accept", "wait", "close"]);
  assert.match(d.question, /PR #839 "Provider balancer".*#838 "Provider load balancer"/);
  assert.equal(log.reads, 1);
  // A later tick opens no second card.
  assert.deepEqual(await stageAcceptStep(engine, snap), []);
  assert.equal(stageCards(engine).length, 1);
});

test("AC-2: no card for Manual, a split parent, an open PR (branch, closes or Refs), a live job, a stall, another decision, no merged PR or another repository", async (t) => {
  const cases = {
    manual: { snap: snapOf([issue({ labels: [{ name: "PendingReview" }, { name: "Manual" }] })]) },
    split: { snap: snapOf([issue({ body: "- [ ] #900 child <!-- apm:child a -->" })]) },
    branchPr: { snap: snapOf([issue()], [pr({ headRefName: "agent/issue-838" })]) },
    closesPr: { snap: snapOf([issue()], [pr({ closes: [838] })]) },
    refsPr: { snap: snapOf([issue()], [pr({ body: "Refs #838" })]) },
    working: { snap: snapOf([issue({ labels: [{ name: "Working" }] })]) },
    noMerged: { snap: snapOf([issue()]), graphql: timeline() },
    otherRepo: { snap: snapOf([issue()]), graphql: timeline({ ...merged839, repository: { nameWithOwner: "acme/other" } }) },
    notRefs: { snap: snapOf([issue()]), graphql: timeline({ ...merged839, body: "Mentions #838 only" }) },
    unmerged: { snap: snapOf([issue()]), graphql: timeline({ ...merged839, merged: false }) },
    hold: { snap: snapOf([issue()]), store: { runtime: () => [{ kind: "hold", issue: 838, by: "alice" }] } },
    paused: { snap: snapOf([issue()]), store: { runtime: () => [{ kind: "hold", issue: 838, paused: true, by: "alice" }] } },
    run: { snap: snapOf([issue()]), before: (e) => createRun(e.state, { ...newRun({ role: "implementer", issue: 838 }), state: "running" }) },
    listRefsPr: { snap: snapOf([issue()], [pr({ body: "Refs #12, #838" })]) },
    job: { snap: snapOf([issue()]), before: (e) => enqueueJobs(e.dir, [{ role: "planner", issue: 838, phase: "plan", cause: "x" }], T0) },
    stall: { snap: snapOf([issue()]), before: (e) => e.state.stalls.update(() => ({ v: 1, stalls: [{ key: "s", kind: "run", issue: 838, pr: null }] })) },
    decision: { snap: snapOf([issue()]), before: (e) => requestDecision(e.state, { kind: "ask", key: "ask:r", ref: { issue: 838, pr: null }, question: "q?", options: [{ id: "a", label: "a", effect: "a" }, { id: "b", label: "b", effect: "b" }] }, T0) },
  };
  for (const [name, c] of Object.entries(cases)) {
    const { engine } = setup(t, c.graphql ? { graphql: c.graphql } : {});
    if (c.store) engine.store = c.store;
    c.before?.(engine);
    await twice(engine, c.snap);
    assert.deepEqual(stageCards(engine), [], name);
  }
});

test("AC-3: accept comments with the marker, moves the issue to PendingPick, and the next tick plans afresh, not implements", async (t) => {
  const { engine, log } = setup(t);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  const [d] = stageCards(engine);
  decide(engine.state, d.id, "accept", { by: "alice", now: T0 });
  await askStep(engine, snap);
  assert.equal(log.comments.length, 1);
  assert.match(log.comments[0][1], /^<!-- apm:decision -->\n<!-- apm:stage-accepted -->\nMaintainer decision d-1 \(by alice\): Accept/);
  assert.deepEqual(log.states, [[838, "PendingPick"]]);
  assert.equal(readDecision(engine.state, d.id).status, "applied");
  // A stage 1 plan (valid until now) is stale after the bot's marker comment, so a planner is queued.
  const appConfig = { ...config, identity: "app", appSlug: "apm-bot" };
  const afterAccept = issue({ labels: [{ name: "PendingPick" }], items: [planItem({ login: "apm-bot[bot]", bot: true }), { body: log.comments[0][1], at: "2026-12-17T10:01:00Z", login: "apm-bot[bot]", bot: true }] });
  const planEngine = { ...engine, config: appConfig };
  const jobs = planJobs(planEngine, snapOf([afterAccept]), []);
  assert.deepEqual(jobs.map((j) => [j.role, j.issue]), [["planner", 838]]);
});

test("AC-4: wait changes nothing; the same PR asks again after 7 days; a newer merged PR gets its own card", async (t) => {
  const { engine, log, box } = setup(t);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  const [d] = stageCards(engine);
  decide(engine.state, d.id, "wait", { by: "alice", now: T0 });
  await askStep(engine, snap);
  assert.deepEqual(log.states, []);
  assert.equal(log.gh.length, 0);
  assert.equal(readDecision(engine.state, d.id).status, "applied");
  box.now = T0 + 11 * 60 * 1000;
  assert.deepEqual(await stageAcceptStep(engine, snap), [], "no new card within 7 days");
  box.now = T0 + WAIT_MS + 60 * 1000;
  assert.equal((await stageAcceptStep(engine, snap)).length, 1, "asked again after 7 days");
  // Answer it (close would end the issue; accept here) and let a newer PR come: its own card.
  const [again] = stageCards(engine);
  decide(engine.state, again.id, "accept", { by: "alice", now: box.now });
  await askStep(engine, snap);
  box.now += 11 * 60 * 1000;
  box.graphql = timeline(merged839, { ...merged839, number: 860, title: "Stage 2", mergedAt: "2026-12-30T00:00:00Z" });
  assert.equal((await stageAcceptStep(engine, snap)).length, 1);
  assert.equal(stageCards(engine)[0].key, "ask:stage:issue-838:pr-860");
});

test("AC-5: close closes the issue as completed and clears its state label", async (t) => {
  const { engine, log } = setup(t);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  decide(engine.state, stageCards(engine)[0].id, "close", { by: "alice", now: T0 });
  await askStep(engine, snap);
  assert.deepEqual(log.gh[0], ["issue", "close", "838", "--reason", "completed"]);
  assert.deepEqual(log.states, [[838, null]]);
});

test("AC-6: the card is dismissed when the issue leaves PendingReview, closes, gets a PR or a queued job; a plain comment does not dismiss it", async (t) => {
  const open = async () => {
    const s = setup(t);
    await twice(s.engine, snapOf([issue()]));
    assert.equal(stageCards(s.engine).length, 1);
    return s.engine;
  };
  let e = await open();
  await stageAcceptStep(e, snapOf([issue({ labels: [{ name: "Working" }] })]));
  assert.deepEqual(stageCards(e), [], "left PendingReview");
  e = await open();
  dismissAsks(e, snapOf([]));
  assert.deepEqual(stageCards(e), [], "closed");
  e = await open();
  await stageAcceptStep(e, snapOf([issue()], [pr({ headRefName: "agent/issue-838" })]));
  assert.deepEqual(stageCards(e), [], "open PR");
  e = await open();
  enqueueJobs(e.dir, [{ role: "planner", issue: 838, phase: "plan", cause: "x" }], T0);
  await stageAcceptStep(e, snapOf([issue()]));
  assert.deepEqual(stageCards(e), [], "queued job");
  e = await open();
  e = await open();
  createRun(e.state, { ...newRun({ role: "implementer", issue: 838 }), state: "running" });
  await stageAcceptStep(e, snapOf([issue()]));
  assert.deepEqual(stageCards(e), [], "live run");
  e = await open();
  const talked = issue({ items: [{ body: "thoughts", at: "2026-12-17T12:00:00Z", login: "alice", bot: false }] });
  dismissAsks(e, snapOf([talked]));
  assert.equal(stageCards(e).length, 1, "a plain comment does not answer it");
});

test("AC-7: an agent's or a stranger's answer has no effect; a retry after a failed label step posts no second comment", async (t) => {
  const { engine, log } = setup(t);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  const [d] = stageCards(engine);
  assert.throws(() => decide(engine.state, d.id, "accept", { by: "supervisor", fromAgent: true, now: T0 }), /maintainer-only/);
  decide(engine.state, d.id, "accept", { by: "mallory", now: T0 });
  await askStep(engine, snap);
  assert.deepEqual(log.comments, []);
  assert.deepEqual(log.states, []);
  // A maintainer answers; the label write fails once.
  let fail = true;
  const setState = engine.mergeGh.setState;
  engine.mergeGh.setState = (...a) => { if (fail) { fail = false; throw new Error("boom"); } setState(...a); };
  assert.equal(readDecision(engine.state, d.id).status, "open", "a login outside maintainers reopens the card");
  decide(engine.state, d.id, "accept", { by: "alice", now: T0 });
  await askStep(engine, snap);
  await askStep(engine, snap);
  assert.equal(log.comments.length, 1);
  assert.deepEqual(log.states, [[838, "PendingPick"]]);
  assert.equal(readDecision(engine.state, d.id).status, "applied");
});

test("AC-8: no read for a non-candidate, none while rate limited, one per candidate in 10 minutes", async (t) => {
  const { engine, log, box } = setup(t);
  await twice(engine, snapOf([issue({ labels: [{ name: "Working" }] })]));
  assert.equal(log.reads, 0);
  const snap = snapOf([issue()]);
  await stageAcceptStep(engine, snap);
  await stageAcceptStep(engine, snap, { rateLimited: true });
  assert.equal(log.reads, 0);
  await stageAcceptStep(engine, snap);
  assert.equal(log.reads, 1);
  box.now += 5 * 60 * 1000;
  await stageAcceptStep(engine, snap);
  assert.equal(log.reads, 1, "within 10 minutes");
  box.now += 6 * 60 * 1000;
  await stageAcceptStep(engine, snap);
  assert.equal(log.reads, 2);
  assert.deepEqual(stageCandidates(engine, snap).map((i) => i.number), [838]);
});

test("accept retires an idle implementer binding before the move, so only a planner starts (review 1)", async (t) => {
  const { engine, log } = setup(t);
  const archived = [];
  engine.backends = { memory: { archive: async (h) => archived.push(h.agentId), archiveWorkspace: async () => {} } };
  bindAgent(engine.state, 838, { agent: { kind: "memory", agentId: "a838" }, provider: "claude", model: "opus" }, "new", T0);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  decide(engine.state, stageCards(engine)[0].id, "accept", { by: "alice", now: T0 });
  await askStep(engine, snap);
  assert.equal(readBinding(engine.state, 838), null);
  assert.deepEqual(archived, ["a838"]);
  assert.deepEqual(log.states, [[838, "PendingPick"]]);
  const replanned = issue({ labels: [{ name: "PendingPick" }], items: [planItem({ login: "apm-bot[bot]", bot: true }), { body: log.comments[0][1], at: "2026-12-17T10:01:00Z", login: "apm-bot[bot]", bot: true }] });
  const jobs = planJobs({ ...engine, config: { ...config, identity: "app", appSlug: "apm-bot" } }, snapOf([replanned]), []);
  assert.deepEqual(jobs.map((j) => [j.role, j.issue]), [["planner", 838]]);
});

test("a binding that cannot be retired keeps the issue where it is and retries (review 1)", async (t) => {
  const { engine, log } = setup(t);
  bindAgent(engine.state, 838, { agent: { kind: "memory", agentId: "a838" }, provider: "claude", model: "opus" }, "new", T0);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  decide(engine.state, stageCards(engine)[0].id, "accept", { by: "alice", now: T0 });
  await askStep(engine, snap);
  assert.deepEqual(log.states, []);
  assert.equal(readDecision(engine.state, "d-1").status, "answered");
});

test("an answer whose issue gained a PR, or left PendingReview, since the card opened changes nothing (review 2, 3)", async (t) => {
  for (const [name, snapAfter, issueState, option] of [
    ["open PR", snapOf([issue()], [pr({ headRefName: "feat/stage-2", body: "Refs #838" })]), undefined, "accept"],
    ["open PR, close", snapOf([issue()], [pr({ headRefName: "feat/stage-2", body: "Refs #838" })]), undefined, "close"],
    ["moved by hand", snapOf([issue()]), { state: "open", labels: [{ name: "PendingPick" }] }, "accept"],
  ]) {
    const { engine, log, box } = setup(t);
    await twice(engine, snapOf([issue()]));
    decide(engine.state, stageCards(engine)[0].id, option, { by: "alice", now: T0 });
    if (issueState) box.issueState = issueState;
    await askStep(engine, snapAfter);
    assert.deepEqual(log.states, [], name);
    assert.deepEqual(log.gh, [], name);
    assert.equal(log.comments.length, 1, name);
    assert.doesNotMatch(log.comments[0][1], /stage-accepted/, name);
    assert.match(log.comments[0][1], /Nothing changed/, name);
    assert.equal(readDecision(engine.state, "d-1").status, "applied", name);
  }
});

test("close: a label write that fails after the issue closed is retried; the label is cleared once (review 4)", async (t) => {
  const { engine, log, box } = setup(t);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  decide(engine.state, stageCards(engine)[0].id, "close", { by: "alice", now: T0 });
  let fail = true;
  const setState = engine.mergeGh.setState;
  engine.mergeGh.setState = (...a) => { if (fail) { fail = false; box.issueState = { state: "closed", labels: [{ name: "PendingReview" }] }; throw new Error("boom"); } setState(...a); };
  await askStep(engine, snap);
  await askStep(engine, snap);
  assert.equal(log.gh.length, 1, "closed once");
  assert.deepEqual(log.states, [[838, null]]);
  assert.equal(log.comments.length, 1);
  assert.equal(readDecision(engine.state, "d-1").status, "applied");
});

test("a retry after a recorded skip stays a skip even if the issue waits again (self-review)", async (t) => {
  const { engine, log } = setup(t);
  const snap = snapOf([issue()]);
  await twice(engine, snap);
  decide(engine.state, stageCards(engine)[0].id, "accept", { by: "alice", now: T0 });
  markStep(engine.state, "d-1", "skipped", T0);
  await askStep(engine, snap);
  assert.deepEqual(log.states, []);
  assert.doesNotMatch(log.comments[0][1], /stage-accepted/);
  assert.equal(readDecision(engine.state, "d-1").answer.applied.what, "stale");
});
