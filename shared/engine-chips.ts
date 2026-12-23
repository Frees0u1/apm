// The engine's facts as chips (docs/design.md 9.3 Engine panel, 10.4 booth), from the status the header reads. Pure: no React
// and no RPC. `engineHeader().line` (panel.ts) stays the accessible text of the same facts.
import { ago, clock, engineHeader, quotaOut, quotaText, untilText, type EngineStatus, type RuntimeEntry } from "./panel.ts";

// One engine fact as a short label. `tone`: `warn` needs action, `danger` is an error, `ok` is good, `muted` is background.
// The state word is the pill (`ENGINE`), so no chip repeats it, and the supervisor mode is the mode switch's, not a chip.
export type EngineChipTone = "ok" | "warn" | "danger" | "muted";
export type EngineChip = { key: string; label: string; icon?: string; tone: EngineChipTone };

// The facts of `engineHeader`'s line as chips, plus the holds, the live-updates state and the last tick. `runtime`: the
// runtime entries (null: not read, no holds chip). `live`: the webhook listener covers the repository (null: not read, no
// chip; on is the normal case and shows nothing).
export function engineChips(s: EngineStatus, runtime: readonly RuntimeEntry[] | null, live: boolean | null, now: number): EngineChip[] {
  const { state } = engineHeader(s, now);
  const p = s.panel;
  const out: EngineChip[] = [];
  const add = (key: string, label: string, tone: EngineChipTone, icon?: string) => out.push({ key, label, tone, ...(icon ? { icon } : null) });
  const runs = (n: number) => `${n} ${n === 1 ? "run" : "runs"}`;
  const lastTick = p?.health?.lastTick;
  if (state === "unset") return out;
  if (state === "error") {
    const failed = s.host?.error || p?.health?.error || s.error;
    if (failed) add("error", `Tick failed: ${failed}`, "danger", "AlertCircle");
    if (lastTick) add("stale", `Stale since ${clock(lastTick, now)}`, "warn", "Clock");
    else if (!failed) add("stale", "No tick for three intervals", "warn", "Clock");
    return out;
  }
  const all = s.pauses.find((e) => !e.provider && !e.expired);
  if (all && (state === "no-new" || state === "draining" || state === "paused" || state === "stopped")) {
    if (state === "no-new") add("mode", "Finishing in-flight", "warn", "CirclePause");
    if (state === "draining") add("left", `${runs(s.counts.runs)} left`, "warn");
    if (state === "no-new" && s.counts.runs > 0) add("active", `${runs(s.counts.runs)} active`, "muted");
    add("by", all.by === "maintainer" ? "Maintainer" : `By ${all.by}`, "warn", "User");
    if (all.hard) add("hard", "Hard off", "warn");
    if (state === "paused" || state === "stopped") add("since", `Since ${clock(all.at, now)}`, "muted");
    if (typeof all.until === "string") add("until", `Until ${clock(all.until, now)}`, "warn", "Clock");
    if (all.reason) add("reason", all.reason, "muted");
    const stopped = all.stopped?.length ?? 0;
    if (stopped && state === "stopped") add("stopped", `${stopped} stopped ${stopped === 1 ? "run" : "runs"}`, "muted");
  } else if (state === "paused") {
    for (const x of (p?.providers ?? []).filter((y) => y.allowed && y.pause)) add(`provider:${x.name}`, `${x.name} ${untilText(x.pause!.until, now)}`, "warn");
    const reason = (p?.providers ?? []).find((y) => y.allowed && y.pause)?.pause?.reason;
    if (reason) add("reason", reason, "muted");
  } else if (state === "quota") {
    const outOfQuota = (p?.providers ?? []).filter((x) => x.allowed && quotaOut(x));
    for (const x of outOfQuota) add(`quota:${x.name}`, quotaText(x), "warn", "Gauge");
    const resumes = outOfQuota.map((x) => (x.pause && typeof x.pause.until === "string" ? x.pause.until : x.status?.resetsAt)).filter((t): t is string => !!t).sort()[0];
    if (resumes) add("resumes", `Resumes ${clock(resumes, now)}`, "warn", "Clock");
  } else if (state === "supervisor-missing") {
    add("supervisor", supervisorMissingDetail(s), "warn", "UserX");
  } else {
    const slow = p?.alerts?.find((a) => a.kind === "slow-tick")?.text;
    if (slow) add("slow", slow, "warn", "Clock");
    if ((p?.attention ?? 0) > 0) add("attention", `${p!.attention} need attention`, "warn", "TriangleAlert");
  }
  const n = (runtime ?? []).filter((e) => e.kind === "hold" && !e.expired).length;
  if (n) add("holds", `${n} ${n === 1 ? "hold" : "holds"}`, "warn", "CirclePause");
  if (live === false) add("live", "Live updates off", "warn", "WifiOff");
  if (lastTick) add("tick", `Tick ${ago(lastTick, now)}`, "muted");
  return out;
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
