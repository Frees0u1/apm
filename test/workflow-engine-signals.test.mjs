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

test("settlement protects live, open and new signals and gates GitHub cleanup", async (t) => {
  const { settleSignals } = await import("../workflow/lib/engine/signal-expiry.mjs");
  const { memoryState, filesState } = await import("../workflow/lib/engine/state/index.mjs");
  const dir = tmp(t);
  for (const state of [memoryState(), filesState(dir)]) {
    const engine = { dir, state, now: () => T0, config: { state: { keepDays: 1 } } };
    for (const key of ["1:land", "2:land", "3:land", "4:land", "5:land"]) {
      signals.enqueue(state, { key, kind: "github" }, T0 - (key.startsWith("3") ? 86400001 : 1));
    }
    signals.enqueue(state, { key: "ready:x:pr-6", kind: "ready" }, T0 - 1);
    signals.enqueue(state, { key: "ready:x:issue-7", kind: "ready" }, T0);
    const snap = { issues: [{ number: 1 }, { number: 3 }], prs: [{ number: 2 }] };
    assert.deepEqual(settleSignals(engine, snap, [], T0), ["ready:x:pr-6"]);
    engine.gh = {};
    assert.deepEqual(settleSignals(engine, snap, [{ key: "5:land" }], T0).sort(), ["3:land", "4:land"]);
    assert.equal(signals.allSignals(state).length, 4);
  }
});

test("signals: expiry drops settled or old unacked kinds, never a signal queued at or after `before`, never github or ready", (t) => {
  const dir = tmp(t);
  const DAY = 24 * 60 * 60 * 1000;
  signals.enqueue(dir, { key: "run:a:recorded", kind: "run" }, T0);
  signals.enqueue(dir, { key: "merged:1", kind: "merged" }, T0 - 2 * DAY);
  signals.enqueue(dir, { key: "merged:2", kind: "merged" }, T0);
  signals.enqueue(dir, { key: "permission:a:r", kind: "permission" }, T0 - 2 * DAY);
  signals.enqueue(dir, { key: "engine:pause:x", kind: "engine" }, T0 - 2 * DAY);
  signals.enqueue(dir, { key: "1:land", kind: "github" }, T0 - 2 * DAY);
  signals.enqueue(dir, { key: "ready:implementer", kind: "ready" }, T0 - 2 * DAY);
  signals.enqueue(dir, { key: "run:b:lost", kind: "run" }, T0 + 5000);
  const gone = signals.expireSignals(dir, { live: new Set(["engine:pause:x"]), before: T0 + 1000, now: T0 + 1000, settled: (s) => s.key === "run:a:recorded" });
  // A permission is kept unless settled, however old; the live pause stays; run:b was queued after `before`.
  assert.deepEqual(gone.sort(), ["merged:1", "run:a:recorded"]);
  assert.deepEqual(signals.allSignals(dir).map((s) => s.key).sort(), ["1:land", "engine:pause:x", "merged:2", "permission:a:r", "ready:implementer", "run:b:lost"]);
  assert.equal(signals.permissionKey("run1", "a b/c"), "permission:run1:a_b_c");
});

test("signals: dedupe by key, ack once, re-open only on a newer `at`, prune acked ones that are gone", (t) => {
  const dir = tmp(t);
  assert.equal(signals.enqueue(dir, { key: "137:land", kind: "github", text: "PR #137 land" }, T0).added, true);
  assert.equal(signals.enqueue(dir, { key: "137:land", kind: "github", text: "again" }, T0 + 1000).added, false);
  signals.enqueue(dir, { key: "27:comment@2026-12-06T09:00:00Z", kind: "github", text: "comment" }, T0);
  signals.enqueue(dir, { key: "run:abc:lost", kind: "run", text: "lost" }, T0);
  assert.equal(signals.pendingSignals(dir).length, 3);
  assert.deepEqual(signals.ackSignals(dir, ["137:land", "nope:land"], { by: "supervisor:1", now: T0 + 2000 }), { acked: ["137:land"], missing: ["nope:land"] });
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

const opts = [{ id: "retry", label: "Run the verifier again", effect: "a fresh verifier run starts" }, { id: "hold", label: "Hold PR #144", effect: "a runtime hold on PR #144" }];
const stalledReq = (key, extra = {}) => ({
  kind: "stalled", key, ref: { issue: 12, pr: 144 }, target: "pr-144", question: "PR #144 stalled: the verifier was lost twice.",
  facts: { original: "codex/gpt-5", proposed: "the profile's choice when the run starts", quota: "codex available" }, options: opts, run: "r9", ...extra,
});

test("decisions: only two kinds; open once per situation, answer with a listed option, apply once", (t) => {
  const dir = tmp(t);
  const first = decisions.requestDecision(dir, stalledReq("stall:a"), T0);
  assert.equal(first.created, true);
  assert.equal(first.decision.id, "d-1");
  assert.equal(decisions.requestDecision(dir, stalledReq("stall:a"), T0 + 1).created, false, "the same situation is asked once");
  // The text lists the facts and what each option does, and how to answer.
  assert.equal(decisions.describeDecision(first.decision),
    "Decision d-1 (stalled, #12 (PR #144)): PR #144 stalled: the verifier was lost twice. Facts: original model codex/gpt-5; proposed model the profile's choice when the run starts; quota now: codex available. " +
    "Options: retry (Run the verifier again): a fresh verifier run starts | hold (Hold PR #144): a runtime hold on PR #144. Answer with `apm-flow decide d-1 <retry|hold> [--note ...]`.");
  assert.throws(() => decisions.decide(dir, "d-1", "Z"), /offers retry, hold, not Z/);
  assert.throws(() => decisions.decide(dir, "d-7", "retry"), /no decision d-7/);
  const answered = decisions.decide(dir, "d-1", "RETRY", { note: "once more", by: "supervisor:1", fromAgent: true, now: T0 + 2 });
  assert.equal(answered.answer.option, "retry");
  assert.equal(answered.answer.note, "once more");
  assert.throws(() => decisions.decide(dir, "d-1", "hold"), /already answered/);
  assert.equal(decisions.openDecisions(dir).length, 0);
  assert.equal(decisions.answeredDecisions(dir).length, 1);
  decisions.markApplied(dir, "d-1", "retry", T0 + 3);
  assert.equal(decisions.answeredDecisions(dir).length, 0);
  assert.equal(decisions.requestDecision(dir, stalledReq("stall:a"), T0 + 4).decision.id, "d-2", "raised again once the first is answered");
  assert.throws(() => decisions.requestDecision(dir, { ...stalledReq("k"), kind: "agent-create" }), /a decision kind is one of implementer-handoff, stalled/);
  assert.throws(() => decisions.requestDecision(dir, { ...stalledReq("k"), kind: "budget" }), /a decision kind/);
  assert.throws(() => decisions.requestDecision(dir, stalledReq("k", { options: [opts[0]] })), /at least two options/);
  assert.throws(() => decisions.requestDecision(dir, stalledReq("k", { options: [opts[0], { ...opts[1], id: "RETRY" }] })), /must differ/);
  assert.throws(() => decisions.requestDecision(dir, stalledReq("k", { options: [opts[0], { id: "hold", label: "Hold" }] })), /option hold needs its effect/);
  assert.deepEqual(readEvents(dir, { kind: "decision.answer" }).map((e) => [e.id, e.option, e.by]), [["d-1", "retry", "supervisor:1"]]);
});

test("decisions: a newer decision for the same target and kind supersedes the older one, with a pointer", (t) => {
  const dir = tmp(t);
  const old = decisions.requestDecision(dir, stalledReq("stall:a"), T0).decision;
  // Another kind, or another target, is not superseded.
  const handoff = decisions.requestDecision(dir, {
    kind: "implementer-handoff", key: "handoff:12", ref: { issue: 12 }, maintainerOnly: true, question: "Move #12?",
    options: [{ id: "model-1", label: "Move #12 to claude", effect: "pinned to claude" }, { id: "wait", label: "Keep codex and wait", effect: "nothing changes" }],
  }, T0).decision;
  const other = decisions.requestDecision(dir, stalledReq("stall:c", { target: "pr-145" }), T0).decision;
  const next = decisions.requestDecision(dir, stalledReq("stall:b"), T0 + 1);
  assert.deepEqual(next.superseded, [old.id]);
  const closed = decisions.readDecision(dir, old.id);
  assert.deepEqual([closed.status, closed.supersededBy], ["superseded", next.decision.id]);
  assert.deepEqual(decisions.openDecisions(dir).map((d) => d.id).sort(), [handoff.id, other.id, next.decision.id].sort());
  assert.throws(() => decisions.decide(dir, old.id, "retry"), new RegExp(`already superseded by ${next.decision.id}`));
  assert.deepEqual(readEvents(dir, { kind: "decision" }).at(-1).supersedes, [old.id]);
});

test("decisions: maintainer-only decisions refuse agents; any open decision takes a recommendation", (t) => {
  const dir = tmp(t);
  const d = decisions.requestDecision(dir, {
    kind: "implementer-handoff", key: "handoff:12", ref: { issue: 12 }, maintainerOnly: true, question: "#12 is pinned to codex, and codex is gone.",
    facts: { original: "codex/gpt-5", proposed: "claude", quota: "codex unavailable (removed), claude available" },
    options: [{ id: "model-1", label: "Move #12 to claude", effect: "#12 is pinned to claude" }, { id: "wait", label: "Keep codex and wait", effect: "nothing changes" }],
  }, T0).decision;
  assert.equal(d.notifySupervisor, true, "the supervisor is briefed, so it can recommend");
  assert.throws(() => decisions.decide(dir, d.id, "model-1", { by: "supervisor:1", fromAgent: true }), (e) => e.code === "MAINTAINER_ONLY");
  assert.throws(() => decisions.recommend(dir, d.id, "model-1", { by: "supervisor:1" }), (e) => e.code === "NO_WHY");
  assert.throws(() => decisions.recommend(dir, d.id, "model-9", { why: "x" }), (e) => e.code === "BAD_OPTION");
  const rec = decisions.recommend(dir, d.id, "MODEL-1", { why: "codex was removed from the profile", by: "supervisor:1", now: T0 + 1 });
  assert.deepEqual([rec.status, rec.recommendation.option, rec.recommendation.by], ["open", "model-1", "supervisor:1"]);
  const text = decisions.describeDecision(rec);
  assert.match(text, /Facts: original model codex\/gpt-5; proposed model claude; quota now: codex unavailable \(removed\), claude available\./);
  assert.match(text, /The supervisor recommends model-1: codex was removed from the profile\. Maintainer only; the supervisor may recommend/);
  const done = decisions.decide(dir, d.id, "model-1", { by: "alice", now: T0 + 2 });
  assert.equal(done.recommendation.option, "model-1", "the recommendation stays on the record");
  assert.throws(() => decisions.recommend(dir, d.id, "wait", { why: "x" }), (e) => e.code === "ANSWERED");
});

test("settleSignals expires through the engine's own state, not the directory's", async (t) => {
  const { settleSignals } = await import("../workflow/lib/engine/signal-expiry.mjs");
  const { memoryState } = await import("../workflow/lib/engine/state/index.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-settle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = memoryState();
  const T = Date.parse("2026-12-06T10:00:00Z");
  signals.enqueue(state, { key: "run:gone:ended", kind: "run" }, T);
  const gone = settleSignals({ dir, state, now: () => T + 1000 }, null, [], T + 500);
  assert.deepEqual(gone, ["run:gone:ended"]);
  assert.deepEqual(signals.allSignals(state), []);
});
