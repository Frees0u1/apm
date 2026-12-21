// The login state and the screen gate (client/login.ts), and the 30-minute list cache (client/refresh.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { boardGate, listHeld, loginHeld, loginState } from "../client/login.ts";
import { canRetryAct } from "../client/format.ts";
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

test("loginHeld: a failed refetch that kept the earlier user, an error in the answer and a signed-out answer all hold the list (AC-3)", () => {
  assert.equal(loginHeld({ data: { user: "me", error: null }, isError: false }), false);
  assert.equal(loginHeld({ data: undefined, isError: false }), false); // pending: the list read decides
  assert.equal(loginHeld({ data: undefined, isError: true }), true);
  assert.equal(loginHeld({ data: { user: "me", error: null }, isError: true }), true);
  assert.equal(loginHeld({ data: { user: "me", error: "gh failed" }, isError: false }), true);
  assert.equal(loginHeld({ data: { user: null, error: null }, isError: false }), true);
});

test("listHeld: the list stays held from a press of Retry until the retried list answers, also after the login recovered (AC-3)", () => {
  assert.equal(listHeld({ listError: false, loginHeld: false, retrying: false }), false);
  assert.equal(listHeld({ listError: true, loginHeld: false, retrying: false }), true);
  assert.equal(listHeld({ listError: false, loginHeld: true, retrying: false }), true);
  // Retry pressed, the login came back first, the list read is still pending.
  assert.equal(listHeld({ listError: false, loginHeld: false, retrying: true }), true);
});

test("canRetryAct: a failed review action offers Retry only for a current head and a PR still in the full list", () => {
  assert.equal(canRetryAct(false, true), true);
  assert.equal(canRetryAct(true, true), false);
  assert.equal(canRetryAct(false, false), false);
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
