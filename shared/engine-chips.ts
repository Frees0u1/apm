// The engine's facts as chips (docs/design.md 9.3 Engine panel, 10.4 booth), from the status the header reads. Pure: no React
// and no RPC. `engineHeader().line` (panel.ts) stays the accessible text of the same facts.
import type { EngineHead } from "./agents-line.ts";
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import { ago, clock, engineHeader, quotaOut, quotaText, untilText, type EngineState, type EngineStatus, type RuntimeEntry } from "./panel.ts";

// One engine fact as a short label. `tone`: `warn` needs action, `danger` is an error, `ok` is good, `muted` is background.
// The state word is the pill (`ENGINE`), so no chip repeats it, and the supervisor mode is the mode switch's, not a chip.
export type EngineChipTone = "ok" | "warn" | "danger" | "muted";
export type EngineChip = { key: string; label: string; icon?: string; tone: EngineChipTone };

const chip = (key: string, label: string, tone: EngineChipTone, icon?: string): EngineChip => ({ key, label, tone, ...(icon ? { icon } : null) });
// Each chip builds its English text first, then sends the message with the parts already rendered with the same `tr`.
const say = (tr: Translate, key: KitMessageKey, fallback: string, vars?: Values) => tr.message({ key, vars }, fallback);

// The clock and the translator the chip helpers share.
type Ctx = { now: number; timeZone?: string; tr: Translate };

// The facts of `engineHeader`'s line as chips, plus the holds, the live-updates state and the last tick. `runtime`: the
// runtime entries (null: not read, no holds chip). `live`: the webhook listener covers the repository (null: not read, no
// chip; on is the normal case and shows nothing). `tr` is the board translator; without one the chips read English.
// eslint-disable-next-line max-params -- the translator follows the time zone so every caller stays positional.
export function engineChips(s: EngineStatus, runtime: readonly RuntimeEntry[] | null, live: boolean | null, now: number, timeZone?: string, tr: Translate = ENGLISH): EngineChip[] {
  const { state } = engineHeader(s, now, tr, timeZone);
  const ctx: Ctx = { now, timeZone, tr };
  if (state === "unset") return [];
  if (state === "error") return errorChips(s, ctx);
  const lastTick = s.panel?.health?.lastTick;
  const holds = (runtime ?? []).filter((e) => e.kind === "hold" && !e.expired).length;
  // The fseventsd memory (host-load.mjs hostFseventsd): a signal beside the state, so it shows during a pause too.
  const fsevents = s.panel?.hostFseventsd;
  const gb = fsevents ? (fsevents.rssMB / 1024).toFixed(1) : null;
  return [
    ...stateChips(state, s, ctx),
    ...(gb ? [chip("fseventsd", say(tr, "kit.panel.chips.fseventsd", `fseventsd ${gb} GB: run sudo killall fseventsd`, { gb }), "warn", "Gauge")] : []),
    ...(holds ? [chip("holds", say(tr, "kit.panel.chips.holds", `${holds} ${holds === 1 ? "hold" : "holds"}`, { count: holds }), "warn", "CirclePause")] : []),
    ...(live === false ? [chip("live", say(tr, "kit.panel.chips.liveOff", "Live updates off"), "warn", "WifiOff")] : []),
    ...(lastTick ? [chip("tick", say(tr, "kit.panel.chips.tick", `Tick ${ago(lastTick, now)}`, { ago: ago(lastTick, now, tr) }), "muted")] : []),
  ];
}

// A slow-tick alert from the current engine carries its catalog message, so the chip reads it in the board language.
// An older alert without a message keeps its original English text.
function slowLabel(alert: { text: string; msg?: { key: string; vars?: Values } } | undefined, tr: Translate): string | undefined {
  if (!alert) return undefined;
  if (alert.msg) return tr.message({ key: alert.msg.key as KitMessageKey, vars: alert.msg.vars }, alert.text);
  return alert.text;
}

// What the booth draws: the live line's chips, else (replay, or a state with no chip) its string facts as muted chips.
export function boothChips(head: Pick<EngineHead, "facts" | "chips"> | null): EngineChip[] {
  if (head?.chips?.length) return head.chips;
  return (head?.facts ?? []).map((label, i) => chip(`fact:${i}`, label, "muted"));
}

function errorChips(s: EngineStatus, { now, timeZone, tr }: Ctx): EngineChip[] {
  const lastTick = s.panel?.health?.lastTick;
  const failed = s.host?.error || s.panel?.health?.error || s.error;
  // A stale panel with no failure and no tick has nothing else to say, so it names the missed ticks.
  const stale = lastTick
    ? say(tr, "kit.panel.chips.staleSince", `Stale since ${clock(lastTick, now, ENGLISH, timeZone)}`, { time: clock(lastTick, now, tr, timeZone) })
    : say(tr, "kit.panel.chips.noTick", "No tick for three intervals");
  return [
    ...(failed ? [chip("error", say(tr, "kit.panel.chips.tickFailed", `Tick failed: ${failed}`, { error: failed }), "danger", "AlertCircle")] : []),
    ...(lastTick || !failed ? [chip("stale", stale, "warn", "Clock")] : []),
  ];
}

// The chips that belong to the state itself (its reason, its end, the providers behind it).
function stateChips(state: EngineState, s: EngineStatus, { now, timeZone, tr }: Ctx): EngineChip[] {
  const all = s.pauses.find((e) => !e.provider && !e.expired);
  if (all && (state === "no-new" || state === "draining" || state === "paused" || state === "stopped")) return pauseChips(state, s, all, { now, timeZone, tr });
  if (state === "paused") return providerPauseChips(s, { now, timeZone, tr });
  if (state === "quota") return quotaChips(s, { now, timeZone, tr });
  if (state === "supervisor-missing") return [chip("supervisor", supervisorMissingDetail(s, tr), "warn", "UserX")];
  const slow = slowLabel(s.panel?.alerts?.find((a) => a.kind === "slow-tick"), tr);
  const attention = s.panel?.attention ?? 0;
  // The host start budget (workflow/lib/engine/host-load.mjs): little CPU headroom, so new work starts slowly.
  const throttle = s.panel?.hostThrottle;
  return [
    ...(throttle ? [chip("host", say(tr, "kit.panel.chips.hostThrottle", `CPU ${throttle.cpuPercent}%: slow starts`, { cpu: throttle.cpuPercent }), "warn", "Gauge")] : []),
    ...(slow ? [chip("slow", slow, "warn", "Clock")] : []),
    ...(attention > 0 ? [chip("attention", say(tr, "kit.panel.chips.attention", `${attention} ${attention === 1 ? "needs" : "need"} attention`, { count: attention }), "warn", "TriangleAlert")] : []),
  ];
}

// An engine-wide pause: who, since when, until when, why.
function pauseChips(state: EngineState, s: EngineStatus, all: EngineStatus["pauses"][number], { now, timeZone, tr }: Ctx): EngineChip[] {
  const off = state === "paused" || state === "stopped";
  const stopped = all.stopped?.length ?? 0;
  const runs = s.counts.runs;
  return [
    ...(state === "no-new" ? [chip("mode", say(tr, "kit.panel.chips.finishing", "Finishing in-flight"), "warn", "CirclePause")] : []),
    ...(state === "draining" ? [chip("left", say(tr, "kit.panel.chips.runsLeft", `${runs} ${runs === 1 ? "run" : "runs"} left`, { count: runs }), "warn")] : []),
    ...(state === "no-new" && runs > 0 ? [chip("active", say(tr, "kit.panel.chips.runsActive", `${runs} ${runs === 1 ? "run" : "runs"} active`, { count: runs }), "muted")] : []),
    chip("by", all.by === "maintainer" ? say(tr, "kit.panel.chips.byMaintainer", "Maintainer") : say(tr, "kit.panel.chips.by", `By ${all.by}`, { who: all.by }), "warn", "User"),
    ...(all.hard ? [chip("hard", say(tr, "kit.panel.chips.hardOff", "Hard off"), "warn")] : []),
    ...(off ? [chip("since", say(tr, "kit.panel.chips.since", `Since ${clock(all.at, now, ENGLISH, timeZone)}`, { time: clock(all.at, now, tr, timeZone) }), "muted")] : []),
    ...(typeof all.until === "string" ? [chip("until", say(tr, "kit.panel.chips.until", `Until ${clock(all.until, now, ENGLISH, timeZone)}`, { time: clock(all.until, now, tr, timeZone) }), "warn", "Clock")] : []),
    ...(all.reason ? [chip("reason", all.reason, "muted")] : []),
    ...(stopped && state === "stopped" ? [chip("stopped", say(tr, "kit.panel.chips.stopped", `${stopped} stopped ${stopped === 1 ? "run" : "runs"}`, { count: stopped }), "muted")] : []),
  ];
}

// Every allowed provider paused by someone: each provider with its end, then the first reason.
function providerPauseChips(s: EngineStatus, { now, timeZone, tr }: Ctx): EngineChip[] {
  const paused = (s.panel?.providers ?? []).filter((x) => x.allowed && x.pause);
  const reason = paused[0]?.pause?.reason;
  return [...paused.map((x) => chip(`provider:${x.name}`, say(tr, "kit.panel.chips.providerUntil", `${x.name} ${untilText(x.pause!.until, now, ENGLISH, timeZone)}`, { name: x.name, until: untilText(x.pause!.until, now, tr, timeZone) }), "warn")), ...(reason ? [chip("reason", reason, "muted")] : [])];
}

// Every allowed provider out for quota: each provider's usage, then the earliest resume time.
function quotaChips(s: EngineStatus, { now, timeZone, tr }: Ctx): EngineChip[] {
  const out = (s.panel?.providers ?? []).filter((x) => x.allowed && quotaOut(x));
  const resumes = out.map((x) => (x.pause && typeof x.pause.until === "string" ? x.pause.until : x.status?.resetsAt)).filter((t): t is string => !!t).sort()[0];
  return [...out.map((x) => chip(`quota:${x.name}`, quotaText(x, tr), "warn", "Gauge")), ...(resumes ? [chip("resumes", say(tr, "kit.panel.chips.resumes", `Resumes ${clock(resumes, now, ENGLISH, timeZone)}`, { time: clock(resumes, now, tr, timeZone) }), "warn", "Clock")] : [])];
}

// The detail of the missing-supervisor state, as `engineHeader` words it.
function supervisorMissingDetail(s: EngineStatus, tr: Translate = ENGLISH): string {
  const sup = s.panel?.supervisor;
  if (sup?.waiting === "quota") return sup.authorizePending ? say(tr, "kit.panel.chips.authorizedWaiting", "Authorized, waiting for quota") : say(tr, "kit.panel.chips.waitingQuota", "Waiting for quota");
  if (sup?.authorizePending) return say(tr, "kit.panel.chips.startingPending", "Starting, authorization pending");
  const n = s.openDecisions;
  return n > 0 ? say(tr, "kit.panel.chips.decisionsWait", `${n} ${n === 1 ? "decision waits" : "decisions wait"}`, { count: n }) : say(tr, "kit.panel.chips.reauthorize", "Re-authorize to start");
}

// The balancer's reason for the supervisor provider (workflow/lib/engine/balancer.mjs): `claude: 62% headroom, load 1`.
// null for any other text, which the caller then shows as it is.
export function parseProviderReason(reason: string): { target: string; headroom: number; load: number } | null {
  const m = /^(.+): (\d+)% headroom, load (\d+)$/.exec(reason.trim());
  return m ? { target: m[1], headroom: Number(m[2]), load: Number(m[3]) } : null;
}
