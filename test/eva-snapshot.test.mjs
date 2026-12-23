import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { INTERVENTION_EVENT_KINDS, main, readSnapshot } from "../scripts/eva/snapshot.mjs";

const SINCE = "2026-12-10T00:00:00Z";
const UNTIL = "2026-12-12T00:00:00Z";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "eva-snap-"));
}
function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
const run = (id, admitted, extra = {}) => ({ run: id, role: "implementer", phase: "implement", attempt: 1, state: "done", ref: { issue: 5, pr: 7 }, profile: "claude", provider: "claude", model: "claude-x", times: { admitted, updated: admitted }, ...extra });
const putRun = (dir, rec, flat = false) => write(dir, flat ? `runs/${rec.run}.json` : `runs/${rec.times.admitted.slice(0, 10)}/${rec.run}.json`, JSON.stringify(rec));
const merged = (pr, at, extra = {}) => JSON.stringify({ at, kind: "merged", pr, issue: 5, sha: "abcdef1234567", base: "main", files: ["src/a.mjs"], ...extra });
const ciEvent = (issue, pr, at, head = "abcdef1234567", failurePart = "1001,1002", extra = {}) =>
  JSON.stringify({
    at,
    kind: "implementer.event",
    event: "ci-fix",
    issue,
    pr,
    head,
    key: `ci-fix:${head}:${failurePart}`,
    source: "ci",
    ...extra,
  });
const putEvents = (dir, day, ...lines) => write(dir, `events/${day}.jsonl`, `${lines.join("\n")}\n`);
const snap = (dir, limits) => readSnapshot(dir, { since: SINCE, until: UNTIL, limits });

function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

test("shape: version, window, cutoff, limits, unknown origin/domain/size", () => {
  const dir = tmp();
  putEvents(dir, "2026-12-10", merged(7, "2026-12-10T08:00:00Z"));
  putRun(dir, run("r1", "2026-12-10T07:00:00Z"));
  const s = snap(dir);
  assert.equal(s.v, 1);
  assert.equal(s.kind, "eva.snapshot");
  assert.deepEqual(s.window, { since: "2026-12-10T00:00:00.000Z", until: "2026-12-12T00:00:00.000Z" });
  assert.equal(s.cutoff, s.window.until);
  assert.deepEqual(s.inputs, {
    runs: { recordVersion: 2 },
    events: { kinds: ["merged", "implementer.event", ...INTERVENTION_EVENT_KINDS] },
    decisions: { recordVersion: 1 },
  });
  assert.deepEqual(s.events, []);
  assert.deepEqual(s.decisions, []);
  assert.equal(s.runs.length, 1);
  assert.equal(s.merged.length, 1);
  assert.deepEqual(s.ciEvents, []);
  assert.deepEqual(s.implementerEvents, []);
  assert.equal(s.merged[0].origin, "unknown");
  assert.equal(s.merged[0].domain, "unknown");
  assert.equal(s.merged[0].size, "unknown");
});

test("merged: origin, size and domain are kept from the event; invalid values give unknown or other and count as nulled", () => {
  const dir = tmp();
  putEvents(dir, "2026-12-10",
    merged(7, "2026-12-10T08:00:00Z", { origin: "generated", size: "M", domain: "Kit" }),
    merged(8, "2026-12-10T09:00:00Z", { origin: "human" }),
    merged(9, "2026-12-10T10:00:00Z", { origin: "/home/x secret", size: "a b", domain: "../x" }));
  const s = snap(dir);
  const by = Object.fromEntries(s.merged.map((m) => [m.pr, m]));
  assert.deepEqual([by[7].origin, by[7].size, by[7].domain], ["generated", "M", "Kit"]);
  assert.deepEqual([by[8].origin, by[8].size, by[8].domain], ["human", "unknown", "unknown"]);
  assert.deepEqual([by[9].origin, by[9].size, by[9].domain], ["other", "unknown", "unknown"]);
  assert.equal(s.coverage.events.nulled, 3);
  assert.doesNotMatch(JSON.stringify(s), /secret/);
});

test("since and until are required and nothing defaults to now", () => {
  assert.throws(() => readSnapshot(tmp(), { since: SINCE }), /required/);
  assert.throws(() => readSnapshot(tmp(), { until: UNTIL }), /required/);
  assert.throws(() => readSnapshot(tmp(), { since: UNTIL, until: SINCE }), /before/);
  return assert.rejects(main(["--since", SINCE]), /--until/);
});

test("window is half open and honours UTC day-file edges", () => {
  const dir = tmp();
  putEvents(dir, "2026-12-09", merged(1, "2026-12-09T23:59:59Z"));
  putEvents(dir, "2026-12-10", merged(2, "2026-12-10T00:00:00Z"));
  putEvents(dir, "2026-12-11", merged(3, "2026-12-11T23:59:59Z"));
  putEvents(dir, "2026-12-12", merged(4, "2026-12-12T00:00:00Z"));
  const s = snap(dir);
  assert.deepEqual(s.merged.map((m) => m.pr), [2, 3]);
  assert.equal(s.coverage.events.afterCutoff, 1);
});

test("runs: lookback of one window length, cutoff drop, dedupe keeps newer update", () => {
  const dir = tmp();
  putRun(dir, run("old", "2026-12-07T23:00:00Z"));
  putRun(dir, run("edge", "2026-12-08T00:00:00Z"));
  putRun(dir, run("late", "2026-12-12T00:00:00Z"));
  putRun(dir, run("dup", "2026-12-10T01:00:00Z", { state: "old" }));
  putRun(dir, run("dup", "2026-12-10T01:00:00Z", { state: "new", times: { admitted: "2026-12-10T01:00:00Z", updated: "2026-12-10T02:00:00Z" } }), true);
  const s = snap(dir);
  assert.deepEqual(s.runs.map((r) => r.run), ["edge", "dup"]);
  assert.equal(s.runs[1].state, "new");
  assert.equal(s.coverage.runs.afterCutoff, 1);
});

test("duplicated input gives byte-identical output, sorted deterministically", () => {
  const dir = tmp();
  const a = merged(9, "2026-12-11T01:00:00Z");
  const b = merged(3, "2026-12-10T01:00:00Z");
  putEvents(dir, "2026-12-10", b, b);
  putEvents(dir, "2026-12-11", a, a);
  putRun(dir, run("r2", "2026-12-11T00:00:00Z"));
  putRun(dir, run("r1", "2026-12-10T00:00:00Z"));
  const first = JSON.stringify(snap(dir));
  assert.equal(JSON.stringify(snap(dir)), first);
  const s = JSON.parse(first);
  assert.deepEqual(s.merged.map((m) => m.pr), [3, 9]);
  assert.deepEqual(s.runs.map((r) => r.run), ["r1", "r2"]);
  const dir2 = tmp();
  putEvents(dir2, "2026-12-11", a);
  putEvents(dir2, "2026-12-10", b);
  putRun(dir2, run("r1", "2026-12-10T00:00:00Z"));
  putRun(dir2, run("r2", "2026-12-11T00:00:00Z"));
  // Coverage counts the duplicate lines read; the records and the revision are the same.
  const other = snap(dir2);
  assert.deepEqual([other.runs, other.merged, other.revision], [s.runs, s.merged, s.revision]);
  assert.equal(other.coverage.events.records, 2);
  assert.equal(s.coverage.events.records, 4);
});

test("coverage: missing", () => {
  const s = snap(path.join(tmp(), "none"));
  assert.equal(s.coverage.runs.missing, 1);
  assert.equal(s.coverage.events.missing, 1);
  assert.deepEqual(s.runs, []);
});

test("coverage: invalid lines and records", () => {
  const dir = tmp();
  putEvents(dir, "2026-12-10", "not json", merged(2, "2026-12-10T01:00:00Z"), JSON.stringify({ kind: "merged", pr: "x", at: "2026-12-10T01:00:00Z" }), merged(3, "garbage"));
  write(dir, "runs/2026-12-10/a.json", "{broken");
  write(dir, "runs/2026-12-10/b.json", JSON.stringify({ run: "b" }));
  const s = snap(dir);
  assert.equal(s.merged.length, 1);
  assert.equal(s.coverage.events.invalid, 3);
  assert.equal(s.coverage.runs.invalid, 2);
});

test("coverage: truncated by file bytes, total bytes and records; the reader stops before reading more", () => {
  const dir = tmp();
  putEvents(dir, "2026-12-10", merged(1, "2026-12-10T01:00:00Z"), merged(2, "2026-12-10T02:00:00Z"), merged(3, "2026-12-10T03:00:00Z"));
  putEvents(dir, "2026-12-11", merged(4, "2026-12-11T01:00:00Z"));
  let s = snap(dir, { maxRecords: 2 });
  assert.equal(s.merged.length, 2);
  assert.ok(s.coverage.events.truncated >= 1);
  s = snap(dir, { maxFileBytes: 10 });
  assert.equal(s.merged.length, 0);
  assert.equal(s.coverage.events.truncated, 2);
  assert.equal(s.coverage.events.bytes, 0);
  const one = fs.statSync(path.join(dir, "events/2026-12-11.jsonl")).size;
  s = snap(dir, { maxBytes: one });
  assert.equal(s.coverage.events.files, 1);
  assert.equal(s.coverage.events.truncated, 1);
  assert.ok(s.coverage.events.bytes <= one);
});

test("no free text and no unsafe path leaves the snapshot", () => {
  const dir = tmp();
  const secret = "SECRET-TOKEN-ghp_123 /Users/alice/private";
  putEvents(dir, "2026-12-10", merged(7, "2026-12-10T01:00:00Z", { title: secret, note: secret, files: ["ok/file.mjs", "/etc/passwd", "../x", "~/y", "a/../b", "C:\\w", secret] }));
  putRun(dir, run("r1", "2026-12-10T01:00:00Z", {
    note: secret,
    needs: secret,
    title: secret,
    config: { token: secret },
    startedBy: secret,
    result: { status: "pass", summary: secret, findings: [{ text: secret }, { text: secret }] },
    profile: secret,
    provider: "D:/data/secret",
    model: "file:/srv/x",
  }));
  putEvents(dir, "2026-12-11", merged(8, "2026-12-11T01:00:00Z", { base: "C:/work" }));
  const text = JSON.stringify(snap(dir));
  for (const bad of ["SECRET", "ghp_", "/Users", "/etc", "..", "~", "passwd", "C:", "D:", "file:", "/srv"]) assert.ok(!text.includes(bad), bad);
  const s = JSON.parse(text);
  assert.deepEqual(s.merged[0].files, ["ok/file.mjs"]);
  assert.equal(s.merged[1].base, null);
  assert.equal(s.runs[0].provider, null);
  assert.equal(s.runs[0].model, null);
  assert.equal(s.runs[0].result.findings, 2);
  assert.equal(s.runs[0].profile, null);
  assert.ok(s.coverage.runs.nulled >= 1);
});

test("result.head is kept when it is a SHA and nulled and counted otherwise", () => {
  const dir = tmp();
  const head = "a".repeat(40);
  putRun(dir, run("good", "2026-12-10T01:00:00Z", { result: { status: "pass", findings: 0, head } }));
  putRun(dir, run("bad", "2026-12-10T02:00:00Z", { result: { status: "pass", findings: 0, head: "/Users/alice/x" } }));
  putRun(dir, run("none", "2026-12-10T03:00:00Z", { result: { status: "pass", findings: 0 } }));
  const s = snap(dir);
  assert.equal(s.v, 1);
  assert.deepEqual(s.runs.map((r) => r.result.head), [head, null, null]);
  assert.equal(s.coverage.runs.nulled, 1);
  assert.ok(!JSON.stringify(s).includes("alice"));
});

test("read-only: legacy event and flat run files are left untouched, no module of the engine is imported", () => {
  const dir = tmp();
  write(dir, "events.jsonl", `${merged(1, "2026-12-10T01:00:00Z")}\n`);
  write(dir, "events.1.jsonl", `${merged(2, "2026-12-10T02:00:00Z")}\n`);
  putEvents(dir, "2026-12-10", merged(3, "2026-12-10T03:00:00Z"));
  putRun(dir, run("flat", "2026-12-10T01:00:00Z"), true);
  write(dir, "runs/_migrating/m.json", JSON.stringify(run("mig", "2026-12-10T02:00:00Z")));
  const before = tree(dir);
  const s = snap(dir);
  assert.deepEqual(tree(dir), before);
  assert.deepEqual(s.runs.map((r) => r.run), ["flat", "mig"]);
  // The legacy event files are read in place, so their merges are in the snapshot.
  assert.deepEqual(s.merged.map((m) => m.pr), [1, 2, 3]);
  const src = fs.readFileSync(new URL("../scripts/eva/snapshot.mjs", import.meta.url), "utf8");
  assert.ok(!/workflow\/lib\/engine|\/engine\/|\bdispatch\b|\bstateOf\b|\bhttps?\b|node:(net|http|https)/.test(src.replace(/\/\/.*$/gm, "")));
});

test("a time outside the Date range is invalid or null, never a crash", () => {
  const dir = tmp();
  putEvents(dir, "2026-12-10", merged(2, 1e20), merged(3, "2026-12-10T01:00:00Z"));
  write(dir, "runs/2026-12-10/a.json", JSON.stringify(run("a", 1e20)));
  putRun(dir, run("b", "2026-12-10T01:00:00Z", { times: { admitted: "2026-12-10T01:00:00Z", started: 1e20 } }));
  const s = snap(dir);
  assert.deepEqual(s.merged.map((m) => m.pr), [3]);
  assert.deepEqual(s.runs.map((r) => r.run), ["b"]);
  assert.equal(s.runs[0].times.started, null);
  assert.equal(s.coverage.events.invalid, 1);
  assert.equal(s.coverage.runs.invalid, 1);
});

test("CLI prints one snapshot on stdout from --state-dir", async () => {
  const dir = tmp();
  putEvents(dir, "2026-12-10", merged(7, "2026-12-10T08:00:00Z"));
  let text = "";
  await main(["--since", SINCE, "--until", UNTIL, "--state-dir", dir, "--max-records", "10"], { write: (t) => { text += t; } });
  const s = JSON.parse(text);
  assert.equal(s.kind, "eva.snapshot");
  assert.equal(s.limits.maxRecords, 10);
  assert.equal(s.merged.length, 1);
});

test("ciEvents: projection, lookback, dedupe, sort, revision inclusion and privacy", () => {
  const dir = tmp();
  const checkSecret = "private-check-name-SECRET-ghp_1234567890123456789012";
  // Lookback for [2026-12-10, 2026-12-12) is 2 days -> starts at 2026-12-08T00:00:00Z.
  putEvents(dir, "2026-12-07", ciEvent(1, 10, "2026-12-07T23:59:59Z", "1111111"));
  putEvents(
    dir,
    "2026-12-08",
    ciEvent(2, 11, "2026-12-08T00:00:00Z", "2222222", `${checkSecret}@2026-12-08T00:00:00Z`, {
      text: "CI failed on /Users/alice/repo",
      preview: "SECRET preview",
      extra: "dropped",
    }),
  );
  putEvents(
    dir,
    "2026-12-10",
    // Duplicate (issue, head, failures) with later timestamp: earlier timestamp wins.
    ciEvent(2, 11, "2026-12-10T05:00:00Z", "2222222", `${checkSecret}@2026-12-08T00:00:00Z`),
    // Non-ci-fix implementer.event is projected into implementerEvents with identifiers only.
    JSON.stringify({ at: "2026-12-10T06:00:00Z", kind: "implementer.event", event: "revise", issue: 2, pr: 11, head: "2222222", key: "revise:1", text: "SECRET maintainer note", preview: "SECRET preview" }),
    // Old event without key or head projects to null and counts as invalid.
    JSON.stringify({ at: "2026-12-10T07:00:00Z", kind: "implementer.event", event: "ci-fix", issue: 3, pr: 12 }),
    // Event with bad head and bad key counts in nulled and invalid.
    JSON.stringify({ at: "2026-12-10T08:00:00Z", kind: "implementer.event", event: "ci-fix", issue: 4, pr: 13, head: "/Users/alice", key: "bad-key" }),
    ciEvent(5, 14, "2026-12-10T09:00:00Z", "5555555", "rollup-failure"),
  );
  putEvents(dir, "2026-12-12", ciEvent(6, 15, "2026-12-12T00:00:00Z", "6666666", "999"));

  const s = snap(dir);
  assert.equal(s.ciEvents.length, 2);
  assert.deepEqual(Object.keys(s.ciEvents[0]).sort(), ["at", "failures", "head", "issue", "pr"]);
  assert.equal(s.ciEvents[0].issue, 2);
  assert.equal(s.ciEvents[0].pr, 11);
  assert.equal(s.ciEvents[0].at, "2026-12-08T00:00:00.000Z");
  assert.equal(s.ciEvents[0].head, "2222222");
  assert.match(s.ciEvents[0].failures, /^[0-9a-f]{16}$/);
  assert.equal(s.ciEvents[1].issue, 5);
  assert.equal(s.implementerEvents.length, 1);
  assert.deepEqual(s.implementerEvents[0], { at: "2026-12-10T06:00:00.000Z", issue: 2, pr: 11, event: "revise" });
  assert.equal(s.coverage.events.invalid, 2);
  assert.ok(s.coverage.events.nulled >= 2);
  assert.equal(s.coverage.events.afterCutoff, 1);

  const raw = JSON.stringify(s);
  for (const leaked of [checkSecret, "private-check-name", "SECRET", "ghp_", "/Users/alice", "ci-fix:2222222", "revise:1", "rollup-failure", "dropped"]) {
    assert.ok(!raw.includes(leaked), `must not leak ${leaked}`);
  }

  // Changing ciEvents changes snapshot.revision.
  const dir2 = tmp();
  putEvents(dir2, "2026-12-10", ciEvent(5, 14, "2026-12-10T09:00:00Z", "5555555", "rollup-failure"));
  const s2 = snap(dir2);
  assert.notEqual(s2.revision, s.revision);
});

test("events and decisions: allowlisted projection, actor classes, cutoff clamp and revision", () => {
  const dir = tmp();
  putEvents(
    dir,
    "2026-12-10",
    JSON.stringify({ at: "2026-12-10T01:00:00Z", kind: "decision", id: "d-1", decisionKind: "stalled", key: "stall:issue-5@1", target: "issue-5", run: "r1", supersedes: ["d-0"] }),
    JSON.stringify({ at: "2026-12-10T02:00:00Z", kind: "decision.answer", id: "d-1", option: "retry", by: "alice", note: "private note" }),
    JSON.stringify({ at: "2026-12-10T03:00:00Z", kind: "permission", run: "r1", request: "p-1", decision: "approve", subject: "git status" }),
    JSON.stringify({ at: "2026-12-10T03:05:00Z", kind: "permission", run: "r1", request: "p-2", decision: "pending", subject: "rm -rf /secret" }),
    JSON.stringify({ at: "2026-12-10T03:10:00Z", kind: "permission.answer", run: "r1", request: "p-2", answer: "once", by: "alice", subject: "rm -rf /secret", answers: { q: "secret answer" }, resolution: "maintainer:once" }),
    JSON.stringify({ at: "2026-12-10T04:00:00Z", kind: "stall", key: "implementer:5", issue: 5, pr: 7, reason: "merge failed: secret error" }),
    JSON.stringify({ at: "2026-12-10T05:00:00Z", kind: "stall.cleared", key: "implementer:5", why: "retry by alice" }),
    JSON.stringify({ at: "2026-12-10T06:00:00Z", kind: "run.retry", run: "r1", by: "alice", attempt: 2 }),
  );
  write(dir, "decisions/d-0.json", JSON.stringify({
    id: "d-0", kind: "stalled", key: "stall:issue-5@0", target: "issue-5", ref: { issue: 5, pr: 7 }, status: "superseded",
    supersededBy: "d-1", closedAt: "2026-12-10T01:00:00Z", at: "2026-12-10T00:30:00Z", answer: null,
  }));
  write(dir, "decisions/d-1.json", JSON.stringify({
    id: "d-1", kind: "stalled", key: "stall:issue-5", target: "issue-5", ref: { issue: 5, pr: 7 }, status: "answered",
    at: "2026-12-10T01:00:00Z", answer: { option: "retry", by: "alice", fromAgent: true, note: "supervisor note", at: "2026-12-10T02:00:00Z" },
    question: "secret question",
  }));
  write(dir, "decisions/d-2.json", JSON.stringify({
    id: "d-2", kind: "ask", key: "ask:r2", target: "issue-5", ref: { issue: 5, pr: null }, status: "answered",
    at: "2026-12-10T02:00:00Z", answer: { option: "A", by: "alice", at: "2026-12-10T03:00:00Z" },
  }));
  write(dir, "decisions/d-3.json", JSON.stringify({
    id: "d-3", kind: "stalled", key: "stall:engine", target: "issue-5", ref: { issue: 5, pr: null }, status: "answered",
    at: "2026-12-10T02:30:00Z", answer: { option: "hold", by: "engine", at: "2026-12-10T02:40:00Z" },
  }));
  write(dir, "decisions/d-4.json", JSON.stringify({
    id: "d-4", kind: "ask", key: "ask:unknown", target: "issue-5", ref: { issue: 5, pr: null }, status: "answered",
    at: "2026-12-10T03:00:00Z", answer: { option: "A", by: null, at: "2026-12-10T03:10:00Z" },
  }));
  // Post-cutoff answer is clamped back to open so nothing after `until` leaks in.
  write(dir, "decisions/d-5.json", JSON.stringify({
    id: "d-5", kind: "ask", key: "ask:late-answer", target: "issue-5", ref: { issue: 5, pr: null }, status: "answered",
    at: "2026-12-11T23:00:00Z", answer: { option: "A", by: "alice", at: "2026-12-12T01:00:00Z" },
  }));

  const s = snap(dir);
  // Routine broker approve permission event is skipped; 7 intervention events remain.
  assert.equal(s.events.length, 7);
  assert.deepEqual(s.events.find((e) => e.kind === "decision").supersedes, ["d-0"]);
  assert.equal(s.events.find((e) => e.kind === "stall.cleared").reasonClass, "manual-retry");
  assert.equal(s.decisions.length, 6);
  assert.equal(s.coverage.decisions.files, 6);
  assert.equal(s.coverage.decisions.records, 6);
  assert.deepEqual(
    s.decisions.map((d) => [d.id, d.status, d.supersededBy, d.answer?.actor ?? null]),
    [
      ["d-0", "superseded", "d-1", null],
      ["d-1", "answered", null, "agent"],
      ["d-2", "answered", null, "person"],
      ["d-3", "answered", null, "engine"],
      ["d-4", "answered", null, "unknown"],
      ["d-5", "open", null, null],
    ],
  );
  // Revision changes when events or decisions change.
  const rev1 = s.revision;
  write(dir, "decisions/d-6.json", JSON.stringify({
    id: "d-6", kind: "ask", key: "ask:new", target: "issue-5", ref: { issue: 5, pr: null }, status: "open", at: "2026-12-10T04:00:00Z",
  }));
  assert.notEqual(snap(dir).revision, rev1);
});

test("privacy: seeded note, by, subject, answers and error never appear in snapshot", () => {
  const dir = tmp();
  const seeds = {
    note: "SEED-NOTE-PRIVATE-111",
    by: "SEED-LOGIN-ALICE-222",
    subject: "SEED-SUBJECT-CMD-333",
    answers: "SEED-ANSWERS-TEXT-444",
    error: "SEED-ERROR-STACK-555",
  };
  putEvents(
    dir,
    "2026-12-10",
    JSON.stringify({ at: "2026-12-10T01:00:00Z", kind: "decision.answer", id: "d-1", option: "retry", by: seeds.by, note: seeds.note }),
    JSON.stringify({ at: "2026-12-10T02:00:00Z", kind: "permission.answer", run: "r1", request: "p-1", answer: "answer", by: seeds.by, subject: seeds.subject, answers: { q1: seeds.answers }, resolution: "maintainer:answer" }),
    JSON.stringify({ at: "2026-12-10T03:00:00Z", kind: "permission.timeout", run: "r1", request: "p-2", subject: seeds.subject, resolution: "waiting" }),
    JSON.stringify({ at: "2026-12-10T04:00:00Z", kind: "stall", key: "implementer:5", issue: 5, reason: seeds.error, error: seeds.error }),
    JSON.stringify({ at: "2026-12-10T05:00:00Z", kind: "stall.cleared", key: "implementer:5", why: `retry by ${seeds.by}`, error: seeds.error }),
    JSON.stringify({ at: "2026-12-10T06:00:00Z", kind: "run.retry", run: "r1", by: seeds.by, error: seeds.error }),
  );
  write(dir, "decisions/d-1.json", JSON.stringify({
    id: "d-1", kind: "ask", key: "ask:r1", target: "issue-5", ref: { issue: 5, pr: null }, status: "answered",
    at: "2026-12-10T00:30:00Z",
    question: seeds.note,
    facts: { failure: { error: seeds.error, summary: seeds.note } },
    answer: { option: "retry", by: seeds.by, note: seeds.note, at: "2026-12-10T01:00:00Z" },
  }));

  const text = JSON.stringify(snap(dir));
  for (const [name, val] of Object.entries(seeds)) {
    assert.ok(!text.includes(val), `leaked ${name}`);
  }
});

const putArchive = (dir, day, recs) => write(dir, `runs/archive/${day}.json`, JSON.stringify({ v: 1, day, runs: Object.fromEntries(recs.map((r) => [r.run, r])) }));

test("archive: packed runs read the same as day folders (AC-1)", () => {
  const a = run("r1", "2026-12-10T07:00:00Z");
  const b = run("r2", "2026-12-10T08:00:00Z");
  const c = run("r3", "2026-12-11T08:00:00Z");
  const days = tmp();
  for (const r of [a, b, c]) putRun(days, r);
  const packed = tmp();
  putRun(packed, c);
  putArchive(packed, "2026-12-10", [a, b]);
  const s = snap(packed);
  assert.equal(s.runs.length, 3);
  assert.deepEqual(s.runs, snap(days).runs);
  assert.equal(s.coverage.runs.records, 3);
});

test("archive: a run in both copies appears once; newer updated wins, a tie goes to the day file (AC-2)", () => {
  const day = run("r1", "2026-12-10T07:00:00Z", { state: "done" });
  const newer = run("r1", "2026-12-10T07:00:00Z", { state: "reported", times: { admitted: "2026-12-10T07:00:00Z", updated: "2026-12-10T09:00:00Z" } });
  const tie = run("r1", "2026-12-10T07:00:00Z", { state: "reported" });
  let dir = tmp();
  putRun(dir, day);
  putArchive(dir, "2026-12-10", [newer]);
  let s = snap(dir);
  assert.equal(s.runs.length, 1);
  assert.equal(s.runs[0].state, "reported");
  dir = tmp();
  putRun(dir, day);
  putArchive(dir, "2026-12-10", [tie]);
  s = snap(dir);
  assert.equal(s.runs.length, 1);
  assert.equal(s.runs[0].state, "done");
});

test("archive: an oversize file is counted as truncated and the snapshot is incomplete (AC-3)", () => {
  const dir = tmp();
  putArchive(dir, "2026-12-10", [run("r1", "2026-12-10T07:00:00Z"), run("r2", "2026-12-10T08:00:00Z")]);
  const s = snap(dir, { maxFileBytes: 10 });
  assert.equal(s.runs.length, 0);
  assert.equal(s.coverage.runs.truncated, 1);
});

test("archive: maxRecords applies to each archived run, and a bad envelope counts as invalid", () => {
  const dir = tmp();
  putArchive(dir, "2026-12-10", [run("r1", "2026-12-10T07:00:00Z"), run("r2", "2026-12-10T08:00:00Z"), run("r3", "2026-12-10T09:00:00Z")]);
  const s = snap(dir, { maxRecords: 2 });
  assert.equal(s.runs.length, 2);
  assert.ok(s.coverage.runs.truncated >= 1);
  const bad = tmp();
  write(bad, "runs/archive/2026-12-10.json", JSON.stringify({ v: 1, day: "2026-12-10" }));
  assert.equal(snap(bad).coverage.runs.invalid, 1);
});
