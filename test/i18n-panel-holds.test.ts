// The hold, release, runtime and run-detail lines of shared/panel.ts in the board language (kit.panel.holds.*, kit.panel.runs.*).
// Each helper with no translator gives English. A translator built on the English catalog must give the same text, so the
// catalog cannot drift from the literals. The zh-CN translator leaves no English part in a line, except text the engine
// writes itself (why, reason, note, subject, rule, answer, actor, provider, model, config keys, raw run states) and glossary terms.
import assert from "node:assert/strict";
import test from "node:test";
import { ENGLISH, renderMessage, type Translate } from "../shared/i18n/render.mjs";
import {
  clock, eventText, holdMeta, holdRelease, holdTitle, holdWho, runSlots, runtimeAction, runtimeWhat, slotWhere, sourceBadge,
  type MergeEntry, type RunRow, type RuntimeEntry, type Source,
} from "../shared/panel.ts";

const NOW = Date.parse("2026-12-06T10:00:00Z");
const at = (msDelta: number) => new Date(NOW + msDelta).toISOString();
const en: Translate = { message: (msg, fallback) => renderMessage("en", msg, fallback) };
const zh: Translate = { message: (msg, fallback) => renderMessage("zh-CN", msg, fallback) };

const mergeEntry = (over: Partial<MergeEntry> = {}): MergeEntry => ({
  pr: 7, issue: 70, head: "aaaaaaa1111", approvedHead: null, why: "blocked", needsYou: true, stage: "held", ...over,
}) as MergeEntry;

const runtimeEntry = (over: Partial<RuntimeEntry> = {}): RuntimeEntry => ({
  id: "rt-1", kind: "hold", at: at(-60_000), by: "supervisor", issue: 4, ...over,
}) as RuntimeEntry;

const runRow = (over: Partial<RunRow> = {}): RunRow => ({
  run: "r1", role: "implementer", state: "running", attempt: 1, ref: { issue: 42 }, provider: "claude", model: "sonnet",
  startedBy: { kind: "engine" }, times: { started: at(-60_000) }, note: null, agentId: null, result: null, delivery: null, routed: null, ...over,
}) as RunRow;

test("holdTitle and holdMeta match English and translate to zh-CN", () => {
  const approved = mergeEntry({ approvedHead: "aaaaaaa1111" });
  const stale = mergeEntry({ approvedHead: "bbbbbbb2222" });
  const none = mergeEntry({ approvedHead: null });
  const noIssue = mergeEntry({ issue: null, approvedHead: "bbbbbbb2222" });

  for (const e of [approved, stale, none, noIssue]) {
    assert.equal(holdMeta(e, ENGLISH), holdMeta(e));
    assert.equal(holdMeta(e, en), holdMeta(e));
  }

  // The title is `#<n> <title>`: no PR word, no state, and it does not change with the language.
  assert.equal(holdTitle(approved), "#7");
  assert.equal(holdTitle(approved, "Fix the row"), "#7 Fix the row");
  assert.equal(holdTitle(mergeEntry({ title: "From the entry" })), "#7 From the entry");
  assert.equal(holdMeta(approved), "approved, held: blocked · #70");
  assert.equal(holdMeta(stale), "held: blocked · approved bbbbbbb (stale) · #70");
  assert.equal(holdMeta(none), "held: blocked · #70");

  assert.equal(holdMeta(approved, zh), "已批准，已挂起：blocked · #70");
  assert.equal(holdMeta(stale, zh), "已挂起：blocked · 已批准 bbbbbbb（已过期） · #70");
  assert.equal(holdMeta(noIssue, zh), "已挂起：blocked · 已批准 bbbbbbb（已过期）");
  assert.equal(holdMeta(none, zh), "已挂起：blocked · #70");
  assert.equal(holdMeta(mergeEntry({ issue: null, approvedHead: "aaaaaaa1111" }), zh), "已批准，已挂起：blocked");
});

test("holdWho and holdRelease match English and translate every branch to zh-CN", () => {
  const withDecision = runtimeEntry({ pr: 930, decision: "d-245", release: { signal: "pr-merged", target: 951 } });
  const signalNoTarget = runtimeEntry({ issue: 4, release: { signal: "main-green" } });
  const untilToday = runtimeEntry({ issue: 4, until: at(3600_000) });
  const untilLater = runtimeEntry({ issue: 4, until: at(3 * 86400_000) });
  const waitFor = runtimeEntry({ issue: 4, paused: true, waitFor: [7, 8] });
  const closingWaitFor = runtimeEntry({ issue: 4, paused: true, closing: true, waitFor: [7] });
  const noCondition = runtimeEntry({ issue: 4 });

  for (const e of [withDecision, signalNoTarget, untilToday, untilLater, waitFor, closingWaitFor, noCondition]) {
    assert.equal(holdWho(e, ENGLISH), holdWho(e));
    assert.equal(holdWho(e, en), holdWho(e));
    assert.equal(holdRelease(e, NOW, ENGLISH), holdRelease(e, NOW));
    assert.equal(holdRelease(e, NOW, en), holdRelease(e, NOW));
  }

  assert.equal(holdWho(withDecision, zh), "由 supervisor 在决定 d-245 后设置");
  assert.equal(holdWho(noCondition, zh), "由 supervisor");

  assert.equal(holdRelease(withDecision, NOW, zh), "解除后引擎会重新开始处理 PR #930。当 pr-merged #951 时自动解除。");
  assert.equal(holdRelease(signalNoTarget, NOW, zh), "解除后引擎会重新开始处理 #4。当 main-green 时自动解除。");
  assert.equal(holdRelease(untilToday, NOW, zh), `解除后引擎会重新开始处理 #4。将于 ${clock(untilToday.until as string, NOW, zh)} 自动解除。`);
  assert.match(holdRelease(untilLater, NOW, zh), /^解除后引擎会重新开始处理 #4。将于 周[日一二三四五六] \d\d:\d\d 自动解除。$/);
  assert.equal(holdRelease(waitFor, NOW, zh), "解除后引擎会重新开始处理 #4。待 #7, #8 完成后恢复。");
  assert.equal(holdRelease(closingWaitFor, NOW, zh), "解除后引擎会重新开始处理 #4。未记录自动解除条件。");
  assert.equal(holdRelease(noCondition, NOW, zh), "解除后引擎会重新开始处理 #4。未记录自动解除条件。");
});

test("runtimeWhat and runtimeAction match English and translate every kind to zh-CN", () => {
  const entries: RuntimeEntry[] = [
    runtimeEntry({ kind: "override", key: "dispatch.capacity.implementer", value: 2 }),
    runtimeEntry({ kind: "pause", provider: "claude" }),
    runtimeEntry({ kind: "pause", hard: true }),
    runtimeEntry({ kind: "pause", drain: true }),
    runtimeEntry({ kind: "pause" }),
    runtimeEntry({ kind: "defer", issue: 135 }),
    runtimeEntry({ kind: "hold", pr: 110 }),
    runtimeEntry({ kind: "hold", issue: 111 }),
    runtimeEntry({ kind: "rule", text: "keep quiet" }),
    runtimeEntry({ kind: "drain", provider: "codex" }),
    runtimeEntry({ kind: "unattended-allow", run: "abc123" }),
    runtimeEntry({ kind: "unattended-allow", role: "implementer" }),
    runtimeEntry({ kind: "unattended-allow" }),
  ];

  for (const e of entries) {
    assert.equal(runtimeWhat(e, ENGLISH), runtimeWhat(e));
    assert.equal(runtimeWhat(e, en), runtimeWhat(e));
    assert.equal(runtimeAction(e, ENGLISH), runtimeAction(e));
    assert.equal(runtimeAction(e, en), runtimeAction(e));
  }

  assert.equal(runtimeWhat(entries[0]!, zh), "capacity.implementer = 2");
  assert.equal(runtimeWhat(entries[1]!, zh), "claude 已暂停");
  assert.equal(runtimeWhat(entries[2]!, zh), "引擎已停用（强制停用）");
  assert.equal(runtimeWhat(entries[3]!, zh), "引擎收尾中");
  assert.equal(runtimeWhat(entries[4]!, zh), "调度已暂停");
  assert.equal(runtimeWhat(entries[5]!, zh), "#135");
  assert.equal(runtimeWhat(entries[6]!, zh), "PR #110");
  assert.equal(runtimeWhat(entries[7]!, zh), "#111");
  assert.equal(runtimeWhat(entries[8]!, zh), "keep quiet");
  assert.equal(runtimeWhat(entries[9]!, zh), "codex 收尾中");
  assert.equal(runtimeWhat(entries[10]!, zh), "无人值守放行 · 运行 abc123");
  assert.equal(runtimeWhat(entries[11]!, zh), "无人值守放行 · implementer");
  assert.equal(runtimeWhat(entries[12]!, zh), "无人值守放行");

  assert.equal(runtimeAction(entries[8]!, zh), "完成");
  assert.equal(runtimeAction(entries[5]!, zh), "取消推迟");
  assert.equal(runtimeAction(entries[6]!, zh), "解除");
});

test("slotWhere matches English and translates every branch to zh-CN", () => {
  const active = runRow({ run: "r1", role: "implementer", state: "running" });
  const queuedResume = runRow({
    run: "r2", role: "implementer", state: "waiting", slot: false,
    userWaitSuspended: { reason: "r", thresholdMinutes: 15, since: at(-60_000), pendingResume: { answer: "once" } } as never,
  });
  const suspended = runRow({
    run: "r3", role: "implementer", state: "waiting", slot: false,
    userWaitSuspended: { reason: "r", thresholdMinutes: 15, since: at(-60_000) } as never,
  });
  const ended = runRow({ run: "r4", role: "implementer", state: "recorded", slot: false });
  const noSlot = runRow({ run: "r5", role: "implementer", state: "waiting", slot: false });
  const slots = runSlots([{ role: "implementer", max: 2 }], [active, queuedResume, suspended, ended, noSlot]);

  for (const r of [active, queuedResume, suspended, ended, noSlot]) {
    assert.equal(slotWhere(slots, r, ENGLISH), slotWhere(slots, r));
    assert.equal(slotWhere(slots, r, en), slotWhere(slots, r));
  }

  assert.equal(slotWhere(slots, active, zh), "implementer，第 1/2 个名额");
  assert.equal(slotWhere(slots, queuedResume, zh), "implementer，已回答 — 等待名额空出后恢复");
  assert.equal(slotWhere(slots, suspended, zh), "implementer，等你处理（名额已释放）");
  assert.equal(slotWhere(slots, ended, zh), "已结束，未占用名额");
  assert.equal(slotWhere(slots, noSlot, zh), "implementer，未占用名额");
});

test("eventText matches English and translates every event kind to zh-CN", () => {
  const events = [
    { kind: "run.created", provider: "codex", model: "gpt-x", why: "balancer: codex" },
    { kind: "run.created", provider: "claude", model: null },
    { kind: "run.created" },
    { kind: "run.created", why: "manual" },
    { kind: "run", from: "running", to: "ended", note: "done" },
    { kind: "run", to: "queued" },
    { kind: "permission", decision: "allow", subject: "git status" },
    { kind: "permission", decision: "deny", subject: "rm -rf /", rule: "no-rm" },
    { kind: "permission.answer", by: "alice", answer: "once", subject: "npm test" },
    { kind: "non-blocking.suspend", thresholdMinutes: 15 },
    { kind: "non-blocking.suspend" },
    { kind: "non-blocking.resume", answer: "once" },
    { kind: "non-blocking.resume" },
    { kind: "non-blocking.clear", reason: "state-changed" },
    { kind: "non-blocking.clear" },
    { kind: "run.cancel", by: "alice" },
    { kind: "run.retry", by: "bob" },
    { kind: "custom.event" },
  ];

  for (const e of events) {
    assert.equal(eventText(e, ENGLISH), eventText(e));
    assert.equal(eventText(e, en), eventText(e));
  }

  assert.equal(eventText(events[0]!, zh), "已在 codex (gpt-x) 上创建 · balancer: codex");
  assert.equal(eventText(events[1]!, zh), "已在 claude 上创建");
  assert.equal(eventText(events[2]!, zh), "已创建");
  assert.equal(eventText(events[3]!, zh), "已创建 · manual");
  assert.equal(eventText(events[4]!, zh), "running → ended · done");
  assert.equal(eventText(events[5]!, zh), "queued");
  assert.equal(eventText(events[6]!, zh), "权限 allow：git status");
  assert.equal(eventText(events[7]!, zh), "权限 deny：rm -rf /（no-rm）");
  assert.equal(eventText(events[8]!, zh), "alice 已回答 once：npm test");
  assert.equal(eventText(events[9]!, zh), "等待 15m 后，等你处理（名额已释放）");
  assert.equal(eventText(events[10]!, zh), "等你处理（名额已释放）");
  assert.equal(eventText(events[11]!, zh), "收到回答后已恢复（once）");
  assert.equal(eventText(events[12]!, zh), "收到回答后已恢复");
  assert.equal(eventText(events[13]!, zh), "等待状态已清除（state-changed）");
  assert.equal(eventText(events[14]!, zh), "等待状态已清除");
  assert.equal(eventText(events[15]!, zh), "由 alice 取消");
  assert.equal(eventText(events[16]!, zh), "由 bob 加入重试队列");
  assert.equal(eventText(events[17]!, zh), "custom.event");
});

test("sourceBadge matches English and translates every kind to zh-CN", () => {
  const sources: (Source | "grant")[] = [
    "grant",
    { layer: "runtime", until: at(3600_000) },
    { layer: "runtime", until: { labelled: "ship" } },
    { layer: "runtime" },
    { layer: "profile", profile: "codebuddy-only" },
    { layer: "profile" },
    { layer: "host" },
    { layer: "kit" },
    { layer: "repo" },
  ];

  for (const s of sources) {
    assert.deepEqual(sourceBadge(s, NOW, ENGLISH), sourceBadge(s, NOW));
    assert.deepEqual(sourceBadge(s, NOW, en), sourceBadge(s, NOW));
  }

  assert.deepEqual(sourceBadge(sources[0]!, NOW, zh), { text: "授权 · 所有配置档", kind: "grant" });
  assert.match(sourceBadge(sources[1]!, NOW, zh).text, /^覆盖 · 直到 \d\d:\d\d$/);
  assert.deepEqual(sourceBadge(sources[2]!, NOW, zh), { text: "覆盖 · 直到出现标签 ship", kind: "override" });
  assert.deepEqual(sourceBadge(sources[3]!, NOW, zh), { text: "覆盖 · 无期限", kind: "override" });
  assert.deepEqual(sourceBadge(sources[4]!, NOW, zh), { text: "配置档：codebuddy-only", kind: "profile" });
  assert.deepEqual(sourceBadge(sources[5]!, NOW, zh), { text: "配置档：?", kind: "profile" });
  assert.equal(sourceBadge({ layer: "host-zone" }, NOW, zh).text, "主机时区");
  assert.deepEqual(sourceBadge(sources[6]!, NOW, zh), { text: "preferences.json", kind: "host" });
  assert.deepEqual(sourceBadge({ layer: "host", file: "/h/apm/settings.yml" }, NOW, zh), { text: "settings.yml", kind: "host" });
  assert.deepEqual(sourceBadge(sources[7]!, NOW, zh), { text: "kit", kind: "kit" });
  assert.deepEqual(sourceBadge(sources[8]!, NOW, zh), { text: "repo", kind: "repo" });
});
