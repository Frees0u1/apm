// The words and the choices of the engine panel, the engine-control sheet and the provider rows, as pure functions the views draw.
import { runLabel, type EngineStatus, type ProviderBlock } from "../shared/contracts.ts";

import { isQuotaPause } from "../shared/panel.ts";
import { resetIn } from "../shared/quota-gauge.ts";

export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export type Health = NonNullable<EngineStatus["panel"]>["health"];
export type StoppedRun = NonNullable<EngineStatus["pauses"][number]["stopped"]>[number];
export type AllPause = EngineStatus["pauses"][number] | null;
export type PauseStep = "no-new" | "drain" | "stop";
export type PauseArgs = { pause: boolean; noNew?: boolean; now?: boolean; autoResumeOnQuota?: boolean; reason?: string; restartStopped?: boolean; dropRuns?: string[] };

const timeText = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// The GitHub row's text (without the leading "GitHub"): a rate-limit backoff wins over the remaining quota.
export function rateLimitText(health: Health | undefined, now: number): { text: string; limited: boolean } | null {
  const backoff = health?.rateLimitBackoff;
  if (backoff?.until && Date.parse(backoff.until) > now) return { text: `rate limited until ${timeText(backoff.until)}`, limited: true };
  const rl = health?.rateLimit;
  if (!rl) return null;
  const who = rl.identity ? ` (${rl.identity})` : "";
  const reset = rl.resetAt ? ` · resets ${timeText(rl.resetAt)}` : "";
  return { text: `${rl.remaining}/${rl.limit}${who}${reset}`, limited: false };
}

export type FoldKey = "host" | "github" | "profile" | "provider";

// The Engine rows that fold into the Details row on compact. Wide folds nothing; a rate-limited GitHub row stays visible.
export function foldedRows(compact: boolean, present: Record<FoldKey, boolean>, githubLimited: boolean): FoldKey[] {
  if (!compact) return [];
  return (["host", "github", "profile", "provider"] as const).filter((k) => present[k] && !(k === "github" && githubLimited));
}

// What each off step tells the user before the form.
export function pauseIntro(step: PauseStep, liveCount: number, runsLoading: boolean): string {
  if (step === "no-new") return "No new issues will be picked from Ready or Backlog. In-flight issues and open PRs continue through revise, verify and land.";
  if (step === "drain") {
    return `No new agents will start. ${liveCount ? `${plural(liveCount, "live run")} will finish and report, and nothing their reports route to will start.` : "No live runs are active; the engine will go off immediately."}`;
  }
  if (runsLoading && liveCount > 0) return `Loading ${plural(liveCount, "live agent")}… Stop now is enabled once the list loads.`;
  if (liveCount) return `Stop and archive ${plural(liveCount, "live agent")} immediately. Worktrees, branches, PRs and queued jobs are kept.`;
  return "No live agents are running. The engine will turn off and keep queued jobs.";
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

// The caption under the quota indicators, including any known recovery countdown.
export function providerMeta(x: ProviderBlock, now: number, inheritedTarget?: string) {
  const gate = !x.pause && x.status?.available === false ? x.status : null;
  const recoveryAt = typeof x.pause?.until === "string" ? x.pause.until : gate?.resetsAt ?? null;
  if (x.pause || gate) {
    const reason = isQuotaPause(x.pause) ? "Quota limit" : x.pause?.reason || gate?.detail || (gate ? "Quota limit" : null);
    const countdown = recoveryAt && Date.parse(recoveryAt) <= now ? null : resetIn(recoveryAt, now);
    const scope = reason && inheritedTarget ? `${reason} (${inheritedTarget})` : reason ?? inheritedTarget;
    return { text: [scope, countdown && `${countdown} left`].filter(Boolean).join(" · "), warning: true, recoveryAt };
  }
  const running = x.running.length ? `${plural(x.running.length, "run")} on it${!x.allowed ? ` (${x.running.map((r) => runLabel(r.ref, r.role, " · ")).join(", ")})` : ""}` : null;
  return {
    text: [!x.allowed && "not in profile", x.quota?.error && `quota: ${x.quota.error}`, running].filter(Boolean).join(" · "),
    warning: !x.allowed && x.running.length > 0,
    recoveryAt,
  };
}
