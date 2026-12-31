// The compact events of `apm.inbox`, `apm.runs`, `apm.runtime` and `apm.for-you` (server/compact.ts, server/for-you.ts
// `compactForYou`): each compact event is smaller than the full one, parses with the shared schema, and gives the readers
// the same answers as the full event (the chip count, the answered overlay keys, the Agents plates, the PR placement).
import assert from "node:assert/strict";
import test from "node:test";
import { compactInbox, compactRun, compactRuns, compactRuntime } from "../server/compact.ts";
import { compactForYou, forYouOf } from "../server/for-you.ts";
import { partOf } from "../server/apm.ts";
import { placePrReview } from "../shared/review-placement.mjs";
import { hasIssueEngineWait } from "../shared/cards.ts";
import { followUpReportSchema, forYouFeedSchema, forYouSchema, inboxItems, inboxSchema, needsAttention, runsFeedSchema, runtimeFeedSchema, type Inbox, type RunRow } from "../shared/panel.ts";

const AT = "2026-12-24T10:00:00.000Z";
const REPO = "acme/widgets";
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

const decision = (id: string, over: Record<string, unknown> = {}) => ({
  id, kind: "ask", question: "Which option?", facts: { original: "a", proposed: "b", quota: null, failure: null },
  options: [{ id: "A", label: "A", effect: "does A", pros: ["fast"], cons: ["risky"] }], ref: { issue: 5, pr: 10 }, run: "r1", at: AT,
  context: { role: "implementer", shape: "x", pattern: "y", count: 2, rule: "z" }, maintainerOnly: false, notifySupervisor: true, recommendation: null, ...over,
});
const permission = (over: Record<string, unknown> = {}) => ({
  run: "r2", request: "q1", role: "verifier", provider: "claude", model: "opus", ref: { issue: 6, pr: 11 }, agentId: "a2",
  subject: "npm view x", rule: "unclassified", pattern: "npm view *", at: AT, kind: "permission", question: null, ...over,
});
const entry = (pr: number, stage: string, over: Record<string, unknown> = {}) => ({
  pr, issue: pr - 5, title: `PR ${pr}`, head: `h${pr}`, approvedHead: `h${pr}`, approvedBy: "alice", approvedVia: "maintainer", stage, why: stage === "held" ? "a label blocks it" : "ok",
  clears: "label removed", needsYou: false, step: { n: 1, of: 3, doing: "sync" }, attempts: 1, until: null, enqueuedAt: AT, duplicateOf: [], ...over,
});
const inboxEvent = (): Inbox => inboxSchema.parse({
  repo: REPO,
  decisions: [decision("d-1"), decision("d-2", { ref: { pr: 12 }, notifySupervisor: undefined })],
  permissions: [permission(), permission({ request: "q2", role: "implementer", at: null })],
  noVerdict: [{ pr: 10, issue: 5, title: "Add widgets", since: AT, waiting: "ci", selfClearing: true }],
  mergeQueue: {
    snapshotAt: AT, paused: null,
    prs: [entry(10, "merging", { position: 1 }), entry(11, "held", { position: 2 }), entry(13, "backing-off", { position: 3, until: AT })],
    holds: [entry(14, "awaiting-approval", { needsYou: true }), entry(15, "refused", { outside: true })],
    recent: [{ pr: 9, reason: "merged", at: AT }], merged: [{ pr: 8, title: "Old", sha: "abc", at: AT }],
  },
  supervisorMode: "autopilot", supervisorInbox: { byKey: {}, handled: [] }, error: null,
});

test("compact inbox keeps the reader fields only, parses with the schema, and answers like the full event", () => {
  const full = inboxEvent();
  const compact = compactInbox(full);
  assert.ok(size(compact) < size(full) / 2, `${size(compact)} of ${size(full)}`);
  assert.deepEqual(compact.decisions, [{ id: "d-1", ref: { issue: 5, pr: 10 }, at: AT, notifySupervisor: true }, { id: "d-2", ref: { pr: 12 }, at: AT }]);
  assert.deepEqual((compact.permissions as unknown[])[0], { run: "r2", request: "q1", role: "verifier", ref: { issue: 6, pr: 11 }, at: AT });
  assert.deepEqual(compact.noVerdict, [{ pr: 10 }]);
  for (const key of ["supervisorMode", "supervisorInbox", "error"]) assert.equal(key in compact, false, key);
  const q = compact.mergeQueue as { prs: Record<string, unknown>[]; holds: Record<string, unknown>[]; recent?: unknown; merged?: unknown };
  assert.equal("recent" in q || "merged" in q, false);
  assert.deepEqual(q.prs[0], { pr: 10, head: "h10", stage: "merging", needsYou: false, position: 1 });
  assert.deepEqual(q.prs[1], { pr: 11, head: "h11", stage: "held", needsYou: false, why: "a label blocks it", position: 2 });
  assert.deepEqual(q.prs[2], { pr: 13, head: "h13", stage: "backing-off", needsYou: false, position: 3, until: AT });
  assert.deepEqual(q.holds[0], { pr: 14, head: "h14", stage: "awaiting-approval", needsYou: true, why: "ok" });
  assert.deepEqual(q.holds[1], { pr: 15, head: "h15", stage: "refused", needsYou: false, why: "ok", outside: true });

  const parsed = inboxSchema.parse(compact);
  // The readers: the chip count and the card keys, the issue waits, the merge placement.
  assert.deepEqual(inboxItems(parsed).map((i) => i.key), inboxItems(full).map((i) => i.key));
  for (const issue of [5, 6, 7]) assert.equal(hasIssueEngineWait(parsed, issue), hasIssueEngineWait(full, issue), `issue ${issue}`);
  assert.deepEqual(parsed.noVerdict.map((n) => n.pr), [10]);
  const place = (inbox: Inbox, pr: number, over: Record<string, unknown> = {}) => placePrReview({
    pr, headSha: `h${pr}`, approved: true, verdict: "pass", checks: "pass", states: ["PendingReview"], managed: true,
    engine: { mergeQueue: inbox.mergeQueue, runs: [], queued: [], noVerdict: inbox.noVerdict, issues: [pr - 5] }, ...over,
  });
  for (const pr of [10, 11, 13, 14, 15]) assert.deepEqual(place(parsed, pr), place(full, pr), `PR ${pr}`);
  assert.deepEqual(place(parsed, 16, { verdict: null }), place(full, 16, { verdict: null }));
});

test("a full inbox event is unchanged by the schema defaults and the server pushes it whole without compact", () => {
  const full = inboxEvent();
  assert.deepEqual(inboxSchema.parse(full), full);
  const read = { checkout: "/src/widgets", panel: { decisions: full.decisions, permissions: full.permissions, noVerdict: full.noVerdict, mergeQueue: full.mergeQueue, supervisorMode: "autopilot" as const, supervisorInbox: full.supervisorInbox }, error: null };
  const pushed = partOf(REPO, "inbox", read as never, null, Date.parse(AT)) as Record<string, unknown>;
  assert.equal("question" in (pushed.decisions as Record<string, unknown>[])[0], true);
  assert.equal(pushed.supervisorMode, "autopilot");
  const compact = partOf(REPO, "inbox", read as never, null, { now: Date.parse(AT), compact: true }) as Record<string, unknown>;
  assert.equal("question" in (compact.decisions as Record<string, unknown>[])[0], false);
  assert.equal(inboxSchema.parse(compact).decisions[0].question, "");
  // An empty inbox is a bare repository name.
  assert.deepEqual(compactInbox(inboxSchema.parse({ repo: REPO, error: null })), { repo: REPO });
  assert.deepEqual(inboxSchema.parse({ repo: REPO }).decisions, []);
});

test("compact inbox preserves optional decision key and target when present", () => {
  const full = inboxSchema.parse({
    repo: REPO,
    decisions: [
      decision("d-10", { kind: "quota", key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude", ref: null }),
      decision("d-11", { kind: "ask", ref: { issue: 5, pr: null } }),
    ],
  });
  const compact = compactInbox(full);
  assert.deepEqual(compact.decisions, [
    { id: "d-10", ref: null, at: AT, key: "quota:claude@2026-12-31T00:00:00Z", target: "provider-claude", notifySupervisor: true },
    { id: "d-11", ref: { issue: 5, pr: null }, at: AT, notifySupervisor: true },
  ]);
  const parsed = inboxSchema.parse(compact);
  assert.equal(parsed.decisions[0].key, "quota:claude@2026-12-31T00:00:00Z");
  assert.equal(parsed.decisions[0].target, "provider-claude");
  assert.equal(parsed.decisions[1].key, undefined);
  assert.equal(parsed.decisions[1].target, undefined);
});

const run = (over: Partial<RunRow> = {}): RunRow => ({
  run: "r1", role: "implementer", phase: "implement", ref: { issue: 5, pr: null }, state: "running", attempt: 1, provider: "claude", model: null,
  slot: true, startedBy: { kind: "engine", cause: null }, times: { admitted: AT, started: null }, note: null, agentId: "a1", result: null,
  delivery: { source: null, checked: ["a", "b"], lastError: null, publishError: null, evidence: [{ at: AT, seconds: 4, text: "t", error: null }] },
  denials: [{ shape: "git push", rule: "no push" }], routed: null, ...over,
});

test("compact runs drop finished slotless rows, strip diagnostics and null fields, and keep live, suspended and attention rows", () => {
  const rows: RunRow[] = [
    run(),
    run({ run: "r2", state: "suspended", slot: false }),
    run({ run: "r3", state: "ended", slot: false, routed: { next: "verifier" } }),
    run({ run: "r4", state: "failed", slot: false, routed: null }),
    run({ run: "r5", state: "failed", slot: false, routed: { next: "retry" } }),
    run({ run: "r6", state: "reported", slot: false, userWaitSuspended: { at: AT, reason: "q", since: AT, thresholdMinutes: 5 } as RunRow["userWaitSuspended"] }),
    run({ run: "r7", state: "waiting", slot: true, delivery: { source: "report", checked: null, lastError: "boom", publishError: null } }),
  ];
  const event = { repo: REPO, runs: rows, runsTotal: 7, runsMore: 0, runsCursor: null, queued: [{ role: "verifier", phase: null, issue: null, pr: 10, followUp: null, attempt: 1, at: null, reasons: [], selfClearing: false }], error: null };
  const compact = compactRuns(event);
  assert.ok(size(compact) < size(event) / 2, `${size(compact)} of ${size(event)}`);
  const parsed = runsFeedSchema.parse(compact);
  assert.deepEqual(parsed.runs.map((r) => r.run), ["r1", "r2", "r4", "r6", "r7"]);
  assert.deepEqual(compact.queued, [{ role: "verifier", pr: 10 }]);
  assert.equal(parsed.queued[0].attempt, 1);

  // Queued implementer handoff metadata stays intact through compactRuns, including empty handoff arrays.
  const handoffEvent = {
    repo: REPO, runs: [], runsTotal: 0, runsMore: 0, runsCursor: null, error: null,
    queued: [
      { role: "implementer", phase: "revise", issue: 2600, pr: 2621, attempt: 1, at: AT, reasons: ["quota: claude unavailable"], selfClearing: true, provider: "claude", resetsAt: AT, handoff: [{ target: "codex", available: true, detail: null }] },
      { role: "implementer", phase: "implement", issue: 2601, pr: null, attempt: 1, at: AT, reasons: ["quota: claude unavailable"], selfClearing: true, provider: "claude", resetsAt: null, handoff: [] },
    ],
  };
  const compactHandoff = compactRuns(handoffEvent);
  assert.deepEqual((compactHandoff.queued as Record<string, unknown>[])[0].handoff, [{ target: "codex", available: true, detail: null }]);
  assert.deepEqual((compactHandoff.queued as Record<string, unknown>[])[1].handoff, []);
  const parsedHandoff = runsFeedSchema.parse(compactHandoff);
  assert.equal(parsedHandoff.queued[0].provider, "claude");
  assert.equal(parsedHandoff.queued[0].resetsAt, AT);
  assert.deepEqual(parsedHandoff.queued[1].handoff, []);
  for (const key of ["runsMore", "runsCursor", "error"]) assert.equal(key in compact, false, key);
  assert.equal(parsed.runsTotal, 7);
  // The row: no diagnostics, no null fields; the schema fills them back.
  const first = compactRun(rows[0]);
  assert.equal("denials" in first || "delivery" in first || "note" in first || "routed" in first || "model" in first, false);
  assert.deepEqual(first.times, { admitted: AT });
  assert.deepEqual(parsed.runs[0].delivery, null);
  assert.equal(parsed.runs[0].model, null);
  assert.equal(parsed.runs[0].note, null);
  assert.equal(parsed.runs[0].startedBy?.kind, "engine");
  // The delivery source and errors stay in the row; the checked list and the evidence do not.
  assert.deepEqual(parsed.runs[4].delivery, { source: "report", lastError: "boom", publishError: null });
  assert.equal(needsAttention(parsed.runs[2]), true);
  // A full event parses unchanged.
  assert.deepEqual(runsFeedSchema.parse(event).runs.map((r) => r.run), rows.map((r) => r.run));
});

test("compact runtime drops the unused fields, null fields and false flags, and keeps an override value of false", () => {
  const entries = [
    { id: "e1", kind: "pause", at: AT, by: "alice", reason: "quota: claude", until: null, scope: { all: true }, drain: false, noNew: false, hard: true, autoResumeOnQuota: true, quotaArmed: true, quotaTargets: ["claude"], stopped: [{ run: "r1", role: "implementer" }], stall: null, expired: false },
    { id: "e2", kind: "override", at: AT, by: "bob", key: "dispatch.nonBlocking.enabled", value: false, until: "2026-12-25T00:00:00.000Z" },
    { id: "e3", kind: "hold", at: AT, by: "bob", issue: 5, title: null, release: { signal: "pr-merged", target: 7 }, waitFor: [3], paused: false, closing: true },
  ];
  const event = { repo: REPO, entries: entries as never, error: null };
  const compact = compactRuntime(event);
  assert.ok(size(compact) < size(event) * 0.7, `${size(compact)} of ${size(event)}`);
  const parsed = runtimeFeedSchema.parse(compact);
  assert.deepEqual(parsed.entries[0], { id: "e1", kind: "pause", at: AT, by: "alice", reason: "quota: claude", hard: true });
  assert.equal(parsed.entries[1].value, false);
  assert.deepEqual(parsed.entries[2], { id: "e3", kind: "hold", at: AT, by: "bob", issue: 5, release: { signal: "pr-merged", target: 7 }, waitFor: [3], closing: true });
  assert.deepEqual(runtimeFeedSchema.parse(event).entries.length, 3);
  assert.deepEqual(compactRuntime({ repo: REPO, entries: [], error: null }), { repo: REPO });
});

const forYouModel = () => forYouOf(
  [
    { repo: REPO, number: 10, title: "Add widgets", url: "u", author: "bot", column: "review", draft: false, changes: false, verdict: "pass", checks: "pass", state: "PendingReview", blocked: false, manual: false, approved: false, conflicting: false, headSha: "h10", updatedAt: AT, mine: false, selfApprove: null, issues: [5], supervisor: null, agents: [], mergeable: null } as never,
    { repo: REPO, number: 11, title: "Held one", url: "u", author: "bot", column: "merge", draft: false, changes: false, verdict: "pass", checks: "pass", state: "PendingReview", blocked: false, manual: false, approved: true, conflicting: false, headSha: "h11", updatedAt: AT, mine: false, selfApprove: null, issues: [6], supervisor: null, agents: [], mergeable: null } as never,
    { repo: REPO, number: 13, title: "Merging one", url: "u", author: "bot", column: "merge", draft: false, changes: false, verdict: "pass", checks: "pass", state: "PendingReview", blocked: false, manual: false, approved: true, conflicting: false, headSha: "h13", updatedAt: AT, mine: false, selfApprove: null, issues: [8], supervisor: null, agents: [], mergeable: null } as never,
  ],
  {
    decisions: [decision("d-1") as never],
    permissions: [permission({ question: { questions: [{ question: "Pick?", options: [], multiSelect: false, allowFreeText: true }], input: { big: "x".repeat(200) } }, kind: "question" }) as never],
    noVerdict: [],
    mergeQueue: { snapshotAt: AT, prs: [entry(11, "held", { position: 1 }) as never, entry(13, "merging", { position: 2 }) as never], holds: [entry(14, "awaiting-approval", { needsYou: true }) as never], merged: [{ pr: 9, title: "Old", sha: "abc", at: AT }] },
    supervisorMode: "autopilot",
    supervisorInbox: { byKey: {}, handled: [{ key: "pr:7", kind: "pr", category: "pr", title: "Seven", summary: "merged by supervisor", ref: { pr: 7 }, pr: 7, head: "h7", at: AT, supervisorStatus: { state: "handled", note: "done", at: AT } }] },
    followUps: [{ id: "f1", title: "Daily", subject: null, schedule: null, scheduleOn: false, nextReportAt: null, lastSkip: null, seenAt: null, reports: [{ at: AT, status: "needs-attention", summary: "Look", changes: ["c"], action: "Open it" }] }],
  } as never,
  { runs: [], queued: [] },
  { bindings: new Map(), reviews: new Map() },
);

test("compact for-you leaves out what no view reads, parses with the schema and keeps every card's content", () => {
  const full = forYouModel();
  const compact = compactForYou(full);
  assert.ok(size(compact) < size(full) * 0.75, `${size(compact)} of ${size(full)}`);
  const parsed = forYouSchema.parse(compact);
  assert.deepEqual(parsed.needsYou.counts, full.needsYou.counts);
  assert.equal(parsed.needsYou.total, full.needsYou.total);
  assert.deepEqual(parsed.needsYou.items.map((i) => i.key), full.needsYou.items.map((i) => i.key));
  const byKind = <K extends string>(m: typeof parsed, kind: K) => m.needsYou.items.filter((i) => i.kind === kind);
  // The decision card keeps its question, options, facts and context; the notify flags go.
  const [d] = byKind(parsed, "decision") as { decision: Record<string, unknown> }[];
  const [fd] = byKind(full as never, "decision") as { decision: Record<string, unknown> }[];
  assert.deepEqual({ ...fd.decision, notifySupervisor: undefined }, { ...d.decision, notifySupervisor: undefined });
  assert.equal("notifySupervisor" in d.decision, false);
  // The question card keeps its questions and loses the raw input.
  const [q] = byKind(parsed, "permission") as { ask: { question: { questions: unknown[]; input?: unknown } } }[];
  assert.equal(q.ask.question.questions.length, 1);
  assert.equal(q.ask.question.input, undefined);
  // The PR card keeps title, reason and issues. The merge hold card keeps what its title and meta read.
  const pr = byKind(parsed, "pr") as { pr: number; title: string; reason: string; issues: number[] }[];
  const fullPr = byKind(full as never, "pr") as typeof pr;
  assert.deepEqual(pr.map((p) => [p.pr, p.title, p.reason, p.issues]), fullPr.map((p) => [p.pr, p.title, p.reason, p.issues]));
  const holds = byKind(parsed, "mergeHold") as { entry: Record<string, unknown> }[];
  const fullHolds = byKind(full as never, "mergeHold") as typeof holds;
  for (const [i, h] of holds.entries()) for (const k of ["pr", "issue", "head", "approvedHead", "stage", "why", "needsYou"]) assert.equal(h.entry[k], fullHolds[i].entry[k], k);
  // The follow-up card keeps status, time and action. The list keeps its whole rows.
  const [f] = byKind(parsed, "followUp") as { report: { status: string; at: string; action: string | null } }[];
  assert.deepEqual([f.report.status, f.report.at, f.report.action], ["needs-attention", AT, "Open it"]);
  assert.deepEqual(parsed.followUps, full.followUps);
  // The handled row keeps what its card draws; the In flight and Recently merged lists keep theirs.
  assert.deepEqual(parsed.needsYou.handled?.map((h) => [h.key, h.title, h.summary, h.at, h.supervisorStatus]), full.needsYou.handled?.map((h) => [h.key, h.title, h.summary, h.at, h.supervisorStatus]));
  assert.deepEqual(parsed.inFlight.map((r) => [r.pr, r.title, r.stage, r.issues, r.merge?.step, r.merge?.why, r.merge?.clears, r.merge?.attempts, r.merge?.position, r.merge?.paused, r.merge?.until, r.wait]),
    full.inFlight.map((r) => {
      const moving = ["merging", "syncing", "next"].includes(r.stage);
      return [r.pr, r.title, r.stage, r.issues, r.merge?.step ?? null, moving ? null : r.merge?.why ?? null, moving ? undefined : r.merge?.clears, r.merge?.attempts ?? null, r.merge?.position ?? null, r.merge?.paused ?? null, r.merge?.until ?? null, r.wait ?? null];
    }));
  assert.deepEqual(parsed.recentlyMerged, full.recentlyMerged);
  // A full model parses unchanged, and a model with nothing in it is the counts alone.
  assert.deepEqual(forYouSchema.parse(full), full);
  const empty = forYouSchema.parse({ needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 } });
  assert.deepEqual(compactForYou(empty), { needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 } });
  const issue = { issue: 3, stage: "planning" as const, title: "Plan", agentId: null };
  const wire = compactForYou({ ...empty, inFlightIssues: [issue] });
  assert.deepEqual(forYouSchema.parse(wire).inFlightIssues, [issue]);
  assert.equal(JSON.stringify(wire).includes("agentId"), false);
  assert.doesNotThrow(() => forYouFeedSchema.parse({ repo: REPO, forYou: compactForYou(empty), error: null }));
});

test("#2527: compact for-you keeps wait when set and an older client still parses", () => {
  const model = forYouModel();
  const queued = { pr: 53, title: "Queued", stage: "queued" as const, reason: "", position: 0, merge: null, wait: { kind: "fix" as const, position: 2, why: "capacity busy" }, issues: [530], updatedAt: null };
  const withWait = forYouSchema.parse({ ...model, inFlight: [...model.inFlight, queued] });
  const compact = compactForYou(withWait) as { inFlight: { wait?: unknown }[] };
  assert.deepEqual(compact.inFlight.at(-1)?.wait, queued.wait);
  assert.deepEqual(forYouSchema.parse(compact).inFlight.at(-1)?.wait, queued.wait);
  const without = forYouSchema.parse({ needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 }, inFlight: [{ pr: 1, title: "T", stage: "queued", reason: "", position: 0, merge: null, issues: [] }] });
  assert.equal(without.inFlight[0].wait, null);
});

test("compact for-you keeps an empty action of a follow-up report and drops only a null one", () => {
  const model = forYouModel();
  const row = (action: string | null) => ({ ...model.followUps![0], reports: [{ ...model.followUps![0].reports[0], action }] });
  const withAction = (action: string | null) => forYouSchema.parse(compactForYou({ ...model, followUps: [row(action)], needsYou: { ...model.needsYou, items: [] } }));
  assert.equal(withAction("").followUps![0].reports[0].action, "");
  assert.equal(withAction(null).followUps![0].reports[0].action, null);
  assert.equal(withAction("Open it").followUps![0].reports[0].action, "Open it");
  const card = (action: string | null) => {
    const item = model.needsYou.items.find((i) => i.kind === "followUp")!;
    return forYouSchema.parse(compactForYou({ ...model, needsYou: { ...model.needsYou, items: [{ ...item, report: { ...(item as { report: object }).report, action } } as never] } }));
  };
  assert.equal((card("").needsYou.items[0] as { report: { action: string | null } }).report.action, "");
  assert.equal((card(null).needsYou.items[0] as { report: { action: string | null } }).report.action, null);
});

test("compact for-you keeps only the newest report of a follow-up, chosen by time and not by position, with every v2 part", () => {
  const model = forYouModel();
  const v2 = {
    at: AT, status: "needs-attention", v: 2, summary: "Two wait on you.", changes: ["PR 4 merged"], action: "Look at #9",
    needsYou: [{ ref: { kind: "pr" as const, number: 5 }, reason: "Approval waits", action: "Approve" }, { ref: null, reason: "No ref", action: "Decide" }],
    items: [{ ref: { kind: "issue" as const, number: 12 }, title: "Short", stage: "Working", blocker: null, next: "Review" }],
    metrics: [{ label: "Asks", value: "4, down 2" }], missing: [], details: null,
  };
  const older = { ...v2, at: "2026-12-23T10:00:00.000Z", needsYou: [], items: [], metrics: [], changes: [], action: null };
  const legacy = { at: "2026-12-22T10:00:00.000Z", status: "on-track", summary: "old", changes: ["c"], action: null, needsYou: [], items: [], metrics: [], missing: [], details: null };
  for (const reports of [[legacy, older, v2], [v2, legacy, older], [older, v2, legacy]]) {
    const compact = forYouSchema.parse(compactForYou({ ...model, followUps: [{ ...model.followUps![0], reports }], needsYou: { ...model.needsYou, items: [] } }));
    assert.deepEqual(compact.followUps![0].reports, [followUpReportSchema.parse(v2)]);
  }
  // An empty group is left out of the wire event, and the legacy entry carries no `v`.
  const wireOf = (reports: unknown[]) => (compactForYou({ ...model, followUps: [{ ...model.followUps![0], reports }], needsYou: { ...model.needsYou, items: [] } } as never) as { followUps: { reports: Record<string, unknown>[] }[] }).followUps[0].reports;
  assert.deepEqual(wireOf([legacy]).map((r) => Object.keys(r).sort()), [["at", "changes", "status", "summary"]]);
  assert.deepEqual(wireOf([legacy, older]).map((r) => Object.keys(r).sort()), [["at", "status", "summary", "v"]]);
  assert.deepEqual(wireOf([]), []);
  // The compact feed has no `details` text, and says `hasDetails: true` when there is some.
  const [withDetails] = wireOf([{ ...v2, v: 4, details: "## Long text" }]);
  assert.equal("details" in withDetails, false);
  assert.equal(withDetails.hasDetails, true);
  assert.equal("hasDetails" in wireOf([v2])[0], false);
  assert.equal("hasDetails" in wireOf([{ ...v2, details: "" }])[0], false);
});

test("compact for-you first event with 5 follow-ups of 20 reports each stays under 10 KB (#2255)", () => {
  const model = forYouModel();
  // About 1.5 KB of mixed CJK and ASCII text for each report. The latest report of each row is the floor of the event, so five
  // rows of 2 to 3 KB would already pass 10 KB; the history (19 more reports each) is what the cut removes.
  const text = "本周有两个 PR 等你批准：#101 与 #102，CI 全绿但 verifier 尚未给出结论。".repeat(8);
  const reports = Array.from({ length: 20 }, (_, i) => ({
    at: new Date(Date.parse(AT) - i * 3_600_000).toISOString(), status: "needs-attention", v: 2, summary: text, changes: [text.slice(0, 200)], action: "Look at #101",
    needsYou: [{ ref: { kind: "pr" as const, number: 101 }, reason: text.slice(0, 120), action: "Approve" }], items: [], metrics: [{ label: "Asks", value: "4" }], missing: [], details: null,
  }));
  assert.ok(size(reports[0]) > 1200, `one report is ${size(reports[0])} B`);
  const followUps = Array.from({ length: 5 }, (_, i) => ({ ...model.followUps![0], id: `fu-${i + 1}`, title: `Follow-up ${i + 1}`, reports }));
  const full = { ...model, followUps, needsYou: { ...model.needsYou, items: [] } };
  const event = { repo: REPO, forYou: compactForYou(full), error: null };
  assert.ok(size(event) < 10_000, `the first event is ${size(event)} B`);
  assert.ok(size({ repo: REPO, forYou: full, error: null }) > 100_000, "the full event keeps every report");
  const parsed = forYouFeedSchema.parse(event);
  assert.deepEqual(parsed.forYou.followUps!.map((f) => f.reports.length), [1, 1, 1, 1, 1]);
});
