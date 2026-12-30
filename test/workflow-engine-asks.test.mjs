// Engine ticks that open, answer and settle maintainer asks and stall decisions (workflow/lib/engine/asks.mjs, decisions.mjs, stall-lift.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { readQueue, tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { bare, config, issue, report, setup } from "./engine-tick-helper.mjs";

test("a stalled card on an issue offers a maintainer-only close; a maintainer's answer records work close, an agent's is refused (#1107 AC-4)", async (t) => {
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { dir, mem, engine, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.remove(first);
  advance(30_000);
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.options.find((o) => o.id === "close").maintainerOnly, true);
  assert.throws(() => decisions.decide(dir, d.id, "close", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.decide(dir, d.id, "close", { by: "alice", note: "no longer needed" });
  await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "close");
  assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue, w.by, w.reason]), [["close", 12, "alice", "no longer needed"]]);
});

// A binding whose last turn ended needs-user waits for the maintainer: a later maintainer comment wakes it.
const TURN_START = "2026-12-06T09:00:00Z";
const TURN_END = "2026-12-06T10:00:00Z";
const LATER = "2026-12-06T11:00:00Z";
const human = (at, extra = {}) => ({ at, body: "Use option A.", login: "alice", bot: false, ...extra });
function askedFixture(t, { outcome = "needs-user", ...patch } = {}) {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])], prs: [bare(55, 12)] });
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null, pr: 55 }, "start", engine.now());
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, ...patch, history: [...b.history, { at: TURN_START, what: "turn", run: "r1", kind: "implement", head: null }, { at: TURN_END, what: "turn.end", run: "r1", outcome }] }));
  const snap = (items, pr = {}) => ({ issues: [{ ...issue(12, ["Blocked"]), items }], prs: [{ ...bare(55, 12), ...pr }] });
  return { dir, engine, snap };
}

test("stallReplies: a maintainer comment after a needs-user turn end wakes the binding, on the issue, the PR or a PR review (#569)", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  for (const [where, snapOf] of [
    ["issue", (snap) => snap([human(LATER)])],
    ["PR comment", (snap) => snap([], { comments: [human(LATER)] })],
    ["PR review", (snap) => snap([], { reviewItems: [human(LATER, { body: "", approved: false })] })],
  ]) {
    const { dir, engine, snap } = askedFixture(t);
    const out = stallReplies(engine, snapOf(snap));
    assert.deepEqual(out, [{ issue: 12, pr: 55, at: LATER }], where);
    const [event] = implementers.readBinding(filesState(dir), 12).inbox;
    assert.equal(event.key, `reply:12@${LATER}`, where);
    assert.equal(event.source, "maintainer", where);
    assert.equal(event.kind, "revise", where);
    // Nothing repeats while the event waits.
    assert.deepEqual(stallReplies(engine, snapOf(snap)), [], where);
  }
});

test("stallReplies: a wait set by a decision answer ends only on a comment made after it (#639)", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  const { dir, engine, snap } = askedFixture(t);
  implementers.setWait(filesState(dir), 12, { signal: "main-green", by: "maintainer", decision: "d-1", why: "decision d-1" }, Date.parse(LATER) + 60_000);
  assert.deepEqual(stallReplies(engine, snap([human(LATER)])), [], "a comment from before the answer wakes nothing");
  assert.ok(implementers.readBinding(filesState(dir), 12).wait);
  const after = "2026-12-06T12:00:00Z";
  assert.deepEqual(stallReplies(engine, snap([human(after)])), [{ issue: 12, pr: 55, at: after }], "a later comment ends the wait");
  assert.equal(implementers.readBinding(filesState(dir), 12).wait, null);
});

test("a subscribe answer retried after a crash between setWait and its mark registers nothing again (#639)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  const options = [{ id: "A", label: "Wait for main", does: "wait until main is green", subscribe: { signal: "main-green", target: null } }, OPTS[1]];
  mem.finish(first, askReport(first, { options }), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  decisions.decide(dir, d.id, "A", { by: "alice" });
  // The crash: the wait is on the binding (and may already have resumed), the step is not marked.
  implementers.setWait(filesState(dir), 12, { signal: "main-green", by: "maintainer", decision: d.id, why: "x" }, engine.now());
  const since = implementers.readBinding(filesState(dir), 12).wait.since;
  await tick(engine);
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.wait.since, since, "not set again");
  assert.equal(b.history.filter((h) => h.what === "wait" && h.decision === d.id).length, 1);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "A");
});

test("stallReplies: a reply made while the turn ran, before its end was routed, still wakes the binding", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  const during = "2026-12-06T09:30:00Z";
  const { engine, snap } = askedFixture(t);
  assert.deepEqual(stallReplies(engine, snap([human(during)])), [{ issue: 12, pr: 55, at: during }]);
});

test("stallReplies: no event for an earlier comment, a bot or agent comment, a paused binding or another outcome (#569)", async (t) => {
  const { stallReplies } = await import("../workflow/lib/engine/stall-lift.mjs");
  const none = (label, items, opts) => {
    const { dir, engine, snap } = askedFixture(t, opts);
    assert.deepEqual(stallReplies(engine, snap(items)), [], label);
    assert.equal(implementers.readBinding(filesState(dir), 12).inbox.length, 0, label);
  };
  none("before the turn start", [human("2026-12-06T08:00:00Z")]);
  none("a bot", [human(LATER, { bot: true })]);
  none("an agent-prefixed comment", [human(LATER, { body: "[claude] done" })]);
  none("a stranger", [human(LATER, { login: "mallory" })]);
  none("paused", [human(LATER)], { paused: { by: "alice", at: TURN_END, reason: "hold" } });
  none("awaiting-approval", [human(LATER)], { outcome: "awaiting-approval" });
});

test("tick: a reply on a Blocked issue after a needs-user turn starts exactly one implementer turn (#569)", async (t) => {
  const blocked = issue(12, ["Ready"]);
  const { dir, mem, engine, advance } = setup(t, { issues: [blocked], prs: [bare(55, 12)] });
  const build = engine.launcher.build;
  engine.launcher.build = (...args) => ({ ...build(...args), worktreeKey: "issue-12" });
  enqueueJobs(dir, [{ role: "implementer", issue: 12, phase: "implement" }], engine.now());
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "review" }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(implementers.readBinding(filesState(dir), 12).inbox.length, 0);
  // The issue is Blocked with the implementer's question; the maintainer answers a second later.
  advance(1000);
  const at = new Date(engine.now()).toISOString();
  blocked.labels = [{ name: "Blocked" }];
  blocked.items.push({ at, body: "<!-- apm:needs-user -->\n[claude] which one?", login: "alice", bot: false });
  advance(1000);
  blocked.items.push(human(new Date(engine.now()).toISOString()));
  const woken = await tick(engine);
  assert.equal(woken.stallReplies.length, 1);
  await tick(engine);
  await tick(engine);
  const turns = readEvents(dir).filter((e) => e.kind === "implementer.turn" || e.kind === "turn.start");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.equal(b.counts.turns, 2, `one implement turn plus exactly one for the reply (turn events: ${turns.length})`);
});

// A stall raised because the bound session could not take a turn lifts itself once it can.
function recheckFixture(t, status) {
  const { dir, engine } = setup(t, { issues: [issue(13, ["PendingReview"])] });
  engine.backends = { paseo: { kind: "paseo", status: async () => status() } };
  implementers.bindAgent(filesState(dir), 13, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null }, "start", engine.now());
  implementers.stallBinding(filesState(dir), 13, "its implementer session cannot take the next turn: not on a branch", engine.now(), { sessionGone: true });
  return { dir, engine };
}

test("a live session cannot lift an unknown model key stall", async (t) => {
  const { engine } = recheckFixture(t, () => ({ id: "a1", status: "idle", provider: "claude", model: "sonnet" }));
  const { stallRecheck } = await import("../workflow/lib/engine/stall-lift.mjs");
  implementers.stallBinding(engine.state, 13, "unknown key", engine.now(), {
    cause: "executor-unknown-model-key", sessionGone: true,
  });
  assert.deepEqual(await stallRecheck(engine), []);
  assert.equal(readStalls(engine.state).length, 1);
});

test("tick: a sessionGone stall lifts once the bound session can take turns again, and stays while it cannot (#513)", async (t) => {
  let current = () => null;
  const { dir, engine } = recheckFixture(t, () => current());
  const { stallRecheck } = await import("../workflow/lib/engine/stall-lift.mjs");
  // Still unusable, then a status that throws: the stall stays.
  assert.deepEqual(await stallRecheck(engine), []);
  current = () => { throw new Error("daemon disconnected"); };
  assert.deepEqual(await stallRecheck(engine), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
  assert.equal(readStalls(filesState(dir)).length, 1);
  // A dry run does nothing, even when the session is usable.
  current = () => ({ id: "a1", status: "idle", provider: "claude", model: "sonnet" });
  assert.deepEqual(await stallRecheck({ ...engine, dryRun: true }), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
  // Usable: the stall and its entry are gone, the same agent stays bound, the budgets are kept, and the event is recorded.
  implementers.editBinding(filesState(dir), 13, (b) => ({ ...b, counts: { ...b.counts, recoveries: 2 } }));
  assert.equal((await stallRecheck(engine)).length, 1);
  assert.equal(implementers.readBinding(filesState(dir), 13).counts.recoveries, 2);
  assert.equal(implementers.readBinding(filesState(dir), 13).stall, null);
  assert.equal(implementers.readBinding(filesState(dir), 13).agent.agentId, "a1");
  assert.equal(readStalls(filesState(dir)).length, 0);
  assert.equal(readEvents(dir).filter((e) => e.kind === "stall.resolved").length, 1);
});

test("tick: a sessionGone stall whose replacement the maintainer approved is left to that answer (#513)", async (t) => {
  const { dir, engine } = recheckFixture(t, () => ({ id: "a1", status: "idle", provider: "claude", model: "sonnet" }));
  implementers.approveReplacement(filesState(dir), 13, "alice", engine.now());
  const { stallRecheck } = await import("../workflow/lib/engine/stall-lift.mjs");
  assert.deepEqual(await stallRecheck(engine), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
});

test("tick: a sessionGone stall whose cause liveSession cannot see (the permission mode) is not lifted", async (t) => {
  const { dir, engine } = recheckFixture(t, () => ({ id: "a1", status: "idle", provider: "claude", model: "sonnet" }));
  implementers.stallBinding(filesState(dir), 13, "its implementer session cannot take the next turn: its permission mode could not be switched to the role's policy", engine.now(), { sessionGone: true });
  const { stallRecheck } = await import("../workflow/lib/engine/stall-lift.mjs");
  assert.deepEqual(await stallRecheck(engine), []);
  assert.ok(implementers.readBinding(filesState(dir), 13).stall);
});

// A fake GitHub layer for the ask step: the labels and comments of issue 12, and what the engine wrote.
function askGh({ blockedNotes = ["<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\n**Reason**\n\nx\n"], labels = ["Blocked"] } = {}) {
  const wrote = { comments: [], states: [] };
  return {
    wrote,
    issueItems: () => [...blockedNotes.map((n) => (typeof n === "string" ? { body: n } : n)), ...wrote.comments.map(([, body]) => ({ body }))],
    json: () => ({ state: "open", labels: labels.map((name) => ({ name })) }),
    comment: (n, body) => wrote.comments.push([n, body]),
    setState: (n, _states, label) => wrote.states.push([n, label]),
  };
}
const askReport = (run, extra = {}) => report({ role: "implementer", run, issue: 12, pr: null, status: "needs-user", next: "maintainer", needs: "Keep the field?", ...extra });
const OPTS = [{ id: "A", label: "Keep it", does: "the field stays" }, { id: "B", label: "Drop it", does: "the field goes" }];
const askEvents = (dir, id) => readEvents(dir).filter((e) => e.kind === "implementer.event" && e.key === `decision:${id}`).length;
// A report the publisher set Blocked for (`published`), as route() sees the run.
const ask = async (engine, role, run, extra = {}, published = { engineBlocked: true }) => (await import("../workflow/lib/engine/asks.mjs")).openAsk(engine, { run, ref: { issue: 12 }, delivery: { published } }, { role, status: "needs-user", needs: "Which?", options: OPTS, issue: 12, ...extra }, engine.now());

test("an implementer's needs-user opens one maintainer-only ask with its options and recommendation (AC-1)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS, recommend: "B" }), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual([d.kind, d.target, d.maintainerOnly, d.question, d.options.map((o) => [o.id, o.effect])], ["ask", "issue-12", true, "Keep the field?", [["A", "the field stays"], ["B", "the field goes"], ["reply", "your answer (the note) is posted on the issue and the worker goes on with it"], ["block", "the issue is parked in Blocked and its runs stop until you resume it"], ["close", "the engine stops all work on #12, closes its open PR with a closed note, deletes its branch and worktree, and closes the issue as not planned"]]]);
  assert.equal(d.options.find((o) => o.id === "reply").label, "None of these — Reply");
  assert.equal(d.options.find((o) => o.id === "reply").needsNote, true);
  assert.equal(d.options.find((o) => o.id === "close").label, "Close issue as not planned");
  assert.equal(d.recommendation.option, "B");
  await tick(engine);
  assert.equal(decisions.openDecisions(dir).length, 1, "a second route of the run opens no second card");
});

test("an ask stores each option's pros and cons and the recommendation's reason (#1245 AC-3)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const rich = [{ ...OPTS[0], pros: ["small"], cons: ["old"] }, { ...OPTS[1], pros: ["clean", "fast"] }];
  const d = await ask(engine, "implementer", "r1", { options: rich, recommend: "B", recommendWhy: "Clean beats small." });
  const stored = decisions.readDecision(dir, d.id);
  assert.deepEqual([stored.options[0].pros, stored.options[0].cons, stored.options[1].pros, "cons" in stored.options[1]], [["small"], ["old"], ["clean", "fast"], false]);
  assert.equal(stored.recommendation.why, "Clean beats small.");
  // Without them: no keys on the options, and the old fallback reason.
  const plain = await ask(engine, "planner", "r2", { recommend: "A" });
  const p = decisions.readDecision(dir, plain.id);
  assert.equal(p.options.some((o) => "pros" in o || "cons" in o), false);
  assert.equal(p.recommendation.why, "the planner recommends it");
});

test("a planner's needs-user opens an ask on the issue; a verifier's opens one on its PR with the report's options (#571 AC-1)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const planner = await ask(engine, "planner", "p1");
  assert.deepEqual([planner.kind, planner.target, planner.context.role, planner.options.length], ["ask", "issue-12", "planner", 5]);
  const { openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const v = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "Is it intended?", options: OPTS, recommend: "A", pr: 55, head: "a".repeat(40) }, engine.now());
  assert.deepEqual([v.kind, v.target, v.maintainerOnly, v.options.map((o) => o.id), decisions.readDecision(dir, v.id).recommendation.option, v.context.head], ["ask", "pr-55", true, ["A", "B", "reply"], "A", "a".repeat(40)]);
  assert.equal(v.options.find((o) => o.id === "reply").label, "None of these — Reply");
  assert.equal(v.options.find((o) => o.id === "reply").needsNote, true);
  assert.match(v.options.find((o) => o.id === "reply").effect, /posted on the PR and the verifier runs again/);
  // Outside APM (no issue) the card is on the PR as well.
  const outside = openAsk(engine, { run: "v2", ref: { pr: 77 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "Which?", pr: 77, head: "b".repeat(40) }, engine.now());
  assert.deepEqual([outside.target, outside.options.map((o) => o.id)], ["pr-77", ["reply", "drop"]]);
  assert.equal(decisions.openDecisions(dir).length, 3);
});

test("an answered verifier card posts the decision on the PR and queues exactly one verifier job; the card survives the issue-closed rule (#571 AC-2, AC-4)", async (t) => {
  const { askStep, dismissAsks, openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  const gh = askGh({ blockedNotes: [], labels: [] });
  engine.mergeGh = gh;
  const head = "a".repeat(40);
  const d = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "Is it intended?", options: OPTS, pr: 55, head }, engine.now());
  const snap = { issues: [], prs: [{ ...bare(55, 12), headRefOid: head }] };
  assert.deepEqual(dismissAsks(engine, snap), [], "no issue in the snapshot, the PR card stays");
  decisions.decide(dir, d.id, "A", { by: "alice", note: "yes" });
  assert.deepEqual(await askStep(engine, snap), [], "the job is queued by the step itself");
  assert.deepEqual(readQueue(dir).map((q) => [q.job.role, q.job.pr, q.job.cause]), [["verifier", 55, `decision:${d.id}`]], "on disk before the step is recorded");
  assert.equal(gh.wrote.comments.length, 1);
  assert.equal(gh.wrote.comments[0][0], 55, "the comment is on the PR");
  assert.deepEqual(await askStep(engine, snap), [], "once");
});

test("Give up on a verifier card closes only the PR, not the issue's work (#571)", async (t) => {
  const { askStep, openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const { readDrops } = await import("../workflow/lib/engine/drop.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  engine.mergeGh = askGh({ blockedNotes: [], labels: [] });
  const head = "a".repeat(40);
  const d = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", pr: 55, head }, engine.now());
  decisions.decide(dir, d.id, "drop", { by: "alice" });
  await askStep(engine, { issues: [], prs: [{ ...bare(55, 12), headRefOid: head }] });
  assert.deepEqual(readDrops(filesState(dir)).map((x) => [x.issue, x.pr]), [[null, 55]]);
});

test("a PR card is dismissed when the PR closes, its head moves or a newer verifier report arrives, not by a plain comment (#571 AC-4)", async (t) => {
  const { dismissAsks, openAsk, settleAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  const head = "a".repeat(40);
  const open = (run) => openAsk(engine, { run, ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, pr: 55, head }, engine.now());
  const pr = (extra = {}) => ({ ...bare(55, 12), headRefOid: head, comments: [], ...extra });
  const statusOf = (d) => decisions.readDecision(dir, d.id).status;
  let d = open("v1");
  dismissAsks(engine, { issues: [issue(12, ["PendingReview"])], prs: [pr({ comments: [human(LATER)] })] });
  assert.equal(statusOf(d), "open", "a plain comment does not dismiss it");
  dismissAsks(engine, { issues: [], prs: [pr({ headRefOid: "c".repeat(40) })] });
  assert.equal(statusOf(d), "dismissed", "head moved");
  d = open("v2");
  dismissAsks(engine, { issues: [], prs: [] });
  assert.equal(statusOf(d), "dismissed", "PR closed");
  d = open("v3");
  settleAsks(engine, { run: "v6", ref: { issue: 12, pr: 55 } }, { role: "verifier", status: "failed", pr: 55 }, engine.now());
  assert.equal(statusOf(d), "open", "a failed report is no verdict");
  settleAsks(engine, { run: "v4", ref: { issue: 12, pr: 55 } }, { role: "verifier", status: "pass", pr: 55 }, engine.now());
  assert.equal(statusOf(d), "dismissed", "newer verifier report");
  // A refused-merge card is not a verifier's: a verdict on the PR leaves it open.
  const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
  const { decision: mergeCard } = requestDecision(dir, {
    kind: "ask", key: "ask:merge:pr-55@x", target: "pr-55", ref: { issue: null, pr: 55 }, question: "refused",
    options: [{ id: "retry", label: "Retry", effect: "e" }, { id: "drop", label: "Close", effect: "e" }], context: { role: "merge", pr: 55, head },
  }, engine.now());
  settleAsks(engine, { run: "v7", ref: { issue: 12, pr: 55 } }, { role: "verifier", status: "pass", pr: 55 }, engine.now());
  assert.equal(statusOf(mergeCard), "open");
});


test("a Blocked a person set on a PR stays when its merge card is answered (#571 AC-3)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
  const head = "d".repeat(40);
  const { dir, engine } = setup(t, { issues: [], prs: [] });
  const gh = askGh({ blockedNotes: [{ body: "<!-- apm:blocked -->\nhold on", at: "2999-01-01T00:00:00Z" }], labels: ["Blocked"] });
  engine.mergeGh = gh;
  const { decision } = requestDecision(dir, {
    kind: "ask", key: "ask:merge:pr-90@x", target: "pr-90", ref: { issue: null, pr: 90 }, maintainerOnly: true, question: "refused",
    options: [{ id: "reply", label: "Reply", needsNote: true, effect: "e" }, { id: "drop", label: "Close", effect: "e" }],
    context: { role: "merge", pr: 90, issue: null, head, engineBlocked: true },
  }, engine.now());
  decisions.decide(dir, decision.id, "reply", { by: "alice", note: "n" });
  await askStep(engine, { issues: [], prs: [{ number: 90, headRefOid: head, comments: [] }] });
  assert.deepEqual(gh.wrote.states, []);
});

test("a needs-user report without options offers Reply (needs a note) and Give up (AC-1)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual(d.options.map((o) => [o.id, Boolean(o.needsNote)]), [["reply", true], ["block", false], ["close", false], ["drop", false]]);
  assert.throws(() => decisions.decide(dir, d.id, "reply", { by: "alice" }), (e) => e.code === "NOTE_REQUIRED");
  assert.throws(() => decisions.decide(dir, d.id, "reply", { by: "supervisor:1", fromAgent: true, note: "x" }), (e) => e.code === "MAINTAINER_ONLY");
  decisions.recommend(dir, d.id, "reply", { why: "needs data", by: "supervisor:1" });
  assert.equal(decisions.readDecision(dir, d.id).status, "open");
  // An answer by a login outside the maintainers is rejected and reopens the decision.
  decisions.decide(dir, d.id, "reply", { by: "mallory", note: "do it" });
  await tick(engine);
  const reopened = decisions.readDecision(dir, d.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answer, null);
  assert.equal(reopened.voided.reason, "rejected-unauthorized");
  assert.equal(reopened.rejections.length, 1);
});

test("answering block on an issue ask card posts the decision, queues work pause, and does not wake or re-plan on the same tick (#771 AC-2, AC-3)", async (t) => {
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { answeredAt, planJobs } = await import("../workflow/lib/engine/planning.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh({ blockedNotes: [], labels: ["Ready"] });
  engine.mergeGh = gh;
  const d = await ask(engine, "planner", "p1", {}, {});
  decisions.decide(dir, d.id, "block", { by: "alice", note: "wait for Q2" });
  const res = await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
  assert.equal(gh.wrote.comments.length, 1);
  assert.match(String(gh.wrote.comments[0][1] ?? gh.wrote.comments[0].body ?? gh.wrote.comments[0]), /<!-- apm:decision -->/);
  assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue, w.reason]), [["pause", 12, "wait for Q2"]]);
  assert.equal(askEvents(dir, d.id), 0, "block does not wake the worker");
  assert.equal(answeredAt(engine, 12), -Infinity, "block does not count as an answer that triggers re-planning");
  assert.deepEqual(planJobs(engine, { issues: [issue(12, ["Ready"])], prs: [] }), [], "pending pause prevents same-tick re-planning");
  assert.equal(res.started.length, 0, "same tick starts no worker");
});

test("answering close on a planner's ask card records one work close, lifts no Blocked and starts no planner (#1107 AC-1, AC-2, AC-3, AC-5)", async (t) => {
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const d = await ask(engine, "planner", "p1", { options: [{ id: "C", label: "Narrow it", does: "cut the scope" }] }, { engineBlocked: true, priorState: "Ready" });
  assert.deepEqual(d.options.map((o) => o.id), ["C", "reply", "block", "close"]);
  assert.equal(d.options.find((o) => o.id === "reply").label, "None of these — Reply");
  assert.equal(d.options.find((o) => o.id === "close").label, "Close issue as not planned");
  assert.match(d.options.find((o) => o.id === "close").effect, /closes its open PR with a closed note, deletes its branch and worktree, and closes the issue as not planned/);
  decisions.decide(dir, d.id, "close", { by: "alice", note: "not needed" });
  const res = await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "close");
  assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue, w.by, w.reason]), [["close", 12, "alice", "not needed"]]);
  assert.deepEqual(gh.wrote.states, [], "Blocked is not lifted back to Ready");
  assert.equal(gh.wrote.comments.length, 1);
  assert.equal(askEvents(dir, d.id), 0);
  assert.deepEqual(res.started.filter((s) => s.role === "planner"), [], "no planner starts");
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1, "a second tick posts no second decision comment");
  assert.equal(readWorks(dir).length, 1, "and records no second request");
});

test("answering close on a planner's ask card of a Ready issue queues no planner in the same tick or the next (#1107 AC-3)", async (t) => {
  const { planJobs } = await import("../workflow/lib/engine/planning.mjs");
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.mergeGh = askGh({ blockedNotes: [], labels: ["Ready"] });
  const d = await ask(engine, "planner", "p1", {}, {});
  decisions.decide(dir, d.id, "close", { by: "alice" });
  const res = await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "close");
  assert.deepEqual(res.started.filter((s) => s.job?.role === "planner"), []);
  assert.deepEqual(planJobs(engine, { issues: [issue(12, ["Ready"])], prs: [] }), [], "the pending close covers the issue");
  assert.equal(readWorks(dir).filter((w) => w.action === "close").length, 1);
});

test("a verifier's ask card offers no close option (#1107 AC-1)", async (t) => {
  const { engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  const { openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const v = openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, pr: 55, head: "a".repeat(40) }, engine.now());
  assert.ok(!v.options.some((o) => o.id === "close"));
});

test("isCloseIssueOption matches an option that closes the issue and no other (#1912 AC-5)", async () => {
  const { isCloseIssueOption: is } = await import("../workflow/lib/engine/asks.mjs");
  for (const o of [
    { label: "Close #12 as not reproducible", does: "stop here" },
    { label: "Close this issue", does: "x" },
    { label: "Close", does: "x" },
    { label: "Close it", does: "x" },
    { label: "Close without changes", does: "x" },
    { label: "Stop", does: "Closes the issue as not planned; nothing is built" },
    { label: "Close as won't fix", does: "x" },
    { label: "Close #12 as duplicate of #99", does: "x" },
    { label: "Close as duplicate of #99", does: "x" },
    { label: "Close #12 (already fixed in PR #55)", does: "x" },
    { label: "Close issue #12 as not reproducible", does: "x" },
    { label: "Close issue", does: "x" },
    { label: "Close issue as not planned", does: "x" },
  ]) assert.equal(is(o, 12), true, JSON.stringify(o));
  for (const o of [
    { label: "Drop it", does: "the field goes" },
    { label: "Close the modal", does: "on Escape" },
    { label: "Close PR #55", does: "x" },
    { label: "Close #999 as duplicate", does: "x" },
    { label: "Do not close #12", does: "keep going" },
    { label: "Keep #12 open", does: "x" },
    { label: "Close PR #55", does: "Close it" },
    { label: "Close #999 as duplicate", does: "Close it without changes" },
    { label: "Close the modal", does: "Close it" },
    { label: "Wait for #99", does: "close the issue as stale later", subscribe: { signal: "issue-closed", target: 99 } },
  ]) assert.equal(is(o, 12), false, JSON.stringify(o));
});

test("a planner's close-issue option is left off the card, its recommendation moves to close, and answering close starts no second planner (#1912 AC-1, AC-3, AC-4)", async (t) => {
  const { planJobs } = await import("../workflow/lib/engine/planning.mjs");
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.mergeGh = askGh({ blockedNotes: [], labels: ["Ready"] });
  const d = await ask(engine, "planner", "p1", { options: [{ id: "A", label: "Close #12 as not reproducible", does: "no change" }, { id: "B", label: "Narrow it", does: "cut the scope" }], recommend: "A", recommendWhy: "cannot reproduce" }, {});
  assert.deepEqual(d.options.map((o) => o.id), ["B", "reply", "block", "close"], "original ids stay");
  const stored = decisions.readDecision(dir, d.id);
  assert.deepEqual([stored.recommendation.option, stored.recommendation.why], ["close", "cannot reproduce"]);
  decisions.decide(dir, d.id, "close", { by: "alice" });
  const res = await tick(engine);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "close");
  assert.deepEqual(res.started.filter((s) => s.job?.role === "planner"), []);
  assert.deepEqual(planJobs(engine, { issues: [issue(12, ["Ready"])], prs: [] }), []);
  assert.equal(readWorks(dir).filter((w) => w.action === "close").length, 1);
});

test("when every worker option closes the issue, the card has the no-options layout; an implementer's card is filtered too; a recommendation of an absent option is skipped (#1912 AC-1, AC-2)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const all = await ask(engine, "implementer", "i1", { options: [{ id: "A", label: "Close", does: "x" }, { id: "B", label: "Close this issue", does: "x" }], recommend: "B" }, {});
  assert.deepEqual(all.options.map((o) => o.id), ["reply", "block", "close", "drop"]);
  assert.equal(all.options[0].label, "Reply");
  assert.equal(decisions.readDecision(dir, all.id).recommendation.option, "close");
  const some = await ask(engine, "implementer", "i2", { options: [{ id: "A", label: "Close it", does: "x" }, { id: "B", label: "Keep it", does: "y" }, { id: "C", label: "Other", does: "z" }], recommend: "B" }, {});
  assert.deepEqual(some.options.map((o) => o.id), ["B", "C", "reply", "block", "close"]);
  assert.equal(decisions.readDecision(dir, some.id).recommendation.option, "B");
  // A recommendation of an id the card lacks is skipped, with no error.
  const absent = await ask(engine, "implementer", "i3", { options: [{ id: "A", label: "Keep it", does: "y" }, { id: "B", label: "Other", does: "z" }], recommend: "F" }, {});
  assert.equal(decisions.readDecision(dir, absent.id).recommendation ?? null, null);
});

test("a verifier's PR card keeps an option that closes the issue and redirects no recommendation (#1912 AC-1)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])] });
  const { openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const closeOpts = [{ id: "A", label: "Close #12 as not planned", does: "x" }, { id: "B", label: "Keep it", does: "y" }];
  const v = openAsk(engine, { run: "v2", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: closeOpts, recommend: "A", pr: 55, head: "a".repeat(40) }, engine.now());
  assert.ok(v.options.some((o) => o.id === "A"));
  assert.ok(!v.options.some((o) => o.id === "close"));
  assert.equal(decisions.readDecision(dir, v.id).recommendation.option, "A");
});

test("non-Blocked Ready issue with open ask or waiting binding is not re-picked or woken; GitHub reply dismisses and re-plans (#771 AC-3)", async (t) => {
  const { planState } = await import("../workflow/lib/plan.mjs");
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  await tick(engine);
  assert.equal(decisions.openDecisions(dir).length, 1);
  // Issue stays Ready with a newer updated_at (e.g. from publishing the report): next tick must not re-pick or post ready:.
  const later = new Date(engine.now() + 60_000).toISOString();
  engine.github = { refresh: async () => ({ at: later, issues: [{ ...issue(12, ["Ready"]), updated_at: later }], prs: [] }) };
  const second = await tick(engine);
  assert.equal(second.started.length, 0);
  assert.equal(readEvents(dir).filter((e) => e.kind === "implementer.event" && String(e.key).startsWith("ready:")).length, 0);
  // planState advances `since` on a maintainer comment even when no plan exists yet.
  const st = planState({ number: 99, created_at: "2026-12-06T09:00:00Z", items: [{ login: "alice", bot: false, at: "2026-12-06T10:05:00Z", body: "use approach A" }] }, engine.config);
  assert.equal(st.state, "missing");
  assert.equal(st.since, "2026-12-06T10:05:00Z");
});

test("an answer posts once, wakes the worker once and restores the engine's Blocked to the prior state (AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { priorState: "Working", engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.equal(d.context.priorState, "Working");
  decisions.decide(dir, d.id, "B", { by: "alice", note: "it is unused" });
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1);
  assert.match(gh.wrote.comments[0][1], /^<!-- apm:decision -->\nMaintainer decision d-\d+ \(by alice\): Drop it — the field goes\.\n\n> it is unused/);
  assert.deepEqual(gh.wrote.states, [[12, "Working"]]);
  assert.equal(askEvents(dir, d.id), 1);
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "B");
  await tick(engine);
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1, "later ticks post nothing again");
  assert.equal(askEvents(dir, d.id), 1, "and wake the worker once");
});

test("answering reply on a card with report options posts the note and wakes the worker once (#1246 AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { priorState: "Working", engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual(d.options.map((o) => o.id), ["A", "B", "reply", "block", "close"]);
  decisions.decide(dir, d.id, "reply", { by: "alice", note: "none of these, keep both" });
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1);
  assert.match(gh.wrote.comments[0][1], /None of these — Reply/);
  assert.match(gh.wrote.comments[0][1], /none of these, keep both/);
  assert.deepEqual(gh.wrote.states, [[12, "Working"]]);
  assert.equal(askEvents(dir, d.id), 1, "one wake event");
  assert.equal(decisions.readDecision(dir, d.id).answer.applied.what, "reply");
  await tick(engine);
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1, "later ticks post nothing again");
  assert.equal(askEvents(dir, d.id), 1, "and wake the worker once");
});

test("an implementer option with subscribe keeps it on the card; answering it registers the wait and wakes nothing (#639)", async (t) => {
  const { waitStep } = await import("../workflow/lib/engine/waits.mjs");
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  const options = [{ id: "A", label: "Wait for main", does: "wait until main is green", subscribe: { signal: "main-green", target: null } }, OPTS[1]];
  mem.finish(first, askReport(first, { options }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { priorState: "Working", engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  assert.deepEqual(d.options[0].subscribe, { signal: "main-green", target: null });
  assert.equal(d.options[1].subscribe, undefined);
  decisions.decide(dir, d.id, "A", { by: "alice" });
  await tick(engine);
  assert.match(gh.wrote.comments[0][1], /The work waits on main-green\./);
  assert.deepEqual(gh.wrote.states, [[12, "Working"]], "Blocked is lifted as before");
  assert.equal(askEvents(dir, d.id), 0, "no wake event, it would clear the wait");
  const b = implementers.readBinding(filesState(dir), 12);
  assert.deepEqual([b.wait.signal, b.wait.target, b.wait.by], ["main-green", null, "maintainer"]);
  assert.match(b.wait.why, new RegExp(`decision ${d.id}`));
  const since = b.wait.since;
  await tick(engine);
  await tick(engine);
  assert.equal(implementers.readBinding(filesState(dir), 12).wait.since, since, "a later tick registers nothing again");
  assert.equal(askEvents(dir, d.id), 0);
  const green = { issues: [], prs: [], main: { oid: "a".repeat(40), ci: "green", failed: [] }, at: new Date(engine.now() + 1000).toISOString() };
  assert.equal((await waitStep(engine, green)).length, 1);
  assert.equal((await waitStep(engine, green)).length, 0, "resumes once");
  assert.equal(implementers.readBinding(filesState(dir), 12).inbox.filter((e) => e.key.startsWith("wait:")).length, 1);
});

test("a planner's answered ask queues exactly one planner job (AC-2)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const snap = { issues: [issue(12, ["Blocked"])], prs: [] };
  const d = await ask(engine, "planner", "p1");
  decisions.decide(dir, d.id, "A", { by: "alice" });
  assert.deepEqual(await askStep(engine, snap), [{ role: "planner", issue: 12, phase: "plan", cause: `decision:${d.id}` }]);
  assert.deepEqual(gh.wrote.states, [[12, "Ready"]], "no prior state recorded: board.unblockTo");
  assert.deepEqual(await askStep(engine, snap), [], "once");
});

test("a privacy refusal at apply time reopens the card once, with the category; other errors still retry (#1964 AC-5)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  decisions.decide(dir, d.id, "A", { by: "alice" });
  const setState = gh.setState;
  gh.setState = () => { throw new Error("GitHub is down"); };
  await tick(engine);
  await tick(engine);
  const errors = () => readEvents(dir).filter((e) => e.kind === "decision.apply-error" && e.id === d.id).length;
  assert.equal(errors(), 2, "an ordinary error is tried again on every tick");
  assert.equal(decisions.readDecision(dir, d.id).status, "answered");
  gh.setState = () => { throw Object.assign(new Error("GitHub publication refused: possible private information (home path)."), { code: "PRIVATE_CONTENT", kinds: ["home path"] }); };
  await tick(engine);
  const after = decisions.readDecision(dir, d.id);
  assert.equal(after.status, "open");
  assert.match(after.voided.reason, /privacy check refused the note \(home path\)/);
  await tick(engine);
  await tick(engine);
  assert.equal(errors(), 3, "no apply-error after the reopen");
  gh.setState = setState;
});

test("an answer that fails halfway is retried without repeating the steps already done (AC-2)", async (t) => {
  const { dir, mem, engine } = setup(t, { issues: [issue(12, ["Ready"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  runs.updateRun(dir, first, { delivery: { published: { engineBlocked: true } } }, engine.now());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  decisions.decide(dir, d.id, "A", { by: "alice" });
  const setState = gh.setState;
  gh.setState = () => { throw new Error("GitHub is down"); };
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1);
  assert.deepEqual(decisions.readDecision(dir, d.id).answer.steps, ["comment"]);
  assert.equal(decisions.readDecision(dir, d.id).status, "answered");
  gh.setState = setState;
  await tick(engine);
  assert.equal(gh.wrote.comments.length, 1, "the comment is not posted again");
  assert.deepEqual(gh.wrote.states, [[12, "Ready"]]);
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
});

test("a Blocked a person set, and paused work, keep Blocked after an answer (AC-3)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  // The publisher did not set it (it was Blocked already), a person's note came after the card, or the work is paused.
  for (const how of ["not-set-by-engine", "newer-manual-note", "paused"]) {
    const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
    const gh = askGh();
    engine.mergeGh = gh;
    if (how === "paused") engine.store = { runtime: () => [{ kind: "hold", paused: true, issue: 12 }] };
    const d = await ask(engine, "implementer", "r1", {}, how === "not-set-by-engine" ? {} : { engineBlocked: true });
    if (how === "newer-manual-note") gh.issueItems = () => [{ body: "<!-- apm:blocked -->\nmine", at: new Date(Date.parse(d.at) + 5000).toISOString() }];
    decisions.decide(dir, d.id, "A", { by: "alice" });
    await askStep(engine, { issues: [issue(12, ["Blocked"])], prs: [] });
    assert.equal(gh.wrote.comments.length, 1);
    assert.deepEqual(gh.wrote.states, []);
  }
});

test("Give up posts the comment and requests the drop, and lifts nothing (AC-2)", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { readDrops } = await import("../workflow/lib/engine/drop.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const d = await ask(engine, "implementer", "r1", { options: undefined });
  decisions.decide(dir, d.id, "drop", { by: "alice" });
  await askStep(engine, { issues: [issue(12, ["Blocked"])], prs: [] });
  assert.equal(gh.wrote.comments.length, 1);
  assert.deepEqual(gh.wrote.states, []);
  assert.deepEqual(readDrops(filesState(dir)).map((x) => [x.issue, x.decision]), [[12, d.id]]);
  assert.equal(askEvents(dir, d.id), 0);
});

test("a plain maintainer comment after the card opened, or a closed issue, dismisses it; the decision comment is agent text (AC-4)", async (t) => {
  const { dismissAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { userSignal } = await import("../workflow/lib/protocol.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const d = await ask(engine, "implementer", "r1");
  const at = (ms) => new Date(Date.parse(d.at) + ms).toISOString();
  const snap = (items) => ({ issues: [{ ...issue(12, ["Blocked"]), items }], prs: [] });
  const agentText = { body: "<!-- apm:decision -->\nMaintainer decision", at: at(1000), login: "alice" };
  assert.deepEqual(dismissAsks(engine, snap([{ body: "earlier", at: at(-1000), login: "alice" }, agentText])), [], "earlier and agent text do not count");
  assert.deepEqual(dismissAsks(engine, snap([{ body: "go on with B", at: at(2000), login: "alice" }])), [d.id]);
  assert.equal(decisions.readDecision(dir, d.id).status, "dismissed");
  const e = await ask(engine, "implementer", "r2");
  assert.deepEqual(dismissAsks(engine, { issues: [], prs: [] }), [e.id], "a closed issue");
  assert.equal(userSignal([agentText], { maintainers: ["alice"], agents: ["claude"] }), null);
});

test("a reply made after the asking turn started but before the card opened dismisses the card (the reply already woke the worker)", async (t) => {
  const { dismissAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const started = new Date(engine.now() - 60_000).toISOString();
  runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", phase: "implement", run: "r1" }, engine.now()), engine.now());
  runs.updateRun(dir, "r1", { times: { started } }, engine.now());
  const d = await ask(engine, "implementer", "r1");
  const reply = { body: "use B", at: new Date(engine.now() - 30_000).toISOString(), login: "alice" };
  assert.ok(Date.parse(reply.at) < Date.parse(d.at), "older than the card");
  assert.deepEqual(dismissAsks(engine, { issues: [{ ...issue(12, ["Blocked"]), items: [reply] }], prs: [] }), [d.id]);
});

test("a card that supersedes an unanswered one keeps its prior state and engine-Blocked record (AC-2)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const a = await ask(engine, "implementer", "r1", {}, { priorState: "Working", engineBlocked: true });
  const b = await ask(engine, "implementer", "r2", {}, {});
  assert.equal(decisions.readDecision(dir, a.id).status, "superseded");
  assert.deepEqual([b.context.priorState, b.context.engineBlocked], ["Working", true]);
});

test("a later report on the issue (the worker went on) dismisses the earlier run's open card", async (t) => {
  const { settleAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const d = await ask(engine, "implementer", "r1");
  settleAsks(engine, { run: "r1", ref: { issue: 12 } }, { role: "implementer", status: "needs-user", needs: "Which?", options: OPTS, issue: 12 }, engine.now());
  assert.equal(decisions.readDecision(dir, d.id).status, "open", "its own run's report keeps its card");
  settleAsks(engine, { run: "r2", ref: { issue: 12, pr: 55 } }, { role: "implementer", status: "awaiting-approval", issue: 12, pr: 55 }, engine.now());
  assert.equal(decisions.readDecision(dir, d.id).status, "dismissed");
});

test("askStep carries out no answer a maintainer did not give, even when route did not reject it", async (t) => {
  const { askStep } = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["Blocked"])] });
  const gh = askGh();
  engine.mergeGh = gh;
  const d = await ask(engine, "implementer", "r1");
  decisions.decide(dir, d.id, "A", { by: "mallory" });
  await askStep(engine, { issues: [issue(12, ["Blocked"])], prs: [] });
  const reopened = decisions.readDecision(dir, d.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answer, null);
  assert.equal(reopened.voided.reason, "rejected-unauthorized");
  assert.equal(reopened.rejections.length, 1);
  assert.deepEqual([gh.wrote.comments, gh.wrote.states, askEvents(dir, d.id)], [[], [], 0]);
});

test("a Codex decision resumes the same session despite an old bare approval of its native question", async (t) => {
  const { dir, mem, engine, built } = setup(t, { issues: [issue(12, ["Ready"])] });
  engine.config = { ...config, dispatch: { ...config.dispatch, provider: "codex" } };
  engine.mergeGh = askGh();
  const first = (await tick(engine)).started[0].run;
  const agent = mem.byRun(first);
  mem.finish(first, askReport(first, { options: OPTS }), new Date(engine.now()).toISOString());
  await tick(engine);
  const [d] = decisions.openDecisions(dir);
  // The previous turn ended with a report, but Paseo still lists the async question on the idle agent.
  const q = { id: "q", provider: "codex", name: "request_user_input_async", kind: "question", title: "Question" };
  mem.ask(first, q);
  decisions.decide(dir, d.id, "B", { by: "alice", note: "Use the combined behavior" });
  await tick(engine);
  const revision = runs.listRuns(dir).find((r) => r.session?.previousRun === first);
  assert.equal(revision.state, "starting");
  runs.updateRun(dir, revision.run, { permissions: { q: "approve" } }, engine.now());
  const respond = mem.respondToPermission;
  mem.respondToPermission = () => { throw new Error("disconnected"); };
  await tick(engine);
  assert.equal(runs.readRun(dir, revision.run).state, "starting", "a failed dismissal still blocks delivery");
  mem.respondToPermission = respond;
  await tick(engine);
  await tick(engine);
  assert.deepEqual(mem.list({ labels: { "apm.role": "implementer" } }).map((a) => a.handle.agentId), [agent.handle.agentId]);
  assert.equal(agent.status, "running");
  assert.equal(runs.readRun(dir, revision.run).permissions.q, "deny");
  assert.deepEqual(mem.sent.filter((s) => s.permission).map((s) => [s.permission, s.response.behavior]), [["q", "deny"]]);
  assert.deepEqual(mem.sent.filter((s) => s.text).map((s) => s.agentId), [agent.handle.agentId]);
  assert.match(built.at(-1).job.turn.events[0].text, /Use the combined behavior/);
});

test("unauthorized answers reopen live decisions with rejection history across all four kinds and never replay (#699 AC-2)", async (t) => {
  const { applyDecision, openStallDecisions, handoffDecision } = await import("../workflow/lib/engine/stalled.mjs");
  const { recordStall } = await import("../workflow/lib/engine/stalls.mjs");
  const { dir, engine } = setup(t, { issues: [issue(664, ["PendingReview"]), issue(700, ["Working"])], prs: [bare(695, 664)] });
  const now = engine.now();

  // 1. stalled (verifier retry is maintainerOnly)
  const s1 = recordStall(engine.state, { key: "verifier:695", kind: "verifier", issue: 664, pr: 695, role: "verifier", reason: "verifier failed", retry: { job: { role: "verifier", issue: 664, pr: 695 } } }, now);
  openStallDecisions(engine, null, now);
  const dStall = decisions.openDecisions(dir).find((d) => d.kind === "stalled");
  decisions.decide(dir, dStall.id, "retry", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dStall.id), { authorized: false, now: now + 200 }), []);
  // Second unauthorized attempt appends to rejections without losing the first.
  decisions.decide(dir, dStall.id, "retry", { by: "otheruser", now: now + 300 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dStall.id), { authorized: false, now: now + 400 }), []);
  const reopenedStall = decisions.readDecision(dir, dStall.id);
  assert.equal(reopenedStall.status, "open");
  assert.equal(reopenedStall.answer, null);
  assert.equal(reopenedStall.rejections.length, 2);
  assert.deepEqual(reopenedStall.rejections.map((r) => r.answer.by), ["localuser", "otheruser"]);
  assert.equal(reopenedStall.voided.answer.by, "otheruser");
  assert.equal(readEvents(dir).filter((e) => e.kind === "decision.reopened" && e.id === dStall.id && e.by === "otheruser").length, 1);

  // 2. implementer-handoff
  const s2 = recordStall(engine.state, { key: "implementer:700", kind: "implementer", issue: 700, provider: "codex", reason: "provider gone", ask: "implementer-handoff" }, now);
  const dHandoff = handoffDecision(engine, s2, now, { issues: [{ number: 700, title: "Handoff title" }], prs: [] });
  assert.equal(dHandoff.title, "Handoff title");
  assert.match(dHandoff.question, /^The implementer cannot continue on /);
  assert.doesNotMatch(dHandoff.question, /#700|Handoff title/, "the card title and the brief name the target; the question does not");
  decisions.decide(dir, dHandoff.id, "model-1", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dHandoff.id), { authorized: false, now: now + 200 }), []);
  assert.equal(decisions.readDecision(dir, dHandoff.id).status, "open");
  assert.equal(decisions.readDecision(dir, dHandoff.id).rejections.length, 1);

  // 3. quota
  const { decision: dQuota } = decisions.requestDecision(dir, {
    kind: "quota", key: "quota:claude@2026-12-20T00:00:00Z", target: "provider-claude", ref: null, maintainerOnly: true,
    question: "claude is at 98%. Pause?",
    options: [
      { id: "pause", label: "Pause claude", effect: "pauses claude", maintainerOnly: true },
      { id: "continue", label: "Keep using it", effect: "nothing changes", maintainerOnly: true },
    ],
    context: { provider: "claude", until: "2026-12-20T00:00:00Z" },
  }, now);
  decisions.decide(dir, dQuota.id, "pause", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dQuota.id), { authorized: false, now: now + 200 }), []);
  assert.equal(decisions.readDecision(dir, dQuota.id).status, "open");
  assert.equal(decisions.readDecision(dir, dQuota.id).rejections.length, 1);

  // 4. ask
  const dAsk = await ask(engine, "implementer", "r-ask-1");
  decisions.decide(dir, dAsk.id, "A", { by: "localuser", now: now + 100 });
  assert.deepEqual(applyDecision(engine, decisions.readDecision(dir, dAsk.id), { authorized: false, now: now + 200 }), []);
  assert.equal(decisions.readDecision(dir, dAsk.id).status, "open");
  assert.equal(decisions.readDecision(dir, dAsk.id).rejections.length, 1);

  // Resolved/lifted stall stays closed and does not reopen even on unauthorized answer.
  const { clearStall } = await import("../workflow/lib/engine/stalls.mjs");
  clearStall(engine.state, s1.key, now + 500, "resolved");
  decisions.decide(dir, dStall.id, "retry", { by: "localuser", now: now + 600 });
  applyDecision(engine, decisions.readDecision(dir, dStall.id), { authorized: false, now: now + 700 });
  assert.equal(decisions.readDecision(dir, dStall.id).status, "applied");
  assert.equal(decisions.readDecision(dir, dStall.id).answer.applied.what, "ignored-lifted");

  clearStall(engine.state, s2.key, now + 500, "resolved");
  decisions.decide(dir, dHandoff.id, "model-1", { by: "localuser", now: now + 600 });
  applyDecision(engine, decisions.readDecision(dir, dHandoff.id), { authorized: false, now: now + 700 });
  assert.equal(decisions.readDecision(dir, dHandoff.id).status, "applied");
  assert.equal(decisions.readDecision(dir, dHandoff.id).answer.applied.what, "ignored-lifted");
});

test("stranded live stalls and weekly quota asks recover with one fresh card; repeated ticks do not duplicate; authorized retry queues one job (#699 AC-3, AC-4)", async (t) => {
  const { applyDecision, openStallDecisions } = await import("../workflow/lib/engine/stalled.mjs");
  const { recordStall, readStalls } = await import("../workflow/lib/engine/stalls.mjs");
  const { weeklyQuotaAsks } = await import("../workflow/lib/engine/quota.mjs");
  const { dir, engine } = setup(t, { issues: [issue(664, ["PendingReview"])], prs: [bare(695, 664)] });
  const now = engine.now();

  // Seed an existing stranded stall: live stall whose only historical decision was applied with rejected-unauthorized.
  recordStall(engine.state, { key: "verifier:695", kind: "verifier", issue: 664, pr: 695, role: "verifier", reason: "verifier failed", retry: { job: { role: "verifier", issue: 664, pr: 695 } } }, now);
  openStallDecisions(engine, null, now);
  const [legacy] = decisions.openDecisions(dir);
  decisions.decide(dir, legacy.id, "retry", { by: "localuser", now: now + 100 });
  decisions.markApplied(dir, legacy.id, "rejected-unauthorized", now + 200);
  assert.equal(decisions.openDecisions(dir).length, 0);

  // Next tick recovers it with exactly one fresh open card while preserving the old rejected record on disk.
  const opened1 = openStallDecisions(engine, null, now + 300);
  assert.equal(opened1.length, 1);
  assert.equal(decisions.readDecision(dir, legacy.id).answer.applied.what, "rejected-unauthorized", "old rejected record preserved");
  assert.equal(decisions.openDecisions(dir).length, 1);
  const [fresh] = decisions.openDecisions(dir);
  assert.notEqual(fresh.id, legacy.id);

  // Repeated ticks do not duplicate cards.
  assert.deepEqual(openStallDecisions(engine, null, now + 400), []);
  assert.equal(decisions.openDecisions(dir).length, 1);

  // Authorized retry queues exactly one job and clears the stall.
  decisions.decide(dir, fresh.id, "retry", { by: "alice", maintainers: ["alice"], now: now + 500 });
  const jobs = applyDecision(engine, decisions.readDecision(dir, fresh.id), { authorized: true, now: now + 600 });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].role, "verifier");
  assert.equal(readStalls(engine.state).length, 0);
  assert.deepEqual(openStallDecisions(engine, null, now + 700), []);

  // Stranded weekly quota ask also recovers once and does not duplicate on repeated ticks.
  const resetsAt = new Date(now + 3 * 24 * 3600_000).toISOString();
  const usage = { v: 1, at: new Date(now).toISOString(), providers: { claude: { status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "7d", label: "Weekly", usedPct: 99, resetsAt }] } } };
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: {} } };
  const q1 = weeklyQuotaAsks(engine, usage, now);
  assert.equal(q1.length, 1);
  decisions.decide(dir, q1[0].decision, "pause", { by: "localuser", now: now + 100 });
  decisions.markApplied(dir, q1[0].decision, "rejected-unauthorized", now + 200);
  const q2 = weeklyQuotaAsks(engine, usage, now + 300);
  assert.equal(q2.length, 1);
  assert.notEqual(q2[0].decision, q1[0].decision);
  assert.equal(decisions.readDecision(dir, q1[0].decision).answer.applied.what, "rejected-unauthorized");
  assert.deepEqual(weeklyQuotaAsks(engine, usage, now + 400), [], "repeated ticks do not duplicate recovered quota ask");
});

test("openStallDecisions reconciles pre-existing obsolete stall decisions on restart while respecting holds and current-head failures (#718)", async (t) => {
  const { openStallDecisions } = await import("../workflow/lib/engine/stalled.mjs");
  const { allDecisions, requestDecision } = await import("../workflow/lib/engine/decisions.mjs");
  const { readStalls, recordStall } = await import("../workflow/lib/engine/stalls.mjs");
  const { readQueue } = await import("../workflow/lib/engine/store.mjs");
  const OLD = "a".repeat(40);
  const NEW = "b".repeat(40);
  const pr = {
    number: 715, title: "Fix", state: "OPEN", isDraft: false,
    headRefName: "agent/issue-715", headRefOid: NEW, mergeable: "MERGEABLE",
    labels: [{ name: "PendingReview" }], comments: [], statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
  };
  const { dir, engine, advance } = setup(t, { issues: [issue(715, ["PendingReview"])], prs: [pr] });
  const now = engine.now();

  // Simulate pre-existing state from before restart: lost verifier run with unverifiable head, recorded stall, and open decision d-1.
  const staleRun = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 715, pr: 715, role: "verifier", provider: "claude", run: "75da6afc534a" }, now), now);
  runs.transition(dir, staleRun.run, "starting", { targetHead: null }, now);
  runs.transition(dir, staleRun.run, "lost", { note: "quota resume: The PR head changed or cannot be verified.", routed: { at: new Date(now).toISOString(), next: "stall", by: "engine" } }, now);
  const stall = recordStall(engine.state, {
    key: "verifier:pr-715", kind: "verifier", role: "verifier", issue: 715, pr: 715, run: staleRun.run,
    provider: "claude", reason: "verifier run 75da6afc534a lost",
  }, now);
  const { decision } = requestDecision(engine.state, {
    kind: "stalled", key: `stall:${stall.key}@${stall.at}`, target: "pr-715", ref: { issue: 715, pr: 715 }, run: staleRun.run,
    question: "PR #715 stalled", facts: {}, options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }],
    context: { stall: stall.key, at: stall.at, kind: "verifier" },
  }, now);

  // Without any recovery queued/active/complete, the decision must remain open.
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, now + 1000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === decision.id).status, "open");

  // With a queued recovery job for the PR, a Manual label or runtime hold still prevents dismissal.
  enqueueJobs(dir, [{ role: "verifier", issue: 715, pr: 715, cause: "pending-review" }], now + 2000);
  assert.equal(readQueue(engine.state).length, 1);
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview", "Manual"])], prs: [pr] }, now + 3000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === decision.id).status, "open", "Manual label blocks auto-dismissal");
  engine.store = { runtime: () => [{ id: "h1", kind: "hold", pr: 715, by: "alice", reason: "hold" }] };
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, now + 4000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === decision.id).status, "open", "runtime hold blocks auto-dismissal");
  engine.store = null;

  // Once hold is removed and recovery is queued, openStallDecisions clears the stall and dismisses the decision with evidence.
  advance(5000);
  openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, engine.now());
  const dismissed = allDecisions(engine.state).find((d) => d.id === decision.id);
  assert.equal(dismissed.status, "dismissed");
  assert.match(dismissed.dismissed.reason, /superseded: verifier stall for unverifiable target head replaced by queued recovery/);
  assert.equal(readStalls(engine.state).length, 0);
  assert.ok(runs.readRun(dir, staleRun.run), "original run record is retained as evidence");

  // Unresolved failure on the CURRENT head (targetHead === NEW) is never dismissed even if a job is queued.
  const currRun = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 715, pr: 715, role: "verifier", provider: "claude", run: "v-curr-fail" }, engine.now()), engine.now());
  runs.transition(dir, currRun.run, "starting", { targetHead: NEW }, engine.now());
  runs.transition(dir, currRun.run, "failed", { note: "crashed", routed: { at: new Date(engine.now()).toISOString(), next: "stall", by: "engine" } }, engine.now());
  const currStall = recordStall(engine.state, {
    key: "verifier:pr-715", kind: "verifier", role: "verifier", issue: 715, pr: 715, run: currRun.run,
    provider: "claude", reason: "verifier failed on current head",
  }, engine.now());
  const opened = openStallDecisions(engine, { issues: [issue(715, ["PendingReview"])], prs: [pr] }, engine.now() + 1000);
  assert.equal(opened.length, 1);
  assert.equal(allDecisions(engine.state).find((d) => d.key === `stall:${currStall.key}@${currStall.at}`).status, "open");
  assert.equal(readStalls(engine.state).length, 1);

  // Linked issue via closes-reference outside branch scheme: Manual label or runtime hold on linked issue prevents dismissal.
  const extPr = {
    number: 720, title: "External fix", state: "OPEN", isDraft: false,
    headRefName: "fix/external", headRefOid: NEW, mergeable: "MERGEABLE", closes: [721],
    labels: [{ name: "PendingReview" }], comments: [], statusCheckRollup: [{ conclusion: "SUCCESS", status: "COMPLETED" }],
  };
  const extRun = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: null, pr: 720, role: "verifier", provider: "claude", run: "v-ext-old" }, engine.now()), engine.now());
  runs.transition(dir, extRun.run, "starting", { targetHead: OLD }, engine.now());
  runs.transition(dir, extRun.run, "lost", { note: "quota resume: The PR head changed or cannot be verified.", routed: { at: new Date(engine.now()).toISOString(), next: "stall", by: "engine" } }, engine.now());
  const extStall = recordStall(engine.state, {
    key: "verifier:pr-720", kind: "verifier", role: "verifier", issue: null, pr: 720, run: extRun.run,
    provider: "claude", reason: "verifier run v-ext-old lost",
  }, engine.now());
  const { decision: extDec } = requestDecision(engine.state, {
    kind: "stalled", key: `stall:${extStall.key}@${extStall.at}`, target: "pr-720", ref: { issue: null, pr: 720 }, run: extRun.run,
    question: "PR #720 stalled", facts: {}, options: [{ id: "retry", label: "Retry", effect: "retry" }, { id: "hold", label: "Hold", effect: "hold" }],
    context: { stall: extStall.key, at: extStall.at, kind: "verifier" },
  }, engine.now());
  enqueueJobs(dir, [{ role: "verifier", issue: null, pr: 720, cause: "pending-review" }], engine.now());
  openStallDecisions(engine, { issues: [issue(721, ["PendingReview", "Manual"])], prs: [extPr] }, engine.now() + 2000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === extDec.id).status, "open", "Manual label on linked issue blocks dismissal");
  engine.store = { runtime: () => [{ id: "h-ext", kind: "hold", issue: 721, by: "alice", reason: "hold linked" }] };
  openStallDecisions(engine, { issues: [issue(721, ["PendingReview"])], prs: [extPr] }, engine.now() + 3000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === extDec.id).status, "open", "runtime hold on linked issue blocks dismissal");
  engine.store = null;
  openStallDecisions(engine, { issues: [issue(721, ["PendingReview"])], prs: [extPr] }, engine.now() + 4000);
  assert.equal(allDecisions(engine.state).find((d) => d.id === extDec.id).status, "dismissed", "dismissed once linked issue hold clears");
  assert.notEqual(OLD, NEW);
});

test("#703: open implementer ask decision blocks merge refusal, snapshot conflict, and automatic turn dispatch; continue wakes once, hold stays parked, settled routes new conflicts", async (t) => {
  const head = "a".repeat(40);
  const base1 = "1".repeat(40);
  const base2 = "2".repeat(40);
  let snapBase = base1;
  let mergeable = "CONFLICTING";
  const prObj = () => ({
    ...bare(730, 703),
    headRefOid: head,
    mergeable: phase === "review" ? mergeable : "MERGEABLE",
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
    reviewItems: phase === "review" ? [{ login: "alice", approved: true, commit: head, at: "2026-12-06T09:00:00Z" }] : [],
    comments: [],
  });
  let phase = "pick";
  let prOpen = false; // the implementer opens its PR before it hands over, so the snapshot shows it at the handover tick
  const currentIssue = () => issue(703, [phase === "pick" ? "Ready" : "PendingReview"]);
  const currentPrs = () => (phase === "pick" && !prOpen ? [] : [prObj()]);
  const { dir, mem, engine, advance } = setup(t, {
    issues: [currentIssue()],
    prs: currentPrs(),
  });
  engine.github = {
    refresh: () => ({
      at: new Date(engine.now()).toISOString(),
      defaultBranch: "main",
      defaultBranchOid: snapBase,
      main: { ci: "green", failed: [] },
      issues: [currentIssue()],
      prs: currentPrs(),
    }),
  };
  engine.mergeGh = {
    ...askGh({ blockedNotes: [], labels: ["Blocked"] }),
    json: (...args) => {
      if (args[0] === "api" && String(args[1]).includes("/compare/")) return { behind_by: 1 };
      return { state: "open", labels: [{ name: "Blocked" }] };
    },
    api: () => { throw new Error("Merge conflict between base and head (HTTP 422)"); },
    gh: () => { throw new Error("Merge conflict between base and head (HTTP 422)"); },
  };

  // Start and bind the implementer via the normal initial turn, then hand over to PendingReview.
  const t0 = await tick(engine);
  const initRun = t0.started[0].run;
  prOpen = true;
  advance(5_000);
  mem.finish(initRun, report({
    run: initRun, role: "implementer", issue: 703, pr: 730,
    status: "awaiting-approval", next: "verify", needs: null, head, summary: "initial PR",
  }), new Date(engine.now()).toISOString());
  advance(5_000);
  await tick(engine);

  // Switch snapshot to PendingReview + CONFLICTING; snapshot conflict starts a sync-main turn.
  phase = "review";
  advance(5_000);
  const t1 = await tick(engine);
  const syncStart = t1.started.find((s) => s.job.role === "implementer" && s.job.turn?.kind === "sync-main");
  assert.ok(syncStart, "snapshot conflict starts a sync-main turn");
  const run1 = syncStart.run;

  // Implementer stops with needs-user (options: A = continue, B = hold on main-green).
  const holdOpts = [
    { id: "A", label: "Continue", does: "retry the sync" },
    { id: "B", label: "Wait for main", does: "park until main is green", subscribe: { signal: "main-green" } },
  ];
  advance(5_000);
  mem.finish(initRun, report({
    run: run1, role: "implementer", issue: 703, pr: 730,
    status: "needs-user", next: "maintainer", needs: "Permission denied during sync-main",
    options: holdOpts,
  }), new Date(engine.now()).toISOString());

  // Tick 2: route opens ask decision; same tick's merge/conflict/fill must NOT start another turn.
  advance(5_000);
  const t2 = await tick(engine);
  assert.equal(t2.started.length, 0, "no second turn started in the same tick");
  const [askDec] = decisions.openDecisions(dir);
  assert.equal(askDec?.kind, "ask");
  assert.equal(askDec?.target, "issue-703");
  assert.equal(implementers.readBinding(filesState(dir), 703).inbox.length, 0);

  // Defense-in-depth: even if an automatic event is manually in the inbox while ask is open, dispatchTurns does not launch it.
  implementers.postEvent(filesState(dir), 703, {
    key: `sync-main:${head}`, kind: "sync-main", head, source: "engine", pr: 730, text: "auto merge refusal",
  }, engine.now());
  advance(5_000);
  const t3 = await tick(engine);
  assert.equal(t3.started.length, 0, "automatic inbox event does not launch while ask decision is open");
  assert.equal(decisions.openDecisions(dir).length, 1, "ask decision remains open");

  // Clear the synthetic automatic event and answer with B (hold/subscribe): binding stays parked, no turn starts.
  implementers.editBinding(filesState(dir), 703, (b) => ({ ...b, inbox: [] }));
  decisions.decide(dir, askDec.id, "B", { by: "alice" });
  advance(5_000);
  const t4 = await tick(engine);
  assert.equal(t4.started.length, 0, "hold/subscribe answer keeps binding parked");
  assert.ok(implementers.readBinding(filesState(dir), 703).wait, "binding is parked on wait");

  // Clear wait, open a second ask, and answer with A (continue): wakes the bound session once.
  implementers.clearWait(filesState(dir), 703, "maintainer", engine.now());
  const { openAsk } = await import("../workflow/lib/engine/asks.mjs");
  const ask2 = openAsk(engine, { run: "r-ask-2", ref: { issue: 703, pr: 730 }, delivery: { published: { engineBlocked: true } } }, {
    role: "implementer", status: "needs-user", needs: "Continue?", options: holdOpts, issue: 703, pr: 730,
  }, engine.now());
  decisions.decide(dir, ask2.id, "A", { by: "alice" });
  advance(5_000);
  const t5 = await tick(engine);
  assert.equal(t5.started.length, 1, "authorized continue answer wakes the bound session once");
  const run2 = t5.started[0].run;

  // Finish run2 cleanly, then advance base to base2: a new conflict routes normally after settlement.
  advance(5_000);
  mem.finish(initRun, report({
    run: run2, role: "implementer", issue: 703, pr: 730,
    status: "awaiting-approval", next: "verify", needs: null, head, summary: "synced",
  }), new Date(engine.now()).toISOString());
  advance(5_000);
  await tick(engine);
  snapBase = base2;
  advance(5_000);
  const t6 = await tick(engine);
  assert.equal(t6.started.some((s) => s.job.role === "implementer" && s.job.turn?.kind === "sync-main"), true, "new conflict routes after settlement");
});

// sameAs: the second asker of one question names the open card; one card, one answer, both settled.
const HEAD = "a".repeat(40);
async function sameAsFixture(t, { bound = true } = {}) {
  const asks = await import("../workflow/lib/engine/asks.mjs");
  const { dir, engine } = setup(t, { issues: [issue(12, ["PendingReview"])], prs: [{ ...bare(55, 12), headRefOid: HEAD }] });
  const gh = askGh({ blockedNotes: [], labels: [] });
  engine.mergeGh = gh;
  if (bound) implementers.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null, pr: 55 }, "start", engine.now());
  const implementer = (extra = {}) => asks.openAsk(engine, { run: "i1", ref: { issue: 12, pr: 55 }, delivery: { published: {} } }, { role: "implementer", status: "needs-user", needs: "Which machine?", options: OPTS, issue: 12, pr: 55, head: HEAD, ...extra }, engine.now());
  const verifier = (extra = {}) => asks.openAsk(engine, { run: "v1", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "AC-1 lacks evidence: which machine?", options: OPTS, issue: 12, pr: 55, head: HEAD, ...extra }, engine.now());
  const snap = { issues: [issue(12, ["PendingReview"])], prs: [{ ...bare(55, 12), headRefOid: HEAD }] };
  return { ...asks, dir, engine, gh, implementer, verifier, snap };
}
const queued = (dir) => readQueue(dir).map((q) => [q.job.role, q.job.pr, q.job.cause]);

test("sameAs: a verifier that names the implementer's card opens no card and joins it; one answer posts once, wakes the implementer once and queues no verifier (#2405 AC-2, AC-3, AC-10)", async (t) => {
  const { dir, engine, gh, implementer, verifier, askStep, snap } = await sameAsFixture(t);
  const first = implementer();
  const second = verifier({ sameAs: first.id });
  assert.equal(second.id, first.id, "the same card");
  assert.equal(decisions.openDecisions(dir).length, 1);
  assert.deepEqual(decisions.readDecision(dir, first.id).context.linked.map((l) => [l.role, l.run, l.pr, l.head]), [["verifier", "v1", 55, HEAD]]);
  assert.equal(verifier({ sameAs: first.id }).id, first.id, "a replay joins again and changes nothing");
  assert.equal(decisions.readDecision(dir, first.id).context.linked.length, 1);
  decisions.decide(dir, first.id, "A", { by: "alice" });
  await askStep(engine, snap);
  assert.equal(gh.wrote.comments.length, 1);
  assert.equal(askEvents(dir, first.id), 1, "the implementer wakes once");
  assert.deepEqual(queued(dir), [], "the verifier waits for the handover");
  // The verifier's report counts as settled, so the handover starts it.
  assert.equal(decisions.askSettledOf(dir)("v1"), true);
});

test("sameAs: an implementer that names the verifier's card joins it; the answer is on the PR and wakes the implementer once (#2405 AC-2, AC-3)", async (t) => {
  const { dir, engine, gh, implementer, verifier, askStep, snap } = await sameAsFixture(t);
  const first = verifier();
  const second = implementer({ sameAs: first.id });
  assert.equal(second.id, first.id);
  assert.equal(decisions.openDecisions(dir).length, 1);
  decisions.decide(dir, first.id, "A", { by: "alice" });
  await askStep(engine, snap);
  assert.deepEqual(gh.wrote.comments.map(([n]) => n), [55], "one comment, on the PR");
  assert.equal(askEvents(dir, first.id), 1);
  assert.deepEqual(queued(dir), [], "no verifier job beside the implementer");
});

test("sameAs: a linked implementer's engine Blocked is lifted by the one answer (#2405 AC-3)", async (t) => {
  const { dir, engine, gh, implementer, verifier, askStep, snap } = await sameAsFixture(t);
  const first = verifier();
  gh.json = () => ({ state: "open", labels: [{ name: "Blocked" }] });
  gh.issueItems = () => [];
  const second = implementer({ sameAs: first.id });
  assert.equal(second.id, first.id);
  const link = decisions.readDecision(dir, first.id).context.linked[0];
  // The publisher recorded the engine's Blocked for the implementer's report.
  filesState(dir).decisions.put({ ...decisions.readDecision(dir, first.id), context: { ...decisions.readDecision(dir, first.id).context, linked: [{ ...link, engineBlocked: true, priorState: "PendingReview" }] } });
  decisions.decide(dir, first.id, "A", { by: "alice" });
  await askStep(engine, snap);
  assert.deepEqual(gh.wrote.states, [[12, "PendingReview"]]);
  await askStep(engine, snap);
  assert.equal(gh.wrote.states.length, 1, "once");
});

test("sameAs: with no implementer to wake, one answer queues one verifier job at once (#2405 AC-3)", async (t) => {
  const { dir, engine, implementer, verifier, askStep, snap } = await sameAsFixture(t, { bound: false });
  const first = implementer();
  verifier({ sameAs: first.id });
  decisions.decide(dir, first.id, "A", { by: "alice" });
  await askStep(engine, snap);
  assert.deepEqual(queued(dir), [["verifier", 55, `decision:${first.id}`]]);
  await askStep(engine, snap);
  assert.equal(queued(dir).length, 1);
});

test("sameAs: a replay after each sub-step posts no second comment, wakes no second turn and queues no second job (#2405 AC-4)", async (t) => {
  const { dir, engine, gh, implementer, verifier, askStep, snap } = await sameAsFixture(t);
  const first = implementer();
  verifier({ sameAs: first.id });
  decisions.decide(dir, first.id, "A", { by: "alice" });
  await askStep(engine, snap);
  const steps = decisions.readDecision(dir, first.id).answer.steps;
  assert.ok(steps.includes("wake") && steps.includes("wake:v1"), `the steps are recorded: ${steps}`);
  // Put the decision back to answered with each prefix of the steps, as a crash between two steps leaves it.
  for (let n = 0; n <= steps.length; n++) {
    const d = decisions.readDecision(dir, first.id);
    filesState(dir).decisions.put({ ...d, status: "answered", answer: { ...d.answer, steps: steps.slice(0, n), applied: null } });
    await askStep(engine, snap);
  }
  assert.equal(gh.wrote.comments.length, 1, "a comment found on GitHub is never posted again");
  assert.equal(askEvents(dir, first.id), 1);
  assert.deepEqual(queued(dir), []);
});

test("sameAs: a different question, another PR's card, a closed card or an unknown id each open their own card (#2405 AC-5)", async (t) => {
  const { dir, engine, implementer, verifier, openAsk } = await sameAsFixture(t);
  const first = implementer();
  assert.notEqual(verifier().id, first.id, "no sameAs: its own card");
  assert.equal(decisions.openDecisions(dir).length, 2);
  const other = openAsk(engine, { run: "v9", ref: { issue: 99, pr: 77 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, issue: 99, pr: 77, head: HEAD, sameAs: first.id }, engine.now());
  assert.notEqual(other.id, first.id, "a card on another PR is no target");
  const unknown = openAsk(engine, { run: "v8", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, issue: 12, pr: 55, head: HEAD, sameAs: "d-999" }, engine.now());
  assert.ok(unknown.id !== first.id && unknown.id !== "d-999");
  decisions.dismissDecisions(dir, (d) => d.id === first.id, "test", engine.now());
  const closed = openAsk(engine, { run: "v7", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, issue: 12, pr: 55, head: HEAD, sameAs: first.id }, engine.now());
  assert.notEqual(closed.id, first.id, "a closed card is no target");
  assert.equal(decisions.readDecision(dir, first.id).context.linked, undefined);
  // A planner's card is no target either.
  const planner = await ask(engine, "planner", "p1");
  const viaPlanner = openAsk(engine, { run: "v6", ref: { issue: 12, pr: 55 }, delivery: {} }, { role: "verifier", status: "needs-user", needs: "?", options: OPTS, issue: 12, pr: 55, head: HEAD, sameAs: planner.id }, engine.now());
  assert.notEqual(viaPlanner.id, planner.id, "a planner's card is no target");
});

test("sameAs: a block answer wakes nobody; a linked verifier holds the PR while the card is open (#2405 AC-6)", async (t) => {
  const { dir, engine, implementer, verifier, askStep, snap } = await sameAsFixture(t);
  const first = implementer();
  verifier({ sameAs: first.id });
  assert.equal(decisions.askOpenOf(dir)(55, HEAD), true, "the open card holds the PR for the linked verifier");
  assert.equal(decisions.askSettledOf(dir)("v1"), false);
  decisions.decide(dir, first.id, "block", { by: "alice" });
  await askStep(engine, snap);
  assert.equal(decisions.readDecision(dir, first.id).answer.applied.what, "block");
  assert.equal(askEvents(dir, first.id), 0, "block wakes nobody");
  assert.deepEqual(queued(dir), []);
  assert.equal(decisions.askOpenOf(dir)(55, HEAD), false);
  assert.equal(decisions.askSettledOf(dir)("v1"), true);
});

test("sameAs: a Give up answer is not a settle for a linked run, and wakes nobody (#2405 AC-6)", async (t) => {
  const { dir, engine, implementer, verifier, askStep, snap } = await sameAsFixture(t);
  const first = verifier({ options: undefined });
  implementer({ sameAs: first.id });
  decisions.decide(dir, first.id, "drop", { by: "alice" });
  await askStep(engine, snap);
  assert.equal(decisions.askSettledOf(dir)("i1"), false);
  assert.equal(askEvents(dir, first.id), 0);
  // The linked implementer has no card of its own, so the Give up also gives up its issue.
  const { readDrops } = await import("../workflow/lib/engine/drop.mjs");
  assert.deepEqual(readDrops(filesState(dir)).map((x) => [x.issue, x.pr]), [[12, 55]]);
});

test("sameAs: a subscribe answer puts the wait on each linked run and lifts a linked implementer's Blocked (#2405)", async (t) => {
  const SUB = [{ id: "A", label: "Wait for main", does: "wait until main is green", subscribe: { signal: "main-green", target: null } }, OPTS[1]];
  // A verifier card, a linked implementer: the implementer's binding waits, and its Blocked is lifted.
  const a = await sameAsFixture(t);
  const vCard = a.verifier({ options: SUB });
  a.gh.json = () => ({ state: "open", labels: [{ name: "Blocked" }] });
  a.gh.issueItems = () => [];
  a.implementer({ sameAs: vCard.id, options: undefined });
  const link = decisions.readDecision(a.dir, vCard.id).context.linked[0];
  filesState(a.dir).decisions.put({ ...decisions.readDecision(a.dir, vCard.id), context: { ...decisions.readDecision(a.dir, vCard.id).context, linked: [{ ...link, engineBlocked: true, priorState: "PendingReview" }] } });
  runs.createRun(a.dir, runs.newRun({ run: "v1", role: "verifier", issue: 12, pr: 55 }, a.engine.now()), a.engine.now());
  decisions.decide(a.dir, vCard.id, "A", { by: "alice" });
  await a.askStep(a.engine, a.snap);
  assert.equal(implementers.readBinding(filesState(a.dir), 12).wait.signal, "main-green");
  assert.equal(askEvents(a.dir, vCard.id), 0, "no wake beside the wait");
  assert.deepEqual(a.gh.wrote.states, [[12, "PendingReview"]]);
  assert.equal(runs.readRun(a.dir, "v1").wait.decision, vCard.id, "the card's own verifier waits too");
  await a.askStep(a.engine, a.snap);
  assert.equal(implementers.readBinding(filesState(a.dir), 12).history.filter((h) => h.what === "wait" && h.decision === vCard.id).length, 1);
  // An implementer card, a linked verifier: the verifier run gets the wait, so it does not start beside the waiting implementer.
  const b = await sameAsFixture(t);
  const iCard = b.implementer({ options: SUB });
  runs.createRun(b.dir, runs.newRun({ run: "v1", role: "verifier", issue: 12, pr: 55 }, b.engine.now()), b.engine.now());
  b.verifier({ sameAs: iCard.id });
  decisions.decide(b.dir, iCard.id, "A", { by: "alice" });
  await b.askStep(b.engine, b.snap);
  assert.equal(implementers.readBinding(filesState(b.dir), 12).wait.signal, "main-green");
  assert.equal(runs.readRun(b.dir, "v1").wait.decision, iCard.id);
  assert.deepEqual(queued(b.dir), []);
});

test("sameAs: an answered card is no settle until askStep carried it out, so no verifier starts beside the implementer (#2405)", async (t) => {
  const { dir, engine, implementer, verifier, askStep, snap } = await sameAsFixture(t);
  const first = implementer();
  verifier({ sameAs: first.id });
  decisions.decide(dir, first.id, "A", { by: "alice" });
  assert.equal(decisions.askSettledOf(dir)("v1"), false, "answered, not yet carried out");
  assert.equal(decisions.askSettledOf(dir)("i1"), false);
  await askStep(engine, snap);
  assert.equal(decisions.askSettledOf(dir)("v1"), true);
  assert.equal(decisions.askSettledOf(dir)("i1"), true);
});

test("sameAs: the report envelope and the briefs carry it (#2405 AC-1, AC-7)", async () => {
  const { validateReport, completeReport } = await import("../workflow/lib/report.mjs");
  const { openWorkerAsks, sameAsLines } = await import("../workflow/lib/engine/launcher.mjs");
  const base = { v: 1, role: "verifier", issue: 12, pr: 55, status: "needs-user", next: "maintainer", needs: "Which?", summary: "x", head: HEAD };
  assert.deepEqual(validateReport({ ...base, sameAs: "d-12" }), []);
  assert.deepEqual(validateReport(base), []);
  assert.match(validateReport({ ...base, sameAs: "12" }).join(), /sameAs is the id/);
  assert.match(validateReport({ ...base, status: "pass", needs: null, sameAs: "d-1" }).join(), /sameAs is only on a needs-user/);
  assert.match(validateReport({ ...base, role: "planner", pr: null, head: undefined, sameAs: "d-1" }).join(), /sameAs is only on a needs-user/);
  assert.equal("sameAs" in completeReport({ ...base, sameAs: null }), false);
  const all = [
    { id: "d-3", kind: "ask", status: "open", ref: { issue: 12, pr: 55 }, question: "Which  machine?", context: { role: "implementer", head: HEAD } },
    { id: "d-4", kind: "ask", status: "open", ref: { issue: 12 }, question: "plan?", context: { role: "planner" } },
    { id: "d-5", kind: "ask", status: "open", ref: { issue: 99, pr: 77 }, question: "other", context: { role: "verifier" } },
    { id: "d-6", kind: "ask", status: "answered", ref: { issue: 12, pr: 55 }, question: "done", context: { role: "verifier" } },
  ];
  const asks = openWorkerAsks(all, { role: "verifier", issue: 12, pr: 55 });
  assert.deepEqual(asks.map((a) => a.id), ["d-3"]);
  const text = sameAsLines(asks).join("\n");
  assert.match(text, /d-3 \(the implementer asked on head aaaaaaa.*\): Which machine\?/);
  assert.match(text, /set `sameAs` to its id/);
  assert.deepEqual(sameAsLines([]), []);
});

test("duplicate ask card: deduplicates, ignores unrelated comments, dismisses on close, waives on reply, and runs block/close/drop (#2564 AC-3, AC-6)", async (t) => {
  const { DUPLICATE_ROLE, duplicateKey, isDuplicateCard, isDuplicateWaived, openDuplicateAsk } = await import("../workflow/lib/engine/duplicate-work.mjs");
  const { askStep, dismissAsks } = await import("../workflow/lib/engine/asks.mjs");
  const { readWorks } = await import("../workflow/lib/engine/work.mjs");
  const { readDrops } = await import("../workflow/lib/engine/drop.mjs");

  const posted = [];
  const gh = {
    issueItems: () => [],
    comment: (where, body) => posted.push({ where, body }),
    json: () => ({ state: "open", labels: [] }),
    setState: () => {},
  };

  // 1. Open, deduplicate across open and answered, retain on unrelated comment, waive on reply.
  {
    const { dir, engine } = setup(t, { issues: [{ ...issue(40, ["Ready"]), title: "Fix cache bug" }] });
    engine.mergeGh = gh;
    const match = { kind: "issue", number: 10, id: "issue-10", title: "Fix cache bug", source: "github" };
    const first = openDuplicateAsk(engine, { number: 40, title: "Fix cache bug" }, match, engine.now());
    assert.equal(first.created, true);
    assert.equal(first.decision.key, duplicateKey(40, match));
    assert.equal(first.decision.target, "issue-40");
    assert.equal(first.decision.maintainerOnly, true);
    assert.equal(isDuplicateCard(first.decision), true);
    assert.equal(first.decision.context.role, DUPLICATE_ROLE);
    assert.deepEqual(first.decision.options.map((o) => o.id), ["reply", "block", "close", "drop"]);

    // Deduplicates while open.
    const second = openDuplicateAsk(engine, { number: 40, title: "Fix cache bug" }, match, engine.now() + 1000);
    assert.equal(second.created, false);
    assert.equal(second.decision.id, first.decision.id);

    // Unrelated maintainer comment does NOT dismiss a duplicate card.
    const laterIso = new Date(engine.now() + 5_000).toISOString();
    const dismissed = dismissAsks(engine, { issues: [{ ...issue(40, ["Ready"]), items: [{ at: laterIso, body: "Still thinking about this", login: "alice", bot: false }] }], prs: [] }, engine.now() + 6_000);
    assert.equal(dismissed.length, 0);
    assert.equal(decisions.readDecision(dir, first.decision.id).status, "open");

    // Answering reply deduplicates while answered, posts comment, records waiver, and applies.
    decisions.decide(dir, first.decision.id, "reply", { by: "alice", note: "Different scope, proceed" });
    const third = openDuplicateAsk(engine, { number: 40, title: "Fix cache bug" }, match, engine.now() + 7_000);
    assert.equal(third.created, false);

    await askStep(engine, { issues: [issue(40, ["Ready"])], prs: [] });
    const applied = decisions.readDecision(dir, first.decision.id);
    assert.equal(applied.status, "applied");
    assert.ok(applied.answer.steps.includes("waive"));
    assert.equal(isDuplicateWaived(dir, 40, match), true);
    assert.ok(posted.some((p) => p.where === 40 && /<!-- apm:decision -->/.test(p.body)));
  }

  // 2. Closing the issue dismisses the open duplicate card.
  {
    const { dir, engine } = setup(t, { issues: [{ ...issue(41, ["Ready"]), title: "Fix cache bug" }] });
    const match = { kind: "pr", number: 77, id: "pr-77", title: "Fix cache bug", source: "local" };
    const opened = openDuplicateAsk(engine, { number: 41, title: "Fix cache bug" }, match, engine.now());
    const dismissed = dismissAsks(engine, { issues: [], prs: [] }, engine.now() + 1_000);
    assert.equal(dismissed.length, 1);
    assert.equal(decisions.readDecision(dir, opened.decision.id).status, "dismissed");
  }

  // 3. Answering block, close, and drop runs existing handlers.
  for (const [opt, check] of [
    ["block", (dir) => assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue]), [["pause", 42]])],
    ["close", (dir) => assert.deepEqual(readWorks(dir).map((w) => [w.action, w.issue]), [["close", 42]])],
    ["drop", (dir) => assert.deepEqual(readDrops(filesState(dir)).map((x) => x.issue), [42])],
  ]) {
    const { dir, engine } = setup(t, { issues: [{ ...issue(42, ["Ready"]), title: "Fix cache bug" }] });
    engine.mergeGh = gh;
    const match = { kind: "issue", number: 10, id: "issue-10", title: "Fix cache bug", source: "github" };
    const opened = openDuplicateAsk(engine, { number: 42, title: "Fix cache bug" }, match, engine.now());
    decisions.decide(dir, opened.decision.id, opt, { by: "alice", note: `chose ${opt}` });
    await askStep(engine, { issues: [issue(42, ["Ready"])], prs: [] });
    assert.equal(decisions.readDecision(dir, opened.decision.id).answer.applied.what, opt);
    check(dir);
  }
});
