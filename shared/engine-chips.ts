// The engine's facts as chips (docs/design.md 9.3 Engine panel, 10.4 booth), from the status the header reads. Pure: no React
// and no RPC. `engineHeader().line` (panel.ts) stays the accessible text of the same facts.
import type { EngineHead } from "./agents-line.ts";
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import { ENGLISH, type Translate, type Values } from "./i18n/render.mjs";
import { ago, clock, engineHeader, engineWord, probeHeld, probeOf, quotaOut, quotaText, untilText, type EngineState, type EngineStatus, type RuntimeEntry } from "./panel.ts";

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

// The engine head as one title (the state word), one optional subtitle (the reason, then what clears it) and the secondary
// chips. `tick` is the last tick's age: it is in the accessible label, not a chip.
export type EngineLine = { title: string; subtitle: string | null; chips: EngineChip[]; tick: string | null };
type Part = { subtitle: string | null; chips: EngineChip[] };

// The facts of `engineHeader`'s line as a title, a subtitle and chips, plus the holds and the live-updates state. `runtime`: the
// runtime entries (null: not read, no holds chip). `live`: the webhook listener covers the repository (null: not read, no
// chip; on is the normal case and shows nothing). `words.tr` renders every label in the board language (English by default); `words.timeZone` is the report zone.
export function engineChips(s: EngineStatus, runtime: readonly RuntimeEntry[] | null, live: boolean | null, now: number, words: { timeZone?: string; tr?: Translate } = {}): EngineLine {
  const { timeZone, tr = ENGLISH } = words;
  const { state } = engineHeader(s, now);
  const title = engineWord(state, tr);
  if (state === "unset") return { title, subtitle: null, chips: [], tick: null };
  if (state === "error") return { title, subtitle: null, chips: errorChips(s, now, timeZone, tr), tick: null };
  const lastTick = s.panel?.health?.lastTick;
  const holds = (runtime ?? []).filter((e) => e.kind === "hold" && !e.expired).length;
  const part = stateChips(state, s, now, timeZone, tr);
  // Machine-level host signals live on the Machine page:
  // the repository APM tab keeps repository chips only. `panelSchema` still carries both fields.
  return {
    title,
    subtitle: part.subtitle,
    chips: [
      ...part.chips,
      ...(holds ? [chip("holds", say(tr, "kit.panel.chips.holds", `${holds} ${plural(holds, "hold", "holds")}`, { count: holds }), "warn", "CirclePause")] : []),
      ...(live === false ? [chip("live", say(tr, "kit.panel.chips.liveOff", "Live updates off"), "warn", "WifiOff")] : []),
    ],
    tick: lastTick ? say(tr, "kit.panel.chips.tick", `Tick ${ago(lastTick, now)}`, { ago: ago(lastTick, now, tr) }) : null,
  };
}

// The chips a row draws. On a phone the muted chips go first, when a chip that needs a look remains. The subtitle is never a
// chip, so this never drops it.
export function shownChips(chips: readonly EngineChip[], compact: boolean): readonly EngineChip[] {
  return compact && chips.some((x) => x.tone !== "muted") ? chips.filter((x) => x.tone !== "muted") : chips;
}

// What the booth draws: the live line's chips, else (replay, or a state with no chip) its string facts as muted chips. A
// line with a `subtitle` field (string or null) comes from the live engine: its chips are complete, and its facts are only the accessible label.
export function boothChips(head: Pick<EngineHead, "facts" | "chips" | "subtitle"> | null): EngineChip[] {
  if (head?.chips?.length) return head.chips;
  if (head?.subtitle !== undefined) return [];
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

// The subtitle and the chips that belong to the state itself (its reason, its end, the providers behind it).
function stateChips(state: EngineState, s: EngineStatus, now: number, timeZone: string | undefined, tr: Translate): Part {
  const all = s.pauses.find((e) => !e.provider && !e.expired);
  if (all && (state === "no-new" || state === "draining" || state === "paused" || state === "stopped")) return pauseChips(state, s, all, { now, timeZone, tr });
  if (state === "paused") return providerPauseChips(s, now, timeZone, tr);
  if (state === "quota") return quotaChips(s, now, timeZone, tr);
  return { subtitle: null, chips: otherChips(state, s, tr) };
}

function otherChips(state: EngineState, s: EngineStatus, tr: Translate): EngineChip[] {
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

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// The reason of an engine pause in plain words. Order: the numbers in `cause`; then, for an older entry with only `reason`, the
// text the engine wrote (`HOST_REASON` "host:" in workflow/lib/engine/host-load.mjs, `QUOTA_REASON` "quota:" in
// workflow/lib/engine/quota.mjs, parsed here by their prefixes); then the text as written. null: no reason.
export function pauseReasonText(entry: Pick<RuntimeEntry, "reason" | "cause">, tr: Translate = ENGLISH): string | null {
  const cause = entry.cause;
  if (cause?.kind === "host") return hostCauseText(cause, tr);
  if (cause?.kind === "quota") return quotaPauseText(Array.isArray(cause.providers) ? cause.providers.filter((p): p is string => typeof p === "string") : [], tr);
  const reason = entry.reason?.trim();
  if (!reason) return null;
  const host = /^host:\s*(.+)$/.exec(reason);
  if (host) {
    const cpu = /^CPU (\d+)% busy \(limit (\d+)%\)$/.exec(host[1]);
    return cpu
      ? say(tr, "kit.panel.chips.pauseHostCpu", `Host CPU ${cpu[1]}% (limit ${cpu[2]}%)`, { value: Number(cpu[1]), limit: Number(cpu[2]) })
      : say(tr, "kit.panel.chips.pauseHostText", `Host: ${host[1]}`, { detail: host[1] });
  }
  const quota = /^quota:\s*(.+)$/.exec(reason);
  if (quota) {
    const names = /^every provider of the profile is quota-paused \((.+)\)$/.exec(quota[1]);
    return names ? quotaPauseText(names[1].split(", "), tr) : say(tr, "kit.panel.chips.pauseQuotaText", `Provider quota: ${quota[1]}`, { detail: quota[1] });
  }
  return reason;
}

function hostCauseText(cause: Record<string, unknown>, tr: Translate): string {
  const cpu = num(cause.cpuPercent);
  const load = num(cause.load5);
  const parts = [
    ...(cpu !== null ? [say(tr, "kit.panel.chips.pauseHostCpu", `Host CPU ${cpu}% (limit ${num(cause.cpuLimit) ?? "?"}%)`, { value: cpu, limit: num(cause.cpuLimit) ?? "?" })] : []),
    ...(load !== null ? [say(tr, "kit.panel.chips.pauseHostLoad", `Host load ${load} (limit ${num(cause.loadLimit) ?? "?"})`, { value: load, limit: num(cause.loadLimit) ?? "?" })] : []),
    ...(typeof cause.memory === "string" ? [say(tr, "kit.panel.chips.pauseHostMemory", `Host memory ${cause.memory}`, { level: cause.memory })] : []),
  ];
  return parts.length ? parts.join(", ") : say(tr, "kit.panel.chips.pauseHostBusy", "Host busy");
}

function quotaPauseText(providers: string[], tr: Translate): string {
  return providers.length
    ? say(tr, "kit.panel.chips.pauseQuota", `Provider quota used up (${providers.join(", ")})`, { providers: providers.join(", ") })
    : say(tr, "kit.panel.chips.pauseQuotaNone", "Provider quota used up");
}

// What clears a pause: its end time, or a hand resume when it has none.
function clearText(until: RuntimeEntry["until"], now: number, timeZone: string | undefined, tr: Translate): string {
  if (typeof until === "string") return say(tr, "kit.panel.chips.resumes", `Resumes ${clock(until, now, ENGLISH, timeZone)}`, { time: clock(until, now, tr, timeZone) });
  if (until) return untilText(until, now, tr, timeZone);
  return say(tr, "kit.panel.chips.resumeManual", "Resume by hand");
}

const join = (parts: (string | null)[]) => parts.filter(Boolean).join(" · ");

// An engine-wide pause: the subtitle is the reason, who (only when a person paused), then what clears it. Run counts and hard
// off are secondary chips.
function pauseChips(state: EngineState, s: EngineStatus, all: EngineStatus["pauses"][number], at: { now: number; timeZone: string | undefined; tr: Translate }): Part {
  const { now, timeZone, tr } = at;
  const stopped = all.stopped?.length ?? 0;
  const n = s.counts.runs;
  const name = all.by === "maintainer" ? say(tr, "kit.panel.chips.maintainer", "Maintainer") : all.by;
  const who = all.by === "engine" ? null : say(tr, "kit.panel.chips.pausedBy", `${all.by === "maintainer" ? "Maintainer" : all.by} paused`, { who: name });
  const reason = pauseReasonText(all, tr) ?? (who ? null : say(tr, "kit.panel.chips.pauseManual", "Paused by hand"));
  return {
    subtitle: join([reason, who, clearText(all.until, now, timeZone, tr)]),
    chips: [
      ...(state === "draining" ? [chip("left", say(tr, "kit.panel.chips.runsLeft", `${runs(n)} left`, { count: n }), "muted")] : []),
      ...(state === "no-new" && n > 0 ? [chip("active", say(tr, "kit.panel.chips.runsActive", `${runs(n)} active`, { count: n }), "muted")] : []),
      ...(all.hard ? [chip("hard", say(tr, "kit.panel.chips.hardOff", "Hard off"), "muted")] : []),
      ...(stopped && state === "stopped" ? [chip("stopped", say(tr, "kit.panel.chips.stoppedRuns", `${stopped} stopped ${plural(stopped, "run", "runs")}`, { count: stopped }), "muted")] : []),
    ],
  };
}

// Every allowed provider paused by someone: the subtitle is the first reason and the earliest resume time; each provider with its end is a chip.
function providerPauseChips(s: EngineStatus, now: number, timeZone: string | undefined, tr: Translate): Part {
  const paused = (s.panel?.providers ?? []).filter((x) => x.allowed && x.pause);
  const first = paused[0]?.pause;
  const ends = paused.map((x) => x.pause!.until).filter((u): u is string => typeof u === "string").sort();
  const reason = (first && pauseReasonText(first, tr)) ?? say(tr, "kit.panel.chips.pauseManual", "Paused by hand");
  return {
    subtitle: join([reason, clearText(ends[0] ?? null, now, timeZone, tr)]),
    chips: paused.map((x) => chip(`provider:${x.name}`, `${x.name} ${untilText(x.pause!.until, now, tr, timeZone)}`, "muted")),
  };
}

// Every allowed provider out for quota: the subtitle is the reason and the earliest resume time; each provider's usage is a chip.
function quotaChips(s: EngineStatus, now: number, timeZone: string | undefined, tr: Translate): Part {
  const out = (s.panel?.providers ?? []).filter((x) => x.allowed && quotaOut(x));
  const resumes = out.map((x) => (x.pause && typeof x.pause.until === "string" ? x.pause.until : x.status?.resetsAt)).filter((t): t is string => !!t).sort()[0];
  return {
    subtitle: join([quotaPauseText(out.map((x) => x.name), tr), resumes ? clearText(resumes, now, timeZone, tr) : null]),
    chips: out.map((x) => chip(`quota:${x.name}`, quotaText(x, tr), "muted", "Gauge")),
  };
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
