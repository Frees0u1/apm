// The engine status words and the engine header line of shared/panel.ts in the board language (kit.panel.status.*).
// Each helper with no translator gives English. A translator built on the English catalog must give the same text, so the
// catalog cannot drift from the literals. The zh-CN translator leaves no English part in a line, except text the engine
// writes itself (the pause reason, an error, or a slow-tick alert from an older engine with no message) and glossary terms.
import assert from "node:assert/strict";
import test from "node:test";
import { ENGLISH, renderMessage, type Translate } from "../shared/i18n/render.mjs";
import {
  age, ago, capacityOverride, clock, engineHeader, engineWord, ENGINE_STATES, panelSchema, providerWord, quotaText, runPill, startedByText, untilText,
  type EngineStatus, type RunRow,
} from "../shared/panel.ts";

const NOW = Date.parse("2026-12-06T10:00:00Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const en: Translate = { message: (msg, fallback) => renderMessage("en", msg, fallback) };
const zh: Translate = { message: (msg, fallback) => renderMessage("zh-CN", msg, fallback) };

const status = (over: Record<string, unknown> = {}, panel: Record<string, unknown> | null = {}): EngineStatus =>
  ({
    host: { checkout: "/x", running: true, lastTick: at(12_000), error: null }, error: null, pauses: [], counts: { runs: 0 }, openDecisions: 0,
    panel: panel && { health: { lastTick: at(12_000), error: null }, stale: false, providers: [], attention: 0, supervisorMode: "copilot", supervisor: { online: true }, ...panel },
    ...over,
  }) as never;
const pause = (over: object = {}) => ({ id: "p", kind: "pause", at: at(3600_000), by: "alice", ...over });
const provider = (over: object = {}) => ({ name: "claude", allowed: true, running: [], pause: null, quota: null, status: null, ...over });
const quotaProvider = (name: string, pct: number) =>
  provider({ name, status: { available: false, pausePercent: 90 }, quota: { windows: [{ name: "5h", usedPercent: pct }] } });

// Each header branch, named by the key of the line.
const BRANCHES: Record<string, EngineStatus> = {
  noEngine: status({ host: null }, null),
  notTicked: status({}, { health: null }),
  tickFailed: status({ error: "snapshot: GitHub 502" }),
  noTick: status({}, { stale: true, health: { lastTick: null, error: null } }),
  staleSince: status({}, { stale: true }),
  noNewWithRuns: status({ counts: { runs: 2 }, pauses: [pause({ noNew: true, reason: "wind down", until: at(-3600_000) })] }),
  noNewNoRuns: status({ pauses: [pause({ noNew: true })] }),
  drainingOne: status({ counts: { runs: 1 }, pauses: [pause({ reason: "release" })] }),
  drainingMany: status({ counts: { runs: 3 }, pauses: [pause()] }),
  pausedUntil: status({ pauses: [pause({ until: at(-1800_000), reason: "lunch" })] }),
  stopped: status({ pauses: [pause()] }),
  stoppedHard: status({ pauses: [pause({ hard: true, reason: "freeze", stopped: [{ run: "a" }] })] }),
  stoppedMany: status({ pauses: [pause({ hard: true, stopped: [{ run: "a" }, { run: "b" }] })] }),
  providersPaused: status({}, { providers: [provider({ pause: { until: at(-1800_000), reason: "rate", by: "alice" } }), provider({ name: "codex", pause: { until: { labelled: "ship" }, by: "alice" } })] }),
  quota: status({}, { providers: [quotaProvider("claude", 92), quotaProvider("codex", 95)] }),
  quotaDetail: status({}, { providers: [provider({ status: { available: false, detail: undefined } })] }),
  missingOne: status({ openDecisions: 1 }, { supervisor: null }),
  missingMany: status({ openDecisions: 2 }, { supervisor: null }),
  missingReauth: status({}, { supervisorMode: "autopilot", supervisor: null }),
  missingPending: status({}, { supervisorMode: "autopilot", supervisor: { online: false, authorizePending: true } }),
  missingWaiting: status({}, { supervisorMode: "autopilot", supervisor: { online: false, waiting: "quota" } }),
  missingWaitingPending: status({}, { supervisorMode: "autopilot", supervisor: { online: false, waiting: "quota", authorizePending: true } }),
  running: status({}, { attention: 2 }),
  runningIdle: status({}, { supervisorMode: "idle", attention: 0 }),
  runningSeen: status({}, { supervisor: { online: false, seen: at(90_000) }, supervisorMode: "copilot" }),
  runningNone: status({}, { supervisor: null, supervisorMode: "copilot" }),
  runningSlow: status({}, { alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)", msg: { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 60 } } }] }),
  runningSlowLegacy: status({}, { alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)" }] }),
};

test("every header branch reads the same through ENGLISH and through the English catalog", () => {
  for (const [name, s] of Object.entries(BRANCHES)) {
    const plain = engineHeader(s, NOW);
    assert.deepEqual(engineHeader(s, NOW, ENGLISH), plain, name);
    assert.deepEqual(engineHeader(s, NOW, en), plain, name);
  }
});

test("the header lines keep today's English text", () => {
  const line = (name: string) => engineHeader(BRANCHES[name]!, NOW).line;
  assert.equal(line("running"), "tick 12 s ago · supervisor copilot · 2 need attention");
  assert.equal(line("drainingOne"), "draining: 1 run left · by alice · release");
  assert.equal(line("drainingMany"), "draining: 3 runs left · by alice");
  assert.equal(line("noNewNoRuns"), "no new work: finishing in-flight · by alice");
  assert.equal(line("stoppedMany"), `off since ${clock(at(3600_000), NOW)} by alice (hard off) · 2 stopped runs`);
  assert.equal(line("missingOne"), "no supervisor agent · 1 decision wait");
  assert.equal(line("missingMany"), "no supervisor agent · 2 decisions wait");
  assert.equal(line("missingWaitingPending"), "no supervisor agent · authorized · waiting for provider quota");
  assert.equal(line("runningSeen"), "tick 12 s ago · supervisor seen 2 min ago · 0 need attention");
});

test("a zh-CN header line has no English part left", () => {
  const line = (name: string) => engineHeader(BRANCHES[name]!, NOW, zh).line;
  assert.equal(line("noEngine"), "此主机上没有这个仓库的 APM 引擎");
  assert.equal(line("notTicked"), "引擎还没有在这个仓库里运行过");
  assert.match(line("tickFailed"), /^上次心跳失败：snapshot: GitHub 502 · 自 .+ 起停滞$/);
  assert.equal(line("noTick"), "已连续三个周期没有心跳");
  assert.match(line("staleSince"), /^已连续三个周期没有心跳 · 自 .+ 起停滞$/);
  assert.equal(line("running"), "心跳 12 秒前 · 监督者 copilot · 2 项需要处理");
  assert.equal(line("runningIdle"), "心跳 12 秒前 · 监督者空闲 · 0 项需要处理");
  assert.equal(line("runningSeen"), "心跳 12 秒前 · 监督者最后出现于 2 分钟前 · 0 项需要处理");
  assert.equal(line("runningSlow"), "心跳 12 秒前 · 上次心跳用时 41 秒（上限 60 秒） · 监督者 copilot · 0 项需要处理");
  assert.equal(line("runningSlowLegacy"), "心跳 12 秒前 · last tick took 41 s (limit 60 s) · 监督者 copilot · 0 项需要处理");
  assert.equal(line("runningNone"),"心跳 12 秒前 · 没有监督者 · 0 项需要处理");
  assert.equal(line("drainingOne"), "收尾中：还剩 1 个运行 · 由 alice · release");
  assert.equal(line("drainingMany"), "收尾中：还剩 3 个运行 · 由 alice");
  assert.match(line("noNewWithRuns"), /^已停止领取：只收尾进行中的任务 · 2 个运行进行中 · 由 alice · 直到 .+ · wind down$/);
  assert.equal(line("noNewNoRuns"), "已停止领取：只收尾进行中的任务 · 由 alice");
  assert.match(line("pausedUntil"), /^自 .+ 起由 alice 停用，直到 .+ · lunch$/);
  assert.match(line("stopped"), /^自 .+ 起由 alice 停用$/);
  assert.match(line("stoppedMany"), /^自 .+ 起由 alice 停用 （强制停用） · 2 个运行已停止$/);
  assert.match(line("stoppedHard"),/^自 .+ 起由 alice 停用 （强制停用） · freeze · 1 个运行已停止$/);
  assert.match(line("providersPaused"), /^所有提供方均已暂停：claude 直到 .+, codex 直到出现标签 ship · rate$/);
  assert.match(line("quota"), /^额度：claude 5h 92%, codex 5h 95%$/);
  assert.equal(line("quotaDetail"), "额度：claude 不可用");
  assert.equal(line("missingOne"), "没有监督者 Agent · 1 个决定在等待");
  assert.equal(line("missingReauth"), "没有监督者 Agent · 重新授权后启动");
  assert.equal(line("missingPending"), "没有监督者 Agent · 启动中 · 等待授权");
  assert.equal(line("missingWaiting"), "没有监督者 Agent · 等待提供方额度");
  assert.equal(line("missingWaitingPending"), "没有监督者 Agent · 已授权 · 等待提供方额度");
});

test("engine state words, ages, clock and until text", () => {
  for (const state of ENGINE_STATES) {
    assert.equal(engineWord(state), engineWord(state, en), state);
    assert.notEqual(engineWord(state, zh), engineWord(state), state);
  }
  assert.equal(engineWord("quota", zh), "已暂停（额度）");
  for (const ms of [0, 12_000, 90_000, 2 * 3600_000, 3 * 86400_000]) {
    assert.equal(age(at(ms), NOW, en), age(at(ms), NOW), String(ms));
    assert.equal(ago(at(ms), NOW, en), ago(at(ms), NOW), String(ms));
  }
  assert.equal(ago(at(12_000), NOW), "12 s ago");
  assert.equal(age(at(12_000), NOW), "12 s");
  assert.equal(age(at(3 * 86400_000), NOW, zh), "3 天");
  assert.equal(ago(at(2 * 3600_000), NOW, zh), "2 小时前");
  assert.equal(ago(null, NOW), "never");
  assert.equal(age(null, NOW), "never");
  assert.equal(ago(null, NOW, zh), "从未");
  // Today shows the time only. Another day shows the weekday, one of seven keys, never the English locale name.
  const day = at(3 * 86400_000);
  assert.equal(clock(day, NOW, en), clock(day, NOW));
  assert.match(clock(day, NOW, zh), /^周[日一二三四五六] \d\d:\d\d$/);
  assert.equal(clock(at(1000), NOW, zh), clock(at(1000), NOW));
  assert.equal(untilText(null, NOW, zh), "无期限");
  assert.equal(untilText({ labelled: "ship" }, NOW, zh), "直到出现标签 ship");
  assert.equal(untilText({ labelled: "ship" }, NOW), "until labelled ship");
  assert.equal(untilText(day, NOW, en), untilText(day, NOW));
});

test("provider, quota, capacity, run pill and started-by words", () => {
  const paused = provider({ pause: { until: at(-1000), reason: "rate", by: "alice" } });
  const cases = [quotaProvider("claude", 92), paused, provider({ allowed: false }), provider()];
  for (const x of cases) assert.deepEqual(providerWord(x as never, en), providerWord(x as never));
  assert.deepEqual(providerWord(cases[1] as never, zh), { text: "已暂停 · rate", tone: "warning" });
  assert.deepEqual(providerWord(cases[0] as never, zh), { text: "已暂停 · 额度", tone: "warning" });
  assert.deepEqual(providerWord(cases[2] as never, zh), { text: "不在配置档中", tone: "muted" });
  assert.deepEqual(providerWord(cases[3] as never, zh), { text: "已允许", tone: "success" });
  assert.deepEqual(providerWord(provider({ pause: { until: null, by: "a" } }) as never, zh), { text: "已暂停", tone: "warning" });
  assert.equal(quotaText(provider({ status: { available: false } }) as never, zh), "claude 不可用");
  assert.equal(quotaText(provider({ status: { available: false } }) as never), "claude unavailable");

  const o = { id: "o", kind: "override", at: at(0), by: "a", key: "dispatch.capacity.implementer", value: 1, until: at(-3600_000) };
  assert.equal(capacityOverride("implementer", [o as never], NOW, en), capacityOverride("implementer", [o as never], NOW));
  assert.match(capacityOverride("implementer", [o as never], NOW, zh)!, /^覆盖 → 1 直到 .+$/);
  assert.equal(capacityOverride("implementer", [{ ...o, until: null } as never], NOW, zh), "覆盖 → 1");

  for (const state of ["queued", "starting", "running", "waiting", "suspended", "lost", "no_report", "failed", "ended", "reported", "published", "recorded", "cancelled", "odd"]) {
    assert.deepEqual(runPill(state, null, en), runPill(state), state);
  }
  assert.equal(runPill("odd", null, zh).word, "odd");
  assert.equal(runPill("recorded", null, zh).word, "已完成");
  assert.equal(runPill("suspended", null, zh).word, "排队：等额度");
  const uws = (pendingResume: unknown) => ({ userWaitSuspended: { pendingResume, reason: "r", thresholdMinutes: 5, since: at(0) } }) as never;
  assert.equal(runPill("waiting", uws(null), zh).word, "等你处理（名额已释放）");
  assert.equal(runPill("waiting", uws({ answer: "x" }), zh).word, "排队：待恢复");
  assert.equal(runPill("waiting", uws(null)).word, "suspended: waiting on you");

  const by = (startedBy: unknown) => ({ startedBy }) as RunRow;
  for (const r of [by(undefined), by({ kind: "engine" }), by({ kind: "board", by: "alice" }), by({ kind: "supervisor", by: "s1" }), by({ kind: "supervisor" }), by({ kind: "cli" })]) {
    assert.equal(startedByText(r, "alice", en), startedByText(r, "alice"));
  }
  assert.equal(startedByText(by({ kind: "engine" }), null, zh), "引擎");
  assert.equal(startedByText(by({ kind: "board", by: "alice" }), "alice", zh), "你");
  assert.equal(startedByText(by({ kind: "board", by: "alice" }), "bob", zh), "alice");
  assert.equal(startedByText(by({ kind: "supervisor", by: "s1" }), null, zh), "监督者 s1");
  assert.equal(startedByText(by({ kind: "overseer" }), null, zh), "监督者");
});

test("panelSchema alerts accepts an optional msg and still accepts an alert without msg", () => {
  const withMsg = [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)", msg: { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 60 } } }];
  const withoutMsg = [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)" }];
  const noVars = [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)", msg: { key: "kit.panel.status.header.slowTick" } }];
  assert.deepEqual(panelSchema.shape.alerts.parse(withMsg), withMsg);
  assert.deepEqual(panelSchema.shape.alerts.parse(withoutMsg), withoutMsg);
  assert.deepEqual(panelSchema.shape.alerts.parse(noVars), noVars);
});

test("the zh-CN weekday of a clock follows the report zone, not the zone of the process (#2384)", () => {
  const instant = "2026-12-06T16:30:00Z"; // Sunday in UTC, Monday in Tokyo
  assert.equal(clock(instant, Date.parse("2026-12-05T10:00:00Z"), zh, "Asia/Tokyo"), "周一 01:30");
  assert.equal(clock(instant, Date.parse("2026-12-05T10:00:00Z"), zh, "UTC"), "周日 16:30");
  assert.equal(untilText(instant, Date.parse("2026-12-05T10:00:00Z"), zh, "Asia/Tokyo"), "直到 周一 01:30");
});

test("the attention count agrees with its verb: one needs, zero and two need (#2536)", () => {
  const line = (n: number, tr?: Translate) => engineHeader(status({}, { attention: n }), NOW, tr).line;
  assert.equal(line(1), "tick 12 s ago · supervisor copilot · 1 needs attention");
  assert.equal(line(0), "tick 12 s ago · supervisor copilot · 0 need attention");
  assert.equal(line(2), "tick 12 s ago · supervisor copilot · 2 need attention");
  for (const n of [0, 1, 2]) assert.equal(line(n, en), line(n, ENGLISH), `the English catalog reads like the fallback at ${n}`);
  assert.equal(line(1, zh), "心跳 12 秒前 · 监督者 copilot · 1 项需要处理");
  assert.equal(line(0, zh), "心跳 12 秒前 · 监督者 copilot · 0 项需要处理");
  assert.equal(line(2, zh), "心跳 12 秒前 · 监督者 copilot · 2 项需要处理");
});
