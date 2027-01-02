// The words and the choices of the engine panel, the engine-control sheet and the provider rows, as pure functions the views draw.
import type { EngineStatus, ProviderBlock } from "../shared/contracts.ts";

import { isQuotaPause, probeHeld, probeOf, providerMode, type RuntimeEntry } from "../shared/panel.ts";
import { whenText } from "./follow-ups.ts";
import { quotaDials, sameInstant } from "../shared/quota-gauge.ts";
import type { MessageKey } from "./i18n/catalogs/en.ts";

export type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

export type Health = NonNullable<EngineStatus["panel"]>["health"];
export type StoppedRun = NonNullable<EngineStatus["pauses"][number]["stopped"]>[number];
export type AllPause = EngineStatus["pauses"][number] | null;
export type PauseStep = "no-new" | "drain" | "stop";
export type PauseArgs = { pause: boolean; noNew?: boolean; now?: boolean; autoResumeOnQuota?: boolean; reason?: string; restartStopped?: boolean; dropRuns?: string[] };

// The clock of an instant in the board zone, in the locale's format. Undefined zone: the browser zone.
export const timeText = (iso: string, timeZone?: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone });

// The GitHub row's text (without the leading "GitHub"): a rate-limit backoff wins over the remaining quota.
export function rateLimitText(health: Health | undefined, now: number, t: Translate, timeZone?: string): { text: string; limited: boolean } | null {
  const backoff = health?.rateLimitBackoff;
  if (backoff?.until && Date.parse(backoff.until) > now) return { text: t("engine.rateLimit.until", { time: timeText(backoff.until, timeZone) }), limited: true };
  const rl = health?.rateLimit;
  if (!rl) return null;
  const who = rl.identity ? ` (${rl.identity})` : "";
  const reset = rl.resetAt ? ` · ${t("engine.rateLimit.resets", { time: timeText(rl.resetAt, timeZone) })}` : "";
  return { text: `${rl.remaining}/${rl.limit}${who}${reset}`, limited: false };
}

type QuietState = { until: string | null; reason: string; provider?: string | null; cause?: "probe"; probe?: { provider: string; issue: number | null } };

// The Quiet row's words: the title names the reset time or the unknown end, the meta names the provider (or nothing),
// the chip and the accessible label name the localized reason. The reason shows one time: in the chip only.
export function quietRow(quiet: QuietState, t: Translate, timeZone?: string): { title: string; meta?: string; chip: string; a11y: string } {
  if (quiet.cause === "probe") {
    const provider = quiet.probe?.provider ?? quiet.provider;
    const issue = quiet.probe?.issue != null ? `#${quiet.probe.issue}` : null;
    const meta = [provider && t("engine.quietProvider", { provider }), issue].filter(Boolean).join(" · ") || undefined;
    const reason = t("engine.quietReason.probe");
    return { title: t("engine.quietProbe"), meta, chip: reason, a11y: t("engine.quietReasonA11y", { reason: meta ? `${reason}, ${meta}` : reason }) };
  }
  const reason = t(quiet.reason === "paused" ? "engine.quietReason.paused" : "engine.quietReason.exhausted");
  const meta = quiet.provider ? t("engine.quietProvider", { provider: quiet.provider }) : undefined;
  const title = quiet.until ? t("engine.quietUntil", { time: timeText(quiet.until, timeZone) }) : t("engine.quietNoEnd");
  return { title, meta, chip: reason, a11y: t("engine.quietReasonA11y", { reason: meta ? `${reason}, ${meta}` : reason }) };
}

// A Supervisor says part with no content: blank, a whole value of none, -, 无, 没有 or 暂无, or a short "nothing" phrase
// with no other words ("nothing", "nothing is stuck", "nothing needs you", "nothing to report", "nothing right now").
// A message that only starts with "nothing" (`nothing merges until the rebase`) or says "no autopilot rights" stays.
const NOTHING_PHRASE = /^nothing(?: (?:is|are))?(?: (?:stuck|blocked|waiting|needed|needs you|to report|right now|else))?[.!]?$/;
export function saysNothing(text: string): boolean {
  const v = text.trim().toLowerCase();
  return v === "" || NOTHING_PHRASE.test(v) || ["none", "-", "无", "没有", "暂无"].includes(v);
}

export type FoldKey = "provider";

// The Engine rows that fold into the Details row on compact. Wide folds nothing. Machine rows
// (Host, GitHub, Profile) live on the Machine page, so compact folds only the
// Supervisor provider row into Details. Extra present keys from older callers are ignored.
export function foldedRows(compact: boolean, present: Record<string, boolean | undefined>, _githubLimited?: boolean): FoldKey[] {
  if (!compact) return [];
  return present.provider ? ["provider"] : [];
}

// What each off step tells the user before the form.
export function pauseIntro(step: PauseStep, liveCount: number, runsLoading: boolean, t: Translate): string {
  if (step === "no-new") return t("engine.pause.intro.noNew");
  if (step === "drain") {
    return liveCount ? t("engine.pause.intro.drainLive", { count: liveCount }) : t("engine.pause.intro.drainIdle");
  }
  if (runsLoading && liveCount > 0) return t("engine.pause.intro.stopLoading", { count: liveCount });
  if (liveCount) return t("engine.pause.intro.stopLive", { count: liveCount });
  return t("engine.pause.intro.stopIdle");
}

// Which menu choices the engine's current pause allows.
export function menuChoices(allPause: AllPause, liveCount: number) {
  const off = allPause !== null;
  return {
    noNew: !off,
    drain: !off || Boolean(allPause.noNew),
    stop: !allPause?.hard && !(off && !allPause.noNew && liveCount === 0),
    resume: off,
  };
}

// The resume call's arguments: stopped runs restart unless dropped; "drop all" restarts none.
export function resumeArgs(stoppedRuns: StoppedRun[], dropped: Record<string, boolean>, dropAll: boolean): PauseArgs {
  const kept = stoppedRuns.filter((r) => !dropped[r.run]).length;
  const restartStopped = stoppedRuns.length > 0 ? !dropAll && kept > 0 : undefined;
  const dropIds = stoppedRuns.filter((r) => dropAll || dropped[r.run]).map((r) => r.run);
  return { pause: false, restartStopped, dropRuns: restartStopped ? dropIds : undefined };
}

export type IndicatorTone = "green" | "yellow" | "red" | "gray";
// The state indicator of a provider card (docs/design.md 15.2, 15.3). tone: the dot colour. hollow: the quota figures are
// unknown. turning: runs run on the provider. count: the runs that wait for quota on yellow and red, else the runs on it.
// state: the bold first line of the tooltip. lines: its facts, in the order of 15.3. a11y: the state and facts in words.
export type Indicator = { tone: IndicatorTone; hollow: boolean; turning: boolean; count: number; state: string; lines: string[]; a11y: string };

// `key` is the tile's provider; guardOff: the quota guard of the card is off. Times show in the board time zone.
export function providerIndicator(x: ProviderBlock, key: string, now: number, t: Translate, opts: { timeZone?: string; locale?: string; guardOff?: boolean } = {}): Indicator {
  const future = (iso: string | null | undefined) => (typeof iso === "string" && Date.parse(iso) > now ? iso : null);
  const resets = (iso: string | null | undefined) => {
    const at = future(iso);
    return at ? [t("engine.indicator.resets", { time: whenText(at, opts.timeZone, opts.locale) })] : [];
  };
  const auto = t("engine.indicator.auto");
  const running = x.running.length;
  const waiting = x.waiting?.length ?? 0;
  const dials = quotaDials(x);
  const hollow = !dials.length || !!x.quota?.error;
  let tone: IndicatorTone;
  let state: string[];
  let from: string[] = [];
  let reset: string[] = [];
  let probe: string[] = [];
  // One state wins, in this order (docs/design.md 15.2): Off, not in profile, recovery check, quota pause, quota wall,
  // green. The winner gives the colour, the state line and the count. Hollow adds to any colour.
  if (providerMode(x.pause) === "off") {
    tone = "gray";
    const until = future(typeof x.pause?.until === "string" ? x.pause.until : null);
    state = [until ? t("engine.indicator.offUntil", { time: whenText(until, opts.timeZone, opts.locale) }) : t("engine.indicator.off")];
    // a pool tile that inherits the pause of its base names the base
    from = [
      ...(x.pause?.provider && x.pause.provider !== key ? [t("engine.indicator.from", { base: x.pause.provider })] : []),
      ...(x.pause?.reason ? [t("engine.indicator.reason", { reason: x.pause.reason })] : []),
    ];
  } else if (!x.allowed) {
    // the engine gives this provider no work in this repository, so a pause or a wall of it changes nothing here
    tone = "gray";
    state = [auto, t("engine.indicator.notInProfile")];
  } else if (probeHeld(x)) {
    tone = "yellow";
    state = [auto, t("engine.indicator.probe")];
    const p = probeOf(x);
    probe = [...(p?.issue != null ? [t("engine.indicator.probeRun", { issue: p.issue })] : []), ...(p?.awaiting === "permission" ? [t("engine.indicator.probePermission")] : [])];
  } else if (isQuotaPause(x.pause)) {
    tone = "yellow";
    const until = typeof x.pause?.until === "string" ? x.pause.until : null;
    // a pause that ends with the weekly window is the weekly threshold pause; any other quota pause is the session one
    const weekly = dials.some((d) => sameInstant(d.weekly?.resetsAt, until));
    state = [auto, t(weekly ? "engine.indicator.weekPause" : "engine.indicator.quotaPause")];
    reset = resets(until);
  } else if (x.status?.available === false) {
    tone = "red";
    state = [auto, t("engine.indicator.wall")];
    reset = resets(x.status.resetsAt);
  } else {
    tone = "green";
    state = [auto, t(hollow ? "engine.indicator.quotaUnknown" : "engine.indicator.normal")];
  }
  const lines = [
    ...from,
    ...reset,
    ...(running ? [t("engine.indicator.runs", { count: running })] : []),
    ...(waiting ? [t("engine.indicator.waiting", { count: waiting })] : []),
    ...probe,
    ...(x.quota?.error ? [t("engine.indicator.readFailed", { error: x.quota.error })] : []),
    ...(opts.guardOff ? [t("engine.thresholds.noAutoPause")] : []),
  ];
  const count = tone === "yellow" || tone === "red" ? waiting : running;
  return {
    tone, hollow, turning: running > 0, count, state: state.join(" · "), lines,
    a11y: t("engine.indicator.a11y", { key, parts: [...state, ...lines].join(t("engine.indicator.sep")) }),
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// The exhaustion estimate in one unit, rounded down: "2d", "3h", "11m" (at least 1m).
export function estimateText(ms: number): string {
  if (ms >= DAY) return `${Math.floor(ms / DAY)}d`;
  if (ms >= HOUR) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.max(1, Math.floor(ms / MINUTE))}m`;
}

// Line 1 under the speed gauge (docs/design.md 15.4): the exhaustion estimate; "Lasts to reset" when the speed is above zero
// and every window resets first (no estimate); "No speed" when the speed is zero or unknown. muted: the line reads muted.
export function speedLine(perMinute: number | null | undefined, estimateMs: number | null, t: Translate): { text: string; muted: boolean } {
  if (!(perMinute != null && perMinute > 0)) return { text: t("engine.provider.noSpeed"), muted: true };
  if (estimateMs == null) return { text: t("engine.provider.lastsReset"), muted: false };
  return { text: t("engine.provider.estimate", { time: estimateText(estimateMs) }), muted: false };
}

// What the Auto / Off control shows and does for one tile (`key` is the tile's provider). Auto lifts the person's pause, also
// the one the tile inherits from its base (`target`). When a pool holds its own pause and its base holds one too, Auto lifts
// both (`lift`), so one press ends Off. Off pauses the tile's own provider. A press on the current mode does nothing.
export function providerControl(x: ProviderBlock, key: string, t: Translate, basePause?: RuntimeEntry | null) {
  const mode = providerMode(x.pause);
  const target = mode === "off" ? x.pause?.provider ?? key : key;
  const inherited = target !== key;
  const base = key.split(":")[0];
  const alsoBase = mode === "off" && target !== base && providerMode(basePause) === "off";
  const lift = [...(mode === "off" ? [target] : []), ...(alsoBase ? [base] : [])];
  const autoSet = alsoBase ? t("engine.providers.autoSetPoolA11y", { key, base }) : t(inherited ? "engine.providers.autoSetInheritedA11y" : "engine.providers.autoSetA11y", { key, target });
  return {
    mode,
    target,
    lift,
    autoLabel: mode === "auto" ? t("engine.providers.autoA11y", { key }) : autoSet,
    offLabel: mode === "off" ? t("engine.providers.offA11y", { key }) : t("engine.providers.offSetA11y", { key }),
  };
}

type MachineWriteResult ={ applied: string[]; errors: { repo: string; error: string }[] };

// Whether the machine profile row opens the picker. The picker lists every profile,
// so the button shows whenever a profile exists, even with no active default.
export function machineProfileKind(profiles: string[]): "button" | "text" {
  return profiles.length > 0 ? "button" : "text";
}

// The error to throw when a machine-wide provider pause did not apply, else null.
// Errors always fail. With no errors, an empty applied list still fails: every
// repository skipped the pause for no checkout, so the optimistic overlay must drop.
export function machinePauseError(r: MachineWriteResult, t: Translate): Error | null {
  if (r.errors.length) return new Error(r.errors.map((e) => `${e.repo}: ${e.error}`).join("; "));
  if (r.applied.length === 0) return new Error(t("engine.providers.pauseFailed"));
  return null;
}

// The error to throw when a machine profile switch did not apply, else null.
// The non-legacy layout updates the machine default through the first working
// checkout, so earlier checkout errors do not fail a switch that a repository applied.
export function machineProfileError(legacy: boolean, r: MachineWriteResult): Error | null {
  if (r.errors.length > 0 && (legacy || r.applied.length === 0)) {
    return new Error(r.errors.map((e) => `${e.repo}: ${e.error}`).join("; "));
  }
  return null;
}
