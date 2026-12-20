// The login state and the screen gate (client/login.ts), and the 30-minute list cache (client/refresh.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { boardGate, loginState } from "../client/login.ts";
import { LIST_GC_MS, LIST_STALE_MS } from "../client/refresh.ts";

test("loginState maps the query to pending, failed, signed-out and signed-in", () => {
  assert.equal(loginState({ data: undefined, isError: false }), "pending");
  assert.equal(loginState({ data: undefined, isError: true }), "failed");
  assert.equal(loginState({ data: { user: null }, isError: false }), "signed-out");
  assert.equal(loginState({ data: { user: "me" }, isError: false }), "signed-in");
  // A refetch that fails keeps the last answer.
  assert.equal(loginState({ data: { user: "me" }, isError: true }), "signed-in");
});

test("with repositories configured the board shows while the login is pending", () => {
  assert.equal(boardGate("ready", "pending", true), "board");
  assert.equal(boardGate("ready", "signed-out", true), "board");
  assert.equal(boardGate("ready", "signed-in", true), "board");
});

test("without repositories onboarding still waits for the login", () => {
  assert.equal(boardGate("ready", "pending", false), "loading");
  assert.equal(boardGate("ready", "signed-in", false), "onboarding");
  assert.equal(boardGate("ready", "signed-out", false), "onboarding");
});

test("a failed login read shows the failed view without repositories, and the board with them (AC-3)", () => {
  assert.equal(boardGate("ready", "failed", true), "board");
  assert.equal(boardGate("ready", "failed", false), "login-failed");
});

test("settings states come first", () => {
  assert.equal(boardGate("loading", "signed-in", true), "loading");
  assert.equal(boardGate("error", "failed", false), "settings-error");
  assert.equal(boardGate("invalid", "pending", true), "settings-error");
});

test("a list nobody observes keeps its last data for the 30-minute cache time, then drops it", async (t) => {
  assert.equal(LIST_GC_MS, 30 * 60_000);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const qc = new QueryClient();
  const key = ["apm", "issues"];
  await qc.fetchQuery({ queryKey: key, queryFn: () => ({ n: 1 }), staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS });
  t.mock.timers.tick(29 * 60_000);
  // The last data is there at once on reopen, and it is past the stale time, so observing it refetches.
  assert.deepEqual(qc.getQueryData(key), { n: 1 });
  assert.equal(qc.getQueryCache().find({ queryKey: key })?.isStaleByTime(LIST_STALE_MS), true);
  t.mock.timers.tick(2 * 60_000);
  assert.equal(qc.getQueryData(key), undefined);
  qc.clear();
});
