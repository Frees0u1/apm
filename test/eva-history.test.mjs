import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createBudget } from "../scripts/eva/budget.mjs";
import { guardWrite, syncDir } from "../scripts/eva/fsutil.mjs";
import {
  CHECKPOINT_KIND,
  CHECKPOINT_VERSION,
  DEFAULT_MAX_STORE_BYTES,
  DEFAULT_RETENTION_DAYS,
  openHistory,
  readIncremental,
} from "../scripts/eva/history.mjs";
import { runCollectors } from "../scripts/eva/run.mjs";
import { sampleId, serializeSample, validateSample } from "../scripts/eva/sample.mjs";

const PRIVACY_OPTS = { home: "/Users/someone", hostname: "build-host-1" };
const SHA = "0123456789abcdef0123456789abcdef01234567";
const EXPECT = {
  detector: { id: "hotspot", version: "0.1.0" },
  sample: 1,
  input: { kind: "eva.snapshot", v: 1 },
};

let tmp;
let historyDir;
let inputDir;
let netCalls;
const saved = {};

function makeSample(over = {}) {
  const rec = {
    v: "1.0",
    kind: "eva.sample",
    source: "events",
    domain: "backend",
    size: "M",
    repository: "owner/name",
    detector: { id: "hotspot", version: "0.1.0" },
    class: "churn",
    target: { path: "workflow/lib/state.mjs", line: 12, symbol: "readState" },
    evidence: ["pr-1"],
    observation: { at: "2026-12-01T00:00:00.000Z", revision: SHA },
    input: { kind: "eva.snapshot", v: 1 },
    ...over,
  };
  if (!over.id) rec.id = sampleId(rec);
  return rec;
}

function eventToSample(ev, source = "events") {
  return makeSample({
    source,
    class: ev.cls ?? "churn",
    target: { path: ev.path ?? "workflow/lib/state.mjs", line: ev.line ?? 1 },
    evidence: [ev.evId ?? `ev-${ev.n}`],
    observation: { at: ev.at, revision: ev.rev ?? SHA },
  });
}

function hashTree(dir) {
  const h = crypto.createHash("sha256");
  const walk = (d) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else h.update(path.relative(dir, p)).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

function listInputFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .sort()
    .map((name) => ({ name, path: path.join(dir, name) }));
}

function writeJsonl(filePath, items) {
  fs.writeFileSync(filePath, items.map((x) => `${JSON.stringify(x)}\n`).join(""));
}

function appendJsonl(filePath, items) {
  fs.appendFileSync(filePath, items.map((x) => `${JSON.stringify(x)}\n`).join(""));
}

function dirBytes(dir) {
  let total = 0;
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      if (n === ".lock") continue;
      const p = path.join(d, n);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else total += st.size;
    }
  };
  walk(dir);
  return total;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eva-history-"));
  historyDir = path.join(tmp, "history");
  inputDir = path.join(tmp, "input");
  fs.mkdirSync(inputDir, { recursive: true });
  netCalls = 0;
  saved.fetch = globalThis.fetch;
  globalThis.fetch = () => {
    netCalls++;
    throw new Error("network is not allowed in this test");
  };
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(netCalls, 0);
});

const open = (opts = {}) =>
  openHistory({
    dir: historyDir,
    now: () => Date.parse("2026-12-20T00:00:00Z"),
    privacyOptions: PRIVACY_OPTS,
    ...opts,
  });

// --- AC-1: Commit order (samples appended and fsynced before checkpoint atomic rename) ---

test("AC-1: commit appends and fsyncs samples before atomically replacing checkpoint", () => {
  const calls = [];
  const io = {
    write: (fd, text) => (calls.push("write"), fs.writeSync(fd, text)),
    fsync: (fd) => (calls.push("fsync"), fs.fsyncSync(fd)),
    rename: (a, b) => (calls.push("rename"), fs.renameSync(a, b)),
  };
  const h = open({ io });
  try {
    writeJsonl(path.join(inputDir, "2026-12-01.jsonl"), [{ n: 1, at: "2026-12-01T01:00:00.000Z" }]);
    const cp = h.checkpoint("events", EXPECT);
    const { records, next } = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
    h.commit("events", records.map((r) => eventToSample(r.value)), next);
    // First write+fsync is samples append; second write+fsync+rename is checkpoint atomic replace.
    assert.deepEqual(calls, ["write", "fsync", "write", "fsync", "rename"]);
  } finally {
    h.close();
  }
});

test("AC-1: a failed checkpoint write after append keeps the old checkpoint and next run has no duplicates", () => {
  writeJsonl(path.join(inputDir, "2026-12-01.jsonl"), [{ n: 1, at: "2026-12-01T01:00:00.000Z" }]);
  const h1 = open();
  let firstCp;
  try {
    const cp = h1.checkpoint("events", EXPECT);
    const { records, next } = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
    h1.commit("events", records.map((r) => eventToSample(r.value)), next);
    firstCp = fs.readFileSync(path.join(historyDir, "checkpoints", "events.json"), "utf8");
  } finally {
    h1.close();
  }

  // Append a second record; fail the checkpoint rename after samples were appended and fsynced.
  appendJsonl(path.join(inputDir, "2026-12-01.jsonl"), [{ n: 2, at: "2026-12-01T02:00:00.000Z" }]);
  const hFail = open({
    io: {
      rename: () => {
        throw new Error("simulated crash before checkpoint rename");
      },
    },
  });
  try {
    const cp = hFail.checkpoint("events", EXPECT);
    const { records, next } = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
    assert.equal(records.length, 1);
    assert.throws(() => hFail.commit("events", records.map((r) => eventToSample(r.value)), next), /simulated crash/);
    // Old checkpoint is still intact and no temp file remains.
    assert.equal(fs.readFileSync(path.join(historyDir, "checkpoints", "events.json"), "utf8"), firstCp);
    assert.deepEqual(fs.readdirSync(path.join(historyDir, "checkpoints")), ["events.json"]);
  } finally {
    hFail.close();
  }

  // Next run re-reads record 2 from old checkpoint; dedupe keeps exactly 2 unique samples.
  const h2 = open();
  try {
    const cp = h2.checkpoint("events", EXPECT);
    const { records, next } = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
    assert.equal(records.length, 1);
    const res = h2.commit("events", records.map((r) => eventToSample(r.value)), next);
    assert.equal(res.appended, 0);
    assert.equal(res.duplicates, 1);
    const all = h2.samples({ source: "events" });
    assert.equal(all.length, 2);
  } finally {
    h2.close();
  }
});

test("AC-1: a failed sample write cuts the file back to the last complete line and skips incomplete trailing lines on read", () => {
  const s1 = makeSample({ observation: { at: "2026-12-01T01:00:00.000Z", revision: SHA } });
  const s2 = makeSample({ observation: { at: "2026-12-01T02:00:00.000Z", revision: SHA } });
  const h1 = open();
  let cpObj;
  try {
    cpObj = h1.checkpoint("events", EXPECT).checkpoint;
    h1.commit("events", [s1], cpObj);
  } finally {
    h1.close();
  }
  const sampleFile = path.join(historyDir, "samples", "events.jsonl");
  const goodBefore = fs.readFileSync(sampleFile, "utf8");

  // Simulate partial write failure during append.
  const hFail = open({
    io: {
      write: (fd, text) => {
        fs.writeSync(fd, text.slice(0, 15));
        throw new Error("disk full");
      },
    },
  });
  try {
    assert.throws(() => hFail.commit("events", [s2], cpObj), /disk full/);
    assert.equal(fs.readFileSync(sampleFile, "utf8"), goodBefore);
  } finally {
    hFail.close();
  }

  // Also verify an incomplete last line left by a hard crash is skipped on read and cleaned on next commit.
  fs.appendFileSync(sampleFile, '{"v":"1.0","truncated');
  const h2 = open();
  try {
    assert.equal(h2.samples({ source: "events" }).length, 1);
    h2.commit("events", [s2], cpObj);
    assert.equal(h2.samples({ source: "events" }).length, 2);
  } finally {
    h2.close();
  }
});

// --- AC-2: Deduplication and sample validation ---

test("AC-2: duplicate input and retried commits produce no duplicates; invalid samples are refused with store unchanged", () => {
  const h = open();
  try {
    const cp = h.checkpoint("events", EXPECT).checkpoint;
    const s1 = makeSample({ observation: { at: "2026-12-01T01:00:00.000Z", revision: SHA } });
    // Same (id, observation.at, observation.revision) even with different target.line is a duplicate.
    const s1Dup = makeSample({
      target: { path: "workflow/lib/state.mjs", line: 99, symbol: "readState" },
      observation: { at: "2026-12-01T01:00:00.000Z", revision: SHA },
    });
    const s2 = makeSample({ observation: { at: "2026-12-01T02:00:00.000Z", revision: SHA } });

    const r1 = h.commit("events", [s1, s1Dup, s2], cp);
    assert.deepEqual(r1, { appended: 2, duplicates: 1, expired: 0 });
    const r2 = h.commit("events", [s1, s2], cp);
    assert.deepEqual(r2, { appended: 0, duplicates: 2, expired: 0 });

    const beforeHash = hashTree(historyDir);
    const bad = makeSample({ id: "0".repeat(32) });
    assert.throws(() => h.commit("events", [s2, bad], cp), /invalid sample.*id: mismatch/);
    // Store is completely unchanged after refused commit.
    assert.equal(hashTree(historyDir), beforeHash);

    // Every stored line passes validateSample.
    const lines = fs
      .readFileSync(path.join(historyDir, "samples", "events.jsonl"), "utf8")
      .trim()
      .split("\n");
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.equal(validateSample(JSON.parse(line), PRIVACY_OPTS).ok, true);
    }
  } finally {
    h.close();
  }
});

// --- AC-3: Checkpoint never advances past unread records ---

test("AC-3: partial trailing line does not advance offset and is read once completed", () => {
  const f = path.join(inputDir, "2026-12-01.jsonl");
  const line1 = `${JSON.stringify({ n: 1, at: "2026-12-01T01:00:00.000Z" })}\n`;
  const line2Full = `${JSON.stringify({ n: 2, at: "2026-12-01T02:00:00.000Z" })}\n`;
  fs.writeFileSync(f, line1 + line2Full.slice(0, 12));

  const h = open();
  try {
    const cp1 = h.checkpoint("events", EXPECT);
    const r1 = readIncremental(listInputFiles(inputDir), cp1, createBudget({}));
    assert.equal(r1.records.length, 1);
    assert.equal(r1.records[0].value.n, 1);
    assert.equal(r1.coverage.partialLines, 1);
    assert.equal(r1.next.files["2026-12-01.jsonl"].offset, Buffer.byteLength(line1));
    h.commit("events", r1.records.map((r) => eventToSample(r.value)), r1.next);

    // Finish writing the partial line.
    fs.appendFileSync(f, line2Full.slice(12));
    const cp2 = h.checkpoint("events", EXPECT);
    const r2 = readIncremental(listInputFiles(inputDir), cp2, createBudget({}));
    assert.equal(r2.records.length, 1);
    assert.equal(r2.records[0].value.n, 2);
    h.commit("events", r2.records.map((r) => eventToSample(r.value)), r2.next);
    assert.equal(h.samples({ source: "events" }).length, 2);
  } finally {
    h.close();
  }
});

test("AC-3: records truncated by maxRecords are read on the next run", () => {
  writeJsonl(path.join(inputDir, "2026-12-01.jsonl"), [
    { n: 1, at: "2026-12-01T01:00:00.000Z" },
    { n: 2, at: "2026-12-01T02:00:00.000Z" },
    { n: 3, at: "2026-12-01T03:00:00.000Z" },
  ]);

  const h = open();
  try {
    const cp1 = h.checkpoint("events", EXPECT);
    const r1 = readIncremental(listInputFiles(inputDir), cp1, createBudget({ maxRecords: 2 }));
    assert.deepEqual(r1.records.map((r) => r.value.n), [1, 2]);
    assert.equal(r1.coverage.truncated, 1);
    h.commit("events", r1.records.map((r) => eventToSample(r.value)), r1.next);

    const cp2 = h.checkpoint("events", EXPECT);
    const r2 = readIncremental(listInputFiles(inputDir), cp2, createBudget({ maxRecords: 2 }));
    assert.deepEqual(r2.records.map((r) => r.value.n), [3]);
    assert.equal(r2.coverage.truncated, 0);
    h.commit("events", r2.records.map((r) => eventToSample(r.value)), r2.next);
    assert.equal(h.samples({ source: "events" }).length, 3);
  } finally {
    h.close();
  }
});

test("AC-3: a file skipped due to maxBytes is read on the next run", () => {
  const f1 = path.join(inputDir, "2026-12-01.jsonl");
  const f2 = path.join(inputDir, "2026-12-02.jsonl");
  writeJsonl(f1, [{ n: 1, at: "2026-12-01T01:00:00.000Z" }]);
  writeJsonl(f2, [{ n: 2, at: "2026-12-02T01:00:00.000Z" }]);
  const singleSize = fs.statSync(f1).size;

  const h = open();
  try {
    // Budget fits only one file.
    const cp1 = h.checkpoint("events", EXPECT);
    const r1 = readIncremental(listInputFiles(inputDir), cp1, createBudget({ maxBytes: singleSize }));
    assert.deepEqual(r1.records.map((r) => r.value.n), [1]);
    assert.equal(r1.coverage.skipped, 1);
    assert.equal(r1.coverage.truncated, 1);
    assert.equal(Object.hasOwn(r1.next.files, "2026-12-02.jsonl"), false);
    h.commit("events", r1.records.map((r) => eventToSample(r.value)), r1.next);

    // Next run with the same tight maxBytes charges nothing for unchanged f1 and reads f2.
    const cp2 = h.checkpoint("events", EXPECT);
    const r2 = readIncremental(listInputFiles(inputDir), cp2, createBudget({ maxBytes: singleSize }));
    assert.deepEqual(r2.records.map((r) => r.value.n), [2]);
    assert.equal(r2.coverage.skipped, 0);
    h.commit("events", r2.records.map((r) => eventToSample(r.value)), r2.next);
    assert.equal(h.samples({ source: "events" }).length, 2);
  } finally {
    h.close();
  }
});

// --- AC-4: Late events and rotated / truncated / replaced / deleted inputs ---

test("AC-4: late event appended to older day file, rename rotation, same-size replacement, truncation and deletion", () => {
  const day1 = path.join(inputDir, "2026-12-01.jsonl");
  const day2 = path.join(inputDir, "2026-12-02.jsonl");
  const cur = path.join(inputDir, "events.jsonl");
  writeJsonl(day1, [{ n: 1, at: "2026-12-01T01:00:00.000Z" }]);
  writeJsonl(day2, [{ n: 2, at: "2026-12-02T01:00:00.000Z" }]);
  writeJsonl(cur, [{ n: 3, at: "2026-12-03T01:00:00.000Z" }]);

  const h = open();
  try {
    const runStep = () => {
      const cp = h.checkpoint("events", EXPECT);
      const r = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
      h.commit("events", r.records.map((x) => eventToSample(x.value)), r.next);
      return r;
    };

    runStep();
    assert.equal(h.samples({ source: "events" }).length, 3);

    // 1. Late event appended to older day file.
    appendJsonl(day1, [{ n: 4, at: "2026-12-01T23:00:00.000Z" }]);
    const rLate = runStep();
    assert.deepEqual(rLate.records.map((x) => x.value.n), [4]);

    // 2. Legacy rotation: events.jsonl gets record 5, rotates to events.1.jsonl, new events.jsonl gets record 6.
    appendJsonl(cur, [{ n: 5, at: "2026-12-03T02:00:00.000Z" }]);
    fs.renameSync(cur, path.join(inputDir, "events.1.jsonl"));
    writeJsonl(cur, [{ n: 6, at: "2026-12-04T01:00:00.000Z" }]);
    const rRot = runStep();
    assert.equal(rRot.coverage.rotated, 1);
    assert.equal(h.samples({ source: "events" }).length, 6);

    // 3. Same-size replacement of events.jsonl (head hash catches it).
    const beforeSize = fs.statSync(cur).size;
    writeJsonl(cur, [{ n: 7, at: "2026-12-05T01:00:00.000Z" }]);
    assert.equal(fs.statSync(cur).size, beforeSize);
    const rSameSize = runStep();
    assert.equal(rSameSize.coverage.rotated, 1);
    assert.deepEqual(rSameSize.records.map((x) => x.value.n), [7]);

    // 4. In-place truncation of day2 to a smaller new record.
    writeJsonl(day2, [{ n: 8, at: "2026-12-06T01:00:00.000Z" }]);
    appendJsonl(day2, [{ n: 9, at: "2026-12-06T02:00:00.000Z" }]);
    runStep();
    writeJsonl(day2, [{ n: 10, at: "2026-12-07T01:00:00.000Z" }]);
    const rTrunc = runStep();
    assert.equal(rTrunc.coverage.rotated, 1);
    assert.deepEqual(rTrunc.records.map((x) => x.value.n), [10]);

    // 5. Deleted file is removed from checkpoint while its samples remain in the store.
    fs.rmSync(path.join(inputDir, "events.1.jsonl"));
    const rDel = runStep();
    assert.equal(rDel.coverage.deleted, 1);
    assert.equal(Object.hasOwn(rDel.next.files, "events.1.jsonl"), false);
    assert.equal(h.samples({ source: "events" }).length, 10);
  } finally {
    h.close();
  }
});

// --- AC-5: Corrupt checkpoints and version changes reset only that source ---

test("AC-5: corrupt checkpoints and version changes reset only the affected source and report reason in coverage", () => {
  writeJsonl(path.join(inputDir, "2026-12-01.jsonl"), [{ n: 1, at: "2026-12-01T01:00:00.000Z" }]);
  const otherExpect = { detector: { id: "other", version: "1.0.0" }, sample: 1, input: { kind: "eva.snapshot", v: 1 } };

  const h = open();
  try {
    // Seed two sources: "events" and "other".
    for (const [src, exp] of [["events", EXPECT], ["other", otherExpect]]) {
      const cp = h.checkpoint(src, exp);
      const r = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
      h.commit(
        src,
        r.records.map((x) => eventToSample(x.value, src)),
        r.next,
      );
    }
    const otherCpBefore = fs.readFileSync(path.join(historyDir, "checkpoints", "other.json"), "utf8");
    const otherSamplesBefore = fs.readFileSync(path.join(historyDir, "samples", "other.jsonl"), "utf8");
    const eventsCpPath = path.join(historyDir, "checkpoints", "events.json");

    const checkReset = (mutate, expectOverride, expectedReason) => {
      mutate();
      const cpState = h.checkpoint("events", expectOverride ?? EXPECT);
      assert.equal(cpState.reset, true);
      assert.equal(cpState.reason, expectedReason);
      const r = readIncremental(listInputFiles(inputDir), cpState, createBudget({}));
      assert.equal(r.coverage.reset, expectedReason);
      assert.equal(r.records.length, 1);
      h.commit(
        "events",
        r.records.map((x) =>
          makeSample({
            source: "events",
            detector: (expectOverride ?? EXPECT).detector,
            input: (expectOverride ?? EXPECT).input,
            observation: { at: x.value.at, revision: SHA },
          }),
        ),
        r.next,
      );
      // Other source is completely untouched.
      assert.equal(fs.readFileSync(path.join(historyDir, "checkpoints", "other.json"), "utf8"), otherCpBefore);
      assert.equal(fs.readFileSync(path.join(historyDir, "samples", "other.jsonl"), "utf8"), otherSamplesBefore);
    };

    // 1. Bad JSON
    checkReset(() => fs.writeFileSync(eventsCpPath, "{not-json"), null, "corrupt:json");

    // 2. Unknown checkpoint version v
    checkReset(() => {
      const cp = JSON.parse(fs.readFileSync(eventsCpPath, "utf8"));
      cp.v = 99;
      fs.writeFileSync(eventsCpPath, JSON.stringify(cp));
    }, null, "corrupt:version");

    // 3. Offset past end of file (offset > size)
    checkReset(() => {
      const cp = JSON.parse(fs.readFileSync(eventsCpPath, "utf8"));
      cp.files["2026-12-01.jsonl"].offset = cp.files["2026-12-01.jsonl"].size + 10;
      fs.writeFileSync(eventsCpPath, JSON.stringify(cp));
    }, null, "corrupt:offset");

    // 4. Detector version change
    checkReset(() => {}, { ...EXPECT, detector: { id: "hotspot", version: "0.2.0" } }, "version:detector");

    // 5. Input version change
    checkReset(() => {}, { ...EXPECT, detector: { id: "hotspot", version: "0.2.0" }, input: { kind: "eva.snapshot", v: 2 } }, "version:input");

    // 6. Sample major version change (stored checkpoint has sample: 1, expect sample: 2)
    {
      const cpState = h.checkpoint("events", { ...EXPECT, detector: { id: "hotspot", version: "0.2.0" }, input: { kind: "eva.snapshot", v: 2 }, sample: 2 });
      assert.equal(cpState.reset, true);
      assert.equal(cpState.reason, "version:sample");
      assert.equal(fs.existsSync(path.join(historyDir, "samples", "events.jsonl")), false);
      assert.equal(fs.existsSync(eventsCpPath), false);
    }
  } finally {
    h.close();
  }
});

// --- AC-6: Retention and byte bound pruning ---

test("AC-6: prune() enforces retentionDays and maxStoreBytes, dropping oldest first with atomic rewrites", () => {
  const renames = [];
  // The samples are committed while they are still inside the window; the clock then moves on.
  let clock = Date.parse("2026-10-20T00:00:00Z");
  const h = open({
    retentionDays: 30,
    maxStoreBytes: 1200,
    now: () => clock,
    io: {
      rename: (a, b) => (renames.push(path.basename(b)), fs.renameSync(a, b)),
    },
  });
  try {
    const cp = h.checkpoint("events", EXPECT).checkpoint;
    const dates = [
      "2026-10-01T00:00:00.000Z", // > 30 days old -> dropped by age
      "2026-11-01T00:00:00.000Z", // > 30 days old -> dropped by age
      "2026-12-01T00:00:00.000Z", // within 30 days, oldest -> dropped by size
      "2026-12-10T00:00:00.000Z", // within 30 days
      "2026-12-19T00:00:00.000Z", // newest -> kept
    ];
    const batch = dates.map((at, i) =>
      makeSample({
        source: "events",
        evidence: [`pr-${i + 1}`],
        observation: { at, revision: SHA },
      }),
    );
    h.commit("events", batch, cp);
    const cpBefore = fs.readFileSync(path.join(historyDir, "checkpoints", "events.json"), "utf8");
    renames.length = 0;
    clock = Date.parse("2026-12-20T00:00:00Z");

    const res = h.prune();
    assert.equal(res.droppedByAge, 2);
    assert.ok(res.droppedBySize >= 1);
    assert.ok(res.remainingSamples >= 1);
    assert.ok(dirBytes(historyDir) <= 1200);
    assert.deepEqual(renames, ["events.jsonl"]);
    // Checkpoint is untouched by prune().
    assert.equal(fs.readFileSync(path.join(historyDir, "checkpoints", "events.json"), "utf8"), cpBefore);
    // Remaining samples are the newest ones, all within the 30-day window.
    const kept = h.samples({ source: "events" });
    assert.equal(kept.at(-1).observation.at, "2026-12-19T00:00:00.000Z");
    for (const s of kept) {
      assert.ok(Date.parse(s.observation.at) >= Date.parse("2026-11-20T00:00:00Z"));
    }
    assert.equal(DEFAULT_RETENTION_DAYS, 90);
    assert.equal(DEFAULT_MAX_STORE_BYTES, 64 * 1024 * 1024);
  } finally {
    h.close();
  }
});

// --- AC-7: Incremental runs (with interruptions, late events, rotations) == fresh full read byte-for-byte ---

test("AC-7: incremental runs with interruptions and late events match a fresh full read byte for byte", () => {
  const day1 = path.join(inputDir, "2026-12-01.jsonl");
  const day2 = path.join(inputDir, "2026-12-02.jsonl");
  const now = () => Date.parse("2026-12-20T00:00:00Z");

  // Increment 1: initial day1 and day2 with a partial line at end of day2.
  const d1Recs = [
    { n: 1, at: "2026-12-01T01:00:00.000Z" },
    { n: 2, at: "2026-12-01T02:00:00.000Z" },
  ];
  const d2Line1 = `${JSON.stringify({ n: 3, at: "2026-12-02T01:00:00.000Z" })}\n`;
  const d2Line2 = `${JSON.stringify({ n: 4, at: "2026-12-02T02:00:00.000Z" })}\n`;
  writeJsonl(day1, d1Recs);
  fs.writeFileSync(day2, d2Line1 + d2Line2.slice(0, 10));

  // Run 1: truncated by maxRecords: 2.
  {
    const h = open({ now });
    try {
      const cp = h.checkpoint("events", EXPECT);
      const r = readIncremental(listInputFiles(inputDir), cp, createBudget({ maxRecords: 2 }));
      h.commit("events", r.records.map((x) => eventToSample(x.value)), r.next);
    } finally {
      h.close();
    }
  }

  // Run 2: interrupted after sample append (checkpoint rename fails).
  {
    const h = open({
      now,
      io: {
        rename: () => {
          throw new Error("interrupted");
        },
      },
    });
    try {
      const cp = h.checkpoint("events", EXPECT);
      const r = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
      assert.throws(() => h.commit("events", r.records.map((x) => eventToSample(x.value)), r.next), /interrupted/);
    } finally {
      h.close();
    }
  }

  // Increment 2: finish partial line in day2, append a late event to day1, and add an old out-of-window record.
  fs.appendFileSync(day2, d2Line2.slice(10));
  appendJsonl(day1, [
    { n: 5, at: "2026-12-01T12:00:00.000Z" },
    { n: 6, at: "2026-01-01T00:00:00.000Z" }, // outside 90-day retention window
  ]);

  // Run 3: finishes incremental collection and prunes.
  let incSerialized;
  {
    const h = open({ now, retentionDays: 90 });
    try {
      const cp = h.checkpoint("events", EXPECT);
      const r = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
      h.commit("events", r.records.map((x) => eventToSample(x.value)), r.next);
      h.prune();
      incSerialized = h.samples({ source: "events" }).map(serializeSample).join("\n");
    } finally {
      h.close();
    }
  }

  // Fresh full read into a brand new history directory over the exact same final inputs.
  const freshDir = path.join(tmp, "fresh-history");
  let fullSerialized;
  {
    const h = openHistory({ dir: freshDir, now, retentionDays: 90, privacyOptions: PRIVACY_OPTS });
    try {
      const cp = h.checkpoint("events", EXPECT);
      const r = readIncremental(listInputFiles(inputDir), cp, createBudget({}));
      h.commit("events", r.records.map((x) => eventToSample(x.value)), r.next);
      h.prune();
      fullSerialized = h.samples({ source: "events" }).map(serializeSample).join("\n");
    } finally {
      h.close();
    }
  }

  assert.equal(incSerialized, fullSerialized);
  assert.equal(incSerialized.split("\n").length, 5);
});

// --- AC-8: Write guard, offline isolation, no engine imports, concurrent writer lock ---

test("AC-8: writes stay under history dir, inputs are unchanged, and no engine/network modules are imported", async () => {
  writeJsonl(path.join(inputDir, "2026-12-01.jsonl"), [{ n: 1, at: "2026-12-01T01:00:00.000Z" }]);
  const inputBefore = hashTree(inputDir);

  // Also test readIncremental working with runCollectors' ctx directly.
  const storeDir = path.join(tmp, "eva-store");
  const scratchRoot = path.join(tmp, "eva-scratch");
  const h = open();
  try {
    const collector = {
      id: "events-collector",
      version: 1,
      run: async (ctx) => {
        const cp = h.checkpoint("events", EXPECT);
        const r = readIncremental(listInputFiles(inputDir), cp, ctx);
        h.commit("events", r.records.map((x) => eventToSample(x.value)), r.next);
        return r.records.length;
      },
    };
    const res = await runCollectors({ snapshot: { revision: SHA }, collectors: [collector], storeDir, scratchRoot });
    assert.equal(res.complete, true);
    assert.equal(h.samples({ source: "events" }).length, 1);
  } finally {
    h.close();
  }

  // Input directory is byte-for-byte unchanged.
  assert.equal(hashTree(inputDir), inputBefore);

  // Symlink escape under history dir is refused by guardWrite.
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(historyDir, "escape"));
  assert.throws(() => guardWrite(historyDir, path.join(historyDir, "escape", "x.json")), /refused/);

  // Neither history.mjs nor fsutil.mjs imports network or engine modules.
  for (const f of ["history.mjs", "fsutil.mjs"]) {
    const src = fs.readFileSync(new URL(`../scripts/eva/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from "node:(net|http|https|http2|dgram|tls|child_process)"|workflow\/lib/);
  }
});

test("writer lock refuses a second live writer and removes a stale lock from a dead process", () => {
  const h1 = open();
  try {
    assert.throws(() => open(), /locked/);
  } finally {
    h1.close();
  }

  // Write a stale lock with a PID that cannot exist.
  fs.writeFileSync(path.join(historyDir, ".lock"), `${JSON.stringify({ pid: 999_999_999, at: "2026-12-01T00:00:00.000Z" })}\n`);
  const h2 = open();
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(historyDir, ".lock"), "utf8"));
    assert.equal(lock.pid, process.pid);
    assert.equal(CHECKPOINT_VERSION, 1);
    assert.equal(CHECKPOINT_KIND, "eva.checkpoint");
  } finally {
    h2.close();
  }
  assert.equal(fs.existsSync(path.join(historyDir, ".lock")), false);
});

// --- Crash consistency: single-read rotation check, raw bytes, directory flush, short writes, lock, retention ---

const ev = (n, day = "2026-12-01") => ({ n, at: `${day}T0${n % 10}:00:00.000Z` });

test("a file with invalid UTF-8 is not read again: offsets and head are raw bytes", () => {
  const f = path.join(inputDir, "2026-12-01.jsonl");
  const first = Buffer.concat([Buffer.from('{"n":1,"at":"2026-12-01T01:00:00.000Z","x":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]);
  fs.writeFileSync(f, first);
  const h = open();
  try {
    const r1 = readIncremental(listInputFiles(inputDir), h.checkpoint("events", EXPECT), createBudget({}));
    assert.deepEqual(r1.records.map((r) => r.value.n), [1]);
    assert.equal(r1.next.files["2026-12-01.jsonl"].offset, first.length);
    h.commit("events", r1.records.map((r) => eventToSample(r.value)), r1.next);

    appendJsonl(f, [ev(2)]);
    const r2 = readIncremental(listInputFiles(inputDir), h.checkpoint("events", EXPECT), createBudget({}));
    assert.equal(r2.coverage.rotated, 0);
    assert.deepEqual(r2.records.map((r) => r.value.n), [2]);
  } finally {
    h.close();
  }
});

test("a file replaced by a longer file with another head is read from 0, so no record before the old offset is skipped", () => {
  const f = path.join(inputDir, "2026-12-01.jsonl");
  writeJsonl(f, [ev(1)]);
  const h = open();
  try {
    const r1 = readIncremental(listInputFiles(inputDir), h.checkpoint("events", EXPECT), createBudget({}));
    h.commit("events", r1.records.map((r) => eventToSample(r.value)), r1.next);

    writeJsonl(f, [ev(5), ev(6), ev(7)]);
    const r2 = readIncremental(listInputFiles(inputDir), h.checkpoint("events", EXPECT), createBudget({}));
    assert.equal(r2.coverage.rotated, 1);
    assert.deepEqual(r2.records.map((r) => r.value.n), [5, 6, 7]);
    h.commit("events", r2.records.map((r) => eventToSample(r.value)), r2.next);
    assert.equal(h.samples({ source: "events" }).length, 4);
  } finally {
    h.close();
  }
});

test("a log larger than maxFileBytes is read over several runs and the checkpoint moves each run", () => {
  const f = path.join(inputDir, "2026-12-01.jsonl");
  writeJsonl(f, [ev(1), ev(2), ev(3), ev(4), ev(5), ev(6)]);
  const lineLen = fs.statSync(f).size / 6;
  const limits = { maxFileBytes: Math.floor(lineLen * 2.5) };
  const h = open();
  try {
    const seen = [];
    let runs = 0;
    for (; runs < 10; runs++) {
      const r = readIncremental(listInputFiles(inputDir), h.checkpoint("events", EXPECT), createBudget(limits));
      if (r.records.length === 0) break;
      assert.equal(r.records.length, 2);
      seen.push(...r.records.map((x) => x.value.n));
      h.commit("events", r.records.map((x) => eventToSample(x.value)), r.next);
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
    assert.equal(runs, 3);
  } finally {
    h.close();
  }
});

test("commit flushes the new samples file and its directory before the checkpoint rename, and the rename after", () => {
  const calls = [];
  const io = {
    write: (fd, d) => (calls.push("write"), fs.writeSync(fd, d)),
    fsync: (fd) => (calls.push("fsync"), fs.fsyncSync(fd)),
    rename: (a, b) => (calls.push("rename"), fs.renameSync(a, b)),
    syncDir: (d) => (calls.push(`syncDir:${path.basename(d)}`), syncDir(d)),
  };
  const h = open({ io });
  try {
    const cp = h.checkpoint("events", EXPECT).checkpoint;
    h.commit("events", [makeSample()], cp);
  } finally {
    h.close();
  }
  const rename = calls.indexOf("rename");
  assert.ok(calls.indexOf("syncDir:samples") > -1 && calls.indexOf("syncDir:samples") < rename);
  assert.ok(calls.indexOf("syncDir:checkpoints") > rename);
});

test("a short write is completed; a write that makes no progress rolls back and leaves the old checkpoint", () => {
  const s = makeSample();
  const h1 = open({ io: { write: (fd, d) => fs.writeSync(fd, d.subarray(0, Math.min(d.length, 7))) } });
  try {
    const cp = h1.checkpoint("events", EXPECT).checkpoint;
    h1.commit("events", [s], cp);
    assert.equal(fs.readFileSync(path.join(historyDir, "samples", "events.jsonl"), "utf8"), `${serializeSample(s)}\n`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(historyDir, "checkpoints", "events.json"), "utf8")).source, "events");
  } finally {
    h1.close();
  }

  const s2 = makeSample({ observation: { at: "2026-12-02T00:00:00.000Z", revision: SHA } });
  const before = hashTree(historyDir);
  const h2 = open({ io: { write: () => 0 } });
  try {
    const cp = h2.checkpoint("events", EXPECT).checkpoint;
    assert.throws(() => h2.commit("events", [s2], cp), /short write/);
  } finally {
    h2.close();
  }
  assert.equal(hashTree(historyDir), before);
});

test("a lock that cannot be read counts as live; close() removes only its own lock", () => {
  fs.mkdirSync(historyDir, { recursive: true });
  fs.writeFileSync(path.join(historyDir, ".lock"), "");
  assert.throws(() => open(), /locked/);
  assert.equal(fs.readFileSync(path.join(historyDir, ".lock"), "utf8"), "");
  fs.rmSync(path.join(historyDir, ".lock"));

  const h = open();
  assert.deepEqual(fs.readdirSync(historyDir), [".lock"]);
  const foreign = `${JSON.stringify({ pid: process.pid, owner: "someone-else", at: "2026-12-01T00:00:00.000Z" })}\n`;
  fs.writeFileSync(path.join(historyDir, ".lock"), foreign);
  h.close();
  assert.equal(fs.readFileSync(path.join(historyDir, ".lock"), "utf8"), foreign);
  fs.rmSync(path.join(historyDir, ".lock"));

  // A stale lock is taken over and leaves no helper file behind.
  fs.writeFileSync(path.join(historyDir, ".lock"), `${JSON.stringify({ pid: 999_999_999, at: "2026-12-01T00:00:00.000Z" })}\n`);
  const h2 = open();
  assert.deepEqual(fs.readdirSync(historyDir), [".lock"]);
  h2.close();
});

test("commit stores no sample older than the retention window, so a re-read after prune does not bring it back", () => {
  const h = open({ retentionDays: 30 });
  try {
    const cp = h.checkpoint("events", EXPECT).checkpoint;
    const old = makeSample({ observation: { at: "2026-10-01T00:00:00.000Z", revision: SHA } });
    const fresh = makeSample({ observation: { at: "2026-12-19T00:00:00.000Z", revision: SHA } });
    const r = h.commit("events", [old, fresh], cp);
    assert.deepEqual(r, { appended: 1, duplicates: 0, expired: 1 });
    assert.deepEqual(h.samples({ source: "events" }).map((s) => s.observation.at), ["2026-12-19T00:00:00.000Z"]);
    const again = h.commit("events", [old, fresh], cp);
    assert.deepEqual(again, { appended: 0, duplicates: 1, expired: 1 });
  } finally {
    h.close();
  }
});
