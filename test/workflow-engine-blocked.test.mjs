// A stalled card shows what failed, and a Blocked issue nobody recorded gets a card of its own (engine/blocked.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { askStep } from "../workflow/lib/engine/asks.mjs";
import { readWorks } from "../workflow/lib/engine/work.mjs";
import { blockedStep, handBlockedStep, unexplainedBlocked } from "../workflow/lib/engine/blocked.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as implementers from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { clearStall, recordStall } from "../workflow/lib/engine/stalls.mjs";
import { requestDrop } from "../workflow/lib/engine/drop.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { planItem } from "./plan-helper.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = parseConfig(template.replace("[octocat]", "[alice]")).config;
const NOW = Date.parse("2026-12-06T10:00:00Z");
const URL = "https://github.com/acme/widgets/issues/12#issuecomment-9";

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-blocked-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wrote = { comments: [], states: [] };
  const mergeGh = {
    issueItems: () => wrote.comments.map(([, body]) => ({ body })),
    json: () => ({ state: "open", labels: [{ name: "Blocked" }] }),
    comment: (n, body) => wrote.comments.push([n, body]),
    setState: (n, _states, label) => wrote.states.push([n, label]),
  };
  return { dir, wrote, engine: { dir, state: filesState(dir), config, now: () => NOW, mergeGh, store: null } };
}
const issue = (labels = ["Blocked"], items = []) => ({ number: 12, title: "Issue 12", body: "", labels: labels.map((name) => ({ name })), items: [planItem(), ...items], complete: true });
const snap = (...args) => ({ issues: [issue(...args)], prs: [] });
const cards = (dir) => decisions.openDecisions(dir).filter((d) => d.key === "blocked:12");

function failedRun(dir, role) {
  const r = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role, run: `${role[0]}1` }, NOW), NOW);
  runs.updateRun(dir, r.run, { state: "recorded", result: { status: "failed", summary: "tests would not start" }, delivery: { evidence: [{ error: "old" }, { error: "quota wall hit" }, { error: null }], published: { commentUrl: URL } } }, NOW);
  return r.run;
}

test("a stalled card for a failed implementer or planner report carries what failed (AC-1)", (t) => {
  for (const role of ["implementer", "planner"]) {
    const { dir, engine } = setup(t);
    const run = failedRun(dir, role);
    if (role === "implementer") {
      implementers.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null, pr: null }, "start", NOW);
      implementers.stallBinding(filesState(dir), 12, `the implementer reported failed (run ${run}): tests would not start`, NOW, { run });
    } else recordStall(filesState(dir), { key: "run:planner:issue-12", kind: "planner", role: "planner", issue: 12, run, reason: "the planner reported failed" }, NOW);
    openStallDecisions(engine, null, NOW);
    const [d] = decisions.openDecisions(dir);
    assert.deepEqual(d.facts.failure, { summary: "tests would not start", error: "quota wall hit", run, report: URL }, role);
    assert.ok(decisions.describeDecision(d).includes(`What failed: report "tests would not start"; last error "quota wall hit"; run ${run} (apm-flow engine run ${run}); report comment ${URL}.`), role);
  }
});

test("a stall whose run is gone has no failure facts, and an older decision file stays valid (AC-1)", (t) => {
  const { dir, engine } = setup(t);
  recordStall(filesState(dir), { key: "run:planner:issue-12", kind: "planner", role: "planner", issue: 12, run: "gone", reason: "lost" }, NOW);
  openStallDecisions(engine, null, NOW);
  const [d] = decisions.openDecisions(dir);
  assert.equal("failure" in d.facts, false);
  assert.ok(!decisions.describeDecision(d).includes("What failed"));
});

test("an unexplained Blocked issue gets exactly one ask card; Unblock moves it to board.unblockTo (AC-2)", async (t) => {
  const { dir, wrote, engine } = setup(t);
  const note = { at: "2026-12-06T09:00:00Z", login: "alice", bot: false, body: "<!-- apm:blocked -->\nWaiting for the vendor's answer.\n" };
  const s = { ...snap(["Blocked"], [note]), at: new Date(NOW - 1000).toISOString() };
  assert.deepEqual(blockedStep(engine, s), [], "seen once: the snapshot may be stale");
  assert.equal(blockedStep(engine, s).length, 1);
  assert.deepEqual(blockedStep(engine, s), []);
  assert.deepEqual(blockedStep(engine, s), []);
  const [d] = cards(dir);
  assert.deepEqual([d.kind, d.target, d.maintainerOnly, d.context.unexplained, d.options.map((o) => o.id)], ["ask", "issue-12", true, true, ["unblock", "reply", "drop"]]);
  assert.match(d.question, /Waiting for the vendor's answer\./);
  assert.equal(d.options[0].label, `Unblock to ${config.board.unblockTo}`);
  decisions.decide(dir, d.id, "unblock", { by: "alice" });
  await askStep(engine, s);
  assert.deepEqual(wrote.states, [[12, config.board.unblockTo]], "lifted although the engine did not set Blocked");
  assert.equal(decisions.readDecision(dir, d.id).status, "applied");
  // The same tick's step still sees the snapshot from before the unblock: no second card.
  assert.deepEqual(blockedStep(engine, s), []);
  assert.equal(cards(dir).length, 0);
  assert.deepEqual(blockedStep(engine, snap(["Ready"])), []);
  assert.equal(decisions.allDecisions(dir).filter((x) => x.key === "blocked:12").length, 1);
});

test("the tick's stall-decisions step opens the unexplained-Blocked card on the second tick, naming the issue's PR", (t) => {
  const { dir, engine } = setup(t);
  const s = { ...snap(), prs: [{ number: 55, headRefName: "agent/issue-12" }] };
  assert.deepEqual(openStallDecisions(engine, s, NOW), []);
  assert.equal(openStallDecisions(engine, s, NOW).length, 1);
  const [d] = cards(dir);
  assert.deepEqual([d.ref, d.context.pr], [{ issue: 12, pr: 55 }, 55]);
  assert.deepEqual(openStallDecisions(engine, s, NOW), []);
});

test("an issue the engine is about to work on is not unexplained: a waiting event or turn, or a queued job (AC-3)", (t) => {
  const { dir } = setup(t);
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null, pr: null }, "start", NOW);
  assert.equal(unexplainedBlocked({ config, issues: snap().issues, prs: [], dir, now: NOW }).length, 1);
  implementers.postEvent(filesState(dir), 12, { key: "reply:12", kind: "implement", source: "maintainer", text: "go" }, NOW);
  assert.equal(unexplainedBlocked({ config, issues: snap().issues, prs: [], dir, now: NOW }).length, 0, "an inbox event");
  implementers.editBinding(filesState(dir), 12, (b) => ({ ...b, inbox: [] }));
  assert.equal(unexplainedBlocked({ config, issues: snap().issues, prs: [], dir, now: NOW }).length, 1);
  enqueueJobs(dir, [{ role: "planner", issue: 12, phase: "plan" }], NOW);
  assert.equal(unexplainedBlocked({ config, issues: snap().issues, prs: [], dir, now: NOW }).length, 0, "a queued job");
});

test("a Blocked a person set on an issue with live work is paused, in the second tick (AC-1, AC-2)", (t) => {
  const { dir, engine } = setup(t);
  const pending = () => readWorks(dir).filter((w) => w.action === "pause" && w.issue === 12).length;
  assert.deepEqual(handBlockedStep(engine, snap()), [], "no live work: nothing to pause");
  assert.deepEqual(handBlockedStep(engine, snap()), []);
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null, pr: null }, "start", NOW);
  implementers.postEvent(filesState(dir), 12, { key: "reply:12", kind: "implement", source: "maintainer", text: "go" }, NOW);
  assert.deepEqual(handBlockedStep(engine, snap()), [], "first tick only notes it");
  assert.equal(pending(), 0);
  assert.deepEqual(handBlockedStep(engine, snap()), [12]);
  assert.equal(pending(), 1);
  // the engine's own marker and a Manual label are not a person's
  for (const s of [snap(["Blocked"], [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\nx" }]), snap(["Blocked", "Manual"])]) {
    handBlockedStep(engine, s);
    assert.deepEqual(handBlockedStep(engine, s), []);
  }
  // an old engine marker answered or followed by a person's blocker comment is stale: a person's Blocked is paused
  const stale = snap(["Blocked"], [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\nx" }, { body: "<!-- apm:decision -->\nUnblock" }]);
  handBlockedStep(engine, stale);
  assert.deepEqual(handBlockedStep(engine, stale), [12]);
  // comments cut off by the snapshot's page limit: cannot tell, no pause
  const cut = { issues: [{ ...issue(), complete: false }], prs: [] };
  handBlockedStep(engine, cut);
  assert.deepEqual(handBlockedStep(engine, cut), []);
  const bare ={ issues: [{ ...issue(), items: undefined }], prs: [] };
  handBlockedStep(engine, bare);
  assert.deepEqual(handBlockedStep(engine, bare), [], "no comments in the snapshot: cannot tell, no pause");
  recordStall(filesState(dir), { key: "run:implementer:issue-12", kind: "implementer", role: "implementer", issue: 12, reason: "x" }, NOW);
  handBlockedStep(engine, snap());
  assert.deepEqual(handBlockedStep(engine, snap()), []);
});

test("a card closed or a drop recorded after the snapshot was read still explains the issue (AC-3)", (t) => {
  const { dir } = setup(t);
  const read = (at) => unexplainedBlocked({ config, issues: snap().issues, prs: [], dir, now: NOW, since: Date.parse(at) });
  const ask = decisions.requestDecision(dir, { kind: "ask", key: "ask:x", ref: { issue: 12 }, question: "Q?", options: [{ id: "a", label: "A", effect: "e" }, { id: "b", label: "B", effect: "e" }] }, NOW).decision;
  decisions.dismissDecisions(dir, (d) => d.id === ask.id, "the maintainer replied on GitHub", NOW);
  assert.equal(read(new Date(NOW - 1000).toISOString()).length, 0, "dismissed after the read");
  assert.equal(read(new Date(NOW + 1000).toISOString()).length, 1, "dismissed before the read: the read is fresh");
  requestDrop(filesState(dir), { issue: 12, pr: null, by: "alice" }, NOW);
  assert.equal(read(new Date(NOW + 1000).toISOString()).length, 0, "a drop waiting to be carried out");
});

test("an answer by a login outside the maintainers lifts nothing (AC-2)", async (t) => {
  const { dir, wrote, engine } = setup(t);
  blockedStep(engine, snap());
  blockedStep(engine, snap());
  const [d] = cards(dir);
  decisions.decide(dir, d.id, "reply", { by: "mallory", note: "go" });
  await askStep(engine, snap());
  assert.deepEqual(wrote.states, []);
  const reopened = decisions.readDecision(dir, d.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.answer, null);
  assert.equal(reopened.voided.reason, "rejected-unauthorized");
  assert.equal(reopened.rejections.length, 1);
});

test("no card for a Blocked issue that is Manual, paused, stalled, running, quota blocked or already explained; an open card is dismissed once it leaves Blocked (AC-3)", (t) => {
  const { dir, engine } = setup(t);
  // Two ticks running: the first only records the sighting.
  const ask = () => (blockedStep(engine, snap()), blockedStep(engine, snap()));
  assert.deepEqual([blockedStep(engine, snap(["Blocked", "Manual"])), blockedStep(engine, snap(["Blocked", "Manual"]))], [[], []], "Manual");
  engine.store = { runtime: () => [{ kind: "hold", paused: true, issue: 12 }] };
  assert.deepEqual(ask(), [], "paused");
  engine.store = null;
  recordStall(filesState(dir), { key: "orphan:12", kind: "orphan", issue: 12, reason: "x" }, NOW);
  assert.deepEqual(ask(), [], "a stall");
  clearStall(filesState(dir), "orphan:12", NOW);
  const live = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 12, role: "implementer", run: "live1" }, NOW), NOW);
  assert.deepEqual(ask(), [], "a live run");
  const at = new Date(NOW).toISOString();
  runs.updateRun(dir, live.run, { state: "recorded", result: { status: "failed", summary: "quota" }, quotaReconciledAt: at, times: { published: at }, delivery: { published: { state: "Blocked" } } }, NOW);
  assert.deepEqual(ask(), [], "a failed run that only the quota wall caused");
  runs.updateRun(dir, live.run, { quotaReconciledAt: null, result: { status: "failed", summary: "a real failure" } }, NOW);
  const other = decisions.requestDecision(dir, { kind: "ask", key: "ask:x", ref: { issue: 12 }, question: "Q?", options: [{ id: "a", label: "A", effect: "e" }, { id: "b", label: "B", effect: "e" }] }, NOW).decision;
  assert.deepEqual(ask(), [], "an open decision on the issue");
  decisions.dismissDecisions(dir, (d) => d.id === other.id, "test", NOW);
  assert.equal(ask().length, 1, "now nothing explains it");
  assert.deepEqual(ask(), []);
  assert.equal(cards(dir).length, 1);
  assert.equal(unexplainedBlocked({ config, issues: snap().issues, prs: [], dir, now: NOW }).length, 1);
  blockedStep(engine, snap(["Ready"]));
  assert.equal(cards(dir).length, 0);
  assert.equal(decisions.allDecisions(dir).find((d) => d.key === "blocked:12").status, "dismissed");
});

const VALID = "<!-- apm:blocked -->\n[claude] Waiting.\n\n**Reason**\n\nthe vendor has not answered\n\n**Needed**\n\nA. wait / B. drop\n";
const note = (over = {}) => ({ at: "2026-12-06T09:00:00Z", login: "alice", bot: false, body: VALID, ...over });
const later = (body, login = "bob", bot = false) => ({ at: "2026-12-06T09:30:00Z", login, bot, body });
const unexplained = (dir, i, others = []) => unexplainedBlocked({ config, issues: [i, ...others], prs: [], dir, now: NOW }).filter((x) => x.number === i.number).length;

test("an open dependency explains a Blocked issue; a closed one does not (#1243 AC-1)", (t) => {
  const { dir } = setup(t);
  const open13 = { number: 13, title: "Dep", body: "", labels: [{ name: "Working" }], items: [], complete: true };
  const dep = (extra) => ({ ...issue(), ...extra });
  assert.equal(unexplained(dir, dep({ body: "Depends on #13" }), [open13]), 0, "body line");
  assert.equal(unexplained(dir, dep({ blockedBy: [13] }), [open13]), 0, "native relation");
  assert.equal(unexplained(dir, dep({ body: "Depends on #13" })), 1, "the dependency is not open");
  assert.equal(unexplained(dir, dep({ body: "Depends on #12" })), 1, "itself does not count");
});

test("a trusted, well-formed, current blocker note explains a Blocked issue (#1243 AC-2)", (t) => {
  const { dir } = setup(t);
  assert.equal(unexplained(dir, issue(["Blocked"], [note()])), 0, "a maintainer's note");
  assert.equal(unexplained(dir, issue(["Blocked"], [note({ login: "apm-bot[bot]", bot: true })])), 1, "an App bot is trusted only with identity app");
  const app = { ...config, identity: "app", appSlug: "apm-bot" };
  assert.equal(unexplainedBlocked({ config: app, issues: [issue(["Blocked"], [note({ login: "apm-bot[bot]", bot: true })])], prs: [], dir, now: NOW }).length, 0, "the App bot");
  assert.equal(unexplained(dir, issue(["Blocked"], [note(), later("thanks", "carol")])), 0, "a stranger's comment does not answer it");
  // Without identity app, agents write under the maintainer's login: their text is not a person's reply.
  assert.equal(unexplained(dir, issue(["Blocked"], [note(), later("<!-- apm:report -->\nsome report", "alice")])), 0, "a marked comment under a maintainer login");
  assert.equal(unexplained(dir, issue(["Blocked"], [note(), later("[claude] working on it", "alice")])), 0, "agent-prefixed text under a maintainer login");
});

test("an untrusted, malformed, stale, engine or cut-off note explains nothing (#1243 AC-3)", (t) => {
  const { dir } = setup(t);
  const cases = {
    stranger: issue(["Blocked"], [note({ login: "mallory" })]),
    "no Reason": issue(["Blocked"], [note({ body: "<!-- apm:blocked -->\n**Needed**\n\nx\n" })]),
    "empty Needed": issue(["Blocked"], [note({ body: "<!-- apm:blocked -->\n**Reason**\n\nx\n\n**Needed**\n\n" })]),
    "maintainer reply": issue(["Blocked"], [note(), later("go on", "alice")]),
    decision: issue(["Blocked"], [note(), later("<!-- apm:decision -->\nUnblock")]),
    "phase marker": issue(["Blocked"], [note(), later("<!-- apm:awaiting-approval -->\n[claude] Ready", "apm-bot[bot]", true)]),
    resumed: issue(["Blocked"], [note(), later("<!-- apm:resumed -->\nback")]),
    "later note of another kind": issue(["Blocked"], [note(), later("<!-- apm:blocked -->\nno sections", "carol")]),
    engine: issue(["Blocked"], [note({ body: `${VALID}<!-- apm:engine-blocked -->` })]),
    "cut off": { ...issue(["Blocked"], [note()]), complete: false },
    "no comments": { ...issue(["Blocked"], [note()]), items: undefined },
  };
  for (const [name, i] of Object.entries(cases)) assert.equal(unexplained(dir, i), 1, name);
});

test("evidence appearing dismisses only that card, and a card opens again two ticks after it goes (#1243 AC-4, AC-5)", (t) => {
  const { dir, wrote, engine } = setup(t);
  const other = decisions.requestDecision(dir, { kind: "ask", key: "ask:y", ref: { issue: 99 }, question: "Q?", options: [{ id: "a", label: "A", effect: "e" }, { id: "b", label: "B", effect: "e" }] }, NOW).decision;
  const bare = snap();
  blockedStep(engine, bare);
  assert.equal(blockedStep(engine, bare).length, 1, "genuinely unexplained: exactly one card");
  assert.equal(cards(dir).length, 1);
  const withNote = snap(["Blocked"], [note()]);
  assert.deepEqual(blockedStep(engine, withNote), []);
  assert.equal(cards(dir).length, 0, "dismissed once a valid note stands");
  assert.equal(decisions.readDecision(dir, other.id).status, "open", "other decisions stay");
  assert.deepEqual(blockedStep(engine, bare), [], "evidence removed: seen once");
  assert.equal(blockedStep(engine, bare).length, 1, "a card again after two ticks");
  const withDep = { issues: [{ ...issue(), body: "Depends on #13" }, { number: 13, title: "D", body: "", labels: [{ name: "Working" }], items: [], complete: true }], prs: [] };
  blockedStep(engine, withDep);
  assert.equal(cards(dir).length, 0, "an open dependency dismisses it");
  assert.deepEqual(wrote.states, [], "no label is written");
});

test("a note or dependency does not change what handBlockedStep sees as a person's Blocked (#1243 AC-4)", (t) => {
  const { dir, engine } = setup(t);
  implementers.bindAgent(filesState(dir), 12, { agent: { kind: "paseo", agentId: "a1" }, provider: "claude", model: "sonnet", worktree: null, pr: null }, "start", NOW);
  implementers.postEvent(filesState(dir), 12, { key: "reply:12", kind: "implement", source: "maintainer", text: "go" }, NOW);
  const s = snap(["Blocked"], [note()]);
  handBlockedStep(engine, s);
  assert.deepEqual(handBlockedStep(engine, s), [12]);
});

test("a Blocked split parent (task breakdown) is explained: no card, not listed as unexplained (#837)", (t) => {
  const { engine } = setup(t);
  const parent = { ...issue(), body: "Tracker.\n\n## Children\n\n- [ ] #13 Part <!-- apm:child A -->" };
  const s = { issues: [parent], prs: [] };
  assert.deepEqual([blockedStep(engine, s), blockedStep(engine, s)], [[], []]);
  assert.deepEqual(unexplainedBlocked({ config, issues: s.issues, prs: [], dir: engine.dir, now: NOW }), []);
});
