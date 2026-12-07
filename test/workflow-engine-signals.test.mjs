import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as signals from "../workflow/lib/engine/signals.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sig-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const T0 = Date.parse("2026-12-06T10:00:00Z");

test("signals: dedupe by key, ack once, re-open only on a newer `at`, prune acked ones that are gone", (t) => {
  const dir = tmp(t);
  assert.equal(signals.enqueue(dir, { key: "137:land", kind: "github", text: "PR #137 land" }, T0).added, true);
  assert.equal(signals.enqueue(dir, { key: "137:land", kind: "github", text: "again" }, T0 + 1000).added, false);
  signals.enqueue(dir, { key: "27:comment@2026-12-06T09:00:00Z", kind: "github", text: "comment" }, T0);
  signals.enqueue(dir, { key: "run:abc:lost", kind: "run", text: "lost" }, T0);
  assert.equal(signals.pendingSignals(dir).length, 3);
  assert.deepEqual(signals.ackSignals(dir, ["137:land", "nope:land"], { by: "overseer:1", now: T0 + 2000 }), { acked: ["137:land"], missing: ["nope:land"] });
  const acked = signals.allSignals(dir).find((s) => s.key === "137:land");
  signals.ackSignals(dir, ["137:land"], { now: T0 + 5000 });
  assert.equal(signals.allSignals(dir).find((s) => s.key === "137:land").ack.at, acked.ack.at);
  assert.equal(signals.pendingSignals(dir).length, 2);
  // The same situation, newer: re-opened.
  const again = signals.enqueue(dir, { key: "137:land", kind: "github", text: "landed again", at: new Date(T0 + 60_000).toISOString() }, T0 + 60_000);
  assert.equal(again.reopened, true);
  assert.equal(signals.pendingSignals(dir).length, 3);
  signals.ackSignals(dir, ["137:land", "run:abc:lost"], { now: T0 + 61_000 });
  // Only github signals are pruned here, and only when GitHub no longer shows them.
  assert.deepEqual(signals.pruneSignals(dir, { live: new Set(), before: T0 + 70_000, kinds: ["github"] }), ["137:land"]);
  assert.ok(signals.allSignals(dir).some((s) => s.key === "run:abc:lost"));
  assert.throws(() => signals.enqueue(dir, { key: "bad key", kind: "github" }), /signal key/);
  assert.throws(() => signals.enqueue(dir, { key: "1:x", kind: "weird" }), /signal kind/);
  assert.ok(readEvents(dir, { kind: "signal.ack" }).length >= 2);
});

test("decisions: open once per situation, answer with a listed option, apply once", (t) => {
  const dir = tmp(t);
  const req = { key: "run:r9:lost", question: "verifier for PR #144 was lost.", options: [{ id: "A", label: "retry" }, { id: "B", label: "ask the maintainer" }], run: "r9" };
  const first = decisions.requestDecision(dir, req, T0);
  assert.equal(first.created, true);
  assert.equal(first.decision.id, "d-1");
  assert.equal(decisions.requestDecision(dir, req, T0 + 1).created, false);
  assert.match(decisions.describeDecision(first.decision), /^Decision d-1: verifier for PR #144 was lost\. Options: A retry, B ask the maintainer\. Answer with `apm-flow decide d-1 <A\|B> \[--note \.\.\.\]`\.$/);
  assert.throws(() => decisions.decide(dir, "d-1", "Z"), /offers A, B, not Z/);
  assert.throws(() => decisions.decide(dir, "d-7", "A"), /no decision d-7/);
  const answered = decisions.decide(dir, "d-1", "a", { note: "once more", by: "alice", now: T0 + 2 });
  assert.equal(answered.answer.option, "A");
  assert.equal(answered.answer.note, "once more");
  assert.throws(() => decisions.decide(dir, "d-1", "B"), /already answered/);
  assert.equal(decisions.openDecisions(dir).length, 0);
  assert.equal(decisions.answeredDecisions(dir).length, 1);
  decisions.markApplied(dir, "d-1", "retry", T0 + 3);
  assert.equal(decisions.answeredDecisions(dir).length, 0);
  // The situation can be raised again once the first is answered.
  assert.equal(decisions.requestDecision(dir, req, T0 + 4).decision.id, "d-2");
  assert.throws(() => decisions.requestDecision(dir, { key: "k", question: "q?", options: [{ id: "A", label: "x" }] }), /at least two options/);
  assert.throws(() => decisions.requestDecision(dir, { key: "k", question: "q?", options: [{ id: "A", label: "x" }, { id: "a", label: "y" }] }), /must differ/);
  assert.deepEqual(readEvents(dir, { kind: "decision.answer" }).map((e) => [e.id, e.option, e.by]), [["d-1", "A", "alice"]]);
});

test("decisions: one-time A/B/C migration preserves answers and removes legacy choices", (t) => {
  const dir = tmp(t);
  const legacy = (key) => decisions.requestDecision(dir, {
    key, question: `${key}?`, options: [{ id: "A", label: "retry" }, { id: "B", label: "ask the maintainer" }, { id: "C", label: "drop it" }], run: key,
  }, T0).decision;
  const open = legacy("old-open");
  const retry = legacy("old-retry");
  const ask = legacy("old-ask");
  const drop = legacy("old-drop");
  decisions.decide(dir, retry.id, "A", { by: "alice", now: T0 + 1 });
  decisions.decide(dir, ask.id, "B", { by: "alice", now: T0 + 1 });
  decisions.decide(dir, drop.id, "C", { by: "alice", now: T0 + 1 });

  assert.deepEqual(decisions.migrateLegacyDecisions(dir, T0 + 2).sort(), [open.id, retry.id, ask.id, drop.id].sort());
  assert.deepEqual(decisions.readDecision(dir, open.id).options.map((option) => option.id), ["resume", "restart"]);
  assert.equal(decisions.readDecision(dir, retry.id).answer.option, "resume");
  assert.equal(decisions.readDecision(dir, ask.id).status, "open");
  assert.equal(decisions.readDecision(dir, drop.id).status, "dismissed");
  assert.deepEqual(decisions.migrateLegacyDecisions(dir, T0 + 3), [], "the migration is idempotent");
});
