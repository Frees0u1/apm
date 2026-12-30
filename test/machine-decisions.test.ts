// The machine decision cards show on the Machine page only (docs/board.md, Machine page): the For you classifier flag, the
// board server's repository views and counts, the machine-keyed optimistic answers, and the reading of a machine answer.
// Pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { APPLIED_TTL_MS } from "../client/applied.ts";
import { createAnswered, SETTLED_GRACE_MS } from "../client/answered.ts";
import { machineRefusal } from "../client/machine-decide.ts";
import { classifyForYou } from "../shared/for-you.mjs";
import { machineBadgeCount } from "../shared/machine.mjs";
import { forYouOf } from "../server/for-you.ts";
import { partOf, sidebarOf } from "../server/apm.ts";
import type { EngineStatus } from "../shared/panel.ts";

const AT = "2026-12-30T10:00:00.000Z";
const machine = { id: "d-q", kind: "quota", target: "provider-codex", question: "codex is at 95%", at: AT, options: [], ref: null, run: null };
const repoDecision = { id: "d-r", kind: "stalled", question: "q", ref: { issue: 5 }, at: "2026-12-30T09:00:00.000Z", options: [], run: null };
const records = { bindings: new Map(), reviews: new Map() };

test("AC-1: excludeMachineDecisions leaves machine decisions out of Needs you, and the default path keeps them", () => {
  const keys = (m: ReturnType<typeof classifyForYou>) => m.needsYou.items.map((i) => i.key);
  // The default (apm-flow status) keeps both cards and their counts.
  const all = classifyForYou({ decisions: [machine, repoDecision] } as never);
  assert.deepEqual(keys(all), ["d:d-q", "d:d-r"]);
  assert.equal(all.needsYou.total, 2);
  // The opt-in flag drops the machine card from the items, the counts and the total; the repository card stays as it was.
  const board = classifyForYou({ decisions: [machine, repoDecision], excludeMachineDecisions: true } as never);
  assert.deepEqual(keys(board), ["d:d-r"]);
  assert.equal(board.needsYou.total, 1);
  assert.deepEqual(board.needsYou.counts, { question: 0, approval: 0, run: 1, pr: 0, followUp: 0 });
});

test("AC-1, AC-2: the board server model, the sidebar count, the inbox part and the wait count show no machine decision", () => {
  const forYou = forYouOf([], { decisions: [machine, repoDecision] } as never, null, records);
  assert.deepEqual(forYou.needsYou.items.map((i) => i.key), ["d:d-r"]);
  assert.equal(forYou.needsYou.total, 1);
  // The sidebar total and the per-repository count come from the same model.
  const side = sidebarOf([{ repo: "o/r", read: { checkout: null, panel: null, error: null } as never, host: null, forYou }], 0);
  assert.equal(side.needsYou, 1);
  assert.deepEqual(side.byRepo.map((r) => r.needsYou), [1]);
  // The inbox part and the status wait count leave the machine decision out; the supervisor count keeps it.
  const read = { checkout: "/src/r", panel: { decisions: [machine, repoDecision], permissions: [], noVerdict: [], mergeQueue: null }, error: null } as never;
  const inbox = partOf("o/r", "inbox", read, null, 0) as { decisions: { id: string }[] };
  assert.deepEqual(inbox.decisions.map((d) => d.id), ["d-r"]);
  const status = partOf("o/r", "status", read, null, 0) as EngineStatus;
  assert.equal(status.counts.waits, 1);
  assert.equal(status.openDecisions, 2);
});

const T = 1_000_000;
const feed = (keys: string[], extra = 0) => ({ decisions: keys.map((key) => ({ key })), badgeCount: keys.length + extra });

test("AC-4: a machine answer hides the card and lowers the badge at once, and a feed that still lists it keeps it hidden", () => {
  const a = createAnswered();
  const live = feed(["quota:codex@x", "host-fault:paseo-transport"], 1);
  assert.equal(live.badgeCount, 3);
  a.answerMachine("quota:codex@x", T);
  const shown = a.overlayMachine(live, T + 10);
  assert.deepEqual(shown.decisions.map((d) => d.key), ["host-fault:paseo-transport"]);
  assert.equal(shown.badgeCount, 2);
  a.settleMachine(live, T + 20); // a push that still lists the card settles nothing
  assert.deepEqual(a.overlayMachine(live, T + 30).decisions.map((d) => d.key), ["host-fault:paseo-transport"]);
  // No pending answer, no copy.
  assert.equal(createAnswered().overlayMachine(live, T), live);
});

test("AC-4: a refused machine answer brings the card back with its message, and a new answer clears the message", () => {
  const a = createAnswered();
  const live = feed(["quota:codex@x"]);
  const id = a.answerMachine("quota:codex@x", T);
  assert.equal(a.overlayMachine(live, T + 1).decisions.length, 0);
  a.drop(id);
  a.failMachine("quota:codex@x", "o/r: gh refused");
  assert.equal(a.overlayMachine(live, T + 2), live);
  assert.equal(a.failureMachine("quota:codex@x"), "o/r: gh refused");
  a.answerMachine("quota:codex@x", T + 3);
  assert.equal(a.failureMachine("quota:codex@x"), undefined);
});

test("AC-4: the record settles when the feed no longer lists the key, keeps its overlay for the grace time, then goes", () => {
  const a = createAnswered();
  a.answerMachine("quota:codex@x", T);
  a.failMachine("quota:codex@x", "old");
  const gone = feed([]);
  a.settleMachine(gone, T + 100);
  assert.equal(a.failureMachine("quota:codex@x"), undefined);
  // An older push that still lists the card within the grace time stays hidden.
  assert.equal(a.overlayMachine(feed(["quota:codex@x"]), T + 200).decisions.length, 0);
  assert.equal(a.overlayMachine(feed(["quota:codex@x"]), T + 100 + SETTLED_GRACE_MS).decisions.length, 1);
  // An unanswered card past the time limit shows again.
  const b = createAnswered();
  b.answerMachine("k", T);
  assert.equal(b.overlayMachine(feed(["k"]), T + APPLIED_TTL_MS).decisions.length, 1);
});

test("AC-4: a machine record never hides a repository card of the same name", () => {
  const a = createAnswered();
  a.answerMachine("d:d1", T);
  const inbox = { repo: "o/r", decisions: [{ id: "d1" }], permissions: [], noVerdict: [], mergeQueue: null, error: null } as never as Parameters<typeof a.overlayInbox>[1];
  assert.equal(a.overlayInbox("o/r", inbox, T + 1), inbox);
});

test("AC-4: the badge count of the overlaid feed equals the shared rule over it", () => {
  const live = { decisions: [{ key: "a" }, { key: "b" }], health: { items: [{ actionable: true }] }, badgeCount: 3 };
  const a = createAnswered();
  a.answerMachine("a", T);
  const shown = a.overlayMachine(live, T + 1);
  assert.equal(shown.badgeCount, machineBadgeCount(shown as never));
});

test("AC-4: machineRefusal reads the result of apm.machine.decide", () => {
  const none = "no repository took it";
  assert.equal(machineRefusal({ matched: true, settled: [{ repo: "o/r", id: "d1" }], errors: [] }, none), null);
  assert.equal(machineRefusal({ matched: false, settled: [], errors: [] }, none), none);
  assert.equal(machineRefusal({ matched: true, settled: [], errors: [] }, none), none);
  assert.equal(machineRefusal({ matched: true, settled: [], errors: [{ repo: "o/r", error: "gh refused" }] }, none), "o/r: gh refused");
  // A partial answer is a refusal too: the card stays while another repository still holds it.
  assert.equal(machineRefusal({ matched: true, settled: [{ repo: "o/a", id: "d1" }], errors: [{ repo: "o/b", error: "late" }] }, none), "o/b: late");
});
