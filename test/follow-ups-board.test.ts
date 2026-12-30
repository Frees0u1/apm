// The follow-up list, report and Needs you card of the board (docs/design.md section 12): the pure steps of
// client/follow-ups.ts, the For you read that carries the follow-up rows and cards, the wire fields that give Running and
// Queued, and the actions through `apm-flow follow-up`. Pure and without network: the engine parts are fakes.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { followUpReportSchema } from "../shared/follow-up-report.ts";
import { createApm, type ApmDeps } from "../server/apm.ts";
import { forYouOf } from "../server/for-you.ts";
import { createAnswered } from "../client/answered.ts";
import { dropNeeds } from "../client/needs-you.ts";
import {
  applyDayPreset, editScheduleTurnsOn, expandDays, followUpCardKey, formatScheduleDays, isCliFlagText, isV2Report, latestReport, REF_LABEL, refUrl, nextShown, hintsToSend, normalizeLocalTime, parseHintLines, parseSubjectNumber, parseUntilDate,
  acceptProposal, diffChanged, lineDiff, proposalProblem, restoreDraft, clockText, whenText, historyState, mergeHistory, linkRefs, splitTables, needsHistoryLoad, reportRunState, reportsNewestFirst, scheduleState, selectedRow, serializeDays, skipKind, toggleDay, unseenCardKey, HISTORY_MAX,
} from "../client/follow-ups.ts";
import { followUpEdit, followUpGet } from "../shared/follow-up-edit-rpc.ts";
import { followUpActions, followUpEditArgs, followUpMissingArgs } from "../server/follow-up-actions.ts";
import { followUpMissingGet } from "../shared/follow-up-missing-rpc.ts";
import { followUpAdd, followUpRemove, followUpReport, followUpReports, followUpSchedule, followUpSeen, forYouFeedSchema, queuedJobSchema, runRowSchema, type ForYouFeed } from "../shared/contracts.ts";
import { createI18n } from "../client/i18n/index.ts";
import { CATALOGS } from "../client/i18n/catalogs/index.ts";
import { forYouSchema, type FollowUpRow } from "../shared/panel.ts";

// The engine CLI has no type declarations; only the queued-entry step is needed here.
const cliModule: string = "../workflow/lib/engine/cli.mjs";
const { normalizeQueued } = (await import(cliModule)) as { normalizeQueued: (entries: unknown[]) => { followUp: string | null }[] };

const REPO = "acme/widgets";
test("A dash in an ignored key does not block the other proposals", () => {
  const target = { repo: REPO, id: "fu-1" };
  const key = "--version check of gh";
  const items = [
    { key, shape: key, grantable: false, pattern: null, count7d: 0 },
    { key: "git status", shape: "git status", grantable: true, pattern: "git status", count7d: 1 },
  ];
  assert.deepEqual(followUpMissingGet.output.parse({ followUp: target.id, items }).items, items);
  const explained = { ...items[0], why: "Tier 0", whyMsg: { key: "kit.followUpMissing.why.tier0", vars: { id: target.id } } };
  assert.deepEqual(followUpMissingGet.output.parse({ followUp: target.id, items: [explained] }).items, [explained]);
  assert.deepEqual(followUpMissingArgs({ ...target, ignore: key }), ["follow-up", "missing", target.id, "--ignore", key, "--json"]);
  assert.deepEqual(followUpMissingArgs({ ...target, ignore: "--" }), ["follow-up", "missing", target.id, "--ignore", "--", "--json"]);
  assert.throws(() => followUpMissingArgs({ ...target, allow: [key] }));
});

test("Missing permissions keep exact keys and return only the unresolved items", async () => {
  const target = { repo: REPO, id: "fu-1" };
  const item = { key: "git log *", pattern: "git log *", shape: "git log", count7d: 2, grantable: true };
  const io = followUpActions({
    show: async () => null,
    missing: async (repo, args) => {
      assert.equal(repo, REPO);
      if (args[2] === "fu-2") return { followUp: target.id, items: [] };
      assert.deepEqual(args, ["follow-up", "missing", "fu-1", "--json"]);
      return { followUp: target.id, items: [item] };
    },
    run: async (repo, args) => {
      assert.equal(repo, REPO);
      if (args.includes("--ignore")) throw new Error("refused");
      assert.deepEqual(args, ["follow-up", "missing", "fu-1", "--allow", "git status", "--allow", "git diff *", "--json"]);
      return JSON.stringify({ followUp: target.id, left: [item] });
    },
  });
  assert.deepEqual((await io.followUpMissingGet(REPO, target.id)).items, [item]);
  await assert.rejects(io.followUpMissingGet(REPO, "fu-2"), /Wrong follow-up/);
  assert.deepEqual((await io.followUpMissingAnswer({ ...target, allow: ["git status", "git diff *"] })).left, [item]);
  assert.deepEqual(followUpMissingArgs({ ...target, ignore: item.key }), ["follow-up", "missing", "fu-1", "--ignore", item.key, "--json"]);
  await assert.rejects(io.followUpMissingAnswer({ ...target, ignore: item.key }), /refused/);
  for (const allow of [[], ["--ignore"], [""]]) assert.throws(() => followUpMissingArgs({ ...target, allow }));
  // An item with no reason (an older engine, or a card from before the reason was kept) parses; a reason or null keeps its value.
  for (const reason of [undefined, null, "GraphQL could not resolve the repository"]) {
    assert.equal(followUpMissingGet.output.parse({ followUp: target.id, items: [{ ...item, reason }] }).items[0].reason, reason);
  }
  for (const bad of [{ count7d: -1 }, { grantable: false }, { pattern: null }, { sandboxNote: 1 }, { reason: 1 }]) {
    assert.throws(() => followUpMissingGet.output.parse({ followUp: target.id, items: [{ ...item, ...bad }] }));
  }
});
const AT = "2026-12-27T10:00:00.000Z";
const rep = (status: string, at: string) => ({ at, run: null, status, summary: `summary ${status}`, needsYou: [], items: [], metrics: [], missing: [], details: null, changes: ["c"], action: "act" });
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
  // The time of the report on screen goes to the engine as `--at`; without it no flag is added.
  await apm.followUpSeen(REPO, "fu-1", "2026-12-27T09:00:00.000Z");
  assert.deepEqual(calls.at(-1)?.slice(0, 5), ["follow-up", "seen", "fu-1", "--at", "2026-12-27T09:00:00.000Z"]);
  assert.equal(calls[2].includes("--at"), false);
  assert.equal(followUpSeen.input.safeParse({ repo: REPO, id: "fu-1", at: "2026-12-27T09:00:00.000Z" }).success, true);
  assert.equal(followUpSeen.input.safeParse({ repo: REPO, id: "fu-1", at: "--json" }).success, false);
  // The RPC input takes a follow-up id only, so no flag reaches the command.
  for (const rpc of [followUpReport, followUpRemove, followUpSeen]) {
    assert.equal(rpc.input.safeParse({ repo: REPO, id: "--json" }).success, false);
    assert.equal(rpc.input.safeParse({ repo: REPO, id: "fu-12" }).success, true);
  }
});

test("AC-5 (#2314): Add with try passes --try and returns the trial; Report now on an item with no report runs `follow-up try`", async () => {
  const calls: string[][] = [];
  let trial: { queued: boolean; why?: string } = { queued: true };
  const deps = {
    checkoutOf: async () => "/src/widgets", host: () => null, nudge: () => {}, checkRepo: async (r: string) => r, login: async () => "alice",
    cli: async (_c: string, args: string[]) => {
      calls.push(args);
      return args[1] === "add" ? JSON.stringify({ id: "fu-3", title: "T", trial }, null, 2) : JSON.stringify({ queued: false, followUp: "fu-3", why: "paused: holiday" }, null, 2);
    },
    line: { forgetRepo: () => {} }, setTimer: () => 0, clearTimer: () => {}, now: () => 0,
    records: () => ({ bindings: new Map(), reviews: new Map() }), language: () => null,
  } as unknown as ApmDeps;
  const apm = createApm(deps);
  const queued = await apm.followUpAdd(REPO, { title: "T", question: "Q?", try: true });
  assert.deepEqual(calls[0], ["follow-up", "add", "--title", "T", "--question", "Q?", "--try", "--json", "--by", "alice"]);
  assert.deepEqual([queued.id, queued.trial, queued.message], ["fu-3", { queued: true }, "Added fu-3 and queued a report run."]);
  trial = { queued: false, why: "no quota: claude 96%" };
  const refused = await apm.followUpAdd(REPO, { title: "T", question: "Q?", try: true });
  assert.deepEqual([refused.id, refused.trial, refused.message], ["fu-3", trial, "Added fu-3. Queued nothing: no quota: claude 96%"]);
  const plain = await apm.followUpAdd(REPO, { title: "T", question: "Q?" });
  assert.equal("trial" in plain, false, "without try the answer has no trial");
  assert.equal(calls[2].includes("--try"), false);
  const tried = await apm.followUpReport(REPO, "fu-3", true);
  assert.deepEqual(calls[3].slice(0, 3), ["follow-up", "try", "fu-3"]);
  assert.deepEqual([tried.queued, tried.why], [false, "paused: holiday"]);
  await apm.followUpReport(REPO, "fu-3");
  assert.equal(calls[4][1], "report");
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "Q?", try: true }).success, true);
  assert.equal(followUpReport.input.safeParse({ repo: REPO, id: "fu-3", try: true }).success, true);
});

test("AC-1 (#2148): followUpAdd and followUpSchedule each run one apm-flow command with strict validation and clean responses", async () => {
  const calls: string[][] = [];
  const deps = {
    checkoutOf: async () => "/src/widgets", host: () => null, nudge: () => {}, checkRepo: async (r: string) => r, login: async () => "alice",
    cli: async (_c: string, args: string[]) => {
      calls.push(args);
      if (args[1] === "add") return JSON.stringify({ id: "fu-7", title: "Merge queue", question: "secret question", hints: ["private"] }, null, 2);
      if (args[1] === "schedule") return JSON.stringify({ id: args[2], question: "secret question", scheduleOn: true }, null, 2);
      return "ok";
    },
    line: { forgetRepo: () => {} }, setTimer: () => 0, clearTimer: () => {}, now: () => 0,
    records: () => ({ bindings: new Map(), reviews: new Map() }), language: () => null,
  } as unknown as ApmDeps;
  const apm = createApm(deps);

  // Add without schedule or subject (Manual item).
  const manual = await apm.followUpAdd(REPO, { title: "  Docs search  ", question: "  Do people use it?  " });
  assert.deepEqual(manual, { ok: true, id: "fu-7", message: "Added fu-7." });
  assert.deepEqual(calls[0], ["follow-up", "add", "--title", "Docs search", "--question", "Do people use it?", "--json", "--by", "alice"]);
  assert.ok(!manual.message.includes("secret question"), "no raw CLI output in response");

  // Add with subject and custom schedule.
  const scheduled = await apm.followUpAdd(REPO, { title: "Queue delays", question: "Under 10 min?", subject: 58, at: "22:00", days: "mon,thu" });
  assert.deepEqual(scheduled, { ok: true, id: "fu-7", message: "Added fu-7." });
  assert.deepEqual(calls[1], ["follow-up", "add", "--title", "Queue delays", "--question", "Under 10 min?", "--subject", "58", "--at", "22:00", "--days", "mon,thu", "--json", "--by", "alice"]);

  // Edit schedule keeps the custom day set.
  const edited = await apm.followUpSchedule(REPO, "fu-7", { at: "09:30", days: "mon,thu" });
  assert.deepEqual(edited, { ok: true, message: "Updated schedule for fu-7." });
  assert.deepEqual(calls[2], ["follow-up", "schedule", "fu-7", "--at", "09:30", "--days", "mon,thu", "--json", "--by", "alice"]);

  // Schedule On/Off switch keeps the stored schedule.
  const turnedOff = await apm.followUpSchedule(REPO, "fu-7", { on: false });
  assert.deepEqual(turnedOff, { ok: true, message: "Turned schedule off for fu-7." });
  assert.deepEqual(calls[3], ["follow-up", "schedule", "fu-7", "--off", "--json", "--by", "alice"]);
  const turnedOn = await apm.followUpSchedule(REPO, "fu-7", { on: true });
  assert.deepEqual(turnedOn, { ok: true, message: "Turned schedule on for fu-7." });
  assert.deepEqual(calls[4], ["follow-up", "schedule", "fu-7", "--on", "--json", "--by", "alice"]);

  // Strict Zod validation rejects invalid inputs and flag injection.
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "   ", question: "Q?" }).success, false);
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "" }).success, false);
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "Q?", subject: 0 }).success, false);
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "Q?", days: "mon,thu" }).success, false, "days requires at");
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "Q?", at: "25:00", days: "daily" }).success, false);
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "Q?", at: "09:00", days: "--on" }).success, false);
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "--dry-run is broken", question: "Q?" }).success, false, "flag-like title refused");
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "--json output?" }).success, false, "flag-like question refused");
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "-x", question: "Q?" }).success, false, "short flag title refused");
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "Fix --dry-run", question: "- item check" }).success, true, "non-flag hyphen text allowed");
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "Q?", at: "09:00", days: "mon,thu" }).success, true);

  assert.equal(followUpSchedule.input.safeParse({ repo: REPO, id: "--on", on: true }).success, false);
  assert.equal(followUpSchedule.input.safeParse({ repo: REPO, id: "fu-1", at: "09:00", days: "mon", on: true }).success, false, "cannot mix at/days with on");
  assert.equal(followUpSchedule.input.safeParse({ repo: REPO, id: "fu-1", at: "09:00", days: "funday" }).success, false);
  assert.equal(followUpSchedule.input.safeParse({ repo: REPO, id: "fu-1", at: "09:00", days: "mon,thu" }).success, true);
  assert.equal(followUpSchedule.input.safeParse({ repo: REPO, id: "fu-1", on: false }).success, true);
});

test("AC-2 (#2148): day-set helpers cover Daily, Weekdays, toggles, custom set round-trip, time and subject validation", () => {
  // Daily and Weekdays shortcuts.
  const daily = applyDayPreset("daily");
  assert.equal(daily.length, 7);
  assert.equal(serializeDays(daily), "daily");
  const weekdays = applyDayPreset("weekdays");
  assert.deepEqual(weekdays, ["mon", "tue", "wed", "thu", "fri"]);
  assert.equal(serializeDays(weekdays), "mon,tue,wed,thu,fri");

  // Custom set round-trip: engine stored mon,thu expands and serializes unchanged.
  const custom = expandDays(["thu", "mon"]);
  assert.deepEqual(custom, ["mon", "thu"]);
  assert.equal(serializeDays(custom), "mon,thu");
  assert.deepEqual(expandDays(["daily"]), daily);
  assert.deepEqual(expandDays(null), daily);

  // Individual day toggle keeps week order and rejects an empty set.
  const toggled = toggleDay(custom, "wed");
  assert.deepEqual(toggled, ["mon", "wed", "thu"]);
  assert.equal(serializeDays(toggled), "mon,wed,thu");
  const removed = toggleDay(toggleDay(custom, "mon"), "thu");
  assert.deepEqual(removed, []);
  assert.equal(serializeDays(removed), null);

  // Display formatting for en and zh-CN.
  const enI18n = createI18n(CATALOGS);
  const zhI18n = createI18n(CATALOGS);
  zhI18n.setLanguage("zh-CN");
  assert.equal(formatScheduleDays(["daily"], enI18n.t), "Daily");
  assert.equal(formatScheduleDays(["mon", "tue", "wed", "thu", "fri"], enI18n.t), "Weekdays");
  assert.equal(formatScheduleDays(["mon", "thu"], enI18n.t), "Mon, Thu");
  assert.equal(formatScheduleDays(["mon", "thu"], zhI18n.t), "周一、周四");

  // Local time normalization.
  assert.equal(normalizeLocalTime("9:05"), "09:05");
  assert.equal(normalizeLocalTime("00:00"), "00:00");
  assert.equal(normalizeLocalTime("23:59"), "23:59");
  assert.equal(normalizeLocalTime("24:00"), null);
  assert.equal(normalizeLocalTime("12:60"), null);
  assert.equal(normalizeLocalTime("noon"), null);

  // Optional positive integer subject number (closed issues work by number).
  assert.deepEqual(parseSubjectNumber(""), { ok: true, value: undefined });
  assert.deepEqual(parseSubjectNumber("  58 "), { ok: true, value: 58 });
  assert.deepEqual(parseSubjectNumber("#207"), { ok: true, value: 207 });
  assert.deepEqual(parseSubjectNumber("0"), { ok: false });
  assert.deepEqual(parseSubjectNumber("-3"), { ok: false });
  assert.deepEqual(parseSubjectNumber("12a"), { ok: false });

  // CLI flag prefix guard (matches bin/cli.mjs checkArgs) and Edit schedule turns-on notice.
  assert.equal(isCliFlagText("--dry-run is broken"), true);
  assert.equal(isCliFlagText("  --json"), true);
  assert.equal(isCliFlagText("-x"), true);
  assert.equal(isCliFlagText("Fix --dry-run"), false);
  assert.equal(isCliFlagText("- bullet"), false);
  assert.equal(editScheduleTurnsOn({ scheduleOn: false }), true);
  assert.equal(editScheduleTurnsOn({ scheduleOn: true }), false);
});

test("report parts: reference links point at the selected repository, labels exist in both languages, v1 and unversioned entries stay legacy", () => {
  assert.equal(refUrl(REPO, { kind: "issue", number: 12 }), "https://github.com/acme/widgets/issues/12");
  assert.equal(refUrl(REPO, { kind: "pr", number: 7 }), "https://github.com/acme/widgets/pull/7");
  const en = createI18n(CATALOGS);
  const zh = createI18n(CATALOGS);
  zh.setLanguage("zh-CN");
  assert.equal(en.t(REF_LABEL.issue, { n: 12 }), "Open issue #12 on GitHub");
  assert.equal(en.t(REF_LABEL.pr, { n: 7 }), "Open pull request #7 on GitHub");
  assert.equal(zh.t(REF_LABEL.pr, { n: 7 }), "在 GitHub 打开 PR #7");
  for (const key of ["followUp.needsYou", "followUp.items", "followUp.metrics", "followUp.blocker", "followUp.nextStep"] as const) {
    assert.notEqual(en.t(key), key, key);
    assert.notEqual(zh.t(key), en.t(key), key);
  }
  // Only a report with `v: 2` hides its empty groups. A stored entry with no `v` reads as v1 and shows summary, changes and action.
  const [legacy] = forYouSchema.parse({ needsYou: { items: [], counts: { question: 0, approval: 0, run: 0, pr: 0 }, total: 0 }, followUps: [{ id: "fu-1", title: "t", reports: [{ at: AT, status: "done", summary: "s" }] }] }).followUps!.map((f) => f.reports[0]);
  assert.deepEqual([legacy.needsYou, legacy.items, legacy.metrics, legacy.changes, legacy.action], [[], [], [], [], null]);
  assert.equal(isV2Report(legacy), false);
  assert.equal(isV2Report({ ...legacy, v: 1 }), false);
  assert.equal(isV2Report({ ...legacy, v: 2 }), true);
  // v3 and v4 keep the structured parts of v2.
  assert.equal(isV2Report({ ...legacy, v: 3 }), true);
  assert.equal(isV2Report({ ...legacy, v: 4 }), true);
});

test("mergeHistory keeps the loaded details for a compact feed entry with the same time (#2423)", () => {
  const base = followUpReportSchema.parse({ at: AT, status: "done", v: 4, summary: "s" });
  const feed = { ...base, hasDetails: true };
  const loaded = { ...base, details: "## Long" };
  assert.equal(mergeHistory([feed], [loaded])[0].details, "## Long");
  assert.equal(mergeHistory([feed], [loaded])[0].hasDetails, true);
  // A feed entry with its own text keeps it; another time gives no text; no loaded history leaves the feed as it is.
  assert.equal(mergeHistory([{ ...feed, details: "own" }], [loaded])[0].details, "own");
  assert.equal(mergeHistory([feed], [{ ...loaded, at: "2026-01-01T00:00:00.000Z" }])[0].details, null);
  assert.equal(mergeHistory([feed], null)[0].details, null);
  assert.equal(mergeHistory([feed], [loaded]).length, 1);
});

test("The compact-feed flag survives the shared schema (#2423)", () => {
  assert.equal(followUpReportSchema.parse({ at: AT, status: "done", summary: "s", hasDetails: true }).hasDetails, true);
});

test("linkRefs links #<n> outside code, links and headings only (#2423)", () => {
  const u = (n: number) => `[#${n}](https://github.com/o/r/issues/${n})`;
  assert.equal(linkRefs("See #12 and (#13).", "o/r"), `See ${u(12)} and (${u(13)}).`);
  assert.equal(linkRefs("| #5 | x |", "o/r"), `| ${u(5)} | x |`);
  assert.equal(linkRefs("Use `#12` here", "o/r"), "Use `#12` here");
  assert.equal(linkRefs("```\n#12\n```\n#14", "o/r"), `\`\`\`\n#12\n\`\`\`\n${u(14)}`);
  assert.equal(linkRefs("[#12](https://x/y) and [PR #13](https://x/z)", "o/r"), "[#12](https://x/y) and [PR #13](https://x/z)");
  assert.equal(linkRefs("# Heading\n## Two", "o/r"), "# Heading\n## Two");
  assert.equal(linkRefs("https://x/y#12 and a#12 and ##12", "o/r"), "https://x/y#12 and a#12 and ##12");
  assert.equal(linkRefs("#12", "o/r"), u(12));
});

test("splitTables makes each GFM table its own part (#2423)", () => {
  const text = "Intro\n\n| A | B |\n| --- | ---: |\n| 1 | 2 |\n| 3 | 4 |\n\nOutro | with pipe\n```\n| X |\n| - |\n```";
  assert.deepEqual(splitTables(text), [
    { table: false, text: "Intro\n" },
    { table: true, text: "| A | B |\n| --- | ---: |\n| 1 | 2 |\n| 3 | 4 |" },
    { table: false, text: "\nOutro | with pipe\n```\n| X |\n| - |\n```" },
  ]);
  // GFM accepts one hyphen per separator cell, with or without outer pipes.
  for (const sep of ["|-|-|", "|:-|-:|", "-|-"]) {
    assert.deepEqual(splitTables(`a | b\n${sep}\n1 | 2`), [{ table: true, text: `a | b\n${sep}\n1 | 2` }], sep);
  }
  assert.deepEqual(splitTables("a | b\n-\nx"), [{ table: false, text: "a | b\n-\nx" }]);
  assert.deepEqual(splitTables("no table"), [{ table: false, text: "no table" }]);
  assert.deepEqual(splitTables(""), []);
});

test("The report shows Next step only for text", () => {
  const view = readFileSync(new URL("../client/FollowUps.tsx", import.meta.url), "utf8");
  assert.match(view, /\{it.next \? <Text .*followUp.nextStep.*\{it.next\}<\/Text> : null\}/);
  for (const v of [2, 3]) {
    const item = { ref: { kind: "pr", number: 1 }, title: "Fix", stage: "Merged", blocker: null };
    const report = { ...rep("done", AT), v };
    const limit = "x".repeat(99) + "🔴";
    const items = [{ ...item, next: null }, { ...item, next: "Check" }, { ...item, next: limit }];
    assert.deepEqual(followUpReportSchema.parse({ ...report, items }).items, items);
    for (const next of ["", limit + "x"]) {
      assert.equal(followUpReportSchema.safeParse({ ...report, items: [{ ...item, next }] }).success, false);
    }
  }
});

// A compact For you event carries only the latest report of each follow-up; the report view reads the history on demand.
const historyDeps = (inbox: () => unknown) => {
  const reads: string[] = [];
  const deps = {
    checkoutOf: async () => "/src/widgets", host: () => null, cli: async () => "done",
    read: async (_c: string, op: string) => {
      reads.push(op);
      if (op === "panel-inbox") return inbox();
      throw new Error(`unexpected read ${op}`);
    },
    checkRepo: async (r: string) => { if (r !== REPO) throw new Error(`${r} is not one of the configured repositories`); return r; },
    login: async () => "alice", nudge: () => {}, now: () => Date.parse(AT), setTimer: () => 0, clearTimer: () => {}, line: { forgetRepo: () => {} }, prs: async () => [],
    records: () => ({ bindings: new Map(), reviews: new Map() }), language: () => null,
  } as unknown as ApmDeps;
  return { deps, reads };
};

test("AC-2 (#2255): followUpReports returns the stored reports of one follow-up from the cached inbox part, and an unknown id gives none", async () => {
  const stored = [rep("on-track", "2026-12-27T09:00:00.000Z"), rep("needs-attention", "2026-12-26T09:00:00.000Z")];
  const { deps, reads } = historyDeps(() => ({ at: AT, followUps: [row({ reports: stored }), row({ id: "fu-2", reports: [] })], decisions: [], permissions: [], noVerdict: [], mergeQueue: null }));
  const apm = createApm(deps);
  const got = followUpReports.output.parse(await apm.followUpReports(REPO, "fu-1"));
  assert.deepEqual(got.reports.map((r) => r.at), stored.map((r) => r.at));
  assert.deepEqual((await apm.followUpReports(REPO, "fu-2")).reports, []);
  assert.deepEqual((await apm.followUpReports(REPO, "fu-9")).reports, []);
  assert.equal(reads.length, 1, "the three reads share one cached inbox read");
  await assert.rejects(apm.followUpReports("evil/repo", "fu-1"), /not one of the configured repositories/);
  assert.equal(followUpReports.input.safeParse({ repo: REPO, id: "bad" }).success, false);
});

test("AC-2 (#2255): followUpReports throws when the inbox read fails", async () => {
  const { deps } = historyDeps(() => { throw new Error("engine unreachable"); });
  await assert.rejects(createApm(deps).followUpReports(REPO, "fu-1"), /engine unreachable/);
});

test("AC-3, AC-5 (#2255): the history loads only for a row with exactly one report, and the feed's reports win over a loaded list", () => {
  const a = rep("on-track", "2026-12-27T09:00:00.000Z");
  const b = rep("needs-attention", "2026-12-26T09:00:00.000Z");
  const c = rep("done", "2026-12-25T09:00:00.000Z");
  // A new server sends one report: the latest shows at once, and the history loads.
  assert.equal(needsHistoryLoad({ reports: [a] }), true);
  assert.equal(needsHistoryLoad({ reports: [] }), false, "a follow-up with no report has no history to load");
  assert.equal(latestReport({ reports: [a] })?.at, a.at, "an old client reads the one report as the latest");
  // An old server sends the history in the feed: no RPC.
  assert.equal(needsHistoryLoad({ reports: [a, b, c] }), false);
  assert.deepEqual(reportsNewestFirst({ reports: mergeHistory([a, b, c], null) }).map((r) => r.at), [a, b, c].map((r) => r.at));
  // While the load runs only the feed's report shows; after it the history follows, newest first, with no duplicate.
  assert.deepEqual(mergeHistory([a], null).map((r) => r.at), [a.at]);
  assert.deepEqual(reportsNewestFirst({ reports: mergeHistory([a], [c, b, a]) }).map((r) => r.at), [a, b, c].map((r) => r.at));
  // A report newer than the loaded list (a push while the read ran) stays the latest.
  const fresh = rep("on-track", "2026-12-27T11:00:00.000Z");
  assert.deepEqual(reportsNewestFirst({ reports: mergeHistory([fresh], [a, b]) }).map((r) => r.at), [fresh, a, b].map((r) => r.at));
});

test("AC-3 (#2255): the history view shows loading, then the loaded list, and on a failed load the error with the latest report kept", () => {
  const a = rep("on-track", "2026-12-27T09:00:00.000Z");
  const b = rep("needs-attention", "2026-12-26T09:00:00.000Z");
  const f = { id: "fu-1", reports: [a] };
  const key = `${REPO}\0fu-1\0${a.at}\0${0}`;
  const base = { repo: REPO, f, key, loaded: null, failed: null };
  assert.deepEqual(historyState(base), { reports: [a], loading: true, error: null });
  const loaded = historyState({ ...base, loaded: { repo: REPO, id: "fu-1", key, reports: [a, b] } });
  assert.deepEqual(loaded, { reports: [a, b], loading: false, error: null });
  const failed = historyState({ ...base, failed: { key, error: "engine unreachable" } });
  assert.deepEqual(failed, { reports: [a], loading: false, error: "engine unreachable" });
  // Retry changes the attempt, so the old failure no longer counts and the load shows again.
  assert.deepEqual(historyState({ ...base, key: `${key}1`, failed: { key, error: "engine unreachable" } }), { reports: [a], loading: true, error: null });
  // A list loaded for another follow-up is never shown; an old server's feed row needs no load.
  assert.deepEqual(historyState({ ...base, loaded: { repo: REPO, id: "fu-2", key, reports: [b] } }).reports, [a]);
  assert.deepEqual(historyState({ ...base, f: { id: "fu-1", reports: [a, b] } }), { reports: [a, b], loading: false, error: null });
  // A follow-up with no report shows no loading row and no error, also when the RPC would fail (an older server).
  assert.deepEqual(historyState({ ...base, f: { id: "fu-1", reports: [] }, failed: { key, error: "no such RPC" } }), { reports: [], loading: false, error: null });
});

test("AC-5 (#2310): the get and edit contracts parse the record, refuse flag-like text and a bad date, and load an older record", () => {
  const edit = { repo: REPO, id: "fu-7", title: "T", question: "Q?", subject: 12, hints: ["look at x"], until: "2027-01-31" };
  assert.equal(followUpEdit.input.safeParse(edit).success, true);
  assert.equal(followUpEdit.input.safeParse({ ...edit, subject: null, hints: [], until: null }).success, true, "empty fields are null or []");
  assert.equal(followUpEdit.input.safeParse({ ...edit, title: "--json" }).success, false);
  assert.equal(followUpEdit.input.safeParse({ ...edit, question: "-x" }).success, false);
  assert.equal(followUpEdit.input.safeParse({ ...edit, hints: ["ok", "--clear-hints"] }).success, false, "flag-like hint refused");
  assert.equal(followUpEdit.input.safeParse({ ...edit, until: "31-01-2027" }).success, false, "bad date refused");
  assert.equal(followUpEdit.input.safeParse({ ...edit, subject: 0 }).success, false);
  assert.equal(followUpEdit.input.safeParse({ ...edit, id: "--on" }).success, false);
  assert.equal(followUpGet.input.safeParse({ repo: REPO, id: "fu-7" }).success, true);
  assert.equal(followUpGet.input.safeParse({ repo: REPO, id: "7" }).success, false);
  assert.deepEqual(followUpGet.output.parse({ title: "T", question: "Q", subject: 3, hints: ["h"], until: "2027-01-31", schedule: null }), { title: "T", question: "Q", subject: 3, hints: ["h"], until: "2027-01-31" });
  // A record from an older kit has no hints or until.
  assert.deepEqual(followUpGet.output.parse({ title: "T", question: "Q" }), { title: "T", question: "Q", subject: null, hints: [], until: null });
  assert.equal(followUpEdit.output.safeParse({ ok: true, message: "Updated fu-7." }).success, true);
});

test("AC-6 (#2310): followUpEditArgs sends every field, and an empty one maps to its clear flag", () => {
  assert.deepEqual(followUpEditArgs("fu-7", { title: " T ", question: " Q? ", subject: 12, hints: ["a", " b "], until: "2027-01-31" }),
    ["follow-up", "edit", "fu-7", "--title", "T", "--question", "Q?", "--subject", "12", "--hint", "a", "--hint", "b", "--until", "2027-01-31", "--json"]);
  assert.deepEqual(followUpEditArgs("fu-7", { title: "T", question: "Q", subject: null, hints: [], until: null }),
    ["follow-up", "edit", "fu-7", "--title", "T", "--question", "Q", "--no-subject", "--clear-hints", "--no-until", "--json"]);
});

test("AC-1, AC-2, AC-3 (#2310): followUpGet reads show --json and followUpEdit runs one edit command with a concise message", async () => {
  const calls: string[][] = [];
  let refuse = "";
  const deps = {
    checkoutOf: async () => "/src/widgets", host: () => null, nudge: () => {}, checkRepo: async (r: string) => r, login: async () => "alice",
    cli: async (_c: string, args: string[]) => {
      calls.push(args);
      if (refuse) throw new Error(refuse);
      if (args[1] === "show") return JSON.stringify({ id: "fu-7", title: "T", question: "secret question" });
      return JSON.stringify({ id: "fu-7", question: "secret question" });
    },
    line: { forgetRepo: () => {} }, setTimer: () => 0, clearTimer: () => {}, now: () => 0,
    records: () => ({ bindings: new Map(), reviews: new Map() }), language: () => null,
  } as unknown as ApmDeps;
  const apm = createApm(deps);
  const rec = await apm.followUpGet(REPO, "fu-7");
  assert.deepEqual(rec, { title: "T", question: "secret question", subject: null, hints: [], until: null });
  assert.deepEqual(calls[0], ["follow-up", "show", "fu-7", "--json"]);
  const saved = await apm.followUpEdit(REPO, "fu-7", { title: "T", question: "Q", subject: null, hints: [], until: null });
  assert.deepEqual(saved, { ok: true, message: "Updated fu-7." });
  assert.deepEqual(calls[1], ["follow-up", "edit", "fu-7", "--title", "T", "--question", "Q", "--no-subject", "--clear-hints", "--no-until", "--json", "--by", "alice"]);
  // The two refusals of a real older kit: the unknown clear flag (an empty field), and the usage line (every field filled).
  const oldKit = "This apm-flow has no follow-up edit. Update apm-flow.";
  refuse = "follow-up: unknown flag --no-subject (put `--` before a value that starts with -)";
  await assert.rejects(apm.followUpEdit(REPO, "fu-7", { title: "T", question: "Q", subject: null, hints: [], until: null }), { message: oldKit });
  refuse = "Usage:";
  await assert.rejects(apm.followUpEdit(REPO, "fu-7", { title: "T", question: "Q", subject: 3, hints: ["h"], until: "2027-01-31" }), { message: oldKit });
  // Any other refusal passes through unchanged.
  refuse = "apm-flow follow-up edit: no follow-up fu-9";
  await assert.rejects(apm.followUpEdit(REPO, "fu-9", { title: "T", question: "Q", subject: null, hints: [], until: null }), { message: refuse });
});

test("AC-5 (#2310): the sheet helpers drop blank hint lines and read an empty end date as none", () => {
  assert.deepEqual(parseHintLines("a\n\n  b  \n \n"), ["a", "b"]);
  assert.deepEqual(parseHintLines(""), []);
  // Untouched hints go back as stored, so a stored hint with a line break stays one hint; a typed box is split into lines.
  assert.deepEqual(hintsToSend(["check CI\nthen ping", "b"], undefined), ["check CI\nthen ping", "b"]);
  assert.deepEqual(hintsToSend(["check CI\nthen ping"], "a\nb"), ["a", "b"]);
  assert.deepEqual(hintsToSend(["x"], ""), []);
  // A value of exactly `--` is refused by the CLI parser, so the sheet and both write contracts refuse it first.
  assert.equal(isCliFlagText("--"), true);
  assert.equal(followUpEdit.input.safeParse({ repo: REPO, id: "fu-7", title: "--", question: "Q", subject: null, hints: [], until: null }).success, false);
  assert.equal(followUpEdit.input.safeParse({ repo: REPO, id: "fu-7", title: "T", question: "Q", subject: null, hints: ["--"], until: null }).success, false);
  assert.equal(followUpAdd.input.safeParse({ repo: REPO, title: "T", question: "--" }).success, false);
  assert.deepEqual(parseUntilDate(""), { ok: true, value: null });
  assert.deepEqual(parseUntilDate(" 2027-01-31 "), { ok: true, value: "2027-01-31" });
  assert.deepEqual(parseUntilDate("2027-01-31"), { ok: true, value: "2027-01-31" });
  assert.deepEqual(parseUntilDate("2027-02-30"), { ok: false }, "a date that does not exist is refused");
  assert.deepEqual(parseUntilDate("27-1-31"), { ok: false });
});

test("report and due times show in the board zone (#2384)", () => {
  const at = "2026-12-19T16:30:00Z"; // Dec 20 01:30 in Tokyo, Dec 19 11:30 in New York
  assert.match(whenText(at, "Asia/Tokyo"), /20.*01:30|01:30.*20/);
  assert.match(whenText(at, "America/New_York"), /19.*11:30|11:30.*19/);
  assert.match(clockText(at, "Asia/Tokyo"), /01:30/);
  assert.equal(clockText(at, "UTC"), new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }));
  // No zone from the server: the zone of the runtime, as before.
  assert.equal(whenText(at), new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }));
  assert.equal(clockText(at), new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }));
});

test("report times follow the board language, not the host locale (#2526)", () => {
  const at = "2026-12-19T16:30:00Z";
  assert.match(whenText(at, "UTC", "en-US"), /Dec/);
  assert.doesNotMatch(whenText(at, "UTC", "en-US"), /[\u4e00-\u9fff]/);
  assert.match(whenText(at, "UTC", "zh-CN"), /月/);
  assert.match(clockText(at, "UTC", "en-US"), /PM|AM/);
  assert.doesNotMatch(clockText(at, "UTC", "zh-CN"), /AM|PM/);
});

test("The rewrite proposal shows as a line diff and runs the checks of a manual edit", () => {
  assert.deepEqual(lineDiff("a\nb\nc", "a\nx\nc"), [{ kind: "same", text: "a" }, { kind: "del", text: "b" }, { kind: "add", text: "x" }, { kind: "same", text: "c" }]);
  assert.deepEqual(lineDiff("", "a"), [{ kind: "add", text: "a" }]);
  assert.deepEqual(lineDiff("a", ""), [{ kind: "del", text: "a" }]);
  assert.equal(diffChanged(lineDiff("a\nb", "a\nb")), false);
  assert.equal(diffChanged(lineDiff("a", "b")), true);
  assert.equal(proposalProblem({ question: "Check CI", hints: ["a"] }), null);
  assert.equal(proposalProblem({ question: "  ", hints: [] }), "questionRequired");
  assert.equal(proposalProblem({ question: "--json", hints: [] }), "flagPrefix");
  assert.equal(proposalProblem({ question: "ok", hints: ["fine", "-x"] }), "flagPrefix");
});

test("Accept fills the typed draft; Discard after Accept restores the draft from before and keeps the other fields", () => {
  const proposal = { question: "New question", hints: ["a", "b"] };
  // Nothing typed before: Accept sets both fields; Discard removes them, so the stored text shows again.
  type Draft = { title?: string; question?: string; hints?: string };
  const accepted = acceptProposal<Draft>({ title: "T" }, proposal);
  assert.deepEqual(accepted, { title: "T", question: "New question", hints: "a\nb" });
  assert.deepEqual(restoreDraft(accepted, {}), { title: "T" });
  // The user had typed a question before: Discard puts that text back, and a title edited after Accept stays.
  const typed = acceptProposal<Draft>({ question: "My edit" }, proposal);
  assert.deepEqual(restoreDraft({ ...typed, title: "Later" }, { question: "My edit" }), { title: "Later", question: "My edit" });
  // An empty hints list is a typed empty text, not an untyped field.
  assert.equal(acceptProposal<Draft>({}, { question: "q", hints: [] }).hints, "");
});
