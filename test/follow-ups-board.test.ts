// The follow-up list, report and Needs you card of the board (docs/design.md section 12): the pure steps of
// client/follow-ups.ts, the For you read that carries the follow-up rows and cards, the wire fields that give Running and
// Queued, and the actions through `apm-flow follow-up`. Pure and without network: the engine parts are fakes.
import assert from "node:assert/strict";
import test from "node:test";
import { createApm, type ApmDeps } from "../server/apm.ts";
import { forYouOf } from "../server/for-you.ts";
import { createAnswered } from "../client/answered.ts";
import { dropNeeds } from "../client/needs-you.ts";
import {
  followUpCardKey, latestReport, nextShown, reportRunState, reportsNewestFirst, scheduleState, selectedRow, skipKind, unseenCardKey, HISTORY_MAX,
} from "../client/follow-ups.ts";
import { followUpRemove, followUpReport, followUpSeen, forYouFeedSchema, queuedJobSchema, runRowSchema, type ForYouFeed } from "../shared/contracts.ts";
import { forYouSchema, type FollowUpRow } from "../shared/panel.ts";

// The engine CLI has no type declarations; only the queued-entry step is needed here.
const cliModule: string = "../workflow/lib/engine/cli.mjs";
const { normalizeQueued } = (await import(cliModule)) as { normalizeQueued: (entries: unknown[]) => { followUp: string | null }[] };

const REPO = "acme/widgets";
const AT = "2026-12-27T10:00:00.000Z";
const rep = (status: string, at: string) => ({ at, run: null, status, summary: `summary ${status}`, changes: ["c"], action: "act" });
const row = (over: Partial<FollowUpRow> = {}): FollowUpRow => ({
  id: "fu-1", title: "Does #12 land?", subject: 12, schedule: { time: "09:00", days: ["daily"] }, scheduleOn: true, nextReportAt: "2026-12-28T09:00:00.000Z",
  lastSkip: null, seenAt: null, reports: [rep("needs-attention", "2026-12-27T09:00:00.000Z")], ...over,
});

test("AC-2: the For you read carries the follow-up rows, and the schema accepts a Needs attention card", () => {
  const model = forYouOf([], { followUps: [row()] }, null, { bindings: new Map(), reviews: new Map() });
  assert.equal(model.needsYou.counts.followUp, 1);
  assert.equal(model.needsYou.total, 1);
  const item = model.needsYou.items[0];
  assert.equal(item.kind, "followUp");
  assert.equal(item.key, "f:fu-1:2026-12-27T09:00:00.000Z");
  assert.deepEqual(model.followUps?.map((f) => f.id), ["fu-1"]);
  // A feed from an older engine has no rows: the model parses with no follow-up part.
  const old = forYouOf([], {}, null, { bindings: new Map(), reviews: new Map() });
  assert.equal(old.needsYou.total, 0);
  assert.deepEqual(old.followUps, []);
  assert.doesNotThrow(() => forYouSchema.parse({ needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 }, inFlight: [] }));
});

test("AC-2: a pushed For you feed holds the follow-up card and the rows", async () => {
  const state = { followUps: [row()] };
  const deps = {
    checkoutOf: async () => "/src/widgets", host: () => null, cli: async () => "done",
    read: async (_c: string, op: string) => {
      if (op === "panel-inbox") return { at: AT, followUps: state.followUps, decisions: [], permissions: [], noVerdict: [], mergeQueue: null };
      if (op === "panel-runs") return { at: AT, runs: [], runsTotal: 0, runsMore: 0, runsCursor: null, queued: [] };
      throw new Error(`unexpected read ${op}`);
    },
    checkRepo: async (r: string) => r, login: async () => "alice", nudge: () => {}, now: () => Date.parse(AT),
    setTimer: () => 0, clearTimer: () => {}, line: { forgetRepo: () => {} }, prs: async () => [],
    records: () => ({ bindings: new Map(), reviews: new Map() }), language: () => null,
  } as unknown as ApmDeps;
  const apm = createApm(deps);
  const pushed: ForYouFeed[] = [];
  const ctl = new AbortController();
  await apm.watchForYou(REPO, (e) => void (("forYou" in e) && pushed.push(e as ForYouFeed)), ctl.signal);
  ctl.abort();
  const feed = forYouFeedSchema.parse(pushed[0]);
  assert.equal(feed.error, null);
  assert.equal(feed.forYou.needsYou.counts.followUp, 1);
  assert.equal(feed.forYou.followUps?.length, 1);
});

test("AC-3: queued rows and run rows keep the follow-up id", () => {
  assert.equal(normalizeQueued([{ job: { role: "follow-up", followUp: "fu-2", phase: "follow-up" }, at: AT }])[0].followUp, "fu-2");
  assert.equal(normalizeQueued([{ job: { role: "implementer", issue: 5 } }])[0].followUp, null);
  assert.equal(queuedJobSchema.parse({ role: "follow-up", followUp: "fu-2" }).followUp, "fu-2");
  assert.equal(queuedJobSchema.parse({ role: "implementer" }).followUp, undefined, "an older engine sends none");
  const base = {
    run: "r1", role: "follow-up", state: "running", attempt: 1, provider: "claude", model: null, startedBy: null, times: {}, note: null, agentId: null, result: null, delivery: null, routed: null,
  };
  assert.equal(runRowSchema.parse({ ...base, ref: { issue: null, pr: null, followUp: "fu-1" } }).ref?.followUp, "fu-1");
});

test("AC-3: Report now shows Running or Queued from the live runs and the queue, and an engine refusal shows Queued", () => {
  const runs = [{ role: "follow-up", state: "running", ref: { followUp: "fu-1" } }, { role: "follow-up", state: "succeeded", ref: { followUp: "fu-2" } }];
  const queued = [{ role: "follow-up", followUp: "fu-3" }, { role: "implementer", followUp: null }];
  assert.equal(reportRunState("fu-1", runs, queued), "running");
  assert.equal(reportRunState("fu-2", runs, queued), null, "a finished run is no live run");
  assert.equal(reportRunState("fu-3", runs, queued), "queued");
  assert.equal(reportRunState("fu-4", runs, queued), null);
  assert.equal(reportRunState("fu-4", runs, queued, true), "queued", "a queued:false refusal shows Queued");
  assert.equal(reportRunState("fu-4", null, null), null, "an older engine gives no state");
});

test("AC-4: the skip label comes from the category of the reason, in its first part", () => {
  assert.equal(skipKind("no quota: every provider is out of quota"), "noQuota");
  assert.equal(skipKind("no quota: claude 98%; codex paused: x"), "noQuota");
  assert.equal(skipKind("paused: maintenance"), "paused");
  assert.equal(skipKind("claude paused: manual; agy:gemini paused: manual"), "paused");
  assert.equal(skipKind("agy:gemini paused: manual"), "paused");
  assert.equal(skipKind("a job for fu-1 is already queued"), "alreadyQueued");
  assert.equal(skipKind("a run for fu-1 is already live (run r9)"), "alreadyQueued");
  assert.equal(skipKind("no provider"), "noProvider");
  assert.equal(skipKind("something new"), null);
});

test("AC-4: during a pause an active next time shows Paused, after Resume all a passed time shows Due now", () => {
  const now = Date.parse("2026-12-28T10:00:00.000Z");
  const f = row({ nextReportAt: "2026-12-28T09:00:00.000Z" });
  assert.deepEqual(nextShown(f, true, now), { kind: "paused" });
  assert.deepEqual(nextShown(f, false, now), { kind: "due" });
  assert.deepEqual(nextShown(row({ nextReportAt: "2026-12-29T09:00:00.000Z" }), false, now), { kind: "at", at: "2026-12-29T09:00:00.000Z" });
  assert.deepEqual(nextShown(row({ scheduleOn: false }), true, now), { kind: "none" }, "an Off schedule shows no next time");
  assert.deepEqual(nextShown(row({ schedule: null, scheduleOn: false }), false, now), { kind: "none" });
  assert.deepEqual(nextShown(row({ nextReportAt: null }), false, now), { kind: "none" });
});

test("AC-5: Manual, On or Off, and the history of up to 20 reports, newest first", () => {
  assert.equal(scheduleState(row({ schedule: null, scheduleOn: false })), "manual");
  assert.equal(scheduleState(row()), "on");
  assert.equal(scheduleState(row({ scheduleOn: false })), "off");
  const reports = Array.from({ length: 25 }, (_, i) => rep("on-track", new Date(Date.UTC(2026, 11, 1 + i)).toISOString()));
  const list = reportsNewestFirst({ reports });
  assert.equal(list.length, HISTORY_MAX);
  assert.equal(list[0].at, reports[24].at);
  assert.equal(latestReport({ reports })?.at, reports[24].at);
  assert.equal(latestReport({ reports: [] }), null);
  assert.equal(selectedRow([row(), row({ id: "fu-2" })], "fu-2")?.id, "fu-2");
  assert.equal(selectedRow([row(), row({ id: "fu-2" })], "gone")?.id, "fu-1");
  assert.equal(selectedRow([], null), null);
});

test("AC-7: opening a report takes its card out of Needs you, and only a report that has a card", () => {
  const f = row();
  const key = unseenCardKey(f);
  assert.equal(key, followUpCardKey("fu-1", "2026-12-27T09:00:00.000Z"));
  assert.equal(unseenCardKey(row({ seenAt: "2026-12-27T09:00:00.000Z" })), null, "a seen report has no card");
  assert.equal(unseenCardKey(row({ reports: [rep("on-track", "2026-12-27T09:00:00.000Z")] })), null, "On track has no card");
  assert.equal(unseenCardKey(row({ reports: [] })), null);
  // The card key is the one the classifier gives, so the open drops exactly that card.
  const model = forYouOf([], { followUps: [f] }, null, { bindings: new Map(), reviews: new Map() });
  assert.equal(model.needsYou.items[0].key, key);
  const store = createAnswered(() => {}, () => Date.parse(AT));
  const id = store.answer(REPO, key!, Date.parse(AT));
  const shown = store.overlayNeedsYou(REPO, model.needsYou, Date.parse(AT));
  assert.equal(shown.items.length, 0);
  assert.equal(shown.total, 0);
  assert.equal(shown.counts.followUp, 0);
  // A refusal of `follow-up seen` brings the card back.
  store.drop(id);
  assert.equal(store.overlayNeedsYou(REPO, model.needsYou, Date.parse(AT)).items.length, 1);
  // After the engine stores `seenAt`, the classifier gives no card.
  const after = forYouOf([], { followUps: [row({ seenAt: "2026-12-27T09:30:00.000Z" })] }, null, { bindings: new Map(), reviews: new Map() });
  assert.equal(after.needsYou.items.length, 0);
  assert.equal(dropNeeds(model.needsYou, (it) => it.key === key).total, 0);
});

test("AC-1: every follow-up action runs `apm-flow follow-up` through write(), and a refusal of Report now is no error", async () => {
  const calls: string[][] = [];
  let out = JSON.stringify({ queued: true, followUp: "fu-1" }, null, 2);
  const deps = {
    checkoutOf: async () => "/src/widgets", host: () => null, nudge: () => {}, checkRepo: async (r: string) => r, login: async () => "alice",
    cli: async (_c: string, args: string[]) => { calls.push(args); return args[1] === "report" ? out : "ok"; },
    line: { forgetRepo: () => {} }, setTimer: () => 0, clearTimer: () => {}, now: () => 0,
    records: () => ({ bindings: new Map(), reviews: new Map() }), language: () => null,
  } as unknown as ApmDeps;
  const apm = createApm(deps);
  const queued = await apm.followUpReport(REPO, "fu-1");
  assert.equal(queued.queued, true);
  // The JSON is pretty-printed, so the last line is `}`: the message comes from the parsed answer.
  assert.equal(queued.message, "Queued a report run for fu-1.");
  assert.deepEqual(calls[0], ["follow-up", "report", "fu-1", "--json", "--by", "alice"]);
  out = JSON.stringify({ queued: false, followUp: "fu-1", why: "a job for fu-1 is already queued" }, null, 2);
  const refused = await apm.followUpReport(REPO, "fu-1");
  assert.deepEqual([refused.queued, refused.why], [false, "a job for fu-1 is already queued"]);
  assert.equal(refused.message, "a job for fu-1 is already queued");
  // A plain write returns the ok contract only: no raw CLI output leaves the server.
  assert.deepEqual(await apm.followUpSeen(REPO, "fu-1"), { ok: true, message: "ok" });
  await apm.followUpRemove(REPO, "fu-1");
  assert.deepEqual(calls.slice(2).map((a) => a.slice(0, 3)), [["follow-up", "seen", "fu-1"], ["follow-up", "remove", "fu-1"]]);
  // The RPC input takes a follow-up id only, so no flag reaches the command.
  for (const rpc of [followUpReport, followUpRemove, followUpSeen]) {
    assert.equal(rpc.input.safeParse({ repo: REPO, id: "--json" }).success, false);
    assert.equal(rpc.input.safeParse({ repo: REPO, id: "fu-12" }).success, true);
  }
});
