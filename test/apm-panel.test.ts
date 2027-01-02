// The APM status panel (docs/architecture-v2/06, docs/design.md section 9): the server's reads and writes through
// the bundled apm-flow (server/apm.ts, with fakes), and the pure view steps the client draws from (shared/panel.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { createApm, FALLBACK_MS, feedHandler, inboxCount, LAST_READ_MAX_MS, partOf, PUSH_MS, READ_TTL_MS, refusalOf, sidebarHandler, sidebarOf, subscribeLoop, type ApmDeps } from "../server/apm.ts";
import { carriesDiagnostics } from "../client/task-brief.ts";
import { fallbackArgs } from "../server/apm-worker.ts";
import { ENGLISH, renderMessage, type Translate } from "../shared/i18n/render.mjs";
import { panelSupervisorMode, type LiveSidebar } from "../shared/panel.ts";
import { createLineReader } from "../server/line.ts";
import { t } from "../client/i18n/index.ts";
import { localDayStart, otherRepoNeeds, sidebarView } from "../client/sidebarView.ts";
import { readDay, reportDayStart, shownSummary, staleDay, takesEvent } from "../client/report-day.ts";
import { classifyForYou } from "../shared/for-you.mjs";
import { createRunsTracker, type FetchRunsSections, type PageResult, type SectionsSnap } from "../client/runsSections.ts";
import { configExplain, decideRpc, engineStatus, forYouFeed, inbox, notifyLog, outboxList, profileDiff, queuedJobsFor, quotaHistory, runsFeed, runtimeFeed, startWork, workClose, workHandback, workHandbackCheck, workHandoff, workPause, workResume } from "../shared/contracts.ts";
import {
  canCancel, canStepDown, capacityOverride, capacityRows, stepMin, stepText, stepValue, eventText, changeErrors, attentionLabelCount, clock, configRows, engineHeader, filterRuns, formatNonBlockingWait, isCurrent, joinPage, livePanelSchema, needsAttention, panelSchema, parseNonBlockingWait, providerWord, rowOfRecord, runsFeedSchema, runtimeFeedSchema, runtimeEntrySchema, runtimeWhat, holdRelease, holdWho, splitHolds, startedByText, groupOf, inboxItems, overrideUntil, parseValue, runPill, runSlots, slotRuns, endedRuns, runCaption, slotWhere, cellPlan, runsEmpty, sourceBadge, userWaitSuspendedRuns,
  untilText, decisionSchema, engineStatusSchema, handbackCheckResultSchema, holdMeta, holdTitle, HOLD_STAGES, inboxSchema, mergeEntrySchema, prCardMeta, mergeQueueSchema, runsPageSchema, type EngineStatus, type Inbox, type MergeEntry, type MergeQueue, type Panel, type RunRow,
} from "../shared/panel.ts";

import { engineChips, parseProviderReason, shownChips } from "../shared/engine-chips.ts";
import { engineHeadSchema } from "../shared/agents-line.ts";
import { HEARTBEAT_MS } from "../shared/heartbeat.ts";
import { createFeedReceiver, isDelta } from "../shared/feed-delta.ts";
import { forYouFeedSchema } from "../shared/panel.ts";
import type { ZodType } from "zod";

// The flag table has no type declarations; only the flags of `engine permission` are needed here.
const flagsModule: string = "../workflow/lib/cli-flags.mjs";
const { FLAGS } = (await import(flagsModule)) as { FLAGS: Record<string, Record<string, boolean>> };

const NOW = Date.parse("2026-12-06T10:00:00Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const run = (over: Partial<RunRow> = {}): RunRow => ({
  run: "r1", role: "implementer", phase: "implement", ref: { issue: 98, pr: null }, state: "running", attempt: 1, provider: "codebuddy", model: "v4-pro",
  startedBy: { kind: "engine" }, times: { admitted: iso(60_000), updated: iso(1000) }, note: null, agentId: "a1", result: null, delivery: null, routed: null, ...over,
});

// `live` marks a fixture as a live panel read (`engine panel --live --json`): the live schema accepts it, and the
// shared feed functions read the same fields from it as from a full read.
const panel = (over: Partial<Panel> & { live?: boolean } = {}): Panel => ({
  at: iso(0), health: { host: "mira", lastTick: iso(12_000), durationMs: 900, error: null, intervalSeconds: 30 }, stale: false,
  supervisor: { id: "o1", host: "mira", since: iso(3600_000), seen: iso(60_000), agentId: "agent-o", online: true },
  preflight: { at: iso(0), failed: [] }, profile: { name: "codebuddy-only", overrides: 2 }, runtime: [], runtimeError: null,
  decisions: [], permissions: [], noVerdict: [], toApprove: [], mergeQueue: null, runs: [run()], runsTotal: 1, runsMore: 0, runsCursor: null, day: { opened: [], merged: [] }, attention: 0,
  capacity: [{ role: "implementer", active: 1, max: 3 }], providers: [{ name: "codebuddy", allowed: true, running: [], pause: null, quota: null }], queue: 0, queued: [], signals: 0, promotions: [], relays: [], narrative: null, outbox: [], watch: { at: null, digest: null, facts: [] }, models: [], ...over,
});

// The part of a live panel that `engine panel --live --part <name>` prints (workflow/lib/engine/panel.mjs), cut from a full
// fixture. The fixtures hold whole panels; the engine side's slicing has its own tests (test/workflow-engine-panel.test.mjs).
function partJson(op: string, p: Panel): unknown {
  const live = p.runs.filter((r) => ["queued", "starting", "running", "waiting"].includes(r.state)).length;
  const pick = (keys: string[]) => Object.fromEntries(keys.filter((k) => k in p).map((k) => [k, (p as Record<string, unknown>)[k]]));
  if (op === "panel-status") return { ...pick(["at", "health", "stale", "alerts", "supervisorMode", "supervisorDeadLetters", "supervisor", "nonBlocking", "preflight", "profile", "runtime", "narrative", "outbox", "watch", "models", "decisions", "permissions", "mergeQueue", "attention", "capacity", "providers", "queue"]), liveRuns: live };
  if (op === "panel-inbox") return pick(["at", "decisions", "permissions", "noVerdict", "mergeQueue"]);
  if (op === "panel-runs") return pick(["at", "runs", "runsTotal", "runsMore", "runsCursor", "queued"]);
  if (op === "panel-runtime") return pick(["at", "runtime", "runtimeError"]);
  return {
    at: p.at, stale: p.stale, paused: p.runtime.some((e) => e.kind === "pause" && !e.provider && !e.expired), supervisorMode: panelSupervisorMode(p), supervisorOnline: Boolean(p.supervisor?.online),
    decisions: p.decisions.length, supervisorDecisions: p.decisions.filter((d) => d.notifySupervisor !== false).length, toApprove: p.toApprove.length, runs: live, day: p.day,
  };
}

// A `read` that prints what the one-shot fallback would, through the given fake CLI. A fake that answers with a whole
// panel is cut into the part the op asks for.
const readVia = (cli: ApmDeps["cli"]): ApmDeps["read"] => async (checkout, op, args) => {
  const json = JSON.parse(await cli(checkout, fallbackArgs(op, args)));
  return op.startsWith("panel-") && op !== "panel-live" && json && typeof json === "object" && "runs" in json && "toApprove" in json ? partJson(op, json) : json;
};

function fakes(over: Partial<ApmDeps> = {}) {
  const calls: { checkout: string; args: string[] }[] = [];
  const timers: (() => void)[] = [];
  let nudged = 0;
  const outputs: Record<string, unknown> = { "engine panel --live --json": panel({ live: true }) };
  const deps: ApmDeps = {
    checkoutOf: async (repo) => (repo === "acme/widgets" ? "/src/widgets" : null),
    host: () => ({ checkout: "/src/widgets", running: false, lastTick: NOW - 12_000, error: null }),
    cli: async (checkout, args) => {
      calls.push({ checkout, args });
      // `--part <name>` prints a part of the live panel: the fake holds the whole panel and `readVia` cuts the part.
      const key = args.filter((a, i) => !(a === "--by" || args[i - 1] === "--by" || a === "--part" || args[i - 1] === "--part")).join(" ");
      return key in outputs ? JSON.stringify(outputs[key]) : "done";
    },
    // The worker's stand-in: the same JSON the one-shot fallback would print, through the fake CLI.
    read: (checkout, op, args) => readVia((c, a) => deps.cli(c, a))(checkout, op, args),
    checkRepo: async (repo) => {
      if (!["acme/widgets", "acme/empty"].includes(repo)) throw new Error(`${repo} is not one of the configured repositories.`);
      return repo;
    },
    // No GitHub: a test of the merged page gives its own `gh`.
    gh: async () => { throw new Error("no gh in this test"); },
    login: async () => "alice",
    nudge: () => void nudged++,
    now: () => NOW,
    setTimer: (fn) => (timers.push(fn), timers.length),
    clearTimer: () => {},
    // No state directory: the line reader answers through the CLI (the fallback).
    line: createLineReader({ stateDir: () => null, read: () => null, identity: () => null, snapshot: () => null, log: () => {}, cli: async (repo, args) => JSON.parse(await deps.cli((await deps.checkoutOf(repo))!, args)), now: () => NOW }),
    prs: async () => [],
    records: () => ({ bindings: new Map(), reviews: new Map() }),
    // No preferences file: English, as the board gives when none is saved.
    language: () => null,
    ...over,
  };
  return { deps, calls, outputs, timers, nudges: () => nudged };
}

test("apm server: every write checks the repository, runs the CLI in the checkout with --by <gh login>, then nudges", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  await assert.rejects(apm.retry("evil/repo", "r1"), /not one of the configured repositories/);
  assert.equal(f.calls.length, 0);
  await apm.permission("acme/widgets", "r1", "req-1", "always");
  await apm.decide("acme/widgets", "d-17", "A", "after rebase");
  await apm.pause("acme/widgets", { pause: true });
  await apm.pause("acme/widgets", { provider: "claude", pause: false });
  await apm.extend("acme/widgets", "override-1", "1h");
  assert.deepEqual(f.calls.map((c) => [c.checkout, c.args.join(" ")]), [
    ["/src/widgets", "engine permission r1 req-1 always --by alice"],
    ["/src/widgets", "decide d-17 A --note after rebase --by alice"],
    ["/src/widgets", "pause --reason paused from the board --by alice"],
    ["/src/widgets", "resume --provider claude --by alice"],
    ["/src/widgets", "runtime extend override-1 --for 1h --by alice"],
  ]);
  assert.equal(f.nudges(), 5);
  await assert.rejects(apm.cancel("acme/empty", "r1"), /No checkout of acme\/empty/);
});

test("apm server: decide adds --pattern only when a pattern is set, and decideRpc takes it as optional", async () => {
  assert.equal(decideRpc.input.safeParse({ repo: "acme/widgets", id: "d-1", option: "allow" }).success, true);
  assert.deepEqual(decideRpc.input.parse({ repo: "acme/widgets", id: "d-1", option: "allow", pattern: "git fetch *" }).pattern, "git fetch *");
  const f = fakes();
  const apm = createApm(f.deps);
  await apm.decide("acme/widgets", "d-1", "allow", undefined, "uv run pytest *");
  await apm.decide("acme/widgets", "d-1", "ignore");
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["decide", "d-1", "allow", "--pattern", "uv run pytest *", "--by", "alice"],
    ["decide", "d-1", "ignore", "--by", "alice"],
  ]);
  for (const c of f.calls) for (const a of c.args.filter((x) => x.startsWith("--"))) assert.ok(a in FLAGS.decide, `decide does not accept ${a}`);
});

test("apm server: pause, resume and close run `apm-flow work` with --by; close needs a reason", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  await assert.rejects(apm.closeWork("acme/widgets", 7, "  "), /needs a reason/);
  assert.equal(f.calls.length, 0);
  await apm.pauseWork("acme/widgets", 7);
  await apm.pauseWork("acme/widgets", 7, " release freeze ");
  await apm.resumeWork("acme/widgets", 7);
  await apm.closeWork("acme/widgets", 7, " superseded by #9 ");
  assert.deepEqual(f.calls.map((c) => c.args.join(" ")), [
    "work pause 7 --by alice",
    "work pause 7 --reason release freeze --by alice",
    "work resume 7 --by alice",
    "work close 7 --reason superseded by #9 --by alice",
  ]);
  assert.equal(f.nudges(), 4);
  assert.equal(workClose.input.safeParse({ repo: "acme/widgets", issue: 7, reason: "  " }).success, false);
  assert.equal(workClose.input.safeParse({ repo: "acme/widgets", issue: 7, reason: "done" }).success, true);
  assert.equal(workClose.name, "apm.work.close");
  assert.equal(workPause.name, "apm.work.pause");
  assert.equal(workResume.name, "apm.work.resume");
  assert.equal(workHandoff.name, "apm.work.handoff");
});

test("apm server: handoffIssue moves one issue, refreshes on already-started race, and throws real errors (#2647)", async () => {
  const cliCalls: string[][] = [];
  const f = fakes({
    cli: async (_cwd, args) => {
      cliCalls.push(args);
      if (args.includes("--to") && args.includes("codex")) return "#2600: claude -> codex\n";
      if (args.includes("--to") && args.includes("started")) {
        throw Object.assign(new Error("#2600 is pinned to claude (out of quota), but nothing waits on it: a turn is running"), { code: "NOT_STUCK" });
      }
      if (args.includes("--to") && args.includes("ready")) {
        throw new Error("#2600 is pinned to claude, which can take work; nothing to hand off");
      }
      throw Object.assign(new Error("dispatch is paused (freeze); hand-offs wait until the pause ends"), { code: "PAUSED" });
    },
  });
  const apm = createApm(f.deps);
  const moved = await apm.handoffIssue("acme/widgets", 2600, "codex");
  assert.deepEqual(moved, { ok: true, moved: true, message: "#2600: claude -> codex" });
  assert.equal(cliCalls[0].join(" "), "engine handoff --issue 2600 --to codex --yes --by alice");

  const started = await apm.handoffIssue("acme/widgets", 2600, "started");
  assert.equal(started.ok, true);
  assert.equal(started.moved, false);
  assert.deepEqual(started.msg, { key: "kit.server.handoff.already-started", vars: { issue: 2600 } });

  const notWaiting = await apm.handoffIssue("acme/widgets", 2600, "ready");
  assert.equal(notWaiting.ok, true);
  assert.equal(notWaiting.moved, false);
  assert.deepEqual(notWaiting.msg, { key: "kit.server.handoff.not-waiting", vars: { issue: 2600 } });

  await assert.rejects(apm.handoffIssue("acme/widgets", 2600, "other"), /dispatch is paused/);
  assert.equal(f.nudges(), 4);
});

const handbackOut = {
  ok: false, agent: null, refused: [], missing: ["screenshots: Before and After"], state: { problems: [], issue: 7, pr: 12 }, actions: ["set PendingReview on #7 and PR #12"],
  suggestions: [{ option: "agent-a1", agentId: "a1", title: "my session" }],
};

test("apm server: hand back checks through `work handback --check --json` and writes with --agent, --no-agent or --anyway", async () => {
  const f = fakes();
  f.outputs["work handback 7 --check --json --no-agent"] = handbackOut;
  const apm = createApm(f.deps);
  const check = await apm.handbackCheck("acme/widgets", 7);
  assert.deepEqual(handbackCheckResultSchema.parse(check), { engine: true, ...handbackOut });
  await apm.handback("acme/widgets", 7, {});
  await apm.handback("acme/widgets", 7, { agent: " a1 " });
  await apm.handback("acme/widgets", 7, { agent: "a1", anyway: true });
  assert.deepEqual(f.calls.map((c) => c.args.join(" ")), [
    "work handback 7 --check --json --no-agent",
    "work handback 7 --no-agent --by alice",
    "work handback 7 --agent a1 --by alice",
    "work handback 7 --agent a1 --anyway --by alice",
  ]);
  assert.equal(workHandbackCheck.name, "apm.work.handback.check");
  assert.equal(workHandback.name, "apm.work.handback");
  assert.equal(workHandback.input.safeParse({ repo: "acme/widgets", number: 7, agent: "a1", anyway: true }).success, true);
});

test("apm server: with no engine on this host the hand-back check answers engine:false and runs nothing", async () => {
  const f = fakes({ host: () => null });
  const apm = createApm(f.deps);
  assert.deepEqual(await apm.handbackCheck("acme/widgets", 7), { engine: false });
  assert.equal(f.calls.length, 0);
});

test("apm server: a refused hand-back throws the CLI's refused, state and missing lines", async () => {
  const stderr = "refused: agent a9 is archived\nstate: #7 is Blocked: resolve or resume it first\nmissing: screenshots\nfix the PR body, or run again with --anyway\n";
  const f = fakes({ cli: async () => { throw Object.assign(new Error("fix the PR body, or run again with --anyway"), { stdout: "", stderr }); } });
  const apm = createApm(f.deps);
  await assert.rejects(apm.handback("acme/widgets", 7, { agent: "a9" }), { message: "agent a9 is archived; #7 is Blocked: resolve or resume it first; screenshots" });
  assert.equal(refusalOf(new Error("boom")), "boom");
});

test("apm server: config writes are validated with the shared schema before the CLI runs", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  await assert.rejects(apm.save("acme/widgets", "fast", { "engine.intervalSeconds": 1 }), /intervalSeconds/);
  await assert.rejects(apm.save("acme/widgets", "fast", { branchPrefix: "x/" }), /repository fact/);
  await assert.rejects(apm.override("acme/widgets", "no.such", 1, "2h", "why"), /not a config key/);
  assert.equal(f.calls.length, 0);
  await apm.save("acme/widgets", "fast", { "dispatch.capacity.implementer": 1, "quota.enabled": null });
  await apm.override("acme/widgets", "dispatch.capacity.implementer", 1, "2h", "land one at a time");
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["profile", "edit", "fast", "--changes", JSON.stringify({ "dispatch.capacity.implementer": 1, "quota.enabled": null }), "--by", "alice"],
    ["override", "add", "dispatch.capacity.implementer", "1", "--for", "2h", "--reason", "land one at a time", "--by", "alice"],
  ]);
});

test("apm server: a subscription pushes its part now, after a write, and stops when aborted; reads are shared", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  const pushed: unknown[] = [];
  const inboxPushed: unknown[] = [];
  const ctl = new AbortController();
  await apm.watch("acme/widgets", "status", (e) => void pushed.push(e), ctl.signal);
  await apm.watch("acme/widgets", "inbox", (e) => void inboxPushed.push(e), ctl.signal);
  assert.deepEqual(f.calls.filter((c) => c.args[1] === "panel").map((c) => c.args.join(" ")), ["engine panel --live --part status --json", "engine panel --live --part inbox --json"], "each part reads only its own part, once");
  const s = pushed[0] as EngineStatus;
  assert.deepEqual([s.panel?.profile.name, s.counts.runs, s.counts.waits], ["codebuddy-only", 1, 0]);
  f.outputs["engine panel --live --json"] = panel({ live: true, decisions: [{ id: "d-1", kind: "stalled", question: "Retry?", facts: null, options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds" }], ref: { pr: 137 }, run: null, at: iso(0), maintainerOnly: false, recommendation: null }] });
  await apm.decide("acme/widgets", "d-0", "retry");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((pushed.at(-1) as EngineStatus).counts.waits, 1);
  assert.equal(inboxPushed.length, 2);
  ctl.abort();
  f.outputs["engine panel --live --json"] = panel({ live: true });
  await apm.decide("acme/widgets", "d-1", "A");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(inboxPushed.length, 2, "nothing after abort");
  await assert.rejects(apm.watch("evil/repo", "status", () => {}, new AbortController().signal), /not one of/);
});

test("apm server: changed(repo) immediately pushes updated state to all panel and sidebar subscriptions without waiting for PUSH_MS", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  const statusEvents: unknown[] = [];
  const inboxEvents: unknown[] = [];
  const runsEvents: unknown[] = [];
  const runtimeEvents: unknown[] = [];
  const sidebarEvents: unknown[] = [];
  const ctl = new AbortController();
  await apm.watch("acme/widgets", "status", (e) => void statusEvents.push(e), ctl.signal);
  await apm.watch("acme/widgets", "inbox", (e) => void inboxEvents.push(e), ctl.signal);
  await apm.watch("acme/widgets", "runs", (e) => void runsEvents.push(e), ctl.signal);
  await apm.watch("acme/widgets", "runtime", (e) => void runtimeEvents.push(e), ctl.signal);
  await apm.watchSidebar(["acme/widgets"], NOW - 3600_000, (e) => void sidebarEvents.push(e), ctl.signal);

  assert.equal(statusEvents.length, 1);
  assert.equal(inboxEvents.length, 1);
  assert.equal(runsEvents.length, 1);
  assert.equal(runtimeEvents.length, 1);
  assert.equal(sidebarEvents.length, 1);

  f.outputs["engine panel --live --json"] = panel({
    live: true,
    decisions: [{ id: "d-2", kind: "stalled", question: "Retry?", facts: null, options: [{ id: "retry", label: "Retry", effect: "runs again" }], ref: { pr: 42 }, run: null, at: iso(0), maintainerOnly: false, recommendation: null }],
    runs: [run({ run: "r2", ref: { issue: 99, pr: null } })],
    runtime: [{ id: "rt-1", kind: "pause", provider: "codebuddy", reason: "test", by: "alice", at: iso(0), until: null }],
  });

  // No timer is fired: changed(repo) pushes immediately.
  apm.changed("acme/widgets");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(statusEvents.length, 2);
  assert.equal((statusEvents.at(-1) as EngineStatus).counts.waits, 1);
  assert.equal(inboxEvents.length, 2);
  assert.equal(runsEvents.length, 2);
  assert.equal(runtimeEvents.length, 2);
  assert.equal(sidebarEvents.length, 2);

  // Case-insensitive repo matching: origin-remote casing still clears caches and notifies subscriptions.
  f.outputs["engine panel --live --json"] = panel({ live: true, decisions: [] });
  apm.changed("ACME/Widgets");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(statusEvents.length, 3);
  assert.equal((statusEvents.at(-1) as EngineStatus).counts.waits, 0);
  assert.equal(inboxEvents.length, 3);
  assert.equal(sidebarEvents.length, 3);
  ctl.abort();
});

test("apm server: a panel whose output only differs in its read time is not parsed again; a changed one is (#656)", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  const first = await apm.read("acme/widgets", "status", true);
  f.outputs["engine panel --live --json"] = panel({ live: true, at: iso(-5000) });
  const same = await apm.read("acme/widgets", "status", true);
  assert.equal(same.panel, first.panel, "the parsed panel is reused");
  f.outputs["engine panel --live --json"] = panel({ live: true, at: iso(-9000), queue: 3 });
  const changed = await apm.read("acme/widgets", "status", true);
  assert.notEqual(changed.panel, first.panel);
  assert.equal(changed.panel?.queue, 3);
});

test("a run's registry record opens the run sheet as a row, for a run the feed does not carry (#656)", () => {
  const record = { v: 2, run: "old1", role: "verifier", phase: "verify", ref: { issue: 4, pr: 9 }, state: "recorded", attempt: 2, provider: "codex", model: null, startedBy: { kind: "engine" }, backend: { kind: "paseo", agentId: "agent-9" }, times: { admitted: iso(5000), updated: iso(1000) }, result: { status: "pass" }, delivery: { source: "comment" } };
  const row = rowOfRecord(record);
  assert.deepEqual([row?.run, row?.agentId, row?.result, row?.delivery?.source], ["old1", "agent-9", { status: "pass", summary: null }, "comment"]);
  assert.equal(rowOfRecord({ run: 5 }), null);
});

test("apm server: runsPage reads the next page of the window through engine runs --rows (#656)", async () => {
  const f = fakes();
  f.outputs["engine runs --rows --json --all --since 24h --before f49 --limit 50"] = { runs: [run({ run: "f50" })], more: 3, cursor: "f50" };
  const page = await createApm(f.deps).runsPage("acme/widgets", "f49");
  assert.deepEqual([page.runs.map((r) => r.run), page.more, page.cursor], [["f50"], 3, "f50"]);
  await assert.rejects(createApm(f.deps).runsPage("evil/repo", "f49"), /not one of/);
});

test("apm server: runsPage reads the first page with no before and omits --before; attentionPage reads the attention rows (#1303)", async () => {
  const f = fakes();
  f.outputs["engine runs --rows --json --all --since 24h --limit 50"] = { runs: [], more: 0, cursor: null, restarted: false };
  const first = await createApm(f.deps).runsPage("acme/widgets");
  assert.deepEqual([first.more, first.cursor, first.restarted], [0, null, false]);
  f.outputs["engine runs --rows --json --attention --limit 50"] = { runs: [run({ run: "w1" })], more: 0, cursor: "w1", restarted: false };
  const attention = await createApm(f.deps).attentionPage("acme/widgets");
  assert.deepEqual(attention.runs.map((r) => r.run), ["w1"]);
  f.outputs["engine runs --rows --json --attention --before w1 --limit 50"] = { runs: [], more: 0, cursor: null, restarted: false };
  assert.deepEqual((await createApm(f.deps).attentionPage("acme/widgets", "w1")).cursor, null);
  await assert.rejects(createApm(f.deps).attentionPage("evil/repo"), /not one of/);
});

test("apm server: runsPage compacts rows (passing runsPageSchema, carriesDiagnostics false) and caches for READ_TTL_MS with changed/forgetRepo invalidation (#2450)", async () => {
  let now = NOW;
  const f = fakes({ now: () => now });
  const raw = run({
    run: "f1",
    note: null,
    agentId: null,
    delivery: { source: "comment", checked: { ok: true }, lastError: null, publishError: null, evidence: [{ at: iso(1000), seconds: 2, text: "hi", error: null }] },
    denials: [{ shape: "git push", rule: "deny" }],
  });
  f.outputs["engine runs --rows --json --all --since 24h --limit 50"] = { runs: [raw], more: 0, cursor: "f1", restarted: false };
  f.outputs["engine runs --rows --json --attention --limit 50"] = { runs: [], more: 0, cursor: null, restarted: false };
  const apm = createApm(f.deps);
  const page = await apm.runsPage("acme/widgets");
  const wire = page.runs[0] as unknown as Record<string, unknown>;
  assert.equal("note" in wire, false, "null fields stripped");
  assert.equal("denials" in wire, false, "denials stripped");
  assert.equal("evidence" in (wire.delivery as Record<string, unknown>), false, "delivery.evidence stripped");
  assert.equal("checked" in (wire.delivery as Record<string, unknown>), false, "delivery.checked stripped");
  const reparsed = runsPageSchema.parse(page);
  assert.equal(carriesDiagnostics(reparsed.runs[0]), false, "TaskBrief fetches full diagnostics on demand via apm.run.get");
  // Cache hit inside READ_TTL_MS for both runsPage and attentionPage.
  await apm.runsPage("acme/widgets");
  await apm.attentionPage("acme/widgets");
  await apm.attentionPage("acme/widgets");
  assert.equal(f.calls.length, 2, "one worker call each inside READ_TTL_MS");
  // changed(repo) clears both caches.
  apm.changed("acme/widgets");
  await apm.runsPage("acme/widgets");
  await apm.attentionPage("acme/widgets");
  assert.equal(f.calls.length, 4, "changed invalidates cached pages");
  // forgetRepo(repo) clears both caches.
  apm.forgetRepo("acme/widgets");
  await apm.runsPage("acme/widgets");
  assert.equal(f.calls.length, 5, "forgetRepo invalidates cached pages");
  // Expiry after READ_TTL_MS reads again.
  now += READ_TTL_MS;
  await apm.runsPage("acme/widgets");
  assert.equal(f.calls.length, 6, "expired page reads again");
});

test("apm server: cached runsPage and attentionPage still run checkRepo on cache hits (#2450)", async () => {
  let allowed = "Acme/Widgets";
  const f = fakes({
    checkoutOf: async () => "/work/acme",
    checkRepo: async (repo) => {
      if (repo !== allowed) throw new Error(`${repo} is not one of the configured repositories.`);
    },
  });
  f.outputs["engine runs --rows --json --all --since 24h --limit 50"] = { runs: [run({ run: "f1" })], more: 0, cursor: "f1", restarted: false };
  f.outputs["engine runs --rows --json --attention --limit 50"] = { runs: [run({ run: "w1" })], more: 0, cursor: "w1", restarted: false };
  const apm = createApm(f.deps);
  await apm.runsPage("Acme/Widgets");
  await apm.attentionPage("Acme/Widgets");
  assert.equal(f.calls.length, 2);
  // Settings renames Acme/Widgets to acme/widgets without calling forgetRepo (case-equal).
  allowed = "acme/widgets";
  await assert.rejects(apm.runsPage("Acme/Widgets"), /not one of/);
  await assert.rejects(apm.attentionPage("Acme/Widgets"), /not one of/);
  assert.equal(f.calls.length, 2, "rejected before worker read");
});

const LINE_RANGE = { from: "2026-12-10", to: "2026-12-18" };

test("apm server: lineAt reads the live engine line at now through the read-only CLI and parses it with the shared schema (#1030)", async () => {
  const f = fakes();
  // The board has no replay: the server folds the line at its own clock, the caller names only the repository.
  const at = new Date(NOW).toISOString();
  const line = { crates: [], stations: [{ station: "plan", word: "Idle", tone: "muted", slots: null }], engine: { word: "Idle", tone: "muted", facts: [], running: false }, shipped: 0, repo: [] };
  f.outputs[`engine line --at ${at}`] = { ...line, at, range: LINE_RANGE, truncated: false, added: 1 };
  const apm = createApm(f.deps);
  assert.equal((await apm.lineAt("acme/widgets")).at, at);
  assert.deepEqual(f.calls.map((c) => c.args.join(" ")), [`engine line --at ${at}`]);
  await assert.rejects(apm.lineAt("evil/repo"), /not one of/);
  f.outputs[`engine line --at ${at}`] = { crates: "no" };
  await assert.rejects(apm.lineAt("acme/widgets"));
});

test("apm server: a CLI error of engine line reaches the caller (#1030)", async () => {
  const f = fakes({ cli: async () => Promise.reject(Object.assign(new Error("exit 2"), { stdout: "", stderr: "Incompatible APM state format" })) });
  await assert.rejects(createApm(f.deps).lineBrief("acme/widgets", 7), /Incompatible APM state format|exit 2/);
});

test("apm server: an unreadable panel is an error the header shows; no checkout means not set up", async () => {
  const f = fakes({ cli: async () => Promise.reject(Object.assign(new Error("config: profile fast is invalid\nmore"), { stdout: "" })) });
  const r = await createApm(f.deps).read("acme/widgets", "status");
  assert.deepEqual([r.panel, r.error], [null, "config: profile fast is invalid"]);
  const status = partOf("acme/empty", "status", { checkout: null, panel: null, error: null }, null, NOW) as EngineStatus;
  assert.equal(engineHeader(status, NOW).state, "unset");
});

test("apm server: Start supervisor nudges in copilot mode and re-authorizes in autopilot mode (even on cold cache)", async () => {
  const f = fakes();
  const r = await createApm(f.deps).startSupervisor("acme/widgets");
  assert.deepEqual([r.ok, f.nudges()], [true, 1]);
  assert.equal(f.calls.some((c) => c.args[0] === "supervisor"), false);
  await assert.rejects(createApm(f.deps).startSupervisor("evil/repo"), /not one of the configured repositories/);

  const fAuto = fakes();
  fAuto.outputs["engine panel --live --json"] = panel({ live: true, supervisorMode: "autopilot", supervisor: null });
  const rAuto = await createApm(fAuto.deps).startSupervisor("acme/widgets");
  assert.equal(rAuto.ok, true);
  assert.deepEqual(fAuto.calls.at(-1), { checkout: "/src/widgets", args: ["supervisor", "mode", "autopilot", "--authorize", "--by", "alice"] });
  assert.equal(fAuto.nudges(), 1);
});

test("apm server: setSupervisorMode writes the runtime switch via CLI with --by and nudges immediately", async () => {
  const f = fakes();
  const r = await createApm(f.deps).setSupervisorMode("acme/widgets", "idle");
  assert.equal(r.ok, true);
  assert.deepEqual(f.calls, [{ checkout: "/src/widgets", args: ["supervisor", "mode", "idle", "--by", "alice"] }]);
  assert.equal(f.nudges(), 1);
  await createApm(f.deps).setSupervisorMode("acme/widgets", "autopilot");
  assert.deepEqual(f.calls.at(-1), { checkout: "/src/widgets", args: ["supervisor", "mode", "autopilot", "--authorize", "--by", "alice"] });
  // Status feed must forward supervisorMode in status.panel so the UI switch reflects live state.
  const idleCli: ApmDeps["cli"] = async () => JSON.stringify({ ...panel(), supervisorMode: "idle" });
  const apm = createApm({ ...f.deps, cli: idleCli, read: readVia(idleCli) });
  const got = await apm.read("acme/widgets", "status", true);
  assert.equal(got.panel?.supervisorMode, "idle");
  const pushed: unknown[] = [];
  const ac = new AbortController();
  void apm.watch("acme/widgets", "status", (v) => { pushed.push(v); ac.abort(); }, ac.signal);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal((pushed[0] as EngineStatus)?.panel?.supervisorMode, "idle");
});

const status = (p: Partial<Panel> = {}): EngineStatus =>
  partOf("acme/widgets", "status", { checkout: "/src/widgets", panel: panel(p), error: null }, { checkout: "/src/widgets", running: false, lastTick: NOW, error: null }, NOW) as EngineStatus;

test("panel view: the header's states (running, draining, paused, off, error, supervisor-missing), first match wins", () => {
  assert.deepEqual(engineHeader(status(), NOW), { state: "running", line: "tick 12 s ago · supervisor copilot · 0 need attention" });
  assert.equal(engineHeader({ ...status(), host: { checkout: "/x", running: false, lastTick: null, error: "snapshot: GitHub 502" } }, NOW).state, "error");
  assert.equal(engineHeader(status({ stale: true }), NOW).state, "error");
  // A slow tick shows in the line; the state stays running. A panel without alerts (older engine) parses.
  const slow = engineHeader(status({ alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)" }] }), NOW);
  assert.deepEqual(slow, { state: "running", line: "tick 12 s ago · last tick took 41 s (limit 60 s) · supervisor copilot · 0 need attention" });
  assert.equal(panelSchema.safeParse(panel()).success, true);
  const pause = { id: "pause-1", kind: "pause" as const, at: iso(0), by: "alice", drain: true };
  // With 1 live run (default panel fixture), graceful pause shows draining; once 0 runs remain, it shows off.
  assert.deepEqual(engineHeader(status({ runtime: [pause] }), NOW), { state: "draining", line: "draining: 1 run left · by alice" });
  assert.equal(engineHeader(status({ runs: [], runtime: [pause] }), NOW).state, "stopped");
  assert.match(engineHeader(status({ runs: [], runtime: [{ ...pause, reason: "before release" }] }), NOW).line, /off since .* by alice · before release/);
  // No-new-work drain shows no-new state whether runs are active or 0.
  const noNew = { id: "pause-0", kind: "pause" as const, at: iso(0), by: "alice", drain: false, noNew: true, reason: "wind down" };
  assert.deepEqual(engineHeader(status({ runtime: [noNew] }), NOW), { state: "no-new", line: "no new work: finishing in-flight · 1 run active · by alice · wind down" });
  assert.deepEqual(engineHeader(status({ runs: [], runtime: [noNew] }), NOW), { state: "no-new", line: "no new work: finishing in-flight · by alice · wind down" });
  // Hard off shows off immediately with stopped-run count.
  const hard = { id: "pause-2", kind: "pause" as const, at: iso(0), by: "alice", drain: false, hard: true, reason: "freeze", stopped: [{ run: "r1", role: "implementer", issue: 12 }] };
  assert.equal(engineHeader(status({ runs: [], runtime: [hard] }), NOW).state, "stopped");
  assert.match(engineHeader(status({ runs: [], runtime: [hard] }), NOW).line, /off since .* by alice \(hard off\) · freeze · 1 stopped run/);
  assert.equal(engineHeader(status({ runs: [], runtime: [{ ...pause, until: iso(-3600_000) }] }), NOW).state, "paused");
  const quota = status({ providers: [{ name: "claude", allowed: true, running: [], pause: { ...pause, provider: "claude", until: iso(-60_000), reason: "5h 92%" }, quota: null }] });
  assert.equal(engineHeader(quota, NOW).state, "paused");
  const missing = status({ supervisor: null, decisions: [{ id: "d-1", kind: "stalled", question: "q", facts: null, options: [], ref: null, run: null, at: iso(0), maintainerOnly: false, recommendation: null }, { id: "d-2", kind: "stalled", question: "q", facts: null, options: [], ref: null, run: null, at: iso(0), maintainerOnly: false, recommendation: null }] });
  assert.deepEqual(engineHeader(missing, NOW), { state: "supervisor-missing", line: "no supervisor agent · 2 decisions wait" });
  // A decision the supervisor never receives (notifySupervisor false) does not count; a field-less one (older engine) does.
  const quotaOnly = status({ supervisor: null, decisions: [{ id: "d-q", kind: "quota", question: "q", facts: null, options: [], ref: null, run: null, at: iso(0), maintainerOnly: true, notifySupervisor: false, recommendation: null }] });
  assert.notEqual(engineHeader(quotaOnly, NOW).state, "supervisor-missing");
  const oneRouted = status({ supervisor: null, decisions: [{ id: "d-q", kind: "quota", question: "q", facts: null, options: [], ref: null, run: null, at: iso(0), maintainerOnly: true, notifySupervisor: false, recommendation: null }, { id: "d-1", kind: "stalled", question: "q", facts: null, options: [], ref: null, run: null, at: iso(0), maintainerOnly: false, recommendation: null }] });
  assert.deepEqual(engineHeader(oneRouted, NOW), { state: "supervisor-missing", line: "no supervisor agent · 1 decision wait" });
  // Offline Autopilot agent surfaces supervisor-missing even with 0 open decisions so Start supervisor is always reachable.
  const autoMissing = status({ supervisor: null, supervisorMode: "autopilot", decisions: [] });
  assert.deepEqual(engineHeader(autoMissing, NOW), { state: "supervisor-missing", line: "no supervisor agent · re-authorize to start" });
  const autoPending = status({ supervisor: { id: "o1", host: "mira", since: iso(-1000), seen: iso(-1000), agentId: null, online: false, authorizePending: true }, supervisorMode: "autopilot", decisions: [] });
  assert.deepEqual(engineHeader(autoPending, NOW), { state: "supervisor-missing", line: "no supervisor agent · starting · authorization pending" });
  const autoQuota = status({ supervisor: { id: "o1", host: "mira", since: iso(-1000), seen: iso(-1000), agentId: null, online: false, authorizePending: true, waiting: "quota" }, supervisorMode: "autopilot", decisions: [] });
  assert.deepEqual(engineHeader(autoQuota, NOW), { state: "supervisor-missing", line: "no supervisor agent · authorized · waiting for provider quota" });
});

test("apm server: pause supports drain, stop now (--now), and resume with restart/drop options", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  await apm.pause("acme/widgets", { pause: true, reason: "before release" });
  await apm.pause("acme/widgets", { pause: true, noNew: true, reason: "wind down" });
  await apm.pause("acme/widgets", { pause: true, now: true, reason: "freeze" });
  await apm.pause("acme/widgets", { pause: false, restartStopped: true, dropRuns: ["r2"] });
  await apm.pause("acme/widgets", { pause: false, restartStopped: false });
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["pause", "--reason", "before release", "--by", "alice"],
    ["pause", "--no-new", "--reason", "wind down", "--by", "alice"],
    ["pause", "--now", "--reason", "freeze", "--by", "alice"],
    ["resume", "--restart-stopped", "--drop", "r2", "--by", "alice"],
    ["resume", "--drop-stopped", "--by", "alice"],
  ]);
});

test("panel view: every allowed provider over its quota gate is Paused (quota), with the windows and when it resumes", () => {
  const over = (name: string, used: number, resetsAt: string) => ({
    name, allowed: true, running: [], pause: null,
    quota: { error: null, windows: [{ name: "5h", usedPercent: used, resetsAt }, { name: "7d", usedPercent: 40, resetsAt: null }] },
    status: { available: false, kind: "threshold", detail: `5h ${used}% >= 90%`, pausePercent: 90, resetsAt },
  });
  const claude = over("claude", 92, iso(-3600_000));
  const s = status({ providers: [claude, over("codex", 95, iso(-7200_000))] });
  assert.deepEqual(engineHeader(s, NOW), { state: "quota", line: `quota: claude 5h 92%, codex 5h 95% · resumes ${clock(iso(-3600_000), NOW)}` });
  assert.deepEqual(providerWord(claude), { text: "paused · quota", tone: "warning" });
  // One provider still has headroom: the engine runs on it.
  const open = { ...claude, name: "codebuddy", status: { ...claude.status, available: true, kind: null } };
  assert.equal(engineHeader(status({ providers: [claude, open] }), NOW).state, "running");
  assert.deepEqual(providerWord(open), { text: "allowed", tone: "success" });
  // A maintainer's pause on one and quota on the other: still quota.
  const paused = { ...open, pause: { id: "p", kind: "pause" as const, at: iso(0), by: "alice", provider: "codebuddy" } };
  assert.equal(engineHeader(status({ providers: [claude, paused] }), NOW).state, "quota");
  // The engine's own quota pause (written from Paseo's usage) is quota, not a maintainer's pause.
  const enginePause = { id: "q", kind: "pause" as const, at: iso(0), by: "engine", provider: "codebuddy", until: iso(-1800_000), reason: "quota: 5h 93% >= 90%" };
  const quotaPaused = { ...open, quota: null, pause: enginePause };
  assert.deepEqual(engineHeader(status({ providers: [quotaPaused] }), NOW), { state: "quota", line: `quota: codebuddy 5h 93% >= 90% · resumes ${clock(iso(-1800_000), NOW)}` });
  assert.deepEqual(providerWord(quotaPaused), { text: "paused · quota", tone: "warning" });
});

test("panel view: started by you, the capacity override marker, and only a working run can be cancelled", () => {
  assert.equal(startedByText(run({ startedBy: { kind: "board", by: "alice" } }), "alice"), "you");
  assert.equal(startedByText(run({ startedBy: { kind: "board", by: "alice" } }), "bob"), "alice");
  const o = { id: "o1", kind: "override" as const, at: iso(0), by: "alice", key: "dispatch.capacity.implementer", value: 1, until: iso(-3600_000) };
  assert.equal(capacityOverride("implementer", [o], NOW), `override → 1 until ${clock(iso(-3600_000), NOW)}`);
  assert.equal(capacityOverride("verifier", [o], NOW), null);
  assert.equal(capacityOverride("implementer", [{ ...o, expired: true }], NOW), null);
  assert.deepEqual(["queued", "running", "waiting", "ended", "reported", "published", "lost"].map((state) => canCancel(run({ state }))), [true, true, true, false, false, false, false]);
});

test("panel view: Pass and routine verification leave Needs you and the chip count, with independent decisions preserved", () => {
  const ask = { run: "r1", request: "q1", role: "implementer", provider: "codebuddy", model: null, ref: { issue: 98 }, agentId: "a1", subject: "npm view x", rule: "unclassified", pattern: "npm view *", at: iso(0) };
  const p = panel({
    decisions: [{ id: "d-1", kind: "stalled", question: "q", facts: null, options: [], ref: { pr: 166 }, run: null, at: iso(0), maintainerOnly: false, recommendation: null }],
    permissions: [ask],
    noVerdict: [{ pr: 144, issue: null, title: null, since: null, waiting: null, selfClearing: false }],
    toApprove: [{ pr: 166, title: "x", head: "a3f9c1e" }],
    mergeQueue: queue([], { holds: [entry({ pr: 155, stage: "held", needsYou: true })] }),
  });
  const inbox = inboxSchema.parse({
    repo: "acme/widgets", error: null, decisions: p.decisions, permissions: p.permissions,
    noVerdict: p.noVerdict, mergeQueue: p.mergeQueue, toApprove: p.toApprove,
  });
  assert.equal("toApprove" in inbox, false);
  assert.deepEqual(inboxItems(inbox).map((i) => i.key), ["p:r1:q1", "d:d-1", "m:155"]);
  assert.equal(inboxCount(p), 3);
});

test("panel view: run filters and pills", () => {
  const runs = [run(), run({ run: "r2", state: "lost" }), run({ run: "r3", state: "recorded" }), run({ run: "r4", state: "lost", routed: { next: "retry" } })];
  assert.deepEqual(filterRuns(runs, "active").map((r) => r.run), ["r1", "r2"]);
  assert.deepEqual(filterRuns(runs, "attention").map((r) => r.run), ["r2"]);
  assert.equal(filterRuns(runs, "all").length, 4);
  assert.deepEqual([runPill("waiting").family, runPill("running").family, runPill("lost").outline, runPill("no_report").word], ["blocked", "working", "statusDanger", "no report"]);
  // A run suspended as stale credentials says so; any other suspended run stays "queued: quota" (AC-4).
  const stale = { queueReason: { substate: "queued: stale credentials", kind: "stale-credentials", pool: "claude" } };
  assert.deepEqual([runPill("suspended", stale).word, runPill("suspended", { queueReason: { ...stale.queueReason, kind: "quota" } }).word], ["queued: stale credentials", "queued: quota"]);
});

test("panel view: every open decision kind is a Needs-you card; an ask keeps its worker and each option's needsNote (#573)", () => {
  const d = (id: string, kind: string, extra = {}) => ({ id, kind, question: "q", facts: null, options: [{ id: "reply", label: "Reply", effect: "e", needsNote: true }], ref: { issue: 12, pr: null }, run: null, at: iso(0), maintainerOnly: kind !== "stalled", recommendation: null, ...extra });
  const decisions = ["ask", "stalled", "implementer-handoff"].map((k, i) => d(`d-${i}`, k, k === "ask" ? { context: { role: "implementer" } } : {}));
  const parsed = decisions.map((x) => decisionSchema.parse(x));
  assert.deepEqual(inboxItems({ decisions: parsed, permissions: [] }).map((i) => i.kind), ["decision", "decision", "decision"]);
  assert.equal(parsed[0].context?.role, "implementer");
  assert.equal(parsed[0].options[0].needsNote, true);
  // An older engine's JSON (no context, no needsNote) still parses.
  assert.doesNotThrow(() => decisionSchema.parse({ ...d("d-9", "ask"), options: [{ id: "a", label: "A", effect: "e" }] }));
});

test("panel view: a decision option can carry pros and cons, and one without them still parses (#1245)", () => {
  const d = { id: "d-1", kind: "ask", question: "q", facts: null, ref: { issue: 12, pr: null }, run: null, at: iso(0), maintainerOnly: true, recommendation: null };
  const withTradeoffs = decisionSchema.parse({ ...d, options: [{ id: "A", label: "A", effect: "e", pros: ["fast"], cons: ["flat", "lossy"] }] });
  assert.deepEqual(withTradeoffs.options[0].pros, ["fast"]);
  assert.deepEqual(withTradeoffs.options[0].cons, ["flat", "lossy"]);
  const old = decisionSchema.parse({ ...d, options: [{ id: "A", label: "A", effect: "e" }] });
  assert.equal(old.options[0].pros, undefined);
  assert.throws(() => decisionSchema.parse({ ...d, options: [{ id: "A", label: "A", effect: "e", pros: "fast" }] }));
});

test("panel view: routine verification waits belong to the work list regardless of selfClearing", () => {
  const waiting = "reviewer not started: no reviewer provider available (claude paused (quota: …)); resumes by itself";
  const nv = (pr: number, selfClearing: boolean) => ({ pr, issue: null, title: null, since: null, waiting, selfClearing });
  const p = panel({ noVerdict: [nv(1, true), nv(2, false)] });
  assert.deepEqual(inboxItems(p), []);
  assert.equal(inboxCount(p), 0);
  // Old panel data without the field reads as not clearing by itself.
  assert.equal(panelSchema.shape.noVerdict.parse([{ pr: 3, issue: null, title: null, since: null }])[0].selfClearing, false);
});

const entry = (over: Partial<MergeEntry> = {}): MergeEntry => ({
  pr: 7, issue: 70, title: "Fix it", head: "aaaaaaa1111", approvedHead: "aaaaaaa1111", approvedBy: "maint", stage: "next", why: "ready", clears: null, needsYou: false, attempts: null, until: null, ...over,
});
const queue = (prs: MergeEntry[], over: Partial<MergeQueue> = {}): MergeQueue => ({ v: 1, at: iso(0), snapshotAt: iso(40_000), paused: null, prs, holds: [], merged: [], ...over });

test("merge queue: a blocked rework needs a card, while normal rework does not", () => {
  const held = entry({ pr: 9, stage: "held", why: "the verifier needs you", clears: "the maintainer answers the verifier", needsYou: true });
  const mergeQueue = queue([held, entry({ pr: 10, stage: "waiting", why: "checks pending" })], {
    holds: [entry({ pr: 11, stage: "waiting", why: "the verifier failed" })],
  });
  const base = { decisions: [], permissions: [], noVerdict: [{ pr: 9, issue: 90, title: null, since: null, waiting: null, selfClearing: false }, { pr: 11, issue: null, title: null, since: null, waiting: null, selfClearing: false }], mergeQueue };
  const items = inboxItems(base);
  assert.deepEqual(items.map((i) => i.key), ["m:9"]);
  assert.equal(inboxCount(base), 1);
  const p = panel({ ...base, toApprove: [{ pr: 12, title: "x", head: "a" }] });
  const inboxPart = partOf("acme/widgets", "inbox", { checkout: "/src/widgets", panel: p, error: null }, null, NOW) as Inbox;
  assert.equal(inboxPart.mergeQueue?.prs.length, 2);
  assert.equal("toApprove" in inboxPart, false);
  assert.equal(status(p).counts.waits, 1);
  assert.deepEqual(inboxItems({ ...base, mergeQueue: null }), []);
});

test("relays: the panel schema keeps them and defaults to none for an older CLI (#499)", () => {
  const relays = [{ at: iso(60_000), issue: 7, relayedBy: "maintainer:ann", origin: "maintainer", text: "use the shared helper" }];
  assert.deepEqual(panelSchema.parse(panel({ relays })).relays, relays);
  const { relays: _drop, ...older } = panel();
  assert.deepEqual(panelSchema.parse(older).relays, []);
});

test("outbox: the panel schema keeps the supervisor messages and defaults to none for an older engine (#1023)", () => {
  const outbox = [{ at: iso(60_000), by: "supervisor:ab", now: "two run", stuck: "nothing", needs: "nothing", watch: null }];
  assert.deepEqual(panelSchema.parse(panel({ outbox })).outbox, outbox);
  const { outbox: _drop, ...older } = panel();
  assert.deepEqual(panelSchema.parse(older).outbox, []);
});

test("queued jobs: the schema keeps them and defaults to none for an older CLI; cards match by issue or PR and word the line (#251)", () => {
  const queued = [
    { role: "implementer", phase: "revise", issue: 246, pr: 246, attempt: 1, at: iso(60_000), reasons: ["capacity: 1 of 1 implementer slots busy"], selfClearing: false },
    { role: "verifier", phase: null, issue: null, pr: 144, attempt: 1, at: iso(1000), reasons: ["claude paused (quota)"], selfClearing: true },
    { role: "implementer", phase: "implement", issue: 7, pr: null, attempt: 1, at: null, reasons: [], selfClearing: false },
  ];
  assert.deepEqual(panelSchema.parse(panel({ queued })).queued, queued);
  const { queued: _drop, ...older } = panel();
  assert.deepEqual(panelSchema.parse(older).queued, []);
  assert.deepEqual(runsFeedSchema.parse({ repo: "acme/widgets", runs: [], error: null }).queued, []);
  assert.deepEqual(partOf("acme/widgets", "runs", { panel: panel({ queued }), error: null } as never, null, NOW), { repo: "acme/widgets", runs: [run()], runsTotal: 1, runsMore: 0, runsCursor: null, queued, error: null });

  assert.deepEqual(queuedJobsFor(queued, { issue: 246 }).map((j) => j.pr), [246]);
  assert.deepEqual(queuedJobsFor(queued, { pr: 144 }).map((j) => j.role), ["verifier"]);
  assert.deepEqual(queuedJobsFor(queued, { issue: 999, pr: 999 }), []);
  assert.deepEqual(queuedJobsFor(null, { issue: 1 }), []);
});

test("merge queue: the schemas accept every stage, partial and merged, and a panel without the key", () => {
  const prs = HOLD_STAGES.map((stage, i) => entry({ pr: 100 + i, stage, partial: stage === "unknown" ? true : undefined, attempts: stage === "backing-off" ? 2 : null, until: stage === "backing-off" ? iso(-60_000) : null }));
  const raw = { ...panel(), mergeQueue: { v: 1, at: iso(0), snapshotAt: null, paused: "GitHub rate limited until 10:05", prs, merged: [{ pr: 5, issue: null, sha: "abc1234", at: iso(120_000) }] } };
  assert.equal(panelSchema.parse(raw).mergeQueue?.prs.length, HOLD_STAGES.length);
  assert.deepEqual(panelSchema.parse(raw).mergeQueue?.holds, [], "an older record without holds parses");
  const withHolds = { ...raw, mergeQueue: { ...raw.mergeQueue, v: 2, prs: [], holds: prs } };
  assert.equal(panelSchema.parse(withHolds).mergeQueue?.holds.length, HOLD_STAGES.length);
  const needs = entry({ pr: 12, stage: "waiting", why: "the verifier asked", needsYou: true });
  assert.deepEqual(inboxItems({ decisions: [], permissions: [], mergeQueue: queue([], { holds: [needs] }) }).map((i) => i.key), ["m:12"], "a hold that needs you is still a card");
  assert.equal(inboxSchema.parse({ repo: "acme/widgets", decisions: [], permissions: [], noVerdict: [], mergeQueue: raw.mergeQueue, error: null }).mergeQueue?.merged.length, 1);
  const { mergeQueue: _drop, ...older } = panel();
  assert.equal(panelSchema.parse(older).mergeQueue, null);
  assert.equal(inboxSchema.parse({ repo: "acme/widgets", decisions: [], permissions: [], noVerdict: [], error: null }).mergeQueue, null);
  assert.equal(panelSchema.parse({ ...older, mergeQueue: { snapshotAt: null, prs: [] } }).mergeQueue?.merged.length, 0);
});

test("merge queue (#1387): an entry's approvedVia is optional, maintainer or supervisor", () => {
  const base = { pr: 7, head: "a", approvedHead: "a", stage: "next", why: "ready", needsYou: false };
  assert.equal(mergeEntrySchema.parse(base).approvedVia, undefined, "a record without approvedVia still parses");
  assert.equal(mergeEntrySchema.parse({ ...base, approvedVia: "supervisor" }).approvedVia, "supervisor");
  assert.equal(mergeEntrySchema.safeParse({ ...base, approvedVia: "bot" }).success, false);
});

test("merge queue: the schema reads v2 entries and older payloads", () => {
  const v2 = mergeQueueSchema.parse({ v: 2, snapshotAt: null, prs: [{ ...entry(), position: 1, enqueuedAt: iso(0) }], holds: [], recent: [{ pr: 3, reason: "conflict", at: iso(0) }], merged: [] });
  assert.equal(v2.prs[0]?.position, 1);
  const v1 = mergeQueueSchema.parse({ snapshotAt: null, prs: [entry()] });
  assert.equal(v1.prs[0]?.position, undefined);
});

test("merge queue: the hold card title is #n title, and the meta says approved only when the approval covers the current head", () => {
  const e = entry({ stage: "held", why: "blocked", needsYou: true });
  assert.equal(holdTitle(e), "#7 Fix it");
  assert.equal(holdTitle(e, "Fix the row"), "#7 Fix the row");
  assert.equal(holdTitle(e, null), "#7");
  assert.equal(holdMeta(e), "approved, held: blocked · #70");
  const stale = entry({ stage: "held", why: "blocked", needsYou: true, approvedHead: "bbbbbbb2222" });
  assert.equal(holdMeta(stale), "held: blocked · approved bbbbbbb (stale) · #70");
  const none = entry({ stage: "held", why: "blocked", needsYou: true, approvedHead: null, approvedBy: null });
  assert.equal(holdMeta(none), "held: blocked · #70");
});

test("merge queue: the hold card meta drops clears-when and the head, and keeps the issue only when there is one", () => {
  const held = entry({ stage: "held", why: "blocked", needsYou: true, clears: "the maintainer answers" });
  assert.equal(holdMeta(held), "approved, held: blocked · #70");
  assert.equal(holdMeta({ ...held, issue: null }), "approved, held: blocked");
  assert.equal(holdMeta({ ...held, issue: null, approvedHead: "bbbbbbb2222" }), "held: blocked · approved bbbbbbb (stale)");
});

test("Needs you: the PR card meta is the reason and the issues, with no hold facts", () => {
  assert.equal(prCardMeta({ reason: "Awaiting approval", issues: [1914] }), "Awaiting approval · #1914");
  assert.equal(prCardMeta({ reason: "Awaiting approval", issues: [1, 2] }), "Awaiting approval · #1 #2");
  assert.equal(prCardMeta({ reason: "Awaiting approval", issues: [] }), "Awaiting approval");
});

test("panel view: Capacity quick controls come first, once each, and step within the schema bounds", () => {
  assert.equal(groupOf("dispatch.maxOpenIssues"), "Capacity");
  const src = { layer: "kit" } as const;
  const sources = Object.fromEntries(["dispatch.backlog.enabled", "dispatch.maxOpenIssues", "dispatch.capacity.verifier", "dispatch.capacity.implementer", "dispatch.capacity.planner"].map((k) => [k, src]));
  const rows = configRows({ config: { dispatch: { backlog: { enabled: true }, maxOpenIssues: null, capacity: { implementer: 5, planner: 1, verifier: 0 } } }, sources });
  const { steppers, rest } = capacityRows(rows.get("Capacity")!);
  assert.deepEqual(steppers.map((r) => r.key), ["dispatch.capacity.implementer", "dispatch.capacity.planner", "dispatch.capacity.verifier", "dispatch.maxOpenIssues"]);
  assert.deepEqual(rest.map((r) => r.key), ["dispatch.backlog.enabled"]);
  assert.equal(steppers.length + rest.length, rows.get("Capacity")!.length);
  assert.deepEqual([stepMin("dispatch.capacity.implementer"), stepMin("dispatch.maxOpenIssues")], [0, 1]);
  assert.deepEqual([stepValue("dispatch.capacity.implementer", 2, 1), stepValue("dispatch.capacity.implementer", 2, -1), stepValue("dispatch.capacity.implementer", 0, -1)], [3, 1, 0]);
  assert.deepEqual([canStepDown("dispatch.capacity.verifier", 0), canStepDown("dispatch.capacity.verifier", 1), canStepDown("dispatch.maxOpenIssues", null), canStepDown("dispatch.maxOpenIssues", 1)], [false, true, false, true]);
  assert.deepEqual([stepValue("dispatch.maxOpenIssues", null, 1), stepValue("dispatch.maxOpenIssues", 1, -1), stepValue("dispatch.maxOpenIssues", 4, -1), stepValue("dispatch.maxOpenIssues", null, -1)], [1, null, 3, null]);
  assert.deepEqual([stepText(null), stepText(3)], ["auto", "3"]);
  for (const [k, v] of [["dispatch.maxOpenIssues", stepValue("dispatch.maxOpenIssues", null, 1)], ["dispatch.capacity.planner", stepValue("dispatch.capacity.planner", 1, -1)]] as const) assert.deepEqual(changeErrors(k, v), []);
});

test("panel view: config rows are grouped, badges name their source, values parse and validate by the schema", () => {
  assert.deepEqual(["dispatch.providers", "dispatch.roles.verifier", "dispatch.capacity.implementer", "quota.pausePercent", "review.providers", "permissions.policies.read", "engine.intervalSeconds", "branchPrefix"].map(groupOf),
    ["Providers and policy", "Roles and models", "Capacity", "Quota", "Review", "Permissions", "Engine and notify", "From the repository"]);
  const rows = configRows({ config: { branchPrefix: "agent/issue-", dispatch: { capacity: { implementer: 1 } } }, sources: { branchPrefix: { layer: "repo" }, "dispatch.capacity.implementer": { layer: "runtime", id: "o1", until: "2026-12-06T18:00:00", by: "alice" } } });
  assert.deepEqual(rows.get("Capacity")!.map((r) => [r.key, r.value, r.editable]), [["dispatch.capacity.implementer", 1, true]]);
  assert.equal(rows.get("From the repository")![0].editable, false);
  assert.deepEqual(sourceBadge({ layer: "profile", profile: "codebuddy-only" }, NOW), { text: "profile: codebuddy-only", kind: "profile" });
  assert.deepEqual(sourceBadge({ layer: "runtime", until: "2026-12-06T18:00:00" }, NOW), { text: "override · until 18:00", kind: "override" });
  assert.equal(sourceBadge("grant", NOW).text, "grant · all profiles");
  assert.equal(sourceBadge({ layer: "kit" }, NOW).text, "kit");
  assert.deepEqual(sourceBadge({ layer: "host" }, NOW), { text: "preferences.json", kind: "host" });
  assert.deepEqual(sourceBadge({ layer: "host", file: "/h/apm/settings.yml" }, NOW), { text: "settings.yml", kind: "host" });
  assert.deepEqual(sourceBadge({ layer: "host", file: "/h/apm/preferences.json" }, NOW), { text: "preferences.json", kind: "host" });
  assert.deepEqual([parseValue("3", "dispatch.capacity.implementer"), parseValue("codebuddy, claude", "dispatch.providers"), parseValue("claude", "dispatch.provider")], [3, ["codebuddy", "claude"], "claude"]);
  assert.deepEqual(changeErrors("dispatch.capacity.implementer", 3), []);
  assert.ok(changeErrors("dispatch.capacity.implementer", -1).length);
  assert.match(changeErrors("dispatch.maxImplementers", 3)[0], /apm-flow migrate/);
  assert.match(changeErrors("labels", [])[0], /repository fact/);
  // submit.language: the repository value is a default; the row is editable and leaves From the repository.
  const language = configRows({ config: { submit: { language: "en" } }, sources: { "submit.language": { layer: "repo" } } });
  assert.deepEqual(language.get("From the repository") ?? [], []);
  assert.deepEqual([...language.values()].flat().map((r) => [r.key, r.value, r.editable]), [["submit.language", "en", true]]);
  assert.deepEqual(changeErrors("submit.language", "zh-CN"), []);
  assert.match(changeErrors("submit.language", "Chinese")[0], /submit\.language/);
  assert.equal(overrideUntil("2h", "", NOW), "2h");
  const t = new Date(overrideUntil("tomorrow", "", NOW));
  assert.deepEqual([t.getHours(), t.getMinutes(), t.getDate()], [9, 0, new Date(NOW + 86_400_000).getDate()]);
});

test("apm server: notifyLog runs `notify log --json` in the checkout and parses entries with and without a ref", async () => {
  const f = fakes();
  const entries = [
    { at: NOW - 1000, channel: "push", event: "pr.ready", repo: "acme/widgets", ref: { kind: "pr", number: 7 }, title: "Ready for approval", message: "PR #7 Fix it" },
    { at: NOW - 9000, channel: "inbox", event: "report.status", repo: null, ref: null, title: "APM status", message: "all quiet" },
  ];
  f.outputs["notify log --json"] = entries;
  const apm = createApm(f.deps);
  assert.deepEqual(await apm.notifyLog("acme/widgets"), { entries });
  assert.deepEqual(f.calls.map((c) => [c.checkout, c.args.join(" ")]), [["/src/widgets", "notify log --json"]]);
  assert.deepEqual(notifyLog.output.parse({ entries }).entries[1].ref, null);
  f.outputs["notify log --json"] = [];
  assert.deepEqual(await apm.notifyLog("acme/widgets"), { entries: [] });
  await assert.rejects(apm.notifyLog("acme/other"), /not one of the configured/);
  f.outputs["notify log --json"] = [{ at: "yesterday" }];
  await assert.rejects(apm.notifyLog("acme/widgets"));
});

test("RPC contracts: profileDiff and configExplain accept JSON-omitted undefined values", () => {
  const parsedDiff = profileDiff.output.parse(JSON.parse(JSON.stringify({
    a: "default",
    b: "frugal",
    diff: [
      { key: "dispatch.capacity.implementer", a: 2, b: 1 },
      { key: "quota.startWorkPercent", a: 75, b: undefined },
      { key: "providers.claude.models.S", a: undefined, b: "standard" },
    ],
  })));
  assert.equal(parsedDiff.diff.length, 3);
  assert.equal(parsedDiff.diff[1].b, undefined);
  assert.equal(parsedDiff.diff[2].a, undefined);

  const parsedExplain = configExplain.output.parse(JSON.parse(JSON.stringify({
    key: "providers.claude.models.S",
    value: undefined,
  })));
  assert.equal(parsedExplain.value, undefined);
});

test("apm server: startWork checks admit before queueing start implementer, surfaces refusal reasons and missing checkout", async () => {
  // Admitted: runs admit then start implementer <n> --by <login>, then nudges.
  const f = fakes();
  f.outputs["admit --role implementer --issue 191 --start --json"] = { ok: true, reasons: [] };
  const apm = createApm(f.deps);
  const res = await apm.startWork("acme/widgets", 191);
  assert.deepEqual(startWork.output.parse(res), { ok: true, message: "done" });
  assert.deepEqual(f.calls.map((c) => [c.checkout, c.args.join(" ")]), [
    ["/src/widgets", "admit --role implementer --issue 191 --start --json"],
    ["/src/widgets", "start implementer 191 --by alice"],
  ]);
  assert.equal(f.nudges(), 1);

  // Refused (exit 3 with JSON on stdout): rejects with admit's reasons and never calls start.
  const refusedCalls: string[] = [];
  const fRefused = fakes({
    cli: async (_checkout, args) => {
      refusedCalls.push(args.join(" "));
      throw Object.assign(new Error("exit 3"), {
        stdout: JSON.stringify({ ok: false, reasons: ["paused: maintenance", "capacity: 2 of 2 implementer slots busy"] }),
      });
    },
  });
  await assert.rejects(
    createApm(fRefused.deps).startWork("acme/widgets", 191),
    /paused: maintenance; capacity: 2 of 2 implementer slots busy/,
  );
  assert.deepEqual(refusedCalls, ["admit --role implementer --issue 191 --start --json"]);
  assert.equal(fRefused.nudges(), 0);

  // No checkout / unconfigured repo.
  await assert.rejects(apm.startWork("acme/empty", 191), /No checkout of acme\/empty/);
  await assert.rejects(apm.startWork("evil/repo", 191), /not one of the configured repositories/);
  assert.deepEqual(startWork.input.parse({ repo: "acme/widgets", issue: 191 }), { repo: "acme/widgets", issue: 191 });
});

test("apm server: startWork returns alreadyRunning metadata when admit refuses solely for an active implementer run", async () => {
  // 1. Live run found in panel with agentId: returns structured alreadyRunning result, refreshes subscribers and nudges.
  let runActive = false;
  const f = fakes({
    cli: async (_checkout, args) => {
      f.calls.push({ checkout: _checkout, args });
      const cmd = args.join(" ");
      if (cmd === "admit --role implementer --issue 191 --start --json") {
        runActive = true;
        throw Object.assign(new Error("exit 3"), {
          stdout: JSON.stringify({ ok: false, reasons: ["already running: #191 implementer (run r9)"] }),
        });
      }
      if (cmd === "engine panel --live --part runs --json") {
        return JSON.stringify(panel({ live: true, runs: runActive ? [run({ run: "r9", ref: { issue: 191, pr: null }, state: "running", agentId: "agent-9" })] : [] }));
      }
      return "unexpected";
    },
  });
  const apm = createApm(f.deps);
  const pushedRuns: unknown[] = [];
  const ctl = new AbortController();
  await apm.watch("acme/widgets", "runs", (e) => void pushedRuns.push(e), ctl.signal);
  const res = await apm.startWork("acme/widgets", 191);
  await new Promise((r) => setTimeout(r, 10));
  ctl.abort();
  assert.deepEqual(startWork.output.parse(res), {
    ok: true,
    alreadyRunning: true,
    message: "Implementer for #191 is already running (run r9).",
    msg: { key: "kit.server.already-running-run", vars: { issue: 191, state: "running", run: "r9" } },
    run: "r9",
    state: "running",
    agentId: "agent-9",
  });
  assert.equal(f.nudges(), 1);
  assert.equal(pushedRuns.length, 2, "watch subscriber receives a fresh runs push");
  assert.ok(!f.calls.some((c) => c.args[0] === "start"), "never calls start implementer");

  // 2. Queued/starting run lacking agentId in panel falls back to engine run <id> --json when missing from panel.
  const fFallback = fakes({
    cli: async (_checkout, args) => {
      const cmd = args.join(" ");
      if (cmd === "admit --role implementer --issue 191 --start --json") {
        throw Object.assign(new Error("exit 3"), {
          stdout: JSON.stringify({ ok: false, reasons: ["already running: #191 implementer (run r10)"] }),
        });
      }
      if (cmd === "engine panel --live --json") return JSON.stringify(panel({ live: true, runs: [] }));
      if (cmd === "engine run r10 --json") {
        return JSON.stringify({ run: { run: "r10", state: "starting", backend: { kind: "paseo", agentId: null } }, events: [] });
      }
      return "unexpected";
    },
  });
  const startingRes = await createApm(fFallback.deps).startWork("acme/widgets", 191);
  assert.deepEqual(startWork.output.parse(startingRes), {
    ok: true,
    alreadyRunning: true,
    message: "Implementer for #191 is already starting (run r10).",
    msg: { key: "kit.server.already-running-run", vars: { issue: 191, state: "starting", run: "r10" } },
    run: "r10",
    state: "starting",
    agentId: null,
  });
  assert.equal(fFallback.nudges(), 1);

  // 3. Real refusals alongside already running still throw an error.
  const fMixed = fakes({
    cli: async () => {
      throw Object.assign(new Error("exit 3"), {
        stdout: JSON.stringify({ ok: false, reasons: ["already running: #191 implementer (run r9)", "paused: maintenance"] }),
      });
    },
  });
  await assert.rejects(
    createApm(fMixed.deps).startWork("acme/widgets", 191),
    /already running: #191 implementer \(run r9\); paused: maintenance/,
  );
  assert.equal(fMixed.nudges(), 0);
});

test("holds: splitHolds, holdWho and holdRelease read what the hold records (#963)", () => {
  const now = Date.parse("2026-12-18T10:00:00Z");
  const base = { id: "h", kind: "hold" as const, at: iso(0), by: "supervisor" };
  const signal = runtimeEntrySchema.parse({ ...base, pr: 930, title: "T", decision: "d-245", release: { signal: "pr-merged", target: 951, since: iso(0) } });
  assert.equal(holdWho(signal), "by supervisor after decision d-245");
  assert.equal(holdRelease(signal, now), "Releasing lets the engine start work on PR #930 again. Lifts itself when pr-merged #951.");
  const until = "2026-12-18T14:00:00Z";
  assert.equal(holdRelease({ ...base, issue: 4, until }, now), `Releasing lets the engine start work on #4 again. Lifts itself at ${clock(until, now)}.`);
  // A closing hold never resumes on its own, so its waitFor is not offered as a condition.
  assert.equal(holdRelease({ ...base, issue: 4, paused: true, closing: true, waitFor: [7] }, now), "Releasing lets the engine start work on #4 again. No release condition recorded.");
  assert.equal(holdRelease({ ...base, issue: 4, paused: true, waitFor: [7, 8] }, now), "Releasing lets the engine start work on #4 again. Resumes when #7, #8 completes.");
  assert.equal(holdRelease({ ...base, issue: 4 }, now), "Releasing lets the engine start work on #4 again. No release condition recorded.");
  assert.equal(holdWho({ ...base, issue: 4 }), "by supervisor");
  const rule = { ...base, kind: "rule" as const, text: "x" };
  const expired = { ...base, id: "e", issue: 5, expired: true };
  const { holds, rest } = splitHolds([signal, rule, expired]);
  assert.deepEqual([holds.map((e) => e.id), rest.map((e) => e.id)], [["h"], ["h", "e"]]);
});

test("runtimeEntrySchema keeps the cause of an engine pause entry (#2927)", () => {
  const cause = { kind: "host", cpuPercent: 95, cpuLimit: 85 };
  const entry = runtimeEntrySchema.parse({ id: "p", kind: "pause", at: iso(0), by: "engine", noNew: true, reason: "host: CPU 95% busy (limit 85%)", cause });
  assert.deepEqual(entry.cause, cause);
  assert.equal(runtimeEntrySchema.parse({ id: "p", kind: "pause", at: iso(0), by: "engine", reason: "host: CPU 95% busy (limit 85%)" }).cause, undefined);
});

test("runtimeEntrySchema and runtimeWhat support unattended-allow, and ZodError formats cleanly", async () => {
  const byRole = { id: "u1", kind: "unattended-allow" as const, at: iso(0), by: "alice", role: "implementer", until: iso(-3600_000), reason: "overnight" };
  const byRun = { id: "u2", kind: "unattended-allow" as const, at: iso(0), by: "alice", run: "abc123", until: iso(-3600_000), reason: "overnight" };
  const p = panelSchema.parse(panel({ runtime: [byRole, byRun] }));
  assert.equal(p.runtime.length, 2);
  assert.equal(runtimeWhat(p.runtime[0]), "unattended-allow · implementer");
  assert.equal(runtimeWhat(p.runtime[1]), "unattended-allow · run abc123");
  const feed = runtimeFeedSchema.parse({ repo: "acme/widgets", entries: [byRole, byRun], error: null });
  assert.equal(feed.entries.length, 2);

  const parsed = panelSchema.parse(panel({
    preflight: {
      at: iso(0),
      failed: [
        { id: "engine", level: "error", detail: "stale", fix: "paseo plugin reload apm", command: "paseo plugin reload apm" },
        { id: "hooks.paths", level: "error", detail: "missing", fix: "edit hooks", command: null },
        { id: "legacy", level: "warn", detail: "old", fix: "legacy prose" },
      ],
    },
  }));
  assert.deepEqual(parsed.preflight?.failed.map((f) => f.command ?? null), ["paseo plugin reload apm", null, null]);

  const f = fakes();
  f.outputs["engine panel --live --json"] = { invalid: true };
  const apm = createApm(f.deps);
  const pushed: EngineStatus[] = [];
  const ctl = new AbortController();
  await apm.watch("acme/widgets", "status", (e) => void pushed.push(e as EngineStatus), ctl.signal);
  ctl.abort();
  assert.match(pushed[0].error ?? "", /^Invalid data \(/);
});

test("native question asks parse in askSchema (and pre-upgrade asks stay compatible), and apm.permission forwards --answers", async () => {
  const qAsk = {
    run: "r1", request: "q-690", role: "implementer", provider: "claude", model: "claude-sonnet",
    ref: { issue: 690, pr: null }, agentId: "a1", subject: "AskUserQuestion", rule: "question", pattern: null, at: iso(0),
    kind: "question" as const,
    question: {
      questions: [{
        question: "Which rollout path?", header: "Approach",
        options: [{ label: "Patch", description: "Direct fix" }, { label: "Migrate", description: "Backfill" }],
        multiSelect: false, allowFreeText: true,
      }],
      input: { questions: [] },
    },
    deliveryError: { message: "socket closed", at: iso(0) },
  };
  const legacyAsk = {
    run: "r2", request: "q-old", role: "implementer", provider: "claude", model: null,
    ref: { issue: 690, pr: null }, agentId: "a1", subject: "npm view x", rule: "unclassified", pattern: "npm view *", at: iso(0),
  };
  const parsed = panelSchema.parse(panel({ permissions: [qAsk, legacyAsk] }));
  assert.equal(parsed.permissions[0].kind, "question");
  assert.equal(parsed.permissions[0].question?.questions[0].options.length, 2);
  assert.equal(parsed.permissions[0].deliveryError?.message, "socket closed");
  assert.equal(parsed.permissions[1].kind, undefined);

  const f = fakes();
  const apm = createApm(f.deps);
  await apm.permission("acme/widgets", "r1", "q-690", "answer", { "Which rollout path?": "Migrate" });
  await apm.permission("acme/widgets", "r2", "q-old", "once");
  for (const c of f.calls) {
    for (const a of c.args.filter((x) => x.startsWith("--"))) assert.ok(a in FLAGS["engine permission"], `engine permission does not accept ${a}`);
  }
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["engine", "permission", "r1", "q-690", "answer", "--answers", JSON.stringify({ "Which rollout path?": "Migrate" }), "--by", "alice"],
    ["engine", "permission", "r2", "q-old", "once", "--by", "alice"],
  ]);
});

test("a held intake ask carries its draft; permission passes the decline note and the edited draft to the engine", async () => {
  const held = {
    run: "r3", request: "q-file", role: "planner", provider: "claude", model: null,
    ref: { issue: 712, pr: null }, agentId: "a4", subject: "apm-flow request file --file d.json", rule: "rule:intake-file", pattern: null, at: iso(0),
    held: "intake-file",
    draft: { repo: "acme/widgets", title: "T", type: "Bug", labels: ["Area:Kit"], body: "B", file: "d.json", noEdit: null },
  };
  const parsed = panelSchema.parse(panel({ permissions: [held, { ...held, request: "q-bad", draft: { repo: "acme/widgets", error: "ENOENT", file: "d.json", noEdit: "ENOENT" } }] }));
  assert.equal(parsed.permissions[0].draft?.noEdit, null);
  assert.equal(parsed.permissions[1].draft?.error, "ENOENT");

  const f = fakes();
  const apm = createApm(f.deps);
  await apm.permission("acme/widgets", "r3", "q-file", "deny", undefined, "Not now");
  await apm.permission("acme/widgets", "r3", "q-file", "once", undefined, undefined, { title: "New", labels: ["Area:Kit"], body: "B2" }, parsed.permissions[0].draft!);
  // Every flag the board sends is one the CLI accepts for this command.
  for (const c of f.calls) {
    for (const a of c.args.filter((x) => x.startsWith("--"))) assert.ok(a in FLAGS["engine permission"], `engine permission does not accept ${a}`);
  }
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["engine", "permission", "r3", "q-file", "deny", "--note", "Not now", "--by", "alice"],
    ["engine", "permission", "r3", "q-file", "once", "--draft", JSON.stringify({ title: "New", labels: ["Area:Kit"], body: "B2" }), "--shown", JSON.stringify(parsed.permissions[0].draft), "--by", "alice"],
  ]);
});

/* ---------- The rich sidebar ---------- */

const DAY = NOW - 6 * 3600_000;
const hostOf = (running: boolean, error: string | null = null) => ({ checkout: "/src/widgets", running, lastTick: NOW, error });
const decision = (id: string) => ({ id, kind: "stalled", question: "Retry?", facts: null, options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds" }], ref: { pr: 137 }, run: null, at: iso(0), maintainerOnly: false, recommendation: null });

// The sidebar's read of a repository (`panel-sidebar`), cut from a whole panel fixture.
const counts = (needs: number, flight = 0) => ({
  needsYou: { items: [], handled: [], counts: { question: needs, approval: 0, run: 0, pr: 0 }, total: needs },
  inFlight: Array<never>(flight), inFlightIssues: [], recentlyMerged: [],
});
const side = (checkout: string, p: Panel) => ({ checkout, panel: null, side: partJson("panel-sidebar", p) as LiveSidebar, error: null });

test("sidebarOf: totals the repositories and counts today from dayStart", () => {
  const a = panel({ decisions: [decision("d-1"), decision("d-2")], toApprove: [{ pr: 1, title: null, head: null }], runs: [run(), run({ run: "r2", state: "done" })], day: { opened: [DAY - 1, DAY, NOW - 1000], merged: [DAY - 5, NOW - 2000] } });
  const b = panel({ supervisorMode: "autopilot", decisions: [decision("d-3")], toApprove: [{ pr: 2, title: null, head: null }, { pr: 3, title: null, head: null }], runs: [run({ run: "r3" })], day: { opened: [NOW - 5], merged: [] }, runtime: [{ id: "pause-1", kind: "pause", at: iso(0), by: "alice", drain: false, hard: true }] });
  const s = sidebarOf([
    { repo: "acme/widgets", forYou: { ...counts(2), inFlightIssues: [{ issue: 7, stage: "coding", title: null, agentId: null }] }, read: side("/x", a), host: hostOf(false) },
    { repo: "acme/gadgets", forYou: counts(1, 2), read: side("/y", b), host: hostOf(false) },
  ], DAY);
  assert.deepEqual(s, { repos: 2, engine: { running: 1, stopped: 1, error: 0 }, supervisor: { idle: 0, copilot: 1, autopilot: 1, offline: 0 }, needsYou: 3, inFlight: 3, byRepo: [{ repo: "acme/widgets", needsYou: 2, inFlight: 1 }, { repo: "acme/gadgets", needsYou: 1, inFlight: 2 }], running: 2, todayOpened: 3, todayMerged: 1, errors: [] });
});

test("sidebarOf: an engine is on unless an all-provider pause is set (host.running is only true during a tick); a stale panel is an error", () => {
  const pause = (over: object) => ({ id: "pause-1", kind: "pause" as const, at: iso(0), by: "alice", ...over });
  const state = (p: Panel) => sidebarOf([{ repo: "acme/widgets", forYou: counts(0), read: side("/x", p), host: hostOf(false) }], DAY).engine;
  assert.deepEqual(state(panel()), { running: 1, stopped: 0, error: 0 });
  assert.deepEqual(state(panel({ runtime: [pause({ drain: false, hard: true })] })), { running: 0, stopped: 1, error: 0 });
  assert.deepEqual(state(panel({ runtime: [pause({ expired: true })] })), { running: 1, stopped: 0, error: 0 }, "an expired pause is over");
  assert.deepEqual(state(panel({ runtime: [pause({ provider: "claude" })] })), { running: 1, stopped: 0, error: 0 }, "one provider paused is not off");
  assert.deepEqual(state(panel({ stale: true })), { running: 0, stopped: 0, error: 1 });
});

test("sidebarOf: a repository whose panel read failed is an engine error and the others still count", () => {
  const ok = panel({ decisions: [decision("d-1")], day: { opened: [NOW], merged: [NOW] } });
  const s = sidebarOf([
    { repo: "acme/widgets", forYou: counts(1), read: side("/x", ok), host: hostOf(true) },
    { repo: "acme/broken", forYou: counts(0), read: { checkout: "/y", panel: null, side: null, error: "engine panel failed" }, host: hostOf(true) },
  ], DAY);
  assert.deepEqual([s.engine, s.needsYou, s.todayOpened, s.todayMerged, s.errors], [{ running: 1, stopped: 0, error: 1 }, 1, 1, 1, [{ repo: "acme/broken", message: "engine panel failed" }]]);
});

test("sidebarOf: a supervisor is offline only when its mode needs an agent now", () => {
  const sup = (over: Partial<Panel>) => Object.entries(sidebarOf([{ repo: "acme/widgets", forYou: counts(0), read: side("/x", panel(over)), host: hostOf(false) }], DAY).supervisor).find(([, n]) => n)?.[0];
  assert.equal(sup({ supervisorMode: "idle", supervisor: null }), "idle");
  assert.equal(sup({ supervisorMode: "autopilot" }), "autopilot");
  assert.equal(sup({ supervisorMode: "autopilot", supervisor: null }), "offline");
  assert.equal(sup({ supervisorMode: "copilot", supervisor: null }), "copilot", "nothing waits for it");
  assert.equal(sup({ supervisorMode: "copilot", supervisor: null, decisions: [decision("d-1")] }), "offline");
});

const summary = { repos: 2, engine: { running: 2, stopped: 0, error: 0 }, supervisor: { idle: 0, copilot: 0, autopilot: 2, offline: 0 }, needsYou: 3, inFlight: 0, byRepo: [{ repo: "a", needsYou: 1, inFlight: 0 }, { repo: "b", needsYou: 2, inFlight: 0 }], running: 2, todayOpened: 5, todayMerged: 1, errors: [] };

test("sidebarView: the counts; only a count above zero is live", () => {
  const v = sidebarView(summary, false, t);
  assert.deepEqual(v.tiles.map((tile) => [tile.label, tile.value, tile.live]), [["Needs you", "3", true], ["In flight", "0", false], ["Running", "2", true]]);
  assert.deepEqual(v.today.map((tile) => [tile.label, tile.value]), [["Issues opened today", "5"], ["PRs merged today", "1"]]);
});

test("sidebarView: the header names the engine's and the supervisor's state", () => {
  const status = (over: Partial<typeof summary>) => sidebarView({ ...summary, ...over }, false, t).status.map((x) => [x.part, x.text, x.tone]);
  const sup = { idle: 0, copilot: 0, autopilot: 0, offline: 0 };
  assert.deepEqual(status({}), [["Engine", "On", "on"], ["Supervisor", "Autopilot", "on"]]);
  assert.deepEqual(status({ engine: { running: 1, stopped: 1, error: 0 }, supervisor: { ...sup, idle: 2 } }), [["Engine", "1/2 on", "off"], ["Supervisor", "Idle", "off"]]);
  assert.deepEqual(status({ engine: { running: 0, stopped: 2, error: 0 }, supervisor: { ...sup, idle: 1, copilot: 1 } }), [["Engine", "Off", "off"], ["Supervisor", "1/2 copilot", "on"]]);
  assert.deepEqual(status({ engine: { running: 1, stopped: 0, error: 1 }, supervisor: { ...sup, autopilot: 1, offline: 1 } }), [["Engine", "1 error", "error"], ["Supervisor", "1/2 offline", "error"]]);
  assert.deepEqual(status({ repos: 0, engine: { running: 0, stopped: 0, error: 0 }, supervisor: sup }), [["Engine", "–", "unknown"], ["Supervisor", "–", "unknown"]], "no repository is not loading");
  assert.deepEqual(status({ engine: { running: 0, stopped: 0, error: 2 }, supervisor: sup })[1], ["Supervisor", "–", "unknown"], "no panel could be read");
});

test("sidebarView: a placeholder before the first summary; a failed subscription says so and keeps no old number", () => {
  const all = (v: ReturnType<typeof sidebarView>) => [...v.status, ...v.tiles, ...v.today].map((x) => ("text" in x ? x.text : x.value));
  assert.deepEqual(all(sidebarView(null, false, t)), ["…", "…", "…", "…", "…", "…"]);
  assert.deepEqual(all(sidebarView(summary, true, t)), ["Unavailable", "–", "–", "–", "–", "–"]);
  assert.ok(sidebarView(summary, true, t).tiles.every((tile) => !tile.live));
});

test("otherRepoNeeds excludes the current repository and clears counts on failure", () => {
  const read = (failed: boolean) => otherRepoNeeds(summary, failed, ["a", "b"], "a");
  assert.deepEqual(read(false), { total: 2, counts: new Map([["b", 2]]) });
  assert.deepEqual(read(true), { total: 0, counts: new Map() });
  assert.equal(otherRepoNeeds(null, false, ["a", "b"], "a").total, 0);
});

test("localDayStart: the local midnight", () => {
  const d = new Date(localDayStart(NOW));
  assert.deepEqual([d.getHours(), d.getMinutes(), d.getSeconds()], [0, 0, 0]);
  assert.ok(localDayStart(NOW) <= NOW && NOW - localDayStart(NOW) <= 25 * 3600_000);
});

test("reportDayStart: Tokyo midnight is 15:00 UTC on the day before, with a UTC browser, and the sidebar counts from it", () => {
  const now = Date.parse("2026-12-28T04:00:00Z");
  const tokyo = Date.parse("2026-12-27T15:00:00Z");
  assert.equal(reportDayStart(now, "Asia/Tokyo"), tokyo);
  assert.equal(reportDayStart(now, undefined), localDayStart(now), "no zone: the browser day, as before");
  const p = panel({ day: { opened: [tokyo - 1, tokyo, now], merged: [tokyo - 3600_000, tokyo + 1] } });
  const s = sidebarOf([{ repo: "acme/widgets", forYou: counts(0), read: side("/x", p), host: hostOf(false) }], reportDayStart(now, "Asia/Tokyo"));
  assert.deepEqual([s.todayOpened, s.todayMerged], [2, 1], "the cutoff counts, an earlier event does not");
});

test("reportDayStart: New York on 2026-11-01 keeps one start through both 01:30s and counts an event at 04:59 UTC on the 2nd", () => {
  const zone = "America/New_York";
  const start = Date.parse("2026-11-01T04:00:00Z");
  for (const at of ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z", "2026-11-02T04:59:00Z"]) assert.equal(reportDayStart(Date.parse(at), zone), start);
  assert.equal(reportDayStart(Date.parse("2026-11-02T05:00:00Z"), zone), Date.parse("2026-11-02T05:00:00Z"), "the next clock tick after midnight starts the new day");
  const p = panel({ day: { opened: [Date.parse("2026-11-02T04:59:00Z")], merged: [] } });
  assert.equal(sidebarOf([{ repo: "acme/widgets", forYou: counts(0), read: side("/x", p), host: hostOf(false) }], start).todayOpened, 1);
});

test("sidebar events: one of another start is dropped, one with none (an older server) is taken, and nothing shows while the zone is unknown", () => {
  const a = Date.parse("2026-12-27T15:00:00Z");
  const b = Date.parse("2026-12-27T23:00:00Z");
  assert.equal(takesEvent({ dayStart: a }, a), true);
  assert.equal(takesEvent({ dayStart: a }, b), false, "a late event of the zone that was replaced");
  assert.equal(takesEvent({}, b), true);
  const old = { ...summary, dayStart: a, todayOpened: 9 };
  assert.equal(shownSummary(old, a, false), old);
  assert.equal(shownSummary(old, b, false), null, "after a zone change the old counts never come back: loading until the new feed answers");
  assert.equal(shownSummary(old, a, true), null, "before the preference answers");
  assert.equal(shownSummary(null, a, false), null);
});

test("readDay: a matching answer is one read; a forced read passes refresh; an answer of another day reads once more past the cache", async () => {
  const since = "2026-12-27T15:00:00.000Z";
  const old = "2026-12-26T15:00:00.000Z";
  const answer = (s: string | null) => ({ status: "ok", day: { since: s } });
  const run = async (forced: boolean, ...answers: ReturnType<typeof answer>[]) => {
    const calls: (true | undefined)[] = [];
    const got = await readDay(async (refresh) => { calls.push(refresh); return answers[calls.length - 1] ?? answers.at(-1)!; }, since, forced);
    return { calls, got };
  };
  assert.deepEqual((await run(false, answer(since))).calls, [undefined], "a plain poll keeps the server cache");
  assert.deepEqual((await run(true, answer(since))).calls, [true], "a forced refresh skips it");
  const crossed = await run(false, answer(old), answer(since));
  assert.deepEqual(crossed.calls, [undefined, true], "the day changed during the read");
  assert.equal(crossed.got.day.since, since);
  assert.deepEqual((await run(false, answer(null))).calls, [undefined], "an older CLI names no day: no second read");
  assert.equal((await run(false, answer(old), answer(old))).calls.length, 2, "at most one more read");
  assert.deepEqual((await run(false, { status: "no-checkout" } as never)).calls, [undefined]);
});

test("staleDay: a fresh summary of another day is old; one without since says nothing", () => {
  const since = "2026-12-27T15:00:00.000Z";
  assert.equal(staleDay(since, since), false);
  assert.equal(staleDay("2026-12-28T15:00:00.000Z", since), true);
  assert.equal(staleDay(null, since), false);
  assert.equal(staleDay(undefined, since), false);
});

// Paseo's contract: when the handler's promise settles, the subscription closes and its signal aborts; later pushes drop.
function subscribeSidebar(handler: ReturnType<typeof sidebarHandler>) {
  const ctl = new AbortController();
  const got: { events: unknown[]; closed: string | null } = { events: [], closed: null };
  const close = (why: string) => { got.closed = why; ctl.abort(); };
  const push = async (e: unknown) => { if (!ctl.signal.aborted) got.events.push(e); };
  const ended = handler({ dayStart: DAY }, { push, signal: ctl.signal }).then(() => close("done"), (e: Error) => close(e.message));
  return { got, ended, release: () => ctl.abort() };
}

test("sidebarHandler: the subscription stays open past a slow panel read and ends when the subscriber leaves", async () => {
  const f = fakes();
  const cli = f.deps.cli;
  let finishRead = () => {};
  const slow = new Promise<void>((res) => { finishRead = res; });
  const turn = () => new Promise((res) => setImmediate(res)); // every pending promise step runs first
  const slowCli: ApmDeps["cli"] = async (...a) => { await slow; return cli(...a); };
  const apm = createApm({ ...f.deps, cli: slowCli, read: readVia(slowCli) });
  const s = subscribeSidebar(sidebarHandler(async () => ["acme/widgets"], apm.watchSidebar));
  await turn();
  assert.equal(s.got.closed, null, "still open while the panel is read");
  finishRead();
  await turn();
  assert.equal(s.got.events.length, 1);
  assert.equal((s.got.events[0] as { dayStart: number }).dayStart, DAY, "the event names the start it counted from");
  assert.equal(s.got.closed, null, "still open after the first push");
  f.outputs["engine panel --live --json"] = panel({ live: true, decisions: [decision("d-9")] });
  await apm.retry("acme/widgets", "r1");
  await turn();
  assert.equal((s.got.events.at(-1) as { needsYou: number }).needsYou, 1, "later changes still arrive");
  s.release();
  await s.ended;
  assert.equal(s.got.closed, "done");
});

test("sidebarHandler: a subscriber that left while the settings were read starts no watch", async () => {
  let watched = 0;
  const s = subscribeSidebar(sidebarHandler(async () => { await null; s.release(); return ["acme/widgets"]; }, async () => { watched++; }));
  await s.ended;
  assert.equal(watched, 0);
});

test("sidebarHandler: unreadable settings close the subscription with the error", async () => {
  const apm = createApm(fakes().deps);
  const s = subscribeSidebar(sidebarHandler(async () => { throw new Error("APM settings are invalid"); }, apm.watchSidebar));
  await s.ended;
  assert.equal(s.got.closed, "APM settings are invalid");
});

// The feeds of index.server.ts, each started the way the server starts it.
function feedStarts(apm: ReturnType<typeof createApm>): [string, ReturnType<typeof feedHandler<{ repo: string }, unknown>>][] {
  const parts = (["status", "inbox", "runs", "runtime"] as const).map((part): [string, ReturnType<typeof feedHandler<{ repo: string }, unknown>>] =>
    [part, feedHandler<{ repo: string }, unknown>(({ repo }, push, signal) => apm.watch(repo, part, push, signal))]);
  return [
    ...parts,
    ["for-you", feedHandler<{ repo: string }, unknown>(({ repo }, push, signal) => apm.watchForYou(repo, push, signal))],
    ["line", feedHandler<{ repo: string }, unknown>(({ repo }, push, signal) => apm.watchLine(repo, push, signal))],
  ];
}

function subscribeFeed(handler: ReturnType<typeof feedHandler<{ repo: string }, unknown>>, repo: string) {
  const ctl = new AbortController();
  const got: { events: unknown[]; closed: string | null } = { events: [], closed: null };
  const close = (why: string) => { got.closed = why; ctl.abort(); };
  const push = async (e: unknown) => { if (!ctl.signal.aborted) got.events.push(e); };
  const ended = handler({ repo }, { push, signal: ctl.signal }).then(() => close("done"), (e: Error) => close(e.message));
  return { got, ended, release: () => ctl.abort() };
}

test("feedHandler: a feed that cannot start closes the subscription with the error (#2068)", async () => {
  const apm = createApm(fakes().deps);
  for (const [name, handler] of feedStarts(apm)) {
    const s = subscribeFeed(handler, "acme/gone");
    await s.ended;
    assert.equal(s.got.closed, "acme/gone is not one of the configured repositories.", name);
    assert.equal(s.got.events.length, 0, name);
  }
});

test("feedHandler: a started feed stays open past its first push, gets a later change and ends when the subscriber leaves (#2068)", async () => {
  const turn = () => new Promise((res) => setImmediate(res));
  for (const name of ["status", "inbox", "runs", "runtime", "for-you", "line"]) {
    let id = "a";
    const f = fakes();
    const apm = createApm({ ...f.deps, line: { ...f.deps.line, identityOf: () => id, servedIdentity: () => undefined } });
    const handler = feedStarts(apm).find(([n]) => n === name)![1];
    const s = subscribeFeed(handler, "acme/widgets");
    for (let i = 0; i < 5; i++) await turn();
    // The line feed sends nothing at open; every other feed sends its first read.
    const first = name === "line" ? 0 : 1;
    assert.equal(s.got.events.length, first, `${name}: the first push`);
    assert.equal(s.got.closed, null, `${name}: open after the start`);
    // A change after the start: a decision, a run and a pause reach every panel part.
    f.outputs["engine panel --live --json"] = panel({
      live: true, decisions: [decision("d-9")], runs: [run(), run({ run: "r2", ref: { issue: 99, pr: null } })], runsTotal: 2,
      runtime: [{ id: "rt-1", kind: "pause", provider: "codebuddy", reason: "test", by: "alice", at: iso(0), until: null }],
    });
    id = "b";
    await apm.retry("acme/widgets", "r1");
    apm.lineTicked("acme/widgets");
    for (let i = 0; i < 5; i++) await turn();
    assert.equal(s.got.events.length, first + 1, `${name}: a later change arrives`);
    assert.equal(s.got.closed, null, `${name}: still open after the change`);
    s.release();
    await s.ended;
    assert.equal(s.got.closed, "done", name);
  }
});

test("feedHandler: a subscriber that leaves while the feed starts settles the handler with no error and leaves no timer (#2068)", async () => {
  const turn = () => new Promise((res) => setImmediate(res));
  // Two places where the start waits: the repository check and the first read (the line feed has no read).
  for (const gate of ["checkRepo", "read"] as const) {
    for (const name of ["status", "inbox", "runs", "runtime", "for-you", "line"]) {
      if (gate === "read" && name === "line") continue;
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const active = new Set<number>();
      let tid = 0;
      const f = fakes({
        checkRepo: async (repo) => { if (gate === "checkRepo") await held; return repo; },
        setTimer: (fn) => { const id = ++tid; active.add(id); void fn; return id; },
        clearTimer: (h) => { active.delete(h as number); },
      });
      const apm = createApm({ ...f.deps, read: async (c, op, a) => { if (gate === "read") await held; return readVia(f.deps.cli)(c, op, a); } });
      const handler = feedStarts(apm).find(([n]) => n === name)![1];
      const s = subscribeFeed(handler, "acme/widgets");
      await turn();
      s.release();
      release();
      await s.ended;
      assert.equal(s.got.closed, "done", `${name} (${gate}): settles with no error`);
      assert.equal(active.size, 0, `${name} (${gate}): no timer left`);
    }
  }
});

test("feedHandler: a subscriber that left before the start starts no watch (#2068)", async () => {
  let started = 0;
  const handler = feedHandler<{ repo: string }, unknown>(async () => { started++; });
  const ctl = new AbortController();
  ctl.abort();
  await handler({ repo: "acme/widgets" }, { push: async () => {}, signal: ctl.signal });
  assert.equal(started, 0);
});

test("watchSidebar: a write to one repository reads only that repository again", async () => {
  const f = fakes({ checkoutOf: async (repo) => `/src/${repo.split("/")[1]}` });
  const apm = createApm(f.deps);
  const ctl = new AbortController();
  await apm.watchSidebar(["acme/widgets", "acme/gadgets"], DAY, () => {}, ctl.signal);
  assert.deepEqual(f.calls.map((c) => c.checkout).sort(), [...Array(3).fill("/src/gadgets"), ...Array(3).fill("/src/widgets")]);
  await apm.retry("acme/widgets", "r1");
  await new Promise((res) => setTimeout(res, 10));
  const panelReads = f.calls.filter((c) => c.args[1] === "panel").map((c) => c.checkout);
  assert.deepEqual(panelReads.sort(), [...Array(3).fill("/src/gadgets"), ...Array(6).fill("/src/widgets")], "the other repository stays cached");
  ctl.abort();
});

test("watchSidebar: reads the sidebar, inbox and runs parts, never the whole live panel, pushes only a changed summary, and runs nothing but engine panel", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  const pushed: unknown[] = [];
  const statusPushed: unknown[] = [];
  const ctl = new AbortController();
  await apm.watch("acme/widgets", "status", (e) => void statusPushed.push(e), ctl.signal);
  await apm.watchSidebar(["acme/widgets"], DAY, (e) => void pushed.push(e), ctl.signal);
  assert.deepEqual(f.calls.map((c) => c.args.join(" ")), ["engine panel --live --part status --json", "engine panel --live --part sidebar --json", "engine panel --live --part inbox --json", "engine panel --live --part runs --json"], "each reads only its own part");
  assert.equal(pushed.length, 1);
  // The sidebar's read timer: the last timer is its heartbeat, armed after it.
  f.timers[f.timers.length - 2]();
  await new Promise((res) => setTimeout(res, 10));
  assert.equal(pushed.length, 1, "an unchanged summary is not pushed again");
  f.outputs["engine panel --live --json"] = panel({ live: true, decisions: [decision("d-9")] });
  await apm.retry("acme/widgets", "r1");
  await new Promise((res) => setTimeout(res, 10));
  assert.equal((pushed.at(-1) as { needsYou: number }).needsYou, 1, "a write to the repository pushes at once");
  ctl.abort();
});

test("board reads: board open and APM open read each part of the live panel once per repository, never the whole panel, with no history or attention read (#1304, #1559)", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  const ctl = new AbortController();
  const pushed: unknown[] = [];
  const push = (e: unknown) => void pushed.push(e);
  // Board open: the rich sidebar over every repository. APM open on Active: the four subscriptions.
  await apm.watchSidebar(["acme/widgets"], DAY, push, ctl.signal);
  await apm.watch("acme/widgets", "status", push, ctl.signal);
  await apm.watch("acme/widgets", "inbox", push, ctl.signal);
  await apm.watch("acme/widgets", "runs", push, ctl.signal);
  await apm.watch("acme/widgets", "runtime", push, ctl.signal);
  assert.equal(pushed.length, 5);
  assert.deepEqual(f.calls.map((c) => c.args.join(" ")), ["sidebar", "inbox", "runs", "status", "runtime"].map((part) => `engine panel --live --part ${part} --json`), "one read for each part");
  assert.ok(!f.calls.some((c) => c.args[1] === "runs"), "no history page and no attention page at open");
  ctl.abort();
});

test("live panel parity: the shared feed and the sidebar keep their counts on the live read (#1304)", () => {
  const liveRows = [run(), run({ run: "r2", state: "waiting" })];
  const historyRows = [run({ run: "e1", state: "recorded" }), run({ run: "e2", state: "recorded" })];
  const queued = [{ role: "implementer", phase: "implement", issue: 7, pr: null, attempt: 1, at: iso(0), reasons: [], selfClearing: false }];
  const full = panel({
    runs: [...liveRows, ...historyRows], runsTotal: 4, runsMore: 2, runsCursor: "e2",
    day: { opened: [NOW - 1000], merged: [NOW - 2000] }, queue: 1, queued,
    promotions: [{ at: iso(0), issue: 7, title: null, why: "merged", quota: "ok" }],
    relays: [{ at: iso(0), issue: 7, relayedBy: null, origin: null, text: "go" }],
    attention: 1,
  });
  const live = panel({
    live: true, runs: liveRows, runsTotal: liveRows.length, runsMore: 0, runsCursor: null,
    day: { opened: [NOW - 1000], merged: [NOW - 2000] }, queue: 1, queued,
    promotions: [], relays: [], attention: 1,
  });
  assert.equal(livePanelSchema.parse({ ...live, live: true }).live, true);
  const host = hostOf(false);
  const fullStatus = partOf("acme/widgets", "status", { checkout: "/x", panel: full, error: null }, host, NOW) as EngineStatus;
  const liveStatus = partOf("acme/widgets", "status", { checkout: "/x", panel: live, error: null }, host, NOW) as EngineStatus;
  assert.deepEqual(liveStatus.counts, fullStatus.counts, "running count and wait count stay equal");
  assert.deepEqual(liveStatus.openDecisions, fullStatus.openDecisions);
  assert.deepEqual(liveStatus.panel?.capacity, fullStatus.panel?.capacity, "capacity stays equal");
  assert.deepEqual(liveStatus.panel?.queue, fullStatus.panel?.queue, "queued jobs stay equal");
  assert.deepEqual(liveStatus.panel?.providers, fullStatus.panel?.providers);
  assert.deepEqual(liveStatus.panel?.attention, fullStatus.panel?.attention);
  const fullInbox = partOf("acme/widgets", "inbox", { checkout: "/x", panel: full, error: null }, host, NOW) as Inbox;
  const liveInbox = partOf("acme/widgets", "inbox", { checkout: "/x", panel: live, error: null }, host, NOW) as Inbox;
  assert.deepEqual(liveInbox.decisions, fullInbox.decisions, "decisions stay equal");
  assert.deepEqual(liveInbox.permissions, fullInbox.permissions, "permission requests stay equal");
  assert.deepEqual(live.toApprove, full.toApprove, "runs waiting only for approval stay equal");
  const fullRuns = runsFeedSchema.parse(partOf("acme/widgets", "runs", { checkout: "/x", panel: full, error: null }, host, NOW));
  const liveRuns = runsFeedSchema.parse(partOf("acme/widgets", "runs", { checkout: "/x", panel: live, error: null }, host, NOW));
  assert.deepEqual(liveRuns, { repo: "acme/widgets", runs: liveRows, runsTotal: liveRows.length, runsMore: 0, runsCursor: null, queued, error: null });
  assert.deepEqual(fullRuns.runs, [...liveRows, ...historyRows]);
  assert.deepEqual(liveRuns.queued, fullRuns.queued, "queued jobs stay equal");
  const fullSide = sidebarOf([{ repo: "acme/widgets", forYou: counts(0), read: side("/x", full), host }], DAY);
  const liveSide = sidebarOf([{ repo: "acme/widgets", forYou: counts(0), read: side("/x", live), host }], DAY);
  assert.deepEqual([liveSide.engine, liveSide.running, liveSide.todayOpened, liveSide.todayMerged],
    [fullSide.engine, fullSide.running, fullSide.todayOpened, fullSide.todayMerged],
    "the sidebar keeps engine, running, opened-today and merged-today");
});

test("panel from an older engine: only overseer and overseerMode still read as the supervisor and its mode", () => {
  const { supervisor, ...rest } = panel();
  const old = panelSchema.parse({ ...rest, overseer: supervisor, overseerMode: "on" });
  const s = partOf("acme/widgets", "status", { checkout: "/src/widgets", panel: old, error: null }, null, NOW) as EngineStatus;
  assert.equal(s.panel?.supervisor?.agentId, "agent-o");
  assert.equal(s.panel?.supervisorMode, "autopilot");
  const decision = { ...panel().decisions[0], notifySupervisor: undefined, notifyOverseer: false };
  const quiet = partOf("acme/widgets", "status", { checkout: "/src/widgets", panel: { ...old, decisions: [decision] } as never, error: null }, null, NOW) as EngineStatus;
  assert.equal(quiet.openDecisions, 0, "a stored notifyOverseer: false is not counted");
});

test("eventText: run.created shows the provider, the model and why; an event without why shows no empty text (#838 AC-7)", () => {
  assert.equal(eventText({ kind: "run.created", provider: "codex", model: "gpt-x", why: "balancer: codex: 90% headroom, load 0" }), "created on codex (gpt-x) · balancer: codex: 90% headroom, load 0");
  assert.equal(eventText({ kind: "run.created", provider: "claude", model: null }), "created on claude");
  assert.equal(eventText({ kind: "run.created" }), "created");
});

test("the supervisor schema accepts the provider and its reason, and an older panel without them (#838 AC-8)", () => {
  const sup = { id: null, host: null, since: null, seen: null, agentId: "a1", online: true };
  const parse = (extra: object) => panelSchema.shape.supervisor.unwrap().unwrap().safeParse({ ...sup, ...extra });
  assert.equal(parse({ provider: "codex", providerReason: "balancer: codex: 90% headroom, load 0" }).success, true);
  assert.equal(parse({}).success, true);
});

// A new subscription gets the last good panel read at once, then the fresh one.
function held() {
  const f = fakes();
  const clockAt = { now: NOW };
  const cli = f.deps.cli;
  let gate: Promise<void> | null = null;
  let fail = false;
  const hold = () => { let open = () => {}; gate = new Promise<void>((res) => { open = res; }); return () => { gate = null; open(); }; };
  const heldCli: ApmDeps["cli"] = async (...a) => { if (gate && a[1][1] === "panel") await gate; if (fail) throw new Error("boom"); return cli(...a); };
  const deps: ApmDeps = { ...f.deps, now: () => clockAt.now, cli: heldCli, read: readVia(heldCli) };
  return { f, deps, clockAt, hold, failing: (v: boolean) => { fail = v; } };
}
const settle = () => new Promise((res) => setTimeout(res, 10));

test("apm server: a new subscription gets the last good read while the fresh read is held, then the fresh one; an equal event is not pushed twice (#950)", async () => {
  const h = held();
  const apm = createApm(h.deps);
  const first = new AbortController();
  await apm.watch("acme/widgets", "status", () => {}, first.signal);
  first.abort();
  h.clockAt.now += 4_000;
  const release = h.hold();
  h.f.outputs["engine panel --live --json"] = panel({ live: true, queue: 4 });
  const got: EngineStatus[] = [];
  const ctl = new AbortController();
  const done = apm.watch("acme/widgets", "status", (e) => void got.push(e as EngineStatus), ctl.signal);
  await settle();
  assert.equal(got.length, 1, "the last read is pushed while the fresh read is held");
  assert.equal(got[0].panel?.queue, 0);
  release();
  await done;
  assert.equal(got.length, 2);
  assert.equal(got[1].panel?.queue, 4, "the fresh read follows");
  ctl.abort();
  // An unchanged fresh read adds no second event.
  const again: EngineStatus[] = [];
  const ctl2 = new AbortController();
  await apm.watch("acme/widgets", "status", (e) => void again.push(e as EngineStatus), ctl2.signal);
  assert.equal(again.length, 1);
  ctl2.abort();
});

test("apm server: a last read older than 10 minutes, and a failed read, are not pushed first (#950)", async () => {
  const h = held();
  const apm = createApm(h.deps);
  await apm.read("acme/widgets", "status", true);
  h.clockAt.now += LAST_READ_MAX_MS + 1;
  let release = h.hold();
  const got: unknown[] = [];
  const ctl = new AbortController();
  void apm.watch("acme/widgets", "status", (e) => void got.push(e), ctl.signal);
  await settle();
  assert.equal(got.length, 0, "too old");
  release();
  await settle();
  assert.equal(got.length, 1);
  ctl.abort();

  const h2 = held();
  h2.failing(true);
  const apm2 = createApm(h2.deps);
  assert.ok((await apm2.read("acme/widgets", "status", true)).error);
  h2.failing(false);
  h2.clockAt.now += 4_000;
  release = h2.hold();
  const got2: unknown[] = [];
  const ctl2 = new AbortController();
  void apm2.watch("acme/widgets", "status", (e) => void got2.push(e), ctl2.signal);
  await settle();
  assert.equal(got2.length, 0, "a failed read is no last read");
  release();
  ctl2.abort();
});

test("apm server: a failed read does not replace the last good read (#950)", async () => {
  const h = held();
  const apm = createApm(h.deps);
  await apm.read("acme/widgets", "status", true);
  h.failing(true);
  assert.ok((await apm.read("acme/widgets", "status", true)).error);
  h.failing(false);
  h.clockAt.now += 4_000;
  const release = h.hold();
  const got: EngineStatus[] = [];
  const ctl = new AbortController();
  void apm.watch("acme/widgets", "status", (e) => void got.push(e as EngineStatus), ctl.signal);
  await settle();
  assert.equal(got.length, 1);
  assert.equal(got[0].error, null);
  release();
  ctl.abort();
});

test("apm server: after a write no last read from before it is pushed, including a read that was running during it (#950)", async () => {
  const h = held();
  const apm = createApm(h.deps);
  await apm.read("acme/widgets", "status", true);
  await apm.decide("acme/widgets", "d-0", "retry");
  h.clockAt.now += 4_000;
  let release = h.hold();
  const got: unknown[] = [];
  const ctl = new AbortController();
  void apm.watch("acme/widgets", "status", (e) => void got.push(e), ctl.signal);
  await settle();
  assert.equal(got.length, 0, "the write dropped the last read");
  release();
  await settle();
  ctl.abort();

  // A read that starts before a write and ends after it.
  const h2 = held();
  const apm2 = createApm(h2.deps);
  release = h2.hold();
  const running = apm2.read("acme/widgets", "status", true);
  await settle();
  await apm2.retry("acme/widgets", "r1"); // the write ends while the read is still held
  release();
  await running;
  h2.clockAt.now += 4_000;
  const release2 = h2.hold();
  const got2: unknown[] = [];
  const ctl2 = new AbortController();
  void apm2.watch("acme/widgets", "status", (e) => void got2.push(e), ctl2.signal);
  await settle();
  assert.equal(got2.length, 0, "a read from before the write is not the last read");
  release2();
  ctl2.abort();
});

test("watchSidebar: pushes the last reads at once when every repository has one, and waits for the fresh reads when one has none (#950)", async () => {
  const h = held();
  const apm = createApm({ ...h.deps, checkoutOf: async (repo) => `/src/${repo.split("/")[1]}` });
  const warm = new AbortController();
  await apm.watchSidebar(["acme/widgets", "acme/gadgets"], DAY, () => {}, warm.signal);
  warm.abort();
  h.clockAt.now += 4_000;
  let release = h.hold();
  const got: unknown[] = [];
  const ctl = new AbortController();
  void apm.watchSidebar(["acme/widgets", "acme/gadgets"], DAY, (e) => void got.push(e), ctl.signal);
  await settle();
  assert.equal(got.length, 1, "both have a last read");
  release();
  await settle();
  assert.equal(got.length, 1, "the equal fresh summary is not pushed again");
  ctl.abort();

  h.clockAt.now += 4_000;
  release = h.hold();
  const got2: unknown[] = [];
  const ctl2 = new AbortController();
  void apm.watchSidebar(["acme/widgets", "acme/other"], DAY, (e) => void got2.push(e), ctl2.signal);
  await settle();
  assert.equal(got2.length, 0, "acme/other has no last read");
  release();
  await settle();
  assert.equal(got2.length, 1);
  ctl2.abort();
});

test("runSlots: free, filled and over-capacity slots, from the engine's slot flag", () => {
  const a = run({ run: "a", slot: true, times: { admitted: iso(3000), started: iso(3000) } });
  const b = run({ run: "b", slot: true, times: { admitted: iso(2000), started: iso(2000) } });
  const plainWait = run({ run: "c", state: "waiting", slot: false });
  const other = run({ run: "d", role: "verifier", slot: true });
  const [impl, ver, rev] = runSlots([{ role: "implementer", max: 3 }, { role: "verifier", max: 1 }, { role: "reviewer", max: 2 }], [b, plainWait, a, other]);
  assert.deepEqual(impl.filled.map((r) => r.run), ["a", "b"]); // oldest first, a plain wait holds none
  assert.equal(impl.over, 0);
  assert.equal(ver.filled.length, 1);
  assert.deepEqual([rev.filled.length, rev.over], [0, 0]);
  const over = runSlots([{ role: "implementer", max: 1 }], [a, b]);
  assert.deepEqual([over[0].filled.length, over[0].over], [2, 1]);
  // A row from an older engine has no slot flag: the Active filter decides.
  // It follows the engine's rule: a published, an unrouted failed and a plain waiting run hold none; a permission wait holds one.
  const old = runSlots([{ role: "implementer", max: 2 }], [
    run({ run: "x", state: "running" }), run({ run: "y", state: "published" }), run({ run: "z", state: "failed" }),
    run({ run: "w", state: "waiting", note: "waiting for claude quota" }), run({ run: "p", state: "waiting", note: "permission: npm view x" }),
  ]);
  assert.deepEqual(old[0].filled.map((r) => r.run).sort(), ["p", "x"]);
  assert.equal(old[0].over, 0);
});

test("run rows without title and slot still parse", () => {
  const row = run();
  assert.equal(runsFeedSchema.parse({ repo: "acme/widgets", runs: [row], error: null }).runs[0].slot, undefined);
  assert.equal(runsFeedSchema.parse({ repo: "acme/widgets", runs: [{ ...row, title: null, slot: false }], error: null }).runs[0].slot, false);
});

test("runs panel helpers: ended block, caption, card role row, leaving cells, empty line and the Active count", () => {
  const a = run({ run: "a", slot: true });
  const waiting = run({ run: "w", state: "waiting", slot: false });
  const quota = run({ run: "q", state: "suspended", slot: false });
  const done = run({ run: "d", state: "published", slot: false });
  const failed = run({ run: "f", state: "failed", slot: false });
  const slots = runSlots([{ role: "implementer", max: 1 }], [a, waiting, quota, done, failed]);
  // The Active count is the runs that fill a cell; the ended block holds only finished runs without a slot.
  assert.deepEqual([...slotRuns(slots)], ["a"]);
  assert.deepEqual(endedRuns([a, waiting, quota, done, failed], slots).map((r) => r.run), ["d", "f"]);
  // The caption follows refText: the issue for an implementer, the PR for the other roles, the role without either.
  assert.equal(runCaption(run({ ref: { issue: 1059, pr: 1097 } })), "#1059");
  assert.equal(runCaption(run({ role: "reviewer", ref: { issue: 1059, pr: 1097 } })), "#1097");
  assert.equal(runCaption(run({ role: "reviewer", ref: { issue: 5, pr: null } })), "#5");
  assert.equal(runCaption(run({ role: "reviewer", ref: { issue: null, pr: null } })), "reviewer");
  // The card's Role row comes from the newest row: it changes when the run stops holding its slot.
  assert.equal(slotWhere(slots, a), "implementer, slot 1 of 1");
  const over = { ...a, state: "published", slot: false };
  assert.equal(slotWhere(runSlots([{ role: "implementer", max: 1 }], [over]), over), "ended, holds no slot");
  assert.equal(slotWhere(slots, waiting), "implementer, holds no slot");
  // A leaving cell keeps its place but takes no slot: the new run is not over capacity during the exit.
  assert.deepEqual(cellPlan([true, false, false], 2), [{ over: false, divider: false }, { over: false, divider: false }, { over: false, divider: false }]);
  assert.deepEqual(cellPlan([false, false, false, true], 2), [{ over: false, divider: false }, { over: false, divider: false }, { over: true, divider: true }, { over: false, divider: false }]);
  // The empty line: Needs attention is empty only without an attention run, the other filters without a filled cell.
  assert.equal(runsEmpty("attention", 1, 0), false);
  assert.equal(runsEmpty("attention", 0, 2), true);
  assert.equal(runsEmpty("active", 0, 0), true);
  assert.equal(runsEmpty("all", 0, 1), false);
});

test("runs sections: a late answer writes no row; pages join without duplicates and a restart replaces (#1304)", () => {
  const req = { repo: "acme/widgets", filter: "attention" as const, base: "" };
  assert.equal(isCurrent(req, req), true);
  assert.equal(isCurrent(req, { ...req, repo: "acme/other" }), false, "a repository change drops the answer");
  assert.equal(isCurrent(req, { ...req, filter: "all" }), false, "a filter change drops the answer");
  assert.equal(isCurrent(req, { ...req, base: "r9" }), false, "a page base change drops the answer");
  const id = (runId: string) => run({ run: runId });
  assert.deepEqual(joinPage([id("a")], [id("b"), id("c")], false, new Set(["live"])).map((r) => r.run), ["a", "b", "c"]);
  assert.deepEqual(joinPage([id("a")], [id("a"), id("b"), id("live")], false, new Set(["live"])).map((r) => r.run), ["a", "b"], "a repeat run id drops");
  assert.deepEqual(joinPage([id("a")], [id("b")], true, new Set()).map((r) => r.run), ["b"], "a restarted page replaces the old pages");
  assert.deepEqual(joinPage([id("a")], [], undefined, new Set()).map((r) => r.run), ["a"], "an empty page keeps the kept rows");
});

test("runs sections: the attention label keeps the panel count until its page arrives whole (#1304)", () => {
  const rows = [run({ run: "a" }), run({ run: "b" })];
  assert.equal(attentionLabelCount(null, null, 0, 3), 3, "no rows yet: the panel count names the filter");
  assert.equal(attentionLabelCount([], "gone", 0, 3), 3, "a failed read: the panel count names the filter");
  assert.equal(attentionLabelCount(rows, null, 4, 6), 6, "rows past the one page stay unread: the panel count wins");
  assert.equal(attentionLabelCount(rows, null, 0, 2), 2, "a whole page: the loaded row count names the filter");
});

// The deferred answers behind the Runs section tracker: each test resolves or rejects them by hand.
const flush = () => new Promise((res) => setImmediate(res, 0));
const track = () => {
  const emitted: SectionsSnap[] = [];
  const attentionAnswers: { resolve(v: PageResult): void; reject(e: unknown): void }[] = [];
  const historyAnswers: { resolve(v: PageResult): void; reject(e: unknown): void }[] = [];
  const runAnswers: { resolve(v: unknown): void; reject(e: unknown): void }[] = [];
  const calls: string[] = [];
  const fetch: FetchRunsSections = {
    attentionPage: (repo) => {
      calls.push(`attention:${repo}`);
      return new Promise<PageResult>((resolve, reject) => void attentionAnswers.push({ resolve, reject }));
    },
    runsPage: (repo, before) => {
      calls.push(`history:${repo}:${before ?? "-"}`);
      return new Promise<PageResult>((resolve, reject) => void historyAnswers.push({ resolve, reject }));
    },
    runRecord: (repo, runId) => {
      calls.push(`run:${repo}:${runId}`);
      return new Promise<unknown>((resolve, reject) => void runAnswers.push({ resolve, reject }));
    },
  };
  const tracker = createRunsTracker(fetch, (s) => void emitted.push(structuredClone(s)), String);
  return { tracker, emitted, calls, attentionAnswers, historyAnswers, runAnswers };
};
const recordOf = (runId: string) => ({ ...run({ run: runId }), backend: { agentId: `agent-${runId}` } });

test("runs tracker: a deep-link answer after a repository switch writes nothing and consumes no nonce (#1304)", async () => {
  const t = track();
  const opened: string[] = [];
  const settled: number[] = [];
  t.tracker.select("acme/a", "active", "", new Set());
  t.tracker.deepLink("acme/a", "r9", 7, (r) => void opened.push(r.run), (n) => void settled.push(n));
  assert.deepEqual(t.calls, ["run:acme/a:r9"]);
  t.tracker.select("acme/b", "active", "", new Set());
  t.runAnswers[0].resolve(recordOf("r9"));
  await flush();
  await flush();
  assert.equal(opened.length, 0, "the old repository's row never opens in the new repository");
  assert.equal(settled.length, 0, "the old nonce is not consumed in the new repository");
  // A deep link in the current repository still applies, and a failure still consumes its nonce there.
  t.tracker.deepLink("acme/b", "r9", 8, (r) => void opened.push(r.run), (n) => void settled.push(n));
  t.runAnswers[1].resolve(recordOf("r9"));
  await flush();
  await flush();
  assert.deepEqual(opened, ["r9"]);
  assert.deepEqual(settled, [8]);
  t.tracker.deepLink("acme/b", "r8", 9, (r) => void opened.push(r.run), (n) => void settled.push(n));
  t.runAnswers[2].reject(new Error("gone"));
  await flush();
  await flush();
  assert.deepEqual(opened, ["r9"], "a failed read opens nothing");
  assert.deepEqual(settled, [8, 9], "a failed read still consumes its nonce in its own repository");
});

test("runs tracker: a live tick while the first history page loads sends no second request and keeps the answer (#1304)", async () => {
  const t = track();
  t.tracker.select("acme/a", "all", "", new Set(["live"]));
  assert.deepEqual(t.calls, ["history:acme/a:-"]);
  t.tracker.select("acme/a", "all", "", new Set(["live", "r2"]));
  assert.deepEqual(t.calls, ["history:acme/a:-"], "no duplicate first-page request on a live tick");
  t.historyAnswers[0].resolve({ runs: [run({ run: "h1" }), run({ run: "r2" })], more: 5, cursor: "h1" });
  await flush();
  await flush();
  const history = t.emitted.at(-1)?.history;
  assert.deepEqual(history?.runs.map((r) => r.run), ["h1"], "the answer survives, joined against the current live ids");
  assert.equal(history?.more, 5);
  // A changed attention set drops the pages and reads the first page again.
  t.tracker.select("acme/a", "all", "r9", new Set(["live"]));
  assert.deepEqual(t.calls, ["history:acme/a:-", "history:acme/a:-"], "a base change reads the first page again");
});

test("runs tracker: attention reads once and a late answer under a moved filter reads again (#1304)", async () => {
  const t = track();
  t.tracker.select("acme/a", "attention", "", new Set());
  t.tracker.select("acme/a", "attention", "", new Set());
  assert.deepEqual(t.calls, ["attention:acme/a"], "one request per section and key");
  t.tracker.select("acme/a", "active", "", new Set());
  t.attentionAnswers[0].resolve({ runs: [run({ run: "a1" })], more: 0, cursor: "a1" });
  await flush();
  await flush();
  assert.equal(t.emitted.at(-1)?.attention, null, "the late answer under a moved filter writes nothing");
  t.tracker.select("acme/a", "attention", "", new Set());
  assert.deepEqual(t.calls, ["attention:acme/a", "attention:acme/a"], "coming back reads again");
});

test("non-blocking: parseNonBlockingWait and formatNonBlockingWait match 1m..5h integer-minute rules", () => {
  assert.deepEqual(parseNonBlockingWait(1), { ok: true, minutes: 1 });
  assert.deepEqual(parseNonBlockingWait("1m"), { ok: true, minutes: 1 });
  assert.deepEqual(parseNonBlockingWait("15m"), { ok: true, minutes: 15 });
  assert.deepEqual(parseNonBlockingWait("1h"), { ok: true, minutes: 60 });
  assert.deepEqual(parseNonBlockingWait("1.5h"), { ok: true, minutes: 90 });
  assert.deepEqual(parseNonBlockingWait("5h"), { ok: true, minutes: 300 });
  assert.deepEqual(parseNonBlockingWait(300), { ok: true, minutes: 300 });
  for (const bad of ["", "0", "0m", "301m", "5.5h", 0, 301, 1.5, "1.5m", "abc", null, undefined]) {
    const res = parseNonBlockingWait(bad as string | number | null | undefined);
    assert.equal(res.ok, false, `expected ${String(bad)} to be rejected`);
  }
  assert.equal(formatNonBlockingWait(15), "15m");
  assert.equal(formatNonBlockingWait(60), "1h");
  assert.equal(formatNonBlockingWait(90), "90m");
  assert.equal(formatNonBlockingWait(300), "5h");
});

test("non-blocking: panelSchema, runPill, slotWhere, needsAttention, userWaitSuspendedRuns, and eventText", () => {
  // Backward compatibility: older engines omit nonBlocking and userWaitSuspended.
  const withoutNb = panelSchema.parse(panel());
  assert.equal(withoutNb.nonBlocking, undefined);

  const withNb = panelSchema.parse(panel({
    nonBlocking: { enabled: true, waitMinutes: 20, updatedAt: iso(1000), updatedBy: "alice", source: "runtime" },
  }));
  assert.deepEqual(withNb.nonBlocking, { enabled: true, waitMinutes: 20, updatedAt: iso(1000), updatedBy: "alice", source: "runtime" });

  const waitingSuspended = run({
    run: "r-uws", state: "waiting", slot: false,
    userWaitSuspended: { at: iso(5_000), since: iso(960_000), reason: "permission", thresholdMinutes: 15, pendingResume: null },
  });
  const queuedResume = run({
    run: "r-res", state: "waiting", slot: false,
    userWaitSuspended: { at: iso(5_000), since: iso(960_000), reason: "permission", thresholdMinutes: 15, pendingResume: { requestId: "req-1", answer: "once" } },
  });

  assert.equal(runPill("waiting", waitingSuspended).word, "suspended: waiting on you");
  assert.equal(runPill("waiting", queuedResume).word, "queued: resume");
  assert.equal(needsAttention(waitingSuspended), true);
  assert.equal(needsAttention(queuedResume), false);

  const slots = runSlots([{ role: "implementer", max: 2 }], [waitingSuspended, queuedResume]);
  assert.equal(slots[0].filled.length, 0);
  assert.deepEqual(userWaitSuspendedRuns([waitingSuspended, queuedResume], slots).map((r) => r.run), ["r-uws", "r-res"]);
  assert.equal(runsEmpty("active", 1, 0, 2), false);
  assert.equal(runsEmpty("active", 0, 0, 0), true);
  assert.match(slotWhere(slots, waitingSuspended), /suspended waiting on you/);
  assert.match(slotWhere(slots, queuedResume), /queued to resume/);

  assert.match(eventText({ kind: "non-blocking.suspend", thresholdMinutes: 15 }), /suspended waiting on you after 15m/);
  assert.match(eventText({ kind: "non-blocking.resume", answer: "once" }), /resumed after answer \(once\)/);
  assert.match(eventText({ kind: "non-blocking.clear", reason: "state-changed" }), /suspension cleared \(state-changed\)/);
});

test("apm server: setNonBlocking validates 1m..5h, forwards --on/--off/--wait/--by, and nudges", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  await assert.rejects(apm.setNonBlocking("acme/widgets", {}), /Specify enabled or wait/);
  await assert.rejects(apm.setNonBlocking("acme/widgets", { wait: "0m" }), /out of range/);
  await assert.rejects(apm.setNonBlocking("acme/widgets", { wait: "301m" }), /out of range/);
  await assert.rejects(apm.setNonBlocking("acme/widgets", { wait: "5.5h" }), /out of range/);
  await assert.rejects(apm.setNonBlocking("acme/widgets", { wait: "1.5m" }), /whole number/);
  assert.equal(f.calls.length, 0);

  await apm.setNonBlocking("acme/widgets", { enabled: true });
  await apm.setNonBlocking("acme/widgets", { enabled: false, wait: "2h" });
  await apm.setNonBlocking("acme/widgets", { wait: 30 });
  assert.deepEqual(f.calls.map((c) => c.args.join(" ")), [
    "engine non-blocking --on --by alice",
    "engine non-blocking --off --wait 120m --by alice",
    "engine non-blocking --wait 30m --by alice",
  ]);
  assert.equal(f.nudges(), 3);

  const st = partOf("acme/widgets", "status", {
    checkout: "/src/widgets",
    panel: panel({ nonBlocking: { enabled: true, waitMinutes: 15, updatedAt: iso(0), updatedBy: "alice", source: "runtime" } }),
    error: null,
  }, null, NOW) as EngineStatus;
  assert.equal(st.panel?.nonBlocking?.enabled, true);
  assert.equal(st.panel?.nonBlocking?.waitMinutes, 15);
});

test("apm server: a repository the engine host serves waits FALLBACK_MS between panel reads, others PUSH_MS (AC-4)", async () => {
  const delays: number[] = [];
  const served = { checkout: "/src/widgets", running: false, lastTick: NOW - 12_000, error: null };
  const f = fakes({
    host: (repo) => (repo === "acme/widgets" ? served : null),
    setTimer: (fn, ms) => (delays.push(ms), f.timers.push(fn), f.timers.length),
  });
  const apm = createApm(f.deps);
  const ctl = new AbortController();
  await apm.watch("acme/widgets", "status", () => {}, ctl.signal);
  await apm.watch("acme/empty", "status", () => {}, ctl.signal);
  // Each read timer is followed by the subscription's heartbeat timer (HEARTBEAT_MS, the same with or without a host).
  assert.deepEqual(delays, [FALLBACK_MS, HEARTBEAT_MS, PUSH_MS, HEARTBEAT_MS]);
  // The sidebar uses the slow timer only when every repository it watches has a host.
  delays.length = 0;
  await apm.watchSidebar(["acme/widgets"], NOW - 3600_000, () => {}, ctl.signal);
  await apm.watchSidebar(["acme/widgets", "acme/empty"], NOW - 3600_000, () => {}, ctl.signal);
  assert.deepEqual(delays, [FALLBACK_MS, HEARTBEAT_MS, PUSH_MS, HEARTBEAT_MS]);
  // changed(repo) still pushes at once, with no timer fired.
  const events: unknown[] = [];
  await apm.watch("acme/widgets", "status", (e) => void events.push(e), ctl.signal);
  f.outputs["engine panel --live --json"] = panel({ live: true, queue: 4 });
  apm.changed("acme/widgets");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.length, 2);
  ctl.abort();
});

test("apm server: config() is one config-page read and no CLI run (#1489)", async () => {
  const reads: [string, string][] = [];
  const f = fakes({
    read: async (checkout, op) => {
      reads.push([checkout, op]);
      return {
        sources: { profile: { name: "fast" }, revision: "r1", config: { branchPrefix: "agent/issue-" }, sources: {}, warnings: [], errors: [] },
        profiles: { profiles: [{ name: "fast", kind: "local", active: true, file: "profiles/fast.yml" }] },
        grants: [],
      };
    },
  });
  const view = await createApm(f.deps).config("acme/widgets");
  assert.deepEqual(reads, [["/src/widgets", "config-page"]]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual([view.repo, view.profile, view.revision, view.file], ["acme/widgets", "fast", "r1", "profiles/fast.yml"]);
});

test("apm server: config() passes the selection and the profile list's default and repos through; an older apm-flow sends neither (#2244)", async () => {
  const selection = { name: "fast", layout: "machine", selectedBy: "profiles.repos.acme/widgets" };
  const entry = { name: "fast", kind: "local", active: true, file: "profiles/fast.yml" };
  const read = (extra: object, profile: object) => async () => ({ sources: { profile: { name: "fast" }, revision: "r1", config: {}, sources: {}, warnings: [], errors: [], ...extra }, profiles: { profiles: [profile] }, grants: [] });
  const next = await createApm(fakes({ read: read({ selection }, { ...entry, default: true, repos: ["acme/widgets"] }) }).deps).config("acme/widgets");
  assert.deepEqual(next.selection, selection);
  assert.deepEqual([next.profiles[0].default, next.profiles[0].repos], [true, ["acme/widgets"]]);
  const old = await createApm(fakes({ read: read({}, entry) }).deps).config("acme/widgets");
  assert.deepEqual([old.selection, old.profiles[0].default, old.profiles[0].repos], [undefined, undefined, undefined]);
});

test("apm server: the profile switch always names this repository, and settings keys save with settings edit (#2244)", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  await apm.use("acme/widgets", "fast");
  await apm.use("acme/widgets", "fast", true);
  await assert.rejects(apm.saveSettings("acme/widgets", {}), /Nothing to save/);
  await assert.rejects(apm.saveSettings("acme/widgets", { branchPrefix: "x/" }), /repository fact/);
  await assert.rejects(apm.saveSettings("acme/widgets", { "quota.pausePercent": "high" }), /pausePercent/);
  assert.equal(f.calls.length, 2, "a refused change runs no command");
  await apm.saveSettings("acme/widgets", { "quota.pausePercent": 80 });
  await apm.saveSettings("acme/widgets", { "dispatch.permissionMode": null }, "acme/widgets");
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["profile", "use", "fast", "--repo", "acme/widgets", "--by", "alice"],
    ["profile", "use", "fast", "--repo", "acme/widgets", "--drain", "--by", "alice"],
    ["settings", "edit", "--changes", JSON.stringify({ "quota.pausePercent": 80 }), "--by", "alice"],
    ["settings", "edit", "--changes", JSON.stringify({ "dispatch.permissionMode": null }), "--repo", "acme/widgets", "--by", "alice"],
  ]);
});

test("apm server: an apm-flow that does not know profile use --repo gets the switch once more without it; other errors stay", async () => {
  const unknown = Object.assign(new Error("apm-flow profile: unknown flag --repo (put `--` before a value that starts with -)"), { stdout: "", stderr: "apm-flow profile: unknown flag --repo\n" });
  const ran: string[][] = [];
  const f = fakes({ cli: async (_checkout: string, args: string[]) => { ran.push(args); if (args.includes("--repo")) throw unknown; return "profile fast is active"; } });
  const apm = createApm(f.deps);
  assert.deepEqual(await apm.use("acme/widgets", "fast", true), { ok: true, message: "profile fast is active" });
  assert.deepEqual(ran, [
    ["profile", "use", "fast", "--repo", "acme/widgets", "--drain", "--by", "alice"],
    ["profile", "use", "fast", "--drain", "--by", "alice"],
  ]);
  let attempts = 0;
  const refused = fakes({ cli: async () => { attempts++; throw new Error("no machine profile \"fast\""); } });
  await assert.rejects(createApm(refused.deps).use("acme/widgets", "fast"), /no machine profile/);
  assert.equal(attempts, 1, "another error is not retried");
});

test("apm server: config() carries no permission lists, also when an older worker sends them (AC-4)", async () => {
  const base = {
    sources: { profile: { name: "fast" }, revision: "r1", config: {}, sources: {}, warnings: [], errors: [] },
    profiles: { profiles: [{ name: "fast", kind: "local", active: true, file: "profiles/fast.yml" }] }, grants: [],
  };
  const rules = [{ role: "implementer", policy: "implement", provider: null, entries: [{ order: 1, layer: "tier0", decision: "deny", pattern: "invariant:credentials", source: "kit", file: "workflow/lib/rules.mjs" }] }];
  const entries = [{ id: "perm-1", role: "*", match: "npm pack *", grammar: "glob", decision: "ask", scope: "local", source: "entries", locator: { list: "entries", index: 0 } }];
  const old = await createApm(fakes({ read: async () => ({ ...base, permissionRules: rules, permissionEntries: entries }) }).deps).config("acme/widgets");
  assert.equal("permissionRules" in old, false);
  assert.equal("permissionEntries" in old, false);
  const current = await createApm(fakes({ read: async () => base }).deps).config("acme/widgets");
  assert.equal("permissionRules" in current, false);
});

test("apm server: permissions() is one permission-view read that gives the two lists, and leaves them out for an older apm-flow (AC-4)", async () => {
  const reads: [string, string][] = [];
  const rules = [{ role: "implementer", policy: "implement", provider: null, entries: [{ order: 1, layer: "tier0", decision: "deny", pattern: "invariant:credentials", source: "kit", file: "workflow/lib/rules.mjs" }] }];
  const entries = [{ id: "perm-1", role: "*", match: "npm pack *", grammar: "glob", decision: "ask", scope: "local", source: "entries", locator: { list: "entries", index: 0 } }];
  const f = fakes({ read: async (checkout, op) => { reads.push([checkout, op]); return { permissionRules: rules, permissionEntries: entries, sources: {}, grants: [] }; } });
  const view = await createApm(f.deps).permissions("acme/widgets");
  assert.deepEqual(reads, [["/src/widgets", "permission-view"]]);
  assert.deepEqual(f.calls, []);
  assert.equal(view.permissionRules?.[0].entries[0].pattern, "invariant:credentials");
  assert.deepEqual(view.permissionEntries?.map((e) => e.id), ["perm-1"]);
  assert.deepEqual(Object.keys(view).sort(), ["permissionEntries", "permissionRules"]);
  const older = await createApm(fakes({ read: async () => ({}) }).deps).permissions("acme/widgets");
  assert.equal(older.permissionRules, undefined);
  assert.equal(older.permissionEntries, undefined);
});

test("apm server: the permission panel writes `permissions entry` with the maintainer's login and reads the 7-day match count", async () => {
  const f = fakes();
  f.outputs["permissions replay --match npm pack * --role implementer --decision ask --scope local --since 7d --json"] = { matched: 3, total: 40, unjudged: 1, skipped: 0, range: null };
  const apm = createApm(f.deps);
  await apm.permissionAdd("acme/widgets", { role: "implementer", match: "npm pack *", decision: "ask", scope: "local", for: "1d", reason: "why" });
  await apm.permissionEdit("acme/widgets", "perm-1", { match: "npm view *", until: null, noReason: true });
  await apm.permissionEdit("acme/widgets", "perm-1", { decision: "deny", for: "7d", reason: "new" });
  await apm.permissionRemove("acme/widgets", "perm-1");
  assert.deepEqual(f.calls.map((c) => c.args.join(" ")), [
    "permissions entry add --role implementer --match npm pack * --decision ask --scope local --for 1d --reason why --by alice",
    "permissions entry edit perm-1 --match npm view * --no-reason --no-until --by alice",
    "permissions entry edit perm-1 --decision deny --reason new --for 7d --by alice",
    "permissions entry remove perm-1 --by alice",
  ]);
  f.calls.length = 0;
  assert.deepEqual(await apm.permissionReplay("acme/widgets", { role: "implementer", match: "npm pack *", decision: "ask", scope: "local" }), { matched: 3, total: 40, unjudged: 1, skipped: 0 });
  assert.equal(f.calls.every((c) => !c.args.includes("--by")), true, "the preview is a read");
});

test("apm server: a permission write for another repository, or with both an expiry duration and a time, is refused before any CLI run", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  await assert.rejects(apm.permissionAdd("acme/other", { role: "*", match: "x", decision: "ask", scope: "local" }), /not one of the configured repositories/);
  await assert.rejects(apm.permissionAdd("acme/widgets", { role: "*", match: "x", decision: "ask", scope: "local", for: "1d", until: "2030-01-01" }), /not both/);
  await assert.rejects(apm.permissionEdit("acme/widgets", "perm-1", { for: "1d", until: "2030-01-01" }), /not both/);
  await assert.rejects(apm.permissionEdit("acme/widgets", "perm-1", { reason: "x", noReason: true }), /not both/);
  await assert.rejects(apm.permissionReplay("acme/other", { role: "*", match: "x", decision: "ask", scope: "local" }), /not one of the configured repositories/);
  assert.deepEqual(f.calls, []);
});

test("apm server: a write drops the last good read of every part, and a read that started before the write is last good for no part (#1559)", async () => {
  const f = fakes();
  let hold: (() => void) | null = null;
  const gate = () => new Promise<void>((resolve) => { hold = resolve; });
  let pending: Promise<void> | null = null;
  const apm = createApm({ ...f.deps, read: async (checkout, op, args) => { if (pending) await pending; return readVia(f.deps.cli)(checkout, op, args); } });
  // Every part has a last good read.
  for (const part of ["status", "inbox", "runs", "runtime", "sidebar"] as const) await apm.read("acme/widgets", part, true);
  await apm.retry("acme/widgets", "r1");
  const seen: string[] = [];
  const ctl = new AbortController();
  pending = gate();
  void apm.watch("acme/widgets", "inbox", () => void seen.push("inbox"), ctl.signal);
  void apm.watchSidebar(["acme/widgets"], DAY, () => void seen.push("sidebar"), ctl.signal);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen, [], "no part pushes an old read after the write");
  hold!();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(seen.sort(), ["inbox", "sidebar"], "the fresh reads follow");
  ctl.abort();
  // A read that starts before a write and ends after it is last good for no part.
  const apm2 = createApm({ ...f.deps, read: async (checkout, op, args) => { await pending; return readVia(f.deps.cli)(checkout, op, args); } });
  pending = gate();
  const running = apm2.read("acme/widgets", "runtime", true);
  await apm2.retry("acme/widgets", "r1");
  hold!();
  await running;
  const got: unknown[] = [];
  const ctl2 = new AbortController();
  pending = gate();
  void apm2.watch("acme/widgets", "runtime", (e) => void got.push(e), ctl2.signal);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(got.length, 0, "the read from before the write is not the last read");
  hold!();
  ctl2.abort();
});

test("apm server: each part's cache is its own: a read of one part is not served to another, and equal output of a part is not parsed again (#1559)", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  const status = await apm.read("acme/widgets", "status");
  const inbox = await apm.read("acme/widgets", "inbox");
  assert.notEqual(status, inbox);
  assert.deepEqual(f.calls.map((c) => c.args[4]), ["status", "inbox"]);
  assert.equal(await apm.read("acme/widgets", "inbox"), inbox, "inside the TTL the part's own read is shared");
  assert.equal(f.calls.length, 2);
  const sidebar = await apm.read("acme/widgets", "sidebar");
  assert.equal(sidebar.panel, null);
  assert.equal(sidebar.side?.supervisorMode, "copilot");
});

test("engine chips: each state shows its facts as labels with the tone that says whether they need action", () => {
  const line = (s: EngineStatus, runtime: never[] | null = null, live: boolean | null = null) => engineChips(s, runtime, live, NOW);
  const chips = (s: EngineStatus, runtime: never[] | null = null, live: boolean | null = null) => line(s, runtime, live).chips;
  const tones = (cs: ReturnType<typeof chips>) => Object.fromEntries(cs.map((x) => [x.key, x.tone]));
  const unique = (cs: ReturnType<typeof chips>) => assert.equal(new Set(cs.map((x) => x.key)).size, cs.length, "no fact twice");
  // Running: no chip and no subtitle. The tick age is in `tick` (the accessible label), not a chip. The state word is the title.
  const running = line(status());
  assert.deepEqual([running.title, running.subtitle, running.chips, running.tick], ["Running", null, [], "Tick 12 s ago"]);
  // A fact that needs action is warn: attention, slow tick, holds, live updates off.
  const busy = chips(status({ attention: 3, alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)" }] }), [{ id: "h", kind: "hold", at: iso(0), by: "m" }] as never, false);
  assert.deepEqual(tones(busy), { slow: "warn", attention: "warn", holds: "warn", live: "warn" });
  unique(busy);
  // Live updates on shows nothing.
  assert.equal(chips(status(), [], true).some((x) => x.key === "live"), false);
  // Error and stale.
  const failed = chips({ ...status(), host: { checkout: "/x", running: false, lastTick: null, error: "snapshot: GitHub 502" } });
  assert.equal(failed[0].tone, "danger");
  assert.match(failed[0].label, /GitHub 502/);
  assert.equal(chips(status({ stale: true })).find((x) => x.key === "stale")?.tone, "warn");
  // Maintainer pause with an end and a reason, and a hard off.
  const pause = { id: "pause-1", kind: "pause" as const, at: iso(0), by: "maintainer", until: new Date(NOW + 3600_000).toISOString(), reason: "freeze" };
  const paused = line(status({ runs: [], runtime: [pause] }));
  assert.deepEqual([paused.title, paused.subtitle, paused.chips], ["Paused", `freeze · Maintainer paused · Resumes ${clock(pause.until, NOW)}`, []]);
  const hard = line(status({ runs: [], runtime: [{ ...pause, until: undefined, hard: true }] }));
  assert.equal(hard.subtitle, "freeze · Maintainer paused · Resume by hand");
  assert.deepEqual(hard.chips.map((x) => [x.label, x.tone]), [["Hard off", "muted"]]);
  // Draining and no new work: the state word and one subtitle; run counts are muted chips.
  const draining = line(status({ runtime: [{ id: "p", kind: "pause", at: iso(0), by: "alice", drain: true }] }));
  assert.deepEqual([draining.title, draining.subtitle, draining.chips.map((x) => x.label)], ["Draining", "alice paused · Resume by hand", ["1 run left"]]);
  const noNew = line(status({ runtime: [{ id: "p", kind: "pause", at: iso(0), by: "alice", noNew: true }] }));
  assert.deepEqual([noNew.title, noNew.subtitle, noNew.chips.map((x) => x.label)], ["Not taking work", "alice paused · Resume by hand", ["1 run active"]]);
  assert.ok(![...paused.chips, ...noNew.chips, ...draining.chips].some((x) => ["mode", "by", "since", "until", "reason"].includes(x.key)), "no mode, who, since, until or reason chip remains");
  // Quota: one chip per provider out, then the resume time; all warn.
  const over = (name: string, used: number, resetsAt: string) => ({
    name, allowed: true, running: [], pause: null, quota: { error: null, windows: [{ name: "5h", usedPercent: used, resetsAt }] },
    status: { available: false, kind: "threshold", detail: `5h ${used}% >= 90%`, pausePercent: 90, resetsAt },
  });
  const quotaLine = line(status({ providers: [over("claude", 92, iso(-3600_000)), over("codex", 95, iso(-7200_000))] }));
  const quota = quotaLine.chips;
  assert.deepEqual([quotaLine.title, quotaLine.subtitle], ["Paused (quota)", `Provider quota used up (claude, codex) · Resumes ${clock(iso(-3600_000), NOW)}`]);
  assert.deepEqual(quota.map((x) => x.label), ["claude 5h 92%", "codex 5h 95%"]);
  unique(quota);
  // Supervisor missing.
  const missing = chips(status({ supervisor: null, decisions: [{ id: "d-1", kind: "stalled", question: "q", facts: null, options: [], ref: null, run: null, at: iso(0), maintainerOnly: false, recommendation: null }] }));
  assert.deepEqual([missing[0].label, missing[0].tone], ["1 decision waits", "warn"]);
  // Not set up: no chips.
  assert.deepEqual(chips({ ...status(), host: null, panel: null, error: null } as EngineStatus), []);
});

test("engine chips: the host start budget stays on the Machine page, not on the repository APM tab (#2634)", () => {
  const s = status();
  const hostThrottle = { at: iso(0), cpuPercent: 78, limit: 85, left: 0, reason: "host: CPU 78% busy (limit 85%), one new start per 5 minutes" };
  const throttled = engineChips({ ...s, panel: { ...s.panel!, hostThrottle } }, null, null, NOW);
  assert.deepEqual(throttled.chips, [], "no chip for the start budget");
  assert.equal(engineChips({ ...s, panel: { ...s.panel!, hostThrottle: null } }, null, null, NOW).chips.some((x) => x.key === "host"), false, "no budget: no chip");
  assert.ok(engineStatusSchema.parse({ ...s, panel: { ...s.panel!, hostThrottle } }).panel?.hostThrottle, "the status contract keeps the field");
});

test("engine chips: an over-limit fseventsd reading stays on the Machine page, not on the repository APM tab (#2634)", () => {
  const s = status();
  const hostFseventsd = { at: iso(0), rssMB: 9420, limitMB: 1024 };
  const withChip = (st: EngineStatus) => engineChips(st, null, null, NOW).chips.find((x) => x.key === "fseventsd");
  assert.equal(withChip({ ...s, panel: { ...s.panel!, hostFseventsd } }), undefined, "machine signal: no chip on the APM tab");
  const pause = { id: "p", kind: "pause" as const, at: iso(0), by: "alice", noNew: true };
  const paused = status({ runtime: [pause] });
  assert.equal(withChip({ ...paused, panel: { ...paused.panel!, hostFseventsd } }), undefined, "machine signal stays off during a pause too");
  assert.equal(withChip({ ...s, panel: { ...s.panel!, hostFseventsd: null } }), undefined, "no reading over the limit: no chip");
  assert.equal(withChip(s), undefined, "a panel from an older engine has no field: no chip");
  assert.ok(engineStatusSchema.parse({ ...s, panel: { ...s.panel!, hostFseventsd } }).panel?.hostFseventsd, "the status contract keeps the field");
});

test("apm server: partOf keeps hostFseventsd in the status feed, full and compact; the APM tab shows no chip for it (#2634)", () => {
  const hostFseventsd = { at: iso(0), rssMB: 9420, limitMB: 1024 };
  const read = { checkout: "/src/widgets", panel: panel({ hostFseventsd }), error: null };
  const host = { checkout: "/src/widgets", running: false, lastTick: NOW, error: null };
  const full = partOf("acme/widgets", "status", read, host, NOW) as EngineStatus;
  const compact = partOf("acme/widgets", "status", read, host, { now: NOW, compact: true }) as EngineStatus;
  assert.deepEqual(full.panel?.hostFseventsd, hostFseventsd);
  assert.deepEqual(compact.panel?.hostFseventsd, hostFseventsd);
  assert.equal(engineChips(full, null, null, NOW).chips.some((x) => x.key === "fseventsd"), false, "the APM tab shows no machine chip");
  assert.equal(status().panel?.hostFseventsd, null, "no reading: null in the feed");
});

test("engine chips: the header's facts all appear, none twice", () => {
  const until = new Date(NOW + 3600_000).toISOString();
  const s = status({ runs: [], runtime: [{ id: "pause-1", kind: "pause", at: iso(0), by: "alice", until, reason: "freeze" }] });
  const line = engineChips(s, null, null, NOW);
  const text = [line.subtitle, ...line.chips.map((x) => x.label)].join(" ");
  for (const fact of ["alice", "freeze", clock(until, NOW)]) assert.equal(text.split(fact).length - 1, 1, fact);
  // The accessible label (the header line) keeps every fact the visible layout shows.
  const label = engineHeader(s, NOW).line;
  for (const fact of ["alice", "freeze", clock(until, NOW)]) assert.ok(label.includes(fact), `label: ${fact}`);
});

test("engine pause subtitle: each reason row, the legacy text fallback, who and the clear text (#2928)", () => {
  const until = new Date(NOW + 3600_000).toISOString();
  const sub = (over: object, tr?: Translate) => engineChips(status({ runtime: [{ id: "p", kind: "pause", at: iso(0), by: "engine", noNew: true, ...over }] }), null, null, NOW, { tr }).subtitle;
  // 1. host cause.
  assert.equal(sub({ cause: { kind: "host", cpuPercent: 87, cpuLimit: 85 }, reason: "host: CPU 87% busy (limit 85%)" }), "Host CPU 87% (limit 85%) · Resume by hand");
  assert.equal(sub({ cause: { kind: "host", load5: 9.5, loadLimit: 8, memory: "warn" } }), "Host load 9.5 (limit 8), Host memory warn · Resume by hand");
  assert.equal(sub({ cause: { kind: "host" } }), "Host busy · Resume by hand");
  assert.equal(sub({ cause: { kind: "host", cpuPercent: 87, cpuLimit: 85 } }, zhTr), "主机 CPU 87%（上限 85%） · 手动恢复");
  // 2. quota cause.
  assert.equal(sub({ cause: { kind: "quota", providers: ["claude", "codex"] } }), "Provider quota used up (claude, codex) · Resume by hand");
  assert.equal(sub({ cause: { kind: "quota", providers: ["claude", "codex"] } }, zhTr), "提供方额度用完（claude, codex） · 手动恢复");
  // 3. legacy entry, no cause: the engine's own prefixes.
  assert.equal(sub({ reason: "host: CPU 93% busy (limit 85%)" }), "Host CPU 93% (limit 85%) · Resume by hand");
  assert.equal(sub({ reason: "host: CPU 93% busy (limit 85%), load 9" }), "Host: CPU 93% busy (limit 85%), load 9 · Resume by hand");
  assert.equal(sub({ reason: "quota: every provider of the profile is quota-paused (claude, codex)" }), "Provider quota used up (claude, codex) · Resume by hand");
  assert.equal(sub({ reason: "quota: something else" }), "Provider quota: something else · Resume by hand");
  // 4. unknown prefix: the raw text. 5. a maintainer's reason as written.
  assert.equal(sub({ reason: "disk: full" }), "disk: full · Resume by hand");
  assert.equal(sub({ by: "alice", reason: "wind down" }), "wind down · alice paused · Resume by hand");
  // 6. no reason.
  assert.equal(sub({}), "Paused by hand · Resume by hand");
  assert.equal(sub({}, zhTr), "手动暂停 · 手动恢复");
  // Who shows only when by is not engine.
  assert.equal(sub({ by: "alice" }), "alice paused · Resume by hand");
  assert.equal(sub({ by: "maintainer" }), "Maintainer paused · Resume by hand");
  assert.equal(sub({ by: "alice" }, zhTr), "alice 暂停 · 手动恢复");
  assert.ok(!String(sub({ reason: "wind down" })).includes("paused"), "by engine: no who");
  // The clear text: HH:MM with until, in the report zone, and a hand resume without it.
  assert.equal(sub({ until, reason: "wind down" }), `wind down · Resumes ${clock(until, NOW)}`);
  assert.equal(sub({ until, reason: "wind down" }, zhTr), `wind down · ${clock(until, NOW, zhTr)} 恢复`);
  assert.equal(sub({ until, reason: "x" }), `x · Resumes ${clock(until, NOW)}`);
  assert.match(String(engineChips(status({ runtime: [{ id: "p", kind: "pause", at: iso(0), by: "engine", noNew: true, until, reason: "x" }] }), null, null, NOW, { timeZone: "Asia/Tokyo" }).subtitle), /Resumes \d\d:\d\d$|Resumes \w{3} \d\d:\d\d$/);
  assert.equal(sub({ until: { labelled: "release" }, reason: "x" }), "x · until labelled release");
});

test("engine chips: on a phone the muted chips go, a warn chip stays, and the reason subtitle is never a chip (#2928)", () => {
  const hold = { id: "h", kind: "hold" as const, at: iso(0), by: "m" };
  const line = engineChips(status({ runtime: [{ id: "p", kind: "pause", at: iso(0), by: "engine", noNew: true, reason: "host: CPU 87% busy (limit 85%)", cause: { kind: "host", cpuPercent: 87, cpuLimit: 85 } }] }), [hold] as never, false, NOW);
  assert.deepEqual(line.chips.map((x) => [x.key, x.tone]), [["active", "muted"], ["holds", "warn"], ["live", "warn"]]);
  assert.deepEqual(shownChips(line.chips, true).map((x) => x.key), ["holds", "live"], "compact: muted chips drop");
  assert.deepEqual(shownChips(line.chips, false).map((x) => x.key), ["active", "holds", "live"]);
  assert.equal(line.subtitle, "Host CPU 87% (limit 85%) · Resume by hand", "the subtitle is its own field: compact drops no part of it");
  assert.deepEqual(shownChips(line.chips.filter((x) => x.tone === "muted"), true).map((x) => x.key), ["active"], "only muted chips: all stay");
});

test("engine pause subtitle: provider pauses and quota give a reason and a resume time (#2928)", () => {
  const until = new Date(NOW + 3600_000).toISOString();
  const later = new Date(NOW + 7200_000).toISOString();
  const provider = (name: string, pause: object) => ({ name, allowed: true, running: [], pause: { id: `p-${name}`, kind: "pause", at: iso(0), by: "alice", provider: name, ...pause }, quota: null, status: null });
  const paused = engineChips(status({ providers: [provider("claude", { until: later, reason: "maintenance" }), provider("codex", { until })] as never }), null, null, NOW);
  assert.deepEqual([paused.title, paused.subtitle], ["Paused", `maintenance · Resumes ${clock(until, NOW)}`]);
  assert.deepEqual(paused.chips.map((x) => x.key), ["provider:claude", "provider:codex"]);
  const manual = engineChips(status({ providers: [provider("claude", {})] as never }), null, null, NOW);
  assert.equal(manual.subtitle, "Paused by hand · Resume by hand");
});

test("provider reason: the balancer's headroom text parses, any other text does not", () => {
  assert.deepEqual(parseProviderReason("claude: 62% headroom, load 1"), { target: "claude", headroom: 62, load: 1 });
  assert.deepEqual(parseProviderReason("agy:gemini: 100% headroom, load 0"), { target: "agy:gemini", headroom: 100, load: 0 });
  assert.equal(parseProviderReason("only candidate"), null);
  assert.equal(parseProviderReason("claude: 62% headroom"), null);
});

test("subscribeLoop: registers { once: true }, clears timer 0, deletes empty listener sets, and cleans up on throw (#1630)", async () => {
  const listeners = new Map<string, Set<() => void>>();
  const cleared: unknown[] = [];
  const added: { type: string; opts: AddEventListenerOptions | boolean | undefined }[] = [];
  const ctl = new AbortController();
  const signal = ctl.signal;
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  let removed = 0;
  signal.addEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: AddEventListenerOptions | boolean) => {
    added.push({ type, opts });
    return origAdd(type, fn, opts);
  };
  signal.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: EventListenerOptions | boolean) => {
    removed++;
    return origRemove(type, fn, opts);
  };

  let handle = 0;
  let releaseStart!: () => void;
  const startGate = new Promise<void>((r) => { releaseStart = r; });
  const p = subscribeLoop({
    repo: ["acme/a", "acme/b"],
    listeners,
    interval: 1000,
    onTick: () => {},
    onStart: () => startGate,
    signal,
    setTimer: () => handle++,
    clearTimer: (h) => cleared.push(h),
  });
  assert.equal(listeners.get("acme/a")?.size, 1);
  assert.equal(listeners.get("acme/b")?.size, 1);
  assert.deepEqual(added, [{ type: "abort", opts: { once: true } }]);

  ctl.abort();
  releaseStart();
  await p;
  assert.equal(listeners.size, 0, "empty listener sets are deleted on abort");
  assert.equal(handle, 0, "timer is never armed after abort during onStart");
  assert.equal(removed, 1, "abort listener is removed when exiting after early abort");

  // Active timer handle 0 is cleared on abort.
  const ctl2 = new AbortController();
  let timerCount = 0;
  await subscribeLoop({
    repo: "acme/c",
    listeners,
    interval: 1000,
    onTick: () => {},
    signal: ctl2.signal,
    setTimer: () => timerCount++,
    clearTimer: (h) => cleared.push(h),
  });
  assert.equal(timerCount, 1);
  assert.equal(listeners.get("acme/c")?.size, 1);
  ctl2.abort();
  assert.equal(listeners.size, 0);
  assert.deepEqual(cleared, [0]);

  // If onStart throws, listener, empty set, and abort handler are cleaned up.
  const ctl3 = new AbortController();
  const cleared3: unknown[] = [];
  let removed3 = 0;
  const origRemove3 = ctl3.signal.removeEventListener.bind(ctl3.signal);
  ctl3.signal.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject, opts?: EventListenerOptions | boolean) => {
    removed3++;
    return origRemove3(type, fn, opts);
  };
  await assert.rejects(
    subscribeLoop({
      repo: "acme/d",
      listeners,
      interval: 1000,
      onTick: () => {},
      onStart: async () => { throw new Error("start failed"); },
      signal: ctl3.signal,
      setTimer: () => 99,
      clearTimer: (h) => cleared3.push(h),
    }),
    /start failed/,
  );
  assert.equal(listeners.size, 0);
  assert.equal(removed3, 1);
  assert.deepEqual(cleared3, []);
});

test("apm server: watch and watchSidebar aborting during pending checkRepo or initial read leave zero timers and zero listeners (#1630)", async () => {
  // Abort while checkRepo is pending in watch.
  let releaseCheck!: () => void;
  const checkGate = new Promise<void>((r) => { releaseCheck = r; });
  const activeTimers = new Set<number>();
  let tid = 0;
  const f1 = fakes({
    checkRepo: async () => { await checkGate; return "acme/widgets"; },
    setTimer: (fn) => { const id = ++tid; activeTimers.add(id); void fn; return id; },
    clearTimer: (h) => { activeTimers.delete(h as number); },
  });
  const apm1 = createApm(f1.deps);
  const ctl1 = new AbortController();
  const w1 = apm1.watch("acme/widgets", "status", () => {}, ctl1.signal);
  ctl1.abort();
  releaseCheck();
  await w1;
  assert.equal(activeTimers.size, 0, "no timer left after abort during checkRepo");

  // Abort while initial send/read is pending in watch and watchSidebar.
  let releaseRead!: () => void;
  const readGate = new Promise<void>((r) => { releaseRead = r; });
  const f2 = fakes({
    read: async (checkout, op, args) => { await readGate; return readVia(f2.deps.cli)(checkout, op, args); },
    setTimer: (fn) => { const id = ++tid; activeTimers.add(id); void fn; return id; },
    clearTimer: (h) => { activeTimers.delete(h as number); },
  });
  const apm2 = createApm(f2.deps);
  const ctl2 = new AbortController();
  const w2 = apm2.watch("acme/widgets", "status", () => {}, ctl2.signal);
  const w3 = apm2.watchSidebar(["acme/widgets"], NOW - 3600_000, () => {}, ctl2.signal);
  await new Promise((r) => setImmediate(r));
  ctl2.abort();
  releaseRead();
  await Promise.all([w2, w3]);
  assert.equal(activeTimers.size, 0, "no timer left after abort during initial send");
  // Changing the repo after abort must not trigger any further reads.
  const callsBefore = f2.calls.length;
  apm2.changed("acme/widgets");
  await new Promise((r) => setImmediate(r));
  assert.equal(f2.calls.length, callsBefore, "no listener remains after abort");
});

test("apm server: forgetRepo drops the last read of a repository, whatever the case of its name (#1665)", async () => {
  const h = held();
  const apm = createApm(h.deps);
  await apm.read("acme/widgets", "status", true);
  apm.forgetRepo("ACME/Widgets");
  h.clockAt.now += 4_000;
  const release = h.hold();
  const got: unknown[] = [];
  const ctl = new AbortController();
  void apm.watch("acme/widgets", "status", (e) => void got.push(e), ctl.signal);
  await settle();
  assert.equal(got.length, 0, "no last read is pushed first after the repository was forgotten");
  release();
  await settle();
  ctl.abort();
});

test("apm server: a read still running when its repository is forgotten does not bring its last read back (#1665)", async () => {
  const h = held();
  const apm = createApm(h.deps);
  const release = h.hold();
  const running = apm.read("acme/widgets", "status", true);
  await settle();
  apm.forgetRepo("acme/widgets");
  release();
  await running;
  await settle();
  h.clockAt.now += 4_000;
  const release2 = h.hold();
  const got: unknown[] = [];
  const ctl = new AbortController();
  void apm.watch("acme/widgets", "status", (e) => void got.push(e), ctl.signal);
  await settle();
  assert.equal(got.length, 0, "the read that settled after the forget left no last read");
  release2();
  await settle();
  ctl.abort();
});

test("apm server: a read still running when its repository is forgotten leaves no last output, so the next read parses again (#1665)", async () => {
  const h = held();
  const apm = createApm(h.deps);
  const release = h.hold();
  const running = apm.read("acme/widgets", "status", true);
  await settle();
  apm.forgetRepo("acme/widgets");
  release();
  const stale = await running;
  await settle();
  const next = await apm.read("acme/widgets", "status", true);
  assert.notEqual(stale.panel, null);
  assert.notStrictEqual(next.panel, stale.panel, "the old read was not kept as the last output: the new read parsed again");
});

test("apm server: forgetRepo also drops the line reader's entry of the repository (#1665)", async () => {
  const line = createLineReader({ stateDir: () => null, read: () => null, identity: () => null, snapshot: () => null, log: () => {}, cli: async () => ({}), now: () => Date.parse("2026-12-10T00:00:00Z") });
  const f = fakes({ line });
  const apm = createApm(f.deps);
  // The served identity is the one of the live line's file (`lineAt`).
  await f.deps.line.lineAt("acme/widgets");
  assert.equal(f.deps.line.servedIdentity("acme/widgets"), null);
  apm.forgetRepo("acme/widgets");
  assert.equal(f.deps.line.servedIdentity("acme/widgets"), undefined);
});

test("apm server: mergedPage reads one batch from GitHub, cuts it at `before`, sorts by merge time and refuses an unselected repository (#1882)", async () => {
  const calls: string[][] = [];
  const pr = (number: number, mergedAt: string | null) => ({ number, title: `Change ${number}`, mergeCommit: { oid: `${number}`.repeat(40).slice(0, 40) }, mergedAt });
  const f = fakes({
    gh: async (args) => {
      calls.push(args);
      return JSON.stringify([pr(5, "2026-12-24T08:00:00Z"), pr(7, "2026-12-24T09:00:00Z"), pr(6, "2026-12-24T08:30:00Z"), pr(9, "2026-12-24T11:00:00Z"), pr(4, null)]);
    },
  });
  const apm = createApm(f.deps);
  await assert.rejects(apm.mergedPage("evil/repo", "2026-12-24T10:00:00Z"), /not one of the configured repositories/);
  await assert.rejects(apm.mergedPage("acme/widgets", "not a time"), /not a time/);
  assert.equal(calls.length, 0, "no GitHub read before a valid page request");
  const page = await apm.mergedPage("acme/widgets", "2026-12-24T10:00:00.000Z");
  assert.deepEqual(page.rows.map((r) => r.pr), [7, 6], "PR 9 is newer than `before`, PR 4 has no merge time; newest first, 2 rows");
  assert.equal(page.rows[0].sha, "7".repeat(40));
  assert.equal(page.more, true, "a third older row exists");
  assert.deepEqual(calls[0].slice(0, 6), ["pr", "list", "-R", "acme/widgets", "--state", "merged"]);
  assert.ok(calls[0].includes("merged:<2026-12-24T10:00:00Z sort:updated-desc"), "newest-updated first, so a long-lived PR merged lately is in the batch");
  const skipped = await apm.mergedPage("acme/widgets", "2026-12-24T10:00:00Z", [7]);
  assert.deepEqual(skipped.rows.map((r) => r.pr), [6, 5], "a PR the client shows already is dropped before the page is cut");
  const last = await createApm(fakes({ gh: async () => JSON.stringify([pr(3, "2026-12-24T01:00:00Z")]) }).deps).mergedPage("acme/widgets", "2026-12-24T10:00:00Z");
  assert.deepEqual([last.rows.length, last.more], [1, false]);
});

test("apm server: mergedPage rows carry the GitHub diff facts and the local priority, Epic and rework facts (#2484)", async () => {
  const days: string[][] = [];
  const pr = (number: number, mergedAt: string) => ({ number, title: `Change ${number}`, mergeCommit: null, mergedAt, commits: [{}, {}, {}], additions: 120, deletions: 45 });
  const f = fakes({
    gh: async () => JSON.stringify([pr(7, "2026-12-24T09:00:00Z"), { ...pr(6, "2026-12-24T08:00:00Z"), commits: undefined, additions: undefined, deletions: undefined }]),
    mergedLocal: (_repo: string, d: string[]) => { days.push(d); return [{ pr: 7, priority: "P1", epic: true, rework: 2 }]; },
  });
  const page = await createApm(f.deps).mergedPage("acme/widgets", "2026-12-24T10:00:00Z");
  assert.deepEqual(page.rows[0], { pr: 7, title: "Change 7", sha: null, at: "2026-12-24T09:00:00Z", commits: 3, additions: 120, deletions: 45, priority: "P1", epic: true, rework: 2 });
  assert.deepEqual(page.rows[1], { pr: 6, title: "Change 6", sha: null, at: "2026-12-24T08:00:00Z" }, "a row with no data keeps the old shape");
  assert.ok(days[0].includes("2026-12-24") && days[0].includes("2026-12-25"), "the day of the merge and the next day are read");
  const broken = fakes({ gh: async () => JSON.stringify([pr(7, "2026-12-24T09:00:00Z")]), mergedLocal: () => { throw new Error("boom"); } });
  assert.equal((await createApm(broken.deps).mergedPage("acme/widgets", "2026-12-24T10:00:00Z")).rows[0].additions, 120, "a failed local read still gives the page");
});

test("apm server: mergedPage reads the true commit count of a 100-commit row, and the priority and Epic of the closing issue from GitHub (#2484)", async () => {
  const calls: string[][] = [];
  const full = (n: number) => Array.from({ length: n }, () => ({}));
  const row = (number: number, mergedAt: string, extra: object) => ({ number, title: `Change ${number}`, mergeCommit: null, mergedAt, commits: full(3), additions: 1, deletions: 1, ...extra });
  const list = [
    row(9, "2026-12-24T09:00:00Z", { commits: full(100), closingIssuesReferences: [{ number: 40 }] }),
    row(8, "2026-12-24T08:00:00Z", { closingIssuesReferences: [{ number: 41 }] }),
  ];
  const issues: Record<string, object> = {
    "40": { body: "", labels: [{ name: "Priority:P2" }, { name: "Priority:P1" }] },
    "41": { body: "Part of #50.", labels: [] },
    "50": { body: "", labels: [{ name: "Epic" }] },
  };
  const f = fakes({
    gh: async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr") return JSON.stringify(list);
      if (args[1].endsWith("/pulls/9")) return "125\n";
      const n = args[1].split("/").pop() as string;
      if (!issues[n]) throw new Error("not found");
      return JSON.stringify(issues[n]);
    },
    mergedPriorities: async () => ["Priority:P1", "Priority:P2"],
  });
  const page = await createApm(f.deps).mergedPage("acme/widgets", "2026-12-24T10:00:00Z");
  assert.deepEqual([page.rows[0].commits, page.rows[0].priority], [125, "P1"], "GitHub's total, and the highest priority label");
  assert.deepEqual([page.rows[1].priority, page.rows[1].epic], [undefined, true], "an item of an Epic");
  assert.equal(calls.filter((c) => c[1]?.endsWith("/pulls/8")).length, 0, "a list under 100 commits needs no count read");
  const down = fakes({ gh: async (args: string[]) => { if (args[0] === "pr") return JSON.stringify(list); throw new Error("down"); }, mergedPriorities: async () => { throw new Error("no labels"); } });
  const kept = await createApm(down.deps).mergedPage("acme/widgets", "2026-12-24T10:00:00Z");
  assert.deepEqual([kept.rows.length, kept.rows[0].commits], [2, 100], "failed reads keep the page, the listed count and no tags");
  assert.deepEqual([kept.rows[0].priority, kept.rows[1].epic], [undefined, undefined]);
});

test("apm server: result messages carry a kit key beside the English text, and errors follow the board language", async () => {
  const f = fakes();
  const en = await createApm(f.deps).tickNow("acme/widgets");
  assert.deepEqual([en.message, en.msg], ["The engine ticks within a few seconds.", { key: "kit.server.tick" }]);
  const sup = (await createApm(f.deps).startSupervisor("acme/widgets")) as { message: string; msg?: { key: string } };
  assert.equal((sup as { msg?: { key: string } }).msg?.key, "kit.server.supervisor.next-tick");
  // The result's msg renders to its English text and to zh-CN.
  assert.equal(renderMessage("en", en.msg, en.message), "The engine ticks within a few seconds.");
  assert.equal(renderMessage("zh-CN", en.msg, en.message), "引擎将在几秒内运行下一个周期。");
  assert.equal(renderMessage("en", sup.msg, sup.message), sup.message);
  assert.match(renderMessage("zh-CN", sup.msg, sup.message), /引擎会在下一个周期启动监督者/);
  // The English error with no language, the zh-CN one when the board language is zh-CN.
  await assert.rejects(createApm(f.deps).closeWork("acme/widgets", 5, "  "), /^Error: Closing needs a reason\.$/);
  const zh = fakes({ language: () => "zh-CN" });
  await assert.rejects(createApm(zh.deps).closeWork("acme/widgets", 5, "  "), /关闭需要填写原因/);
  await assert.rejects(createApm(zh.deps).startWork("acme/empty", 1), /此主机上没有 acme\/empty/);
  // An unknown tag falls back to English.
  const odd = fakes({ language: () => "xx" });
  await assert.rejects(createApm(odd.deps).startWork("acme/empty", 1), /No checkout of acme\/empty on this host\./);
});

test("apm server: compact status event omits outbox, models and window histories, keeps full event unchanged, and serves outboxList and quotaHistory from cache (#2157)", async () => {
  const MIN = 60_000;
  const histA = [{ at: NOW - 10 * MIN, usedPercent: 10 }, { at: NOW - 5 * MIN, usedPercent: 25 }, { at: NOW, usedPercent: 40 }];
  const histB = [{ at: NOW - 15 * MIN, usedPercent: 20 }, { at: NOW - 5 * MIN, usedPercent: 30 }];
  const outboxMsgs = [
    { at: iso(10_000), by: "sup-1", now: "working on #2157", stuck: "nothing", needs: "none", watch: null },
    { at: iso(60_000), by: "sup-1", now: "started", stuck: "nothing", needs: "none", watch: null },
  ];
  const fullPanel = panel({
    live: true,
    outbox: outboxMsgs,
    models: [{ role: "implementer", provider: "claude", model: "sonnet", runs: 2, noReport: 0, rate: 0 }],
    providers: [
      {
        name: "agy",
        allowed: true,
        running: [],
        pause: null,
        quota: {
          error: null,
          windows: [
            { id: "five_hour", name: "Session", usedPercent: 40, resetsAt: iso(-3600_000), pool: "gemini", blocked: false, history: histA },
            { id: "seven_day", name: "Weekly", usedPercent: 12, resetsAt: iso(-7200_000), pool: "gemini", blocked: false, history: [{ at: NOW, usedPercent: 12 }] },
          ],
          poolWindows: {
            "agy:gemini": [{ id: "five_hour", name: "Session", usedPercent: 40, resetsAt: iso(-3600_000), pool: "gemini", blocked: false, history: histA }],
            "agy:claude-gpt": [{ id: "five_hour", name: "Session", usedPercent: 30, resetsAt: iso(-3600_000), pool: "claude-gpt", blocked: false, history: histB }],
          },
        },
      },
    ],
  });

  // Subscription input schemas all accept optional `compact`.
  for (const sub of [engineStatus, inbox, runsFeed, runtimeFeed, forYouFeed]) {
    assert.deepEqual(sub.input.parse({ repo: "acme/widgets" }), { repo: "acme/widgets" });
    assert.deepEqual(sub.input.parse({ repo: "acme/widgets", compact: true }), { repo: "acme/widgets", compact: true });
  }

  // Full event stays unchanged and parses with engineStatusSchema.
  const host = { checkout: "/src/widgets", running: false, lastTick: NOW - 12_000, error: null };
  const readObj = { checkout: "/src/widgets", panel: fullPanel, error: null };
  const fullEvent = partOf("acme/widgets", "status", readObj, host, NOW) as EngineStatus;
  assert.equal("outbox" in fullEvent.panel!, true);
  assert.equal("models" in fullEvent.panel!, true);
  assert.equal("outboxSummary" in fullEvent.panel!, false);
  assert.deepEqual(fullEvent.panel!.outbox, outboxMsgs);
  assert.equal(fullEvent.panel!.models.length, 1);
  assert.deepEqual(fullEvent.panel!.providers[0].quota!.windows[0].history, histA);
  assert.equal("speed" in fullEvent.panel!.providers[0].quota!.windows[0], false);
  assert.doesNotThrow(() => engineStatusSchema.parse(fullEvent));

  // Compact event omits outbox, models, and window histories; adds outboxSummary and per-window speed.
  const compactEvent = partOf("acme/widgets", "status", readObj, host, { now: NOW, compact: true }) as EngineStatus;
  assert.equal("outbox" in compactEvent.panel!, false);
  assert.equal("models" in compactEvent.panel!, false);
  assert.deepEqual(compactEvent.panel!.outboxSummary, { count: 2, newestAt: outboxMsgs[0].at });
  const cQuota = compactEvent.panel!.providers[0].quota!;
  assert.equal("history" in cQuota.windows[0], false);
  assert.deepEqual(cQuota.windows[0].speed, { perMinute: 3, at: NOW });
  assert.equal("history" in cQuota.windows[1], false);
  assert.equal(cQuota.windows[1].speed, null);
  assert.equal("history" in cQuota.poolWindows!["agy:gemini"][0], false);
  assert.deepEqual(cQuota.poolWindows!["agy:gemini"][0].speed, { perMinute: 3, at: NOW });
  assert.equal("history" in cQuota.poolWindows!["agy:claude-gpt"][0], false);
  assert.deepEqual(cQuota.poolWindows!["agy:claude-gpt"][0].speed, { perMinute: 1, at: NOW - 5 * MIN });
  const parsedCompact = engineStatusSchema.parse(compactEvent);
  assert.deepEqual(parsedCompact.panel!.outboxSummary, { count: 2, newestAt: outboxMsgs[0].at });
  assert.deepEqual(parsedCompact.panel!.outbox, []);
  assert.deepEqual(parsedCompact.panel!.models, []);

  // Empty outbox gives { count: 0, newestAt: null }.
  const emptyCompact = partOf("acme/widgets", "status", { checkout: "/src/widgets", panel: panel({ live: true, outbox: [] }), error: null }, host, { now: NOW, compact: true }) as EngineStatus;
  assert.deepEqual(emptyCompact.panel!.outboxSummary, { count: 0, newestAt: null });

  // Compact watch, full watch, outboxList and quotaHistory all share one cached status read within READ_TTL_MS.
  const f = fakes();
  f.outputs["engine panel --live --json"] = fullPanel;
  const apm = createApm(f.deps);
  const ctl1 = new AbortController();
  const ctl2 = new AbortController();
  const gotCompact: EngineStatus[] = [];
  const gotFull: EngineStatus[] = [];
  await apm.watch("acme/widgets", "status", (e) => { gotCompact.push(e as EngineStatus); }, ctl1.signal, { compact: true });
  await apm.watch("acme/widgets", "status", (e) => { gotFull.push(e as EngineStatus); }, ctl2.signal);
  assert.equal(f.calls.length, 1, "compact and full subscribers share one cached status read");
  assert.equal("outbox" in gotCompact[0].panel!, false);
  assert.equal("outbox" in gotFull[0].panel!, true);

  const list = outboxList.output.parse(await apm.outboxList("acme/widgets"));
  assert.deepEqual(list.messages, outboxMsgs);
  const hist = quotaHistory.output.parse(await apm.quotaHistory("acme/widgets", "agy"));
  assert.equal(hist.windows.length, 3, "windows + unique poolWindows entries");
  assert.deepEqual(hist.windows.find((w) => w.pool === "gemini" && w.id === "five_hour")?.history, histA);
  assert.deepEqual(hist.windows.find((w) => w.pool === "claude-gpt")?.history, histB);
  assert.deepEqual(await apm.quotaHistory("acme/widgets", "unknown"), { windows: [] });
  assert.equal(f.calls.length, 1, "outboxList and quotaHistory start no new engine read within READ_TTL_MS");
  await assert.rejects(apm.outboxList("evil/repo"), /not one of the configured repositories/);
  await assert.rejects(apm.quotaHistory("evil/repo", "agy"), /not one of the configured repositories/);
  ctl1.abort();
  ctl2.abort();
});

test("apm server: Always allow sends no entry flag; the card's editor sends --pattern, --decision, --role and --scope; the match count is a read", async () => {
  const f = fakes();
  f.outputs["permissions match --role implementer --pattern npm pack * --decision allow --run r1 --request q1 --json"] = { count: 2, window: "7d", coversRequest: true };
  f.outputs["permissions match --role * --pattern npm * --json"] = { count: 0, window: "7d", coversRequest: null };
  const apm = createApm(f.deps);
  await apm.permission("acme/widgets", "r1", "q1", "always");
  await apm.permission("acme/widgets", "r1", "q1", "always", undefined, undefined, undefined, undefined, {});
  await apm.permission("acme/widgets", "r1", "q1", "always", undefined, undefined, undefined, undefined, { pattern: "npm pack *", decision: "deny", role: "*", scope: "local" });
  for (const c of f.calls) {
    for (const a of c.args.filter((x) => x.startsWith("--"))) assert.ok(a in FLAGS["engine permission"], `engine permission does not accept ${a}`);
  }
  assert.deepEqual(f.calls.map((c) => c.args), [
    ["engine", "permission", "r1", "q1", "always", "--by", "alice"],
    ["engine", "permission", "r1", "q1", "always", "--by", "alice"],
    ["engine", "permission", "r1", "q1", "always", "--pattern", "npm pack *", "--decision", "deny", "--role", "*", "--scope", "local", "--by", "alice"],
  ]);
  f.calls.length = 0;
  assert.deepEqual(await apm.permissionMatch("acme/widgets", { role: "implementer", pattern: "npm pack *", decision: "allow", run: "r1", request: "q1" }), { count: 2, window: "7d", coversRequest: true });
  assert.deepEqual(await apm.permissionMatch("acme/widgets", { role: "*", pattern: "npm *" }), { count: 0, window: "7d", coversRequest: null });
  assert.equal(f.calls.every((c) => !c.args.includes("--by")), true, "the count is a read");
  for (const c of f.calls) {
    for (const a of c.args.filter((x) => x.startsWith("--"))) assert.ok(a in FLAGS["permissions match"], `permissions match does not accept ${a}`);
  }
  await assert.rejects(apm.permissionMatch("acme/other", { role: "*", pattern: "x" }), /not one of the configured repositories/);
});

test("apm server: with delta: true a feed pushes the first event full with seq 1, then only what changed; without it every push is full (#2145)", async () => {
  const f = fakes();
  const apm = createApm(f.deps);
  const ctl = new AbortController();
  const parts = [["status", engineStatus, engineStatusSchema], ["inbox", inbox, inboxSchema], ["runs", runsFeed, runsFeedSchema], ["runtime", runtimeFeed, runtimeFeedSchema]] as const;
  const delta = new Map<string, unknown[]>();
  const plain = new Map<string, unknown[]>();
  for (const [part, contract] of parts) {
    delta.set(part, []);
    plain.set(part, []);
    await apm.watch("acme/widgets", part, (e) => void delta.get(part)!.push(contract.event.parse(e)), ctl.signal, { compact: true, delta: true });
    await apm.watch("acme/widgets", part, (e) => void plain.get(part)!.push(contract.event.parse(e)), ctl.signal, { compact: true });
  }
  const forYouDelta: unknown[] = [];
  const forYouPlain: unknown[] = [];
  await apm.watchForYou("acme/widgets", (e) => void forYouDelta.push(forYouFeed.event.parse(e)), ctl.signal, { compact: true, delta: true });
  await apm.watchForYou("acme/widgets", (e) => void forYouPlain.push(forYouFeed.event.parse(e)), ctl.signal, { compact: true });

  f.outputs["engine panel --live --json"] = panel({
    live: true,
    decisions: [{ id: "d-2", kind: "stalled", question: "Retry?", facts: null, options: [{ id: "retry", label: "Retry", effect: "runs again" }], ref: { pr: 42 }, run: null, at: iso(0), maintainerOnly: false, recommendation: null }],
    runs: [run({ run: "r1" }), run({ run: "r2", ref: { issue: 99, pr: null } }), run({ run: "r3" })],
    runtime: [{ id: "rt-1", kind: "pause", provider: "codebuddy", reason: "test", by: "alice", at: iso(0), until: null }],
  });
  apm.changed("acme/widgets");
  await new Promise((r) => setTimeout(r, 10));

  const all: Array<[string, unknown[], unknown[], ZodType]> = [...parts.map(([part, , schema]): [string, unknown[], unknown[], ZodType] => [part, delta.get(part)!, plain.get(part)!, schema]), ["for-you", forYouDelta, forYouPlain, forYouFeedSchema]];
  for (const [name, got, want, schema] of all) {
    assert.equal(got.length, 2, `${name}: two data events`);
    assert.equal((got[0] as { seq?: number }).seq, 1, `${name}: the first event is full with seq 1`);
    assert.equal(isDelta(got[0]), false);
    assert.ok(want.every((e) => !isDelta(e) && !("seq" in (e as object))), `${name}: a subscriber without delta gets plain full events`);
    const rx = createFeedReceiver<{ repo: string }>((x) => schema.parse(x) as { repo: string });
    const rebuilt = got.map((e) => rx.receive("acme/widgets", e));
    assert.ok(rebuilt.every((r) => "event" in r), `${name}: every event applies`);
    assert.deepEqual(schema.parse((rebuilt[1] as { event: unknown }).event), schema.parse(want[1]), `${name}: the state after a delta equals the state of a full push`);
  }
  assert.equal(isDelta(delta.get("runs")![1]), true, "runs: a change of one run is a delta");
  ctl.abort();
});

test("the counted total flows from the For you model to byRepo, the sidebar sum and the other-repository counts (pending adds none, copilot counts)", () => {
  const pendingPr = { pr: 10, headSha: "a".repeat(40), states: ["PendingReview"], checks: "pass", verdict: "pass", managed: true, mine: false };
  const autopilot = classifyForYou({ prs: [pendingPr], supervisorMode: "autopilot", supervisorInbox: { byKey: {}, handled: [] } } as never);
  const copilot = classifyForYou({ permissions: [{ run: "r1", request: "a1", rule: "Bash(x)" }], supervisorMode: "copilot" } as never);
  assert.equal(autopilot.needsYou.items.length, 1);
  assert.equal(autopilot.needsYou.items[0].supervisorStatus?.state, "pending");
  assert.equal(copilot.needsYou.items.length, 1);
  const a = panel({ supervisorMode: "autopilot" });
  const b = panel({ supervisorMode: "copilot" });
  const s = sidebarOf([
    { repo: "acme/widgets", forYou: { ...autopilot, inFlight: [] } as never, read: side("/x", a), host: hostOf(false) },
    { repo: "acme/gadgets", forYou: { ...copilot, inFlight: [] } as never, read: side("/y", b), host: hostOf(false) },
  ], DAY);
  assert.deepEqual(s.byRepo.map((r) => [r.repo, r.needsYou]), [["acme/widgets", 0], ["acme/gadgets", 1]], "a pending PR adds none; a copilot card counts");
  assert.equal(s.needsYou, 1);
  assert.deepEqual(otherRepoNeeds(s, false, ["acme/widgets", "acme/gadgets"], "acme/widgets"), { total: 1, counts: new Map([["acme/gadgets", 1]]) });
  assert.deepEqual(otherRepoNeeds(s, false, ["acme/widgets", "acme/gadgets"], "acme/gadgets"), { total: 0, counts: new Map([["acme/widgets", 0]]) });
});

// Board clocks and dates come from the report zone; undefined keeps the zone of the runtime.
test("clock, untilText and the engine header show the report zone's hour, day test and weekday", () => {
  const TOKYO = "Asia/Tokyo";
  const sameDay = "2026-12-06T14:00:00Z"; // Dec 6 23:00 in Tokyo, 14:00 in UTC: the same day as NOW in both zones
  const nextDay = "2026-12-06T16:30:00Z"; // Dec 7 01:30 Monday in Tokyo, Dec 6 Sunday in UTC
  assert.equal(clock(sameDay, NOW, ENGLISH, TOKYO), "23:00");
  assert.equal(clock(sameDay, NOW, ENGLISH, "UTC"), "14:00");
  assert.equal(clock(nextDay, NOW, ENGLISH, TOKYO), "Mon 01:30");
  assert.equal(clock(nextDay, NOW, ENGLISH, "UTC"), "16:30");
  assert.equal(clock(nextDay, NOW, ENGLISH, "America/New_York"), "11:30");
  assert.equal(untilText(nextDay, NOW, ENGLISH, TOKYO), "until Mon 01:30");
  assert.equal(clock("not a time", NOW, ENGLISH, TOKYO), "not a time");
  const pause = { id: "p", kind: "pause" as const, at: new Date(NOW).toISOString(), by: "alice", until: nextDay };
  const s = status({ runs: [], runtime: [pause] });
  assert.equal(engineHeader(s, NOW, ENGLISH, TOKYO).line, "off since 19:00 by alice until Mon 01:30");
  assert.equal(engineHeader(s, NOW, ENGLISH, "UTC").line, "off since 10:00 by alice until 16:30");
  const subtitle = (zone?: string) => engineChips(s, null, null, NOW, { timeZone: zone }).subtitle;
  assert.equal(subtitle(TOKYO), "alice paused · Resumes Mon 01:30");
  assert.equal(subtitle("UTC"), "alice paused · Resumes 16:30");
  const hold = runtimeEntrySchema.parse({ id: "h", kind: "hold", at: iso(0), by: "supervisor", issue: 4, until: nextDay });
  assert.match(holdRelease(hold, NOW, ENGLISH, TOKYO), /Lifts itself at Mon 01:30\.$/);
  assert.equal(sourceBadge({ layer: "runtime", until: nextDay }, NOW, ENGLISH, TOKYO).text, "override · until Mon 01:30");
  const o = { id: "o", kind: "override" as const, at: iso(0), by: "m", key: "dispatch.capacity.implementer", value: 1, until: nextDay };
  assert.equal(capacityOverride("implementer", [o as never], NOW, ENGLISH, TOKYO), "override → 1 until Mon 01:30");
});

test("with no zone from the server the helpers use the zone of the runtime", () => {
  const instant = "2026-12-06T16:30:00Z";
  const d = new Date(instant);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const sameDay = new Date(NOW).toDateString() === d.toDateString();
  const expected = sameDay ? hm : `${d.toLocaleDateString("en", { weekday: "short" })} ${hm}`;
  assert.equal(clock(instant, NOW), expected);
  assert.equal(clock(instant, NOW, ENGLISH, undefined), expected);
  const t = new Date(overrideUntil("tomorrow", "", NOW, undefined));
  assert.deepEqual([t.getHours(), t.getMinutes(), t.getDate()], [9, 0, new Date(NOW + 86_400_000).getDate()]);
});

test("overrideUntil tomorrow is 09:00 on the next calendar day in the zone, across midnight and clock changes", () => {
  const at = (now: string, zone: string) => overrideUntil("tomorrow", "", Date.parse(now), zone);
  assert.equal(at("2026-12-06T10:00:00Z", "Asia/Tokyo"), "2026-12-07T00:00:00.000Z"); // ahead of UTC
  assert.equal(at("2026-12-06T10:00:00Z", "America/New_York"), "2026-12-07T14:00:00.000Z"); // behind UTC
  assert.equal(at("2026-12-06T14:59:00Z", "Asia/Tokyo"), "2026-12-07T00:00:00.000Z"); // 23:59 local: next day
  assert.equal(at("2026-12-06T15:01:00Z", "Asia/Tokyo"), "2026-12-08T00:00:00.000Z"); // 00:01 local: the day after
  assert.equal(at("2027-03-13T20:00:00Z", "America/New_York"), "2027-03-14T13:00:00.000Z"); // spring-forward day, EDT
  assert.equal(at("2026-10-31T20:00:00Z", "America/New_York"), "2026-11-01T14:00:00.000Z"); // fall-back day, EST
  assert.equal(overrideUntil("1h", "", NOW, "Asia/Tokyo"), "1h");
  assert.equal(overrideUntil("custom", " 2026-12-07T09:00:00Z ", NOW, "Asia/Tokyo"), "2026-12-07T09:00:00Z");
});

const zhTr: Translate = { message: (msg, fallback) => renderMessage("zh-CN", msg, fallback) };
const enTr: Translate = { message: (msg, fallback) => renderMessage("en", msg, fallback) };

test("engine chips: the attention chip agrees with its verb at one, zero and two (#2536) and is the only chip with an action (#2542)", () => {
  const chip = (n: number, tr?: Translate) => engineChips(status({ attention: n }), null, null, NOW, { tr }).chips.find((x) => x.key === "attention");
  const label = (n: number, tr?: Translate) => chip(n, tr)?.label;
  assert.equal(label(1), "1 needs attention");
  assert.equal(label(2), "2 need attention");
  assert.equal(label(0), undefined, "no run needs attention: no chip");
  assert.equal(chip(1)?.action, "attention");
  assert.equal(chip(2)?.action, "attention");
  const parsed = engineHeadSchema.parse({ word: "Running", tone: "ok", facts: ["1 needs attention"], chips: engineChips(status({ attention: 1 }), null, null, NOW).chips, running: true });
  assert.equal(parsed.chips?.find((x) => x.key === "attention")?.action, "attention");
  assert.equal(parsed.subtitle, undefined, "a line without a subtitle (an older replay record) still parses");
  assert.equal(engineHeadSchema.parse({ word: "Paused", tone: "warn", facts: [], subtitle: "Paused by hand · Resume by hand", running: false }).subtitle, "Paused by hand · Resume by hand");
  assert.equal(label(1, enTr), "1 needs attention");
  assert.equal(label(2, enTr), "2 need attention");
  assert.equal(label(1, zhTr), "1 项需要处理");
  assert.equal(label(2, zhTr), "2 项需要处理");
});

test("engine chips: every state reads from the board language, and no translator or English gives today's text (#2536)", () => {
  const hold = { id: "h", kind: "hold" as const, at: iso(0), by: "m" };
  const pause = (over: object) => ({ id: "p", kind: "pause" as const, at: iso(0), by: "alice", ...over });
  const over = (name: string, used: number) => ({
    name, allowed: true, running: [], pause: null, quota: { error: null, windows: [{ name: "5h", usedPercent: used, resetsAt: iso(-3600_000) }] },
    status: { available: false, kind: "threshold", detail: `5h ${used}% >= 90%`, pausePercent: 90, resetsAt: iso(-3600_000) },
  });
  const slowMsg = { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 60 } };
  const cases: [string, EngineStatus, never[] | null, boolean | null][] = [
    ["running", status({ attention: 1, hostThrottle: { at: iso(0), cpuPercent: 78, limit: 85, left: 0, reason: "r" }, hostFseventsd: { at: iso(0), rssMB: 9420, limitMB: 1024 } }), [hold, { ...hold, id: "h2" }] as never, false],
    ["slow", status({ alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)", msg: slowMsg }] }), null, null],
    ["slowLegacy", status({ alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)" }] }), null, null],
    ["noNew", status({ runtime: [pause({ noNew: true })] }), null, null],
    ["draining", status({ runtime: [pause({ drain: true })] }), null, null],
    ["stopped", status({ runs: [], runtime: [pause({ by: "maintainer", hard: true, until: new Date(NOW + 3600_000).toISOString(), reason: "freeze" })] }), null, null],
    ["quota", status({ providers: [over("claude", 92)] }), null, null],
    ["missing", status({ supervisor: null, supervisorMode: "autopilot" }), null, null],
    ["missingQuota", status({ supervisor: { online: false, waiting: "quota", authorizePending: true } as never, supervisorMode: "autopilot" }), null, null],
    ["error", { ...status(), host: { checkout: "/x", running: false, lastTick: null, error: "snapshot: GitHub 502" } }, null, null],
    ["stale", status({ stale: true }), null, null],
  ];
  const lineOf = (c: (typeof cases)[number], tr?: Translate) => engineChips(c[1], c[2], c[3], NOW, { tr });
  const labels = (c: (typeof cases)[number], tr?: Translate) => lineOf(c, tr).chips.map((x) => [x.key, x.label, x.tone, x.icon]);
  const texts = (c: (typeof cases)[number], tr?: Translate) => [lineOf(c, tr).title, lineOf(c, tr).subtitle, lineOf(c, tr).tick];
  for (const c of cases) {
    assert.deepEqual(labels(c, enTr), labels(c), `${c[0]}: the English catalog gives the fallback text, with the same keys, tones and icons`);
    assert.deepEqual(labels(c, ENGLISH), labels(c), c[0]);
    assert.deepEqual(texts(c, enTr), texts(c), `${c[0]}: title, subtitle and tick read the same from the English catalog`);
    for (const ch of lineOf(c).chips) {
      assert.equal(ch.action, ch.key === "attention" ? "attention" : undefined, `${c[0]}:${ch.key} action`);
    }
  }
  const zh = (name: string) => labels(cases.find((x) => x[0] === name)!, zhTr).map((x) => x[1] as string);
  const zhText = (name: string) => texts(cases.find((x) => x[0] === name)!, zhTr);
  assert.deepEqual(zh("running"), ["1 项需要处理", "2 个挂起", "实时更新未开启"]);
  assert.deepEqual(zhText("running"), ["运行中", null, "心跳 12 秒前"]);
  assert.equal(zh("slow")[0], "上次心跳用时 41 秒（上限 60 秒）");
  assert.equal(zh("slowLegacy")[0], "last tick took 41 s (limit 60 s)", "an older alert keeps its English text");
  assert.deepEqual(zh("noNew"), ["1 个运行进行中"]);
  assert.deepEqual(zhText("noNew").slice(0, 2), ["暂停领取", "alice 暂停 · 手动恢复"]);
  assert.deepEqual(zh("draining"), ["还剩 1 个运行"]);
  assert.deepEqual(zhText("draining").slice(0, 2), ["收尾中", "alice 暂停 · 手动恢复"]);
  const stopped = zh("stopped");
  assert.deepEqual(stopped, ["强制停用"]);
  assert.match(String(zhText("stopped")[1]), /^freeze · 维护者 暂停 · .+ 恢复$/);
  assert.match(String(zhText("quota")[1]), /^提供方额度用完（claude） · .+ 恢复$/);
  assert.deepEqual(zh("quota"), ["claude 5h 92%"]);
  assert.equal(zh("missing")[0], "重新授权后启动");
  assert.equal(zh("missingQuota")[0], "已授权，等待额度");
  assert.equal(zh("error")[0], "心跳失败：snapshot: GitHub 502");
  assert.ok(zh("stale").some((x) => /自 .+ 起停滞|已连续三个周期没有心跳/.test(x)));
});
