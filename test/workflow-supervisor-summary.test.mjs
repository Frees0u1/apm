import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { permissionFlow, permissionStats, supervisorDay } from "../workflow/lib/stats.mjs";
import { runSupervisorCli } from "../workflow/lib/supervisor-cli.mjs";

const since = Date.parse("2026-12-22T00:00:00Z");
const iso = (h) => new Date(since + h * 3600_000).toISOString();

const events = [
  { kind: "supervisor.handoff", at: iso(-1) },
  { kind: "supervisor.handoff", at: iso(1) },
  { kind: "supervisor.handoff", at: iso(2) },
  { kind: "approval", decision: "approved", role: "supervisor", at: iso(-2) },
  { kind: "approval", decision: "approved", role: "supervisor", at: iso(3) },
  { kind: "approval", decision: "approved", role: "maintainer", at: iso(4) },
  { kind: "approval", decision: "approved", role: "maintainer", at: iso(-4) },
  { kind: "approval", decision: "rejected", role: "maintainer", at: iso(5) },
  { kind: "supervisor.defect", issue: 7, title: "first", at: iso(-3) },
  { kind: "supervisor.defect", issue: 8, title: "eight", at: iso(6) },
  { kind: "supervisor.defect", issue: 8, title: "eight", at: iso(7) },
  // an allowance 1 hour before the window still covers a request inside it
  { kind: "supervisor.allow", role: "implementer", for: "6h", by: "supervisor:a1", at: iso(-1) },
  { kind: "permission", run: "r1", request: "q1", role: "implementer", decision: "pending", rule: "unattended-allow", at: iso(1) },
  { kind: "permission", run: "r2", request: "q2", role: "implementer", decision: "pending", at: iso(2) },
  { kind: "permission.answer", run: "r2", request: "q2", answer: "once", at: iso(2.5) },
  { kind: "permission", run: "r3", request: "q3", role: "implementer", decision: "pending", at: iso(3) },
  { kind: "permission", run: "r4", request: "q4", role: "implementer", decision: "approve", at: iso(3) },
  // before the window: no count
  { kind: "permission", run: "r5", request: "q5", role: "implementer", decision: "pending", at: iso(-2) },
];

test("supervisorDay counts each field inside the window only", () => {
  const s = supervisorDay(events, { since });
  assert.equal(s.since, "2026-12-22T00:00:00.000Z");
  assert.equal(s.swaps, 2);
  assert.deepEqual(s.permissions, { approved: 1, escalated: 2 });
  assert.deepEqual(s.code, { approved: 1, escalated: 1 });
  assert.deepEqual(s.defects, [{ issue: 8, title: "eight", at: iso(6) }]);
});

test("supervisorDay reads permissions as the Stats page does", () => {
  const flow = permissionStats(events.filter((e) => Date.parse(e.at) >= since || e.kind === "supervisor.allow")).flow;
  const s = supervisorDay(events, { since });
  assert.equal(s.permissions.approved, flow.autopilot);
  assert.equal(s.permissions.escalated, Object.values(flow.human).reduce((a, b) => a + b, 0) + flow.unrecorded.open);
  assert.equal(permissionFlow([], []).requests, 0);
});

test("supervisorDay dates an approval by decidedAt, not by the time the engine wrote it", () => {
  const approval = (extra) => ({ kind: "approval", decision: "approved", role: "maintainer", ...extra });
  const count = (e) => supervisorDay([e], { since }).code.escalated;
  // decided before the window, written (by a late engine tick) inside it: no count
  assert.equal(count(approval({ at: iso(9), decidedAt: iso(-1) })), 0);
  // decided inside the window, written after it started: counts
  assert.equal(count(approval({ at: iso(9), decidedAt: iso(2) })), 1);
  // written before the window, decided inside it: counts
  assert.equal(count(approval({ at: iso(-9), decidedAt: iso(2) })), 1);
  // no decidedAt: the time of writing decides
  assert.equal(count(approval({ at: iso(3) })), 1);
  assert.equal(count(approval({ at: iso(-3) })), 0);
});

test("supervisorDay with no window counts everything and counts a defect once", () => {
  const s = supervisorDay(events);
  assert.equal(s.since, null);
  assert.equal(s.swaps, 3);
  assert.deepEqual(s.defects.map((d) => d.issue), [7, 8]);
});

function cli(dir, sub, rest, opts = {}) {
  const out = [];
  let failed = null;
  runSupervisorCli({
    sub, rest, root: dir, dir, paseoAgentId: "agent-1",
    flag: (k) => Boolean(opts.flags?.[k]), option: (k, d) => opts.options?.[k] ?? d,
    fail: (m) => { failed = m; }, ctx: () => ({ config: {} }),
    print: (s) => out.push(s), errPrint: () => {},
  });
  return { out, failed };
}

test("supervisor defect appends each call and the summary counts the issue once", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-defect-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { options: { "--title": "A defect" } };
  cli(dir, "defect", ["12"], opts);
  cli(dir, "defect", ["12"], opts);
  cli(dir, "defect", ["13"], opts);
  const stored = readEvents(dir).filter((e) => e.kind === "supervisor.defect");
  assert.deepEqual(stored.map((e) => [e.issue, e.title, e.by]), [12, 12, 13].map((n) => [n, "A defect", "supervisor:agent-1"]));
  const summary = JSON.parse(cli(dir, "summary", [], { flags: { "--json": true }, options: { "--since": "1d" } }).out[0]);
  assert.deepEqual(summary.defects.map((d) => d.issue), [12, 13]);
  assert.equal(summary.swaps, 0);
  assert.match(cli(dir, "defect", [], opts).failed, /supervisor defect <issue>/);
  assert.match(cli(dir, "summary", [], { options: { "--since": "nonsense" } }).failed, /--since/);
});
