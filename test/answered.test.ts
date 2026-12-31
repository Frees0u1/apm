// What the user answered with a button is laid over the engine snapshot until the snapshot shows it (client/answered.ts):
// pure, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { APPLIED_TTL_MS } from "../client/applied.ts";
import { createAnswered, SETTLED_GRACE_MS } from "../client/answered.ts";
import { keptRead, keptWrite } from "../client/kept.ts";
import { classifyForYou } from "../shared/for-you.mjs";
import { inboxItems, type ForYou, type RuntimeEntry } from "../shared/panel.ts";

const T = 1_000_000;
const inbox = (decisions: string[], asks: [string, string][] = []) =>
  ({ repo: "o/r", decisions: decisions.map((id) => ({ id })), permissions: asks.map(([run, request]) => ({ run, request })), noVerdict: [], mergeQueue: null, error: null }) as never as Parameters<ReturnType<typeof createAnswered>["overlayInbox"]>[1] & { decisions: { id: string }[]; permissions: { run: string; request: string }[] };
const ids = (i: { decisions: { id: string }[] }) => i.decisions.map((d) => d.id);
const entry = (id: string, until: string | null = null): RuntimeEntry => ({ id, kind: "pause", at: "", by: "me", until }) as RuntimeEntry;
const untilOf = (a: ReturnType<typeof createAnswered>, list: RuntimeEntry[], now: number) => a.overlayRuntime("o/r", list, now).map((e) => [e.id, e.until]);

test("a decision answer hides the card at once, and a snapshot that still lists it keeps it hidden", () => {
  const a = createAnswered();
  const live = inbox(["d1", "d2"]);
  assert.equal(inboxItems(live).length, 2);
  a.answer("o/r", "d:d1", T);
  const shown = a.overlayInbox("o/r", live, T + 10);
  assert.deepEqual(ids(shown), ["d2"]);
  assert.equal(inboxItems(shown).length, 1);
  a.settleInbox("o/r", live, T + 20); // a snapshot that still lists d1 settles nothing
  assert.deepEqual(ids(a.overlayInbox("o/r", live, T + 30)), ["d2"]);
});

// The server's Needs you model (shared/for-you.mjs) of two decisions (one ask: a question; one engine decision: a
// run), one permission (an approval) and one PR to review.
const needsYouOf = (): ForYou["needsYou"] => classifyForYou({
  decisions: [
    { id: "d1", kind: "ask", question: "q", at: "2026-12-12T00:00:02Z" },
    { id: "d2", kind: "stalled", question: "q", at: "2026-12-12T00:00:01Z" },
  ],
  permissions: [{ run: "r1", request: "q1", at: "2026-12-12T00:00:00Z" }],
  prs: [{ repo: "o/r", pr: 7, title: "t", headSha: "aaa", isDraft: false, states: ["PendingReview"], managed: true, checks: "pass", verdict: "pass", issues: [] }],
} as never).needsYou as ForYou["needsYou"];

test("overlayNeedsYou: an answered card leaves the model, and the counts and the total go down by its server category", () => {
  const a = createAnswered();
  const model = needsYouOf();
  assert.deepEqual(model.items.map((i) => [i.key, i.category]), [["d:d1", "question"], ["p:r1:q1", "approval"], ["d:d2", "run"], ["pr:7", "pr"]]);
  assert.equal(a.overlayNeedsYou("o/r", model, T), model, "no pending answer: the same model");
  a.answer("o/r", "d:d1", T);
  a.answer("o/r", "p:r1:q1", T);
  const shown = a.overlayNeedsYou("o/r", model, T + 1);
  assert.deepEqual(shown.items.map((i) => i.key), ["d:d2", "pr:7"]);
  assert.deepEqual(shown.counts, { question: 0, approval: 0, run: 1, pr: 1, followUp: 0 });
  assert.equal(shown.total, 2);
  // Another repository's answers and an expired record change nothing.
  assert.equal(a.overlayNeedsYou("o/other", model, T + 1), model);
  assert.equal(a.overlayNeedsYou("o/r", model, T + APPLIED_TTL_MS).total, 4);
});

test("overlayNeedsYou: the inbox snapshot settles the answer for the model too, and a refusal brings the card back", () => {
  const a = createAnswered();
  const model = needsYouOf();
  const id = a.answer("o/r", "d:d2", T);
  assert.equal(a.overlayNeedsYou("o/r", model, T + 1).counts.run, 0);
  a.drop(id);
  assert.equal(a.overlayNeedsYou("o/r", model, T + 2).counts.run, 1);
  a.answer("o/r", "d:d2", T + 3);
  a.settleInbox("o/r", inbox(["d1"]), T + 4); // the engine dropped d2
  assert.deepEqual(a.overlayNeedsYou("o/r", model, T + 5).items.map((i) => i.key), ["d:d1", "p:r1:q1", "pr:7"], "a late model that still lists d2 keeps it hidden");
});

test("permission and question answers hide by run and request", () => {
  const a = createAnswered();
  const live = inbox([], [["r1", "q1"], ["r1", "q2"]]);
  a.answer("o/r", "p:r1:q1", T);
  assert.deepEqual(a.overlayInbox("o/r", live, T + 1).permissions.map((p) => p.request), ["q2"]);
});

test("a settled answer keeps hiding the card for a grace period, so a late older snapshot cannot bring it back", () => {
  const a = createAnswered();
  const old = inbox(["d1"]);
  a.answer("o/r", "d:d1", T);
  a.settleInbox("o/r", inbox([]), T + 10); // the fresh read: the engine dropped d1
  assert.deepEqual(ids(a.overlayInbox("o/r", old, T + 20)), []); // the slower older read arrives after it
  assert.deepEqual(ids(a.overlayInbox("o/r", old, T + 10 + SETTLED_GRACE_MS - 1)), []);
  assert.deepEqual(ids(a.overlayInbox("o/r", old, T + 10 + SETTLED_GRACE_MS)), ["d1"]); // after the grace the data is the engine's
});

test("a failed read (empty lists plus an error) settles nothing, so the next good read cannot flash a card back", () => {
  const a = createAnswered();
  a.answer("o/r", "d:d1", T);
  a.release("o/r", "x", T);
  a.settleInbox("o/r", { ...inbox([]), error: "gh failed" }, T + 1);
  a.settleRuntime("o/r", [], "gh failed", T + 1);
  assert.deepEqual(ids(a.overlayInbox("o/r", inbox(["d1"]), T + 2)), []);
  assert.deepEqual(a.overlayRuntime("o/r", [entry("x")], T + 2), []);
});

test("a refused answer brings the card back", () => {
  const a = createAnswered();
  const live = inbox(["d1"]);
  const id = a.answer("o/r", "d:d1", T);
  assert.deepEqual(ids(a.overlayInbox("o/r", live, T + 1)), []);
  a.drop(id);
  assert.deepEqual(ids(a.overlayInbox("o/r", live, T + 2)), ["d1"]);
});

test("the refusal message is kept in the store, keyed by repository and card, until the card is answered again", () => {
  const a = createAnswered();
  a.fail("o/r", "d:d1", "already answered");
  assert.equal(a.failure("O/R", "d:d1"), "already answered");
  assert.equal(a.failure("o/other", "d:d1"), undefined);
  a.answer("o/r", "d:d1", T);
  assert.equal(a.failure("o/r", "d:d1"), undefined);
});

test("a record expires after the data can lag, and the store announces it when nothing else changes", () => {
  const timers: [() => void, number][] = [];
  const a = createAnswered((f, ms) => void timers.push([f, ms]));
  let heard = 0;
  a.subscribe(() => heard++);
  a.answer("o/r", "d:d1", T);
  assert.deepEqual(ids(a.overlayInbox("o/r", inbox(["d1"]), T + APPLIED_TTL_MS - 1)), []);
  assert.deepEqual(ids(a.overlayInbox("o/r", inbox(["d1"]), T + APPLIED_TTL_MS)), ["d1"]);
  const [fire, ms] = timers[0];
  assert.equal(ms, APPLIED_TTL_MS);
  const before = heard;
  fire();
  assert.equal(heard, before + 1);
});

test("records of two repositories stay apart", () => {
  const a = createAnswered();
  a.answer("o/one", "d:d1", T);
  assert.deepEqual(ids(a.overlayInbox("o/two", inbox(["d1"]), T + 1)), ["d1"]);
  a.settleInbox("o/two", inbox([]), T + 2); // the other repository's snapshot does not settle it
  a.settleInbox("o/one", inbox(["d1"]), T + 3);
  assert.deepEqual(ids(a.overlayInbox("o/one", inbox(["d1"]), T + 4)), []);
});

test("subscribers hear every change, and a drop of an unknown id changes nothing", () => {
  const a = createAnswered((f) => void f);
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
  a.settlePauses("o/r", new Map(), T + 2); // server still behind
  assert.ok(a.overlayProvider("o/r", block, T + 3).pause);
  a.drop(id);
  assert.equal(a.overlayProvider("o/r", block, T + 4).pause, null);
  a.pause("o/r", "claude", true, T + 5);
  a.settlePauses("o/r", new Map([["claude", entry("p1")]]), T + 6);
  assert.equal(a.paused("o/r", "claude", true, T + 7), true);
  assert.equal(a.paused("o/r", "claude", false, T + 6 + SETTLED_GRACE_MS), false); // after the grace the server state is shown again
});

test("resume shows the provider as running at once", () => {
  const a = createAnswered();
  a.pause("o/r", "claude", false, T);
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: entry("p1") }, T + 1).pause, null);
});

test("Pause then Resume with the paused state never seen: the settled Resume takes the older Pause with it", () => {
  const a = createAnswered();
  a.pause("o/r", "claude", true, T);
  a.pause("o/r", "claude", false, T + 1);
  a.settlePauses("o/r", new Map(), T + 2); // the server shows running
  assert.equal(a.paused("o/r", "claude", false, T + 3), false);
  assert.equal(a.paused("o/r", "claude", false, T + 2 + SETTLED_GRACE_MS), false);
});

test("pool pause and resume overlay, settle and roll back by exact key", () => {
  const a = createAnswered();
  const pool = "agy:gemini";
  const pause = { ...entry("p1"), provider: pool };
  a.pause("o/r", pool, true, T);
  assert.equal(a.overlayProvider("o/r", { name: pool, pause: null as RuntimeEntry | null }, T + 1).pause?.provider, pool);
  assert.equal(a.paused("o/r", "agy:claude-gpt", false, T + 1), false);
  a.settlePauses("o/r", new Map([["agy", { ...pause, provider: "agy" }]]), T + 2);
  assert.equal(a.paused("o/r", pool, false, T + 2 + SETTLED_GRACE_MS), true);
  a.settlePauses("o/r", new Map([[pool, pause]]), T + 3);
  assert.equal(a.paused("o/r", pool, false, T + 3 + SETTLED_GRACE_MS), false);
  const refused = a.pause("o/r", pool, false, T + 4);
  assert.equal(a.overlayProvider("o/r", { name: pool, pause }, T + 5).pause, null);
  a.drop(refused);
  assert.equal(a.overlayProvider("o/r", { name: pool, pause }, T + 6).pause, pause);
  a.pause("o/r", pool, false, T + 7);
  a.settlePauses("o/r", new Map(), T + 8);
  assert.equal(a.paused("o/r", pool, true, T + 8 + SETTLED_GRACE_MS), true);
});

test("runtime release hides the entry and +1 h moves its expiry, both until the server agrees; a refusal restores them", () => {
  const a = createAnswered();
  const list = [entry("a", "2026-01-01T00:00:00.000Z"), entry("b", "2026-01-01T00:00:00.000Z")];
  const rel = a.release("o/r", "a", T);
  const ext = a.extend("o/r", "b", "2026-01-01T01:00:00.000Z", T);
  assert.deepEqual(untilOf(a, list, T + 1), [["b", "2026-01-01T01:00:00.000Z"]]);
  a.settleRuntime("o/r", list, null, T + 2); // still behind
  assert.equal(a.overlayRuntime("o/r", list, T + 3).length, 1);
  a.drop(rel);
  a.drop(ext);
  assert.deepEqual(a.overlayRuntime("o/r", list, T + 4), list);
});

test("a released entry stays hidden through a late older snapshot for the grace period", () => {
  const a = createAnswered();
  const list = [entry("a", "2026-01-01T00:00:00.000Z"), entry("b", "2026-01-01T00:00:00.000Z")];
  a.release("o/r", "a", T);
  a.settleRuntime("o/r", [list[1]], null, T + 1); // the engine dropped it
  assert.deepEqual(untilOf(a, list, T + 2).map(([id]) => id), ["b"]);
  assert.equal(a.overlayRuntime("o/r", list, T + 1 + SETTLED_GRACE_MS).length, 2);
});

test("+1 h twice with the first expiry never seen: the settled second one takes the first with it", () => {
  const a = createAnswered();
  const list = [entry("b", "2026-01-01T00:00:00.000Z")];
  a.extend("o/r", "b", "2026-01-01T01:00:00.000Z", T);
  a.extend("o/r", "b", "2026-01-01T02:00:00.000Z", T + 1);
  a.settleRuntime("o/r", [entry("b", "2026-01-01T02:00:00.000Z")], null, T + 2);
  const server = [entry("b", "2026-01-01T02:00:00.000Z")];
  assert.deepEqual(untilOf(a, server, T + 3), [["b", "2026-01-01T02:00:00.000Z"]]);
  assert.deepEqual(untilOf(a, server, T + 2 + SETTLED_GRACE_MS), [["b", "2026-01-01T02:00:00.000Z"]]);
  assert.deepEqual(untilOf(a, list, T + 3), [["b", "2026-01-01T02:00:00.000Z"]]); // a lagging read still shows the newest expiry
});

// A timer stub that records what is pending, so a test can count live timers and fire the last one.
function timers() {
  const live = new Map<number, { f: () => void; ms: number }>();
  let n = 0;
  return {
    live,
    timer: (f: () => void, ms: number) => { const id = ++n; live.set(id, { f, ms }); return () => void live.delete(id); },
    fire() { const [id, t] = [...live].at(-1)!; live.delete(id); t.f(); },
  };
}

test("one expiry timer at a time: a new record replaces it, a settle moves it to the earliest deadline, the last drop cancels it", () => {
  const tm = timers();
  let clock = T;
  const a = createAnswered(tm.timer, () => clock);
  const one = a.answer("o/r", "d:d1", T);
  a.answer("o/r", "d:d2", T);
  assert.equal(tm.live.size, 1);
  assert.equal([...tm.live.values()][0].ms, APPLIED_TTL_MS);
  clock = T + 10;
  a.settleInbox("o/r", inbox(["d2"]), clock); // d1 is gone from the inbox: it settles
  assert.equal(tm.live.size, 1);
  assert.equal([...tm.live.values()][0].ms, SETTLED_GRACE_MS); // d1 settled at T+10: deadline T+10+grace, from now T+10
  clock = T + 10 + SETTLED_GRACE_MS;
  tm.fire(); // d1 expired; d2 is still open, so the timer is set again for its deadline
  assert.equal(tm.live.size, 1);
  assert.equal([...tm.live.values()][0].ms, APPLIED_TTL_MS - 10 - SETTLED_GRACE_MS);
  a.drop(one);
  a.drop(2);
  assert.equal(tm.live.size, 0);
});

test("an expiry callback that could not be cancelled does nothing once replaced", () => {
  const calls: (() => void)[] = [];
  const a = createAnswered((f) => void calls.push(f), () => T);
  let heard = 0;
  a.answer("o/r", "d:d1", T);
  a.subscribe(() => heard++);
  a.answer("o/r", "d:d2", T);
  const before = heard;
  calls[0](); // the first timer was replaced
  assert.equal(heard, before);
});

test("settleInbox drops the failures of cards that left this repository's inbox, and nothing else", () => {
  const a = createAnswered((f) => void f);
  a.fail("o/r", "d:gone", "refused");
  a.fail("o/r", "d:here", "refused");
  a.fail("o/other", "d:gone", "refused");
  a.settleInbox("o/r", { ...inbox(["here"]), error: "boom" }, T); // a failed read prunes nothing
  assert.equal(a.failure("o/r", "d:gone"), "refused");
  a.settleInbox("o/r", inbox(["here"]), T);
  assert.equal(a.failure("o/r", "d:gone"), undefined);
  assert.equal(a.failure("o/r", "d:here"), "refused");
  assert.equal(a.failure("o/other", "d:gone"), "refused");
});

test("kept values outlive a component: a write lands in the store and a later read finds it", () => {
  assert.equal(keptRead("test:note", ""), "");
  keptWrite("test:note", "", "my note");
  assert.equal(keptRead("test:note", ""), "my note");
  keptWrite("test:note", "", (prev) => `${prev}!`);
  assert.equal(keptRead("test:note", ""), "my note!");
});

const quotaEntry = (): RuntimeEntry => ({ id: "q1", kind: "pause", at: "", by: "engine", reason: "quota: 5h 95%", provider: "claude" }) as RuntimeEntry;

test("Off on an automatic quota pause shows Off at once and settles only when a person's pause arrives (#2663)", () => {
  const a = createAnswered();
  a.pause("o/r", "claude", true, T);
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: quotaEntry() }, T + 1).pause?.by, "you", "the quota pause gives way to the pending Off");
  a.settlePauses("o/r", new Map([["claude", quotaEntry()]]), T + 2); // the quota pause alone does not settle Off
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: quotaEntry() }, T + 3).pause?.by, "you");
  a.settlePauses("o/r", new Map([["claude", entry("p1")]]), T + 4);
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: entry("p1") }, T + 4 + SETTLED_GRACE_MS).pause?.id, "p1", "settled: the server state shows again after the grace");
});

test("Auto settles when no person's pause remains, even with a quota pause present (#2663)", () => {
  const a = createAnswered();
  a.pause("o/r", "claude", false, T);
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: entry("p1") }, T + 1).pause, null);
  a.settlePauses("o/r", new Map([["claude", entry("p1")]]), T + 2); // still held by a person
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: entry("p1") }, T + 3).pause, null);
  a.settlePauses("o/r", new Map([["claude", quotaEntry()]]), T + 4); // only the quota pause is left
  assert.equal(a.overlayProvider("o/r", { name: "claude", pause: quotaEntry() }, T + 5 + SETTLED_GRACE_MS).pause?.reason, "quota: 5h 95%");
});
