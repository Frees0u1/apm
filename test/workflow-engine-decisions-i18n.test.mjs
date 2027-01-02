// Decision card i18n messages: record validation, engine card catalog parity,
// agent text preservation, panel pass-through, and English GitHub comments and CLI brief.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { renderMessage } from "../shared/i18n/render.mjs";

test("missing item explanations name the action in both languages", () => {
  for (const code of ["tier0", "sandbox", "write", "network", "program", "unmatched"]) {
    const msg = { key: "kit.followUpMissing.why." + code, vars: { id: "fu-1" } };
    assert.match(renderMessage("en", msg, ""), /edit fu-1.*ignore/);
    assert.match(renderMessage("zh-CN", msg, ""), /edit fu-1.*忽略/);
  }
});
import { askStep, openAsk } from "../workflow/lib/engine/asks.mjs";
import { blockedStep } from "../workflow/lib/engine/blocked.mjs";
import { openDuplicateAsk } from "../workflow/lib/engine/duplicate-work.mjs";
import { DECISION_KINDS, decide, describeDecision, openDecisions, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { holdForHandback } from "../workflow/lib/engine/handback.mjs";
import { evaluateHostHealth, noteTransportStartFailure } from "../workflow/lib/engine/host-health.mjs";
import { readBinding, bindAgent, postEvent, setRefusal } from "../workflow/lib/engine/implementers.mjs";
import { mergePr } from "../workflow/lib/engine/merge.mjs";
import { outsideBlockedStep } from "../workflow/lib/engine/outside-blocked.mjs";
import { liveInboxPart, panelState } from "../workflow/lib/engine/panel.mjs";
import { writeUsage, normalizeUsage } from "../workflow/lib/engine/quota.mjs";
import { QUOTA_HANDOFF_AFTER_MS, quotaWaitStep } from "../workflow/lib/engine/quota-waits.mjs";
import { openFollowUpMissingCard } from "../workflow/lib/engine/follow-up-missing.mjs";
import { addFollowUp } from "../workflow/lib/engine/follow-ups.mjs";
import { openRuleGapDecisions } from "../workflow/lib/engine/rule-gaps.mjs";
import { newRun } from "../workflow/lib/engine/runs.mjs";
import { applyStageAnswer, stageAcceptStep } from "../workflow/lib/engine/stage-accept.mjs";
import { handoffDecision, openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { recordStall } from "../workflow/lib/engine/stalls.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { applyVerifierLoopAnswer, verifierFailJob } from "../workflow/lib/engine/verifier-loop.mjs";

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

  // implementer stalled card with repin option when active profile resolves a different model
  {
    const dir = makeDir(t);
    const engine = makeEngine(dir, {
      config: {
        root: dir,
        maintainers: ["alice"],
        branchPrefix: "agent/issue-",
        board: { unblockTo: "Ready" },
        labels: [{ name: "Explore", group: "mode" }],
        dispatch: { provider: "codex", providers: ["codex"], roles: { implementer: ["codex"] } },
        providers: {
          codex: {
            command: ["codex", "exec"],
            tiers: { light: "gpt-6-luna", standard: "gpt-6.2-sol" },
            models: { Explore: "standard", default: "standard" },
            efforts: { standard: "medium", default: "medium" },
          },
        },
      },
    });
    bindAgent(engine.state, 77, {
      agent: { kind: "paseo", agentId: "ag-77" }, provider: "codex", model: "gpt-6-luna", thinking: "low", worktree: dir,
    }, "test", T0);
    recordStall(engine.state, {
      key: "implementer:77", kind: "implementer", issue: 77, provider: "codex", model: "gpt-6-luna",
      reason: "light model failed", at: new Date(T0).toISOString(),
    }, T0);
    const snap = { issues: [{ number: 77, title: "Explore issue", labels: [{ name: "Explore" }] }], prs: [] };
    const ids = openStallDecisions(engine, snap, T0);
    assert.equal(ids.length, 1);
    const d = readDecision(engine.state, ids[0]);
    assert.ok(d.options.some((o) => o.id === "repin" && o.maintainerOnly));
    assertCardMessagesMatch(d, "implementer-repin");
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
  const failReport = (head) => ({
    body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: null, pr: 33, status: "fail", next: "implementer", needs: null, summary: "tests missing", head, run: "r1" })}\n\`\`\``,
    at: "2026-12-06T09:30:00Z", login: "alice", bot: false,
  });
  const failHead = "fedcba0987654321".repeat(2) + "fedcba09";
  const oSnap = {
    issues: [{ number: 21, title: "Linked", labels: [{ name: "PendingReview" }] }, { number: 22, title: "Linked 2", labels: [{ name: "PendingReview" }] }],
    prs: [
      { number: 33, title: "Verifier fail", isDraft: false, headRefName: "feat/z", headRefOid: failHead, baseRefName: "main", body: "", labels: [{ name: "PendingReview" }], mergeable: "MERGEABLE", statusCheckRollup: [], comments: [failReport(failHead)] },
      { number: 34, title: "Verifier fail linked", isDraft: false, headRefName: "feat/w", headRefOid: failHead, baseRefName: "main", body: "Closes #22", closes: [22], labels: [{ name: "PendingReview" }], mergeable: "MERGEABLE", statusCheckRollup: [], comments: [{ ...failReport(failHead), body: failReport(failHead).body.replace('"pr":33', '"pr":34') }] },
      { number: 31, title: "Manual PR", isDraft: false, headRefName: "feat/x", headRefOid: "1234567890abcdef".repeat(2) + "12345678", body: "Closes #21", labels: [{ name: "PendingReview" }], mergeable: "CONFLICTING", statusCheckRollup: [] },
      { number: 32, title: null, isDraft: false, headRefName: "feat/y", headRefOid: "abcdef1234567890".repeat(2) + "abcdef12", body: "", labels: [{ name: "PendingReview" }], mergeable: "MERGEABLE", statusCheckRollup: [{ conclusion: "FAILURE", status: "COMPLETED" }] },
    ],
  };
  const oIds = outsideBlockedStep(oEngine, oSnap, T0);
  assert.equal(oIds.length, 4);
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

// Legacy stored `kind: "quota"` cards (no longer opened by quota.mjs, kept in catalogs for stored decisions).
function openQuotaCards(t) {
  const dir = makeDir(t);
  const engine = makeEngine(dir);
  const makeLegacy = (provider, quota, until) => {
    const { decision } = requestDecision(engine.state, {
      kind: "quota",
      key: `quota:${provider}@${until ?? "no-reset"}`,
      target: `provider-${provider}`,
      ref: null,
      maintainerOnly: true,
      question: `${provider} is at ${quota} of its weekly quota${until ? `, reset ${until}` : ""}. Pause it until the reset?`,
      questionMsg: until
        ? { key: "kit.decision.quota.questionUntil", vars: { provider, quota, until } }
        : { key: "kit.decision.quota.question", vars: { provider, quota } },
      facts: { quota },
      options: [
        {
          id: "pause", label: `Pause ${provider}`, labelMsg: { key: "kit.decision.quota.pause.label", vars: { provider } },
          effect: `${provider} starts no new runs until ${until ?? "you resume it"}; running work finishes`,
          effectMsg: until
            ? { key: "kit.decision.quota.pauseUntil.effect", vars: { provider, until } }
            : { key: "kit.decision.quota.pause.effect", vars: { provider } },
          maintainerOnly: true,
        },
        {
          id: "continue", label: "Keep using it", labelMsg: { key: "kit.decision.quota.continue.label" },
          effect: "nothing changes; asked again only after the weekly reset",
          effectMsg: { key: "kit.decision.quota.continue.effect" },
          maintainerOnly: true,
        },
      ],
      context: { provider, until },
    }, T0);
    return { provider, card: readDecision(engine.state, decision.id) };
  };
  return [
    makeLegacy("claude", "7d 95%", "2026-12-30T00:00:00Z"),
    makeLegacy("codex", "7d 92%", null),
  ];
}

async function openQuotaHandoffCards(t) {
  const dir = makeDir(t);
  const engine = makeEngine(dir);
  const waitAt = T0 - QUOTA_HANDOFF_AFTER_MS - 60_000;
  const since = new Date(waitAt).toISOString();
  const baseRun = newRun({ run: "r-susp-1", role: "planner", provider: "claude", model: "sonnet", issue: 71 }, waitAt);
  engine.state.runs.create({
    ...baseRun,
    state: "suspended",
    suspension: { since, pool: "claude", detail: "session full" },
  });
  bindAgent(engine.state, 72, {
    agent: { kind: "paseo", agentId: "ag-72" }, provider: "claude", model: "sonnet", worktree: dir, pr: 720,
  }, "test", waitAt);
  postEvent(engine.state, 72, { key: "ev:72", kind: "revise", source: "maintainer", text: "Fix it", pr: 720 }, waitAt);
  setRefusal(engine.state, 72, {
    kind: "quota", reasons: ["claude paused"], selfClearing: true, pinWait: "claude",
  }, waitAt);
  const snap = {
    issues: [
      { number: 71, title: "Plan something" },
      { number: 72, title: "Implement something" },
    ],
    prs: [],
  };
  await quotaWaitStep(engine, snap, T0);
  writeUsage(engine.state, normalizeUsage({ providers: [{
    providerId: "claude", status: "available", fetchedAt: new Date(T0).toISOString(),
    windows: [{ id: "session", label: "Session", usedPct: 10 }],
  }] }, T0));
  const res = await quotaWaitStep(engine, snap, T0);
  const ids = res.filter((x) => x.opened).map((x) => x.opened);
  const cards = ids.map((id) => readDecision(engine.state, id));
  for (const card of cards) {
    assert.ok(card.options.some((o) => o.id === "fresh"));
    decide(engine.state, card.id, "fresh", { by: "alice", maintainers: ["alice"], now: T0 });
  }
  await quotaWaitStep(engine, snap, T0);
  assert.equal(engine.state.runs.get("r-susp-1").state, "cancelled");
  assert.ok(readBinding(engine.state, 72).freshSession);
  return cards;
}

async function openMergeRefusedCard(t) {
  const dir = makeDir(t);
  const posted = [];
  const gh = {
    gh: (...args) => {
      if (args[0] === "pr" && args[1] === "merge") {
        throw Object.assign(new Error("GraphQL: Pull request is not mergeable"), { stderr: "GraphQL: Pull request is not mergeable" });
      }
      return "";
    },
    json: () => ({ merged: false }),
    setState: () => {},
    comment: (where, body) => posted.push({ where, body }),
    issueItems: () => [],
  };
  const engine = makeEngine(dir, { mergeGh: gh });
  await mergePr(engine, {
    number: 91, headRefName: "feat/outside", headRefOid: "a".repeat(40), baseRefName: "main", isCrossRepository: false,
  }, { gh });
  const cards = openDecisions(engine.state).filter((d) => d.kind === "ask" && d.context?.role === "merge");
  return { engine, gh, posted, card: cards[0] };
}

function openRuleGapCard(t) {
  const dir = makeDir(t);
  const engine = makeEngine(dir, {
    config: {
      root: dir,
      maintainers: ["alice"],
      branchPrefix: "agent/issue-",
      permissions: { repeatedDenials: { threshold: 2, window: "24h" } },
    },
  });
  engine.state.events.append({ kind: "permission", decision: "deny", role: "implementer", subject: "git fetch", rule: "needs:allow", request: "req-1" }, T0 - 2000);
  engine.state.events.append({ kind: "permission", decision: "deny", role: "implementer", subject: "git fetch", rule: "needs:allow", request: "req-2" }, T0 - 1000);
  const ids = openRuleGapDecisions(engine, T0);
  return ids.map((id) => readDecision(engine.state, id));
}

function openFollowUpMissingFixture(t, source = "broker") {
  const dir = makeDir(t);
  const engine = makeEngine(dir, { config: { root: dir, maintainers: ["alice"], branchPrefix: "agent/issue-" } });
  const f = addFollowUp(engine.state, { title: "T", question: "Q" }, { by: "alice", now: T0 });
  const id = openFollowUpMissingCard(engine, f.id, { run: "r1", missing: [{ what: "head", reason: "no rule", provider: "claude", source }], denials: [] }, T0);
  return readDecision(engine.state, id);
}

async function openStageAcceptCards(t) {
  const dir = makeDir(t);
  const posted = [];
  const gh = {
    json: (cmd, url, _flag, query) => {
      if (cmd === "api" && url === "graphql") {
        if (String(query).includes("issue(number: 101)")) {
          return {
            data: {
              repository: {
                issue: {
                  timelineItems: {
                    nodes: [{
                      source: {
                        __typename: "PullRequest", number: 201, title: "Stage 1 PR", body: "Refs #101",
                        state: "MERGED", merged: true, mergedAt: "2026-12-25T10:00:00Z", repository: { nameWithOwner: "o/r" },
                      },
                    }],
                  },
                },
              },
            },
          };
        }
        if (String(query).includes("issue(number: 102)")) {
          return {
            data: {
              repository: {
                issue: {
                  timelineItems: {
                    nodes: [{
                      source: {
                        __typename: "PullRequest", number: 202, title: "", body: "Part of #102",
                        state: "MERGED", merged: true, mergedAt: "2026-12-25T10:00:00Z", repository: { nameWithOwner: "o/r" },
                      },
                    }],
                  },
                },
              },
            },
          };
        }
      }
      if (cmd === "api" && String(url).includes("/issues/101")) {
        return { state: "open", labels: [{ name: "PendingReview" }] };
      }
      return [];
    },
    issueItems: () => [],
    comment: (where, body) => posted.push({ where, body }),
    setState: () => {},
  };
  const engine = makeEngine(dir, { repo: "o/r", mergeGh: gh });
  const snap = {
    issues: [
      { number: 101, title: "Multi-stage feature", labels: [{ name: "PendingReview" }] },
      { number: 102, title: "", labels: [{ name: "PendingReview" }] },
    ],
    prs: [],
  };
  await stageAcceptStep(engine, snap, { now: T0 });
  const ids = await stageAcceptStep(engine, snap, { now: T0 + 1000 });
  return { engine, gh, snap, posted, cards: ids.map((id) => readDecision(engine.state, id)) };
}

function openVerifierLoopCards(t) {
  const dir = makeDir(t);
  const engine = makeEngine(dir);
  const makeFail = (run, issue, pr, head, summary, text, ms) => {
    const rec = newRun({ run, role: "verifier", issue, pr }, ms);
    const full = {
      ...rec,
      state: "reported",
      times: { ...rec.times, reported: new Date(ms).toISOString(), updated: new Date(ms).toISOString() },
      result: { status: "fail", head, summary, pr, issue },
      delivery: { text },
    };
    engine.state.runs.create(full);
    return full;
  };
  makeFail("v-1", 111, 211, "1".repeat(40), "Missing test", "First fail", T0 - 7_200_000);
  makeFail("v-2", 111, 211, "2".repeat(40), "Still broken", "Second fail", T0 - 3_600_000);
  const run3 = makeFail("v-3", 111, 211, "3".repeat(40), "Verifier finding", "Blocking: keep this exact agent finding text untranslated.\n```apm-report\n{}\n```", T0 - 1_000);
  const jobWithFindings = verifierFailJob(engine, run3, run3.result, T0);
  assert.equal(jobWithFindings, null);
  const withFindings = openDecisions(engine.state).find((d) => d.context?.role === "verifier-loop" && d.ref?.pr === 211);

  // Second PR without findings and with null head / empty summary edge case.
  makeFail("v-4", 112, 212, "4".repeat(40), "", "", T0 - 7_200_000);
  makeFail("v-5", 112, 212, "5".repeat(40), "Lint failed", "", T0 - 3_600_000);
  const run6 = makeFail("v-6", 112, 212, null, "", "", T0 - 1_000);
  const jobNoFindings = verifierFailJob(engine, run6, run6.result, T0);
  assert.equal(jobNoFindings, null);
  const withoutFindings = openDecisions(engine.state).find((d) => d.context?.role === "verifier-loop" && d.ref?.pr === 212);

  return { engine, withFindings, withoutFindings };
}

function openHostFaultCard(t) {
  const dir = makeDir(t);
  const engine = makeEngine(dir);
  for (let i = 1; i <= 3; i++) {
    noteTransportStartFailure(engine, { run: `hf-${i}`, state: "failed", startFailedOn: "transport" }, T0 - (4 - i) * 1000);
  }
  const ids = evaluateHostHealth(engine, T0);
  assert.equal(ids.length, 1);
  return readDecision(engine.state, ids[0]);
}

test("AC-1 (#1974): quota, quota-waits, merge, rule-gaps, stage-accept, verifier-loop, and host-health match en catalog across branches", async (t) => {
  // quota.mjs (with and without until)
  const quotaCards = openQuotaCards(t);
  assert.equal(quotaCards.length, 2);
  const qWithUntil = quotaCards.find((x) => x.provider === "claude").card;
  const qNoUntil = quotaCards.find((x) => x.provider === "codex").card;
  assert.equal(qWithUntil.questionMsg.key, "kit.decision.quota.questionUntil");
  assert.equal(qNoUntil.questionMsg.key, "kit.decision.quota.question");
  assertCardMessagesMatch(qWithUntil, "quota-with-until");
  assertCardMessagesMatch(qNoUntil, "quota-no-until");

  // quota-waits.mjs (openDue + openDueBindings; snapshot titles carry no titleMsg)
  const qwCards = await openQuotaHandoffCards(t);
  assert.equal(qwCards.length, 2);
  for (const d of qwCards) {
    assert.equal("titleMsg" in d, false, "quota-handoff snapshot title must have no titleMsg");
    assertCardMessagesMatch(d, `quota-handoff-${d.target}`);
  }
  assert.ok(qwCards.some((d) => d.questionMsg.key === "kit.decision.quotaHandoff.run.question"));
  assert.ok(qwCards.some((d) => d.questionMsg.key === "kit.decision.quotaHandoff.binding.question"));

  // merge.mjs (outside-APM merge refusal)
  const { card: mergeCard } = await openMergeRefusedCard(t);
  assert.ok(mergeCard);
  assertCardMessagesMatch(mergeCard, "merge-refused");

  // rule-gaps.mjs (title is data-only, no titleMsg)
  const rgCards = openRuleGapCard(t);
  assert.equal(rgCards.length, 1);
  assert.equal("titleMsg" in rgCards[0], false, "rule-gap data title must have no titleMsg");
  assertCardMessagesMatch(rgCards[0], "rule-gap");
  const once = makeEngine(makeDir(t), { config: { permissions: { repeatedAllows: { threshold: 1 } } } });
  once.state.events.append({ kind: "permission.answer", answer: "once", role: "implementer", subject: "uv run pytest", rule: "needs:command/uv", tier: 3 }, T0 - 1000);
  const [id] = openRuleGapDecisions(once, T0);
  assertCardMessagesMatch(readDecision(once.state, id), "rule-gap once");

  // stage-accept.mjs (with titles and without titles; issue title carries no titleMsg)
  const { cards: saCards } = await openStageAcceptCards(t);
  assert.equal(saCards.length, 2);
  for (const d of saCards) {
    assert.equal("titleMsg" in d, false, "stage-accept issue title must have no titleMsg");
    assertCardMessagesMatch(d, `stage-accept-${d.ref.issue}`);
  }

  // verifier-loop.mjs (with findings + without findings/null head; findings text stays untranslated in zh-CN)
  const { withFindings, withoutFindings } = openVerifierLoopCards(t);
  assert.ok(withFindings);
  assert.ok(withoutFindings);
  assert.equal(withFindings.questionMsg.key, "kit.decision.verifierLoop.questionFindings");
  assert.equal(withoutFindings.questionMsg.key, "kit.decision.verifierLoop.question");
  assertCardMessagesMatch(withFindings, "verifier-loop-findings");
  assertCardMessagesMatch(withoutFindings, "verifier-loop-no-findings");
  const zhFindings = renderMessage("zh-CN", withFindings.questionMsg, "__MISSING__");
  assert.match(zhFindings, /Blocking: keep this exact agent finding text untranslated\./);

  // host-health.mjs (fixed English title carries titleMsg)
  const hfCard = openHostFaultCard(t);
  assertEnMatches(hfCard.titleMsg, hfCard.title, "host-fault.title");
  assertCardMessagesMatch(hfCard, "host-fault");
});

test("AC-2 (#1974): exhaustive guard covers every DECISION_KINDS entry, every fixed-engine ask opener, and every requestDecision( site", async (t) => {
  // 1. Open one card for every decision kind and every fixed-engine ask opener.
  const fixedEngineCards = [];

  // implementer-handoff & stalled
  {
    const dir = makeDir(t);
    const engine = makeEngine(dir);
    recordStall(engine.state, { key: "orp:1", kind: "orphan", issue: 1, reason: "working without agent", at: new Date(T0).toISOString() }, T0);
    const [stallId] = openStallDecisions(engine, null, T0);
    fixedEngineCards.push({ source: "stalled.mjs", card: readDecision(engine.state, stallId) });
    fixedEngineCards.push({
      source: "stalled.mjs(handoff)",
      card: handoffDecision(engine, { key: "imp:2", kind: "implementer", issue: 2, provider: "claude", model: "sonnet", reason: "removed", at: new Date(T0).toISOString() }, T0),
    });
  }
  // ask: blocked.mjs
  {
    const dir = makeDir(t);
    const engine = makeEngine(dir);
    const snap = { at: new Date(T0).toISOString(), issues: [{ number: 3, title: "X", labels: [{ name: "Blocked" }], items: [], complete: true }], prs: [] };
    blockedStep(engine, snap, T0);
    const [id] = blockedStep(engine, snap, T0 + 1000);
    fixedEngineCards.push({ source: "blocked.mjs", card: readDecision(engine.state, id) });
  }
  // ask: outside-blocked.mjs
  {
    const dir = makeDir(t);
    const engine = makeEngine(dir);
    const snap = {
      issues: [],
      prs: [{ number: 4, title: "Out", isDraft: false, headRefName: "feat/out", headRefOid: "a".repeat(40), body: "", labels: [{ name: "PendingReview" }], mergeable: "CONFLICTING", statusCheckRollup: [] }],
    };
    const [id] = outsideBlockedStep(engine, snap, T0);
    fixedEngineCards.push({ source: "outside-blocked.mjs", card: readDecision(engine.state, id) });
  }
  // ask: handback.mjs
  {
    const dir = makeDir(t);
    const engine = makeEngine(dir, { launcher: { backend: "mem" }, git: () => "", backends: { mem: { kind: "mem", list: async () => [] } } });
    const card = await holdForHandback(engine, { issue: 5, pr: null }, null, [{ key: "ev:1", kind: "implement", source: "maintainer", text: "Go" }], T0);
    fixedEngineCards.push({ source: "handback.mjs", card });
  }
  // ask: merge.mjs, stage-accept.mjs, verifier-loop.mjs; quota, quota-handoff, rule-gap, host-fault
  fixedEngineCards.push({ source: "merge.mjs", card: (await openMergeRefusedCard(t)).card });
  fixedEngineCards.push({ source: "stage-accept.mjs", card: (await openStageAcceptCards(t)).cards[0] });
  fixedEngineCards.push({ source: "verifier-loop.mjs", card: openVerifierLoopCards(t).withFindings });
  fixedEngineCards.push({ source: "quota.mjs", card: openQuotaCards(t)[0].card });
  for (const card of await openQuotaHandoffCards(t)) fixedEngineCards.push({ source: "quota-waits.mjs", card });
  fixedEngineCards.push({ source: "rule-gaps.mjs", card: openRuleGapCard(t)[0] });
  fixedEngineCards.push({ source: "host-health.mjs", card: openHostFaultCard(t) });
  fixedEngineCards.push({ source: "follow-up-missing.mjs", card: openFollowUpMissingFixture(t) });
  fixedEngineCards.push({ source: "follow-up-missing.mjs (neutral title)", card: openFollowUpMissingFixture(t, "other") });
  // ask: duplicate-work.mjs (completed issue and merged PR variants)
  {
    const dir = makeDir(t);
    const engine = makeEngine(dir);
    const issueCard = openDuplicateAsk(engine, { number: 201, title: "Fix cache" }, { kind: "issue", number: 10, id: "issue-10", title: "Fix cache", source: "github" }, T0).decision;
    const prCard = openDuplicateAsk(engine, { number: 202, title: "Add widget" }, { kind: "pr", number: 20, id: "pr-20", title: "Add widget", source: "local" }, T0).decision;
    fixedEngineCards.push({ source: "duplicate-work.mjs (issue)", card: issueCard });
    fixedEngineCards.push({ source: "duplicate-work.mjs (pr)", card: prCard });
  }

  // Every kind in DECISION_KINDS must be exercised.
  const seenKinds = new Set(fixedEngineCards.map((x) => x.card.kind));
  for (const kind of DECISION_KINDS) {
    assert.ok(seenKinds.has(kind), `DECISION_KINDS entry "${kind}" is not covered by the exhaustive guard test`);
  }

  // Every fixed engine card must carry questionMsg, and every option must carry labelMsg and effectMsg.
  for (const { source, card } of fixedEngineCards) {
    assert.ok(card.questionMsg, `${source} (${card.kind}) is missing questionMsg`);
    assertCardMessagesMatch(card, `${source}(${card.kind})`);
  }

  // 2. Scan workflow/lib/engine/*.mjs so no new requestDecision( caller omits questionMsg outside the agent-report allowlist.
  const engineDir = new URL("../workflow/lib/engine/", import.meta.url);
  const AGENT_REPORT_ALLOWLIST = new Set(["asks.mjs"]);
  const files = readdirSync(engineDir).filter((f) => f.endsWith(".mjs")).sort();
  let totalCalls = 0;
  for (const file of files) {
    if (file === "decisions.mjs") continue;
    const src = readFileSync(new URL(file, engineDir), "utf8");
    const matches = [...src.matchAll(/\brequestDecision\s*\(/g)];
    if (!matches.length) continue;
    totalCalls += matches.length;
    if (AGENT_REPORT_ALLOWLIST.has(file)) continue;
    for (const m of matches) {
      const start = m.index;
      // Find the balanced closing parenthesis of this requestDecision(...) call.
      let depth = 0;
      let end = start;
      for (let i = src.indexOf("(", start); i < src.length; i++) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")") {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      const callText = src.slice(start, end);
      assert.match(callText, /\bquestionMsg\b/, `workflow/lib/engine/${file}: requestDecision( call must set questionMsg`);
    }
  }
  assert.ok(totalCalls >= 14, `expected at least 14 requestDecision( call sites in workflow/lib/engine/*.mjs, found ${totalCalls}`);
});

test("AC-4 (#1974): GitHub decision comments (stage-accept, verifier-loop, merge) and describeDecision CLI output stay English", async (t) => {
  // stage-accept.mjs GitHub comment + describeDecision
  {
    const { engine, gh, snap, posted, cards } = await openStageAcceptCards(t);
    const d = cards[0];
    const brief = describeDecision(d);
    assert.match(brief, /Accept, start the next stage/);
    assert.match(brief, /moves #101 to Ready; a planner plans the next stage/);
    assert.doesNotMatch(brief, /接受|等待|关闭/);

    decide(engine.state, d.id, "wait", { by: "alice", maintainers: ["alice"], now: T0 + 2000 });
    const answered = readDecision(engine.state, d.id);
    const opt = answered.options.find((o) => o.id === "wait");
    await applyStageAnswer(engine, snap, gh, answered, opt, T0 + 2000);
    assert.equal(posted.length, 1);
    assert.match(posted[0].body, /<!-- apm:decision -->/);
    assert.match(posted[0].body, /Keep waiting — nothing changes; APM asks again in 7 days if #101 still waits\./);
    assert.doesNotMatch(posted[0].body, /继续等待|不做更改/);
  }

  // verifier-loop.mjs GitHub comment + describeDecision
  {
    const { engine, withFindings: d } = openVerifierLoopCards(t);
    const brief = describeDecision(d);
    assert.match(brief, /Rework/);
    assert.match(brief, /Approve anyway/);
    assert.doesNotMatch(brief, /返工|仍然批准|暂挂/);

    const posted = [];
    const gh = {
      issueItems: () => [],
      comment: (where, body) => posted.push({ where, body }),
    };
    decide(engine.state, d.id, "approve", { by: "alice", maintainers: ["alice"], now: T0 + 2000 });
    const answered = readDecision(engine.state, d.id);
    const opt = answered.options.find((o) => o.id === "approve");
    await applyVerifierLoopAnswer(engine, gh, answered, opt, T0 + 2000);
    assert.equal(posted.length, 1);
    assert.match(posted[0].body, /<!-- apm:decision -->/);
    assert.match(posted[0].body, /Approve anyway\. The verifier failed head/);
    assert.doesNotMatch(posted[0].body, /仍然批准|覆盖/);
  }

  // merge.mjs GitHub comment (via askStep) + describeDecision
  {
    const { engine, posted, card: d } = await openMergeRefusedCard(t);
    const brief = describeDecision(d);
    assert.match(brief, /GitHub refused the merge of PR #91/);
    assert.match(brief, /Close the PR/);
    assert.doesNotMatch(brief, /拒绝合并|关闭该 PR/);

    const beforeCount = posted.length;
    decide(engine.state, d.id, "retry", { by: "alice", maintainers: ["alice"], now: T0 + 2000 });
    await askStep(engine, { issues: [], prs: [{ number: 91, labels: [{ name: "Blocked" }] }] });
    assert.ok(posted.length > beforeCount, "expected askStep to post a GitHub decision comment for merge card");
    const last = posted[posted.length - 1];
    assert.match(last.body, /<!-- apm:decision -->/);
    assert.match(last.body, /Retry — the refusal is forgotten and the engine tries the merge again/);
    assert.doesNotMatch(last.body, /重试|清除此次拒绝/);
  }

  // describeDecision stays English for quota, quota-handoff, rule-gap, and host-fault.
  for (const d of [
    openQuotaCards(t)[0].card,
    (await openQuotaHandoffCards(t))[0],
    openRuleGapCard(t)[0],
    openHostFaultCard(t),
  ]) {
    const brief = describeDecision(d);
    assert.doesNotMatch(brief, /每周额度|可用额度|权限授权|Paseo 连接/);
  }
});
