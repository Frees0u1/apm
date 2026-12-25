// Decision card i18n messages: record validation, engine card catalog parity,
// agent text preservation, panel pass-through, and English GitHub comments and CLI brief.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { renderMessage } from "../shared/i18n/render.mjs";
import { askStep, openAsk } from "../workflow/lib/engine/asks.mjs";
import { blockedStep } from "../workflow/lib/engine/blocked.mjs";
import { decide, describeDecision, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { holdForHandback } from "../workflow/lib/engine/handback.mjs";
import { bindAgent } from "../workflow/lib/engine/implementers.mjs";
import { outsideBlockedStep } from "../workflow/lib/engine/outside-blocked.mjs";
import { liveInboxPart, panelState } from "../workflow/lib/engine/panel.mjs";
import { handoffDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { recordStall } from "../workflow/lib/engine/stalls.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-25T12:00:00Z");

function makeDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "apm-dec-i18n-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEngine(dir, extra = {}) {
  const state = filesState(dir);
  return {
    dir,
    state,
    dryRun: false,
    now: () => T0,
    config: {
      root: dir,
      maintainers: ["alice"],
      branchPrefix: "agent/issue-",
      board: { unblockTo: "Ready" },
      dispatch: {
        provider: "claude",
        providers: ["claude", "codex"],
        roles: { implementer: ["claude", "codex"] },
      },
      ...extra.config,
    },
    ...extra,
  };
}

function assertEnMatches(msg, english, label) {
  assert.ok(msg && typeof msg.key === "string", `${label}: missing message`);
  assert.equal(renderMessage("en", msg, "__MISSING__"), english, `${label}: en mismatch`);
  const zh = renderMessage("zh-CN", msg, "__MISSING__");
  assert.notEqual(zh, "__MISSING__", `${label}: zh-CN missing`);
}

function assertCardMessagesMatch(d, label, { expectQuestion = true } = {}) {
  if (expectQuestion) assertEnMatches(d.questionMsg, d.question, `${label}.question`);
  for (const o of d.options) {
    assertEnMatches(o.labelMsg, o.label, `${label}.option(${o.id}).label`);
    assertEnMatches(o.effectMsg, o.effect, `${label}.option(${o.id}).effect`);
  }
}

test("AC-1: requestDecision stores optional message fields and throws on malformed messages", (t) => {
  const dir = makeDir(t);
  const st = filesState(dir);
  const base = {
    kind: "stalled",
    key: "stall:test@1",
    ref: { issue: 1, pr: null },
    title: "Fix bug",
    titleMsg: { key: "kit.sample.title" },
    question: "The implementer stopped: timeout.",
    questionMsg: { key: "kit.decision.stalled.question", vars: { who: "The implementer", reason: "timeout" } },
    options: [
      {
        id: "retry", label: "Retry", labelMsg: { key: "kit.decision.option.retry.label" },
        effect: "resumes the current session for #1 to try again",
        effectMsg: { key: "kit.decision.stalled.retryResume.effect", vars: { issue: 1 } },
      },
      { id: "hold", label: "Park it", effect: "pauses #1" },
    ],
  };
  const { decision } = requestDecision(st, base, T0);
  assert.equal(decision.question, base.question);
  assert.deepEqual(decision.questionMsg, base.questionMsg);
  assert.equal(decision.title, "Fix bug");
  assert.deepEqual(decision.titleMsg, base.titleMsg);
  assert.deepEqual(decision.options[0].labelMsg, base.options[0].labelMsg);
  assert.deepEqual(decision.options[0].effectMsg, base.options[0].effectMsg);
  assert.equal("labelMsg" in decision.options[1], false);
  assert.equal("effectMsg" in decision.options[1], false);

  const stored = readDecision(st, decision.id);
  assert.deepEqual(stored.questionMsg, base.questionMsg);
  assert.deepEqual(stored.titleMsg, base.titleMsg);

  // Malformed messages throw.
  const badMessages = [
    "not-an-object",
    123,
    [],
    {},
    { key: "" },
    { key: "   " },
    { key: 42 },
    { key: "kit.a", vars: "bad" },
    { key: "kit.a", vars: null },
    { key: "kit.a", vars: [] },
    { key: "kit.a", vars: { x: true } },
    { key: "kit.a", vars: { x: {} } },
    { key: "kit.a", vars: { x: null } },
    { key: "kit.a", vars: { x: NaN } },
    { key: "kit.a", vars: { x: Infinity } },
  ];
  for (const bad of badMessages) {
    assert.throws(() => requestDecision(st, { ...base, key: "stall:bad-q", questionMsg: bad }, T0), /questionMsg/);
    assert.throws(() => requestDecision(st, { ...base, key: "stall:bad-t", titleMsg: bad }, T0), /titleMsg/);
    assert.throws(() => requestDecision(st, {
      ...base, key: "stall:bad-l",
      options: [{ ...base.options[0], labelMsg: bad }, base.options[1]],
    }, T0), /labelMsg/);
    assert.throws(() => requestDecision(st, {
      ...base, key: "stall:bad-e",
      options: [{ ...base.options[0], effectMsg: bad }, base.options[1]],
    }, T0), /effectMsg/);
  }
});

test("AC-2 & AC-3: asks.mjs sets messages only on engine options; agent question and options stay untouched", (t) => {
  const dir = makeDir(t);
  const engine = makeEngine(dir);

  // Worker ask with agent options.
  const workerCard = openAsk(engine, { run: "r1", ref: { issue: 42 }, delivery: {} }, {
    role: "implementer",
    status: "needs-user",
    needs: "Should we keep the legacy flag?",
    options: [
      { id: "A", label: "Keep flag", does: "keeps the flag for one release", pros: ["no breaking change"], cons: ["extra branch"] },
      { id: "B", label: "Drop flag", does: "removes the flag now" },
    ],
    recommend: "A",
    recommendWhy: "safer for callers",
  }, T0);
  const storedWorkerCard = readDecision(engine.state, workerCard.id);
  assert.equal(storedWorkerCard.question, "Should we keep the legacy flag?");
  assert.equal("questionMsg" in storedWorkerCard, false);
  assert.equal("titleMsg" in storedWorkerCard, false);
  assert.equal(storedWorkerCard.recommendation?.option, "A");
  assert.equal(storedWorkerCard.recommendation?.why, "safer for callers");

  for (const id of ["A", "B"]) {
    const o = workerCard.options.find((x) => x.id === id);
    assert.ok(o);
    assert.equal("labelMsg" in o, false, `agent option ${id} must have no labelMsg`);
    assert.equal("effectMsg" in o, false, `agent option ${id} must have no effectMsg`);
  }
  assert.deepEqual(workerCard.options[0].pros, ["no breaking change"]);
  assert.deepEqual(workerCard.options[0].cons, ["extra branch"]);

  for (const id of ["reply", "block", "close"]) {
    const o = workerCard.options.find((x) => x.id === id);
    assert.ok(o, `missing engine option ${id}`);
    assertEnMatches(o.labelMsg, o.label, `worker ask ${id}.label`);
    assertEnMatches(o.effectMsg, o.effect, `worker ask ${id}.effect`);
  }

  // Worker ask without options (Reply, Block, Close, Give up).
  const noOptsCard = openAsk(engine, { run: "r2", ref: { issue: 43 }, delivery: {} }, {
    role: "planner", status: "needs-user", needs: "Clarify scope?",
  }, T0);
  assert.equal("questionMsg" in noOptsCard, false);
  assertCardMessagesMatch(noOptsCard, "planner ask no-opts", { expectQuestion: false });

  // Verifier ask with and without options.
  const verifierWithOpts = openAsk(engine, { run: "r3", ref: { pr: 99 }, delivery: {} }, {
    role: "verifier", status: "needs-user", needs: "Is this intentional?", pr: 99, head: "a".repeat(40),
    options: [{ id: "A", label: "Yes", does: "accepts the behavior" }],
  }, T0);
  assert.equal("questionMsg" in verifierWithOpts, false);
  assert.equal("labelMsg" in verifierWithOpts.options[0], false);
  assert.equal("effectMsg" in verifierWithOpts.options[0], false);
  const vReply = verifierWithOpts.options.find((x) => x.id === "reply");
  assertEnMatches(vReply.labelMsg, vReply.label, "verifier reply.label");
  assertEnMatches(vReply.effectMsg, vReply.effect, "verifier reply.effect");

  const verifierNoOpts = openAsk(engine, { run: "r4", ref: { pr: 100 }, delivery: {} }, {
    role: "verifier", status: "needs-user", needs: "Please clarify.", pr: 100, head: "b".repeat(40),
  }, T0);
  assert.equal("questionMsg" in verifierNoOpts, false);
  assertCardMessagesMatch(verifierNoOpts, "verifier ask no-opts", { expectQuestion: false });

  // Panel preserves agent text without *Msg and passes engine *Msg through.
  const p = panelState({ config: engine.config, dir, now: T0 });
  const pWorker = p.decisions.find((d) => d.id === workerCard.id);
  assert.equal(pWorker.question, "Should we keep the legacy flag?");
  assert.equal("questionMsg" in pWorker, false);
  assert.equal("labelMsg" in pWorker.options[0], false);
  assert.equal(pWorker.options.find((x) => x.id === "close").labelMsg.key, "kit.decision.option.close.label");
});

test("AC-2: stalled.mjs cards (every retryOption branch, stallOptions, handoffDecision) match en catalog", (t) => {
  const cases = [
    { name: "implementer-notStarted-model", stall: { key: "imp:1", kind: "implementer", issue: 1, notStarted: true, provider: "claude", model: "sonnet", reason: "launch failed" } },
    { name: "implementer-notStarted-nomodel", stall: { key: "imp:2", kind: "implementer", issue: 2, notStarted: true, reason: "launch failed" } },
    { name: "implementer-sessionGone-model", stall: { key: "imp:3", kind: "implementer", issue: 3, pr: 30, sessionGone: true, provider: "claude", model: "sonnet", reason: "session gone" } },
    { name: "implementer-sessionGone-nomodel", stall: { key: "imp:4", kind: "implementer", issue: 4, sessionGone: true, reason: "session gone" } },
    { name: "implementer-resume-fresh-model", bind: true, stall: { key: "imp:5", kind: "implementer", issue: 5, pr: 50, provider: "claude", model: "sonnet", reason: "no report" } },
    { name: "implementer-resume-fresh-nomodel", bind: true, stall: { key: "imp:6", kind: "implementer", issue: 6, reason: "no report" } },
    { name: "reviewer", stall: { key: "rev:7", kind: "reviewer", pr: 70, reason: "missing reviewer" } },
    { name: "merge", stall: { key: "mrg:8", kind: "merge", pr: 80, reason: "merge failed 5 times" } },
    { name: "orphan", stall: { key: "orp:9", kind: "orphan", issue: 9, reason: "working without agent" } },
    { name: "planner-default", stall: { key: "pln:10", kind: "planner", issue: 10, retry: { job: { role: "planner", issue: 10 } }, reason: "planner failed" } },
    { name: "verifier-default", stall: { key: "ver:11", kind: "verifier", pr: 110, retry: { job: { role: "verifier", pr: 110 } }, reason: "verifier lost" } },
  ];

  for (const c of cases) {
    const dir = makeDir(t);
    const engine = makeEngine(dir);
    if (c.bind) {
      bindAgent(engine.state, c.stall.issue, {
        agent: { kind: "paseo", agentId: "ag-1" }, provider: "claude", model: "sonnet", worktree: dir, pr: c.stall.pr ?? null,
      }, "test", T0);
    }
    recordStall(engine.state, { ...c.stall, at: new Date(T0).toISOString() }, T0);
    const ids = openStallDecisions(engine, null, T0);
    assert.equal(ids.length, 1, c.name);
    const d = readDecision(engine.state, ids[0]);
    assertCardMessagesMatch(d, c.name);
  }

  // handoffDecision
  const dir = makeDir(t);
  const engine = makeEngine(dir);
  const h = handoffDecision(engine, {
    key: "imp:99", kind: "implementer", issue: 99, provider: "claude", model: "sonnet",
    reason: "provider removed", at: new Date(T0).toISOString(),
  }, T0);
  assert.equal(h.kind, "implementer-handoff");
  assertCardMessagesMatch(h, "handoffDecision");

  // Panel and liveInboxPart pass questionMsg through.
  const p = panelState({ config: engine.config, dir, now: T0 });
  const live = liveInboxPart({ config: engine.config, dir, now: T0 });
  assert.deepEqual(p.decisions[0].questionMsg, h.questionMsg);
  assert.deepEqual(live.decisions[0].questionMsg, h.questionMsg);
});

test("AC-2: blocked.mjs, outside-blocked.mjs, and handback.mjs set messages matching en catalog", async (t) => {
  // blocked.mjs
  const bDir = makeDir(t);
  const bEngine = makeEngine(bDir);
  const bSnap = {
    at: new Date(T0).toISOString(),
    issues: [{ number: 15, title: "Fix cache", labels: [{ name: "Blocked" }], items: [], complete: true }],
    prs: [],
  };
  blockedStep(bEngine, bSnap, T0); // first tick marks seen
  const bIds = blockedStep(bEngine, bSnap, T0 + 1000);
  assert.equal(bIds.length, 1);
  assertCardMessagesMatch(readDecision(bEngine.state, bIds[0]), "blockedStep");

  // outside-blocked.mjs (conflict + linked issue, and ci-red + unlinked)
  const oDir = makeDir(t);
  const oEngine = makeEngine(oDir);
  const oSnap = {
    issues: [{ number: 21, title: "Linked", labels: [{ name: "PendingReview" }] }],
    prs: [
      { number: 31, title: "Manual PR", isDraft: false, headRefName: "feat/x", headRefOid: "1234567890abcdef".repeat(2) + "12345678", body: "Closes #21", labels: [{ name: "PendingReview" }], mergeable: "CONFLICTING", statusCheckRollup: [] },
      { number: 32, title: null, isDraft: false, headRefName: "feat/y", headRefOid: "abcdef1234567890".repeat(2) + "abcdef12", body: "", labels: [{ name: "PendingReview" }], mergeable: "MERGEABLE", statusCheckRollup: [{ conclusion: "FAILURE", status: "COMPLETED" }] },
    ],
  };
  const oIds = outsideBlockedStep(oEngine, oSnap, T0);
  assert.equal(oIds.length, 2);
  for (const id of oIds) assertCardMessagesMatch(readDecision(oEngine.state, id), `outside-${id}`);

  // handback.mjs (with suggested agents: titled and untitled, and both PR and no-PR)
  const hDir = makeDir(t);
  const wtPath = path.join(hDir, "wt-60");
  mkdirSync(wtPath);
  const hEngine = makeEngine(hDir, {
    launcher: { backend: "mem" },
    git: (_cwd, ...args) => (args[0] === "worktree" ? `worktree ${hDir}\nbranch refs/heads/main\n\nworktree ${wtPath}\nbranch refs/heads/agent/issue-60\n` : ""),
    backends: {
      mem: {
        kind: "mem",
        list: async () => [
          { archived: false, handle: { agentId: "ag-titled", cwd: wtPath }, title: "Work on 60" },
          { archived: false, handle: { agentId: "ag-plain", cwd: wtPath }, title: null },
        ],
      },
    },
  });
  const hCard1 = await holdForHandback(hEngine, { issue: 60, pr: 61 }, { number: 61 }, [
    { key: "ev:1", kind: "revise", source: "verifier", text: "Fix missing test" },
  ], T0);
  assert.ok(hCard1.options.some((o) => o.id === "agent-ag-titled"), "expected titled suggested agent option");
  assert.ok(hCard1.options.some((o) => o.id === "agent-ag-plain"), "expected untitled suggested agent option");
  assertCardMessagesMatch(hCard1, "handback-pr");

  const hCard2 = await holdForHandback(hEngine, { issue: 62, pr: null }, null, [
    { key: "ev:2", kind: "implement", source: "maintainer", text: "Start work" },
  ], T0);
  assertCardMessagesMatch(hCard2, "handback-issue");
});

test("AC-5: describeDecision CLI line and GitHub decision comments stay English", async (t) => {
  const dir = makeDir(t);
  const posted = [];
  const gh = {
    issueItems: () => [],
    comment: (where, body) => posted.push({ where, body }),
    json: () => ({ state: "open", labels: [] }),
    setState: () => {},
  };
  const engine = makeEngine(dir, { mergeGh: gh });

  const d = openAsk(engine, { run: "r5", ref: { issue: 88 }, delivery: {} }, {
    role: "implementer", status: "needs-user", needs: "Pick one?",
  }, T0);
  const brief = describeDecision(d);
  assert.match(brief, /reply \(Reply\): your answer \(the note\) is posted on the issue and the worker goes on with it/);
  assert.match(brief, /Block \(park\)/);
  assert.match(brief, /Close issue as not planned/);
  assert.doesNotMatch(brief, /回复|阻塞|未计划|放弃/);

  decide(engine.state, d.id, "block", { by: "alice", maintainers: ["alice"], now: T0 + 100 });
  await askStep(engine, { issues: [{ number: 88, labels: [] }], prs: [] });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].where, 88);
  assert.match(posted[0].body, /<!-- apm:decision -->/);
  assert.match(posted[0].body, /Block \(park\) — the issue is parked in Blocked and its runs stop until you resume it\./);
  assert.doesNotMatch(posted[0].body, /阻塞|搁置/);
});
