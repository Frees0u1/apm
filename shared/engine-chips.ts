// The engine's facts as chips (docs/design.md 9.3 Engine panel, 10.4 booth), from the status the header reads. Pure: no React
// and no RPC. `engineHeader().line` (panel.ts) stays the accessible text of the same facts.
import type { EngineHead } from "./agents-line.ts";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import { ago, clock, engineHeader, probeHeld, probeOf, quotaOut, quotaText, untilText, type EngineState, type EngineStatus, type RuntimeEntry } from "./panel.ts";

// One engine fact as a short label. `tone`: `warn` needs action, `danger` is an error, `ok` is good, `muted` is background.
// The state word is the pill (`ENGINE`), so no chip repeats it, and the supervisor mode is the mode switch's, not a chip.
export type EngineChipTone = "ok" | "warn" | "danger" | "muted";
export type EngineChipAction = "attention";
export type EngineChip = { key: string; label: string; icon?: string; tone: EngineChipTone; action?: EngineChipAction };

const chip = (key: string, label: string, tone: EngineChipTone, icon?: string, action?: EngineChipAction): EngineChip =>
  ({ key, label, tone, ...(icon ? { icon } : null), ...(action ? { action } : null) });
const plural = (n: number, one: string, other: string) => (n === 1 ? one : other);
const runs = (n: number) => `${n} ${plural(n, "run", "runs")}`;
// A chip label from the catalog (`kit.panel.chips.*`). `en` is the English text: `ENGLISH` returns it as it is.
const say = (tr: Translate, key: KitMessageKey, en: string, vars?: Values) => tr.message({ key, vars }, en);

// The facts of `engineHeader`'s line as chips, plus the holds, the live-updates state and the last tick. `runtime`: the
// runtime entries (null: not read, no holds chip). `live`: the webhook listener covers the repository (null: not read, no
// chip; on is the normal case and shows nothing). `words.tr` renders every label in the board language (English by default); `words.timeZone` is the report zone.
export function engineChips(s: EngineStatus, runtime: readonly RuntimeEntry[] | null, live: boolean | null, now: number, words: { timeZone?: string; tr?: Translate } = {}): EngineChip[] {
  const { timeZone, tr = ENGLISH } = words;
  const { state } = engineHeader(s, now);
  if (state === "unset") return [];
  if (state === "error") return errorChips(s, now, timeZone, tr);
  const lastTick = s.panel?.health?.lastTick;
  const holds = (runtime ?? []).filter((e) => e.kind === "hold" && !e.expired).length;
  // Machine-level host signals live on the Machine page:
  // the repository APM tab keeps repository chips only. `panelSchema` still carries both fields.
  return [
    ...stateChips(state, s, now, timeZone, tr),
    ...(holds ? [chip("holds", say(tr, "kit.panel.chips.holds", `${holds} ${plural(holds, "hold", "holds")}`, { count: holds }), "warn", "CirclePause")] : []),
    ...(live === false ? [chip("live", say(tr, "kit.panel.chips.liveOff", "Live updates off"), "warn", "WifiOff")] : []),
    ...(lastTick ? [chip("tick", say(tr, "kit.panel.chips.tick", `Tick ${ago(lastTick, now)}`, { ago: ago(lastTick, now, tr) }), "muted")] : []),
  ];
}

// What the booth draws: the live line's chips, else (replay, or a state with no chip) its string facts as muted chips.
export function boothChips(head: Pick<EngineHead, "facts" | "chips"> | null): EngineChip[] {
  if (head?.chips?.length) return head.chips;
  return (head?.facts ?? []).map((label, i) => chip(`fact:${i}`, label, "muted"));
}

function errorChips(s: EngineStatus, now: number, timeZone: string | undefined, tr: Translate): EngineChip[] {
  const lastTick = s.panel?.health?.lastTick;
  const failed = s.host?.error || s.panel?.health?.error || s.error;
  // A stale panel with no failure and no tick has nothing else to say, so it names the missed ticks.
  const stale = lastTick
    ? say(tr, "kit.panel.chips.stale", `Stale since ${clock(lastTick, now, ENGLISH, timeZone)}`, { time: clock(lastTick, now, tr, timeZone) })
    : say(tr, "kit.panel.chips.noTick", "No tick for three intervals");
  return [
    ...(failed ? [chip("error", say(tr, "kit.panel.chips.tickFailed", `Tick failed: ${failed}`, { error: failed }), "danger", "AlertCircle")] : []),
    ...(lastTick || !failed ? [chip("stale", stale, "warn", "Clock")] : []),
  ];
}

// The chips that belong to the state itself (its reason, its end, the providers behind it).
function stateChips(state: EngineState, s: EngineStatus, now: number, timeZone: string | undefined, tr: Translate): EngineChip[] {
  const all = s.pauses.find((e) => !e.provider && !e.expired);
  if (all && (state === "no-new" || state === "draining" || state === "paused" || state === "stopped")) return pauseChips(state, s, all, { now, timeZone, tr });
  if (state === "paused") return providerPauseChips(s, now, timeZone, tr);
  if (state === "quota") return quotaChips(s, now, timeZone, tr);
  if (state === "recovering") return recoveringChips(s, tr);
  if (state === "supervisor-missing") return [chip("supervisor", supervisorMissingDetail(s, tr), "warn", "UserX")];
  // A slow-tick alert with a message renders in the board language; an older alert has only its English text.
  const alert = s.panel?.alerts?.find((a) => a.kind === "slow-tick");
  const slow = alert && (alert.msg ? say(tr, alert.msg.key as KitMessageKey, alert.text, alert.msg.vars as Values | undefined) : alert.text);
  const attention = s.panel?.attention ?? 0;
  // The host start budget lives on the Machine page.
  return [
    ...(slow ? [chip("slow", slow, "warn", "Clock")] : []),
    ...(attention > 0 ? [chip("attention", say(tr, "kit.panel.chips.attention", `${attention} ${plural(attention, "needs", "need")} attention`, { count: attention }), "warn", "TriangleAlert", "attention")] : []),
  ];
}

// An engine-wide pause: who, since when, until when, why.
function pauseChips(state: EngineState, s: EngineStatus, all: EngineStatus["pauses"][number], at: { now: number; timeZone: string | undefined; tr: Translate }): EngineChip[] {
  const { now, timeZone, tr } = at;
  const off = state === "paused" || state === "stopped";
  const stopped = all.stopped?.length ?? 0;
  const n = s.counts.runs;
  return [
    ...(state === "no-new" ? [chip("mode", say(tr, "kit.panel.chips.finishing", "Finishing in-flight"), "warn", "CirclePause")] : []),
    ...(state === "draining" ? [chip("left", say(tr, "kit.panel.chips.runsLeft", `${runs(n)} left`, { count: n }), "warn")] : []),
    ...(state === "no-new" && n > 0 ? [chip("active", say(tr, "kit.panel.chips.runsActive", `${runs(n)} active`, { count: n }), "muted")] : []),
    chip("by", all.by === "maintainer" ? say(tr, "kit.panel.chips.maintainer", "Maintainer") : say(tr, "kit.panel.chips.by", `By ${all.by}`, { who: all.by }), "warn", "User"),
    ...(all.hard ? [chip("hard", say(tr, "kit.panel.chips.hardOff", "Hard off"), "warn")] : []),
    ...(off ? [chip("since", say(tr, "kit.panel.chips.since", `Since ${clock(all.at, now, ENGLISH, timeZone)}`, { time: clock(all.at, now, tr, timeZone) }), "muted")] : []),
    ...(typeof all.until === "string" ? [chip("until", say(tr, "kit.panel.chips.until", `Until ${clock(all.until, now, ENGLISH, timeZone)}`, { time: clock(all.until, now, tr, timeZone) }), "warn", "Clock")] : []),
    ...(all.reason ? [chip("reason", all.reason, "muted")] : []),
    ...(stopped && state === "stopped" ? [chip("stopped", say(tr, "kit.panel.chips.stoppedRuns", `${stopped} stopped ${plural(stopped, "run", "runs")}`, { count: stopped }), "muted")] : []),
  ];
}

// Every allowed provider paused by someone: each provider with its end, then the first reason.
function providerPauseChips(s: EngineStatus, now: number, timeZone: string | undefined, tr: Translate): EngineChip[] {
  const paused = (s.panel?.providers ?? []).filter((x) => x.allowed && x.pause);
  const reason = paused[0]?.pause?.reason;
  return [...paused.map((x) => chip(`provider:${x.name}`, `${x.name} ${untilText(x.pause!.until, now, tr, timeZone)}`, "warn")), ...(reason ? [chip("reason", reason, "muted")] : [])];
}

// Every allowed provider out for quota: each provider's usage, then the earliest resume time.
function quotaChips(s: EngineStatus, now: number, timeZone: string | undefined, tr: Translate): EngineChip[] {
  const out = (s.panel?.providers ?? []).filter((x) => x.allowed && quotaOut(x));
  const resumes = out.map((x) => (x.pause && typeof x.pause.until === "string" ? x.pause.until : x.status?.resetsAt)).filter((t): t is string => !!t).sort()[0];
  return [
    ...out.map((x) => chip(`quota:${x.name}`, quotaText(x, tr), "warn", "Gauge")),
    ...(resumes ? [chip("resumes", say(tr, "kit.panel.chips.resumes", `Resumes ${clock(resumes, now, ENGLISH, timeZone)}`, { time: clock(resumes, now, tr, timeZone) }), "warn", "Clock")] : []),
  ];
}

// A quota recovery probe holds the provider: the provider and probe issue, a permission wait, the usage state and the live runs.
function recoveringChips(s: EngineStatus, tr: Translate): EngineChip[] {
  const held = (s.panel?.providers ?? []).find((x) => x.allowed && probeHeld(x));
  const probe = held ? probeOf(held) : null;
  const name = probe?.provider ?? held?.name ?? "";
  const issue = probe?.issue != null ? ` #${probe.issue}` : "";
  const n = s.counts.runs;
  return [
    chip("probe", say(tr, "kit.panel.chips.probe", `Checking ${name}${issue}`, { provider: name, issue }), "warn", "Gauge"),
    ...(probe?.awaiting === "permission" ? [chip("permission", say(tr, "kit.panel.chips.probePermission", "Waiting for permission"), "warn", "User")] : []),
    chip("usage", probe?.usage === "below" ? say(tr, "kit.panel.chips.probeBelow", "Quota restored, verifying") : say(tr, "kit.panel.chips.probeUnknown", "Check in progress"), "muted"),
    ...(n > 0 ? [chip("active", say(tr, "kit.panel.chips.runsActive", `${runs(n)} active`, { count: n }), "muted")] : []),
  ];
}

// The detail of the missing-supervisor state, as `engineHeader` words it.
function supervisorMissingDetail(s: EngineStatus, tr: Translate): string {
  const sup = s.panel?.supervisor;
  if (sup?.waiting === "quota") {
    return sup.authorizePending ? say(tr, "kit.panel.chips.authorizedWaiting", "Authorized, waiting for quota") : say(tr, "kit.panel.chips.waitingQuota", "Waiting for quota");
  }
  if (sup?.authorizePending) return say(tr, "kit.panel.chips.startingAuth", "Starting, authorization pending");
  const n = s.openDecisions;
  return n > 0 ? say(tr, "kit.panel.chips.decisionsWait", `${n} ${plural(n, "decision waits", "decisions wait")}`, { count: n }) : say(tr, "kit.panel.chips.reauthorize", "Re-authorize to start");
}

// The balancer's reason for the supervisor provider (workflow/lib/engine/balancer.mjs): `claude: 62% headroom, load 1`.
// null for any other text, which the caller then shows as it is.
export function parseProviderReason(reason: string): { target: string; headroom: number; load: number } | null {
  const m = /^(.+): (\d+)% headroom, load (\d+)$/.exec(reason.trim());
  return m ? { target: m[1], headroom: Number(m[2]), load: Number(m[3]) } : null;
}
