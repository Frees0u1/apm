// What the user answered with a button is laid over the engine snapshot until the snapshot shows it (client/answered.ts):
// pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { APPLIED_TTL_MS } from "../client/applied.ts";
import { createAnswered } from "../client/answered.ts";
import { reviewBadge } from "../client/format.ts";
import type { RuntimeEntry } from "../shared/panel.ts";

const T = 1_000_000;
const inbox = (decisions: string[], asks: [string, string][] = []) =>
  ({ repo: "o/r", decisions: decisions.map((id) => ({ id })), permissions: asks.map(([run, request]) => ({ run, request })), noVerdict: [], mergeQueue: null, error: null }) as never as Parameters<ReturnType<typeof createAnswered>["overlayInbox"]>[1] & { decisions: { id: string }[]; permissions: { run: string; request: string }[] };
const ids = (i: { decisions: { id: string }[] }) => i.decisions.map((d) => d.id);
const entry = (id: string, until: string | null = null): RuntimeEntry => ({ id, kind: "pause", at: "", by: "me", until }) as RuntimeEntry;

test("a decision answer hides the card at once, lowers the badge, and a snapshot that still lists it keeps it hidden", () => {
  const a = createAnswered();
  const live = inbox(["d1", "d2"]);
  assert.equal(reviewBadge([live as never]), 2);
  a.answer("o/r", "d:d1", T);
  const shown = a.overlayInbox("o/r", live, T + 10);
  assert.deepEqual(ids(shown), ["d2"]);
  assert.equal(reviewBadge([shown as never]), 1);
  a.settleInbox("o/r", live, T + 20); // an older snapshot still lists d1: not settled
  assert.deepEqual(ids(a.overlayInbox("o/r", live, T + 30)), ["d2"]);
});

test("permission and question answers hide by run and request; the record settles when the engine drops the card", () => {
  const a = createAnswered();
  const live = inbox([], [["r1", "q1"], ["r1", "q2"]]);
  a.answer("o/r", "p:r1:q1", T);
  assert.deepEqual(a.overlayInbox("o/r", live, T + 1).permissions.map((p) => p.request), ["q2"]);
  a.settleInbox("o/r", inbox([], [["r1", "q2"]]), T + 2);
  // settled: if the same item ever returns, it shows again
  assert.deepEqual(a.overlayInbox("o/r", live, T + 3).permissions.map((p) => p.request), ["q1", "q2"]);
});

test("a refused answer brings the card back", () => {
  const a = createAnswered();
  const live = inbox(["d1"]);
  const id = a.answer("o/r", "d:d1", T);
  assert.deepEqual(ids(a.overlayInbox("o/r", live, T + 1)), []);
  a.drop(id);
  assert.deepEqual(ids(a.overlayInbox("o/r", live, T + 2)), ["d1"]);
});

test("a record expires after the data can lag", () => {
  const a = createAnswered();
  a.answer("o/r", "d:d1", T);
  assert.deepEqual(ids(a.overlayInbox("o/r", inbox(["d1"]), T + APPLIED_TTL_MS - 1)), []);
  assert.deepEqual(ids(a.overlayInbox("o/r", inbox(["d1"]), T + APPLIED_TTL_MS)), ["d1"]);
});

test("records of two repositories stay apart", () => {
  const a = createAnswered();
  a.answer("o/one", "d:d1", T);
  assert.deepEqual(ids(a.overlayInbox("o/two", inbox(["d1"]), T + 1)), ["d1"]);
  a.settleInbox("o/two", inbox([]), T + 2); // the other repository's snapshot does not settle it
  assert.deepEqual(ids(a.overlayInbox("o/one", inbox(["d1"]), T + 3)), []);
});

test("subscribers hear every change, and a drop of an unknown id changes nothing", () => {
  const a = createAnswered();
  let n = 0;
  a.subscribe(() => n++);
  const id = a.answer("o/r", "d:d1", T);
  a.drop(id);
  a.drop(id);
  a.drop(undefined);
  assert.equal(n, 2);
});

test("provider pause shows at once, settles when the server agrees, and a refusal shows the old state", () => {
  const a = createAnswered();
  const block = { name: "claude", pause: null as RuntimeEntry | null };
  const id = a.pause("o/r", "claude", true, T);
  assert.equal(a.overlayProvider("o/r", block, T + 1).pause?.kind, "pause");
  a.settlePauses("o/r", [{ name: "claude", paused: false }], T + 2); // server still behind
  assert.ok(a.overlayProvider("o/r", block, T + 3).pause);
  a.drop(id);
  assert.equal(a.overlayProvider("o/r", block, T + 4).pause, null);
  a.pause("o/r", "claude", true, T + 5);
  a.settlePauses("o/r", [{ name: "claude", paused: true }], T + 6);
  assert.equal(a.paused("o/r", "claude", false, T + 7), false); // settled: the server state is shown again
});

test("resume shows the provider as running at once", () => {
  const a = createAnswered();
  a.pause("o/r", "claude", false, T);
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: entry("p1") }, T + 1).pause, null);
});

test("runtime release hides the entry and +1 h moves its expiry, both until the server agrees; a refusal restores them", () => {
  const a = createAnswered();
  const list = [entry("a", "2026-01-01T00:00:00.000Z"), entry("b", "2026-01-01T00:00:00.000Z")];
  const rel = a.release("o/r", "a", T);
  const ext = a.extend("o/r", "b", "2026-01-01T01:00:00.000Z", T);
  const shown = a.overlayRuntime("o/r", list, T + 1);
  assert.deepEqual(shown.map((e) => [e.id, e.until]), [["b", "2026-01-01T01:00:00.000Z"]]);
  a.settleRuntime("o/r", list, T + 2); // still behind
  assert.equal(a.overlayRuntime("o/r", list, T + 3).length, 1);
  a.drop(rel);
  a.drop(ext);
  assert.deepEqual(a.overlayRuntime("o/r", list, T + 4), list);
  a.release("o/r", "a", T + 5);
  a.settleRuntime("o/r", [list[1]], T + 6); // the engine dropped it
  assert.equal(a.overlayRuntime("o/r", list, T + 7).length, 2);
});
