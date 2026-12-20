import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deliveryFrom } from "../workflow/lib/delivery-stats.mjs";
import { createRun, listRuns, newRun, updateRun } from "../workflow/lib/engine/runs.mjs";
import { updateActivity } from "../workflow/lib/engine/state/activity.mjs";
import { deliverySource, filesState } from "../workflow/lib/engine/state/files.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";

const MIN = 60_000;
const since = Date.parse("2026-12-10T10:00:00Z");
const time = (m) => since + m * MIN;
const iso = (m) => new Date(time(m)).toISOString();
const merge = (pr, m) => JSON.stringify({ at: iso(m), kind: "merged", pr });
const day = "events/2026-12-10.jsonl";

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-delivery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tree(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
    const file = path.join(dir, name);
    return [name, fs.statSync(file).isDirectory() ? null : fs.readFileSync(file)];
  });
}

const delivery = (source) => deliveryFrom(source.runs(), source.merged, since, time(60));

test("delivery uses sorted projection facts and falls back after a run changes", (t) => {
  const dir = temp(t);
  const state = filesState(dir);
  const add = (fields, admitted) => createRun(state, newRun(fields, time(admitted)), time(admitted));
  add({ run: "z-first-admitted", role: "implementer", pr: 10, profile: "first" }, -20);
  add({ run: "a-later-admitted", role: "implementer", pr: 10, profile: "later" }, -10);
  add({ run: "review", role: "reviewer", pr: 10 }, -8);
  add({ run: "second", role: "implementer", pr: 11, profile: "second" }, 5);
  updateRun(state, "review", { result: { status: "reviewed", findings: [{ file: "a" }, { file: "b" }] } }, time(8));
  updateRun(state, "a-later-admitted", { times: { started: iso(-5) } }, time(9));
  const continued = () => updateRun(state, "z-first-admitted", { times: { started: iso(-5) } }, time(10));
  fs.writeFileSync(path.join(dir, "runs", "2026-12-10", "old.json"), JSON.stringify({ v: 1, run: "old" }));
  fs.appendFileSync(path.join(dir, day), [-61, -60, 0, 25, 60].map((m) => merge(m === 25 ? 11 : 10, m)).join("\n") + "\n");

  const expected = () => deliveryFrom(listRuns(state), (bound) => readEvents(dir, { kind: "merged", since: bound }), since, time(60));
  assert.equal(updateActivity(dir), "published");
  const before = tree(dir);
  assert.equal(deliverySource(dir).projection, true);
  assert.deepEqual(delivery(deliverySource(dir)), expected());
  assert.deepEqual(tree(dir), before);

  continued();
  const stale = tree(dir);
  const fallback = deliverySource(dir);
  assert.equal(fallback.projection, false);
  assert.equal(fallback.runs().some(({ run }) => run === "old"), false);
  assert.deepEqual(fallback.runs(), listRuns(state));
  assert.deepEqual(delivery(fallback), expected());
  assert.deepEqual(tree(dir), stale);

  assert.equal(updateActivity(dir), "published");
  const projected = deliverySource(dir);
  assert.equal(projected.projection, true);
  const result = delivery(projected);
  assert.deepEqual(result, expected());
  assert.equal(result.merged, 2);
  assert.equal(result.previous.merged, 1);
  assert.equal(result.previous.cycleMedianMs, 0);
  assert.equal(result.cycleMedianMs, 12.5 * MIN);
  assert.equal(result.findingsPerPr, 1);
  assert.equal(result.byAgent.find(({ agent }) => agent === "first").medianMs, 5 * MIN);
});

test("delivery preserves archive and legacy occurrences and leaves the source tree unchanged", (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, "events"));
  fs.mkdirSync(path.join(dir, "events-migrated"));
  const repeated = merge(1, 0);
  const dayOnly = merge(2, 0);
  fs.writeFileSync(path.join(dir, day), [repeated, dayOnly, dayOnly, merge(3, 60), ""].join("\n"));
  fs.writeFileSync(path.join(dir, "events.1.jsonl"), [repeated, merge(4, -60), repeated, ""].join("\n"));
  fs.writeFileSync(path.join(dir, "events.jsonl"), merge(5, 0) + "\n");
  fs.writeFileSync(path.join(dir, "events-migrated", "events.jsonl"), [merge(6, -61), merge(7, 0), ""].join("\n"));
  const before = tree(dir);
  const copy = temp(t);
  fs.cpSync(dir, copy, { recursive: true });
  const migrated = (bound) => readEvents(copy, { since: bound, kind: "merged" });
  const source = deliverySource(dir);
  const events = source.merged(iso(-60));
  assert.deepEqual(events.map(({ pr }) => pr), [4, 1, 2, 2, 7, 1, 5, 3]);
  assert.deepEqual(events, migrated(iso(-60)));
  assert.deepEqual(delivery(source), deliveryFrom([], migrated, since, time(60)));
  assert.equal(delivery(source).merged, 6);
  assert.equal(delivery(source).previous.merged, 1);
  assert.deepEqual(tree(dir), before);
});

test("an unbounded event read skips legacy events outside four-digit years like migration", (t) => {
  const dir = temp(t);
  const kind = "permission";
  const events = ["-000001-01-01T00:00:00Z", "0000-01-01T00:00:00Z", "9999-12-31T00:00:00Z", "+010000-01-01T00:00:00Z"]
    .map((at) => ({ at, kind }));
  fs.writeFileSync(path.join(dir, "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  const before = tree(dir);
  const copy = temp(t);
  fs.cpSync(dir, copy, { recursive: true });
  const migrated = readEvents(copy, { kind });
  assert.deepEqual(migrated, events.slice(1, 3));
  assert.deepEqual(deliverySource(dir).events({ kinds: new Set([kind]) }), migrated);
  assert.deepEqual(tree(dir), before);
});

for (const newline of ["", "\n"]) {
  test(`delivery matches migration after a torn tail ${newline ? "with" : "without"} a newline`, (t) => {
    const dir = temp(t);
    fs.mkdirSync(path.join(dir, "events"));
    fs.writeFileSync(path.join(dir, day), '{"at":' + newline);
    fs.writeFileSync(path.join(dir, "events.jsonl"), [merge(1, 5), merge(2, 6), ""].join("\n"));
    const before = tree(dir);
    const copy = temp(t);
    fs.cpSync(dir, copy, { recursive: true });
    const events = deliverySource(dir).merged(iso(0));
    assert.deepEqual(events, readEvents(copy, { since: iso(0), kind: "merged" }));
    assert.deepEqual(events.map(({ pr }) => pr), newline ? [1, 2] : [2]);
    assert.deepEqual(tree(dir), before);
  });
}

test("delivery retries when a day file grows during the read", (t) => {
  const dir = temp(t);
  fs.mkdirSync(path.join(dir, "events"));
  const file = path.join(dir, day);
  fs.writeFileSync(file, merge(1, 0) + "\n");
  const read = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, "readFileSync", (name, ...args) => {
    const bytes = read(name, ...args);
    if (name === file && ++reads === 1) fs.appendFileSync(file, merge(2, 1) + "\n");
    return bytes;
  });
  assert.deepEqual(deliverySource(dir).merged(iso(0)).map(({ pr }) => pr), [1, 2]);
  assert.equal(reads, 2);
});
