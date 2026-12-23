// The requests this device started and the statuses it saw (client/request-seen.ts): pure, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRequestSeen } from "../client/request-seen.ts";

const row = (id: string, status: string) => ({ id, status });

test("our request toasts its transitions once; a request we did not start toasts nothing", () => {
  const t = createRequestSeen();
  t.begin("a", "drafting");
  assert.deepEqual(t.observe([row("a", "drafting"), row("x", "preview")]), []);
  assert.deepEqual(t.observe([row("a", "preview"), row("x", "preview")]), [{ id: "a", to: "preview" }]);
  assert.deepEqual(t.observe([row("a", "preview"), row("x", "filed")]), []);
  t.begin("a", "filing");
  assert.deepEqual(t.observe([row("a", "filed")]), [{ id: "a", to: "filed" }]);
  assert.deepEqual(t.observe([row("a", "filed")]), []);
});

test("ids that left the feed are forgotten", () => {
  const t = createRequestSeen();
  t.begin("a", "drafting");
  t.observe([row("a", "preview"), row("b", "filed")]);
  assert.deepEqual(t.size(), { mine: 1, seen: 2 });
  t.observe([row("b", "filed")]);
  assert.deepEqual(t.size(), { mine: 0, seen: 1 });
  t.observe([]);
  assert.deepEqual(t.size(), { mine: 0, seen: 0 });
});

test("a request still drafting or filing is kept while the server has not listed it", () => {
  const t = createRequestSeen();
  t.begin("a", "drafting");
  t.begin("b", "filing");
  t.observe([]);
  assert.deepEqual(t.size(), { mine: 2, seen: 2 });
  assert.deepEqual(t.observe([row("a", "preview")]), [{ id: "a", to: "preview" }]);
});

test("a refused call puts the old state back and leaves nothing in flight", () => {
  const t = createRequestSeen();
  const undo = t.begin("a", "drafting");
  undo();
  assert.deepEqual(t.size(), { mine: 0, seen: 0 });
  t.observe([row("b", "preview")]);
  const undoConfirm = t.begin("b", "filing");
  undoConfirm();
  assert.deepEqual(t.observe([row("b", "preview")]), []); // not mistaken for a new transition
  assert.deepEqual(t.size(), { mine: 0, seen: 1 });
});

test("a refusal after the feed reported a newer status keeps that status, so its toast does not repeat", () => {
  const t = createRequestSeen();
  t.begin("a", "drafting");
  t.observe([row("a", "preview")]);
  const undo = t.begin("a", "filing");
  assert.deepEqual(t.observe([row("a", "failed")]), [{ id: "a", to: "failed" }]);
  undo(); // confirm rejects after the feed already said failed
  assert.deepEqual(t.observe([row("a", "failed")]), []);
  // Retry that rejects after the feed showed filed
  const retry = t.begin("a", "filing");
  assert.deepEqual(t.observe([row("a", "filed")]), [{ id: "a", to: "filed" }]);
  retry();
  assert.deepEqual(t.observe([row("a", "filed")]), []);
});

test("Requests.tsx delegates to the helper and keeps no collections of its own", () => {
  const src = readFileSync(new URL("../client/Requests.tsx", import.meta.url), "utf8");
  assert.match(src, /createRequestSeen/);
  assert.doesNotMatch(src, /const (mine|seen) = useRef/);
});
