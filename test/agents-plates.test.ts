// The Agents tab's plates and booth (client/agents-plates.ts): each word, the precedence between conflicting signals,
// the slots, the booth's word, tone and facts, and the live line's fallback before the status feed speaks.
import test from "node:test";
import assert from "node:assert/strict";
import { booth as boothRaw, liveLine as liveLineRaw, plates as platesRaw } from "../client/agents-plates.ts";
import { getLanguage, setLanguage, t } from "../client/i18n/index.ts";
import type { LineData } from "../shared/agents-line.ts";
import { boothChips } from "../shared/engine-chips.ts";
import { laneGroups, type LaneIssue } from "../client/agents-line.ts";

const plates = (s: Parameters<typeof platesRaw>[0], now: number) => platesRaw(s, now, t);
const booth = (st: Parameters<typeof boothRaw>[0], rt: Parameters<typeof boothRaw>[1], live: boolean | null, now: number, timeZone?: string) => boothRaw(st, rt, live, now, { t, timeZone });
const liveLine = (data: LineData, s: Parameters<typeof liveLineRaw>[1], live: boolean | null, now: number, issues?: ReadonlyMap<number, LaneIssue>) => liveLineRaw(data, s, t, { live, now, issues });

const NOW = Date.parse("2026-12-11T14:05:00Z");
const at = (min: number) => new Date(NOW + min * 60_000).toISOString();

const capacity = [{ role: "planner", active: 1, max: 2 }, { role: "implementer", active: 2, max: 3 }, { role: "verifier", active: 0, max: 2 }, { role: "reviewer", active: 2, max: 2 }];
const provider = (over: object = {}) => ({ name: "claude", allowed: true, running: [], pause: null, quota: null, status: null, ...over });
function status(over: { pauses?: object[]; providers?: object[]; panel?: object | null } = {}) {
  return {
    repo: "acme/widgets", at: at(0), host: { checkout: "/x", running: true, lastTick: NOW, error: null }, error: null,
    panel: over.panel === null ? null : { health: { lastTick: at(0), error: null }, stale: false, supervisorMode: "idle", supervisor: null, capacity, providers: over.providers ?? [provider()], attention: 0, ...(over.panel ?? {}) },
    pauses: over.pauses ?? [], overrides: [], openDecisions: 0, counts: { runs: 0, waits: 0 },
  } as never;
}
const run = (role: string, state: string, over: object = {}) => ({ run: `r-${role}-${state}`, role, state, attempt: 1, ...over }) as never;
const job = (role: string, over: object = {}) => ({ role, reasons: [], ...over }) as never;
const inbox = (over: object = {}) => ({ repo: "acme/widgets", decisions: [], permissions: [], noVerdict: [], mergeQueue: null, error: null, ...over }) as never;
const snap = (over: { status?: unknown; inbox?: unknown; runs?: unknown[]; queued?: unknown[]; runtime?: unknown[] } = {}) =>
  ({ status: "status" in over ? over.status : status(), inbox: over.inbox ?? inbox(), runs: over.runs ?? [], queued: over.queued ?? [], runtime: over.runtime ?? [] }) as never;
const word = (s: never, station: string) => plates(s, NOW).find((p) => p.station === station)!;
const entry = (over: object) => ({ pr: 240, head: "a", approvedHead: null, stage: "waiting", why: "", needsYou: false, ...over });
const queue = (...prs: object[]) => inbox({ mergeQueue: { snapshotAt: null, prs, holds: [], merged: [] } });
// PRs outside the queue, as the engine writes them (merge-queue.mjs `holds`).
const holds = (...hs: object[]) => inbox({ mergeQueue: { snapshotAt: null, prs: [], holds: hs, merged: [] } });
const pause = (over: object = {}) => ({ id: "p1", kind: "pause", at: at(-10), by: "maintainer", ...over });

test("plates: one per station, idle when nothing happens, slots from capacity", () => {
  const all = plates(snap(), NOW);
  assert.deepEqual(all.map((p) => p.station), ["plan", "implement", "review", "verify", "approval", "merge"]);
  assert.deepEqual(all.map((p) => p.word), ["Idle", "Idle", "Idle", "Idle", "Idle", "Idle"]);
  assert.deepEqual(all.map((p) => p.slots), ["1 of 2", "2 of 3", "2 of 2", "0 of 2", null, null]);
  assert.ok(all.every((p) => p.tone === "muted"));
});

test("plates: Running, Quota wait, Permission ask, Backing off", () => {
  assert.deepEqual([word(snap({ runs: [run("planner", "running")] }), "plan").word, word(snap({ runs: [run("planner", "running")] }), "plan").tone], ["Running", "ok"]);
  assert.equal(word(snap({ runs: [run("verifier", "waiting")] }), "verify").word, "Running");
  const quota = word(snap({ runs: [run("implementer", "suspended", { queueReason: { substate: "queued: quota", kind: "quota", pool: "p", retryAt: at(5) } })] }), "implement");
  assert.deepEqual([quota.word, quota.tone], ["Quota wait", "warn"]);
  const ask = word(snap({ inbox: inbox({ permissions: [{ run: "r", request: "q", role: "reviewer" }] }) }), "review");
  assert.deepEqual([ask.word, ask.tone], ["Permission ask", "warn"]);
  // The GitHub rate-limit back-off stops every start; one that ended is no back-off.
  const limited = (min: number) => status({ panel: { health: { lastTick: at(0), error: null, rateLimitBackoff: { attempts: 1, until: at(min) } } } });
  const backs = plates(snap({ status: limited(2.5) }), NOW);
  assert.deepEqual(backs.map((p) => p.word), Array(6).fill("Backing off 3m"));
  assert.ok(backs.every((p) => p.tone === "warn"));
  assert.equal(word(snap({ status: limited(-1) }), "plan").word, "Idle");
});

test("plates: Admitted needs a free slot and no refusal, Queued otherwise", () => {
  assert.equal(word(snap({ queued: [job("verifier")] }), "verify").word, "Admitted");
  assert.equal(word(snap({ queued: [job("verifier", { reasons: ["capacity"] })] }), "verify").word, "Queued");
  assert.equal(word(snap({ queued: [job("reviewer")] }), "review").word, "Queued"); // 2 of 2: no free slot
  assert.equal(word(snap({ queued: [job("verifier")] }), "plan").word, "Idle");
  // The panel has no capacity row for a planner while none runs; admission still gives it a slot.
  const noRow = status({ panel: { capacity: capacity.filter((c) => c.role !== "planner") } });
  const planner = word(snap({ status: noRow, queued: [job("planner")] }), "plan");
  assert.deepEqual([planner.word, planner.slots], ["Admitted", null]);
});

test("plates: a quota refusal on a queued job is a Quota wait", () => {
  for (const reason of ["quota: claude unavailable (5h 92%)", "paused: claude (quota: 5h 92%)", "no verifier provider available (claude quota 5h 92%)"]) {
    const w = word(snap({ queued: [job("verifier", { reasons: [reason] })] }), "verify");
    assert.deepEqual([w.word, w.tone], ["Quota wait", "warn"], reason);
  }
  // Another refusal stays Queued.
  assert.equal(word(snap({ queued: [job("verifier", { reasons: ["capacity: 2 of 2"] })] }), "verify").word, "Queued");
});

test("plates: a no-new-work pause shows at Plan only", () => {
  const s = snap({ status: status({ pauses: [pause({ noNew: true })] }), runs: [run("verifier", "running")], inbox: queue(entry({ stage: "next" })) });
  assert.deepEqual(plates(s, NOW).map((p) => p.word), ["Paused", "Idle", "Idle", "Running", "Idle", "Next: PR 240"]);
  // A hard or draining pause (no noNew) stops every station.
  assert.ok(plates(snap({ status: status({ pauses: [pause({ hard: true })] }) }), NOW).every((p) => p.word === "Paused"));
});

test("plates: approval words", () => {
  assert.equal(word(snap({ inbox: queue(entry({ needsYou: true })) }), "approval").word, "Awaiting approval");
  // The engine writes a PR that waits on the maintainer to `holds`: needsYou, or an approval wait without it.
  assert.equal(word(snap({ inbox: holds(entry({ stage: "unknown", needsYou: true })) }), "approval").word, "Awaiting approval");
  assert.equal(word(snap({ inbox: holds(entry({ stage: "awaiting-approval" })) }), "approval").word, "Awaiting approval");
  assert.equal(word(snap({ inbox: holds(entry({ stage: "stale-approval" })) }), "approval").word, "Awaiting approval");
  assert.equal(word(snap({ inbox: holds(entry({ stage: "waiting" })) }), "approval").word, "Idle");
  assert.equal(word(snap({ inbox: holds(entry({ stage: "waiting" })) }), "merge").word, "Idle");
  // A held entry is queued but the engine does not merge it: not "Next".
  assert.deepEqual([word(snap({ inbox: queue(entry({ stage: "held", position: 1 })) }), "merge").word], ["Queued"]);
  const back = word(snap({ inbox: queue(entry({ stage: "backing-off", until: at(4) })) }), "merge");
  assert.deepEqual([back.word, back.tone], ["Backing off 4m", "warn"]);
  assert.equal(word(snap({ inbox: queue(entry({ stage: "merging" })) }), "merge").word, "Running");
  assert.equal(word(snap({ inbox: queue(entry({ stage: "syncing" })) }), "merge").word, "Running");
  const next = word(snap({ inbox: queue(entry({ pr: 241, stage: "next" })) }), "merge");
  assert.deepEqual([next.word, next.tone], ["Next: PR 241", "ok"]);
  assert.equal(word(snap({ inbox: queue(entry({ pr: 7, position: 2 }), entry({ pr: 9, position: 1 })) }), "merge").word, "Next: PR 9");
  assert.equal(word(snap({ inbox: queue(entry({ stage: "waiting" })) }), "merge").word, "Queued");
});

test("plates: precedence", () => {
  // A pause beats a running run, a permission ask and the merge queue.
  const s = snap({ status: status({ pauses: [pause()] }), runs: [run("planner", "running")], inbox: inbox({ permissions: [{ run: "r", request: "q", role: "planner" }] }) });
  assert.deepEqual(plates(s, NOW).map((p) => p.word), ["Paused", "Paused", "Paused", "Paused", "Paused", "Paused"]);
  // A role pause stops only its station.
  const role = plates(snap({ status: status({ pauses: [pause({ role: "verifier" })] }) }), NOW).map((p) => p.word);
  assert.deepEqual(role, ["Idle", "Idle", "Idle", "Paused", "Idle", "Idle"]);
  // Expired, provider and quota pauses are no station pause.
  const none = status({ pauses: [pause({ expired: true }), pause({ provider: "claude" }), pause({ by: "engine", reason: "quota: claude 5h 92%" }), pause({ until: at(-5) })] });
  assert.equal(word(snap({ status: none }), "plan").word, "Idle");
  // A permission ask beats a running run and a back-off; a back-off beats quota wait; quota wait beats Running.
  const asks = inbox({ permissions: [{ run: "r", request: "q", role: "reviewer" }] });
  const limited = status({ panel: { health: { lastTick: at(0), error: null, rateLimitBackoff: { attempts: 1, until: at(3) } } } });
  assert.equal(word(snap({ runs: [run("reviewer", "running")], inbox: asks }), "review").word, "Permission ask");
  assert.equal(word(snap({ status: limited, inbox: asks }), "review").word, "Permission ask");
  const both = [run("planner", "suspended"), run("planner", "running")];
  assert.equal(word(snap({ runs: both }), "plan").word, "Quota wait");
  assert.equal(word(snap({ status: limited, runs: both }), "plan").word, "Backing off 3m");
  // Awaiting approval shows at Approval, not at Merge.
  assert.equal(word(snap({ inbox: queue(entry({ stage: "merging" }), entry({ pr: 2, needsYou: true })) }), "approval").word, "Awaiting approval");
  assert.equal(word(snap({ inbox: queue(entry({ stage: "merging" }), entry({ pr: 2, needsYou: true })) }), "merge").word, "Running");
});

test("booth: word, tone and running for each engine state", () => {
  const b = (st: unknown) => booth(st as never, [], null, NOW);
  assert.deepEqual([b(status()).word, b(status()).tone, b(status()).running], ["Running", "ok", true]);
  const noNew = b(status({ pauses: [pause({ noNew: true })] }));
  assert.deepEqual([noNew.word, noNew.tone, noNew.running], ["Not taking work", "warn", true]);
  assert.equal(noNew.subtitle, "Maintainer paused · Resume by hand", "the booth head carries the subtitle");
  assert.deepEqual(boothChips(noNew).map((x) => x.key), [], "no chip repeats the subtitle (no run is active here)");
  assert.ok(noNew.facts.join(" ").includes("maintainer"), "the accessible facts keep every fact");
  const stopped = b(status({ pauses: [pause({ hard: true })] }));
  assert.deepEqual([stopped.word, stopped.tone, stopped.running], ["Off", "muted", false]);
  const paused = b(status({ pauses: [pause({ hard: true, until: at(30) })] }));
  assert.deepEqual([paused.word, paused.tone, paused.running], ["Paused", "warn", false]);
  const error = b(status({ panel: { stale: true } }));
  assert.deepEqual([error.word, error.tone, error.running], ["Engine error", "danger", false]);
  const unset = b(status({ panel: null }));
  assert.deepEqual([unset.word, unset.tone, unset.running], ["Not set up", "muted", false]);
});

test("booth: quota pause names the provider, usage and resume time", () => {
  const claude = provider({
    pause: { id: "q", kind: "pause", at: at(-5), by: "engine", reason: "quota: 5h 92%", provider: "claude", until: at(75) },
    status: { available: false, kind: "threshold", detail: null, pausePercent: 90, resetsAt: at(75) },
    quota: { error: null, windows: [{ name: "5h", usedPercent: 92, resetsAt: at(75) }] },
  });
  const b = booth(status({ providers: [claude] }), [], false, NOW);
  assert.deepEqual([b.word, b.tone, b.running], ["Paused (quota)", "warn", false]);
  assert.match(b.facts[0], /^quota: claude 5h 92% · resumes \d\d:\d\d$/);
});

test("booth: the chips carry the facts as labels, with the tone for need of action", () => {
  const holds = [{ id: "h1", kind: "hold", at: at(-9), by: "m" }];
  const run = booth(status(), holds as never, false, NOW);
  assert.deepEqual((run.chips ?? []).map((c) => [c.key, c.tone]), [["holds", "warn"], ["live", "warn"]]);
  const keys = (run.chips ?? []).map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length);
  const quota = booth(status({ providers: [provider({
    pause: { id: "q", kind: "pause", at: at(-5), by: "engine", reason: "quota: 5h 92%", provider: "claude", until: at(75) },
    status: { available: false, kind: "threshold", detail: null, pausePercent: 90, resetsAt: at(75) },
    quota: { error: null, windows: [{ name: "5h", usedPercent: 92, resetsAt: at(75) }] },
  })] }), [], true, NOW);
  assert.deepEqual((quota.chips ?? []).slice(0, 1).map((c) => [c.label, c.tone]), [["claude 5h 92%", "muted"]]);
  assert.match(quota.subtitle ?? "", /^Provider quota used up \(claude\) · Resumes \d\d:\d\d$/);
  const maintainer = booth(status({ pauses: [pause({ hard: true, until: at(30) })] }), [], null, NOW);
  assert.match(maintainer.subtitle ?? "", / · Resumes \d\d:\d\d$/);
  assert.ok(!(maintainer.chips ?? []).some((c) => ["until", "by", "since"].includes(c.key)));
  assert.ok((maintainer.facts[0] ?? "").startsWith("off since"), "the accessible text keeps the full line");
});

test("booth: the head carries the tick age, and the facts keep it, so a pressable chip cannot hide it (#2928)", () => {
  const b = booth(status({ panel: { attention: 1, health: { lastTick: new Date(NOW - 12_000).toISOString(), error: null } } }), [], null, NOW);
  assert.equal(b.tick, "Tick 12 s ago");
  assert.ok(b.facts.includes("tick 12 s ago"), "facts keep the tick");
  assert.deepEqual((b.chips ?? []).map((c) => c.key), ["attention"], "the tick is not a chip");
});

test("booth: a running engine's accessible facts include the slow tick and the attention count", () => {
  const b = booth(status({ panel: { attention: 2, alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)" }] } }), [], null, NOW);
  assert.deepEqual(b.facts.slice(0, 2), ["last tick took 41 s (limit 60 s)", "2 need attention"]);
});

test("booth: one run that needs attention reads 'needs', and zh-CN facts and chips use the catalog (#2536)", () => {
  assert.deepEqual(booth(status({ panel: { attention: 1 } }), [], null, NOW).facts.slice(0, 1), ["1 needs attention"]);
  const before = getLanguage();
  setLanguage("zh-CN");
  try {
    const b = booth(status({ panel: { attention: 1, alerts: [{ kind: "slow-tick", text: "last tick took 41 s (limit 60 s)", msg: { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 60 } } }] } }), [], null, NOW);
    assert.deepEqual(b.facts.slice(0, 2), ["上次心跳用时 41 秒（上限 60 秒）", "1 项需要处理"]);
    assert.deepEqual((b.chips ?? []).map((c) => c.label).slice(0, 2), ["上次心跳用时 41 秒（上限 60 秒）", "1 项需要处理"]);
    assert.ok(b.facts.some((f) => f.startsWith("上次触发")), "the tick fact reads from the catalog");
  } finally {
    setLanguage(before);
  }
});

test("booth: facts are tick age, holds and live updates", () => {
  const holds = [{ id: "h1", kind: "hold", at: at(-9), by: "m" }, { id: "h2", kind: "hold", at: at(-9), by: "m", expired: true }, { id: "h3", kind: "hold", at: at(-9), by: "m" }, pause()];
  assert.deepEqual(booth(status({ panel: { health: { lastTick: new Date(NOW - 12_000).toISOString(), error: null } } }), holds as never, true, NOW).facts, ["tick 12 s ago", "2 holds", "live updates on"]);
  assert.deepEqual(booth(status(), [holds[0]] as never, false, NOW).facts, ["tick 0 s ago", "1 hold", "live updates off"]);
  assert.deepEqual(booth(status(), null, null, NOW).facts, ["tick 0 s ago"]);
});

test("liveLine: the history's words stay until the status feed speaks", () => {
  const data = { crates: [], stations: [{ station: "plan", word: "History", tone: "muted", slots: null }], engine: { word: "History", tone: "muted", facts: [], running: false }, shipped: 3, shipItems: [], repo: [], supervisor: null } as LineData;
  assert.equal(liveLine(data, snap({ status: null }), null, NOW), data);
  const live = liveLine(data, snap({ runs: [run("planner", "running")] }), true, NOW);
  assert.equal(live.shipped, 3);
  assert.equal(live.stations.length, 6);
  assert.equal(live.stations[0].word, "Running");
  assert.equal(live.engine.word, "Running");
});

test("liveLine: the supervisor comes from the status feed's panel, null without an agent id (#1122)", () => {
  const data = { crates: [], stations: [], engine: { word: "History", tone: "muted", facts: [], running: false }, shipped: 0, shipItems: [], repo: [], supervisor: null } as LineData;
  assert.equal(liveLine(data, snap(), null, NOW).supervisor, null);
  const sup = (over: object) => ({ id: "s", host: "h", since: at(-60), seen: at(0), agentId: "agent-s", online: true, provider: "agy:gemini", ...over });
  const withSup = (over: object, mode = "autopilot") => liveLine(data, snap({ status: status({ panel: { supervisorMode: mode, supervisor: sup(over) } }) }), null, NOW).supervisor;
  assert.deepEqual(withSup({}), { agentId: "agent-s", provider: "agy", mode: "autopilot", since: at(-60), status: "running" });
  assert.equal(withSup({ online: false }, "copilot")?.status, "idle");
  assert.equal(withSup({ needsAuthorization: true })?.status, "attention");
  assert.equal(withSup({ waiting: "an answer" })?.status, "attention");
  assert.equal(withSup({ agentId: null }), null);
  // Idle mode is an idle robot.
  assert.equal(withSup({}, "idle")?.status, "idle");
  // A panel that is not there keeps the history's supervisor.
  const known = { agentId: "agent-s", provider: "codex", mode: "copilot", since: null, status: "running" } as const;
  const kept = liveLine({ ...data, supervisor: known }, snap({ status: status({ panel: null }) }), null, NOW);
  assert.deepEqual(kept.supervisor, known);
  // A panel with no provider (a claiming session) keeps the history's provider for the same agent only.
  const noProvider = (agentId: string) => liveLine({ ...data, supervisor: known }, snap({ status: status({ panel: { supervisorMode: "copilot", supervisor: sup({ agentId, provider: null }) } }) }), null, NOW).supervisor?.provider;
  assert.equal(noProvider("agent-s"), "codex");
  assert.equal(noProvider("other-agent"), "other");
});

// Lanes with no agent on the live line: crates for never-started work, the dispatch state and its reason.
const li = (state: string | null, over: Partial<LaneIssue> = {}): LaneIssue => ({ state, tracker: false, place: null, ...over });
const ic = (issue: number, over: object = {}) => ({ issue, title: `t${issue}`, prs: [], station: "implement", agents: [], since: 0, trail: [], ...over }) as never;
const line = (crates: unknown[]) => ({ crates, stations: [], engine: { word: "History", tone: "muted", facts: [], running: false }, shipped: 0, shipItems: [], repo: [], supervisor: null }) as unknown as LineData;
const idleOf = (data: LineData, issue: number) => data.crates.find((c) => c.issue === issue)?.idle;

test("liveLine: a crate with no agent says it waits for dispatch, with the first reason that matches", () => {
  const crates = [ic(1), ic(2), ic(3), ic(4, { station: "plan" })];
  // 1. A runtime hold on the issue, a pause, a closing hold and a deferral.
  const held = liveLine(line(crates), snap({ runtime: [{ id: "h", kind: "hold", at: at(-5), by: "m", issue: 1, reason: "release freeze" }, { id: "d", kind: "defer", at: at(-5), by: "m", issue: 2 }] }), null, NOW);
  assert.deepEqual(idleOf(held, 1), { status: "Waiting for dispatch", reason: "Held: release freeze", tone: "warn", queued: true });
  assert.equal(idleOf(held, 2)?.reason, "Deferred");
  const closing = liveLine(line([ic(1)]), snap({ runtime: [{ id: "h", kind: "hold", at: at(-5), by: "m", issue: 1, closing: true, reason: "x" }] }), null, NOW);
  assert.equal(idleOf(closing, 1)?.reason, "Closing");
  const paused = liveLine(line([ic(1)]), snap({ runtime: [{ id: "h", kind: "hold", at: at(-5), by: "m", issue: 1, paused: true }] }), null, NOW);
  assert.equal(idleOf(paused, 1)?.reason, "Paused");
  // An expired hold gives no reason.
  const expired = liveLine(line([ic(1)]), snap({ runtime: [{ id: "h", kind: "hold", at: at(-5), by: "m", issue: 1, expired: true }] }), null, NOW);
  assert.equal(idleOf(expired, 1)?.reason, null);
  // 2. The refusal of admission on the queued job, else admitted; a hold wins over the job.
  const queued = liveLine(line(crates), snap({ queued: [{ role: "implementer", issue: 1, reasons: ["capacity: 2 of 3"] }, { role: "implementer", issue: 2, reasons: [] }], runtime: [{ id: "h", kind: "hold", at: at(-5), by: "m", issue: 2, reason: "r" }] }), null, NOW);
  assert.equal(idleOf(queued, 1)?.reason, "capacity: 2 of 3");
  assert.equal(idleOf(queued, 2)?.reason, "Held: r");
  const admitted = liveLine(line([ic(1)]), snap({ queued: [{ role: "implementer", issue: 1, reasons: [] }] }), null, NOW);
  assert.deepEqual(idleOf(admitted, 1), { status: "Waiting for dispatch", reason: "Admitted, starts at the next tick", tone: "ok", queued: true });
  // 3. The engine's pause at the crate's station, only there.
  const engine = liveLine(line(crates), snap({ status: status({ pauses: [pause({ role: "planner" })] }) }), null, NOW);
  assert.equal(idleOf(engine, 4)?.reason, "Paused");
  assert.equal(idleOf(engine, 3)?.reason, null);
  // 4. A wait on the maintainer; 5. nothing: muted, no reason.
  const you = liveLine(line([ic(1, { waitsOnYou: true }), ic(2)]), snap(), null, NOW);
  assert.deepEqual([idleOf(you, 1)?.reason, idleOf(you, 1)?.tone, idleOf(you, 2)?.reason, idleOf(you, 2)?.tone], ["Waits on you", "warn", null, "muted"]);
});

test("liveLine: a queued job not yet refused is not admitted while its station is paused or the engine backs off (#1380)", () => {
  const job1 = [{ role: "planner", issue: 4, reasons: [] }];
  const paused = liveLine(line([ic(4, { station: "plan" })]), snap({ queued: job1, status: status({ pauses: [pause({ role: "planner" })] }) }), null, NOW);
  assert.deepEqual([idleOf(paused, 4)?.reason, idleOf(paused, 4)?.tone], ["Paused", "warn"]);
  const limited = status({ panel: { health: { lastTick: at(0), error: null, rateLimitBackoff: { attempts: 1, until: at(2.5) } } } });
  const back = liveLine(line([ic(4, { station: "plan" })]), snap({ queued: job1, status: limited }), null, NOW);
  assert.match(idleOf(back, 4)?.reason ?? "", /^Backing off/);
  // The job's own refusal still wins over the pause.
  const refused = liveLine(line([ic(4, { station: "plan" })]), snap({ queued: [{ role: "planner", issue: 4, reasons: ["capacity: 1 of 1"] }], status: status({ pauses: [pause({ role: "planner" })] }) }), null, NOW);
  assert.equal(idleOf(refused, 4)?.reason, "capacity: 1 of 1");
});

test("liveLine: an open decision or permission of the issue in the inbox is a wait on you at any station (#1380)", () => {
  const decision = liveLine(line([ic(1), ic(2)]), snap({ inbox: inbox({ decisions: [{ id: "d", kind: "ask", ref: { issue: 1 } }] }) }), null, NOW);
  assert.deepEqual([idleOf(decision, 1)?.reason, idleOf(decision, 1)?.tone, idleOf(decision, 2)?.reason], ["Waits on you", "warn", null]);
  const ask = liveLine(line([ic(1)]), snap({ inbox: inbox({ permissions: [{ run: "r", request: "q", role: "implementer", ref: { issue: 1 } }] }) }), null, NOW);
  assert.equal(idleOf(ask, 1)?.reason, "Waits on you");
});

test("liveLine: a hold on a PR of the crate is its reason, but starts no crate (#1380)", () => {
  const out = liveLine(line([ic(1, { prs: [30] }), ic(2, { prs: [31] })]), snap({ runtime: [{ id: "h", kind: "hold", at: at(-5), by: "m", pr: 30, reason: "wait for CI" }, { id: "h2", kind: "hold", at: at(-5), by: "m", pr: 99 }] }), null, NOW);
  assert.equal(idleOf(out, 1)?.reason, "Held: wait for CI");
  assert.equal(idleOf(out, 2)?.reason, null);
  assert.deepEqual(out.crates.map((c) => c.issue), [1, 2]);
});

test("liveLine: the head word follows the lane state: Waiting for dispatch, Queued, Blocked, Waits on you or Idle (#1877)", () => {
  const issues = new Map([[1, li("Ready")], [2, li("Ready")], [3, li("Working")], [4, li("Blocked")], [5, li("Working")], [6, li("Working")], [7, li("Working")]]);
  const crates = [ic(1), ic(2), ic(3, { station: "review" }), ic(4, { station: "review" }), ic(5, { station: "review", waitsOnYou: true }), ic(6, { station: "review" }), ic(7, { station: "review" })];
  const runtime = [{ id: "h", kind: "hold", at: at(-5), by: "m", issue: 2, reason: "freeze" }, { id: "h2", kind: "hold", at: at(-5), by: "m", issue: 3, reason: "freeze" }];
  const out = liveLine(line(crates), snap({ runtime, inbox: inbox({ decisions: [{ id: "d", kind: "ask", ref: { issue: 6 } }] }) }), null, NOW, issues);
  // A planned lane keeps Waiting for dispatch with its reason; the other lanes get the tier word.
  assert.deepEqual([idleOf(out, 1)?.status, idleOf(out, 2)?.status, idleOf(out, 2)?.reason], ["Waiting for dispatch", "Waiting for dispatch", "Held: freeze"]);
  assert.deepEqual([3, 4, 5, 6, 7].map((n) => idleOf(out, n)?.status), ["Queued", "Blocked", "Waits on you", "Waits on you", "Idle"]);
  // With no issue map the marks decide: a crate at Implement that has not started is planned, one at Review is Idle.
  const bare = liveLine(line([ic(1), ic(3, { station: "review" })]), snap(), null, NOW);
  assert.deepEqual([idleOf(bare, 1)?.status, idleOf(bare, 3)?.status], ["Waiting for dispatch", "Idle"]);
});

test("liveLine: a queued job is a wait for a resource (tier 2) also when a wait on you wins the reason (#1877)", () => {
  const issues = new Map([[1, li("Working")], [2, li("Working")], [3, li("Working")]]);
  const crates = [ic(1, { station: "review", waitsOnYou: true }), ic(2, { station: "review" }), ic(3, { station: "review", waitsOnYou: true })];
  const out = liveLine(line(crates), snap({ queued: [{ role: "reviewer", issue: 1, reasons: [] }, { role: "reviewer", issue: 2, reasons: [] }] }), null, NOW, issues);
  assert.deepEqual([1, 2, 3].map((n) => [idleOf(out, n)?.status, idleOf(out, n)?.queued]), [["Queued", true], ["Queued", true], ["Waits on you", false]]);
  assert.equal(idleOf(out, 1)?.reason, "Waits on you");
  // Both queued lanes sort before the lane that only waits on you.
  assert.deepEqual(laneGroups(out.crates, issues).progress.map((c) => c.issue), [1, 2, 3]);
});

test("liveLine: a tracker, and a crate whose merge runs now, get no head word (#1877)", () => {
  const issues = new Map([[1, li("Blocked", { tracker: true })], [2, li("Working")], [3, li("Working")]]);
  const out = liveLine(line([ic(1), ic(2, { station: "merge", prs: [30] }), ic(3, { station: "merge", prs: [31] })]), snap({
    inbox: queue(entry({ pr: 30, stage: "merging", position: 1 }), entry({ pr: 31, stage: "next", position: 2 })),
  }), null, NOW, issues);
  assert.deepEqual([1, 2, 3].map((n) => idleOf(out, n)?.status), [undefined, undefined, "Queued"]);
});

test("liveLine: a crate with an agent, or a shipped one, gets no idle state", () => {
  const out = liveLine(line([ic(1, { agents: [{ id: "a" }] }), ic(2, { station: "shipped" })]), snap({ runtime: [{ id: "h", kind: "hold", at: at(-5), by: "m", issue: 1 }] }), null, NOW);
  assert.equal(idleOf(out, 1), undefined);
  assert.equal(idleOf(out, 2), undefined);
});

test("liveLine: queued and held work with no run yet becomes a crate, once per issue", () => {
  const out = liveLine(line([ic(1)]), snap({
    queued: [{ role: "planner", issue: 10, pr: null, at: at(-3), reasons: ["quota: claude unavailable"] }, { role: "verifier", issue: 11, pr: 50, reasons: [] }, { role: "planner", issue: 1, reasons: [] }, { role: "planner", issue: null, reasons: [] }],
    runtime: [{ id: "h", kind: "hold", at: at(-8), by: "m", issue: 12, title: "Held work" }, { id: "h2", kind: "hold", at: at(-8), by: "m", issue: 10 }, { id: "h3", kind: "hold", at: at(-8), by: "m", pr: 9 }],
    runs: [{ run: "r", role: "planner", state: "done", attempt: 1, ref: { issue: 10 }, title: "From a run" }],
  }), null, NOW);
  assert.deepEqual(out.crates.map((c) => c.issue), [1, 10, 11, 12]);
  const by = (n: number) => out.crates.find((c) => c.issue === n)!;
  assert.deepEqual([by(10).station, by(10).title, by(10).since, by(10).prs], ["plan", "From a run", Date.parse(at(-3)), []]);
  assert.deepEqual([by(11).station, by(11).prs, by(11).since], ["verify", [50], NOW]);
  assert.deepEqual([by(12).station, by(12).title, by(12).idle?.reason], ["plan", "Held work", "Held"]);
  // A hold on an issue wins over its queued job's refusal.
  assert.equal(by(10).idle?.reason, "Held");
  assert.equal(out.crates.filter((c) => c.issue === 1).length, 1);
});

test("liveLine: before the status feed speaks, the history's crates stay as they are", () => {
  const data = line([ic(1)]);
  assert.equal(liveLine(data, snap({ status: null, queued: [{ role: "planner", issue: 9, reasons: [] }] }), null, NOW), data);
});

// The live merge queue on the crates (`Crate.queue`): joined by `prs`, outside entries skipped, no queue data leaves the crate alone.
const queueOf = (data: LineData, issue: number) => data.crates.find((c) => c.issue === issue)?.queue;

test("liveLine: a crate whose PR is in the merge queue gets its place, whether the entry merges or waits (#1859)", () => {
  const out = liveLine(line([ic(1, { station: "merge", prs: [30] }), ic(2, { station: "merge", prs: [31] }), ic(3, { station: "merge", prs: [32] }), ic(4, { prs: [33] })]), snap({
    inbox: queue(entry({ pr: 32, stage: "next", position: 3 }), entry({ pr: 30, stage: "merging", position: 1 }), entry({ pr: 31, stage: "next", position: 2 })),
  }), null, NOW);
  // The queue is read in position order: PR 30 is first and merges now; PR 31 is next but does not merge yet; PR 32 waits.
  assert.deepEqual(queueOf(out, 1), { position: 1, first: true, merging: true });
  assert.deepEqual(queueOf(out, 2), { position: 2, first: false, merging: false });
  assert.deepEqual(queueOf(out, 3), { position: 3, first: false, merging: false });
  assert.equal(queueOf(out, 4), undefined);
});

test("liveLine: the first crate of the queue that has not started merging still gets the first place; syncing counts as merging (#1859)", () => {
  const out = liveLine(line([ic(1, { station: "merge", prs: [30] }), ic(2, { station: "merge", prs: [31] })]), snap({
    inbox: queue(entry({ pr: 30, stage: "next", position: 1 }), entry({ pr: 31, stage: "syncing", position: 2 })),
  }), null, NOW);
  assert.deepEqual(queueOf(out, 1), { position: 1, first: true, merging: false });
  assert.deepEqual(queueOf(out, 2), { position: 2, first: false, merging: true });
});

test("liveLine: an entry outside APM is skipped and never takes the first place of a crate (#1859)", () => {
  const out = liveLine(line([ic(1, { station: "merge", prs: [30] }), ic(2, { station: "merge", prs: [31] })]), snap({
    inbox: queue(entry({ pr: 99, outside: true, stage: "merging", position: 1 }), entry({ pr: 30, stage: "next", position: 2 }), entry({ pr: 31, stage: "next", position: 3 })),
  }), null, NOW);
  assert.deepEqual(queueOf(out, 1), { position: 2, first: true, merging: false });
  assert.equal(queueOf(out, 2)?.first, false);
  // A queue of outside entries only joins nothing.
  const foreign = liveLine(line([ic(1, { station: "merge", prs: [30] })]), snap({ inbox: queue(entry({ pr: 99, outside: true, position: 1 })) }), null, NOW);
  assert.equal(queueOf(foreign, 1), undefined);
});

test("liveLine: no inbox, no queue or an empty queue leaves the crates without a queue place; a PR of the crate may be any of its PRs (#1859)", () => {
  const crates = () => line([ic(1, { station: "merge", prs: [30, 31] })]);
  assert.equal(queueOf(liveLine(crates(), snap({ inbox: null }), null, NOW), 1), undefined);
  assert.equal(queueOf(liveLine(crates(), snap({ inbox: inbox() }), null, NOW), 1), undefined);
  assert.equal(queueOf(liveLine(crates(), snap({ inbox: queue() }), null, NOW), 1), undefined);
  assert.deepEqual(queueOf(liveLine(crates(), snap({ inbox: queue(entry({ pr: 31, stage: "next", position: 1 })) }), null, NOW), 1), { position: 1, first: true, merging: false });
  // An entry with no position has a null place.
  assert.equal(queueOf(liveLine(crates(), snap({ inbox: queue(entry({ pr: 30, stage: "next" })) }), null, NOW), 1)?.position, null);
});

test("liveLine: the fixture of two approved crates at Merge, one merging and one queued (#1859)", () => {
  const approved = { state: "Supervisor approved", actor: "supervisor", by: null };
  const out = liveLine(line([ic(1, { station: "merge", prs: [30], approval: approved }), ic(2, { station: "merge", prs: [31], approval: approved })]), snap({
    inbox: queue(entry({ pr: 30, stage: "merging", position: 1 }), entry({ pr: 31, stage: "next", position: 2 })),
  }), null, NOW);
  assert.deepEqual([queueOf(out, 1)?.merging, queueOf(out, 2)?.merging, queueOf(out, 1)?.first, queueOf(out, 2)?.first], [true, false, true, false]);
});

test("liveLine: a held entry in the queue is queued but never the first crate (#1859)", () => {
  const out = liveLine(line([ic(1, { station: "merge", prs: [30] }), ic(2, { station: "merge", prs: [31] })]), snap({
    inbox: queue(entry({ pr: 30, stage: "held", position: 1 }), entry({ pr: 31, stage: "next", position: 2 })),
  }), null, NOW);
  assert.deepEqual([queueOf(out, 1)?.first, queueOf(out, 2)?.first], [false, true]);
});

test("liveLine: an old record that lists a hold stage in prs gives its crate no queue place and no first place (#1859)", () => {
  for (const stage of ["awaiting-approval", "stale-approval", "waiting", "refused", "unknown"]) {
    const out = liveLine(line([ic(1, { station: "approval", prs: [30] }), ic(2, { station: "merge", prs: [31] })]), snap({
      inbox: queue(entry({ pr: 30, stage, position: 1 }), entry({ pr: 31, stage: "next", position: 2 })),
    }), null, NOW);
    assert.equal(queueOf(out, 1), undefined, stage);
    // The crate at Merge takes the first place that the held-back PR did not take.
    assert.deepEqual(queueOf(out, 2), { position: 2, first: true, merging: false }, stage);
  }
});

// A crate as the history builds it: `planOnly` marks one whose every run was a planner's (shared/line-history.mjs lineAt).
const crate = (issue: number, over: object = {}) => ({ issue, title: `Issue ${issue}`, prs: [], station: "implement", agents: [], since: NOW, trail: [], ...over }) as never as LineData["crates"][number];
const lineOf = (...crates: LineData["crates"]) => ({ crates, stations: [], engine: { word: "History", tone: "muted", facts: [], running: false }, shipped: 0, shipItems: [], repo: [], supervisor: null }) as LineData;
const issuesOf = (line: LineData) => line.crates.map((c) => c.issue);
const robot = { id: "a1", name: "planner #1", role: "planner", provider: "claude", model: null, status: "running", since: null, open: null } as never;

test("liveLine: a plan-only crate with no agent, queue entry or hold is left out, before and after the status feed speaks (AC-2)", () => {
  const data = lineOf(crate(1, { planOnly: true }), crate(2));
  for (const s of [snap(), snap({ status: null })]) assert.deepEqual(issuesOf(liveLine(data, s, null, NOW)), [2]);
  // Nothing to leave out: the data comes back as it is while the status feed is silent.
  const plain = lineOf(crate(2));
  assert.equal(liveLine(plain, snap({ status: null }), null, NOW), plain);
  // Replay reads the history, not this function: the crate is still in `data`.
  assert.deepEqual(issuesOf(data), [1, 2]);
});

test("liveLine: a plan-only crate shows while a planner runs, once a job is queued, or under a hold or deferral (AC-1, AC-3)", () => {
  assert.deepEqual(issuesOf(liveLine(lineOf(crate(1, { planOnly: true, station: "plan", agents: [robot] })), snap(), null, NOW)), [1]);
  const idle = crate(2, { planOnly: true, prs: [40] });
  assert.deepEqual(issuesOf(liveLine(lineOf(idle), snap({ queued: [job("implementer", { issue: 2 })] }), null, NOW)), [2]);
  assert.deepEqual(issuesOf(liveLine(lineOf(idle), snap({ queued: [job("implementer", { issue: 2 })], status: null }), null, NOW)), [2]);
  const hold = (over: object) => ({ id: "h", kind: "hold", at: at(-5), by: "m", ...over });
  assert.deepEqual(issuesOf(liveLine(lineOf(idle), snap({ runtime: [hold({ issue: 2 })] }), null, NOW)), [2]);
  assert.deepEqual(issuesOf(liveLine(lineOf(idle), snap({ runtime: [hold({ pr: 40, kind: "defer" })] }), null, NOW)), [2]);
  // An expired hold, or a job of another issue, does not bring it back (the job's own issue gets a crate, as before).
  assert.deepEqual(issuesOf(liveLine(lineOf(idle), snap({ runtime: [hold({ issue: 2, expired: true })], queued: [job("implementer", { issue: 9 })] }), null, NOW)), [9]);
  // A planner that asked the maintainer (an open decision or permission of the issue) keeps its lane, with the reason shown.
  const asked = liveLine(lineOf(idle), snap({ inbox: inbox({ decisions: [{ id: "d", kind: "ask", ref: { issue: 2 } }] }) }), null, NOW);
  assert.deepEqual(issuesOf(asked), [2]);
  assert.equal(asked.crates[0].idle?.reason, "Waits on you");
  assert.deepEqual(issuesOf(liveLine(lineOf(idle), snap({ inbox: inbox({ permissions: [{ run: "r", request: "q", role: "planner", ref: { issue: 2 } }] }) }), null, NOW)), [2]);
  assert.deepEqual(issuesOf(liveLine(lineOf(idle), snap({ inbox: inbox({ decisions: [{ id: "d", kind: "ask", ref: { issue: 9 } }] }) }), null, NOW)), []);
  // A crate with an implementer run (no `planOnly`) stays.
  assert.deepEqual(issuesOf(liveLine(lineOf(crate(3)), snap(), null, NOW)), [3]);
  // A crate that shipped stays whatever its runs were.
  assert.deepEqual(issuesOf(liveLine(lineOf(crate(4, { planOnly: true, station: "shipped" })), snap(), null, NOW)), [4]);
});

test("liveLine: waitsOnYou and paused-plate checks do not compare translated strings (#1968)", () => {
  const fakeT = Object.assign((key: string) => `[alt:${key}]`, { message: (_msg: unknown, fallback: string) => fallback });
  const issues = new Map([[1, li("Working")], [2, li("Working")]]);
  const crates = [ic(1, { station: "review" }), ic(2, { station: "plan" })];
  const out = liveLineRaw(
    line(crates),
    snap({
      status: status({ pauses: [pause({ role: "planner" })] }),
      inbox: inbox({ decisions: [{ id: "d", kind: "ask", ref: { issue: 1 } }] }),
    }),
    fakeT,
    { live: null, now: NOW, issues },
  );
  assert.equal(idleOf(out, 1)?.reason, "[alt:agents.idle.waitsOnYou]");
  assert.equal(idleOf(out, 1)?.status, "[alt:agents.lane.waitsOnYou]");
  assert.equal(idleOf(out, 1)?.waitsOnYou, true);
  assert.equal(idleOf(out, 2)?.reason, "[alt:agents.plate.paused]");
  assert.equal(idleOf(out, 2)?.status, "[alt:agents.lane.queued]");
  assert.equal(idleOf(out, 2)?.queued, true);
});

test("booth: the chips and the header line show the board zone", () => {
  const until = new Date(NOW + 12 * 3600_000).toISOString(); // Sat 02:05 in UTC, Sat 11:05 in Tokyo
  const paused = status({ pauses: [pause({ hard: true, until })] });
  const subtitle = (zone: string) => booth(paused, [], null, NOW, zone).subtitle;
  assert.equal(subtitle("Asia/Tokyo"), "Maintainer paused · Resumes Sat 11:05");
  assert.equal(subtitle("UTC"), "Maintainer paused · Resumes Sat 02:05");
  assert.match(booth(paused, [], null, NOW, "Asia/Tokyo").facts[0] ?? "", /until Sat 11:05$/);
});
