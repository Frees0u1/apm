// The supervisor event ledger: event ids in brief lines, `apm-flow supervisor ack`, redelivery of an unacked event, idle
// auto-ack, write safety against a concurrent ack, restart and old-format migration (workflow/spec/supervisor.md section 4).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { recordQuotaRejection } from "../workflow/lib/engine/recovery.mjs";
import { briefSupervisor, supervisorChoice } from "../workflow/lib/engine/supervisor-agent.mjs";
import {
  ACK_TOMBSTONE_MS,
  ackQuietPeriod,
  ackSupervisorEvents,
  commitSupervisorDelivery,
  evaluateSupervisor,
  formatEventLines,
} from "../workflow/lib/engine/supervisor.mjs";
import { createRun } from "../workflow/lib/engine/runs.mjs";
import { filesState, stateOf } from "../workflow/lib/engine/state/index.mjs";
import { recordSupervisorOutcome, SUPERVISOR_OUTCOME_KEEP_MS } from "../workflow/lib/engine/supervisor-status.mjs";
import { runSupervisorCli } from "../workflow/lib/supervisor-cli.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import { claimSession, editSession, readSession } from "../workflow/lib/supervisor-session.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-15T10:00:00Z");
const WINDOW = 3_600_000;
// With the defaults (3 deliveries in 60 min) the second delivery is due 1/7 of the window after the first, the third 3/7.
const RETRY = Math.ceil(WINDOW / 7);
const THIRD = Math.ceil((3 * WINDOW) / 7);

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-ack-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const engineOf = (dir, now = () => T0) => ({ dir, config: { ...base, root: dir }, repo: "acme/widgets", now });
const panel = { providers: [], paused: [], permissions: [], decisions: [], stalls: [], toApprove: [], queued: [], runs: [] };
const snapOf = (...blocked) => ({ issues: blocked.map((number) => ({ number, labels: ["Blocked"] })), prs: [] });
const ev = (e, snap, mode, now) => evaluateSupervisor(e, { panel, snap, mode, now });
const ledgerOn = (dir) => stateOf(dir).doc("supervisor").get().ledger;

test("brief lines start with the event id and a redelivered line says so", () => {
  const events = [{ key: "abc", kind: "blocked", msg: "blocked #5" }, { key: "def", kind: "permission", msg: "permission", fact: { run: "r1", request: "p1" } }];
  const lines = formatEventLines(events, { def: { deliveries: ["2026-12-15T10:00:00.000Z"] } });
  assert.equal(lines[0], "[abc] blocked #5");
  assert.match(lines[1], /^\[def\] \(already delivered: ack if handled/);
  assert.match(lines[1], /permission \{"run":"r1","request":"p1"\}$/);
});

test("ack records at, by and reason under the lock, keeps the first ack, accepts an unknown id and appends an event", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const first = ev(e, snapOf(5), "autopilot", T0);
  const [{ key }] = first.fresh;
  const st = stateOf(dir);

  assert.deepEqual(ackSupervisorEvents(st, [key, "never-seen"], { by: "supervisor:a1", reason: "handled", now: T0 + 1 }), { acked: [key], already: [], unknown: ["never-seen"] });
  const item = ledgerOn(dir)[key];
  assert.deepEqual(item.acked, { at: new Date(T0 + 1).toISOString(), by: "supervisor:a1", reason: "handled" });
  assert.equal(item.kind, "blocked");

  const again = ackSupervisorEvents(st, [key], { by: "someone", reason: "later", now: T0 + 2 });
  assert.deepEqual(again, { acked: [], already: [key], unknown: [] });
  assert.equal(ledgerOn(dir)[key].acked.by, "supervisor:a1", "the first ack stays");
  assert.equal(readEvents(dir).filter((x) => x.kind === "supervisor.ack").length, 1, "an ack that changes nothing adds no event");
  assert.ok(ledgerOn(dir)["never-seen"].acked, "an unknown id is a tombstone");
});

test("a tombstone applies when its event appears later, and is dropped after its wait", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const live = ev(e, snapOf(5), "autopilot", T0).fresh[0].key;
  ackSupervisorEvents(stateOf(dir), [live], { by: "x", now: T0 });
  // The event of the second blocked issue is acked before the engine has seen it.
  const probe = ev(engineOf(tmp(t)), snapOf(6), "autopilot", T0).fresh[0].key;
  ackSupervisorEvents(stateOf(dir), [probe], { by: "x", now: T0 + 1 });
  const next = ev(e, snapOf(5, 6), "autopilot", T0 + 2);
  assert.deepEqual(next.fresh, [], "the acked event is not delivered");
  // A tombstone no event claims is dropped after ACK_TOMBSTONE_MS.
  ackSupervisorEvents(stateOf(dir), ["ghost"], { by: "x", now: T0 + 3 });
  ev(e, snapOf(5, 6), "autopilot", T0 + 4);
  assert.ok(ledgerOn(dir).ghost);
  ev(e, snapOf(5, 6), "autopilot", T0 + 4 + ACK_TOMBSTONE_MS);
  assert.equal(ledgerOn(dir).ghost, undefined);
});

test("an acked event is never delivered again; an unacked one is delivered again after the wait, up to the cap", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const snap = snapOf(5, 6);
  const one = ev(e, snap, "autopilot", T0);
  assert.equal(one.fresh.length, 2);
  commitSupervisorDelivery(e, one.state, one.fresh, T0);
  assert.equal(ev(e, snap, "autopilot", T0 + 1000).fresh.length, 0, "not due before the wait");

  const [a, b] = one.fresh.map((x) => x.key);
  ackSupervisorEvents(stateOf(dir), [a], { by: "supervisor:a1", now: T0 + 2000 });
  const second = ev(e, snap, "autopilot", T0 + RETRY + 1);
  assert.deepEqual(second.fresh.map((x) => x.key), [b], "only the unacked event comes again");
  assert.match(formatEventLines(second.fresh, second.state.ledger)[0], /already delivered/);
  commitSupervisorDelivery(e, second.state, second.fresh, T0 + RETRY + 1);
  assert.equal(ev(e, snap, "autopilot", T0 + 2 * RETRY + 10).fresh.length, 0, "the third delivery is not due before 3/7 of the window");
  // Retired when it leaves the live view; a key that returns is a new item.
  ev(e, snapOf(6), "autopilot", T0 + 3 * RETRY);
  assert.equal(ledgerOn(dir)[a], undefined);
  assert.ok(ev(e, snap, "autopilot", T0 + 4 * RETRY).fresh.some((x) => x.key === a), "the returned key is a new item and is delivered");
});

test("an ack written between evaluate and commit survives the commit", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const one = ev(e, snapOf(5), "autopilot", T0);
  ackSupervisorEvents(stateOf(dir), [one.fresh[0].key], { by: "supervisor:a1", reason: "handled while the brief was in flight", now: T0 + 5 });
  commitSupervisorDelivery(e, one.state, one.fresh, T0 + 10);
  const item = ledgerOn(dir)[one.fresh[0].key];
  assert.equal(item.acked.by, "supervisor:a1");
  assert.equal(item.deliveries.length, 1);
});

test("an engine restart delivers an acked event no second time", (t) => {
  const dir = tmp(t);
  const snap = snapOf(5);
  const one = ev(engineOf(dir), snap, "autopilot", T0);
  commitSupervisorDelivery(engineOf(dir), one.state, one.fresh, T0);
  ackSupervisorEvents(stateOf(dir), [one.fresh[0].key], { by: "supervisor:a1", now: T0 + 1 });
  const restarted = engineOf(dir, () => T0 + 10 * RETRY);
  assert.deepEqual(ev(restarted, snap, "autopilot", T0 + 10 * RETRY).fresh, []);
});

test("idle mode acks the live events; after a switch only an event with a new key is delivered", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const e = { ...engineOf(dir), backends: { memory: mem }, launcher: { backend: "memory" } };
  setMode(dir, "idle", { by: "alice", now: T0 });
  await briefSupervisor(e, { snap: snapOf(5), panel });
  const [item] = Object.values(ledgerOn(dir));
  assert.deepEqual({ kind: item.kind, by: item.acked.by, reason: item.acked.reason }, { kind: "blocked", by: "engine", reason: "idle" });

  setMode(dir, "autopilot", { by: "alice", now: T0 + 1000 });
  assert.deepEqual(ev(e, snapOf(5), "autopilot", T0 + 2000).fresh, [], "the backlog is not briefed");
  const fresh = ev(e, snapOf(5, 6), "autopilot", T0 + 3000).fresh;
  assert.deepEqual(fresh.map((x) => x.msg), ["blocked #6"], "a new event is delivered");
});

test("a supervisor.json in the old seen/items format migrates without a backlog brief and keeps its leases", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const snap = snapOf(5, 6);
  const keys = ev(engineOf(tmp(t)), snap, "autopilot", T0).fresh.map((x) => x.key);
  stateOf(dir).doc("supervisor").set({ quota: { mode: "active", until: 0 }, idleSince: null, seen: [keys[0]], items: { [keys[1]]: { kind: "blocked", attempts: 1, sent: T0, first: T0 } }, reverified: {} });
  assert.deepEqual(ev(e, snap, "autopilot", T0 + 1000).fresh, [], "the seen event is not briefed and the lease is not due yet");
  const ledger = ledgerOn(dir);
  assert.equal(ledger[keys[0]].acked.reason, "migrated");
  assert.equal(ledger[keys[1]].deliveries.length, 1);
  assert.equal(stateOf(dir).doc("supervisor").get().seen, undefined);
  assert.deepEqual(ev(e, snap, "autopilot", T0 + RETRY + 1).fresh.map((x) => x.key), [keys[1]], "the lease is due again after its wait");
});

test("apm-flow supervisor ack records the ids, tells the ones acked already and always succeeds", (t) => {
  const dir = tmp(t);
  const one = ev(engineOf(dir), snapOf(5), "autopilot", T0);
  const [{ key }] = one.fresh;
  const out = [];
  const run = (rest, extra = {}) => runSupervisorCli({
    sub: "ack", rest, root: dir, dir, paseoAgentId: "agent-1",
    flag: () => false, option: (k, d) => (k === "--reason" ? "handled" : d),
    fail: (m) => { throw new Error(m); }, ctx: () => ({ config: base }), print: (s) => out.push(s), errPrint: () => {}, ...extra,
  });
  run([key, "--reason", "handled"]);
  assert.equal(out[0], `acked: ${key}; already acked: none`);
  assert.deepEqual(ledgerOn(dir)[key].acked.by, "supervisor:agent-1");
  run([key, "nope"]);
  assert.equal(out[1], `acked: none; already acked: ${key}; no such event now (kept 10 min): nope`);
  assert.throws(() => run([]), /supervisor ack <id\.\.\.>/);
});

test("a replaced supervisor session is not briefed about an acked event", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const e = { ...engineOf(dir), backends: { memory: mem }, launcher: { backend: "memory" } };
  const snap = snapOf(5);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap, panel });
  assert.equal(first.created, true);
  const [id] = Object.keys(ledgerOn(dir));
  ackSupervisorEvents(stateOf(dir), [id], { by: "supervisor:a1", now: T0 + 1 });

  // The agent is gone: its replacement starts empty and must not hear about the acked event.
  editSession(dir, (cur) => ({ ...cur, agent: null, previousAgent: cur.agent }), T0 + 2);
  const later = engineOf(dir, () => T0 + 10 * RETRY);
  assert.equal(await briefSupervisor({ ...later, backends: { memory: mem }, launcher: { backend: "memory" } }, { snap, panel }), null);
});

test("a copilot tick keeps the ledger entries of events only autopilot selects, acks included", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const head = "551807ead57cfd97206e24e630bec1818c44b158";
  const run = { v: 2, run: "7685ab37bf02", ref: { issue: 1, pr: 8 }, times: { admitted: new Date(T0 - 7000).toISOString() }, role: "verifier", state: "recorded", targetHead: head, result: { status: "pass", head } };
  const reviewPanel = { ...panel, providers: [{ name: "p1", status: { available: true } }], runs: [run], toApprove: [{ pr: 8, head: head.slice(0, 7) }] };
  const snap = { prs: [{ number: 8, complete: true, headRefOid: head, labels: [] }], issues: [] };
  const at = (mode, now) => evaluateSupervisor(e, { panel: reviewPanel, snap, mode, now });

  const first = at("autopilot", T0);
  assert.deepEqual(first.fresh.map((x) => x.kind), ["review"]);
  const [id] = first.fresh.map((x) => x.key);
  ackSupervisorEvents(stateOf(dir), [id], { by: "supervisor:a1", now: T0 + 1 });

  at("copilot", T0 + 2);
  assert.ok(ledgerOn(dir)[id]?.acked, "the copilot tick did not retire the acked review");
  assert.equal(readEvents(dir).filter((x) => x.kind === "supervisor.retired").length, 0);
  assert.deepEqual(at("autopilot", T0 + 10 * RETRY).fresh, [], "back in autopilot the acked review is not briefed again");
});

const deadLines = (dir) => stateOf(dir).deadLetters.list();
const withDelivery = (dir, delivery) => ({ ...engineOf(dir), config: { ...base, root: dir, supervisor: { ...base.supervisor, delivery } } });
const deliver = (e, snap, mode, now) => {
  const r = ev(e, snap, mode, now);
  commitSupervisorDelivery(e, r.state, r.fresh, now);
  return r;
};

test("an unacked event is delivered 3 times with growing pauses, then written once to the dead-letter log", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const snap = snapOf(5);
  const times = [];
  for (const at of [0, RETRY - 1, RETRY, 2 * RETRY, THIRD - 1, THIRD, WINDOW - 1]) {
    if (deliver(e, snap, "autopilot", T0 + at).fresh.length) times.push(at);
  }
  assert.deepEqual(times, [0, RETRY, THIRD], "three deliveries; each pause is twice the one before");
  assert.equal(deadLines(dir).length, 0, "no log line before the window ends");

  assert.deepEqual(deliver(e, snap, "autopilot", T0 + WINDOW).fresh, []);
  const [line, ...more] = deadLines(dir);
  assert.equal(more.length, 0);
  const [id] = Object.keys(ledgerOn(dir));
  assert.equal(line.id, id);
  assert.equal(line.kind, "blocked");
  assert.deepEqual(line.subject, { issue: 5 });
  assert.equal(line.deliveries.length, 3);
  assert.equal(line.deadAt, new Date(T0 + WINDOW).toISOString());
  assert.equal(line.lastError, "no ack after 3 deliveries in 60 min");
  assert.equal(readEvents(dir).filter((x) => x.kind === "supervisor.dead-letter").length, 1);

  for (const at of [WINDOW + 1, 2 * WINDOW, 10 * WINDOW]) assert.deepEqual(deliver(e, snap, "autopilot", T0 + at).fresh, []);
  assert.equal(deadLines(dir).length, 1, "later ticks write no more lines");
});

test("supervisor.delivery changes the count and the window; fewer deliveries than the cap still die at the window end", (t) => {
  const dir = tmp(t);
  const e = withDelivery(dir, { maxDeliveries: 2, windowMinutes: 30 });
  const snap = snapOf(5);
  const third = (30 * 60_000) / 3; // with 2 deliveries the second is due at 1/3 of the window
  assert.equal(deliver(e, snap, "autopilot", T0).fresh.length, 1);
  assert.equal(deliver(e, snap, "autopilot", T0 + third - 1).fresh.length, 0);
  assert.equal(deliver(e, snap, "autopilot", T0 + third).fresh.length, 1);
  assert.equal(deliver(e, snap, "autopilot", T0 + 30 * 60_000 - 1).fresh.length, 0, "the cap of 2 holds");
  assert.equal(deadLines(dir).length, 0);
  deliver(e, snap, "autopilot", T0 + 30 * 60_000);
  assert.equal(deadLines(dir)[0].lastError, "no ack after 2 deliveries in 30 min");

  // One delivery, then a log write at the window end.
  const dir1 = tmp(t);
  const e1 = withDelivery(dir1, { maxDeliveries: 1, windowMinutes: 10 });
  assert.equal(deliver(e1, snap, "autopilot", T0).fresh.length, 1);
  assert.equal(deliver(e1, snap, "autopilot", T0 + 9 * 60_000).fresh.length, 0);
  deliver(e1, snap, "autopilot", T0 + 10 * 60_000);
  assert.equal(deadLines(dir1).length, 1);
});

test("an event acked before its window ends is no dead letter, and idle mode writes none", async (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const snap = snapOf(5);
  const one = deliver(e, snap, "autopilot", T0);
  ackSupervisorEvents(stateOf(dir), [one.fresh[0].key], { by: "supervisor:a1", now: T0 + 1 });
  deliver(e, snap, "autopilot", T0 + WINDOW + 1);
  assert.equal(deadLines(dir).length, 0);

  const idleDir = tmp(t);
  const ie = { ...engineOf(idleDir), backends: { memory: memoryBackend() }, launcher: { backend: "memory" } };
  deliver(ie, snap, "autopilot", T0);
  setMode(idleDir, "idle", { by: "alice", now: T0 });
  await briefSupervisor({ ...ie, now: () => T0 + WINDOW + 1 }, { snap, panel });
  assert.equal(deadLines(idleDir).length, 0);
});

test("autopilot tells the maintainer once, when a permission entry becomes dead", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const permPanel = { ...panel, permissions: [{ run: "r1", request: "p1", ref: { issue: 9 }, at: new Date(T0 - 10_000).toISOString() }] };
  const escalated = [];
  for (const at of [0, RETRY, THIRD, WINDOW - 1, WINDOW, WINDOW + 1, WINDOW + 400_000]) {
    const now = T0 + at;
    const r = evaluateSupervisor(e, { panel: permPanel, snap: snapOf(), mode: "autopilot", now });
    commitSupervisorDelivery(e, r.state, r.fresh, now);
    escalated.push(...r.escalated);
  }
  assert.equal(escalated.length, 1, "one escalation");
  assert.equal(readEvents(dir).filter((x) => x.kind === "supervisor.escalate").length, 1);
  assert.equal(deadLines(dir).length, 1);
  assert.equal(deadLines(dir)[0].kind, "permission");
});

test("apm-flow supervisor dead-letters lists the log, newest first, and --json prints it", (t) => {
  const dir = tmp(t);
  const st = stateOf(dir);
  const out = [];
  const run = (json) => runSupervisorCli({
    sub: "dead-letters", rest: [], root: dir, dir, paseoAgentId: null,
    flag: (k) => json && k === "--json", option: (k, d) => d,
    fail: (m) => { throw new Error(m); }, ctx: () => ({ config: base }), print: (s) => out.push(s), errPrint: () => {},
  });
  run(false);
  assert.equal(out.shift(), "no dead letters");
  st.deadLetters.append({ id: "a", kind: "blocked", subject: "blocked #5", deliveries: ["x", "y", "z"], deadAt: "2026-12-15T11:00:00.000Z", lastError: "e" });
  st.deadLetters.append({ id: "b", kind: "review", subject: "review PR 8", deliveries: ["x"], deadAt: "2026-12-15T12:00:00.000Z", lastError: "e" });
  run(false);
  const lines = out.shift().split("\n");
  assert.match(lines[0], /^2026-12-15T12:00:00.000Z {2}review {2}b {2}review PR 8 {2}\(1 deliveries\)( {2}e)?$/);
  assert.match(lines[1], /blocked {2}a /);
  run(true);
  assert.deepEqual(JSON.parse(out.shift()).map((d) => d.id), ["b", "a"]);
});

test("apm-flow supervisor dead-letters lists brief records with their agent and last error (#1310 AC-5)", (t) => {
  const dir = tmp(t);
  const st = stateOf(dir);
  const out = [];
  const run = (json) => runSupervisorCli({
    sub: "dead-letters", rest: [], root: dir, dir, paseoAgentId: null,
    flag: (k) => json && k === "--json", option: (k, d) => d,
    fail: (m) => { throw new Error(m); }, ctx: () => ({ config: base }), print: (s) => out.push(s), errPrint: () => {},
  });
  st.deadLetters.append({
    id: "brief-1", kind: "brief",
    subject: { agentId: "mem-1", decisions: ["d-1"], events: [] },
    deliveries: ["t1", "t2", "t3", "t4", "t5"], deadAt: "2026-12-15T12:00:00.000Z", lastError: "brief down",
  });
  run(false);
  const lines = out.shift().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /brief {2}brief-1/);
  assert.match(lines[0], /mem-1/);
  assert.match(lines[0], /brief down/);
  assert.match(lines[0], /\(5 deliveries\)/);
  run(true);
  const [row] = JSON.parse(out.shift());
  assert.equal(row.kind, "brief");
  assert.deepEqual(row.subject.decisions, ["d-1"]);
  assert.equal(row.lastError, "brief down");
});

// A quiet period (workflow/spec/supervisor.md section 6): the supervisor's provider is out of quota or paused.
const quietOf = (dir) => stateOf(dir).doc("supervisor").get().quiet;
const quietEvents = (dir) => readEvents(dir).filter((x) => x.kind === "supervisor.quiet");

test("a quiet period stops the clock: no entry dies, none is escalated, and the schedule resumes shifted by the period", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const snap = snapOf(5);
  const quiet = { until: new Date(T0 + 3 * WINDOW).toISOString(), reason: "exhausted", provider: null };
  const quietEv = (at, q = quiet) => evaluateSupervisor(e, { panel, snap, mode: "autopilot", now: T0 + at, quiet: q });
  assert.equal(deliver(e, snap, "autopilot", T0).fresh.length, 1);

  assert.deepEqual(quietEv(60_000).fresh, []);
  assert.equal(quietOf(dir).since, T0 + 60_000);
  // A moved reset time updates `until` and keeps `since`; a new evaluation (as after a restart) reads it from disk.
  const moved = { until: new Date(T0 + 4 * WINDOW).toISOString(), reason: "paused", provider: null };
  assert.deepEqual(quietEv(2 * WINDOW, moved).fresh, []);
  assert.deepEqual(quietOf(dir), { since: T0 + 60_000, ...moved });
  assert.deepEqual(quietEv(3 * WINDOW, moved).fresh, []);
  assert.equal(deadLines(dir).length, 0, "no dead letter during the period, though it is longer than the window");
  assert.equal(readEvents(dir).filter((x) => x.kind === "supervisor.escalate").length, 0);
  assert.deepEqual(Object.values(ledgerOn(dir))[0].deliveries.length, 1, "no delivery is added");

  const end = 3 * WINDOW + 60_000;
  assert.deepEqual(deliver(e, snap, "autopilot", T0 + end).fresh, [], "the second delivery is not due at the end of the period");
  assert.equal(quietOf(dir), undefined);
  assert.equal(Object.values(ledgerOn(dir))[0].pausedMs, end - 60_000);
  assert.deepEqual(quietEvents(dir).map((x) => x.phase), ["start", "update", "end"]);
  // The entry lived through the period from its first delivery to `since` + the period: its second delivery is due one RETRY after 3 windows.
  assert.equal(deliver(e, snap, "autopilot", T0 + 3 * WINDOW + RETRY - 1).fresh.length, 0);
  assert.equal(deliver(e, snap, "autopilot", T0 + 3 * WINDOW + RETRY).fresh.length, 1);
  assert.equal(deadLines(dir).length, 0);
});

const MEM_CHOICE = (config) => supervisorChoice(config).provider;
const briefEngine = (dir, mem, clock) => ({ ...engineOf(dir, () => clock.at), backends: { memory: mem }, launcher: { backend: "memory" } });
const quotaOut = (dir, e, retryAt, now) => recordQuotaRejection(dir, { pool: MEM_CHOICE(e.config), retryAt, resetsAt: new Date(retryAt).toISOString(), failures: 1 }, now);
const eventId = (dir, issue) => Object.values(ledgerOn(dir)).find((i) => i.subject?.issue === issue).id;

test("while the provider is out of quota no brief, no agent and no delivery; one brief of the live events when it returns", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap: snapOf(5), panel });
  assert.equal(first.created, true);
  const [five] = Object.keys(ledgerOn(dir));
  ackSupervisorEvents(stateOf(dir), [five], { by: "supervisor:a1", now: T0 });
  mem.agents.get(first.agentId).status = "idle";

  // The quota goes, then two events arrive: nothing is delivered.
  const sentBefore = mem.sent.length;
  const retryAt = T0 + 3 * WINDOW;
  clock.at = T0 + 1000;
  quotaOut(dir, e, retryAt, clock.at);
  clock.at = T0 + 2000;
  assert.deepEqual(await briefSupervisor(e, { snap: snapOf(6, 7), panel }), null);
  assert.equal(mem.sent.length, sentBefore);
  const six = eventId(dir, 6);
  const seven = eventId(dir, 7);
  const delivered = ledgerOn(dir)[six].deliveries.length;

  // Past the window, a replaced session: still nothing goes out and nothing is created.
  clock.at = T0 + 2 * WINDOW;
  editSession(dir, (cur) => ({ ...cur, agent: null, previousAgent: cur.agent }), clock.at);
  assert.deepEqual(await briefSupervisor(e, { snap: snapOf(6), panel }), null);
  assert.equal(mem.sent.length, sentBefore);
  assert.equal(supervisorsOf(mem).length, 1, "no replacement agent during the period");
  assert.equal(quietOf(dir).reason, "exhausted");
  assert.equal(quietOf(dir).until, new Date(retryAt).toISOString());
  assert.equal(ledgerOn(dir)[six].deliveries.length, delivered);
  assert.equal(deadLines(dir).length, 0);
  assert.ok(!ledgerOn(dir)[seven], "the event that left the live view is retired");

  // The quota is back: one brief, with the event that is still live.
  clock.at = retryAt + 1;
  const back = await briefSupervisor(e, { snap: snapOf(6), panel });
  assert.deepEqual(back.events, [six]);
  assert.equal(quietOf(dir), undefined);
  const brief = mem.sent.filter((m) => m.text);
  assert.equal(brief.length, 1, "exactly one brief after the period");
  assert.match(brief[0].text, new RegExp(`\\[${six}\\]`));
  assert.doesNotMatch(brief[0].text, new RegExp(`\\[${seven}\\]`));
});

const supervisorsOf = (mem) => mem.list({ labels: { "apm.role": "supervisor" } });

test("events of a brief that failed on quota are acked as quiet-period, never delivered again and never dead letters", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap: snapOf(5), panel });
  ackSupervisorEvents(stateOf(dir), Object.keys(ledgerOn(dir)), { by: "supervisor:a1", now: T0 });
  mem.agents.get(first.agentId).status = "idle";

  const send = mem.send;
  mem.send = () => { throw new Error("quota exceeded"); };
  clock.at = T0 + 1000;
  const failed = await briefSupervisor(e, { snap: snapOf(5, 6), panel });
  assert.deepEqual(failed, { waiting: first.agentId });
  const six = eventId(dir, 6);
  assert.deepEqual({ by: ledgerOn(dir)[six].acked.by, reason: ledgerOn(dir)[six].acked.reason }, { by: "engine", reason: "quiet-period" });
  assert.ok(readEvents(dir).some((x) => x.kind === "supervisor.ack" && x.ids.includes(six) && x.reason === "quiet-period"));
  assert.deepEqual(readSession(dir).briefQueue ?? [], [], "the refused brief leaves the queue");

  mem.send = send;
  mem.agents.get(first.agentId).status = "idle";
  clock.at = T0 + 10 * WINDOW;
  // After the period the event is sent once more, as a line that asks for a check of the live state (it was never handled).
  const after = await briefSupervisor(e, { snap: snapOf(5, 6), panel });
  assert.deepEqual(after.events, [six]);
  assert.match(mem.sent.at(-1).text, new RegExp(`\\[${six}\\] \\(the engine could not deliver this earlier`));
  assert.equal(ledgerOn(dir)[six].acked.reason, "quiet-period-checked");
  clock.at = T0 + 20 * WINDOW;
  mem.agents.get(first.agentId).status = "idle";
  assert.equal((await briefSupervisor(e, { snap: snapOf(5, 6), panel }))?.events, undefined, "not sent a third time");
  assert.equal(deadLines(dir).length, 0);
});

test("a stored brief intent left from before the period is acked as quiet-period on the next tick", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  await briefSupervisor(e, { snap: snapOf(5), panel });
  const five = Object.keys(ledgerOn(dir))[0];
  const queued = (cur) => [{ agentId: cur.agent.agentId, ids: [], events: [five], watch: null, id: "m1", text: "brief", sessionKey: null, createdAt: T0, attempts: 0, deliveries: [], nextAt: null, lastError: null }];
  // A pause with no rejection recorded for the brief (its send may have failed for another reason): the events stay open.
  editSession(dir, (cur) => ({ ...cur, briefQueue: queued(cur) }), T0);
  clock.at = T0 + 1000;
  quotaOut(dir, e, T0 + WINDOW, clock.at);
  await briefSupervisor(e, { snap: snapOf(5), panel });
  assert.equal(ledgerOn(dir)[five].acked, null);
  assert.deepEqual((readSession(dir).briefQueue ?? []).flatMap((q) => q.events), [five]);
  // The rejection of this very brief is recorded: the events are acked.
  editSession(dir, (cur) => ({ ...cur, quota: { turn: "m1", agentId: cur.agent.agentId } }), clock.at);
  await briefSupervisor(e, { snap: snapOf(5), panel });
  assert.equal(ledgerOn(dir)[five].acked.reason, "quiet-period");
  assert.deepEqual((readSession(dir).briefQueue ?? []).flatMap((q) => q.events), []);
});

test("a quota transition selected during a quiet period is kept pending and reaches the first brief after it", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const out = { name: "claude", quota: { windows: [] }, status: { available: false, kind: "threshold", resetsAt: new Date(T0 + WINDOW).toISOString() } };
  const exhausted = { ...panel, providers: [out] };
  const quiet = { until: new Date(T0 + WINDOW).toISOString(), reason: "exhausted" };
  const during = evaluateSupervisor(e, { panel: exhausted, snap: snapOf(), mode: "autopilot", now: T0, quiet });
  assert.deepEqual(during.fresh, []);
  assert.equal(stateOf(dir).doc("supervisor").get().quota.mode, "active", "the transition is not written before it is delivered");
  const after = evaluateSupervisor(e, { panel: exhausted, snap: snapOf(), mode: "autopilot", now: T0 + 1000 });
  assert.deepEqual(after.fresh.map((x) => x.kind), ["quota"]);
});

test("a provider pause is a quiet period that ends with the pause, and apm-flow supervisor status shows it", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  const until = new Date(T0 + 2 * WINDOW).toISOString();
  const pause = { id: "p1", kind: "pause", provider: MEM_CHOICE(e.config), reason: "quota: 5h 95% >= 90%", by: "engine", until };
  const entries = [];
  e.store = { runtime: () => entries, grants: () => [] };
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap: snapOf(5), panel });
  ackSupervisorEvents(stateOf(dir), Object.keys(ledgerOn(dir)), { by: "supervisor:a1", now: T0 });
  mem.agents.get(first.agentId).status = "idle";
  const sent = mem.sent.length;
  entries.push(pause);

  clock.at = T0 + 1000;
  assert.deepEqual(await briefSupervisor(e, { snap: snapOf(5, 6), panel }), null);
  assert.deepEqual(quietOf(dir), { since: T0 + 1000, until, reason: "paused", provider: String(MEM_CHOICE(e.config)).split(":")[0] });
  assert.equal(mem.sent.length, sent, "nothing is delivered during a pause");

  const out = [];
  runSupervisorCli({
    sub: "status", rest: [], root: dir, dir, paseoAgentId: null,
    flag: () => false, option: (k, d) => d,
    fail: (m) => { throw new Error(m); }, ctx: () => ({ config: base }), print: (s) => out.push(s), errPrint: () => {},
  });
  assert.match(out[0], new RegExp(`; quiet period \\(paused\\) until ${until.replace(/\./g, "\\.")}$`));

  entries.length = 0;
  clock.at = T0 + 2 * WINDOW;
  const back = await briefSupervisor(e, { snap: snapOf(5, 6), panel });
  assert.equal(back.events.length, 1);
  assert.equal(quietOf(dir), undefined);
});

// A backend whose send reaches the agent and then loses its reply once.
const loseReplyOnce = (mem) => {
  const send = mem.send;
  let lost = true;
  mem.send = (h, text, options) => {
    send(h, text, options);
    if (lost) { lost = false; throw new Error("lost reply"); }
  };
};

test("a retried brief commits only the events it carried; events that appeared since stay due (#1294)", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap: snapOf(5), panel });
  ackSupervisorEvents(stateOf(dir), Object.keys(ledgerOn(dir)), { by: "supervisor:a1", now: T0 });
  mem.agents.get(first.agentId).status = "idle";
  loseReplyOnce(mem);
  clock.at = T0 + 1000;
  const failed = await briefSupervisor(e, { snap: snapOf(5, 6), panel });
  assert.equal(failed.deliveryErrors?.length, 1, "the send error stays on its own brief instead of throwing");
  mem.agents.get(first.agentId).status = "idle";
  clock.at = T0 + 1000 + 61_000;
  const retried = await briefSupervisor(e, { snap: snapOf(5, 6, 7), panel });
  assert.ok(retried.events.includes(eventId(dir, 6)), "the queued retry goes out");
  assert.ok(retried.events.includes(eventId(dir, 7)), "events that appeared since go in their own brief in the same tick");
  assert.equal(ledgerOn(dir)[eventId(dir, 6)].deliveries.length, 1);
  assert.equal(ledgerOn(dir)[eventId(dir, 7)].deliveries.length, 1);
});

test("committing the same brief twice records one delivery (#1294)", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  const r = ev(e, snapOf(5), "autopilot", T0);
  commitSupervisorDelivery(e, r.state, r.fresh, T0, "brief-1");
  commitSupervisorDelivery(e, r.state, r.fresh, T0 + 1000, "brief-1");
  assert.equal(Object.values(ledgerOn(dir))[0].deliveries.length, 1);
  commitSupervisorDelivery(e, r.state, r.fresh, T0 + 2000, "brief-2");
  assert.equal(Object.values(ledgerOn(dir))[0].deliveries.length, 2);
});

test("two scheduled deliveries of one event go out under two keys, to a claiming session too (#1294)", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap: snapOf(5), panel });
  for (const at of [RETRY, THIRD]) {
    mem.agents.get(first.agentId).status = "idle";
    clock.at = T0 + at;
    assert.equal((await briefSupervisor(e, { snap: snapOf(5), panel })).events.length, 1);
  }
  const keys = mem.sent.filter((m) => m.messageId).map((m) => m.messageId);
  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  assert.equal(ledgerOn(dir)[eventId(dir, 5)].deliveries.length, 3);
});

test("a legacy intent is not proof that its redelivery went out: the event is sent again under a new key (#1294)", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap: snapOf(5), panel });
  const five = eventId(dir, 5);
  mem.agents.get(first.agentId).status = "idle";
  mem.sent.push({ agentId: first.agentId, text: "the first delivery", messageId: "old-key" });
  editSession(dir, (cur) => ({ ...cur, briefIntent: { agentId: first.agentId, ids: [], events: [five], id: "old-key" } }), T0);
  clock.at = T0 + RETRY;
  const result = await briefSupervisor(e, { snap: snapOf(5), panel });
  assert.deepEqual(result.events, [five]);
  const sent = mem.sent.filter((m) => m.text && m.messageId !== "old-key" && m.messageId);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(`\\[${five}\\]`));
  assert.equal(readSession(dir).briefIntent ?? null, null);
});

test("a claiming session gets two scheduled deliveries of one event under two keys (#1294)", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  const session = mem.create({ labels: { "apm.repo": "acme/widgets" }, prompt: "a maintainer's chat" });
  const claim = () => claimSession(dir, { now: clock.at, paseoAgentId: session.agentId });
  claim();
  setMode(dir, "copilot", { by: "alice", now: T0 });
  for (const at of [0, RETRY]) {
    mem.agents.get(session.agentId).status = "idle";
    clock.at = T0 + at;
    claim();
    assert.equal((await briefSupervisor(e, { snap: snapOf(5), panel })).agentId, session.agentId);
  }
  const keys = mem.sent.filter((m) => m.agentId === session.agentId && m.messageId).map((m) => m.messageId);
  assert.equal(keys.length, 2, "the backend received both deliveries");
  assert.notEqual(keys[0], keys[1]);
  assert.equal(ledgerOn(dir)[eventId(dir, 5)].deliveries.length, 2);
});

test("a send refused on quota leaves no refused intent; the next brief is new under a new key (#1294, #1310)", async (t) => {
  const dir = tmp(t);
  const mem = memoryBackend();
  const clock = { at: T0 };
  const e = briefEngine(dir, mem, clock);
  setMode(dir, "copilot", { by: "alice", now: T0 });
  const first = await briefSupervisor(e, { snap: snapOf(5), panel });
  ackSupervisorEvents(stateOf(dir), Object.keys(ledgerOn(dir)), { by: "supervisor:a1", now: T0 });
  mem.agents.get(first.agentId).status = "idle";
  const send = mem.send;
  const beforeKeys = new Set(mem.sent.filter((m) => m.messageId).map((m) => m.messageId));
  mem.send = () => { throw new Error("quota exceeded"); };
  clock.at = T0 + 1000;
  assert.deepEqual(await briefSupervisor(e, { snap: snapOf(5, 6), panel }), { waiting: first.agentId });
  assert.deepEqual(readSession(dir).briefQueue ?? [], [], "the refused brief leaves the queue");
  assert.equal(readSession(dir).briefIntent ?? null, null, "no legacy refused intent is kept");

  mem.send = send;
  mem.agents.get(first.agentId).status = "idle";
  clock.at = T0 + 10 * WINDOW;
  const after = await briefSupervisor(e, { snap: snapOf(5, 6), panel });
  assert.deepEqual(after.events, [eventId(dir, 6)]);
  const sent = mem.sent.filter((m) => m.messageId && !beforeKeys.has(m.messageId));
  assert.equal(sent.length, 1, "one new brief after the refusal");
  assert.equal(readSession(dir).briefIntent ?? null, null);
  assert.deepEqual(readSession(dir).briefQueue ?? [], []);
});

test("evaluateSupervisor preserves fresh outcomes and prunes expired outcomes in supervisor.json (#1910)", (t) => {
  const dir = tmp(t);
  const e = engineOf(dir);
  recordSupervisorOutcome(dir, "p:r1:fresh", { kind: "permission", state: "handled", note: "ok" }, T0 - 10_000);
  recordSupervisorOutcome(dir, "p:r1:old", { kind: "permission", state: "handled", note: "stale" }, T0 - SUPERVISOR_OUTCOME_KEEP_MS - 10_000);
  // Restore old entry directly to simulate an outcome that aged past 24h before the tick.
  stateOf(dir).doc("supervisor").update((cur) => ({
    ...cur,
    outcomes: {
      ...(cur?.outcomes ?? {}),
      "p:r1:old": { kind: "permission", state: "handled", note: "stale", at: new Date(T0 - SUPERVISOR_OUTCOME_KEEP_MS - 10_000).toISOString() },
    },
  }));
  ev(e, snapOf(5), "autopilot", T0);
  const doc = stateOf(dir).doc("supervisor").get();
  assert.deepEqual(Object.keys(doc.outcomes ?? {}), ["p:r1:fresh"]);
  assert.equal(doc.outcomes["p:r1:fresh"].state, "handled");
});

// A review event says whether a maintainer approved this very commit; a plain ack of a verified review that is not
// approved is refused, and `--skip-approval <reason>` records why it was acked anyway.
const HEAD = "a".repeat(40);
const OLDER = "b".repeat(40);
const rv = (login, state, commit) => ({ login, approved: state === "APPROVED", changes: state === "CHANGES_REQUESTED", commit, at: `2026-12-15T09:0${rv.n++}:00Z` });
rv.n = 0;
const reviewSnap = (...reviewItems) => ({ issues: [{ number: 5, labels: ["Blocked"] }], prs: [{ number: 7, headRefOid: HEAD, isDraft: false, labels: [], complete: true, reviewDecision: "APPROVED", reviewItems }] });
const reviewPanel = { ...panel, toApprove: [{ pr: 7, head: HEAD.slice(0, 7) }], runs: [] };
const cliAck = (st, ids, opts) => ackSupervisorEvents(st, ids, { enforceApproval: true, ...opts });
const reviewEvent = (dir, snap, e ={ ...engineOf(dir), config: { ...base, root: dir, maintainers: ["alice"] } }) => {
  createRun(filesState(dir), { v: 2, run: "ver-1", ref: { issue: 5, pr: 7 }, times: { admitted: new Date(T0 - 1000).toISOString() }, role: "verifier", state: "recorded", targetHead: HEAD, result: { status: "pass", head: HEAD } }, T0 - 1000);
  const out = evaluateSupervisor(e, { panel: reviewPanel, snap, mode: "autopilot", now: T0 });
  return out.fresh.find((x) => x.kind === "review");
};

test("a review brief says approvedOnHead for the full head; reviewDecision APPROVED from an older commit is false (#2306)", (t) => {
  const dir = tmp(t);
  const x = reviewEvent(dir, reviewSnap(rv("alice", "APPROVED", OLDER)));
  assert.equal(x.proof.approvedOnHead, false);
  assert.equal(x.proof.verdict, "pass");
  assert.deepEqual(ledgerOn(dir)[x.key].subject, { pr: 7, head: HEAD, verdict: "pass", approvedOnHead: false }, "the ledger subject matches the brief");
  assert.match(formatEventLines([x], ledgerOn(dir))[0], /"approvedOnHead":false/);
});

test("approvedOnHead is true for a maintainer approval of the head, false after a later change request or for a non-maintainer (#2306)", (t) => {
  const approved = reviewEvent(tmp(t), reviewSnap(rv("alice", "APPROVED", HEAD)));
  assert.equal(approved.proof.approvedOnHead, true);
  const changed = reviewEvent(tmp(t), reviewSnap(rv("alice", "APPROVED", HEAD), rv("alice", "CHANGES_REQUESTED", HEAD)));
  assert.equal(changed.proof.approvedOnHead, false);
  const stranger = reviewEvent(tmp(t), reviewSnap(rv("mallory", "APPROVED", HEAD)));
  assert.equal(stranger.proof.approvedOnHead, false);
});

test("a plain ack of a verified review that is not approved on its head is refused; --skip-approval records the reason (#2306)", (t) => {
  const dir = tmp(t);
  const x = reviewEvent(dir, reviewSnap(rv("alice", "APPROVED", OLDER)));
  const other = Object.values(ledgerOn(dir)).find((i) => i.kind === "blocked");
  const st = stateOf(dir);
  other.key = other.id;
  const eventsBefore = readEvents(dir).length;

  // The batch is refused as a whole: the unblocked id stays unacked too, and no supervisor.ack is written.
  assert.throws(() => cliAck(st, [other.key, x.key], { by: "supervisor:a1", reason: "handled", now: T0 + 1 }), (e) => e.message.includes(x.key) && e.message.includes("--skip-approval"));
  assert.throws(() => cliAck(st, [x.key], { by: "supervisor:a1", skipApproval: "   ", now: T0 + 1 }), /--skip-approval/);
  assert.equal(ledgerOn(dir)[x.key].acked, null);
  assert.equal(ledgerOn(dir)[other.key].acked, null);
  assert.equal(readEvents(dir).filter((e) => e.kind === "supervisor.ack").length, 0);
  assert.equal(readEvents(dir).length, eventsBefore);
  // The refused review is delivered again.
  assert.equal(evaluateSupervisor({ ...engineOf(dir, () => T0 + RETRY + 1), config: { ...base, root: dir, maintainers: ["alice"] } }, { panel: reviewPanel, snap: reviewSnap(rv("alice", "APPROVED", OLDER)), mode: "autopilot", now: T0 + RETRY + 1 }).fresh.some((y) => y.key === x.key), true);

  // The skip reason is kept apart from `reason`, and only for the id that needed it.
  assert.deepEqual(cliAck(st, [other.key, x.key, x.key], { by: "supervisor:a1", reason: "handled", skipApproval: "approve ran: already approved on aaaaaaa", now: T0 + 2 }).acked.sort(), [other.key, x.key].sort());
  assert.equal(ledgerOn(dir)[x.key].acked.skipApproval, "approve ran: already approved on aaaaaaa");
  assert.equal(ledgerOn(dir)[x.key].acked.reason, "handled");
  assert.equal("skipApproval" in ledgerOn(dir)[other.key].acked, false);
  const event = readEvents(dir).find((e) => e.kind === "supervisor.ack");
  assert.equal(event.skipApproval, "approve ran: already approved on aaaaaaa");
  assert.deepEqual(event.skippedIds, [x.key]);
});

test("an approved review, a non-pass review, an entry without the field and an acked entry keep the plain ack (#2306)", (t) => {
  const dir = tmp(t);
  const approved = reviewEvent(dir, reviewSnap(rv("alice", "APPROVED", HEAD)));
  const st = stateOf(dir);
  assert.deepEqual(ackSupervisorEvents(st, [approved.key], { by: "supervisor:a1", now: T0 + 1 }).acked, [approved.key]);
  const entry = (id, kind, subject) => ({ id, kind, subject, deliveries: [], acked: null, first: T0 });
  st.doc("supervisor").update((cur) => ({ ...cur, ledger: { ...cur.ledger,
    legacy: entry("legacy", "review", { pr: 8, head: HEAD }),
    failed: entry("failed", "review", { pr: 9, head: HEAD, verdict: "fail", approvedOnHead: false }),
    notReview: entry("notReview", "blocked", { verdict: "pass", approvedOnHead: false }),
  } }));
  assert.deepEqual(ackSupervisorEvents(st, ["legacy", "failed", "notReview", approved.key, "unknown-id"], { by: "x", now: T0 + 2 }), { acked: ["legacy", "failed", "notReview"], already: [approved.key], unknown: ["unknown-id"] });
});

test("apm-flow supervisor ack refuses an unapproved verified review and takes --skip-approval as text, not an id (#2306)", (t) => {
  const dir = tmp(t);
  const x = reviewEvent(dir, reviewSnap(rv("alice", "APPROVED", OLDER)));
  const out = [];
  const run = (rest, skip = "") => runSupervisorCli({
    sub: "ack", rest, root: dir, dir, paseoAgentId: "agent-1",
    flag: () => false, option: (k, d) => (k === "--skip-approval" ? skip : d),
    fail: (m) => { throw new Error(m); }, ctx: () => ({ config: base }), print: (s) => out.push(s), errPrint: () => {},
  });
  assert.throws(() => run([x.key]), (e) => e.message.includes(x.key) && e.message.includes("--skip-approval"));
  assert.equal(ledgerOn(dir)[x.key].acked, null);
  run([x.key, "--skip-approval", "the head is approved already"], "the head is approved already");
  assert.equal(out[0], `acked: ${x.key}; already acked: none`);
  assert.equal(ledgerOn(dir)[x.key].acked.skipApproval, "the head is approved already");
});

test("the engine's quiet-period ack of an unapproved verified review is never refused (#2306 review finding 1)", (t) => {
  const dir = tmp(t);
  const x = reviewEvent(dir, reviewSnap(rv("alice", "APPROVED", OLDER)));
  assert.equal(ledgerOn(dir)[x.key].subject.approvedOnHead, false);
  const res = ackQuietPeriod(engineOf(dir), [x.key], T0 + 1);
  assert.deepEqual(res.acked, [x.key]);
  assert.equal(ledgerOn(dir)[x.key].acked.reason, "quiet-period");
  assert.equal("skipApproval" in ledgerOn(dir)[x.key].acked, false);
});

test("the ledger subject keeps the verdict of the full run list on later ticks, when the panel's own run list is empty (#2306 review finding 2)", (t) => {
  const dir = tmp(t);
  const e = { ...engineOf(dir), config: { ...base, root: dir, maintainers: ["alice"] } };
  const x = reviewEvent(dir, reviewSnap(rv("alice", "APPROVED", OLDER)), e);
  evaluateSupervisor(e, { panel: reviewPanel, snap: reviewSnap(rv("alice", "APPROVED", OLDER)), mode: "autopilot", now: T0 + 1 });
  assert.equal(ledgerOn(dir)[x.key].subject.verdict, "pass");
  assert.throws(() => cliAck(stateOf(dir), [x.key], { by: "supervisor:a1", now: T0 + 2 }), /--skip-approval/);
});

test("approvedOnHead depends on the reviews being complete, not on a long comment thread (#2306 review finding 3)", (t) => {
  const withFlags = (flags) => {
    const snap = reviewSnap(rv("alice", "APPROVED", OLDER));
    Object.assign(snap.prs[0], flags);
    return reviewEvent(tmp(t), snap);
  };
  assert.equal(withFlags({ complete: false, reviewsComplete: true }).proof.approvedOnHead, false);
  assert.equal("approvedOnHead" in withFlags({ complete: false, reviewsComplete: false }).proof, false);
  assert.equal("approvedOnHead" in withFlags({ complete: false }).proof, false, "an older snapshot falls back to complete");
});

test("a confirmed approval on the same PR head acks at once; other heads and mixed batches keep the guard (#2595)", (t) => {
  const dir = tmp(t);
  const x = reviewEvent(dir, reviewSnap(rv("alice", "APPROVED", OLDER)));
  const st = stateOf(dir);
  const confirmed = (pr, head) => pr === 7 && head === HEAD;

  // AC-1: a live approval on the same PR and full head acks at once with no skip reason.
  assert.deepEqual(cliAck(st, [x.key], { by: "supervisor:a1", reason: "handled", now: T0 + 1, isApprovedOnHead: confirmed }).acked, [x.key]);
  assert.equal(ledgerOn(dir)[x.key].acked.reason, "handled");
  assert.equal("skipApproval" in ledgerOn(dir)[x.key].acked, false);
  const firstAck = readEvents(dir).find((e) => e.kind === "supervisor.ack");
  assert.equal(firstAck.skipApproval, undefined);
  assert.equal(firstAck.skippedIds, undefined);

  // AC-2 and AC-3 use a fresh ledger: one confirmed review, one unconfirmed review and one plain event.
  const dir2 = tmp(t);
  const y = reviewEvent(dir2, reviewSnap(rv("alice", "APPROVED", OLDER)));
  const plain = Object.values(ledgerOn(dir2)).find((i) => i.kind === "blocked");
  plain.key = plain.id;
  const st2 = stateOf(dir2);
  st2.doc("supervisor").update((cur) => ({
    ...cur,
    ledger: { ...cur.ledger, stale: { id: "stale", kind: "review", subject: { pr: 7, head: OLDER, verdict: "pass", approvedOnHead: false }, deliveries: [], acked: null, first: T0 } },
  }));
  // A different PR, a different head and a throwing checker each keep the all-or-nothing refusal.
  assert.throws(() => cliAck(st2, [y.key], { by: "supervisor:a1", now: T0 + 1, isApprovedOnHead: () => false }), /--skip-approval/);
  assert.throws(() => cliAck(st2, [y.key], { by: "supervisor:a1", now: T0 + 1, isApprovedOnHead: (pr, head) => pr === 99 && head === HEAD }), /--skip-approval/);
  assert.throws(() => cliAck(st2, [y.key], { by: "supervisor:a1", now: T0 + 1, isApprovedOnHead: () => { throw new Error("read failed"); } }), /--skip-approval/);
  assert.equal(ledgerOn(dir2)[y.key].acked, null);
  assert.equal(readEvents(dir2).filter((e) => e.kind === "supervisor.ack").length, 0);

  // A mixed batch with one confirmed review, one unconfirmed review and one plain event refuses as a whole.
  assert.throws(() => cliAck(st2, [plain.key, y.key, "stale"], { by: "supervisor:a1", now: T0 + 2, isApprovedOnHead: confirmed }), /stale/);
  assert.equal(ledgerOn(dir2)[y.key].acked, null);
  assert.equal(ledgerOn(dir2).stale.acked, null);
  assert.equal(ledgerOn(dir2)[plain.key].acked, null);
  // With a skip reason the confirmed review and the plain event get plain acks; only the unconfirmed review is skipped.
  const mixed = cliAck(st2, [plain.key, y.key, "stale"], { by: "supervisor:a1", reason: "handled", skipApproval: "live check missed one", now: T0 + 3, isApprovedOnHead: confirmed });
  assert.deepEqual(mixed.acked.sort(), [plain.key, y.key, "stale"].sort());
  assert.equal("skipApproval" in ledgerOn(dir2)[y.key].acked, false);
  assert.equal("skipApproval" in ledgerOn(dir2)[plain.key].acked, false);
  assert.equal(ledgerOn(dir2).stale.acked.skipApproval, "live check missed one");
  const mixedEvent = readEvents(dir2).find((e) => e.kind === "supervisor.ack");
  assert.equal(mixedEvent.skipApproval, "live check missed one");
  assert.deepEqual(mixedEvent.skippedIds, ["stale"]);
});
