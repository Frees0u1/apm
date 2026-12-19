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
import { briefSupervisor } from "../workflow/lib/engine/supervisor-agent.mjs";
import {
  ACK_TOMBSTONE_MS,
  ackSupervisorEvents,
  commitSupervisorDelivery,
  evaluateSupervisor,
  formatEventLines,
  REVIEW_RETRY_MS,
} from "../workflow/lib/engine/supervisor.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { runSupervisorCli } from "../workflow/lib/supervisor-cli.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";
import { editSession } from "../workflow/lib/supervisor-session.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-15T10:00:00Z");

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
  const second = ev(e, snap, "autopilot", T0 + REVIEW_RETRY_MS + 1);
  assert.deepEqual(second.fresh.map((x) => x.key), [b], "only the unacked event comes again");
  assert.match(formatEventLines(second.fresh, second.state.ledger)[0], /already delivered/);
  commitSupervisorDelivery(e, second.state, second.fresh, T0 + REVIEW_RETRY_MS + 1);
  assert.equal(ev(e, snap, "autopilot", T0 + 2 * REVIEW_RETRY_MS + 10).fresh.length, 0, "cap of two deliveries");
  // Retired when it leaves the live view; a key that returns is a new item.
  ev(e, snapOf(6), "autopilot", T0 + 3 * REVIEW_RETRY_MS);
  assert.equal(ledgerOn(dir)[a], undefined);
  assert.deepEqual(ev(e, snap, "autopilot", T0 + 4 * REVIEW_RETRY_MS).fresh.map((x) => x.key), [a]);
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
  const restarted = engineOf(dir, () => T0 + 10 * REVIEW_RETRY_MS);
  assert.deepEqual(ev(restarted, snap, "autopilot", T0 + 10 * REVIEW_RETRY_MS).fresh, []);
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
  assert.deepEqual(ev(e, snap, "autopilot", T0 + REVIEW_RETRY_MS + 1).fresh.map((x) => x.key), [keys[1]], "the lease is due again after its wait");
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
  const later = engineOf(dir, () => T0 + 10 * REVIEW_RETRY_MS);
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
  assert.deepEqual(at("autopilot", T0 + 10 * REVIEW_RETRY_MS).fresh, [], "back in autopilot the acked review is not briefed again");
});
