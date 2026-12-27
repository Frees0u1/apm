// Delta pushes (shared/feed-delta.ts): the diff and the patch, the server's sequencer with its full fallback, the
// client's receiver with its resubscribe, and the wire schemas. Pure data: no timer, socket or port.
import assert from "node:assert/strict";
import test from "node:test";
import type { ZodType } from "zod";
import { engineStatus, forYouFeed, inbox, runsFeed, runtimeFeed } from "../shared/contracts.ts";
import { applyPatch, createFeedReceiver, deltaSequencer, diffValue, isDelta } from "../shared/feed-delta.ts";
import { IN_FLIGHT_STAGES } from "../shared/for-you.mjs";
import { heartbeatEvent, isHeartbeat } from "../shared/heartbeat.ts";
import { engineStatusSchema, forYouFeedSchema, inboxSchema, runsFeedSchema, runtimeFeedSchema } from "../shared/panel.ts";

const repo = "acme/widgets";
const at = "2026-12-27T10:00:00Z";
const row = (run: string, over: Record<string, unknown> = {}) => ({ run, role: "implementer", state: "running", attempt: 1, times: { start: at }, ...over });
const decision = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: "stalled", question: `Question ${id}`, at, ref: null, maintainerOnly: false, ...over });
const ask = (run: string, request: string, over: Record<string, unknown> = {}) => ({ run, request, role: "implementer", ref: null, ...over });
const entry = (id: string, over: Record<string, unknown> = {}) => ({ id, kind: "pause", at, by: "alice", ...over });
const status = (over: Record<string, unknown> = {}) => ({ repo, at, host: null, error: null, panel: null, pauses: [], overrides: [], openDecisions: 0, counts: { runs: 0, waits: 0 }, ...over });
const inFlight = (pr: number, over: Record<string, unknown> = {}) => ({ pr, title: `PR ${pr}`, stage: IN_FLIGHT_STAGES[0], issues: [pr], ...over });
const forYou = (rows: unknown[], over: Record<string, unknown> = {}) => ({ repo, error: null, forYou: { needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 }, inFlight: rows, recentlyMerged: [] }, ...over });

// Five feeds, each with a run of events: an addition, an update, a removal, a reorder, and an error with its recovery.
const FEEDS: Array<[string, { event: ZodType }, ZodType, unknown[]]> = [
  ["apm.runs", runsFeed, runsFeedSchema, [
    { repo, runs: [row("r1"), row("r2")], runsTotal: 2 },
    { repo, runs: [row("r1"), row("r2"), row("r3")], runsTotal: 3 },
    { repo, runs: [row("r1", { state: "waiting", note: "quota" }), row("r2"), row("r3")], runsTotal: 3 },
    { repo, runs: [row("r3"), row("r1", { state: "waiting", note: "quota" })], runsTotal: 2 },
    { repo, runs: [row("r3"), row("r4"), row("r1", { state: "waiting", note: "quota" })] },
    { repo, runs: [row("r3"), row("r4")], error: "read failed" },
    { repo, runs: [row("r3"), row("r4")] },
  ]],
  ["apm.inbox", inbox, inboxSchema, [
    { repo, decisions: [decision("d1")], permissions: [ask("r1", "q1"), ask("r1", "q2")] },
    { repo, decisions: [decision("d1"), decision("d2")], permissions: [ask("r1", "q1"), ask("r1", "q2")] },
    { repo, decisions: [decision("d2", { question: "Changed" })], permissions: [ask("r1", "q2", { subject: "git push" })] },
    { repo, decisions: [decision("d2", { question: "Changed" })], permissions: [ask("r1", "q2", { subject: "git push" }), ask("r2", "q1")], error: "x" },
    { repo, decisions: [], permissions: [] },
  ]],
  ["apm.engine.status", engineStatus, engineStatusSchema, [
    status({ pauses: [entry("p1")] }),
    status({ pauses: [entry("p1"), entry("p2", { provider: "claude" })], openDecisions: 1 }),
    status({ pauses: [entry("p2", { provider: "claude" })], overrides: [entry("o1", { kind: "override" })], counts: { runs: 3, waits: 1 } }),
    status({ error: "panel failed" }),
    status(),
  ]],
  ["apm.runtime", runtimeFeed, runtimeFeedSchema, [
    { repo, entries: [entry("e1"), entry("e2")] },
    { repo, entries: [entry("e2"), entry("e1", { reason: "later" })] },
    { repo, entries: [entry("e2")], error: "boom" },
    { repo, entries: [entry("e2")] },
  ]],
  ["apm.for-you", forYouFeed, forYouFeedSchema, [
    forYou([inFlight(1), inFlight(2)]),
    forYou([inFlight(1), inFlight(2), inFlight(3)]),
    forYou([inFlight(2, { title: "Renamed" }), inFlight(3)]),
    forYou([inFlight(3), inFlight(2, { title: "Renamed" })]),
    forYou([inFlight(3)], { error: "list failed" }),
    forYou([inFlight(3)]),
  ]],
];

// The wire as the client sees it: each pushed event goes through the contract's event schema, then the receiver.
function run(contract: { event: ZodType }, schema: ZodType, events: unknown[]) {
  const sequencer = deltaSequencer(schema);
  const receiver = createFeedReceiver<{ repo: string }>((x) => { const r = schema.safeParse(x); return r.success ? (r.data as { repo: string }) : null; });
  const wire: unknown[] = [];
  for (const event of events) {
    const pushed = contract.event.parse(sequencer(event));
    wire.push(pushed);
    const got = receiver.receive(repo, pushed);
    assert.ok("event" in got, "a delta of the sequencer always fits its receiver");
    assert.deepEqual(schema.parse(got.event), schema.parse(event), "the rebuilt state equals the state of a full push");
  }
  return wire;
}

for (const [name, contract, schema, events] of FEEDS) {
  test(`${name}: full plus deltas rebuild the same state as full pushes (add, update, remove, reorder, error, recovery)`, () => {
    const wire = run(contract, schema, events);
    assert.equal(isDelta(wire[0]), false, "the first event is full");
    assert.equal((wire[0] as { seq: number }).seq, 1);
    assert.ok(wire.slice(1).some(isDelta), "a later event is a delta");
    assert.ok(wire.slice(1).every((w) => isDelta(w) || typeof (w as { seq?: number }).seq === "number"), "every wire event has its seq");
  });
}

test("diff: items of a list are matched by their key, so an unchanged item is not sent", () => {
  const prev = { runs: [row("r1"), row("r2"), row("r3")] };
  const next = { runs: [row("r1"), row("r2", { state: "done" }), row("r3")] };
  const patch = diffValue(prev, next);
  assert.deepEqual(JSON.parse(JSON.stringify(patch)), { o: { runs: { i: { r2: { o: { state: { v: "done" } } } }, k: "run" } } });
  assert.deepEqual(applyPatch(prev, patch!), next);
  assert.equal(diffValue(prev, structuredClone(prev)), null);
});

test("diff: a list whose keys repeat or are missing is replaced, so the patch stays exact", () => {
  const prev = { items: [{ id: "a", n: 1 }, { id: "a", n: 2 }] };
  const next = { items: [{ id: "a", n: 1 }, { id: "a", n: 3 }] };
  const patch = diffValue(prev, next)!;
  assert.deepEqual(patch, { o: { items: { v: next.items } } });
  assert.deepEqual(applyPatch(prev, patch), next);
  assert.deepEqual(applyPatch({ items: [1, 2] }, diffValue({ items: [1, 2] }, { items: [1, 2, 3] })!), { items: [1, 2, 3] });
});

test("diff: a removed key, a key that is undefined and a __proto__ key are exact", () => {
  assert.deepEqual(applyPatch({ a: 1, b: 2 }, diffValue({ a: 1, b: 2 }, { a: 1 })!), { a: 1 });
  assert.equal(diffValue({ a: 1, b: undefined }, { a: 1 }), null);
  const hostile = JSON.parse('{"__proto__":{"x":1},"a":1}');
  const patch = diffValue(hostile, JSON.parse('{"__proto__":{"x":2},"a":1}'))!;
  const out = applyPatch(hostile, patch) as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(out), Object.prototype, "the prototype is not touched");
  assert.deepEqual(Object.getOwnPropertyDescriptor(out, "__proto__")?.value, { x: 2 });
});

test("diff: keys named like members of Object.prototype are own keys only (added, changed, removed) (#2256)", () => {
  for (const name of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
    const cases: Array<[string, unknown, unknown]> = [
      ["removed", { a: { [name]: 1, x: 1 } }, { a: { x: 2 } }],
      ["added", { a: { x: 1 } }, { a: { [name]: 1, x: 2 } }],
      ["changed", { a: { [name]: 1 } }, { a: { [name]: 2 } }],
      ["added as an object", { a: { x: 1 } }, { a: { [name]: { y: 1 } } }],
      ["removed from the root", { [name]: 1, a: 1 }, { a: 1 }],
    ];
    for (const [what, prev, next] of cases) {
      const patch = diffValue(prev, next);
      assert.ok(patch, `${name} ${what}: the change is seen`);
      assert.deepEqual(applyPatch(prev, patch), next, `${name} ${what}`);
      assert.deepEqual(applyPatch(JSON.parse(JSON.stringify(prev)), JSON.parse(JSON.stringify(patch))), next, `${name} ${what} over the wire`);
    }
  }
  // A patch for a key the base does not have as its own never reads the inherited member: it does not fit.
  assert.throws(() => applyPatch({}, { o: { toString: { o: { x: { v: 1 } } } } }), /not an object/);
  assert.equal(diffValue({ a: 1 }, { a: 1 }), null);
});

test("sequencer: the first event is full with seq 1; a delta names the seq it is made from", () => {
  const next = deltaSequencer(runsFeedSchema);
  const big = { repo, runs: Array.from({ length: 20 }, (_, i) => row(`r${i}`)) };
  const first = next(big) as { seq: number };
  assert.equal(first.seq, 1);
  const second = next({ repo, runs: [...big.runs.slice(0, 19), row("r19", { state: "done" })] });
  assert.ok(isDelta(second));
  assert.deepEqual({ seq: second.__delta.seq, baseSeq: second.__delta.baseSeq, repo: second.repo }, { seq: 2, baseSeq: 1, repo });
});

test("sequencer: a delta that is not smaller than the full event is sent as the full event with the next seq", () => {
  const next = deltaSequencer(runsFeedSchema);
  next({ repo, error: "a" });
  const second = next({ repo, error: "b" }) as { seq: number; error: string };
  assert.equal(isDelta(second), false, "a one-field event is smaller as a full event");
  assert.deepEqual({ seq: second.seq, error: second.error }, { seq: 2, error: "b" });
  // The next delta is made from that full event.
  const bigRows = Array.from({ length: 20 }, (_, i) => row(`r${i}`));
  next({ repo, runs: bigRows });
  const delta = next({ repo, runs: [...bigRows.slice(1)] });
  assert.ok(isDelta(delta));
  assert.equal(delta.__delta.baseSeq, 3);
});

test("sequencer: without delta an event goes out as it is, with no seq", () => {
  const next = deltaSequencer(null);
  const event = { repo, runs: [row("r1")] };
  assert.equal(next(event), event);
  assert.equal(next({ repo, runs: [row("r2")] }) && "seq" in (next(event) as object), false);
});

test("sequencer: the delta is made from the parsed event, so a key the schema does not declare never reaches the client's baseline (reviewer 1)", () => {
  const withX = (n: number) => ({ repo, runs: Array.from({ length: 12 }, (_, i) => row(`r${i}`, i === 0 ? { x: { n } } : i === 1 ? { attempt: n } : {})) });
  const events = [withX(1), withX(2), withX(3)];
  const wire = run(runsFeed, runsFeedSchema, events);
  assert.ok(wire.slice(1).every(isDelta), "the later events are deltas that fit the client's baseline");
  assert.equal(JSON.stringify(wire.slice(1)).includes('"x"'), false, "the undeclared key is in no patch");
});

test("receiver: a delta with no baseline, a wrong baseSeq or a patch that does not fit asks to resubscribe and shows nothing new", () => {
  const parse = (x: unknown) => runsFeedSchema.parse(x);
  const delta = (seq: number, baseSeq: number, ops: unknown) => ({ repo, __delta: { seq, baseSeq, ops } });
  const rx = createFeedReceiver(parse);
  assert.deepEqual(rx.receive(repo, delta(2, 1, { o: { runsTotal: { v: 1 } } })), { resubscribe: true }, "no baseline");
  const full = rx.receive(repo, { repo, runs: [row("r1")], seq: 5 });
  assert.ok("event" in full);
  assert.deepEqual(rx.receive(repo, delta(7, 6, { o: { runsTotal: { v: 1 } } })), { resubscribe: true }, "baseSeq is not the seq of the baseline");
  assert.deepEqual(rx.receive(repo, delta(6, 5, { o: { runsTotal: { v: 1 } } })), { resubscribe: true }, "the baseline is dropped after a resubscribe request");
  rx.receive(repo, { repo, runs: [row("r1")], seq: 1 });
  assert.deepEqual(rx.receive(repo, delta(2, 1, { i: { zz: { o: { state: { v: "x" } } } }, k: "run" })), { resubscribe: true }, "a patch for a missing list");
  rx.receive(repo, { repo, runs: [row("r1")], seq: 1 });
  assert.deepEqual(rx.receive(repo, delta(2, 1, { o: { runs: { i: { zz: { o: { state: { v: "x" } } } }, k: "run" } } })), { resubscribe: true }, "a patch for an item that is not there");
  rx.receive(repo, { repo, runs: [row("r1")], seq: 1 });
  assert.deepEqual(rx.receive(repo, delta(2, 1, { o: { runs: { v: "not a list" } } })), { resubscribe: true }, "a state the schema refuses");
  rx.receive("other/repo", { repo: "other/repo", runs: [], seq: 1 });
  assert.deepEqual(rx.receive(repo, delta(2, 1, { o: {} })), { resubscribe: true }, "the baseline of another repository is no base");
});

test("receiver: full events from an old server (no seq) replace the state with no error; a delta after them cannot apply", () => {
  const rx = createFeedReceiver((x) => runsFeedSchema.parse(x));
  const a = rx.receive(repo, { repo, runs: [row("r1")] });
  const b = rx.receive(repo, { repo, runs: [row("r1"), row("r2")] });
  assert.ok("event" in a && "event" in b);
  assert.equal((b as { event: { runs: unknown[] } }).event.runs.length, 2);
  assert.equal("seq" in (b as { event: object }).event, false);
  assert.deepEqual(rx.receive(repo, { repo, __delta: { seq: 2, baseSeq: 1, ops: { o: {} } } }), { resubscribe: true });
});

test("wire: a delta envelope never parses as a full event, and a heartbeat stays a heartbeat", () => {
  const envelope = { repo, __delta: { seq: 2, baseSeq: 1, ops: { o: {} } } };
  for (const contract of [engineStatus, inbox, runsFeed, runtimeFeed, forYouFeed]) {
    const parsed = contract.event.parse(envelope);
    assert.equal(isDelta(parsed), true, `${contract.name}: the envelope stays an envelope`);
    assert.equal(contract.event.safeParse({ repo, __delta: { seq: 2 } }).success, false, `${contract.name}: a broken envelope is not a full event`);
    assert.ok(isHeartbeat(contract.event.parse(heartbeatEvent())));
    assert.equal(contract.input.parse({ repo, compact: true, delta: true }).delta, true);
    assert.equal("delta" in contract.input.parse({ repo }), false);
  }
});
