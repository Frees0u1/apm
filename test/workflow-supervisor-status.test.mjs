import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildSupervisorInbox,
  prStatusReader,
  pruneSupervisorOutcomes,
  quietPendingStatus,
  recordSupervisorOutcome,
  SUPERVISOR_FAILED_NOTES,
  SUPERVISOR_HANDLED_MS,
  SUPERVISOR_OUTCOME_KEEP_MS,
  SUPERVISOR_QUIET_NOTES,
} from "../workflow/lib/engine/supervisor-status.mjs";
import { classifyForYou, countNeedsYou } from "../shared/for-you.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);

test("pruneSupervisorOutcomes drops entries older than 24h and recordSupervisorOutcome persists under lock", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pruned = pruneSupervisorOutcomes({
    fresh: { state: "handled", at: iso(T0 - 1000) },
    stale: { state: "handled", at: iso(T0 - SUPERVISOR_OUTCOME_KEEP_MS - 1) },
    bad: { state: "handled", at: "not-a-date" },
  }, T0);
  assert.deepEqual(Object.keys(pruned), ["fresh"]);

  recordSupervisorOutcome(dir, "p:r1:q1", { kind: "permission", state: "handled", note: "ok" }, T0 - SUPERVISOR_OUTCOME_KEEP_MS - 5000);
  recordSupervisorOutcome(dir, "p:r2:q2", { kind: "permission", state: "failed", note: "refused" }, T0);
  const doc = stateOf(dir).doc("supervisor").get();
  assert.deepEqual(Object.keys(doc.outcomes), ["p:r2:q2"]);
  assert.equal(doc.outcomes["p:r2:q2"].state, "failed");
});

test("buildSupervisorInbox returns null outside autopilot", () => {
  assert.equal(buildSupervisorInbox({ mode: "idle", now: T0 }), null);
  assert.equal(buildSupervisorInbox({ mode: "copilot", now: T0 }), null);
});

test("buildSupervisorInbox derives permission status precedence accurately", () => {
  const permissions = [
    { run: "r1", request: "q-native", kind: "question", at: iso(T0) },
    { run: "supervisor", request: "q-sup", at: iso(T0) },
    { run: "r1", request: "q-file-none", held: "intake-file", at: iso(T0) },
    { run: "r1", request: "q-file-note", held: "intake-file", supervisor: { note: "check filing", at: iso(T0 - 1000) }, at: iso(T0) },
    { run: "r1", request: "q-sup-newer", supervisor: { note: "needs human", at: iso(T0 - 500) }, at: iso(T0) },
    { run: "r1", request: "q-fail-newer", supervisor: { note: "old note", at: iso(T0 - 5000) }, at: iso(T0) },
    { run: "r1", request: "q-dead", at: iso(T0) },
    { run: "r1", request: "q-quiet", at: iso(T0) },
    { run: "r1", request: "q-idle-ack", at: iso(T0) },
    { run: "r1", request: "q-sup-ack", at: iso(T0) },
    { run: "r1", request: "q-alerted", at: iso(T0) },
    { run: "r1", request: "q-plain", at: iso(T0) },
  ];
  const supervisorDoc = {
    outcomes: {
      "p:r1:q-sup-newer": { kind: "permission", state: "failed", note: "old fail", at: iso(T0 - 1000) },
      "p:r1:q-fail-newer": { kind: "permission", state: "failed", note: "broker deny", at: iso(T0 - 1000) },
    },
    ledger: {
      lDead: { id: "lDead", kind: "permission", subject: { run: "r1", request: "q-dead" }, dead: { at: iso(T0 - 200) }, deliveries: [] },
      lQuiet: { id: "lQuiet", kind: "permission", subject: { run: "r1", request: "q-quiet" }, acked: { by: "engine", reason: "quiet-period", at: iso(T0 - 200) }, deliveries: [] },
      lIdle: { id: "lIdle", kind: "permission", subject: { run: "r1", request: "q-idle-ack" }, acked: { by: "engine", reason: "idle", at: iso(T0 - 200) }, deliveries: [] },
      lSupAck: { id: "lSupAck", kind: "permission", subject: { run: "r1", request: "q-sup-ack" }, acked: { by: "supervisor:a1", reason: "deferring", at: iso(T0 - 200) }, deliveries: [] },
      lAlert: { id: "lAlert", kind: "permission", subject: { run: "r1", request: "q-alerted" }, undeliveredAlerted: true, lastAlert: T0 - 300, deliveries: [] },
    },
  };
  const deadLetters = [{ id: "lDead", kind: "permission", deadAt: iso(T0 - 200), lastError: "no ack after 3 deliveries" }];
  const inbox = buildSupervisorInbox({ mode: "autopilot", supervisorDoc, deadLetters, permissions, now: T0 });

  assert.equal(inbox.byKey["p:r1:q-native"].state, "out-of-scope");
  assert.equal(inbox.byKey["p:supervisor:q-sup"].state, "out-of-scope");
  assert.equal(inbox.byKey["p:r1:q-file-none"].state, "out-of-scope");
  assert.deepEqual(inbox.byKey["p:r1:q-file-note"], { state: "escalated", note: "check filing", at: iso(T0 - 1000) });
  assert.deepEqual(inbox.byKey["p:r1:q-sup-newer"], { state: "escalated", note: "needs human", at: iso(T0 - 500) });
  assert.deepEqual(inbox.byKey["p:r1:q-fail-newer"], { state: "failed", note: "broker deny", at: iso(T0 - 1000) });
  assert.deepEqual(inbox.byKey["p:r1:q-dead"], { state: "failed", note: "no ack after 3 deliveries", at: iso(T0 - 200) });
  assert.equal(inbox.byKey["p:r1:q-quiet"].state, "pending");
  assert.equal(inbox.byKey["p:r1:q-idle-ack"].state, "out-of-scope");
  assert.deepEqual(inbox.byKey["p:r1:q-sup-ack"], { state: "escalated", note: "deferring", at: iso(T0 - 200) });
  assert.equal(inbox.byKey["p:r1:q-alerted"].state, "escalated");
  assert.equal(inbox.byKey["p:r1:q-plain"].state, "pending");
});

test("buildSupervisorInbox derives decision and PR status precedence and 10-minute handled list", () => {
  const allDecisions = [
    { id: "d-1", kind: "quota", status: "open", notifySupervisor: false, maintainerOnly: true, options: [{ id: "A" }] },
    { id: "d-2", kind: "ask", status: "open", maintainerOnly: true, options: [{ id: "A" }], recommendation: null },
    { id: "d-3", kind: "ask", status: "open", maintainerOnly: true, options: [{ id: "A" }], recommendation: { option: "A", why: "pick A", at: iso(T0 - 500) } },
    { id: "d-4", kind: "stalled", status: "open", maintainerOnly: false, options: [{ id: "retry" }], rejections: [{ answer: { fromAgent: true, option: "retry" }, reason: "mode changed", at: iso(T0 - 400) }], recommendation: { option: "retry", why: "try again", at: iso(T0 - 300) } },
    { id: "d-5", kind: "stalled", status: "open", maintainerOnly: false, options: [{ id: "retry" }], briefed: { agentId: "sup-1", at: iso(T0 - 800) } },
    { id: "d-6", kind: "stalled", status: "open", maintainerOnly: false, options: [{ id: "retry" }], recommendation: { option: "retry", why: "try again", at: iso(T0 - 300) } },
    { id: "d-7", kind: "host-fault", status: "open", maintainerOnly: false, options: [{ id: "wait" }, { id: "retry", maintainerOnly: true }] },
    { id: "d-8", kind: "stalled", status: "applied", title: "Stalled #8", ref: { issue: 8, pr: null }, options: [{ id: "hold", label: "Hold" }], answer: { option: "hold", note: "waiting on fix", fromAgent: true, at: iso(T0 - 60_000) } },
    { id: "d-9", kind: "stalled", status: "applied", title: "Old stalled", options: [{ id: "hold", label: "Hold" }], answer: { option: "hold", fromAgent: true, at: iso(T0 - SUPERVISOR_HANDLED_MS - 1000) } },
    { id: "d-10", kind: "stalled", status: "applied", title: "Human answered", options: [{ id: "hold", label: "Hold" }], answer: { option: "hold", fromAgent: false, at: iso(T0 - 10_000) } },
  ];
  const supervisorDoc = {
    outcomes: {
      [`pr:10:${H1}`]: { kind: "pr", state: "handled", pr: 10, head: H1, title: "Fix #10", note: "verified", summary: "Approved: verified", at: iso(T0 - 30_000) },
      [`pr:11:${H2}`]: { kind: "pr", state: "failed", pr: 11, head: H2, note: "checks red", at: iso(T0 - 20_000) },
      "p:r2:perm2": { kind: "permission", state: "handled", run: "r2", request: "perm2", title: "npm test", summary: "Allowed once: safe", note: "safe", at: iso(T0 - 10_000) },
      "p:r2:perm-old": { kind: "permission", state: "handled", run: "r2", request: "perm-old", title: "old", at: iso(T0 - SUPERVISOR_HANDLED_MS - 5000) },
    },
    ledger: {
      rDead: { id: "rDead", kind: "review", subject: { pr: 12, head: H1 }, dead: { at: iso(T0 - 100) }, deliveries: [] },
      rQuiet: { id: "rQuiet", kind: "review", subject: { pr: 13, head: H1 }, acked: { by: "engine", reason: "quiet-period-checked", at: iso(T0 - 100) }, deliveries: [] },
      rMig: { id: "rMig", kind: "review", subject: { pr: 14, head: H1 }, acked: { by: "engine", reason: "migrated", at: iso(T0 - 100) }, deliveries: [] },
    },
  };
  const deadLetters = [
    { id: "brief-1", kind: "brief", subject: { agentId: "sup-1", decisions: ["d-5"], events: [] }, deadAt: iso(T0 - 200), lastError: "send timeout" },
    { id: "rDead", kind: "review", deadAt: iso(T0 - 100), lastError: "window expired" },
  ];
  const inbox = buildSupervisorInbox({ mode: "autopilot", supervisorDoc, deadLetters, allDecisions, permissions: [], now: T0 });

  assert.equal(inbox.byKey["d:d-1"].state, "out-of-scope");
  assert.equal(inbox.byKey["d:d-2"].state, "out-of-scope");
  assert.deepEqual(inbox.byKey["d:d-3"], { state: "escalated", note: "pick A", at: iso(T0 - 500) });
  assert.deepEqual(inbox.byKey["d:d-4"], { state: "failed", note: "mode changed", at: iso(T0 - 400) });
  assert.deepEqual(inbox.byKey["d:d-5"], { state: "failed", note: "send timeout", at: iso(T0 - 200) });
  assert.deepEqual(inbox.byKey["d:d-6"], { state: "escalated", note: "try again", at: iso(T0 - 300) });
  assert.equal(inbox.byKey["d:d-7"].state, "pending");

  assert.deepEqual(inbox.byKey[`pr:10:${H1}`], { state: "handled", note: "verified", at: iso(T0 - 30_000) });
  assert.deepEqual(inbox.byKey[`pr:11:${H2}`], { state: "failed", note: SUPERVISOR_FAILED_NOTES.other, at: iso(T0 - 20_000), noteMsg: { key: "kit.forYou.supervisor.approveFailed.other" }, details: "checks red" }, "an outcome with no code gets the general message, and its raw note is the details");
  assert.deepEqual(inbox.byKey[`pr:12:${H1}`], { state: "failed", note: "window expired", at: iso(T0 - 100) });
  assert.equal(inbox.byKey[`pr:13:${H1}`].state, "pending");
  assert.equal(inbox.byKey[`pr:14:${H1}`].state, "out-of-scope");

  assert.deepEqual(inbox.handled.map((h) => h.key), ["p:r2:perm2", `pr:10:${H1}`, "d:d-8"]);
  assert.equal(inbox.handled[0].kind, "permission");
  assert.equal(inbox.handled[1].kind, "pr");
  assert.equal(inbox.handled[2].kind, "decision");
  assert.equal(inbox.handled[2].summary, "Hold: waiting on fix");
});

test("reviewer findings #3 & #4 (#1910): stale dead brief ignored after newer re-brief; newer PR ack overrides older failed outcome", () => {
  const allDecisions = [
    { id: "d-rebriefed", kind: "stalled", status: "open", maintainerOnly: false, options: [{ id: "retry" }], briefed: { agentId: "sup-1", at: iso(T0 - 100) } },
    { id: "d-same-ts", kind: "stalled", status: "open", maintainerOnly: false, options: [{ id: "retry" }], briefed: { agentId: "sup-1", at: iso(T0 - 500) } },
  ];
  const supervisorDoc = {
    outcomes: {
      [`pr:20:${H1}`]: { kind: "pr", state: "failed", pr: 20, head: H1, note: "non-green checks: ci(pending)", at: iso(T0 - 10_000) },
      [`pr:21:${H2}`]: { kind: "pr", state: "failed", pr: 21, head: H2, note: "new failure", at: iso(T0 - 1000) },
    },
    ledger: {
      rAckNewer: { id: "rAckNewer", kind: "review", subject: { pr: 20, head: H1 }, acked: { by: "supervisor:a1", reason: "leaving to maintainer: risky change", at: iso(T0 - 2000) }, deliveries: [] },
      rAckOlder: { id: "rAckOlder", kind: "review", subject: { pr: 21, head: H2 }, acked: { by: "supervisor:a1", reason: "old ack", at: iso(T0 - 5000) }, deliveries: [] },
    },
  };
  const deadLetters = [
    { id: "brief-old", kind: "brief", subject: { agentId: "sup-1", decisions: ["d-rebriefed", "d-same-ts"], events: [] }, deadAt: iso(T0 - 500), lastError: "old timeout" },
  ];
  const inbox = buildSupervisorInbox({ mode: "autopilot", supervisorDoc, deadLetters, allDecisions, permissions: [], now: T0 });

  assert.equal(inbox.byKey["d:d-rebriefed"].state, "pending", "dead brief older than d.briefed.at is ignored");
  assert.deepEqual(inbox.byKey["d:d-same-ts"], { state: "failed", note: "old timeout", at: iso(T0 - 500) }, "dead brief at same timestamp still matches");
  assert.deepEqual(inbox.byKey[`pr:20:${H1}`], { state: "escalated", note: "leaving to maintainer: risky change", at: iso(T0 - 2000), details: "non-green checks: ci(pending)" }, "newer PR ack overrides older failed outcome and keeps its gate text as details");
  assert.deepEqual(inbox.byKey[`pr:21:${H2}`], { state: "failed", note: SUPERVISOR_FAILED_NOTES.other, at: iso(T0 - 1000), noteMsg: { key: "kit.forYou.supervisor.approveFailed.other" }, details: "new failure" }, "newer failed outcome still wins over older ack");
});

test("prStatusReader gives the board's status of one PR head from the same doc", () => {
  const supervisorDoc = {
    outcomes: { [`pr:11:${H1}`]: { kind: "pr", state: "handled", note: "approved", at: iso(T0) } },
    ledger: {
      rEsc: { id: "rEsc", kind: "review", subject: { pr: 10, head: H1 }, acked: { by: "supervisor:a1", reason: "the approving account is the PR author", at: iso(T0 - 100) }, deliveries: [] },
      rDead: { id: "rDead", kind: "review", subject: { pr: 12, head: H1 }, dead: { at: iso(T0 - 100) }, deliveries: [] },
    },
  };
  const statusOf = prStatusReader({ supervisorDoc, deadLetters: [{ id: "rDead", kind: "review", deadAt: iso(T0 - 100), lastError: "window expired" }] });
  assert.deepEqual(statusOf(10, H1), { state: "escalated", note: "the approving account is the PR author", at: iso(T0 - 100) });
  assert.equal(statusOf(10, H2).state, "pending", "an escalation on another head does not mark this head");
  assert.equal(statusOf(11, H1).state, "handled");
  assert.equal(statusOf(12, H1).state, "failed");
  assert.equal(prStatusReader()(10, H1).state, "pending", "no doc: pending");
});

const reviewDoc = (acked, outcome = null) => ({
  outcomes: outcome ? { [`pr:30:${H1}`]: { kind: "pr", state: "failed", pr: 30, head: H1, ...outcome } } : {},
  ledger: { r30: { id: "r30", kind: "review", subject: { pr: 30, head: H1 }, acked, deliveries: [] } },
});
const statusOf30 = (doc) => prStatusReader({ supervisorDoc: doc })(30, H1);

test("AC-1/AC-6: a skip ack with only skipApproval is escalated, with the reason and a skip message", () => {
  const status = statusOf30(reviewDoc({ by: "supervisor:a1", reason: "", skipApproval: "the verifier proof is stale", at: iso(T0) }));
  assert.equal(status.state, "escalated", "the merge queue still counts it as needing the maintainer");
  assert.equal(status.note, "The supervisor did not approve: the verifier proof is stale. Review this PR.");
  assert.deepEqual(status.noteMsg, { key: "kit.forYou.supervisor.skipped", vars: { reason: "the verifier proof is stale" } });
  assert.equal(status.at, iso(T0));
});

test("AC-2: a newer skip ack shows its reason, and the older failed gate text is the details", () => {
  const status = statusOf30(reviewDoc(
    { by: "supervisor:a1", reason: "", skipApproval: "already approved", at: iso(T0) },
    { note: "PR #30 failed verifier proof (recorded=false)", code: "verifier-proof", at: iso(T0 - 5000) },
  ));
  assert.equal(status.state, "escalated");
  assert.equal(status.noteMsg.key, "kit.forYou.supervisor.skipped");
  assert.equal(status.details, "PR #30 failed verifier proof (recorded=false)");
});

test("review fix: a skip reason keeps no double full stop, and the ack's own reason stays as details with the gate text", () => {
  const dotted = statusOf30(reviewDoc({ by: "supervisor:a1", reason: "", skipApproval: "the verifier proof is stale.", at: iso(T0) }));
  assert.equal(dotted.note, "The supervisor did not approve: the verifier proof is stale. Review this PR.");
  assert.deepEqual(dotted.noteMsg.vars, { reason: "the verifier proof is stale" });
  const money = statusOf30(reviewDoc({ by: "supervisor:a1", reason: "", skipApproval: "costs $& and $1 extra", at: iso(T0) }));
  assert.equal(money.note, "The supervisor did not approve: costs $& and $1 extra. Review this PR.", "a $ pattern in the reason is text");
  const only = statusOf30(reviewDoc({ by: "supervisor:a1", reason: "", skipApproval: "...", at: iso(T0) }));
  assert.deepEqual(only.noteMsg.vars, { reason: "..." }, "a reason that is only punctuation stays as written");

  const both = statusOf30(reviewDoc(
    { by: "supervisor:a1", reason: "risky migration, wants human eyes", skipApproval: "already approved", at: iso(T0) },
    { note: "PR #30 has non-green checks", code: "checks", at: iso(T0 - 5000) },
  ));
  assert.equal(both.noteMsg.key, "kit.forYou.supervisor.skipped");
  assert.equal(both.details, "risky migration, wants human eyes\nPR #30 has non-green checks");
  assert.equal(statusOf30(reviewDoc({ by: "supervisor:a1", reason: "risky migration", skipApproval: "x", at: iso(T0) })).details, "risky migration");
});

test("review fix: a newer ledger status with no note still carries the failed gate text as details", () => {
  const status = statusOf30(reviewDoc({ by: "supervisor:a1", reason: "", at: iso(T0) }, { note: "PR #30 failed verifier proof", code: "verifier-proof", at: iso(T0 - 5000) }));
  assert.equal(status.note, null);
  assert.equal(status.details, "PR #30 failed verifier proof");
});

test("AC-3/AC-4: a failed approve maps its gate code to a plain note, and an unknown or missing code to the general one", () => {
  const raw = "PR #30 at 1111111 failed verifier proof (recorded=false)";
  const proof = statusOf30({ outcomes: { [`pr:30:${H1}`]: { kind: "pr", state: "failed", note: raw, code: "verifier-proof", at: iso(T0) } } });
  assert.equal(proof.state, "failed");
  assert.equal(proof.note, SUPERVISOR_FAILED_NOTES["verifier-proof"]);
  assert.match(proof.note, /Review this PR or wait for a new verifier run/);
  assert.deepEqual(proof.noteMsg, { key: "kit.forYou.supervisor.approveFailed.verifier-proof" });
  assert.equal(proof.details, raw);
  for (const code of [undefined, "no-such-code", "__proto__"]) {
    const other = statusOf30({ outcomes: { [`pr:30:${H1}`]: { kind: "pr", state: "failed", note: raw, ...(code ? { code } : {}), at: iso(T0) } } });
    assert.equal(other.note, SUPERVISOR_FAILED_NOTES.other, String(code));
    assert.equal(other.noteMsg.key, "kit.forYou.supervisor.approveFailed.other");
    assert.equal(other.details, raw);
  }
});

test("AC-5: an old ack with only a reason keeps that reason as its note", () => {
  const status = statusOf30(reviewDoc({ by: "supervisor:a1", reason: "leaving to maintainer: risky change", at: iso(T0) }));
  assert.deepEqual(status, { state: "escalated", note: "leaving to maintainer: risky change", at: iso(T0) });
});

test("AC-8: a handled outcome still wins, and the ledger state of a new head is not marked by an old one", () => {
  const doc = reviewDoc({ by: "supervisor:a1", reason: "", skipApproval: "x", at: iso(T0 - 1000) }, { note: "n", code: "checks", at: iso(T0 - 2000) });
  doc.outcomes[`pr:30:${H1}`] = { kind: "pr", state: "handled", note: "approved", at: iso(T0) };
  assert.deepEqual(statusOf30(doc), { state: "handled", note: "approved", at: iso(T0) });
  assert.equal(prStatusReader({ supervisorDoc: doc })(30, H2).state, "pending");
});

test("AC-4 (#2628): quiet period attaches localized note and noteMsg to waiting PR cards while keeping pending state, counts, and non-pending states unchanged", () => {
  // T0 is 2026-12-24T12:00:00Z = 20:00 in Asia/Singapore.
  const sameDayUntil = "2026-12-24T15:30:00.000Z"; // 23:30 in Asia/Singapore
  const nextDayUntil = "2026-12-24T17:30:00.000Z"; // 2026-12-25 01:30 in Asia/Singapore

  const qPausedSame = quietPendingStatus({ reason: "paused", until: sameDayUntil }, { now: T0, timeZone: "Asia/Singapore" });
  assert.deepEqual(qPausedSame, {
    state: "pending",
    note: "Supervisor is paused until 23:30.",
    at: null,
    noteMsg: { key: "kit.forYou.supervisor.quiet.pausedUntil", vars: { time: "23:30" } },
  });

  const qExhaustedNext = quietPendingStatus({ reason: "exhausted", until: nextDayUntil }, { now: T0, timeZone: "Asia/Singapore" });
  assert.deepEqual(qExhaustedNext, {
    state: "pending",
    note: "Supervisor is out of quota until 2026-12-25 01:30.",
    at: null,
    noteMsg: { key: "kit.forYou.supervisor.quiet.exhaustedUntil", vars: { time: "2026-12-25 01:30" } },
  });
  assert.doesNotMatch(qExhaustedNext.note, /exhausted/i);

  const qNoEnd = quietPendingStatus({ reason: "exhausted", until: null }, { now: T0, timeZone: "Asia/Singapore" });
  assert.deepEqual(qNoEnd, {
    state: "pending",
    note: SUPERVISOR_QUIET_NOTES.exhausted,
    at: null,
    noteMsg: { key: "kit.forYou.supervisor.quiet.exhausted" },
  });
  assert.doesNotMatch(qNoEnd.note, /exhausted/i);

  const supervisorDoc = {
    quiet: { since: T0 - 60_000, until: sameDayUntil, reason: "paused", provider: null },
    ledger: {
      "review:30": { id: "review:30", kind: "review", subject: { pr: 30, head: H1 }, deliveries: [], acked: null, first: T0 - 30_000 },
      "review:31": { id: "review:31", kind: "review", subject: { pr: 31, head: H1 }, deliveries: [], acked: { at: iso(T0 - 1000), by: "supervisor:a1", reason: "risky" }, first: T0 - 30_000 },
      "review:32": { id: "review:32", kind: "review", subject: { pr: 32, head: H1 }, deliveries: [], acked: { at: iso(T0 - 1000), by: "engine", reason: "idle" }, first: T0 - 30_000 },
    },
    outcomes: {
      [`pr:33:${H1}`]: { kind: "pr", state: "handled", note: "approved", at: iso(T0 - 1000) },
      [`pr:34:${H1}`]: { kind: "pr", state: "failed", code: "checks", note: "CI red", at: iso(T0 - 1000) },
    },
  };

  const inbox = buildSupervisorInbox({ mode: "autopilot", supervisorDoc, now: T0, timeZone: "Asia/Singapore" });
  assert.deepEqual(inbox.quietPrStatus, qPausedSame);
  assert.deepEqual(inbox.byKey[`pr:30:${H1}`], qPausedSame, "pending ledger PR gets quiet note");
  assert.equal(inbox.byKey[`pr:31:${H1}`].state, "escalated", "escalated stays unchanged");
  assert.equal(inbox.byKey[`pr:32:${H1}`].state, "out-of-scope", "out-of-scope stays unchanged");
  assert.equal(inbox.byKey[`pr:33:${H1}`].state, "handled", "handled stays unchanged");
  assert.equal(inbox.byKey[`pr:34:${H1}`].state, "failed", "failed stays unchanged");

  // prStatusReader agrees and keeps state pending (never escalated in merge queue).
  const readPr = prStatusReader({ supervisorDoc, now: T0, timeZone: "Asia/Singapore" });
  assert.deepEqual(readPr(30, H1), qPausedSame);
  assert.deepEqual(readPr(35, H1), qPausedSame);
  assert.equal(readPr(31, H1).state, "escalated");

  // classifyForYou applies quietPrStatus to eligible waiting PRs without a byKey entry, leaves mine and drafts out-of-scope, and keeps countNeedsYou unchanged.
  const fy = classifyForYou({
    supervisorMode: "autopilot",
    supervisorInbox: inbox,
    prs: [
      { pr: 30, title: "in ledger", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
      { pr: 35, title: "not in ledger yet", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass" },
      { pr: 36, title: "mine", headSha: H1, states: ["PendingReview"], checks: "pass", verdict: "pass", mine: true },
      { pr: 37, title: "draft", headSha: H1, isDraft: true, states: ["DesignReview"], checks: "pass", verdict: "none" },
    ],
  });
  const byPr = new Map(fy.needsYou.items.filter((i) => i.kind === "pr").map((i) => [i.pr, i.supervisorStatus]));
  assert.deepEqual(byPr.get(30), qPausedSame);
  assert.deepEqual(byPr.get(35), qPausedSame);
  assert.equal(byPr.get(36).state, "out-of-scope");
  assert.equal(byPr.get(37).state, "out-of-scope");
  // Only mine (36) and draft (37) count in Needs you; pending quiet PRs (30, 35) do not increase countNeedsYou.
  assert.equal(countNeedsYou(fy.needsYou.items).counts.pr, 2);
});

test("AC-4 (#2864): changes-requested failed outcome names reviewer, short review head, and clearing action, with no-vars fallback", () => {
  const raw = "PR #30 has unresolved change request by Frees0u1 on d50b92a";
  const withVars = statusOf30({
    outcomes: {
      [`pr:30:${H1}`]: { kind: "pr", state: "failed", note: raw, code: "changes-requested", vars: { reviewer: "Frees0u1", head: "d50b92a" }, at: iso(T0) },
    },
  });
  assert.equal(withVars.state, "failed");
  assert.equal(withVars.note, "Frees0u1 requested changes on d50b92a. Approve this head, or dismiss the review.");
  assert.deepEqual(withVars.noteMsg, { key: "kit.forYou.supervisor.approveFailed.changes-requested-review", vars: { reviewer: "Frees0u1", head: "d50b92a" } });
  assert.equal(withVars.details, raw);

  // Older outcome without vars falls back to the no-vars clearing action.
  const noVars = statusOf30({
    outcomes: {
      [`pr:30:${H1}`]: { kind: "pr", state: "failed", note: "PR #30 has unresolved change requests", code: "changes-requested", at: iso(T0) },
    },
  });
  assert.equal(noVars.state, "failed");
  assert.equal(noVars.note, SUPERVISOR_FAILED_NOTES["changes-requested"]);
  assert.match(noVars.note, /Approve this head, or dismiss the review\./);
  assert.deepEqual(noVars.noteMsg, { key: "kit.forYou.supervisor.approveFailed.changes-requested" });
});
