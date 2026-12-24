import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { INTERVENTION_EVENT_KINDS, PERMISSION_EVENT_KINDS, main, readSnapshot } from "../scripts/eva/snapshot.mjs";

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
    permissionEvents: { kinds: PERMISSION_EVENT_KINDS },
  });
  assert.deepEqual(s.events, []);
  assert.deepEqual(s.permissionEvents, []);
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

// Permission events as the engine writes them (workflow/lib/engine/permissions.mjs, answer-target.mjs, asktimeout.mjs).
const perm = (at, extra = {}) => JSON.stringify({ at, kind: "permission", run: "r1", issue: 5, role: "implementer", provider: "claude", request: "p-1", decision: "approve", rule: "manifest:pr-label", tier: 1, subject: "apm-flow pr-label 7 Working", ...extra });
const PERMISSION_FIELDS = ["again", "answer", "at", "decision", "grant", "issue", "kind", "provider", "request", "resolutionClass", "role", "ruleClass", "ruleKey", "run", "shape", "tier", "waitMs"];

test("permissionEvents: allowlisted fields for every permission kind, routine approve and deny included", () => {
  const dir = tmp();
  putEvents(
    dir,
    "2026-12-10",
    perm("2026-12-10T01:00:00Z"),
    perm("2026-12-10T02:00:00Z", { request: "p-2", decision: "deny", rule: "rule:read-outside", tier: 0, subject: "Read" }),
    perm("2026-12-10T03:00:00Z", { request: "p-3", decision: "pending", rule: "needs:command/foo", tier: 3, subject: "foo --bar" }),
    perm("2026-12-10T04:00:00Z", { request: "p-3", decision: "approve", rule: "policy:implementer/test", tier: 2, again: true, waitMs: 60000, resolution: "broker" }),
    JSON.stringify({ at: "2026-12-10T05:00:00Z", kind: "permission.answer", run: "r1", issue: 5, request: "p-4", answer: "always", by: "someone", subject: "npm view x", waitMs: 1200, resolution: "maintainer:always", grant: "g-1" }),
    JSON.stringify({ at: "2026-12-10T06:00:00Z", kind: "permission.resolved", run: "r1", request: "p-5", subject: "ls", waitMs: 50, resolution: "paseo" }),
    JSON.stringify({ at: "2026-12-10T07:00:00Z", kind: "permission.timeout", run: "r1", request: "p-6", subject: "ls", waitMs: 3600000, resolution: "waiting" }),
    perm("2026-12-10T08:00:00Z", { request: "p-7", rule: "grant:g-1", tier: 1 }),
  );
  const s = snap(dir);
  const pe = s.permissionEvents;
  assert.equal(pe.length, 8);
  for (const e of pe) assert.deepEqual(Object.keys(e).sort(), PERMISSION_FIELDS);
  assert.deepEqual(pe[0], { at: "2026-12-10T01:00:00.000Z", kind: "permission", run: "r1", role: "implementer", provider: "claude", issue: 5, request: "p-1", decision: "approve", answer: null, ruleKey: "manifest:pr-label", ruleClass: "manifest", tier: 1, again: false, waitMs: null, resolutionClass: null, grant: false, shape: null });
  assert.deepEqual([pe[1].decision, pe[1].ruleKey, pe[1].ruleClass, pe[1].tier, pe[1].shape], ["deny", "rule:read-outside", "rule", 0, "Read"]);
  assert.deepEqual([pe[2].decision, pe[2].ruleClass, pe[2].shape], ["pending", "needs", null]);
  assert.deepEqual([pe[3].again, pe[3].waitMs, pe[3].resolutionClass, pe[3].ruleKey], [true, 60000, "broker", "policy:implementer/test"]);
  assert.deepEqual([pe[4].kind, pe[4].answer, pe[4].grant, pe[4].resolutionClass, pe[4].waitMs], ["permission.answer", "always", true, "maintainer", 1200]);
  assert.deepEqual([pe[5].kind, pe[5].resolutionClass], ["permission.resolved", "paseo"]);
  assert.deepEqual([pe[6].kind, pe[6].resolutionClass, pe[6].waitMs], ["permission.timeout", "waiting", 3600000]);
  // A grant rule is "other" (counted as nulled) but keeps the grant flag; no grant id leaves the snapshot.
  assert.deepEqual([pe[7].ruleKey, pe[7].ruleClass, pe[7].grant], ["other", "other", true]);
  assert.ok(!JSON.stringify(s).includes("g-1"));
  assert.deepEqual(s.coverage.permissionEvents, { files: 0, records: 8, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 1 });
  // The routine approve and deny stay out of `events`; the pending ask, the broker resolution and the rest stay in.
  assert.deepEqual(s.events.map((e) => e.id), ["p-3", "p-3", "p-4", "p-5", "p-6"]);
  assert.equal(s.coverage.events.records, 5);
});

test("permissionEvents privacy: no subject, path, command text or free-text rule leaves the snapshot", () => {
  const dir = tmp();
  const seeds = {
    command: "SEED-CMD-curl-https-example-666",
    abs: "/Users/someone/private/secret.txt",
    home: "~/private/keys.pem",
    token: "ghp_SEEDTOKEN0123456789abcdefABCDEF",
    brokerError: "SEED-BROKER-ERROR-777",
    dotdot: "a/../../etc/passwd",
  };
  putEvents(
    dir,
    "2026-12-10",
    perm("2026-12-10T01:00:00Z", { subject: `${seeds.command} ${seeds.abs}` }),
    perm("2026-12-10T01:30:00Z", { request: "p-2", decision: "pending", rule: `broker-error: ${seeds.brokerError} at ${seeds.abs}`, tier: 3, subject: seeds.abs }),
    JSON.stringify({ at: "2026-12-10T02:00:00Z", kind: "permission.answer", run: "r1", request: "p-2", answer: "once", by: "x", subject: `cat ${seeds.home}`, resolution: "maintainer:once" }),
    JSON.stringify({ at: "2026-12-10T03:00:00Z", kind: "permission.resolved", run: "r1", request: "p-3", subject: seeds.token, resolution: "paseo" }),
    JSON.stringify({ at: "2026-12-10T04:00:00Z", kind: "permission.timeout", run: "r1", request: "p-4", subject: seeds.command, resolution: "waiting" }),
    // Deny events whose shape is unsafe: an absolute path, a ~ path, a .. path, a URL, an over-long value, an object and a token.
    perm("2026-12-10T05:00:00Z", { request: "p-5", decision: "deny", rule: `broker-error: ${seeds.brokerError}`, subject: seeds.abs }),
    perm("2026-12-10T05:01:00Z", { request: "p-6", decision: "deny", rule: "rule:read-outside", subject: `cat ${seeds.home}` }),
    perm("2026-12-10T05:02:00Z", { request: "p-7", decision: "deny", rule: "rule:read-outside", subject: seeds.dotdot }),
    perm("2026-12-10T05:03:00Z", { request: "p-8", decision: "deny", rule: "rule:read-outside", subject: "curl https://example.com" }),
    perm("2026-12-10T05:04:00Z", { request: "p-9", decision: "deny", rule: "rule:read-outside", subject: `git ${"x".repeat(200)}` }),
    perm("2026-12-10T05:05:00Z", { request: "p-10", decision: "deny", rule: `rule:cat ${seeds.abs}`, subject: "git push --force" }),
    perm("2026-12-10T05:06:00Z", { request: "p-11", decision: "deny", rule: "rule:read-outside", subject: { command: seeds.command } }),
    perm("2026-12-10T05:07:00Z", { request: "p-11b", decision: "deny", rule: "rule:read-outside", subject: `echo ${seeds.token}` }),
    // Safe deny shapes are kept.
    perm("2026-12-10T06:00:00Z", { request: "p-12", decision: "deny", rule: "policy:planner/no-write", subject: "unrecognized command (write)" }),
    perm("2026-12-10T06:01:00Z", { request: "p-13", decision: "deny", rule: "manifest:merge", subject: "mcp paseo/archive_agent" }),
    perm("2026-12-10T06:02:00Z", { request: "p-14", decision: "deny", rule: "invariant:no-merge", subject: "git status && npm test" }),
  );
  const s = snap(dir);
  const text = JSON.stringify(s);
  for (const [name, val] of Object.entries(seeds)) assert.ok(!text.includes(val), `leaked ${name}`);
  for (const bit of ["/Users", "someone", "private", "example.com", "passwd", "xxxxxxxxxx", "Working"]) assert.ok(!text.includes(bit), `leaked ${bit}`);
  const shapes = Object.fromEntries(s.permissionEvents.map((e) => [`${e.kind}:${e.request}`, e.shape]));
  assert.deepEqual(shapes, {
    "permission:p-1": null,
    "permission:p-2": null,
    "permission.answer:p-2": null,
    "permission.resolved:p-3": null,
    "permission.timeout:p-4": null,
    "permission:p-5": null,
    "permission:p-6": null,
    "permission:p-7": null,
    "permission:p-8": null,
    "permission:p-9": null,
    "permission:p-10": "git push --force",
    "permission:p-11": null,
    "permission:p-11b": null,
    "permission:p-12": "unrecognized command (write)",
    "permission:p-13": "mcp paseo/archive_agent",
    "permission:p-14": "git status && npm test",
  });
  const rules = s.permissionEvents.map((e) => e.ruleKey);
  assert.deepEqual([rules[1], rules[5], rules[10]], ["other", "other", "other"]);
  assert.deepEqual(rules.slice(13), ["policy:planner/no-write", "manifest:merge", "invariant:no-merge"]);
  // Nulled: 3 rules mapped to other and 7 unsafe deny shapes.
  assert.equal(s.coverage.permissionEvents.nulled, 10);
});

test("permissionEvents: rule classes, field bounds, invalid lines, window, dedupe and sort", () => {
  const dir = tmp();
  putEvents(
    dir,
    "2026-12-10",
    perm("2026-12-10T03:00:00Z", { request: "p-b", rule: "kit:exit-plan-mode" }),
    perm("2026-12-10T03:00:00Z", { request: "p-a", rule: "invariant:no-force-push" }),
    perm("2026-12-10T03:00:00Z", { request: "p-a", rule: "invariant:no-force-push" }),
    perm("2026-12-10T04:00:00Z", { request: "p-c", rule: "autopilot-authorized", tier: 9, waitMs: -1, again: "yes", provider: "/abs/x" }),
    perm("2026-12-10T04:30:00Z", { request: "p-d", rule: "report-question" }),
    perm("2026-12-10T05:00:00Z", { request: "p-e", rule: "no-run" }),
    perm("2026-12-10T05:30:00Z", { request: "p-f", rule: null, tier: null }),
    perm("2026-12-10T06:00:00Z", { request: "p-g", rule: "needs:mcp/paseo/list_agents" }),
    JSON.stringify({ kind: "permission.timeout", run: "r1", request: "p-x" }),
    perm("2026-12-09T23:59:59Z", { request: "p-before" }),
    perm("2026-12-11T23:00:00Z", { request: "p-late" }),
  );
  putEvents(dir, "2026-12-12", perm("2026-12-12T00:00:00Z", { request: "p-after" }));
  const s = snap(dir);
  const pe = s.permissionEvents;
  assert.deepEqual(pe.map((e) => e.request), ["p-a", "p-b", "p-c", "p-d", "p-e", "p-f", "p-g", "p-late"]);
  assert.deepEqual(pe.map((e) => e.ruleClass), ["invariant", "kit", "other", "other", "other", null, "needs", "manifest"]);
  assert.deepEqual([pe[2].tier, pe[2].waitMs, pe[2].again, pe[2].provider], [null, null, false, null]);
  assert.deepEqual([pe[5].ruleKey, pe[5].tier], [null, null]);
  const cov = s.coverage.permissionEvents;
  // Nulled: 3 rules (autopilot-authorized, report-question, no-run), tier 9, waitMs -1 and the provider path.
  assert.equal(cov.nulled, 6);
  assert.equal(cov.invalid, 1);
  assert.equal(cov.afterCutoff, 1);
  assert.equal(cov.records, 12);
});

test("permissionEvents: a line costs one take, truncation is counted, and a late line counts as afterCutoff", () => {
  const dir = tmp();
  putEvents(dir, "2026-12-10", perm("2026-12-10T01:00:00Z"), perm("2026-12-10T02:00:00Z", { decision: "pending", request: "p-2" }), perm("2026-12-10T03:00:00Z", { request: "p-3" }));
  putEvents(dir, "2026-12-11", perm("2026-12-11T01:00:00Z", { request: "p-4" }));
  const full = snap(dir);
  assert.equal(full.coverage.permissionEvents.records, 4);
  // The pending ask goes to both arrays and still costs one record of the shared budget.
  assert.equal(full.coverage.events.records, 1);
  const s = snap(dir, { maxRecords: 2 });
  assert.deepEqual(s.permissionEvents.map((e) => e.request), ["p-1", "p-2"]);
  assert.deepEqual(s.events.map((e) => e.id), ["p-2"]);
  // The third line is cut (counted once), then the next day file is left unread (counted again).
  assert.equal(s.coverage.permissionEvents.truncated, 2);
  assert.equal(s.coverage.permissionEvents.records, 2);
  // A day file inside the lookback holds a line at or after the cutoff.
  const late = tmp();
  putEvents(late, "2026-12-11", perm("2026-12-12T00:00:00Z"));
  assert.equal(snap(late).coverage.permissionEvents.afterCutoff, 1);
  assert.equal(snap(tmp()).coverage.permissionEvents.missing, 1);
});

test("permissionEvents: when the record limit stops a file, both coverages count the unread rest as truncated", () => {
  // A routine approve takes the last record: the merge after it is lost, and coverage.events says so.
  const a = tmp();
  putEvents(a, "2026-12-11", merged(1, "2026-12-11T01:00:00Z"), perm("2026-12-11T02:00:00Z"), perm("2026-12-11T03:00:00Z", { request: "p-2" }), merged(2, "2026-12-11T04:00:00Z"));
  const sa = snap(a, { maxRecords: 2 });
  assert.deepEqual([sa.merged.length, sa.permissionEvents.length], [1, 1]);
  assert.equal(sa.coverage.events.truncated, 1);
  assert.equal(sa.coverage.permissionEvents.truncated, 1);
  // A merge hits the limit: the permission line after it is lost, and coverage.permissionEvents says so.
  const b = tmp();
  putEvents(b, "2026-12-11", merged(1, "2026-12-11T01:00:00Z"), merged(2, "2026-12-11T02:00:00Z"), perm("2026-12-11T03:00:00Z"));
  const sb = snap(b, { maxRecords: 1 });
  assert.deepEqual([sb.merged.length, sb.permissionEvents.length], [1, 0]);
  assert.equal(sb.coverage.events.truncated, 1);
  assert.equal(sb.coverage.permissionEvents.truncated, 1);
});

test("permissionEvents privacy: a configured rule becomes rule:configured and none of its text leaves the snapshot", () => {
  const dir = tmp();
  putEvents(
    dir,
    "2026-12-10",
    perm("2026-12-10T01:00:00Z", { rule: "rule:command ssh host.example", tier: 1 }),
    perm("2026-12-10T02:00:00Z", { request: "p-2", rule: "rule:command cat config/prod.env", tier: 1 }),
    perm("2026-12-10T03:00:00Z", { request: "p-3", rule: "rule:mcp intranetsrv/fetch_page", tier: 1 }),
    perm("2026-12-10T04:00:00Z", { request: "p-4", decision: "deny", rule: "rule:command curl internal-host.example *", tier: 1, subject: "curl" }),
    perm("2026-12-10T05:00:00Z", { request: "p-5", rule: "rule:git-push agent-branch", tier: 2 }),
  );
  const s = snap(dir);
  const text = JSON.stringify(s);
  for (const bit of ["host.example", "ssh", "prod.env", "config/", "intranetsrv", "fetch_page", "internal-host"]) assert.ok(!text.includes(bit), `leaked ${bit}`);
  assert.deepEqual(s.permissionEvents.map((e) => [e.ruleKey, e.ruleClass]), [
    ["rule:configured", "rule"],
    ["rule:configured", "rule"],
    ["rule:configured", "rule"],
    ["rule:configured", "rule"],
    ["rule:git-push agent-branch", "rule"],
  ]);
  assert.equal(s.coverage.permissionEvents.nulled, 0);
});

test("permissionEvents privacy: a raw deny command from an older engine never becomes a shape", () => {
  const dir = tmp();
  const raw = ["curl intranet.example.org", "cat notes.txt", "gh issue view 1720 --comments", "git commit -m wip", "ssh nas", "mcp ../secrets"];
  putEvents(
    dir,
    "2026-12-10",
    // An older engine wrote no tier on a deny event: its subject can be a raw command, even one that reads like a shape.
    ...raw.map((subject, i) => perm(`2026-12-10T01:0${i}:00Z`, { request: `old-${i}`, decision: "deny", rule: "rule:read-outside", tier: undefined, subject })),
    // With a tier, a raw-looking value still fails the grammar of the normalizer. (`ssh nas` fits the grammar; only the
    // tier check above refuses it. An event with a tier has a normalized subject, and the normalizer writes `ssh`.)
    ...raw.filter((x) => x !== "ssh nas").map((subject, i) => perm(`2026-12-10T02:0${i}:00Z`, { request: `new-${i}`, decision: "deny", rule: "rule:read-outside", tier: 0, subject })),
    perm("2026-12-10T03:00:00Z", { request: "ok-1", decision: "deny", rule: "rule:read-outside", tier: 0, subject: "git worktree add && unrecognized command (read)" }),
    perm("2026-12-10T03:01:00Z", { request: "ok-2", decision: "deny", rule: "rule:read-outside", tier: 0, subject: "apm-flow request file" }),
    perm("2026-12-10T03:02:00Z", { request: "ok-3", decision: "deny", rule: "rule:read-outside", tier: 0, subject: "sub_agent" }),
  );
  const s = snap(dir);
  const text = JSON.stringify(s);
  for (const bit of ["intranet", "notes", "1720", "wip", "nas", "secrets"]) assert.ok(!text.includes(bit), `leaked ${bit}`);
  const shapes = s.permissionEvents.map((e) => e.shape);
  assert.deepEqual(shapes.slice(0, 11), Array(11).fill(null));
  assert.deepEqual(shapes.slice(11), ["git worktree add && unrecognized command (read)", "apm-flow request file", "sub_agent"]);
  assert.equal(s.coverage.permissionEvents.nulled, 11);
});

test("permissionEvents: revision changes when only a routine approve event changes", () => {
  const a = tmp();
  putEvents(a, "2026-12-10", perm("2026-12-10T01:00:00Z"));
  const b = tmp();
  putEvents(b, "2026-12-10", perm("2026-12-10T01:00:00Z", { tier: 2 }));
  const sa = snap(a);
  const sb = snap(b);
  assert.deepEqual(sa.events, sb.events);
  assert.notEqual(sa.revision, sb.revision);
  assert.equal(snap(a).revision, sa.revision);
});
