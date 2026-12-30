// Push rules: equal pushes collapse inside a window, and in autopilot the report pushes only what the maintainer must act on.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { endQuiesce, startQuiesce } from "../workflow/lib/engine/quiesce.mjs";
import { NOTIFY_WINDOW_MS, emitNotify, readNotifyLog, report, routeNotify } from "../workflow/lib/notify.mjs";
import { notifyCommand, notifyEmit } from "../workflow/lib/notify-command.mjs";
import { SCHEMA, validateValue } from "../shared/config-schema.mjs";
import { NOTIFY_EVENTS } from "../shared/notify-events.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { stateDir } from "../workflow/lib/state.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;

const tmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("emitNotify: the same push inside the window runs the command once, and again after the window", (t) => {
  const dir = tmp(t, "apm-notify-");
  const config = { ...base, notify: ["notify-test", "{title}", "{message}"] };
  const calls = [];
  const run = (cmd, args) => calls.push([cmd, ...args]);
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  const send = (message, opts) => emitNotify(config, "report.status", { summary: message }, opts);
  assert.equal(send("m", { dir, now: T0, run }), true);
  assert.equal(send("m", { dir, now: T0 + NOTIFY_WINDOW_MS - 1, run }), false, "inside the window");
  assert.equal(send("other", { dir, now: T0 + 1, run }), true, "another message is another key");
  assert.equal(send("m", { dir, now: T0 + NOTIFY_WINDOW_MS, run }), true, "after the window");
  assert.deepEqual(calls.map((c) => c[2]), ["m", "other", "m"]);
  // Equal text with another key (two stuck requests on one issue) is not a repeat.
  assert.equal(send("same", { dir, key: "permission:a", now: T0, run }), true);
  assert.equal(send("same", { dir, key: "permission:b", now: T0, run }), true);
  assert.equal(send("same", { dir, key: "permission:a", now: T0 + 1, run }), false);
  calls.length = 3;
  // Without a state directory every call pushes.
  assert.equal(send("m", { run }), true);
  assert.equal(send("m", { run }), true);
  assert.equal(calls.length, 5);
});

test("report: in autopilot only a maintainer-only decision pushes; copilot is unchanged", (t) => {
  const root = tmp(t, "apm-notify-report-");
  const config = { ...base, root, notify: ["notify-test", "{title}", "{message}"] };
  const gh = { openIssues: () => [], openPrs: () => [], issueItems: () => [], prItems: () => [], defaultBranch: () => "main", headAt: () => null, labeler: () => null };
  const dir = stateDir(root);
  const card = (key, maintainerOnly) => requestDecision(dir, { key, kind: "stalled", ref: { issue: 7 }, question: `Question ${key}?`, options: [{ id: "a", label: "Retry", effect: "retry" }, { id: "b", label: "Hold", effect: "hold" }], maintainerOnly }, Date.now());
  setMode(dir, "autopilot");
  card("routine", false);
  assert.equal(report(config, gh, { dryRun: true }), null, "a decision the supervisor can answer does not push");
  card("only-you", true);
  assert.match(report(config, gh, { dryRun: true }) ?? "", /APM|decision|Question/i, "a maintainer-only decision pushes");
  setMode(dir, "copilot");
  assert.ok(report(config, gh, { dryRun: true }), "copilot keeps its behavior");
});

// Variables for any event: `text` lands in the message of every template, so equal text is an equal key.
const varsOf = (text) => ({ summary: text, subject: text, msg: text, what: "PR review", why: "waits", run: "run1", role: "implementer", waitMin: 5 });

// Rules from `notifications`: channel, mode, quiet hours, merge window, rate limit.
const rules = (t, notifications = {}) => {
  const dir = tmp(t, "apm-notify-rules-");
  const config = { ...base, notify: ["notify-test", "{title}", "{message}"], notifications: { ...base.notifications, ...notifications } };
  const calls = [];
  const run = (cmd, args) => calls.push([cmd, ...args]);
  const send = (id, message, opts = {}) => emitNotify(config, id, varsOf(message), { dir, run, ...opts });
  const log = () => stateOf(dir).doc("notify").get(null)?.log ?? [];
  return { dir, calls, send, log };
};

test("emitNotify: off sends nothing, inbox records without the command, push runs it and records it", (t) => {
  const { calls, send, log } = rules(t, { events: { "report.status": { channel: "off" }, "permission.waiting": { channel: "inbox" } } });
  assert.equal(send("report.status", "a"), false);
  assert.equal(send("permission.waiting", "b"), true);
  assert.equal(calls.length, 0);
  assert.equal(send("engine.stalled", "c"), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(log().map((e) => [e.event, e.channel]), [["permission.waiting", "inbox"], ["engine.stalled", "push"]]);
  // The inbox entry holds the same branded title as the push, and the log shows it once.
  assert.deepEqual(log().map((e) => e.title), ["APM 🔑 null: run1 implementer is waiting", "APM ⏳ status"]);
});

test("emitNotify: a mode override wins over the event channel", (t) => {
  const { dir, calls, send, log } = rules(t, { events: { "permission.waiting": { channel: "push", modes: { autopilot: { channel: "inbox" } } } } });
  setMode(dir, "copilot");
  send("permission.waiting", "a");
  assert.equal(calls.length, 1, "copilot pushes");
  setMode(dir, "autopilot");
  send("permission.waiting", "b");
  assert.equal(calls.length, 1, "autopilot only records");
  assert.equal(log().at(-1).channel, "inbox");
});

test("emitNotify: quiet hours (also across midnight) turn a push into inbox", (t) => {
  const { calls, send, log } = rules(t, { quietHours: { from: "22:00", to: "07:00" } });
  assert.equal(send("report.status", "night", { now: new Date(2026, 11, 22, 23, 30).getTime() }), true);
  assert.equal(send("report.status", "early", { now: new Date(2026, 11, 23, 6, 59).getTime() }), true);
  assert.equal(calls.length, 0);
  assert.equal(send("report.status", "day", { now: new Date(2026, 11, 23, 7, 0).getTime() }), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(log().map((e) => e.channel), ["inbox", "inbox", "push"]);
  const same = rules(t, { quietHours: { from: "08:00", to: "18:00" } });
  assert.equal(same.send("report.status", "x", { now: new Date(2026, 11, 22, 12, 0).getTime() }), true);
  assert.equal(same.calls.length, 0, "a same-day window");
});

// Quiet hours read the local time of report.timeZone, not the host zone. The instants are fixed (UTC), so the test holds on any host.
test("quiet hours use report.timeZone: window ends, overnight, repeated minute, equal endpoints, null (#2382 AC-1, AC-5)", (t) => {
  const dir = tmp(t, "apm-notify-zone-");
  let n = 0;
  const channelAt = (timeZone, quietHours, iso, send = routeNotify) => {
    const config = { ...base, notify: ["notify-test", "{title}", "{message}"], report: { timeZone }, notifications: { ...base.notifications, quietHours } };
    return send(config, "report.status", varsOf("x"), { dir, now: Date.parse(iso), key: `k${n++}`, ...(send === emitNotify ? { run: () => {} } : {}) });
  };
  const tokyo = { from: "22:00", to: "07:00" }; // Tokyo is UTC+9
  assert.equal(channelAt("Asia/Tokyo", tokyo, "2026-12-22T12:59:00Z").channel, "push", "21:59 local");
  assert.equal(channelAt("Asia/Tokyo", tokyo, "2026-12-22T13:00:00Z").channel, "inbox", "the start minute is inside");
  assert.equal(channelAt("Asia/Tokyo", tokyo, "2026-12-22T21:59:00Z").channel, "inbox", "06:59 local");
  assert.equal(channelAt("Asia/Tokyo", tokyo, "2026-12-22T22:00:00Z").channel, "push", "the end minute is outside");
  const day = { from: "08:00", to: "18:00" };
  assert.equal(channelAt("Asia/Tokyo", day, "2026-12-22T00:00:00Z").channel, "inbox", "09:00 local, same-day window");
  assert.equal(channelAt("Asia/Tokyo", day, "2026-12-22T09:00:00Z").channel, "push", "18:00 local");
  // 2026-11-01 in New York: 01:30 happens twice (05:30Z in EDT, 06:30Z in EST).
  const repeated = { from: "01:30", to: "01:31" };
  assert.equal(channelAt("America/New_York", repeated, "2026-11-01T05:29:00Z").channel, "push");
  assert.equal(channelAt("America/New_York", repeated, "2026-11-01T05:30:00Z").channel, "inbox", "first copy");
  assert.equal(channelAt("America/New_York", repeated, "2026-11-01T06:30:00Z").channel, "inbox", "second copy");
  assert.equal(channelAt("America/New_York", repeated, "2026-11-01T06:31:00Z").channel, "push");
  assert.equal(channelAt("Asia/Tokyo", { from: "08:00", to: "08:00" }, "2026-12-22T23:00:00Z").channel, "push", "equal endpoints: empty");
  assert.equal(channelAt("Asia/Tokyo", null, "2026-12-22T13:00:00Z").channel, "push", "null: no quiet hours");
  // emitNotify takes the same path, and an event override still wins.
  assert.equal(channelAt("Asia/Tokyo", tokyo, "2026-12-22T13:00:00Z", emitNotify), true);
  assert.equal(readNotifyLog(dir)[0].channel, "inbox");
  assert.equal(channelAt("Asia/Tokyo", tokyo, "2026-12-22T22:00:00Z", emitNotify), true);
  assert.equal(readNotifyLog(dir)[0].channel, "push", "a later push goes out");
});

test("emitNotify: over the rate limit a push becomes inbox", (t) => {
  const { calls, send, log } = rules(t, { rateLimit: { max: 2, per: "1h" } });
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  for (const [i, m] of ["a", "b", "c"].entries()) send("report.status", m, { now: T0 + i });
  assert.equal(calls.length, 2);
  assert.deepEqual(log().map((e) => e.channel), ["push", "push", "inbox"]);
  send("report.status", "d", { now: T0 + 3_600_001 });
  assert.equal(calls.length, 3, "the limit counts a sliding window");
});

test("emitNotify: notifications.mergeWindow, global and per event, replaces the 30-minute window", (t) => {
  const { calls, send } = rules(t, { mergeWindow: "1m", events: { "report.needs-you": { mergeWindow: "2h" } } });
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  send("report.status", "m", { now: T0 });
  send("report.status", "m", { now: T0 + 59_000 });
  send("report.status", "m", { now: T0 + 60_000 });
  assert.equal(calls.length, 2, "the global window");
  send("report.needs-you", "n", { now: T0 });
  send("report.needs-you", "n", { now: T0 + 60 * 60_000 });
  assert.equal(calls.length, 3, "the event window");
});

test("emitNotify: with no notifications config every event pushes with a 30-minute window", (t) => {
  const dir = tmp(t, "apm-notify-default-");
  const config = { ...base, notify: ["notify-test", "{title}", "{message}"] };
  assert.deepEqual(base.notifications, { events: {}, quietHours: null, mergeWindow: "30m", rateLimit: null });
  const calls = [];
  const run = (cmd, args) => calls.push([cmd, ...args]);
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  for (const e of NOTIFY_EVENTS) {
    assert.equal(emitNotify(config, e.id, varsOf(e.id), { dir, run, now: T0 }), true, e.id);
    assert.equal(emitNotify(config, e.id, varsOf(e.id), { dir, run, now: T0 + NOTIFY_WINDOW_MS - 1 }), false, e.id);
    assert.equal(emitNotify(config, e.id, varsOf(e.id), { dir, run, now: T0 + NOTIFY_WINDOW_MS }), true, e.id);
  }
});

test("notifications: an unknown event id or a bad value is a validation error", () => {
  const bad = (n) => validateValue(n, SCHEMA.fields.notifications, ["notifications"]).errors;
  assert.deepEqual(bad({ events: { "report.status": { channel: "push" } } }), []);
  assert.match(bad({ events: { "report.nope": { channel: "push" } } }).join("\n"), /notifications\.events\["report\.nope"\]/);
  assert.ok(bad({ events: { "report.status": { channel: "loud" } } }).length);
  assert.ok(bad({ events: { "report.status": { modes: { night: { channel: "off" } } } } }).length);
  assert.ok(bad({ quietHours: { from: "25:00", to: "07:00" } }).length);
  assert.ok(bad({ rateLimit: { max: 0, per: "1h" } }).length);
  assert.ok(bad({ mergeWindow: "soon" }).length);
});

test("emitNotify: a call with a short window does not drop the keys of another call", (t) => {
  const { calls, send } = rules(t);
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  send("permission.still-waiting", "m", { now: T0 });
  send("report.status", "r", { now: T0 + 60_000, windowMs: 0 });
  send("permission.still-waiting", "m", { now: T0 + 120_000 });
  assert.equal(calls.length, 2, "the 30-minute key survives the report call; only the report pushed again");
  assert.match(calls[0][2], /permission to run: m\./);
  assert.equal(calls[1][2], "r");
  const short = rules(t, { events: { "report.status": { mergeWindow: "1m" } } });
  short.send("engine.stalled", "s", { now: T0 });
  short.send("report.status", "x", { now: T0 + 10 * 60_000 });
  short.send("engine.stalled", "s", { now: T0 + 11 * 60_000 });
  assert.equal(short.calls.length, 2, "a 1m event window leaves the 30m key of another event");
});

test("emitNotify: a push demoted to inbox by quiet hours still pushes later in the window", (t) => {
  const { calls, send, log } = rules(t, { quietHours: { from: "22:00", to: "07:00" } });
  assert.equal(send("supervisor.escalate", "stuck", { now: new Date(2026, 11, 23, 6, 55).getTime() }), true);
  assert.equal(calls.length, 0);
  assert.equal(send("supervisor.escalate", "stuck", { now: new Date(2026, 11, 23, 7, 5).getTime() }), true);
  assert.equal(calls.length, 1, "the push goes out after quiet hours end");
  assert.equal(send("supervisor.escalate", "stuck", { now: new Date(2026, 11, 23, 7, 6).getTime() }), false, "now it collapses");
  assert.deepEqual(log().map((e) => e.channel), ["inbox", "push"]);
});

test("emitNotify: the log records repo and ref, and readNotifyLog reads old and new entries newest first", (t) => {
  const { dir, send } = rules(t);
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  // An entry from before `repo` and `ref` existed.
  stateOf(dir).doc("notify").update(() => ({ v: 1, sent: {}, log: [{ at: T0 - 1, event: "report.status", channel: "push", title: "old", message: "old" }] }));
  send("permission.waiting", "a", { now: T0, repo: "o/r", ref: { kind: "pr", number: 7 } });
  send("report.status", "b", { now: T0 + 1 });
  const entries = readNotifyLog(dir);
  assert.deepEqual(entries.map((e) => [e.title, e.repo, e.ref]), [["APM 📊 status", null, null], ["APM 🔑 o/r: PR #7 implementer is waiting", "o/r", { kind: "pr", number: 7 }], ["old", null, null]]);
});

test("emitNotify: an inbox entry stores the branded title in en and zh-CN and runs no command", (t) => {
  for (const [language, want] of [["en", "APM ⏳ status"], ["zh-CN", "APM ⏳ 状态"]]) {
    const dir = tmp(t, "apm-notify-inbox-");
    const config = { ...base, notify: ["notify-test", "{title}", "{message}"], report: { ...base.report, language }, notifications: { ...base.notifications, events: { "engine.stalled": { channel: "inbox" } } } };
    const calls = [];
    assert.equal(emitNotify(config, "engine.stalled", { summary: "S", needs: false }, { dir, run: (...a) => calls.push(a) }), true);
    assert.deepEqual(calls, [], language);
    assert.deepEqual(readNotifyLog(dir).map((e) => [e.channel, e.title]), [["inbox", want]], language);
  }
});

test("notify log: the text and JSON output show a new title and an old title as stored", (t) => {
  const dir = tmp(t, "apm-notify-cli-");
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  stateOf(dir).doc("notify").update(() => ({ v: 1, sent: {}, log: [{ at: T0 - 1, event: "report.status", channel: "push", title: "APM status", message: "old" }] }));
  routeNotify({ ...base, notify: [] }, "pr.ready", { subject: "Fix it" }, { dir, now: T0, repo: "o/r", ref: { kind: "pr", number: 4 }, key: "k" });
  const ctx = { ctx: () => ({ config: base }), stateDir: (x) => x, primaryRoot: () => dir, repoSlug: () => "o/r" };
  const io = (json) => ({ option: () => null, flag: (f) => json && f === "--json", fail: (m) => { throw new Error(m); }, positional: () => ["log"] });
  const lines = notifyCommand("log", ctx, io(false));
  assert.equal(lines.length, 2);
  assert.ok(lines[0].endsWith("  APM ✅ Ready for approval: PR #4 Fix it"), lines[0]);
  assert.ok(lines[1].endsWith("  APM status: old"), lines[1]);
  assert.deepEqual(JSON.parse(notifyCommand("log", ctx, io(true))[0]).map((e) => e.title), ["APM ✅ Ready for approval", "APM status"]);
});

test("emitNotify: the command gets only the expanded title and message", (t) => {
  const { calls, send } = rules(t);
  send("permission.still-waiting", "m", { repo: "o/r", ref: { kind: "issue", number: 5 } });
  assert.deepEqual(calls, [["notify-test", "APM ⏰ o/r: #5 implementer is still waiting", "#5 implementer has waited 5m for permission to run: m. It keeps waiting until you answer."]]);
});

test("routeNotify: records a push without running the command, even with no notify command", (t) => {
  const dir = tmp(t, "apm-notify-route-");
  const config = { ...base, notify: [] };
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  const vars = { subject: "Fix it" };
  const ref = { kind: "pr", number: 4 };
  assert.deepEqual(routeNotify(config, "pr.ready", vars, { dir, now: T0, repo: "o/r", ref, key: "k1" }), { channel: "push", title: "APM ✅ Ready for approval", message: "PR #4 Fix it" });
  assert.equal(routeNotify(config, "pr.ready", vars, { dir, now: T0 + 1, repo: "o/r", ref, key: "k1" }).channel, null, "the same key collapses");
  assert.deepEqual(readNotifyLog(dir).map((e) => [e.event, e.channel, e.repo, e.ref]), [["pr.ready", "push", "o/r", ref]]);
  assert.throws(() => routeNotify(config, "nope", {}, { dir }), /unknown notify event/);
});

test("emitNotify and routeNotify: render in config.report.language (en, zh-CN, unknown tag) and pass summaries through", (t) => {
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  const withLang = (language) => ({ ...base, notify: ["notify-test", "{title}", "{message}"], report: { ...base.report, language } });

  // Kit event via emitNotify: en, zh-CN, unknown tag ("xx" -> English).
  const runFor = (language, eventId, vars, opts = {}) => {
    const calls = [];
    emitNotify(withLang(language), eventId, vars, { run: (_cmd, args) => calls.push(args), ...opts });
    return calls[0];
  };
  const permVars = { run: "r1", role: "implementer", waitMin: 5, subject: "git push" };
  const permOpts = { repo: "o/r", ref: { kind: "pr", number: 7 } };
  assert.deepEqual(runFor("en", "permission.waiting", permVars, permOpts), [
    "APM 🔑 o/r: PR #7 implementer is waiting",
    "PR #7 implementer has waited 5m for permission to run: git push",
  ]);
  assert.deepEqual(runFor("zh-CN", "permission.waiting", permVars, permOpts), [
    "APM 🔑 o/r：PR #7 implementer 正在等待",
    "PR #7 implementer 已等待 5 分钟获取运行权限：git push",
  ]);
  assert.deepEqual(runFor("xx", "permission.waiting", permVars, permOpts), [
    "APM 🔑 o/r: PR #7 implementer is waiting",
    "PR #7 implementer has waited 5m for permission to run: git push",
  ]);

  // Summaries pass through unchanged under zh-CN.
  assert.deepEqual(runFor("zh-CN", "report.needs-you", { summary: "1 PR awaiting review" }), ["APM 🔔 需要你处理", "1 PR awaiting review"]);
  assert.deepEqual(runFor("zh-CN", "report.status", { summary: "All quiet" }), ["APM 📊 状态", "All quiet"]);
  assert.deepEqual(runFor("zh-CN", "engine.stalled", { summary: "Engine has not ticked", needs: true }), ["APM ⏳ 需要你处理", "Engine has not ticked"]);

  // Board event via routeNotify: en, zh-CN, unknown tag ("xx" -> English).
  const dir = tmp(t, "apm-notify-lang-");
  const ref = { kind: "pr", number: 4 };
  assert.deepEqual(
    routeNotify(withLang("en"), "pr.ready", { subject: "Fix it" }, { dir, now: T0, repo: "o/r", ref, key: "k-en" }),
    { channel: "push", title: "APM ✅ Ready for approval", message: "PR #4 Fix it" },
  );
  assert.deepEqual(
    routeNotify(withLang("zh-CN"), "pr.ready", { subject: "Fix it" }, { dir, now: T0 + 1, repo: "o/r", ref, key: "k-zh" }),
    { channel: "push", title: "APM ✅ 待批准", message: "PR #4 Fix it" },
  );
  assert.deepEqual(
    routeNotify(withLang("xx"), "pr.ready", { subject: "Fix it" }, { dir, now: T0 + 2, repo: "o/r", ref, key: "k-xx" }),
    { channel: "push", title: "APM ✅ Ready for approval", message: "PR #4 Fix it" },
  );
});

test("routeNotify: a channel from the rules: off records nothing, inbox records, push records", (t) => {
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  for (const [event, channel] of [["pr.ready", "off"], ["pr.merged", "inbox"], ["issue.blocked", "push"]]) {
    const dir = tmp(t, "apm-notify-route-");
    const config = { ...base, notifications: { ...base.notifications, events: { [event]: { channel } } } };
    const ref = { kind: event === "issue.blocked" ? "issue" : "pr", number: 9 };
    assert.equal(routeNotify(config, event, { subject: "T" }, { dir, now: T0, ref }).channel, channel, event);
    assert.equal(readNotifyLog(dir).length, channel === "off" ? 0 : 1, event);
  }
});

test("notify emit: prints the channel, records the entry, and never runs the notify command", (t) => {
  const dir = tmp(t, "apm-notify-emit-");
  const marker = path.join(dir, "ran");
  const config = { ...base, notify: ["touch", marker] };
  const fail = (m) => { throw new Error(m); };
  const out = notifyEmit(config, "issue.blocked", { dir, repo: "o/r", vars: JSON.stringify({ subject: "T", needed: "Reply A" }), ref: "issue:5", key: "k", json: true, fail });
  assert.deepEqual(JSON.parse(out), { channel: "push", title: "APM ⛔ Blocked", message: "#5 Reply A" });
  assert.equal(fs.existsSync(marker), false);
  assert.equal(notifyEmit(config, "issue.blocked", { dir, repo: "o/r", vars: "{}", ref: "issue:5", key: "k", json: false, fail }), "collapsed");
  assert.deepEqual(readNotifyLog(dir).map((e) => [e.event, e.ref]), [["issue.blocked", { kind: "issue", number: 5 }]]);
  assert.throws(() => notifyEmit(config, "pr.ready", { dir, vars: "[1]", fail }), /JSON object/);
  assert.throws(() => notifyEmit(config, "pr.ready", { dir, vars: "{}", ref: "x:1", fail }), /--ref/);
  assert.throws(() => notifyEmit(config, "nope", { dir, vars: "{}", fail }), /unknown notify event/);
  assert.throws(() => notifyEmit(config, undefined, { dir, fail }), /notify emit/);
});

// Each reload test has a state home of its own: the machine-wide marker sits beside the repositories' state directories.
function stopped(t, { notify = false } = {}) {
  const home = tmp(t, "apm-notify-reload-state-");
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = home;
  t.after(() => (saved === undefined ? delete process.env.XDG_STATE_HOME : (process.env.XDG_STATE_HOME = saved)));
  const gh = { openIssues: () => [], openPrs: () => [], issueItems: () => [], prItems: () => [], defaultBranch: () => "main", headAt: () => null, labeler: () => null };
  const repo = (prefix) => {
    const root = tmp(t, prefix);
    const config = { ...base, root, ...(notify ? { notify: ["notify-test", "{title}", "{message}"] } : {}) };
    const dir = stateDir(root);
    return { config, dir, ticked: (at) => stateOf(dir).doc("health").set({ lastTick: new Date(at).toISOString(), intervalSeconds: 30 }) };
  };
  const calls = { reloads: 0 };
  const run = (r, now, more = {}) => report(r.config, more.gh ?? gh, { now, reloadPlugin: () => { calls.reloads++; }, ...more });
  return { repo, calls, run };
}
const T0 = Date.parse("2026-12-23T14:20:51Z");
const MIN = 60_000;

test("report: a stopped engine is noted on the first look and reloaded on the second, once for each stopped period", (t) => {
  const { repo, calls, run } = stopped(t);
  const r = repo("apm-notify-reload-");
  assert.equal(run(r, T0), null, "an engine that never ticked is not reloaded");
  r.ticked(T0);
  assert.equal(run(r, T0 + 5 * MIN), null, "silent for less than 10 minutes");
  assert.equal(run(r, T0 + 11 * MIN), null, "the first look only notes the stale tick (a machine that just woke)");
  assert.match(run(r, T0 + 21 * MIN, { dryRun: true }), /would reload the APM plugin/);
  assert.equal(calls.reloads, 0, "a dry run reloads nothing");
  assert.match(run(r, T0 + 21 * MIN), /has not ticked since 2026-12-23T14:20:51.000Z: reloaded the APM plugin/);
  assert.equal(calls.reloads, 1);
  assert.equal(run(r, T0 + 31 * MIN), null, "the same stopped period is not reloaded again");
  assert.equal(run(r, T0 + 90 * MIN), null);
  assert.equal(calls.reloads, 1);

  r.ticked(T0 + 100 * MIN);
  assert.equal(run(r, T0 + 101 * MIN), null, "the engine ticks again");
  assert.equal(run(r, T0 + 115 * MIN), null, "a new stopped period: first look");
  const failing = () => { throw Object.assign(new Error("Command failed: paseo plugin reload apm"), { stderr: "daemon not running\nmore" }); };
  assert.match(run(r, T0 + 125 * MIN, { reloadPlugin: failing }), /could not reload the APM plugin \(daemon not running\): run paseo plugin reload apm/);
  assert.equal(run(r, T0 + 135 * MIN, { reloadPlugin: failing }), null, "a failed reload is also once for the period");
});

test("report: a tick between the two looks means no reload", (t) => {
  const { repo, calls, run } = stopped(t);
  const r = repo("apm-notify-reload-woke-");
  r.ticked(T0);
  assert.equal(run(r, T0 + 8 * 60 * MIN), null, "first look after a night asleep");
  r.ticked(T0 + 8 * 60 * MIN + 30_000);
  assert.equal(run(r, T0 + 8 * 60 * MIN + 10 * MIN), null);
  assert.equal(calls.reloads, 0);
});

test("report: the reload does not wait for GitHub, and it has its own notification beside a summary", (t) => {
  const { repo, calls, run } = stopped(t, { notify: true });
  const r = repo("apm-notify-reload-gh-");
  r.ticked(T0);
  const down = { openIssues: () => { throw new Error("gh: could not resolve host"); } };
  assert.throws(() => run(r, T0 + 11 * MIN, { gh: down }), /could not resolve host/);
  assert.throws(() => run(r, T0 + 21 * MIN, { gh: down }), /could not resolve host/);
  assert.equal(calls.reloads, 1, "reloaded before the scan failed");
  assert.deepEqual(readNotifyLog(r.dir).map((e) => [e.event, /reloaded the APM plugin/.test(e.message)]), [["engine.stalled", true]]);
});

test("report: one plugin serves every repository, so two repositories reload it once", (t) => {
  const { repo, calls, run } = stopped(t);
  const [a, b] = [repo("apm-notify-reload-a-"), repo("apm-notify-reload-b-")];
  a.ticked(T0);
  b.ticked(T0);
  for (const r of [a, b]) assert.equal(run(r, T0 + 11 * MIN), null);
  assert.match(run(a, T0 + 21 * MIN), /reloaded the APM plugin/);
  assert.equal(run(b, T0 + 21 * MIN + 5000), null, "the other repository's job finds the reload of a moment ago");
  assert.equal(calls.reloads, 1);
});

test("report: no reload while a quiesce marker holds the engine, or with schedule.reloadStalledPlugin off", (t) => {
  const { repo, calls, run } = stopped(t);
  const r = repo("apm-notify-reload-off-");
  r.ticked(T0);
  assert.equal(run(r, T0 + 11 * MIN), null);
  const later = T0 + 21 * MIN;
  startQuiesce(r.dir, { now: later - MIN });
  assert.equal(run(r, later), null);
  endQuiesce(r.dir);
  // The hot update has just lifted the marker and reloaded the plugin: the look before the window does not count.
  assert.equal(run(r, later + 1000), null, "the first look after the quiet window");
  assert.equal(run(r, later + 30_000), null, "too soon after it for the new engine to have ticked");
  const off = { ...r, config: { ...r.config, schedule: { ...r.config.schedule, reloadStalledPlugin: false } } };
  assert.equal(run(off, later + 10 * MIN), null);
  assert.equal(calls.reloads, 0);
  assert.ok(run(r, later + 10 * MIN), "still no tick ten minutes after the window: the engine is stopped");
  assert.equal(calls.reloads, 1);
});

test("report: an engine that ticks again after a hot update is not reloaded", (t) => {
  const { repo, calls, run } = stopped(t);
  const r = repo("apm-notify-reload-hot-");
  r.ticked(T0);
  startQuiesce(r.dir, { now: T0 + MIN });
  assert.equal(run(r, T0 + 11 * MIN), null);
  endQuiesce(r.dir);
  assert.equal(run(r, T0 + 12 * MIN), null);
  r.ticked(T0 + 12 * MIN + 20_000);
  assert.equal(run(r, T0 + 22 * MIN), null);
  assert.equal(calls.reloads, 0);
});
