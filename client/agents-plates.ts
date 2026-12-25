// The Agents tab's station plates and control booth on the live line (docs/design.md section 10.4), from the engine feeds
// the board already keeps open (status, inbox, runs, runtime): what the engine does now, not what the run history can
// rebuild for a past time. Pure: no React and no RPC, so the tests cover each word.
//
// A plate's word is the first rule that matches, in this order:
//   1. Paused        an engine-wide or role pause (a runtime pause that is not a provider pause, not a quota pause, not expired;
//                    a `no new work` pause shows at Plan only)
//   2. Permission ask a run of the role waits on a permission request
//   3. Awaiting approval (approval) a PR in the queue or in `holds` needs the maintainer, or waits for its approval
//   4. Backing off Nm the engine's GitHub rate-limit back-off (`health.rateLimitBackoff.until`) is ahead; (merge) an entry in stage `backing-off`
//   5. Quota wait    a run of the role is suspended for quota, or a queued job of the role was refused for quota
//   6. Running       a run of the role starts, runs or waits; (merge) an entry merges or syncs
//   7. Next: PR n    (merge) the entry in stage `next`, or the first in the queue when it is not held
//   8. Admitted      queued jobs of the role that admission has not refused, with a free slot
//   9. Queued        queued jobs of the role that admission refused, or with no free slot
//  10. Idle
import { providerOf } from "../shared/agents.ts";
import { STATIONS, type Crate, type EngineHead, type LineData, type Station, type StationState, type Supervisor, type Tone } from "../shared/agents-line.ts";
import { hasIssueEngineWait, type RepoEngineSnapshot } from "../shared/cards.ts";
import { laneState, type LaneIssue } from "./agents-line.ts";
import { engineChips } from "../shared/engine-chips.ts";
import { ENGINE, MERGE_STAGES, ago, engineHeader, isQuotaPause, panelSupervisorMode, type EngineStatus, type MergeEntry, type RunRow, type RuntimeEntry } from "../shared/panel.ts";

const ROLE: Record<Exclude<Station, "merge" | "approval">, string> = { plan: "planner", implement: "implementer", review: "reviewer", verify: "verifier" };
const LIVE_RUN = new Set(["starting", "running", "waiting"]);
const MINUTE = 60_000;

const roleOf = (s: Station) => (s === "merge" || s === "approval" ? null : ROLE[s]);
const future = (iso: string | null | undefined, now: number) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) && t > now ? t : null;
};
const minutes = (t: number, now: number) => Math.max(1, Math.ceil((t - now) / MINUTE));

// The merge entries of the queue, in its order (the engine writes `prs` in order; `position` is the FIFO place).
const mergeEntries = (snap: RepoEngineSnapshot): MergeEntry[] => {
  const q = snap.inbox?.mergeQueue;
  return q ? [...q.prs].sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity)) : [];
};
// A PR outside the queue that waits on the maintainer: the engine writes it to `holds` (merge-queue.mjs), with `needsYou`
// for the holds the maintainer answers, and the approval waits (awaiting-approval, stale-approval) without it.
const WAITS_ON_YOU = new Set(["awaiting-approval", "stale-approval"]);
const needsYou = (snap: RepoEngineSnapshot) =>
  mergeEntries(snap).some((e) => e.needsYou) || (snap.inbox?.mergeQueue?.holds ?? []).some((e) => e.needsYou || WAITS_ON_YOU.has(e.stage));
// A quota refusal on a queued job (admit.mjs): `quota: <p> unavailable (...)`, `paused: <p> (quota: ...)`, `no <role> provider available (... quota ...)`.
const quotaRefused = (reasons: readonly string[]) => reasons.some((r) => /quota/i.test(r));

// `no new work` pauses only new starts, so only the planner station (every plan is new work) shows it; the other roles and
// the merge queue keep going (admit.mjs isNewWork; merge-queue.mjs holds on `paused.all` only). Hard and drain pauses stop all.
function pausedFor(status: EngineStatus, role: string | null, now: number): boolean {
  return status.pauses.some((e) => e.kind === "pause" && !e.expired && !e.provider && !isQuotaPause(e) && (!e.role || e.role === role)
    && (!e.noNew || role === "planner") && (typeof e.until !== "string" || Date.parse(e.until) > now));
}

function plate(station: Station, snap: RepoEngineSnapshot, status: EngineStatus, now: number): StationState {
  const role = roleOf(station);
  const cap = role ? status.panel?.capacity.find((c) => c.role === role) : null;
  const slots = cap ? `${cap.active} of ${cap.max}` : null;
  const out = (word: string, tone: Tone): StationState => ({ station, word, tone, slots });
  // The GitHub rate-limit back-off: the engine starts nothing until it ends (tick.mjs), the one back-off the panel reports.
  const engineBack = future(status.panel?.health?.rateLimitBackoff?.until, now);
  if (pausedFor(status, role, now)) return out("Paused", "warn");

  if (station === "approval") {
    // Approval has its own live plate: no run role maps to it and it leaves
    // no stamp. An item that waits on the maintainer shows here, not at Merge.
    if (needsYou(snap)) return out("Awaiting approval", "warn");
    if (engineBack) return out(`Backing off ${minutes(engineBack, now)}m`, "warn");
    return out("Idle", "muted");
  }

  if (station === "merge") {
    const entries = mergeEntries(snap);
    const back = engineBack ?? entries.map((e) => (e.stage === "backing-off" ? future(e.until, now) : null)).find((t) => t !== null);
    if (back) return out(`Backing off ${minutes(back, now)}m`, "warn");
    if (entries.some((e) => e.stage === "merging" || e.stage === "syncing")) return out("Running", "ok");
    // A held entry is queued but not merged (a runtime hold, a label blocker): never "next".
    const next = entries.find((e) => e.stage === "next") ?? entries.find((e) => e.position === 1 && e.stage !== "held");
    if (next) return out(`Next: PR ${next.pr}`, "ok");
    return out(entries.length ? "Queued" : "Idle", "muted");
  }

  const runs: RunRow[] = (snap.runs ?? []).filter((r) => r.role === role);
  const asks = (snap.inbox?.permissions ?? []).filter((a) => a.role === role);
  if (asks.length) return out("Permission ask", "warn");
  if (engineBack) return out(`Backing off ${minutes(engineBack, now)}m`, "warn");
  const queued = (snap.queued ?? []).filter((j) => j.role === role);
  if (runs.some((r) => r.state === "suspended") || queued.some((j) => quotaRefused(j.reasons))) return out("Quota wait", "warn");
  if (runs.some((r) => LIVE_RUN.has(r.state))) return out("Running", "ok");
  // The panel lists no capacity row for a role without runs (the planner), but admission still gives it a slot.
  if (queued.length) return (!cap || cap.active < cap.max) && queued.some((j) => !j.reasons.length) ? out("Admitted", "ok") : out("Queued", "muted");
  return out("Idle", "muted");
}

// One plate per station.
export function plates(snap: RepoEngineSnapshot, now: number): StationState[] {
  const status = snap.status;
  if (!status) return STATIONS.map((station) => ({ station, word: "Idle", tone: "muted", slots: null }));
  return STATIONS.map((s) => plate(s, snap, status, now));
}

const TONE: Record<(typeof ENGINE)[keyof typeof ENGINE]["color"], Tone> = { statusSuccess: "ok", statusWarning: "warn", statusDanger: "danger", foregroundMuted: "muted" };
// The states in which the engine still starts or finishes work: the belts keep running.
const MOVING = new Set(["running", "no-new", "draining", "supervisor-missing"]);

const holds = (runtime: readonly RuntimeEntry[] | null) => (runtime ?? []).filter((e) => e.kind === "hold" && !e.expired).length;

// The booth: the Engine panel header's word and tone, then the facts. `live`: the webhook listener covers the repository
// (null: not read, the fact is left out).
export function booth(status: EngineStatus, runtime: readonly RuntimeEntry[] | null, live: boolean | null, now: number): EngineHead {
  const head = engineHeader(status, now);
  const facts: string[] = [];
  // A quota line already names the provider, its usage and the resume time, as the Engine panel header does.
  const chips = engineChips(status, runtime, live, now);
  if (head.state !== "running") facts.push(head.line);
  // A running engine's line is not a fact here, but its warning chips (a slow tick, runs that need attention) are.
  else facts.push(...chips.filter((x) => x.key === "slow" || x.key === "attention").map((x) => x.label));
  const tick = status.panel?.health?.lastTick;
  if (tick) facts.push(`tick ${ago(tick, now)}`);
  const n = holds(runtime);
  if (n) facts.push(`${n} ${n === 1 ? "hold" : "holds"}`);
  if (live !== null) facts.push(`live updates ${live ? "on" : "off"}`);
  // The booth draws the chips; `facts` stays its accessible label.
  return { word: ENGINE[head.state].word, tone: TONE[ENGINE[head.state].color], facts, chips, running: MOVING.has(head.state) };
}

// The history's line with the plates and the booth of the engine now. Before the status feed's first event the history's
// words stay, so a slow feed never blanks the plates.
export function liveLine(data: LineData, snap: RepoEngineSnapshot, live: boolean | null, now: number, issues?: ReadonlyMap<number, LaneIssue>): LineData {
  const crates = withoutPlanOnly(data.crates, snap);
  if (!snap.status) return crates.length === data.crates.length ? data : { ...data, crates };
  const stations = plates(snap, now);
  return { ...data, crates: idleCrates(queuedCrates(crates, snap), snap, stations, now, issues), stations, engine: booth(snap.status, snap.runtime, live, now), supervisor: supervisorNow(snap.status, data.supervisor) };
}

/* ---------- Plan-only crates ---------- */

// A crate whose runs were all a planner's, with no agent now, is not dispatched work: the live line leaves it out until
// an implementer is queued or starts (then its run makes the crate no longer plan-only, or a queued job names it), or the
// engine holds or defers it, or an open decision or permission of the issue waits on the maintainer (`idleCrates` then
// shows why it does not start). The check runs before the status feed speaks too, so a crate never shows for a moment
// and then goes. The history (Replay) keeps every crate.
function withoutPlanOnly(crates: readonly Crate[], snap: RepoEngineSnapshot): Crate[] {
  const queued = new Set((snap.queued ?? []).flatMap((j) => (j.issue != null ? [j.issue] : [])));
  const held = (snap.runtime ?? []).filter((e) => (e.kind === "hold" || e.kind === "defer") && !e.expired);
  const dispatched = (c: Crate) => queued.has(c.issue) || held.some((e) => e.issue === c.issue || (e.pr != null && c.prs.includes(e.pr))) || hasIssueEngineWait(snap.inbox, c.issue);
  const out = crates.filter((c) => !(c.planOnly && !c.agents.length && c.station !== "shipped" && !dispatched(c)));
  return out.length === crates.length ? (crates as Crate[]) : out;
}

/* ---------- The merge queue on the crates ---------- */

// Each crate joined by its `prs` with the live merge queue (`Crate.queue`): its place, whether it is the first of the queue, and
// whether its entry merges or syncs now (the stages that make the Merge plate read Running). Entries outside APM are skipped,
// so a foreign PR never takes the first place of a crate. Only the merge stages count: an old record may list the hold stages
// (awaiting-approval, waiting, refused, stale-approval, unknown) in `prs`, and a crate still before Merge must not get a queue place.
// With no inbox or an empty queue the crates stay as they are, and
// the lane falls back to `Crate.merge`.
function queuedCrates(crates: readonly Crate[], snap: RepoEngineSnapshot): Crate[] {
  const entries = mergeEntries(snap).filter((e) => !e.outside && (MERGE_STAGES as readonly string[]).includes(e.stage));
  if (!entries.length) return [...crates];
  // A held entry is queued but not next (the Merge plate never reads it as `Next`), so it never takes the first place.
  const first = entries.find((e) => e.stage !== "held");
  return crates.map((c) => {
    const e = entries.find((x) => c.prs.includes(x.pr));
    return e ? { ...c, queue: { position: e.position ?? null, first: e === first, merging: e.stage === "merging" || e.stage === "syncing" } } : c;
  });
}

/* ---------- Lanes with no agent ---------- */

// The station a queued job of a role starts at; a job with an unknown role starts at Plan.
const STATION_OF: Record<string, Station> = { planner: "plan", implementer: "implement", reviewer: "review", verifier: "verify" };
// The plate words that name a pause of the engine for a station: they are also the reason a crate there does not start.
const PLATE_PAUSE = /^(Paused|Quota wait|Backing off)/;

// The crates of the live line, with the work the history cannot know: an issue that waits in the queue or under a hold
// before its first run has no crate yet, so one is added (Plan station, no stamps). Each crate with no agent that has not
// shipped gets `idle`: the dispatch state and the reason, the first that matches of
//   1. a runtime hold, pause, closing or deferral on the issue
//      (a hold on a PR of the crate counts as a hold on the issue)
//   2. the refusal of admission on its queued job
//   3. a pause, quota wait or back-off of the engine at its station (the plate's word)
//   4. a wait on the maintainer (the crate's `waitsOnYou`, or an open decision or permission of the issue in the inbox)
//   5. a queued job with no refusal yet: admitted, it starts at the next tick
//   6. no reason
// The head word (`status`) is the lane state's label (`laneState`): `Waiting for dispatch` for a planned lane, else `Queued`
// (reasons 1 to 3 and 5), `Blocked`, `Waits on you` or `Idle`. A crate with an agent is left as it is, and so is a crate whose
// merge runs now (no head word: the robot shows the state), and a crate with no lane (a tracker).
export function idleCrates(crates: readonly Crate[], snap: RepoEngineSnapshot, stations: readonly StationState[], now: number, issues?: ReadonlyMap<number, LaneIssue>): Crate[] {
  // A hold names an issue or a PR; a crate matches either one of its PRs. Only a hold on an issue can start a crate.
  const entries = (snap.runtime ?? []).filter((e) => (e.kind === "hold" || e.kind === "defer") && !e.expired && (e.issue != null || e.pr != null));
  const jobs = (snap.queued ?? []).filter((j) => j.issue != null);
  const seen = new Set(crates.map((c) => c.issue));
  const titles = new Map<number, string>();
  for (const r of snap.runs ?? []) if (r.ref?.issue != null && r.title) titles.set(r.ref.issue, r.title);
  for (const e of entries) if (e.issue != null && e.title) titles.set(e.issue, e.title);
  const added: Crate[] = [];
  const add = (issue: number, station: Station, since: number, prs: number[]) => {
    if (seen.has(issue)) return;
    seen.add(issue);
    added.push({ issue, title: titles.get(issue) ?? "", prs, station, agents: [], since, trail: [] });
  };
  for (const j of jobs) add(j.issue!, STATION_OF[j.role ?? ""] ?? "plan", Date.parse(j.at ?? "") || now, j.pr != null ? [j.pr] : []);
  for (const e of entries) if (e.issue != null) add(e.issue, "plan", Date.parse(e.at) || now, []);
  return [...crates, ...added].map((c) => {
    if (c.agents.length || c.station === "shipped") return c;
    const entry = entries.find((e) => e.issue === c.issue) ?? entries.find((e) => e.pr != null && c.prs.includes(e.pr));
    const job = jobs.find((j) => j.issue === c.issue);
    const plate = stations.find((s) => s.station === c.station);
    let reason: string | null = null;
    let tone: Tone = "warn";
    if (entry) reason = entry.kind === "defer" ? `Deferred${entry.reason ? `: ${entry.reason}` : ""}` : entry.closing ? "Closing" : entry.paused ? `Paused${entry.reason ? `: ${entry.reason}` : ""}` : `Held${entry.reason ? `: ${entry.reason}` : ""}`;
    else if (job?.reasons.length) reason = job.reasons[0];
    else if (plate && PLATE_PAUSE.test(plate.word)) reason = plate.word;
    else if (c.waitsOnYou || hasIssueEngineWait(snap.inbox, c.issue)) reason = "Waits on you";
    else if (job) { reason = "Admitted, starts at the next tick"; tone = "ok"; }
    else tone = "muted";
    return withHead(c, { reason, tone, queued: waitsForResource(entry, job, plate) }, issues?.get(c.issue));
  });
}

// A hold, pause or deferral on the crate, a queued job or a pause of the plate at its station: the second tier of the lane order.
const waitsForResource = (entry: unknown, job: unknown, plate: StationState | undefined): boolean => !!entry || !!job || (!!plate && PLATE_PAUSE.test(plate.word));

// The crate with its `idle`: the head word is the label of its lane state, and a lane with no word (a tracker, a merge that
// runs now) gets no `idle`. `queued` is a fact, not the shown reason: a hold, pause or deferral, a queued job (admitted or
// refused) or a pause of the plate is a wait for a resource (tier 2), also when a wait on the maintainer wins the reason.
function withHead(c: Crate, idle0: { reason: string | null; tone: Tone; queued: boolean }, issue: LaneIssue | undefined): Crate {
  const idle = { status: "", ...idle0 };
  const label = laneState({ ...c, idle }, issue).label;
  return label ? { ...c, idle: { ...idle, status: label } } : c;
}

// The supervisor of the status feed: none without an agent id. It waits (`attention`) for the maintainer's authorization or
// an answer, and is `idle` when it is not online or its mode is idle. A panel that is not there yet keeps the history's
// supervisor; a panel with no provider (a claiming session) keeps the history's provider for the same agent.
function supervisorNow(status: EngineStatus, before: Supervisor | null): Supervisor | null {
  if (!status.panel) return before;
  const sup = status.panel.supervisor;
  if (!sup?.agentId) return null;
  const mode = panelSupervisorMode(status.panel);
  const provider = sup.provider ? providerOf(sup.provider) : before?.agentId === sup.agentId ? before.provider : "other";
  return {
    agentId: sup.agentId, provider, mode, since: sup.since,
    status: sup.needsAuthorization || sup.waiting ? "attention" : sup.online && mode !== "idle" ? "running" : "idle",
  };
}
