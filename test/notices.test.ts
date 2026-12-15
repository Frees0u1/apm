// Opt-in push notifications from webhook bursts: notices come only from the change between two GitHub reads.
import assert from "node:assert/strict";
import test from "node:test";
import { settingsSchema } from "../shared/contracts.ts";
import { createNotices, diffNotices, latestVerifierVerdict, type Snapshot } from "../server/notices.ts";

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
  assert.equal(notices[0].title, "Blocked");
  assert.equal(notices[0].body, "#5 Reply A or B");
  assert.equal(notices[0].key, "o/r#5:blocked:t1");
  assert.deepEqual(notices[0].open, { type: "screen", screenId: "apm", params: { repo: R, issue: "5" } });
  assert.deepEqual(diffNotices(R, snap([], [b]), snap([], [b])).notices, []);
});

function harness(over: Partial<{ merged: (n: number) => Promise<boolean>; read: () => Promise<Snapshot>; enabled: boolean }> = {}) {
  const sent: string[] = [];
  const reads: number[] = [];
  let state = snap();
  let enabled = over.enabled ?? true;
  const notices = createNotices({
    enabled: async () => enabled,
    read: over.read ? async () => { reads.push(1); return over.read!(); } : async () => { reads.push(1); return state; },
    merged: async (_r, n) => (over.merged ? over.merged(n) : true),
    notify: async (n) => { sent.push(n.title + " " + n.key); },
    log: () => {},
  });
  return { notices, sent, reads, set: (s: Snapshot) => { state = s; }, enable: (v: boolean) => { enabled = v; } };
}

test("the first read sends nothing; a PR that left is Merged only when GitHub says so", async () => {
  const h = harness({ merged: async (n) => n === 1 });
  h.set(snap([pr(1), pr(2)]));
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, []);
  h.set(snap());
  await h.notices.onChange(R);
  assert.deepEqual(h.sent, ["Merged o/r#1:merged:a"]);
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
  assert.deepEqual(h.sent, ["Ready for approval o/r#1:ready:a"]);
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
