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
import { tick } from "../workflow/lib/engine/tick.mjs";
import { enqueueJobs } from "../workflow/lib/engine/queue.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { retryStall } from "../workflow/lib/engine/stalled.mjs";
import { handbackHold, holdForHandback, needsHandbackConsent } from "../workflow/lib/engine/handback.mjs";
import { applyHandbackAnswer, isHandbackCard } from "../workflow/lib/engine/handback.mjs";
import { liveSession } from "../workflow/lib/engine/recovery.mjs";
import { readStalls } from "../workflow/lib/engine/stalls.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { planItem } from "./plan-helper.mjs";
import { reportContract } from "../workflow/lib/engine/launcher.mjs";
import { reportSchema } from "../workflow/lib/report.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const config = { ...base, maintainers: ["alice"], dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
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
  assert.deepEqual(d.options.map((o) => o.id), ["new", "manual", "mine"]);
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
  const { dir, mem, engine, snapshot, state, advance } = setup(t, { issues: [issue(12, ["Ready"])] });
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
  const got = await holdForHandback(engine, b, pr(30, 12, H1), b.inbox, T0);
  assert.equal(got.id, d.id);
  assert.equal(decisions.allDecisions(dir).filter(isHandbackCard).length, 1);
});

test("handback: without a snapshot a PR-bound binding with no consent is held, not started", async () => {
  const b = { issue: 12, pr: 30, agent: null, history: [], inbox: [] };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-handback-"));
  const e = { dir, state: filesState(dir) };
  assert.equal(await handbackHold(e, null, { refused: [] }, b, undefined, { events: [] }, T0), true);
  assert.equal(await handbackHold(e, null, { refused: [] }, { ...b, pr: null }, undefined, { events: [] }, T0), false, "no PR: nothing to hold");
  fs.rmSync(dir, { recursive: true, force: true });
});

// The maintainer's own session: the card offers it, the engine checks the agent ID, and binds it as external.
function ownSetup(t, { primary = false } = {}) {
  const s = setup(t, { issues: [issue(12), issue(99)], prs: [pr(30, 12, H1)] });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-own-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wt = path.join(root, "wt12");
  const other = path.join(root, "elsewhere");
  fs.mkdirSync(wt);
  fs.mkdirSync(other);
  const list = primary
    ? `worktree ${root}\nHEAD a\nbranch refs/heads/agent/issue-12\n`
    : `worktree ${root}\nHEAD a\nbranch refs/heads/main\n\nworktree ${wt}\nHEAD b\nbranch refs/heads/agent/issue-12\n`;
  s.engine.config = { ...config, root };
  s.engine.git = () => list;
  post(s.state, "v1", "revise", "verifier", "failed");
  return { ...s, root, wt, other };
}
const own = (mem, extra = {}) => mem.plantAgent({ provider: "claude", model: "opus", ...extra });
const answerMine = async (s, note) => {
  const [d] = cards(s.dir);
  decisions.decide(s.dir, d.id, "mine", { by: "alice", note });
  s.advance(30_000);
  return { d, tick: await tick(s.engine) };
};

test("handback: a valid agent ID in the note binds it as external and the waiting turn goes to it (AC-1)", async (t) => {
  const s = ownSetup(t);
  // The stub prompt plus the real report contract of the job the engine builds.
  const build = s.engine.launcher.build;
  s.engine.launcher.build = (job, d, run) => { const b = build(job, d, run); return { ...b, prompt: [b.prompt, reportContract(job, run.run)].join("\n") }; };
  const agent = own(s.mem, { cwd: s.wt });
  await tick(s.engine);
  const { d, tick: t2 } = await answerMine(s, agent.agentId);
  // APM never sent the external session a first prompt, so its first APM turn carries the full report schema.
  const turn = s.mem.sent.find((m) => m.agentId === agent.agentId && /Continue in this issue's existing workspace/.test(m.text ?? ""));
  assert.ok(turn?.text.includes(JSON.stringify(reportSchema())), "the external session's turn carries the full schema");
  assert.equal(decisions.readDecision(s.dir, d.id).status, "applied");
  const b = impl.readBinding(s.state, 12);
  assert.equal(b.agent.agentId, agent.agentId);
  assert.equal(b.agent.external, true);
  assert.equal(b.agent.launch, null);
  assert.deepEqual([b.provider, b.model], ["claude", "opus"]);
  assert.equal(implementers(s.mem).length, 0, "no new agent");
  assert.ok(t2.started.some((x) => x.job.role === "implementer"));
  assert.ok(s.mem.sent.some((m) => m.agentId === agent.agentId && /revise/.test(m.text)), "the turn went to the session");
});

test("handback: the card suggests the unarchived non-APM agents in the issue's worktree; a suggestion binds it (AC-1, AC-4)", async (t) => {
  const s = ownSetup(t);
  const mine = own(s.mem, { cwd: s.wt });
  own(s.mem, { cwd: s.other });
  own(s.mem, { cwd: s.wt, archived: true });
  own(s.mem, { cwd: s.wt, labels: { "apm.run": "r1" } });
  await tick(s.engine);
  const [d] = cards(s.dir);
  assert.deepEqual(d.options.map((o) => o.id), ["new", "manual", "mine", `agent-${mine.agentId}`]);
  assert.deepEqual(d.context.suggestions.map((x) => x.agentId), [mine.agentId]);
  decisions.decide(s.dir, d.id, `agent-${mine.agentId}`, { by: "alice" });
  s.advance(30_000);
  await tick(s.engine);
  assert.equal(impl.readBinding(s.state, 12).agent.agentId, mine.agentId);
});

test("handback: a failing agent list leaves the card with new, manual and mine (AC-4)", async (t) => {
  const s = ownSetup(t);
  s.mem.list = () => {
    throw new Error("down");
  };
  await tick(s.engine);
  assert.deepEqual(cards(s.dir)[0].options.map((o) => o.id), ["new", "manual", "mine"]);
});

test("handback: each invalid agent binds nothing, reopens the card with the reason, and the panel shows it (AC-2)", async (t) => {
  const s = ownSetup(t);
  const archived = own(s.mem, { cwd: s.wt, archived: true });
  const outside = own(s.mem, { cwd: path.dirname(s.root) });
  const foreign = own(s.mem, { cwd: s.wt, provider: "codex" });
  const apmLabel = own(s.mem, { cwd: s.wt, labels: { "apm.run": "r1" } });
  const apmMeta = own(s.mem, { cwd: s.wt, metadata: { "apm.run": "r1" } });
  const taken = own(s.mem, { cwd: s.wt });
  const supervisor = own(s.mem, { cwd: s.root, labels: { "apm.repo": "acme/widgets", "apm.role": "supervisor" }, metadata: { "apm.role": "supervisor" } });
  const bypass = own(s.mem, { cwd: s.wt, modeId: "bypassPermissions" });
  impl.bindAgent(s.state, 99, { agent: { kind: "memory", agentId: taken.agentId }, provider: "claude", model: null }, "create", T0);
  await tick(s.engine);
  const cases = [
    ["mem-nope", /not found/], [archived.agentId, /archived/], [outside.agentId, /outside this repository/], [foreign.agentId, /does not use for implementers/],
    [apmLabel.agentId, /started by APM/], [apmMeta.agentId, /started by APM/], [taken.agentId, /already the implementer of #99/],
    [supervisor.agentId, /started by APM/], [bypass.agentId, /bypass mode bypassPermissions/],
  ];
  for (const [id, reason] of cases) {
    const { d } = await answerMine(s, id);
    const now = decisions.readDecision(s.dir, d.id);
    assert.equal(now.status, "open", id);
    assert.match(now.voided.reason, reason, id);
    assert.equal(impl.readBinding(s.state, 12).agent?.agentId ?? null, null, "nothing bound");
    const shown = panelState({ config: s.engine.config, dir: s.dir, now: T0 }).decisions.find((x) => x.id === d.id);
    assert.match(shown.question, /\nLast answer refused: /);
    assert.match(shown.question, reason);
    assert.equal(shown.refused, now.voided.reason, "the panel row carries the reason of its own, for the board's card");
  }
});

test("handback: Paseo's provider id maps to the APM id; a provider with create-time options is refused", async (t) => {
  const s = ownSetup(t);
  s.engine.config = { ...s.engine.config, dispatch: { ...s.engine.config.dispatch, roles: { implementer: ["agy", "codex"] } } };
  const agy = own(s.mem, { cwd: s.wt, provider: "antigravity" });
  const codex = own(s.mem, { cwd: s.wt, provider: "codex" });
  await tick(s.engine);
  const refused = await answerMine(s, codex.agentId);
  assert.match(decisions.readDecision(s.dir, refused.d.id).voided.reason, /sandbox of a session it did not create/);
  await answerMine(s, agy.agentId);
  const b = impl.readBinding(s.state, 12);
  assert.equal(b.agent.agentId, agy.agentId);
  assert.equal(b.provider, "agy", "the pin is the APM id");
});

test("handback: a bound external session that moves into a bypass mode gets no turn", async (t) => {
  const s = ownSetup(t);
  const agent = own(s.mem, { cwd: s.wt });
  await tick(s.engine);
  await answerMine(s, agent.agentId);
  s.mem.agents.get(agent.agentId).modeId = "bypassPermissions";
  const live = await liveSession(s.engine, impl.readBinding(s.state, 12), s.mem);
  assert.match(live.why, /bypass mode bypassPermissions/);
  assert.equal(live.agent, undefined);
});

test("handback: a refused answer leaves no decision comment on the issue", async (t) => {
  const s = ownSetup(t);
  await tick(s.engine);
  const [d] = cards(s.dir);
  decisions.decide(s.dir, d.id, "mine", { by: "alice", note: "mem-nope" });
  const posted = [];
  const answered = decisions.readDecision(s.dir, d.id);
  await applyHandbackAnswer(s.engine, { issueItems: () => [], comment: (n, body) => posted.push(body), gh: () => "" }, answered, answered.options.find((o) => o.id === "mine"), T0);
  assert.deepEqual(posted, []);
  assert.equal(decisions.readDecision(s.dir, d.id).status, "open");
});

test("handback: a note the privacy check refuses throws PRIVATE_CONTENT before it binds an agent or posts (askStep then reopens the card) (#1964)", async (t) => {
  const s = ownSetup(t);
  const agent = own(s.mem, { cwd: s.wt });
  await tick(s.engine);
  const [d] = cards(s.dir);
  decisions.decide(s.dir, d.id, "mine", { by: "alice", note: agent.agentId });
  // A note answered before the upgrade: decide() would refuse it now, so it is written to the record as it was.
  const privatePath = ["", "Users", "example", "work", "file"].join("/");
  const answered = decisions.readDecision(s.dir, d.id);
  s.state.decisions.put({ ...answered, answer: { ...answered.answer, note: `${agent.agentId} ${privatePath}` } });
  const posted = [];
  const gh = { issueItems: () => [], comment: (n, body) => posted.push(body), gh: () => "" };
  const now = decisions.readDecision(s.dir, d.id);
  await assert.rejects(applyHandbackAnswer(s.engine, gh, now, now.options.find((o) => o.id === "mine"), T0), (e) => e.code === "PRIVATE_CONTENT");
  assert.deepEqual(posted, []);
  assert.equal(impl.readBinding(s.state, 12)?.agent?.external ?? false, false, "nothing was bound");
});

test("handback: a bound external session in the primary checkout or a foreign folder gets no turn (AC-3)", async (t) => {
  for (const primary of [true, false]) {
    const s = ownSetup(t, { primary });
    // Inside the repository, so the card takes it; but not the issue's linked worktree, so the turn is refused.
    const agent = own(s.mem, { cwd: primary ? s.root : s.other });
    await tick(s.engine);
    await answerMine(s, agent.agentId);
    const b = impl.readBinding(s.state, 12);
    assert.equal(b.agent.agentId, agent.agentId);
    assert.ok(b.stall, `stalled (primary: ${primary})`);
    assert.match(b.stall.reason, primary ? /primary checkout/ : /not the issue's linked worktree/);
    assert.deepEqual(s.mem.sent, [], "no turn was sent");
    assert.equal(readStalls(filesState(s.dir))[0].sessionGone, true, "the stall offers a new session");
  }
});

test("verifier loop (#1092): an open verifier-loop card holds an engine event; a maintainer event and a closed card let the turn start", async (t) => {
  const { dir, mem, engine, state, advance } = setup(t, { issues: [issue(12)], prs: [pr(30, 12, H1)] });
  impl.editBinding(state, 12, (b) => ({ ...b, replaceApproved: true }), T0);
  const { decision } = decisions.requestDecision(dir, {
    kind: "ask", key: "ask:verifier-loop:pr-30@x", target: "pr-30", ref: { issue: 12, pr: 30 }, question: "q",
    options: [{ id: "rework", label: "Rework", effect: "e" }, { id: "hold", label: "Hold", effect: "e" }],
    context: { role: "verifier-loop", issue: 12, pr: 30, head: H1 },
  }, T0);
  post(state, "v1", "revise", "verifier", "failed");
  advance(30_000);
  assert.deepEqual((await tick(engine)).started, [], "the engine event waits for the card");
  assert.equal(implementers(mem).length, 0);
  assert.equal(impl.readBinding(state, 12).inbox.length, 1, "and stays in the inbox");
  post(state, "m1", "revise", "maintainer", "please look");
  advance(30_000);
  assert.ok((await tick(engine)).started.find((s) => s.job.role === "implementer"), "a maintainer's word still starts a turn");
  decisions.dismissDecisions(dir, (d) => d.id === decision.id, "test", T0);
});
