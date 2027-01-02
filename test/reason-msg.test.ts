import assert from "node:assert/strict";
import test from "node:test";
import { classifyForYou } from "../shared/for-you.mjs";
import { renderMessage } from "../shared/i18n/render.mjs";
import { forYouSchema, supervisorCardStatusSchema, supervisorInboxSchema } from "../shared/panel.ts";
import { placePrReview, type PrPlacementInput } from "../shared/review-placement.mjs";
import { keptTermsIn } from "../client/i18n/glossary.ts";

// The engine is plain JavaScript with no declarations: its module comes in as `any`.
const load = async (file: string) => import(file);
const { SUPERVISOR_CHANGES_REQUESTED_REVIEW_NOTE, SUPERVISOR_FAILED_NOTES, SUPERVISOR_QUIET_NOTES, SUPERVISOR_SKIP_NOTE } = await load("../workflow/lib/engine/supervisor-status.mjs");

const H1 = "1111111111111111111111111111111111111111";
const run = (role: string, state = "running") => ({ role, state, ref: { pr: 7 } });
const base: PrPlacementInput = { pr: 7, headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" };
const entry = (stage: string, why: string | null = null) => ({ pr: 7, head: H1, stage, why });
const queue = (stage: string, why: string | null = null) => ({ mergeQueue: { prs: [entry(stage, why)], holds: [] } });
const hold = (stage: string, why: string | null = null) => ({ mergeQueue: { prs: [], holds: [entry(stage, why)] } });

// One input for each return path of placePrReview.
const PATHS: [string, PrPlacementInput][] = [
  ["draft blocked", { ...base, isDraft: true, blocked: true }],
  ["draft design review", { ...base, isDraft: true }],
  ["draft revising", { ...base, isDraft: true, engine: { runs: [run("implementer")] } }],
  ["draft designing", { ...base, isDraft: true, states: [] }],
  ["blocked", { ...base, blocked: true }],
  ["manual conflict", { ...base, manual: true, conflicting: true }],
  ["manual verify failed", { ...base, manual: true, verdict: "fail" }],
  ["manual ci failed", { ...base, manual: true, checks: "fail" }],
  ["manual approved", { ...base, manual: true, approved: true }],
  ["manual held", { ...base, manual: true, approved: true, engine: hold("waiting", "Working label") }],
  ["manual held no why", { ...base, manual: true, approved: true, engine: hold("waiting") }],
  ["manual changes requested", { ...base, manual: true, states: [], changesRequested: true }],
  ["manual awaiting review", { ...base, manual: true }],
  ["reviewing", { ...base, engine: { runs: [run("reviewer")] } }],
  ["agent revising run", { ...base, engine: { runs: [run("implementer")] } }],
  ["agent revising turn", { ...base, engine: { binding: { turn: {} } } as never }],
  ["ci fix queued", { ...base, engine: { queued: [{ pr: 7, role: "implementer", phase: "ci-fix" }] } }],
  ["sync queued", { ...base, engine: { queued: [{ pr: 7, role: "implementer", phase: "sync-main" }] } }],
  ["review queued", { ...base, engine: { queued: [{ pr: 7, role: "reviewer" }] } }],
  ["fix queued", { ...base, engine: { queued: [{ pr: 7, role: "implementer" }] } }],
  ["inbox ci fix", { ...base, engine: { binding: { inbox: [{ kind: "ci-fix" }] } } }],
  ["inbox sync", { ...base, engine: { binding: { inbox: [{ kind: "sync-main" }] } } }],
  ["inbox review fix", { ...base, engine: { binding: { inbox: [{ kind: "review-fix" }] } } }],
  ["inbox fix", { ...base, engine: { binding: { inbox: [{ kind: "other" }] } } }],
  ["review gate", { ...base, engine: { review: { planned: 1, sent: false, slots: [] } } }],
  ["verifier question", { ...base, verdict: "needs-user" }],
  ["ci failed", { ...base, checks: "fail" }],
  ["conflict", { ...base, conflicting: true }],
  ["verify failed", { ...base, verdict: "fail" }],
  ["verifying", { ...base, verdict: "none", engine: { runs: [run("verifier")] } }],
  ["verification queued", { ...base, verdict: "none", engine: { queued: [{ pr: 7, role: "verifier" }] } }],
  ["merging", { ...base, approved: true, engine: queue("merging") }],
  ["syncing", { ...base, approved: true, engine: queue("syncing") }],
  ["syncing ci", { ...base, approved: true, checks: "pending", engine: queue("syncing") }],
  ["next", { ...base, approved: true, engine: queue("next") }],
  ["backing off", { ...base, approved: true, engine: queue("backing-off") }],
  ["queue held why", { ...base, approved: true, engine: queue("held", "a reason") }],
  ["queue held", { ...base, approved: true, engine: queue("held") }],
  ["awaiting approval hold", { ...base, engine: hold("awaiting-approval") }],
  ["stale approval hold", { ...base, engine: hold("stale-approval") }],
  ["approved over hold", { ...base, approved: true, engine: hold("awaiting-approval") }],
  ["hold why", { ...base, engine: hold("waiting", "CI failed") }],
  ["hold no why", { ...base, engine: hold("waiting") }],
  ["approved pending ci", { ...base, approved: true, checks: "pending" }],
  ["approved", { ...base, approved: true }],
  ["pending ci", { ...base, checks: "pending" }],
  ["awaiting verification", { ...base, verdict: "none" }],
  ["changes requested", { ...base, states: [], changesRequested: true, verdict: "pass" }],
  ["agent working", { ...base, states: ["Working"], verdict: "none", checks: "none" } as never],
  ["in progress", { ...base, states: ["DesignReview"] }],
  ["awaiting approval", base],
];

test("every placement path gives a reasonMsg whose English render is the reason", () => {
  for (const [name, input] of PATHS) {
    const placed = placePrReview(input);
    assert.match(placed.reasonMsg.key, /^kit\.forYou\.reason\./, name);
    assert.equal(renderMessage("en", placed.reasonMsg, "MISSING"), placed.reason, name);
  }
});

test("each catalog key renders differently in zh-CN and keeps the glossary terms", () => {
  const keys = new Set(PATHS.map(([, input]) => placePrReview(input).reasonMsg.key));
  for (const code of ["syncing-ci", "held-why", "held-queue", "held", "stale-approval", "design-review"]) keys.add(`kit.forYou.reason.${code}`);
  for (const key of keys) {
    const vars = { why: "a reason" };
    const en = renderMessage("en", { key, vars }, "MISSING");
    const zh = renderMessage("zh-CN", { key, vars }, "MISSING");
    assert.notEqual(en, "MISSING", key);
    assert.notEqual(zh, en, key);
    for (const term of keptTermsIn(en)) assert.ok(keptTermsIn(zh).includes(term), `${key} keeps ${term}`);
  }
});

test("AC-7 (#2404): each supervisor note message is in both catalogs, and its English render is the server fallback text", () => {
  const messages: { key: string; vars?: Record<string, string>; text: string }[] = [
    { key: SUPERVISOR_SKIP_NOTE.key, vars: { reason: "a reason" }, text: SUPERVISOR_SKIP_NOTE.text.replace("{reason}", "a reason") },
    {
      key: SUPERVISOR_CHANGES_REQUESTED_REVIEW_NOTE.key,
      vars: { reviewer: "Frees0u1", head: "d50b92a" },
      text: SUPERVISOR_CHANGES_REQUESTED_REVIEW_NOTE.text.replace("{reviewer}", "Frees0u1").replace("{head}", "d50b92a"),
    },
    ...Object.entries(SUPERVISOR_FAILED_NOTES as Record<string, string>).map(([code, text]) => ({ key: `kit.forYou.supervisor.approveFailed.${code}`, vars: undefined, text })),
  ];
  for (const { key, vars, text } of messages) {
    const en = renderMessage("en", { key, vars }, "MISSING");
    const zh = renderMessage("zh-CN", { key, vars }, "MISSING");
    assert.equal(en, text, key);
    assert.notEqual(zh, "MISSING", key);
    assert.notEqual(zh, en, key);
    for (const term of keptTermsIn(en)) assert.ok(keptTermsIn(zh).includes(term), `${key} keeps ${term}`);
  }
  assert.match(renderMessage("zh-CN", { key: SUPERVISOR_SKIP_NOTE.key, vars: { reason: "原因" } }, "MISSING"), /原因/);
});

test("the supervisor card status schema keeps noteMsg and details, and still parses an older status without them (#2404)", () => {
  const full = { state: "failed", note: "n", at: null, noteMsg: { key: "kit.forYou.supervisor.approveFailed.other" }, details: "raw" };
  assert.deepEqual(supervisorCardStatusSchema.parse(full), full);
  assert.deepEqual(supervisorCardStatusSchema.parse({ state: "escalated", note: "old" }), { state: "escalated", note: "old", at: null });
});

test("AC-5 (#2628): quiet-period supervisor note messages are in both catalogs, avoid raw exhausted, and supervisorInboxSchema keeps optional quietPrStatus", () => {
  const messages = Object.entries(SUPERVISOR_QUIET_NOTES as Record<string, string>).map(([kind, text]) => ({
    key: `kit.forYou.supervisor.quiet.${kind}`,
    vars: kind.endsWith("Until") ? { time: "23:30" } : undefined,
    text: kind.endsWith("Until") ? text.replace("{time}", "23:30") : text,
  }));
  for (const { key, vars, text } of messages) {
    const en = renderMessage("en", { key, vars }, "MISSING");
    const zh = renderMessage("zh-CN", { key, vars }, "MISSING");
    assert.equal(en, text, key);
    assert.doesNotMatch(en, /exhausted/i, key);
    assert.notEqual(zh, "MISSING", key);
    assert.notEqual(zh, en, key);
    for (const term of keptTermsIn(en)) assert.ok(keptTermsIn(zh).includes(term), `${key} keeps ${term}`);
  }
  const quietPrStatus = { state: "pending" as const, note: "Supervisor is paused until 23:30.", at: null, noteMsg: { key: "kit.forYou.supervisor.quiet.pausedUntil", vars: { time: "23:30" } } };
  assert.deepEqual(supervisorInboxSchema.parse({ byKey: {}, handled: [], quietPrStatus }).quietPrStatus, quietPrStatus);
  assert.equal(supervisorInboxSchema.parse({ byKey: {}, handled: [] }).quietPrStatus, undefined);
});

test("held reasons carry the hold why as a value; syncing with pending CI has its own key", () => {
  const held = placePrReview({ ...base, approved: true, engine: queue("held", "a reason") });
  assert.deepEqual(held.reasonMsg, { key: "kit.forYou.reason.held-why", vars: { why: "a reason" } });
  const syncing = placePrReview({ ...base, approved: true, checks: "pending", engine: queue("syncing") });
  assert.deepEqual(syncing.reasonMsg, { key: "kit.forYou.reason.syncing-ci" });
});

test("For you items carry reasonMsg, and a bare hold why does not", () => {
  const out = classifyForYou({
    prs: [
      { pr: 1, title: "ready", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
      { pr: 2, title: "merging", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
      { pr: 3, title: "held", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", approved: true },
    ],
    mergeQueue: {
      paused: null,
      prs: [{ pr: 2, head: H1, stage: "merging", why: null, needsYou: false }],
      holds: [
        { pr: 3, head: H1, stage: "waiting", why: "needs a person", needsYou: true },
        { pr: 9, head: H1, stage: "waiting", why: null, needsYou: true },
      ],
    },
  } as never);
  const items = out.needsYou.items as unknown as { pr: number; kind: string; reasonMsg?: unknown }[];
  assert.deepEqual(items.find((i) => i.pr === 1)?.reasonMsg, { key: "kit.forYou.reason.awaiting-approval" });
  const heldItem = items.find((i) => i.pr === 3);
  assert.equal(heldItem?.kind, "mergeHold");
  assert.equal("reasonMsg" in (heldItem ?? {}), false);
  assert.deepEqual(items.find((i) => i.pr === 9)?.reasonMsg, { key: "kit.forYou.reason.held" });
  assert.deepEqual(out.inFlight[0].reasonMsg, { key: "kit.forYou.reason.merging" });
});

test("the For you schema keeps reasonMsg and still parses a feed without it", () => {
  const item = {
    key: "pr:1", category: "pr", kind: "pr", pr: 1, title: null, reason: "Awaiting approval", code: "awaiting-approval",
    draft: false, issues: [], updatedAt: null, hold: null,
  };
  const withMsg = forYouSchema.parse({ needsYou: { items: [{ ...item, reasonMsg: { key: "kit.forYou.reason.awaiting-approval" } }], counts: { question: 0, approval: 0, run: 0, pr: 1 }, total: 1 }, inFlight: [] });
  assert.deepEqual((withMsg.needsYou.items[0] as { reasonMsg?: unknown }).reasonMsg, { key: "kit.forYou.reason.awaiting-approval" });
  const without = forYouSchema.safeParse({ needsYou: { items: [item], counts: { question: 0, approval: 0, run: 0, pr: 1 }, total: 1 }, inFlight: [] });
  assert.ok(without.success);
});
