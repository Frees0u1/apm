// The words and the choices of the engine panel, the engine-control sheet and the provider rows, as pure functions the views draw.
import type { EngineStatus, ProviderBlock } from "../shared/contracts.ts";

import { isQuotaPause, probeHeld, probeOf, providerMode, type RuntimeEntry } from "../shared/panel.ts";
import { whenText } from "./follow-ups.ts";
import { dialReset, quotaDials, resetIn, sameInstant } from "../shared/quota-gauge.ts";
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

// The accessible label for the corner running indicator, or null when the indicator stays hidden.
export function runningIndicatorLabel(count: number, t: Translate): string | null {
  if (count <= 0) return null;
  return t("engine.provider.runsOnIt", { count });
}

// The caption under the quota indicators. The recovery countdown shows one time: under a dial when a dial reset is the same
// instant as the recovery time (the caption then keeps only the reason), else in the caption.
export function providerMeta(x: ProviderBlock, now: number, t: Translate, inheritedTarget?: string) {
  const gate = !x.pause && x.status?.available === false ? x.status : null;
  const recoveryAt = typeof x.pause?.until === "string" ? x.pause.until : gate?.resetsAt ?? null;
  if (probeHeld(x)) {
    const probe = probeOf(x);
    const text = [t("engine.provider.probeCaption"), probe?.issue != null && `#${probe.issue}`, probe?.awaiting === "permission" && t("engine.provider.probePermission")].filter(Boolean).join(" · ");
    return { text, warning: true, recoveryAt: null };
  }
  if (x.pause || gate) {
    const quotaLimit = t("engine.provider.quotaLimit");
    const reason = isQuotaPause(x.pause) ? quotaLimit : x.pause?.reason || gate?.detail || (gate ? quotaLimit : null);
    const onDial = quotaDials(x).some((d) => sameInstant(dialReset(d), recoveryAt));
    const countdown = onDial || (recoveryAt && Date.parse(recoveryAt) <= now) ? null : resetIn(recoveryAt, now);
    const scope = reason && inheritedTarget ? `${reason} (${inheritedTarget})` : reason ?? inheritedTarget;
    return { text: [scope, countdown && t("engine.provider.left", { time: countdown })].filter(Boolean).join(" · "), warning: true, recoveryAt };
  }
  return {
    text: [!x.allowed && t("engine.provider.notInProfile"), x.quota?.error && t("engine.provider.quotaError", { error: x.quota.error })].filter(Boolean).join(" · "),
    warning: !x.allowed && x.running.length > 0,
    recoveryAt,
  };
}

// The status line under a provider's Auto / Off control. Auto reads Normal or Quota pause with the reset time; Off reads Off
// with the expiry of a timed pause, and a pause with an expiry never reads as Auto. Times show in the board time zone.
export function providerState(x: ProviderBlock, now: number, t: Translate, opts: { timeZone?: string; locale?: string; inheritedTarget?: string } = {}) {
  const meta = providerMeta(x, now, t, opts.inheritedTarget);
  const at = (iso: string) => whenText(iso, opts.timeZone, opts.locale);
  const scope = opts.inheritedTarget ? `(${opts.inheritedTarget})` : null;
  if (providerMode(x.pause) === "off") {
    const until = typeof x.pause?.until === "string" && Date.parse(x.pause.until) > now ? x.pause.until : null;
    const label = until ? t("engine.provider.stateOffUntil", { time: at(until) }) : t("engine.provider.stateOff");
    return { mode: "off" as const, text: [label, x.pause?.reason, scope].filter(Boolean).join(" · "), warning: meta.warning, recoveryAt: meta.recoveryAt };
  }
  if (probeHeld(x)) return { mode: "auto" as const, text: [t("engine.provider.stateProbe"), scope].filter(Boolean).join(" · "), warning: meta.warning, recoveryAt: meta.recoveryAt };
  if (x.pause || x.status?.available === false) {
    const reset = meta.recoveryAt && Date.parse(meta.recoveryAt) > now ? meta.recoveryAt : null;
    const label = reset ? t("engine.provider.stateQuotaReset", { time: at(reset) }) : t("engine.provider.stateQuotaPause");
    return { mode: "auto" as const, text: [label, scope].filter(Boolean).join(" · "), warning: meta.warning, recoveryAt: meta.recoveryAt };
  }
  return { mode: "auto" as const, text: [t("engine.provider.stateNormal"), meta.text].filter(Boolean).join(" · "), warning: meta.warning, recoveryAt: meta.recoveryAt };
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
