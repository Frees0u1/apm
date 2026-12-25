import assert from "node:assert/strict";
import { test } from "node:test";
import { issueWaiting, pausedLine, reasonKind, startWorkRefusal, type QueuedJob, type RefusalKind, type StartRefusal } from "../shared/contracts.ts";
import { renderMessage } from "../shared/i18n/render.mjs";
import type { Tr } from "../shared/i18n/tr.ts";

const job = (reasons: string[], over: Partial<QueuedJob> = {}): QueuedJob => ({ role: "implementer", phase: "revise", issue: 1, pr: 2, attempt: 1, at: null, reasons, selfClearing: false, ...over });

test("reasonKind reads admission's words", () => {
  assert.equal(reasonKind("capacity: 2 of 2 implementer slots busy"), "capacity");
  assert.equal(reasonKind("verifier not started: claude paused (quota)"), "quota");
  assert.equal(reasonKind("no implementer provider available (claude 5h 95%)"), "quota");
  assert.equal(reasonKind("held: #5 (spec)"), "held");
  assert.equal(reasonKind("deferred: #5"), "held");
  assert.equal(reasonKind("paused: release freeze"), "paused");
  assert.equal(reasonKind("already running: #5"), "queued");
});

test("issue waiting: several jobs name the most blocking reason, every job is in the detail", () => {
  const w = issueWaiting({ jobs: [job(["capacity: full"]), job(["claude paused (quota)"], { role: "verifier", phase: null, selfClearing: true })] });
  assert.equal(w?.label, "Waiting for quota");
  assert.equal(w?.detail.split("\n").length, 2);
  assert.match(w?.detail ?? "", /resumes by itself/);
  assert.equal(issueWaiting({ jobs: [job([])] })?.label, "Queued");
  assert.match(issueWaiting({ jobs: [job([])] })?.detail ?? "", /waiting for a tick/);
});

// A refusal of Start now: each reason is a kind and its English text (the message is a stand-in key).
const refusal = (...reasons: [RefusalKind, string][]): StartRefusal => ({
  text: reasons.map(([, text]) => text).join("; "),
  reasons: reasons.map(([kind, text]) => ({ kind, text, msg: { key: "kit.cards.engineError", vars: { error: text } } })),
});

test("issue waiting: pause beats a queued job, which beats the Start now refusal", () => {
  assert.equal(issueWaiting({}), null);
  const paused = issueWaiting({ paused: { text: "Paused by ann 2h ago" }, jobs: [job(["capacity: full"])], refusal: refusal(["held", "held: #1 (x)"]) });
  assert.deepEqual([paused?.label, paused?.detail], ["Paused", "Paused by ann 2h ago"]);
  assert.equal(issueWaiting({ paused: { closing: true, text: "Closing, asked by ann 1m ago" } })?.label, "Closing");
  assert.equal(issueWaiting({ jobs: [job(["capacity: full"])], refusal: refusal(["held", "held: #1 (x)"]) })?.label, "Waiting for capacity");
  assert.equal(issueWaiting({ refusal: refusal(["held", "held: #1 (waiting on spec)"]) })?.label, "Held");
  assert.equal(issueWaiting({ refusal: refusal(["capacity", "capacity: 2 of 2 implementer slots busy"]) })?.label, "Waiting for capacity");
  // Several reasons: the most blocking names the chip.
  assert.equal(issueWaiting({ refusal: refusal(["paused", "paused: freeze"], ["capacity", "capacity: 2 of 2 implementer slots busy"]) })?.label, "Paused");
  // The kind comes from the typed reason, never from its words: a hold that says "capacity" is still held.
  assert.equal(issueWaiting({ refusal: refusal(["held", "held: #1 (waiting on capacity)"]) })?.label, "Held");
  // A refusal that is no wait still says why on a touch screen, where a button tooltip never shows.
  const cant = issueWaiting({ refusal: refusal(["cant-start", "No checkout of acme/widgets on this host."]) });
  assert.deepEqual([cant?.label, cant?.detail], ["Can't start", "No checkout of acme/widgets on this host."]);
  assert.equal(issueWaiting({ refusal: refusal(["cant-start", "already running: #1 implementer (run r9)"]) })?.label, "Can't start");
});

test("issue waiting: a zh-CN refusal has the same chip kind as English, and the zh-CN label", () => {
  const zh: Tr = (msg, fallback) => renderMessage("zh-CN", msg, fallback);
  const status = { status: { host: { checkout: "/r" }, panel: { health: null, capacity: [{ role: "implementer", active: 2, max: 2 }], providers: [] }, pauses: [] } } as never;
  const r = startWorkRefusal("acme/widgets", 1, status);
  assert.equal(r?.reasons[0].kind, "capacity");
  const en = issueWaiting({ refusal: r });
  const cn = issueWaiting({ refusal: r }, zh);
  assert.equal(en?.kind, "capacity");
  assert.equal(cn?.kind, en?.kind);
  assert.equal(en?.label, "Waiting for capacity");
  assert.equal(cn?.label, "等待容量");
  assert.equal(cn?.detail, "容量已满：2 个实现者名额中 2 个在用");
});

test("paused line: English from the catalog, the language of a given tr", () => {
  const zh: Tr = (msg, fallback) => renderMessage("zh-CN", msg, fallback);
  const e = { by: "ann", reason: "freeze", closing: false, waitFor: [3, 4] };
  assert.equal(pausedLine(e, "2h"), "Paused by ann 2h ago: freeze · resumes when #3, #4 complete");
  assert.equal(pausedLine({ ...e, waitFor: [3] }, "2h"), "Paused by ann 2h ago: freeze · resumes when #3 completes");
  assert.equal(pausedLine({ ...e, closing: true, reason: undefined }, "1m"), "Closing, asked by ann 1m ago");
  assert.equal(pausedLine(e, "2h", zh), "ann 已于 2h前暂停：freeze · 待 #3, #4 完成后恢复");
});
