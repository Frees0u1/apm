// The Agents tab's station plates and control booth on the live line (docs/design.md section 10.4), from the engine feeds
// the board already keeps open (status, inbox, runs, runtime): what the engine does now, not what the run history can
// rebuild for a past time. Pure: no React and no RPC, so the tests cover each word.
//
// A plate's word is the first rule that matches, in this order:
//   1. Paused        an engine-wide or role pause (a runtime pause that is not a provider pause, not a quota pause, not expired)
//   2. Permission ask a run of the role waits on a permission request
//   3. Needs approval (merge) an entry of the merge queue needs the maintainer
//   4. Backing off Nm the engine's GitHub rate-limit back-off (`health.rateLimitBackoff.until`) is ahead; (merge) an entry in stage `backing-off`
//   5. Quota wait    a run of the role is suspended for quota
//   6. Running       a run of the role starts, runs or waits; (merge) an entry merges or syncs
//   7. Next: PR n    (merge) the entry in stage `next`, or first in the queue
//   8. Admitted      queued jobs of the role that admission has not refused, with a free slot
//   9. Queued        queued jobs of the role that admission refused, or with no free slot
//  10. Idle
import { STATIONS, type EngineHead, type LineData, type Station, type StationState, type Tone } from "../shared/agents-line.ts";
import type { RepoEngineSnapshot } from "../shared/cards.ts";
import { ENGINE, ago, engineHeader, isQuotaPause, type EngineStatus, type MergeEntry, type RunRow, type RuntimeEntry } from "../shared/panel.ts";

const ROLE: Record<Exclude<Station, "merge">, string> = { plan: "planner", implement: "implementer", verify: "verifier", review: "reviewer" };
const LIVE_RUN = new Set(["starting", "running", "waiting"]);
const MINUTE = 60_000;

const roleOf = (s: Station) => (s === "merge" ? null : ROLE[s]);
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

function pausedFor(status: EngineStatus, role: string | null, now: number): boolean {
  return status.pauses.some((e) => e.kind === "pause" && !e.expired && !e.provider && !isQuotaPause(e) && (!e.role || e.role === role)
    && (typeof e.until !== "string" || Date.parse(e.until) > now));
}

function plate(station: Station, snap: RepoEngineSnapshot, status: EngineStatus, now: number): StationState {
  const role = roleOf(station);
  const cap = role ? status.panel?.capacity.find((c) => c.role === role) : null;
  const slots = cap ? `${cap.active} of ${cap.max}` : null;
  const out = (word: string, tone: Tone): StationState => ({ station, word, tone, slots });
  // The GitHub rate-limit back-off: the engine starts nothing until it ends (tick.mjs), the one back-off the panel reports.
  const engineBack = future(status.panel?.health?.rateLimitBackoff?.until, now);
  if (pausedFor(status, role, now)) return out("Paused", "warn");

  if (station === "merge") {
    const entries = mergeEntries(snap);
    if (entries.some((e) => e.needsYou)) return out("Needs approval", "warn");
    const back = engineBack ?? entries.map((e) => (e.stage === "backing-off" ? future(e.until, now) : null)).find((t) => t !== null);
    if (back) return out(`Backing off ${minutes(back, now)}m`, "warn");
    if (entries.some((e) => e.stage === "merging" || e.stage === "syncing")) return out("Running", "ok");
    const next = entries.find((e) => e.stage === "next") ?? entries.find((e) => e.position === 1);
    if (next) return out(`Next: PR ${next.pr}`, "ok");
    return out(entries.length ? "Queued" : "Idle", "muted");
  }

  const runs: RunRow[] = (snap.runs ?? []).filter((r) => r.role === role);
  const asks = (snap.inbox?.permissions ?? []).filter((a) => a.role === role);
  if (asks.length) return out("Permission ask", "warn");
  if (engineBack) return out(`Backing off ${minutes(engineBack, now)}m`, "warn");
  if (runs.some((r) => r.state === "suspended")) return out("Quota wait", "warn");
  if (runs.some((r) => LIVE_RUN.has(r.state))) return out("Running", "ok");
  const queued = (snap.queued ?? []).filter((j) => j.role === role);
  if (queued.length) return cap && cap.active < cap.max && queued.some((j) => !j.reasons.length) ? out("Admitted", "ok") : out("Queued", "muted");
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
  if (head.state !== "running") facts.push(head.line);
  const tick = status.panel?.health?.lastTick;
  if (tick) facts.push(`tick ${ago(tick, now)}`);
  const n = holds(runtime);
  if (n) facts.push(`${n} ${n === 1 ? "hold" : "holds"}`);
  if (live !== null) facts.push(`live updates ${live ? "on" : "off"}`);
  return { word: ENGINE[head.state].word, tone: TONE[ENGINE[head.state].color], facts, running: MOVING.has(head.state) };
}

// The history's line with the plates and the booth of the engine now. Before the status feed's first event the history's
// words stay, so a slow feed never blanks the plates.
export function liveLine(data: LineData, snap: RepoEngineSnapshot, live: boolean | null, now: number): LineData {
  if (!snap.status) return data;
  return { ...data, stations: plates(snap, now), engine: booth(snap.status, snap.runtime, live, now) };
}
