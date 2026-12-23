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
import { notifyEmit } from "../workflow/lib/notify-command.mjs";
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
  assert.deepEqual(entries.map((e) => [e.title, e.repo, e.ref]), [["APM status", null, null], ["o/r: PR #7 implementer is waiting", "o/r", { kind: "pr", number: 7 }], ["old", null, null]]);
});

test("emitNotify: the command gets only the expanded title and message", (t) => {
  const { calls, send } = rules(t);
  send("permission.still-waiting", "m", { repo: "o/r", ref: { kind: "issue", number: 5 } });
  assert.deepEqual(calls, [["notify-test", "o/r: #5 implementer is still waiting", "#5 implementer has waited 5m for permission to run: m. It keeps waiting until you answer."]]);
});

test("routeNotify: records a push without running the command, even with no notify command", (t) => {
  const dir = tmp(t, "apm-notify-route-");
  const config = { ...base, notify: [] };
  const T0 = Date.parse("2026-12-22T10:00:00Z");
  const vars = { subject: "Fix it" };
  const ref = { kind: "pr", number: 4 };
  assert.deepEqual(routeNotify(config, "pr.ready", vars, { dir, now: T0, repo: "o/r", ref, key: "k1" }), { channel: "push", title: "Ready for approval", message: "PR #4 Fix it" });
  assert.equal(routeNotify(config, "pr.ready", vars, { dir, now: T0 + 1, repo: "o/r", ref, key: "k1" }).channel, null, "the same key collapses");
  assert.deepEqual(readNotifyLog(dir).map((e) => [e.event, e.channel, e.repo, e.ref]), [["pr.ready", "push", "o/r", ref]]);
  assert.throws(() => routeNotify(config, "nope", {}, { dir }), /unknown notify event/);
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
  assert.deepEqual(JSON.parse(out), { channel: "push", title: "Blocked", message: "#5 Reply A" });
  assert.equal(fs.existsSync(marker), false);
  assert.equal(notifyEmit(config, "issue.blocked", { dir, repo: "o/r", vars: "{}", ref: "issue:5", key: "k", json: false, fail }), "collapsed");
  assert.deepEqual(readNotifyLog(dir).map((e) => [e.event, e.ref]), [["issue.blocked", { kind: "issue", number: 5 }]]);
  assert.throws(() => notifyEmit(config, "pr.ready", { dir, vars: "[1]", fail }), /JSON object/);
  assert.throws(() => notifyEmit(config, "pr.ready", { dir, vars: "{}", ref: "x:1", fail }), /--ref/);
  assert.throws(() => notifyEmit(config, "nope", { dir, vars: "{}", fail }), /unknown notify event/);
  assert.throws(() => notifyEmit(config, undefined, { dir, fail }), /notify emit/);
});

test("report: an engine silent for 10 minutes gets one plugin reload for each stopped period", (t) => {
  const root = tmp(t, "apm-notify-reload-");
  const config = { ...base, root };
  const gh = { openIssues: () => [], openPrs: () => [], issueItems: () => [], prItems: () => [], defaultBranch: () => "main", headAt: () => null, labeler: () => null };
  const dir = stateDir(root);
  const T0 = Date.parse("2026-12-23T14:20:51Z");
  const ticked = (at) => stateOf(dir).doc("health").set({ lastTick: new Date(at).toISOString(), intervalSeconds: 30 });
  let reloads = 0;
  const run = (now, more = {}) => report(config, gh, { now, reloadPlugin: () => { reloads++; }, ...more });

  assert.equal(run(T0), null, "an engine that never ticked is not reloaded");
  ticked(T0);
  assert.equal(run(T0 + 5 * 60_000), null, "silent for less than 10 minutes");
  assert.match(run(T0 + 11 * 60_000, { dryRun: true }), /would reload the APM plugin/);
  assert.equal(reloads, 0, "a dry run reloads nothing");
  assert.match(run(T0 + 11 * 60_000), /has not ticked since 2026-12-23T14:20:51.000Z: reloaded the APM plugin/);
  assert.equal(reloads, 1);
  assert.equal(run(T0 + 30 * 60_000), null, "the same stopped period is not reloaded again");
  assert.equal(reloads, 1);

  ticked(T0 + 40 * 60_000);
  assert.equal(run(T0 + 41 * 60_000), null, "the engine ticks again");
  assert.match(run(T0 + 55 * 60_000, { reloadPlugin: () => { throw new Error("paseo: not found\nmore"); } }), /could not reload the APM plugin \(paseo: not found\): run paseo plugin reload apm/);
});

test("report: no reload while a quiesce marker holds the engine, or with schedule.reloadStalledPlugin off", (t) => {
  const root = tmp(t, "apm-notify-reload-off-");
  const config = { ...base, root };
  const gh = { openIssues: () => [], openPrs: () => [], issueItems: () => [], prItems: () => [], defaultBranch: () => "main", headAt: () => null, labeler: () => null };
  const dir = stateDir(root);
  const T0 = Date.parse("2026-12-23T14:20:51Z");
  stateOf(dir).doc("health").set({ lastTick: new Date(T0).toISOString(), intervalSeconds: 30 });
  let reloads = 0;
  const reloadPlugin = () => { reloads++; };
  const later = T0 + 12 * 60_000;
  startQuiesce(dir, { now: later - 60_000 });
  assert.equal(report(config, gh, { now: later, reloadPlugin }), null);
  endQuiesce(dir);
  assert.equal(report({ ...config, schedule: { ...config.schedule, reloadStalledPlugin: false } }, gh, { now: later, reloadPlugin }), null);
  assert.equal(reloads, 0);
  assert.ok(report(config, gh, { now: later, reloadPlugin }));
  assert.equal(reloads, 1);
});
