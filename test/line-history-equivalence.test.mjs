// The indexed, kept fold of shared/line-history.mjs gives the same output as the fold before it (a frozen copy in
// test/fixtures/line-history-before.mjs), over a generated multi-issue history: merges, closes, approvals, rework, holds,
// suspended runs, reopened issues, and replay times in the past. No port, no socket, no file.
import assert from "node:assert/strict";
import test from "node:test";
import * as before from "./fixtures/line-history-before.mjs";
import * as after from "../shared/line-history.mjs";

const T0 = Date.parse("2026-12-10T00:00:00Z");
const MIN = 60_000;
const iso = (m) => new Date(T0 + m * MIN).toISOString();

// A small deterministic generator (mulberry32).
function rng(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function history(seed) {
  const rand = rng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const events = [];
  const runs = [];
  let n = 0;
  for (let issue = 1; issue <= 14; issue += 1) {
    const pr = 100 + issue;
    let t = Math.floor(rand() * 600);
    const head = `h${issue}`;
    const sequence = ["planner", "implementer", "reviewer", "verifier", ...(rand() < 0.4 ? ["implementer", "verifier"] : []), ...(rand() < 0.2 ? ["implementer"] : [])];
    for (const role of sequence) {
      n += 1;
      const run = `r${n}`;
      const names = { planner: "planned", implementer: "awaiting-approval", reviewer: "reviewed", verifier: rand() < 0.3 ? "fail" : "pass" };
      const result = { status: names[role], ...(role === "verifier" ? { head } : {}), ...(role === "reviewer" ? { findings: rand() < 0.5 ? 2 : 0 } : {}) };
      const moves = [["queued", 0], ["starting", 1], ["running", 2], ["ended", 6 + Math.floor(rand() * 20)], ["reported", 30], ["recorded", 31]];
      let prev = null;
      for (const [to, d] of moves) {
        events.push({ at: iso(t + d), kind: "run", run, from: prev, to, role, ref: { issue: rand() < 0.2 ? undefined : issue, pr: role === "planner" ? undefined : pr } });
        prev = to;
      }
      // A suspended run, a run with no `run` events of its own (past retention), a run that never ended.
      if (rand() < 0.15) events.push({ at: iso(t + 3), kind: "run.suspended", run, pool: "claude" }, { at: iso(t + 4), kind: "run.resumed", run, pool: "claude" });
      const bare = rand() < 0.1;
      if (bare) for (let i = events.length - 1; events[i]?.run === run; i -= 1) events.splice(i, 1);
      runs.push({
        v: 2, run, role, phase: role, provider: pick(["claude", "codex", "agy:gemini"]), model: null, attempt: 1,
        // A reviewer or verifier run sometimes names only its PR: its issue comes from the planner and implementer runs.
        state: rand() < 0.1 ? "running" : "recorded", ref: { ...(["reviewer", "verifier"].includes(role) && rand() < 0.4 ? {} : { issue }), pr: role === "planner" ? null : pr },
        times: { admitted: iso(t), starting: iso(t + 1), started: iso(t + 2), ended: iso(t + 8), reported: iso(t + 30), recorded: iso(t + 31) },
        result, backend: rand() < 0.5 ? { agentId: `a${n}` } : undefined,
      });
      t += 35 + Math.floor(rand() * 20);
    }
    if (rand() < 0.6) {
      events.push({ at: iso(t), kind: "approval", pr, ...(rand() < 0.4 ? {} : { issue }), decision: pick(["approved", "approved", "rejected"]), role: pick(["human", "supervisor"]), by: "Frees0u1", head: rand() < 0.8 ? head : "other", id: `review:${issue}` });
      if (rand() < 0.5) events.push({ at: iso(t - 1), kind: "supervisor.approve", pr, head, by: "frees0u1", id: `review:${issue}` });
    }
    if (rand() < 0.5) events.push({ at: iso(t + 2), kind: "implementer.event", event: "sync-main", reason: pick(["merge-refused", "conflict", "other"]), pr, ...(rand() < 0.4 ? {} : { issue }) });
    if (rand() < 0.5) events.push({ at: iso(t + 5), kind: "merge.start", pr, head, ...(rand() < 0.4 ? {} : { issue }) }, { at: iso(t + 6), kind: pick(["merge.failed", "merge.unknown", "merge.done"]), pr, head });
    const end = pick(["merged", "closed", "done", "open", "reopened"]);
    if (end === "merged" || end === "reopened") events.push({ at: iso(t + 10), kind: "merged", pr, ...(rand() < 0.7 ? { issue, title: `Issue ${issue}` } : {}), ...(rand() < 0.3 ? { mergedAt: iso(t + 9) } : {}) });
    if (end === "closed" || end === "reopened") events.push({ at: iso(t + 12), kind: "issue.closed", ...(rand() < 0.4 ? { pr } : { issue }) });
    if (end === "done") events.push({ at: iso(t + 11), kind: "merge.done", pr, ...(rand() < 0.5 ? { issue } : {}) });
    if (rand() < 0.3) events.push({ at: iso(t + 1), kind: "runtime.add", type: "runtime.add", entry: { kind: "hold", id: `hold${issue}`, issue, paused: rand() < 0.5, reason: "wait" } });
    if (rand() < 0.2) events.push({ at: iso(t + 20), type: "runtime.remove", kind: "hold", id: `hold${issue}` });
    if (rand() < 0.3) events.push({ at: iso(t - 40), kind: "review.planned", pr, issue, reason: rand() < 0.5 ? "self-review is enough" : undefined });
  }
  events.push({ at: iso(5), kind: "supervisor.created", agentId: "sup", provider: "claude" }, { at: iso(50), kind: "supervisor.mode", mode: "autopilot" });
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const open = [1, 3, 4, 6, 8, 9, 12].map((number) => ({ number, title: `Open ${number}` }));
  return { events, runs, snapshot: { issues: open, prs: [{ number: 105, title: "PR five" }] }, end: events.at(-1).at };
}

// A source over the rows. `immutable` is what the projection source declares; a source without it folds at each read.
function sourceOf(h, immutable) {
  let reads = 0;
  const source = {
    events: (filter = {}) => {
      reads += 1;
      return h.events.filter((e) => (!filter.kind || e.kind === filter.kind) && (!filter.run || e.run === filter.run));
    },
    runs: () => h.runs,
    range: () => ({ from: "2026-12-10", to: "2026-12-12" }),
    snapshot: () => h.snapshot,
    reviewOf: (pr) => (pr % 2 ? { planned: 0, why: "recorded reason" } : null),
    reads: () => reads,
  };
  return immutable ? { ...source, immutable: true } : source;
}

const json = (v) => JSON.parse(JSON.stringify(v));
// The brief without what came after the frozen copy: the why fields and the rework text. The rest must match.
const NEW_BRIEF_KEYS = ["actor", "reason", "count", "slotWait", "cause", "stale"];
const briefJson = (brief) => {
  const out = json(brief);
  for (const entry of out.entries) {
    for (const key of NEW_BRIEF_KEYS) delete entry[key];
    if (entry.kind === "rework") delete entry.text;
  }
  return out;
};
// The line without `planOnly`, which came after the frozen copy (workflow-engine-history.test.mjs asserts it).
const lineJson = (line) => {
  const out = json(line);
  for (const crate of out.crates) delete crate.planOnly;
  return out;
};
const times = (h) => {
  const last = Date.parse(h.end) / MIN - T0 / MIN;
  return [-100, 0, 7, 40, 120, 333, 500, 777, 1000, last / 2, last, last + 500].map(iso).concat([iso(0)]);
};

for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
  test(`the kept and indexed fold equals the fold before it (seed ${seed})`, () => {
    const h = history(seed);
    const old = sourceOf(h, false);
    for (const immutable of [true, false]) {
      const source = sourceOf(h, immutable);
      // lineEvents first, so that a reader that sorted or changed the shared fold would show in the reads after it.
      const filters = [{}, { since: iso(200) }, { until: iso(900) }, { issue: 3 }, { issue: 3, since: iso(100) }];
      const mergedPr = h.events.find((e) => e.kind === "merged")?.pr;
      if (mergedPr) filters.push({ sinceMerge: mergedPr });
      for (const f of filters) assert.deepEqual(json(after.lineEvents(source, f)), json(before.lineEvents(old, f)), `events ${JSON.stringify(f)}`);
      for (const t of times(h)) assert.deepEqual(lineJson(after.lineAt(source, t)), json(before.lineAt(old, t)), `at ${t}`);
      for (const issue of [1, 3, 7, 14]) assert.deepEqual(briefJson(after.lineBrief(source, { issue })), briefJson(before.lineBrief(old, { issue })), `brief ${issue}`);
      // Again, in the other order, from the kept fold.
      for (const t of times(h).toReversed()) assert.deepEqual(lineJson(after.lineAt(source, t)), json(before.lineAt(old, t)), `again at ${t}`);
      for (const f of filters) assert.deepEqual(json(after.lineEvents(source, f)), json(before.lineEvents(old, f)), `again events ${JSON.stringify(f)}`);
    }
  });
}

test("the generated history has crates at several stations, shipped items, approvals and rework", () => {
  const stations = new Set();
  let approvals = 0;
  let rework = 0;
  let shipped = 0;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const h = history(seed);
    for (const t of times(h)) {
      const line = after.lineAt(sourceOf(h, true), t);
      shipped += line.shipItems.length;
      for (const c of line.crates) {
        stations.add(c.station);
        if (c.approval) approvals += 1;
        if (c.rework) rework += 1;
      }
    }
  }
  assert.ok(stations.size >= 4, [...stations].join());
  assert.ok(approvals > 0 && rework > 0 && shipped > 0, `${approvals} ${rework} ${shipped}`);
});

test("a source that declares itself immutable is folded once, any other at each read", () => {
  const h = history(3);
  const kept = sourceOf(h, true);
  after.lineAt(kept, iso(500));
  const reads = kept.reads();
  after.lineAt(kept, iso(900));
  after.lineEvents(kept, { since: iso(100) });
  after.lineBrief(kept, { issue: 3 });
  assert.equal(kept.reads(), reads, "no further read of the event log");
  const fresh = sourceOf(h, false);
  after.lineAt(fresh, iso(500));
  const first = fresh.reads();
  after.lineAt(fresh, iso(900));
  assert.ok(fresh.reads() > first);
});

test("the projection source declares itself immutable", () => {
  assert.equal(after.projectionSource({ events: [], runs: [] }).immutable, true);
});
