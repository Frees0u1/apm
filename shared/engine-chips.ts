// The engine's facts as chips (docs/design.md 9.3 Engine panel, 10.4 booth), from the status the header reads. Pure: no React
// and no RPC. `engineHeader().line` (panel.ts) stays the accessible text of the same facts.
import type { EngineHead } from "./agents-line.ts";
import { ENGLISH } from "./i18n/render.mjs";
import { ago, clock, engineHeader, quotaOut, quotaText, untilText, type EngineState, type EngineStatus, type RuntimeEntry } from "./panel.ts";

// One engine fact as a short label. `tone`: `warn` needs action, `danger` is an error, `ok` is good, `muted` is background.
// The state word is the pill (`ENGINE`), so no chip repeats it, and the supervisor mode is the mode switch's, not a chip.
export type EngineChipTone = "ok" | "warn" | "danger" | "muted";
export type EngineChip = { key: string; label: string; icon?: string; tone: EngineChipTone };

const chip = (key: string, label: string, tone: EngineChipTone, icon?: string): EngineChip => ({ key, label, tone, ...(icon ? { icon } : null) });
const runs = (n: number) => `${n} ${n === 1 ? "run" : "runs"}`;

// The facts of `engineHeader`'s line as chips, plus the holds, the live-updates state and the last tick. `runtime`: the
// runtime entries (null: not read, no holds chip). `live`: the webhook listener covers the repository (null: not read, no
// chip; on is the normal case and shows nothing).
export function engineChips(s: EngineStatus, runtime: readonly RuntimeEntry[] | null, live: boolean | null, now: number, timeZone?: string): EngineChip[] {
  const { state } = engineHeader(s, now);
  if (state === "unset") return [];
  if (state === "error") return errorChips(s, now, timeZone);
  const lastTick = s.panel?.health?.lastTick;
  const holds = (runtime ?? []).filter((e) => e.kind === "hold" && !e.expired).length;
  // The fseventsd memory (host-load.mjs hostFseventsd): a signal beside the state, so it shows during a pause too.
  const fsevents = s.panel?.hostFseventsd;
  return [
    ...stateChips(state, s, now, timeZone),
    ...(fsevents ? [chip("fseventsd", `fseventsd ${(fsevents.rssMB / 1024).toFixed(1)} GB: run sudo killall fseventsd`, "warn", "Gauge")] : []),
    ...(holds ? [chip("holds", `${holds} ${holds === 1 ? "hold" : "holds"}`, "warn", "CirclePause")] : []),
    ...(live === false ? [chip("live", "Live updates off", "warn", "WifiOff")] : []),
    ...(lastTick ? [chip("tick", `Tick ${ago(lastTick, now)}`, "muted")] : []),
  ];
}

// What the booth draws: the live line's chips, else (replay, or a state with no chip) its string facts as muted chips.
export function boothChips(head: Pick<EngineHead, "facts" | "chips"> | null): EngineChip[] {
  if (head?.chips?.length) return head.chips;
  return (head?.facts ?? []).map((label, i) => chip(`fact:${i}`, label, "muted"));
}

function errorChips(s: EngineStatus, now: number, timeZone?: string): EngineChip[] {
  const lastTick = s.panel?.health?.lastTick;
  const failed = s.host?.error || s.panel?.health?.error || s.error;
  // A stale panel with no failure and no tick has nothing else to say, so it names the missed ticks.
  const stale = lastTick ? `Stale since ${clock(lastTick, now, ENGLISH, timeZone)}` : "No tick for three intervals";
  return [
    ...(failed ? [chip("error", `Tick failed: ${failed}`, "danger", "AlertCircle")] : []),
    ...(lastTick || !failed ? [chip("stale", stale, "warn", "Clock")] : []),
  ];
}

// The chips that belong to the state itself (its reason, its end, the providers behind it).
function stateChips(state: EngineState, s: EngineStatus, now: number, timeZone?: string): EngineChip[] {
  const all = s.pauses.find((e) => !e.provider && !e.expired);
  if (all && (state === "no-new" || state === "draining" || state === "paused" || state === "stopped")) return pauseChips(state, s, all, now, timeZone);
  if (state === "paused") return providerPauseChips(s, now, timeZone);
  if (state === "quota") return quotaChips(s, now, timeZone);
  if (state === "supervisor-missing") return [chip("supervisor", supervisorMissingDetail(s), "warn", "UserX")];
  const slow = s.panel?.alerts?.find((a) => a.kind === "slow-tick")?.text;
  const attention = s.panel?.attention ?? 0;
  // The host start budget (workflow/lib/engine/host-load.mjs): little CPU headroom, so new work starts slowly.
  const throttle = s.panel?.hostThrottle;
  return [
    ...(throttle ? [chip("host", `CPU ${throttle.cpuPercent}%: slow starts`, "warn", "Gauge")] : []),
    ...(slow ? [chip("slow", slow, "warn", "Clock")] : []),
    ...(attention > 0 ? [chip("attention", `${attention} need attention`, "warn", "TriangleAlert")] : []),
  ];
}

// An engine-wide pause: who, since when, until when, why.
function pauseChips(state: EngineState, s: EngineStatus, all: EngineStatus["pauses"][number], now: number, timeZone?: string): EngineChip[] {
  const off = state === "paused" || state === "stopped";
  const stopped = all.stopped?.length ?? 0;
  return [
    ...(state === "no-new" ? [chip("mode", "Finishing in-flight", "warn", "CirclePause")] : []),
    ...(state === "draining" ? [chip("left", `${runs(s.counts.runs)} left`, "warn")] : []),
    ...(state === "no-new" && s.counts.runs > 0 ? [chip("active", `${runs(s.counts.runs)} active`, "muted")] : []),
    chip("by", all.by === "maintainer" ? "Maintainer" : `By ${all.by}`, "warn", "User"),
    ...(all.hard ? [chip("hard", "Hard off", "warn")] : []),
    ...(off ? [chip("since", `Since ${clock(all.at, now, ENGLISH, timeZone)}`, "muted")] : []),
    ...(typeof all.until === "string" ? [chip("until", `Until ${clock(all.until, now, ENGLISH, timeZone)}`, "warn", "Clock")] : []),
    ...(all.reason ? [chip("reason", all.reason, "muted")] : []),
    ...(stopped && state === "stopped" ? [chip("stopped", `${stopped} stopped ${stopped === 1 ? "run" : "runs"}`, "muted")] : []),
  ];
}

// Every allowed provider paused by someone: each provider with its end, then the first reason.
function providerPauseChips(s: EngineStatus, now: number, timeZone?: string): EngineChip[] {
  const paused = (s.panel?.providers ?? []).filter((x) => x.allowed && x.pause);
  const reason = paused[0]?.pause?.reason;
  return [...paused.map((x) => chip(`provider:${x.name}`, `${x.name} ${untilText(x.pause!.until, now, ENGLISH, timeZone)}`, "warn")), ...(reason ? [chip("reason", reason, "muted")] : [])];
}

// Every allowed provider out for quota: each provider's usage, then the earliest resume time.
function quotaChips(s: EngineStatus, now: number, timeZone?: string): EngineChip[] {
  const out = (s.panel?.providers ?? []).filter((x) => x.allowed && quotaOut(x));
  const resumes = out.map((x) => (x.pause && typeof x.pause.until === "string" ? x.pause.until : x.status?.resetsAt)).filter((t): t is string => !!t).sort()[0];
  return [...out.map((x) => chip(`quota:${x.name}`, quotaText(x), "warn", "Gauge")), ...(resumes ? [chip("resumes", `Resumes ${clock(resumes, now, ENGLISH, timeZone)}`, "warn", "Clock")] : [])];
}

// The detail of the missing-supervisor state, as `engineHeader` words it.
function supervisorMissingDetail(s: EngineStatus): string {
  const sup = s.panel?.supervisor;
  if (sup?.waiting === "quota") return sup.authorizePending ? "Authorized, waiting for quota" : "Waiting for quota";
  if (sup?.authorizePending) return "Starting, authorization pending";
  return s.openDecisions > 0 ? `${s.openDecisions} ${s.openDecisions === 1 ? "decision waits" : "decisions wait"}` : "Re-authorize to start";
}

// The balancer's reason for the supervisor provider (workflow/lib/engine/balancer.mjs): `claude: 62% headroom, load 1`.
// null for any other text, which the caller then shows as it is.
export function parseProviderReason(reason: string): { target: string; headroom: number; load: number } | null {
  const m = /^(.+): (\d+)% headroom, load (\d+)$/.exec(reason.trim());
  return m ? { target: m[1], headroom: Number(m[2]), load: Number(m[3]) } : null;
}
