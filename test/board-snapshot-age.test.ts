// The board's snapshot readers accept an idle repository's snapshot up to the live engine's recorded limit,
// and keep their own 15-minute limit without that record or when the engine is stale.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cardFactsOf, dispatchOrderOf, repoSnapshot, stateDirOf } from "../server/agents.ts";

const NOW = Date.parse("2026-12-20T10:00:00Z");
const MIN = 60_000;
const at = (ageMs: number) => new Date(NOW - ageMs).toISOString();

function repoDir(t: test.TestContext, { health, snapshotAge = 40 * MIN }: { health?: unknown; snapshotAge?: number } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "apm-age-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "acme-widgets");
  fs.mkdirSync(dir);
  const put = (name: string, doc: unknown) => fs.writeFileSync(path.join(dir, name), JSON.stringify(doc));
  put("snapshot.json", { v: 1, repo: "acme/widgets", at: at(snapshotAge), issues: [], prs: [] });
  put("dispatch-order.json", { v: 1, at: at(snapshotAge), ready: [1], backlog: [] });
  put("card-facts.json", { v: 1, at: at(snapshotAge), runs: [] });
  if (health !== undefined) put("engine.json", health);
  return base;
}
const live = (extra: Record<string, unknown> = {}) => ({ lastTick: at(10_000), intervalSeconds: 30, snapshotPolicy: { v: 1, mode: "webhook", reason: "idle", maxAgeSec: 3600 }, ...extra });
const readers = (base: string) => ({
  snapshot: repoSnapshot("acme/widgets", undefined, base, NOW) !== null,
  order: dispatchOrderOf("acme/widgets", base, NOW) !== null,
  facts: cardFactsOf(stateDirOf("acme/widgets", base) as string, NOW) !== null,
});

test("board readers: a 40-minute-old snapshot of an idle repository is used while the live engine's limit holds", (t) => {
  assert.deepEqual(readers(repoDir(t, { health: live() })), { snapshot: true, order: true, facts: true });
});

test("board readers: without the engine's record they keep the 15-minute limit", (t) => {
  assert.deepEqual(readers(repoDir(t)), { snapshot: false, order: false, facts: false }, "no engine.json");
  assert.deepEqual(readers(repoDir(t, { health: live({ snapshotPolicy: undefined }) })), { snapshot: false, order: false, facts: false }, "an older engine.json");
  assert.deepEqual(readers(repoDir(t, { health: "not an object" })), { snapshot: false, order: false, facts: false }, "an unreadable record");
  assert.deepEqual(readers(repoDir(t, { health: live(), snapshotAge: 10 * MIN })), { snapshot: true, order: true, facts: true }, "a young snapshot never needs it");
});

test("board readers: a stale engine, a past limit and a read-every-tick engine give the 15-minute limit", (t) => {
  assert.deepEqual(readers(repoDir(t, { health: live({ lastTick: at(20 * MIN) }) })), { snapshot: false, order: false, facts: false }, "stale heartbeat");
  assert.deepEqual(readers(repoDir(t, { health: live(), snapshotAge: 70 * MIN })), { snapshot: false, order: false, facts: false }, "older than the limit");
  assert.deepEqual(readers(repoDir(t, { health: live({ snapshotPolicy: { v: 1, mode: "no-webhook", reason: "active", maxAgeSec: 0 } }) })), { snapshot: false, order: false, facts: false });
});

test("board readers: the limit is the engine's own, so a 10-minute cap does not keep a 40-minute-old snapshot", (t) => {
  assert.deepEqual(readers(repoDir(t, { health: live({ snapshotPolicy: { v: 1, mode: "no-webhook", reason: "idle", maxAgeSec: 600 } }) })), { snapshot: false, order: false, facts: false });
});
