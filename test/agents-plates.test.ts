// The Agents tab's plates and booth (client/agents-plates.ts): each word, the precedence between conflicting signals,
// the slots, the booth's word, tone and facts, and the live line's fallback before the status feed speaks.
import test from "node:test";
import assert from "node:assert/strict";
import { booth, liveLine, plates } from "../client/agents-plates.ts";
import type { LineData } from "../shared/agents-line.ts";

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
  assert.deepEqual([noNew.word, noNew.tone, noNew.running], ["No new work", "warn", true]);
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
