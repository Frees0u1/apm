// The hand-back card: a PR whose implementer APM never started gets no agent without the maintainer's word.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as impl from "../workflow/lib/engine/implementers.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { enqueueJobs, tick } from "../workflow/lib/engine/tick.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { retryStall } from "../workflow/lib/engine/stalled.mjs";
import { handbackHold, holdForHandback, needsHandbackConsent } from "../workflow/lib/engine/handback.mjs";
import { applyHandbackAnswer, isHandbackCard } from "../workflow/lib/engine/handback.mjs";
import { planItem } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, maintainers: ["alice"], dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, maxImplementers: 1 } };
const issue = (number, labels = ["PendingReview"]) => ({ number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [planItem()], complete: true });
const pr = (number, issueNo, head, extra = {}) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: head, labels: [], comments: [], reviewItems: [], complete: true, ...extra });
const H1 = "1".repeat(40);
const T0 = Date.parse("2026-12-06T10:00:00Z");

function setup(t, { issues = [], prs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-handback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = T0;
  const mem = memoryBackend();
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, state: filesState(dir), config, repo: "acme/widgets", now: () => clock, backends: { memory: mem },
    launcher: { backend: "memory", build: (job) => ({ prompt: [`work on ${job.issue}`, ...impl.turnText(job.turn)].join("\n"), cwd: "/tmp/wt", title: "Fix it" }) },
    mergeGh: { issueItems: () => [], comment: () => {}, gh: () => "", json: () => null, setState: () => {} },
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, snapshot, state: engine.state, advance: (ms) => (clock += ms) };
}
const post = (state, key, kind, source, text = "x") => impl.postEvent(state, 12, { key, kind, head: null, source, pr: 30, text }, T0);
const cards = (dir) => decisions.openDecisions(dir).filter(isHandbackCard);
const implementers = (mem) => [...mem.agents.values()].filter((a) => a.labels["apm.role"] === "implementer");

test("handback: waiting events on a PR with no APM agent open one maintainer-only card and start no agent (AC-1)", async (t) => {
  const { dir, mem, engine, state, advance } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  post(state, "v1", "revise", "verifier", "The verifier failed head 111111111111");
  post(state, "m1", "revise", "maintainer", "please rename the flag\nsecond line");
  const t1 = await tick(engine);
  assert.deepEqual(t1.started, []);
  assert.equal(implementers(mem).length, 0, "no agent");
  const [d] = cards(dir);
  assert.equal(d.maintainerOnly, true);
  assert.equal(d.target, "issue-12");
  assert.deepEqual(d.ref, { issue: 12, pr: 30 });
  assert.deepEqual(d.options.map((o) => o.id), ["new", "manual"]);
  assert.match(d.question, /- revise \(verifier\): The verifier failed head/);
  assert.match(d.question, /- revise \(maintainer\): please rename the flag$/m);
  advance(30_000);
  await tick(engine);
  assert.equal(cards(dir).length, 1, "one card, not one per tick");
});

test("handback: a PR that only gets a verifier or is approved opens no card (AC-2)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  await tick(engine);
  assert.deepEqual(cards(dir), []);
  assert.ok(!impl.readBinding(filesState(dir), 12));
});

test("handback: while the card is open a maintainer event is held and a plain comment does not dismiss it (AC-3)", async (t) => {
  const { dir, mem, engine, snapshot, state, advance } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  post(state, "v1", "revise", "verifier");
  await tick(engine);
  const [d] = cards(dir);
  snapshot.issues[0].items = [...snapshot.issues[0].items, { body: "any news?", at: new Date(T0 + 10_000).toISOString(), login: "alice", bot: false }];
  post(state, "m2", "revise", "maintainer", "any news?");
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(t2.started, []);
  assert.equal(implementers(mem).length, 0);
  assert.equal(decisions.readDecision(dir, d.id).status, "open", "a plain comment leaves the card");
});

test("handback: answer new sends the waiting turn to a new agent; later turns go to it without a card (AC-4)", async (t) => {
  const { dir, mem, engine, state, advance } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  post(state, "v1", "revise", "verifier", "failed");
  await tick(engine);
  const [d] = cards(dir);
  decisions.decide(dir, d.id, "new", { by: "alice" });
  advance(30_000);
  const t2 = await tick(engine);
  const turn = t2.started.find((s) => s.job.role === "implementer");
  assert.ok(turn, "the turn starts");
  assert.equal(implementers(mem).length, 1);
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
  const b = impl.readBinding(state, 12);
  assert.ok(b.agent.agentId);
  assert.equal(b.replaceApproved, undefined, "bindAgent uses the approval up");
  assert.equal(needsHandbackConsent(b, []), false);
  mem.finish(turn.run, "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, run: turn.run, role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", needs: null, summary: "ok", head: H1 }) + "\n```\n");
  advance(30_000);
  await tick(engine);
  post(state, "v2", "revise", "verifier", "failed again");
  advance(30_000);
  await tick(engine);
  assert.deepEqual(cards(dir), [], "no second card");
});

test("handback: answer manual adds Manual and drops the waiting events, which no longer hold the merge (AC-5)", async (t) => {
  const { dir, engine, state } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  post(state, "v1", "revise", "verifier");
  await tick(engine);
  const [d] = cards(dir);
  decisions.decide(dir, d.id, "manual", { by: "alice" });
  const calls = [];
  const gh = { issueItems: () => [], comment: (n, body) => calls.push(["comment", n, body]), gh: (...args) => calls.push(["gh", ...args]) };
  const answered = decisions.readDecision(dir, d.id);
  await applyHandbackAnswer(engine, gh, answered, answered.options[1], T0);
  assert.ok(calls.some((c) => c[0] === "gh" && c.includes("labels[]=Manual")), "Manual added");
  assert.deepEqual(impl.readBinding(state, 12).inbox, []);
  assert.ok(impl.readBinding(state, 12).seen.includes("v1"), "marked as seen");
  assert.equal(impl.postEvent(state, 12, { key: "v1", kind: "revise", source: "verifier" }, T0).added, false, "the same signal does not come back");
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
  // A retry after a crash repeats nothing: the recorded steps are skipped.
  const again = decisions.readDecision(dir, d.id);
  assert.ok(again.answer.steps.includes("label"));
});

test("handback: the card is dismissed when its events go stale, Manual appears, or the work closes (AC-6)", async (t) => {
  for (const change of ["stale", "manual-issue", "manual-pr", "closed"]) {
    const { dir, engine, snapshot, state, advance } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
    impl.postEvent(state, 12, { key: "v1", kind: "revise", head: H1, source: "verifier", pr: 30, text: "x" }, T0);
    await tick(engine);
    assert.equal(cards(dir).length, 1, change);
    if (change === "stale") snapshot.prs[0] = pr(30, 12, "2".repeat(40));
    if (change === "manual-issue") snapshot.issues[0] = issue(12, ["PendingReview", "Manual"]);
    if (change === "manual-pr") snapshot.prs[0] = pr(30, 12, H1, { labels: [{ name: "Manual" }] });
    if (change === "closed") snapshot.prs = [];
    advance(30_000);
    await tick(engine);
    assert.deepEqual(cards(dir), [], change);
  }
});

test("handback: a maintainer's start and an orphan retry are consent; an agent's start is not (AC-7)", async (t) => {
  const a = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  enqueueJobs(a.dir, [{ role: "implementer", issue: 12, pr: 30, phase: "revise", cause: "start:alice@2026-12-06T10:00:00Z" }], T0);
  const ta = await tick(a.engine);
  assert.ok(ta.started.some((s) => s.job.role === "implementer"), "a maintainer's start launches a new agent");
  assert.deepEqual(cards(a.dir), []);

  const b = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  enqueueJobs(b.dir, [{ role: "implementer", issue: 12, pr: 30, phase: "revise", cause: "start:agent:bob@2026-12-06T10:00:00Z" }], T0);
  const tb = await tick(b.engine);
  assert.deepEqual(tb.started.filter((s) => s.job.role === "implementer"), []);
  assert.equal(cards(b.dir).length, 1, "an agent's start opens the card");

  const c = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  retryStall(c.engine, { key: "orphan:12", kind: "orphan", issue: 12, pr: 30, reason: "no agent" }, { by: "alice", key: "retry:1", cause: "d-1", now: T0 });
  assert.ok(impl.readBinding(c.state, 12).replaceApproved, "the orphan retry approves a new agent");
  const tc = await tick(c.engine);
  assert.ok(tc.started.some((s) => s.job.role === "implementer"));
  assert.deepEqual(cards(c.dir), []);
});

test("handback: an issue the engine started never gets the card (AC-8)", async (t) => {
  const { dir, mem, engine, snapshot, state, advance } = setup(t, { issues: [issue(12, ["PendingPick"])] });
  const first = (await tick(engine)).started[0].run;
  snapshot.prs.push(pr(30, 12, H1));
  mem.finish(first, "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, run: first, role: "implementer", issue: 12, pr: 30, status: "awaiting-approval", next: "verify", needs: null, summary: "ok", head: H1 }) + "\n```\n");
  advance(30_000);
  await tick(engine);
  post(state, "v1", "revise", "verifier", "failed");
  advance(30_000);
  const t3 = await tick(engine);
  assert.deepEqual(cards(dir), []);
  assert.ok(t3.started.some((s) => s.job.role === "implementer"), "the turn goes to the bound agent");
  assert.equal(implementers(mem).length, 1);
});

test("handback: needsHandbackConsent counts an agent handle in the run registry as an agent", () => {
  const b = { issue: 12, agent: null, history: [] };
  assert.equal(needsHandbackConsent(b, []), true);
  assert.equal(needsHandbackConsent(b, [{ role: "implementer", ref: { issue: 12 }, backend: { kind: "paseo" } }]), true, "an orphan record has no handle");
  assert.equal(needsHandbackConsent(b, [{ role: "implementer", ref: { issue: 12 }, backend: { kind: "paseo", agentId: "a1" } }]), false);
  assert.equal(needsHandbackConsent({ ...b, replaceApproved: { by: "alice" } }, []), false);
  assert.equal(needsHandbackConsent({ ...b, history: [{ what: "turn" }] }, []), false);
});

test("handback: a dry run says the events are held and writes no card", async (t) => {
  const { dir, engine, state } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  post(state, "v1", "revise", "verifier");
  const dry = await tick({ ...engine, dryRun: true });
  assert.match(dry.refused.find((r) => r.job.issue === 12).reasons.join(), /handback/);
  assert.deepEqual(cards(dir), []);
});

test("handback: a maintainer's start while the card is open is consent: the card is dismissed and the agent starts", async (t) => {
  const { dir, engine, state, advance } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  post(state, "v1", "revise", "verifier");
  await tick(engine);
  assert.equal(cards(dir).length, 1);
  enqueueJobs(dir, [{ role: "implementer", issue: 12, pr: 30, phase: "revise", cause: "start:alice@2026-12-06T10:01:00Z" }], T0);
  advance(30_000);
  const t2 = await tick(engine);
  assert.deepEqual(cards(dir), []);
  assert.ok(t2.started.some((s) => s.job.role === "implementer"));
});

test("handback: an answered card whose apply failed still stands; no second card opens", async (t) => {
  const { dir, engine, state } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  post(state, "v1", "revise", "verifier");
  await tick(engine);
  const [d] = cards(dir);
  decisions.decide(dir, d.id, "new", { by: "alice" });
  const b = impl.readBinding(state, 12);
  const got = holdForHandback(engine, b, pr(30, 12, H1), b.inbox, T0);
  assert.equal(got.id, d.id);
  assert.equal(decisions.allDecisions(dir).filter(isHandbackCard).length, 1);
});

test("handback: without a snapshot a PR-bound binding with no consent is held, not started", () => {
  const b = { issue: 12, pr: 30, agent: null, history: [], inbox: [] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-handback-"));
  const e = { dir, state: filesState(dir) };
  assert.equal(handbackHold(e, null, { refused: [] }, b, undefined, { events: [] }, T0), true);
  assert.equal(handbackHold(e, null, { refused: [] }, { ...b, pr: null }, undefined, { events: [] }, T0), false, "no PR: nothing to hold");
  fs.rmSync(dir, { recursive: true, force: true });
});
