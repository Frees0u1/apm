// Opt-in push notifications from webhook bursts: notices come only from the change between two GitHub reads.
import assert from "node:assert/strict";
import test from "node:test";
import { settingsSchema } from "../shared/contracts.ts";
import { createNotices, diffNotices, NOTICE_MIN_INTERVAL_MS, latestVerifierVerdict, type Notice, type Snapshot } from "../server/notices.ts";

const pr = (number: number, headSha = "a", ready = false) => ({ number, title: `PR ${number}`, headSha, ready });
const snap = (prs: Snapshot["prs"] = [], blocked: Snapshot["blocked"] = []): Snapshot => ({ prs, blocked });
const R = "o/r";

test("notify defaults off", () => {
  assert.equal(settingsSchema.parse({}).webhook.notify, false);
});

test("ready for approval only when a PR becomes ready, or is ready at a new head", () => {
  const n = (a: Snapshot, b: Snapshot) => diffNotices(R, a, b).notices.map((x) => x.key);
  assert.deepEqual(n(snap([pr(1)]), snap([pr(1, "a", true)])), ["o/r#1:ready:a"]);
  assert.deepEqual(n(snap([pr(1, "a", true)]), snap([pr(1, "a", true)])), []);
  assert.deepEqual(n(snap([pr(1, "a", true)]), snap([pr(1, "b", true)])), ["o/r#1:ready:b"]);
  assert.deepEqual(n(snap([pr(1, "a", true)]), snap([pr(1, "b", false)])), []);
  assert.deepEqual(n(snap([]), snap([pr(2, "c", true)])), ["o/r#2:ready:c"]);
  // A new consistent verdict on the same commit is observable when verdictRun or verdictAt changes.
  assert.deepEqual(
    n(snap([{ ...pr(1, "a", true), verdictRun: "r1", verdictAt: "t1" }]), snap([{ ...pr(1, "a", true), verdictRun: "r1", verdictAt: "t1" }])),
    [],
  );
  assert.deepEqual(
    n(snap([{ ...pr(1, "a", true), verdictRun: "r1", verdictAt: "t1" }]), snap([{ ...pr(1, "a", true), verdictRun: "r2", verdictAt: "t2" }])),
    ["o/r#1:ready:a:r2"],
  );
});

test("latestVerifierVerdict ignores reviewer, implementer, and untrusted apm:report comments on the same head", () => {
  const H = "a".repeat(40);
  const trusted = new Set(["alice", "apm-bot"]);
  const comments = [
    { login: "apm-bot[bot]", at: "2026-12-06T10:00:00Z", body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, run: "v1", role: "verifier", issue: 1, pr: 2, status: "pass", next: "maintainer", needs: null, head: H, summary: "ok" })}\n\`\`\`` },
    { login: "apm-bot[bot]", at: "2026-12-06T10:01:00Z", body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, run: "rev1", role: "reviewer", issue: 1, pr: 2, status: "reviewed", next: "review", needs: null, head: H, findings: [], summary: "ok" })}\n\`\`\`` },
    { login: "mallory", at: "2026-12-06T10:02:00Z", body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, run: "v-fake", role: "verifier", issue: 1, pr: 2, status: "pass", next: "maintainer", needs: null, head: H, summary: "fake" })}\n\`\`\`` },
  ];
  assert.deepEqual(latestVerifierVerdict(comments, H, trusted), { at: "2026-12-06T10:00:00Z", run: "v1" });
});

test("blocked only for an issue newly blocked; the notice carries Needed and opens the board", () => {
  const b = { number: 5, title: "T", needed: "Reply A or B", at: "t1" };
  const { notices } = diffNotices(R, snap(), snap([], [b]));
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, "APM ⛔ Blocked");
  assert.equal(notices[0].body, "#5 Reply A or B");
  assert.equal(notices[0].key, "o/r#5:blocked:t1");
  assert.equal(notices[0].event, "issue.blocked");
  assert.deepEqual(notices[0].ref, { kind: "issue", number: 5 });
  assert.deepEqual(notices[0].vars, { subject: "T", needed: "Reply A or B" });
  assert.deepEqual(diffNotices(R, snap([], [b]), snap([], [b])).notices, []);
});

type Over = Partial<{ merged: (n: number) => Promise<boolean>; read: () => Promise<Snapshot>; enabled: boolean; record: (n: Notice) => Promise<string | null>; language: string; recordTitle: (n: Notice) => string }>;

function harness(over: Over = {}) {
  const sent: string[] = [];
  const opened: Record<string, string>[] = [];
  const recorded: Notice[] = [];
  const bodies: string[] = [];
  const reads: number[] = [];
  const logs: string[] = [];
  const waits: number[] = [];
  const clock: { t: number; hold: Promise<void> | null } = { t: 1_000_000, hold: null };
  let state = snap();
  let enabled = over.enabled ?? true;
  const notices = createNotices({
    enabled: async () => enabled,
    read: over.read ? async () => { reads.push(1); return over.read!(); } : async () => { reads.push(1); return state; },
    merged: async (_r, n) => (over.merged ? over.merged(n) : true),
    // The log holds the message "logged: <body>", so a test can tell it from the local body.
    record: async (_r, n) => { recorded.push(n); return { channel: over.record ? await over.record(n) : "push", title: over.recordTitle ? over.recordTitle(n) : n.title, message: `logged: ${n.body}` }; },
    notify: async (n) => { sent.push(n.title + " " + n.key); opened.push(n.open.params); bodies.push(n.body); },
    language: () => over.language ?? "en",
    log: (m) => { logs.push(m); },
    // A fake clock: a wait ends at once and moves the time on, so a test never sleeps. `hold` keeps a wait open.
    now: () => clock.t,
    wait: async (ms) => { waits.push(ms); if (clock.hold) await clock.hold; clock.t += ms; },
  });
  return { notices, sent, opened, bodies, recorded, logs, reads, clock, waits, set: (s: Snapshot) => { state = s; }, enable: (v: boolean) => { enabled = v; } };
}

// One notice of each board event: PR 1 ready, PR 2 merged (it leaves the list), issue 3 blocked.
async function eachEvent(h: ReturnType<typeof harness>) {
  h.set(snap([pr(1), pr(2)]));
  await h.notices.onChange(R);
  h.set(snap([pr(1, "a", true)], [{ number: 3, title: "T", needed: "Reply A", at: "t" }]));
  await h.notices.onChange(R);
}

test("channel push: each board event is recorded and sends one notice that opens the notifications page", async () => {
  const h = harness();
  await eachEvent(h);
  assert.deepEqual(h.recorded.map((n) => n.event).sort(), ["issue.blocked", "pr.merged", "pr.ready"]);
  assert.equal(h.sent.length, 3);
  for (const p of h.opened) {
    assert.deepEqual(Object.keys(p).sort(), ["notifications", "repo"]);
    assert.equal(p.repo, R);
  }
  assert.equal(new Set(h.opened.map((p) => p.notifications)).size, 3);
  // The push carries the text of the log entry, so the push and the history read the same.
  assert.ok(h.bodies.every((b) => b.startsWith("logged: ")));
});

test("the push carries the recorded title, even when the kit records another language than the board", async () => {
  const zh: Record<string, string> = { "pr.ready": "APM ✅ 待批准", "pr.merged": "APM 🎉 已合并", "issue.blocked": "APM ⛔ 已阻塞" };
  const h = harness({ language: "en", recordTitle: (n) => zh[n.event] });
  await eachEvent(h);
  assert.deepEqual([...h.sent].sort(), [
    "APM ⛔ 已阻塞 o/r#3:blocked:t",
    "APM ✅ 待批准 o/r#1:ready:a",
    "APM 🎉 已合并 o/r#2:merged:a",
  ]);
});

test("the local text equals the catalog template, for the push sent when the record fails", async () => {
  const h = harness({ record: async () => { throw new Error("no checkout"); } });
  await eachEvent(h);
  const { renderNotify } = await import("../shared/notify-events.mjs");
  const want = h.recorded.map((n) => renderNotify(n.event, { ...n.vars, ref: n.ref }, "en").message).sort();
  assert.deepEqual([...h.bodies].sort(), want);
});

test("zh-CN fallback renders Chinese titles and keeps PR refs and titles unchanged when record fails", async () => {
  const h = harness({ language: "zh-CN", record: async () => { throw new Error("no checkout"); } });
  await eachEvent(h);
  assert.deepEqual([...h.sent].sort(), [
    "APM ⛔ 已阻塞 o/r#3:blocked:t",
    "APM ✅ 待批准 o/r#1:ready:a",
    "APM 🎉 已合并 o/r#2:merged:a",
  ]);
  assert.deepEqual([...h.bodies].sort(), ["#3 Reply A", "PR #1 PR 1", "PR #2 PR 2"]);
});

test("channel inbox or off: the event is recorded by the kit (which writes nothing for off) and no notice is sent", async () => {
  for (const channel of ["inbox", "off"]) {
    const h = harness({ record: async () => channel });
    await eachEvent(h);
    assert.equal(h.recorded.length, 3, channel);
    assert.deepEqual(h.sent, [], channel);
  }
});

test("a key the kit collapsed (null channel) sends no second notice", async () => {
  const seen = new Set<string>();
  const h = harness({ record: async (n) => (seen.has(n.key) ? null : (seen.add(n.key), "push")) });
  await eachEvent(h);
  h.set(snap([pr(1, "a", true)], [{ number: 3, title: "T", needed: "Reply A", at: "t" }]));
  await h.notices.onChange(R);
  assert.equal(h.sent.length, 3);
});

test("the merge key goes to the kit: the per-head key of a PR, the time of a block", async () => {
  const h = harness();
  await eachEvent(h);
  assert.deepEqual(h.recorded.map((n) => n.key).sort(), ["o/r#1:ready:a", "o/r#2:merged:a", "o/r#3:blocked:t"]);
});

test("when the record fails, the notice still goes out as a push and the error is logged", async () => {
  const h = harness({ record: async () => { throw new Error("no checkout"); } });
  await eachEvent(h);
  assert.equal(h.sent.length, 3);
  assert.equal(h.logs.filter((m) => m.includes("no checkout")).length, 3);
});

test("the first read sends nothing; a PR that left is Merged only when GitHub says so", async () => {
  const h = harness({ merged: async (n) => n === 1 });
  h.set(snap([pr(1), pr(2)]));
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, []);
  h.set(snap());
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, ["APM 🎉 Merged o/r#1:merged:a"]);
});

test("off: no read and no notice; turning it on does not announce what already waits", async () => {
  const h = harness({ enabled: false });
  h.set(snap([pr(1, "a", true)]));
  await h.notices.onChange(R);
  assert.equal(h.reads.length, 0);
  h.enable(true);
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, []);
});

test("a failed read sends nothing and keeps the last state", async () => {
  let fail = false;
  let s = snap([pr(1)]);
  const h = harness({ read: async () => { if (fail) throw new Error("boom"); return s; } });
  await h.notices.onChange(R);
  fail = true;
  await h.notices.onChange(R);
  fail = false;
  s = snap([pr(1, "a", true)]);
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, ["APM ✅ Ready for approval o/r#1:ready:a"]);
});

test("calls during one slow read cost at most one more read", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let n = 0;
  const h = harness({ read: async () => { if (n++ === 0) await gate; return snap(); } });
  const calls = [h.notices.onChange(R), h.notices.onChange(R), h.notices.onChange(R), h.notices.onChange(R)];
  release();
  await Promise.all(calls);
  assert.equal(h.reads.length, 2);
});

test("clear forgets the saved state: the next read after turning it on only records", async () => {
  const h = harness();
  h.set(snap([pr(1)]));
  await h.notices.onChange(R);
  h.notices.clear();
  h.set(snap([pr(1, "a", true)]));
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, []);
});

test("a read that finishes after notifications went off is not saved", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let slow = false;
  let s = snap([pr(1)]);
  const h = harness({ read: async () => { if (slow) await gate; return s; } });
  await h.notices.onChange(R);
  slow = true;
  const p = h.notices.onChange(R);
  h.enable(false);
  release();
  await p;
  h.enable(true);
  slow = false;
  s = snap([pr(1, "a", true)]);
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, []);
});

test("a read starts no sooner than the minimum interval after the previous read started (#2023 AC-4)", async () => {
  const h = harness();
  await h.notices.onChange(R);
  h.clock.t += 4_000;
  await h.notices.onChange(R);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.waits, [NOTICE_MIN_INTERVAL_MS - 4_000]);
  // Past the interval: no wait.
  h.clock.t += NOTICE_MIN_INTERVAL_MS;
  await h.notices.onChange(R);
  assert.equal(h.reads.length, 3);
  assert.equal(h.waits.length, 1);
});

test("a burst inside the interval costs one read at its end, and that read sees the newest change (#2023 AC-5)", async () => {
  const h = harness();
  h.set(snap([pr(1)]));
  await h.notices.onChange(R);
  let open!: () => void;
  h.clock.hold = new Promise<void>((r) => { open = r; });
  h.set(snap([pr(1, "a", true)]));
  const calls = [h.notices.onChange(R), h.notices.onChange(R), h.notices.onChange(R)];
  await new Promise((r) => setImmediate(r));
  assert.equal(h.reads.length, 1, "no read while the interval runs");
  open();
  await Promise.all(calls);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.sent, ["APM ✅ Ready for approval o/r#1:ready:a"]);
});

test("a burst during a running read is one more read, which also waits for the interval (#2023 AC-5)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let n = 0;
  const h = harness({ read: async () => { if (n++ === 0) await gate; return snap(); } });
  const calls = [h.notices.onChange(R), h.notices.onChange(R), h.notices.onChange(R)];
  await new Promise((r) => setImmediate(r));
  h.clock.t += 3_000;
  release();
  await Promise.all(calls);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.waits, [NOTICE_MIN_INTERVAL_MS - 3_000]);
});

test("a waiting read checks that notifications are still on: none went off, nothing is saved (#2023 AC-6)", async () => {
  const h = harness();
  h.set(snap([pr(1)]));
  await h.notices.onChange(R);
  let open!: () => void;
  h.clock.hold = new Promise<void>((r) => { open = r; });
  const p = h.notices.onChange(R);
  await new Promise((r) => setImmediate(r));
  h.enable(false);
  open();
  await p;
  assert.equal(h.reads.length, 1);
  // Turned on again: the first read only records, so what changed while it was off is not announced.
  h.enable(true);
  h.clock.hold = null;
  h.set(snap([pr(1, "a", true)]));
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, []);
});

test("a clock that steps back makes the wait at most one interval", async () => {
  const h = harness();
  await h.notices.onChange(R);
  h.clock.t -= 3_600_000;
  await h.notices.onChange(R);
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.waits, [NOTICE_MIN_INTERVAL_MS]);
});

test("each repository has its own interval", async () => {
  const h = harness();
  await h.notices.onChange(R);
  await h.notices.onChange("o/other");
  assert.equal(h.reads.length, 2);
  assert.deepEqual(h.waits, []);
});
