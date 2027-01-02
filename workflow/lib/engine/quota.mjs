// Usage-based quota from Paseo. Paseo reports each provider account's
// usage windows (`providers.listUsage`, what `paseo usage ls` prints); APM no longer starts provider CLIs to probe.
//
// Every tick with a backend that reports usage, the engine
//   1. writes the report to usage.json in the state directory (what `apm-flow quota` and admission read),
//   2. for each provider the active profile uses with the quota guard on (`quota.enabled`, or per provider
//      `quota.providers.<p>.enabled`), compares each session window with `quota.pausePercent` and each weekly window
//      with `quota.weeklyAskPercent` (or per-provider overrides): over it, the engine writes a provider `pause` runtime
//      entry (by `engine`, reason `quota: …`, until the latest reset of the windows over it); once every window is
//      under its threshold again, the engine removes its own quota pause. A pause the maintainer wrote is never touched.
// Admission reads the same cache (providerStatus): a provider over the threshold, or over `quota.startWorkPercent` for
// new work, is skipped for the next one in the role's list. A report older than USAGE_MAX_AGE_MS, a provider Paseo
// has no usage source for (CodeBuddy, OpenCode), or a failed fetch (status error, or no measured window) counts as unknown:
// available, and never clears a quota pause. Muse is the exception to "Paseo reports it": the Paseo backend fills its
// windows from `muse usage --json` (adapter usageProbe, cached 5 minutes), and unknown when that CLI fails.
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { PROVIDERS, normalizeTargets, parseTarget, resolveProvider, roleProviders } from "../providers.mjs";
import { DISPATCH_ROLES } from "../protocol.mjs";
import { requeueStoppedRuns } from "./control.mjs";
import { usageProviderId } from "./models.mjs";
import { holdsSlot, listRuns } from "./runs.mjs";
import { dismissDecisions } from "./decisions.mjs";
import { isHostLoadPause } from "./host-load.mjs";
import { engineState, stateOf } from "./state/index.mjs";


export const USAGE_MAX_AGE_MS = 60 * 60_000;
export const QUOTA_REASON = "quota:";
// In-flight turn estimate and burst pacing constants (workflow/spec/engine.md, Quota).
export const TURN_ESTIMATE_PCT = 5;
// Learned turn cost: the period of usage history read, the least starts and span of samples that count, the safety
// factor, and the floor of a learned value. The cap is TURN_ESTIMATE_PCT.
export const LEARN_PERIOD_MS = 3 * 60 * 60_000;
export const LEARN_MIN_STARTS = 10;
export const LEARN_MIN_SPAN_MS = 30 * 60_000;
export const LEARN_SAFETY = 1.5;
export const LEARN_FLOOR_PCT = 0.5;
// The run states of a completed turn (`ended` and the report states after it).
const LEARN_DONE = ["ended", "reported", "published", "recorded"];

export function quotaSettingsFor(config, target) {
  const { provider: base } = parseTarget(target);
  const byBase = config.quota?.providers?.[base] || {};
  const byTarget = target !== base ? config.quota?.providers?.[target] || {} : {};
  const g = config.quota || {};
  // Pool, then base provider, then the global key. startWorkPercent may be an explicit null ("use the general
  // threshold"): a null at the pool or base level stops the lookup.
  const first = (key) => [byTarget[key], byBase[key], g[key]].find((v) => v !== undefined);
  return {
    enabled: Boolean(first("enabled")),
    pausePercent: first("pausePercent") ?? 90,
    startWorkPercent: first("startWorkPercent") ?? null,
    weeklyAskPercent: first("weeklyAskPercent") ?? 98,
  };
}

// Guarded targets whose weeklyAskPercent is below pausePercent (used by `apm-flow doctor` to warn about the migration
// from weekly ask to weekly pause).
export function lowWeeklyThresholdTargets(config, targets) {
  return targets.flatMap((t) => {
    const s = quotaSettingsFor(config, t);
    return s.weeklyAskPercent < s.pausePercent ? [{ target: t, weeklyAskPercent: s.weeklyAskPercent, pausePercent: s.pausePercent }] : [];
  });
}

// The two thresholds of the board's provider card for one target, with the layer that gives each value: own (the
// target key), base (a pool that uses its base key), global (quota.<field>), kit (the default) or override (a runtime
// override on the key that gives the value). config.v2.quotaSources (loadConfig) names the layer of each quota key.
export function quotaThresholdsFor(config, target) {
  const s = quotaSettingsFor(config, target);
  const { provider: base } = parseTarget(target);
  const layers = config.v2?.quotaSources ?? {};
  const sourceOf = (field) => {
    const levels = target === base ? [[target, "own"]] : [[target, "own"], [base, "base"]];
    const level = levels.find(([k]) => config.quota?.providers?.[k]?.[field] !== undefined);
    const layer = layers[level ? `quota.providers.${level[0]}.${field}` : `quota.${field}`];
    if (layer?.layer === "runtime") return { kind: "override", until: iso(layer.until) };
    if (level) return level[1] === "base" ? { kind: "base", key: base } : { kind: "own" };
    return { kind: layer ? "global" : "kit" };
  };
  return { enabled: s.enabled, pausePercent: s.pausePercent, weeklyAskPercent: s.weeklyAskPercent, source: { pausePercent: sourceOf("pausePercent"), weeklyAskPercent: sourceOf("weeklyAskPercent") } };
}

const iso = (t) => (t ? new Date(t).toISOString().replace(/\.\d+Z$/, "Z") : null);

// Paseo's listUsage payload -> { v, at, providers: { <paseo id>: { status, fetchedAt, windows: [{ id, label, usedPct,
// resetsAt }], error } } }.
export function normalizeUsage(payload, now = Date.now()) {
  const providers = {};
  for (const p of payload?.providers || []) {
    if (!p?.providerId) continue;
    providers[p.providerId] = {
      status: p.status ?? null,
      fetchedAt: p.fetchedAt ?? payload.fetchedAt ?? null,
      windows: (p.windows || []).map((w) => ({ id: w.id, label: w.label ?? w.id, usedPct: typeof w.usedPct === "number" ? w.usedPct : typeof w.remainingPct === "number" ? 100 - w.remainingPct : null, resetsAt: w.resetsAt ?? null })),
      ...(typeof p.plan === "string" && p.plan ? { plan: p.plan } : {}),
      error: p.error ?? null,
    };
  }
  return {
    v: 1,
    at: new Date(now).toISOString(),
    providers,
    ...(payload?.manualRefreshAt && Object.keys(payload.manualRefreshAt).length ? { manualRefreshAt: payload.manualRefreshAt } : {}),
    // The CLI usage reads of the last ticks ({ at, entry } per provider), so a tick in a new process keeps the 5 minute TTL.
    ...(payload?.cliUsage && Object.keys(payload.cliUsage).length ? { cliUsage: payload.cliUsage } : {}),
  };
}

// `dir`: the state directory or a state.
export const readUsage = (dir) => stateOf(dir).doc("usage").get();
export const writeUsage = (dir, usage) => stateOf(dir).doc("usage").set(usage);

// The target provider's own usage observation timestamp, without falling back to the tick write time `usage.at`.
export function providerFetchedAt(usage, target) {
  const base = parseTarget(target).provider;
  return usage?.providers?.[usageProviderId(base)]?.fetchedAt ?? null;
}

// Whether a usage window ({ id, label }) belongs to a quotaGroup: its id or label names one of the group's words.
export function groupMatcher(group) {
  const words = String(group).toLowerCase().split("-");
  return (w) => words.some((g) => `${w.id} ${w.label}`.toLowerCase().includes(g));
}

// The pool of provider `name` whose quotaGroup a window belongs to (the first match), or null when the provider has no pool for it.
export function poolOfWindow(config, name, w) {
  const pools = Object.keys({ ...(PROVIDERS[name]?.pools || {}), ...(config.providers?.[name]?.pools || {}) });
  for (const pool of pools) {
    let group = null;
    try {
      group = resolveProvider(config, `${name}:${pool}`).quotaGroup ?? null;
    } catch (e) {
      ignore("a pool that does not resolve has no quota group", e);
    }
    if (group && groupMatcher(group)(w)) return pool;
  }
  return null;
}

// The windows that apply to one APM target ("claude", "agy:gemini"): its Paseo provider's, narrowed for a pool with a
// quotaGroup to the windows naming it. null when unknown (no report, no source, a failed fetch, no measured window, or
// too old).
export function usageFor(config, usage, target, now = Date.now()) {
  const base = parseTarget(target).provider;
  const u = usage?.providers?.[usageProviderId(base)];
  if (!u || u.status === "unavailable" || u.status === "error") return null;
  const at = Date.parse(u.fetchedAt || usage.at);
  if (!(now - at < USAGE_MAX_AGE_MS)) return null;
  const measured = u.windows.filter((w) => typeof w.usedPct === "number");
  if (!measured.length) return null;
  let windows = measured.filter((w) => !(w.resetsAt && Date.parse(w.resetsAt) <= now));
  let group = null;
  try {
    group = resolveProvider(config, target).quotaGroup ?? null;
  } catch (e) {
    ignore("an unknown provider has no quota group: all measured windows apply", e);
  }
  if (group) {
    const matchesGroup = groupMatcher(group);
    const mine = windows.filter(matchesGroup);
    if (mine.length || measured.some(matchesGroup)) windows = mine;
    else if (u.windows.some(matchesGroup)) return null;
  }
  return { windows, fetchedAt: u.fetchedAt || usage.at, error: u.error, plan: u.plan ?? null };
}

// Weekly windows use quota.weeklyAskPercent as their pause threshold (100% by default in quotaCheck when weeklyPct is omitted).
export const isLongWindow = (w) => /week|\b7d\b|seven.?day/i.test(`${w.id} ${w.label}`);
// Model-specific Claude Fable weekly window ("weekly_model_fable", "Weekly · Fable").
export const isFableWindow = (w) => /fable/i.test(`${w.id ?? ""} ${w.label ?? ""}`);


function targetModelsText(resolved) {
  return [...Object.values(resolved.tiers || {}), ...Object.values(resolved.models || {}).flat()]
    .filter((v) => typeof v === "string")
    .join(" ")
    .toLowerCase();
}

function targetUsesFable(config, target) {
  try {
    return /\bfable\b|fable/i.test(targetModelsText(resolveProvider(config, target)));
  } catch (e) {
    ignore("an unknown provider does not bill to Fable", e);
    return false;
  }
}

function quotaGroupOf(config, target) {
  if (!target) return null;
  try {
    const resolved = resolveProvider(config, target);
    if (resolved.quotaGroup) return resolved.quotaGroup;
    const { provider: base, pool } = parseTarget(target);
    if (pool) return null;
    const poolNames = Object.keys({ ...(PROVIDERS[base]?.pools || {}), ...(config.providers?.[base]?.pools || {}) });
    if (!poolNames.length) return null;
    // Resolve a bare pooled target (such as "agy") to the pool whose quotaGroup matches its default tiers/models.
    const modelsText = targetModelsText(resolved);
    for (const name of poolNames) {
      const g = resolveProvider(config, `${base}:${name}`).quotaGroup ?? null;
      if (g && String(g).toLowerCase().split("-").some((w) => modelsText.includes(w))) return g;
    }
    return "*";
  } catch (e) {
    ignore("an unknown provider has no quota group", e);
    return null;
  }
}

// Whether two targets share the same quota pool: same base provider and same resolved quotaGroup (isolates pools such
// as agy:gemini vs agy:claude-gpt, while mapping a bare pooled base like "agy" to its default tier's pool).
export function sameQuotaPool(config, a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (parseTarget(a).provider !== parseTarget(b).provider) return false;
  const ga = quotaGroupOf(config, a);
  const gb = quotaGroupOf(config, b);
  return ga === gb || ga === "*" || gb === "*";
}

// The cost of one turn in one quota pool, learned from the usage history: the rise of the pool's session windows over the
// last LEARN_PERIOD_MS divided by the same-pool run starts in the same sample intervals (a ratio of sums), times
// LEARN_SAFETY, within LEARN_FLOOR_PCT and TURN_ESTIMATE_PCT. With too little history the cost is TURN_ESTIMATE_PCT.
// `usage` names the windows of the pool (usageFor); `history` is readUsageHistory. -> { pct, source, starts, rise, hours }
export function learnedTurnEstimate(config, usage, target, runs, { history = null, now = Date.now() } = {}) {
  const fallback = { pct: TURN_ESTIMATE_PCT, source: "default", starts: 0, rise: 0, hours: 0 };
  const u = history ? usageFor(config, usage, target, now) : null;
  if (!u) return fallback;
  const samples = history.providers?.[usageProviderId(parseTarget(target).provider)]?.windows || {};
  // Only turns that completed count: a failed, lost, cancelled or unfinished run has no full cost in the rise.
  const turns = (runs || [])
    .filter((r) => LEARN_DONE.includes(r.state) && r.times?.started && r.times?.ended && sameQuotaPool(config, r.provider, target))
    .map((r) => ({ started: Date.parse(r.times.started), ended: Date.parse(r.times.ended) }))
    .filter((t) => Number.isFinite(t.started) && Number.isFinite(t.ended));
  let best = null;
  for (const w of u.windows) {
    if (isLongWindow(w)) continue;
    const list = (samples[w.id] || []).filter((s) => s.at > now - LEARN_PERIOD_MS && s.at <= now).sort((a, b) => a.at - b.at);
    if (list.length < 2 || list[list.length - 1].at - list[0].at < LEARN_MIN_SPAN_MS) continue;
    // A turn counts when it ended by the last sample, so its whole cost is in the rise.
    const starts = turns.filter((t) => t.ended <= list[list.length - 1].at).map((t) => t.started);
    let rise = 0;
    let count = 0;
    for (let i = 1; i < list.length; i++) {
      rise += Math.max(0, list[i].usedPercent - list[i - 1].usedPercent);
      count += starts.filter((t) => t > list[i - 1].at && t <= list[i].at).length;
    }
    if (count < LEARN_MIN_STARTS) continue;
    const pct = Math.min(TURN_ESTIMATE_PCT, Math.max(LEARN_FLOOR_PCT, (rise / count) * LEARN_SAFETY));
    if (!best || pct > best.pct) best = { pct, source: "learned", starts: count, rise, hours: (list[list.length - 1].at - list[0].at) / 3_600_000 };
  }
  return best || fallback;
}

// A read covers a turn only if it is strictly later than the start. With `history` (a value or a function, as
// readUsageHistory returns it) each turn costs the learned estimate of the pool, else TURN_ESTIMATE_PCT.
export function runningTurnEstimate(config, usage, target, runs, { excludeRun = null, history = null, now = Date.now() } = {}) {
  const read = providerFetchedAt(usage, target);
  const fetched = Date.parse(read);
  let started = 0;
  let pending = 0;
  for (const run of runs || []) {
    if (excludeRun && run.run === excludeRun) continue;
    if (!sameQuotaPool(config, run.provider, target)) continue;
    if (run.times?.started) {
      if (!(fetched > Date.parse(run.times.started))) started++;
    } else if (holdsSlot(run)) pending++;
  }
  const turn = learnedTurnEstimate(config, usage, target, runs, { history: resolveVal(history), now });
  const perTurn = round1(turn.pct);
  return { read, started, pending, perTurn, source: turn.source, learned: turn, pct: round1((started + pending) * turn.pct) };
}

const round1 = (n) => Math.round(n * 10) / 10;

// The label of the first window in a list, or null.
const firstLabelOf = (windows) => {
  if (!Array.isArray(windows) || !windows.length) return null;
  return windows[0]?.label ?? null;
};

// Effective threshold for one window of a target: session windows use `pct`, weekly windows use `weeklyPct`
// (except Claude Fable weekly windows, which stay at 100 unless the target bills to Fable).
export function windowLimit(config, target, w, pct, weeklyPct = 100) {
  if (!isLongWindow(w)) return pct;
  const useFableWeekly = weeklyPct < 100 && targetUsesFable(config, target);
  return isFableWindow(w) && !useFableWeekly ? 100 : weeklyPct;
}

// { over, used, pct, resetsAt, window, detail } for a target against a threshold (percent used), over its session windows
// (and weekly windows against weeklyPct, default 100); detail still names every window. When estimate is supplied and
// only usedPct + estimate crosses pct on a session window, returns over: true, estimated: true, resetsAt: null.
// The fifth argument accepts either a numeric timestamp `now` or `{ now, weeklyPct, estimate }`.
// window names the first window over the threshold, or null.
export function quotaCheck(config, usage, target, pct, nowOrOpts = Date.now()) {
  const opts = typeof nowOrOpts === "object" && nowOrOpts !== null ? nowOrOpts : { now: nowOrOpts };
  const { now = Date.now(), weeklyPct = 100, estimate = null } = opts;
  const u = usageFor(config, usage, target, now);
  if (!u) return { over: false, used: null, pct, resetsAt: null, window: null, detail: "usage unknown" };
  const limitOf = (w) => windowLimit(config, target, w, pct, weeklyPct);
  const over = u.windows.filter((w) => w.usedPct >= limitOf(w));
  const shown = u.windows.map((w) => `${w.label} ${Math.round(w.usedPct)}%`).join(", ") || "no windows";
  if (over.length) {
    const resets = over.map((w) => Date.parse(w.resetsAt)).filter(Number.isFinite);
    const resetsAt = resets.length === over.length ? Math.max(...resets) : null;
    return { over: true, used: Math.max(...over.map((w) => w.usedPct)), pct: limitOf(over[0]), resetsAt, window: firstLabelOf(over), windowUsed: over[0].usedPct, detail: `${over.map((w) => `${w.label} ${Math.round(w.usedPct)}% >= ${limitOf(w)}%`).join(", ")}${resetsAt ? `, resets ${iso(resetsAt)}` : ""}` };
  }
  if (estimate) {
    const next = estimate.perTurn ?? TURN_ESTIMATE_PCT;
    const total = estimate.pct + next;
    const estOver = u.windows.filter((w) => !isLongWindow(w) && w.usedPct + total >= pct);
    if (estOver.length) {
      const used = Math.max(...estOver.map((w) => w.usedPct));
      const l = estimate.learned;
      const cost = estimate.source === "learned" ? ` (${next}%/turn, learned: ${l.starts} starts +${round1(l.rise)}% in ${round1(l.hours)}h)` : ` (${next}%/turn, default)`;
      const detail = `read ${estimate.read ?? "time unknown"}, measured ${used}%, ${estimate.started} turns, ${estimate.pending} pending, estimate ${estimate.pct}%${cost} + next ${next}% = ${round1(used + total)}% >= ${pct}%. This wait clears by itself`;
      return { over: true, estimated: true, used, pct, resetsAt: null, window: firstLabelOf(estOver), detail };
    }
  }
  return { over: false, used: Math.max(0, ...u.windows.filter((w) => !isLongWindow(w)).map((w) => w.usedPct)), pct, resetsAt: null, window: null, detail: shown };
}

// Whether the usage of a pool is known and below its pause thresholds: the provider shows quota left. Unknown usage and a
// provider with no windows are not "available" (the same test as the `fresh` option of a quota card).
export function usageAvailable(config, usage, target, now = Date.now()) {
  const s = quotaSettingsFor(config, target);
  const check = quotaCheck(config, usage, target, s.pausePercent, { now, weeklyPct: Math.min(s.pausePercent, s.weeklyAskPercent) });
  return !(check.over || check.detail === "usage unknown" || check.detail === "no windows");
}

// The providerStatus admit() calls: unavailable when the guard is on and a window is over the threshold (for a new
// implementation, the lower of it and quota.startWorkPercent). Under admission: true, also applies the running-turn
// estimate (skipped for resumeRun).
const resolveVal = (v) => (typeof v === "function" ? v() : v);

const quotaFieldsOf = (c) => ({
  window: c.window ?? null,
  percent: c.used ?? null,
  threshold: c.pct ?? null,
  resetsAt: c.resetsAt ? new Date(c.resetsAt).toISOString() : null,
});
const emptyQuotaFields = { window: null, percent: null, threshold: null, resetsAt: null };
export function usageProviderStatus(config, usage, now = Date.now(), { runs = null, blocked = null, history = null } = {}) {
  return (target, { startWork = false, admission = false, resumeRun = null } = {}) => {
    const s = quotaSettingsFor(config, target);
    if (!s.enabled) return { available: true, detail: "guard off", ...emptyQuotaFields };
    const pct = startWork && s.startWorkPercent != null ? Math.min(s.pausePercent, s.startWorkPercent) : s.pausePercent;
    const runList = admission ? resolveVal(runs) ?? [] : null;
    const estimate = runList ? runningTurnEstimate(config, usage, target, runList, { excludeRun: resumeRun, history, now }) : null;
    const c = quotaCheck(config, usage, target, pct, { now, weeklyPct: s.weeklyAskPercent, estimate });
    if (c.estimated && estimate.started) blocked?.add(target);
    if (c.over) return { available: false, detail: c.detail, ...quotaFieldsOf(c) };
    return { available: true, detail: c.detail, ...emptyQuotaFields };
  };
}

// The quota gate admission applies (usageProviderStatus) over a provider's targets: available when any target is;
// else the blocked target that resets first. null when no participating target names the provider.
export function providerGate(config, usage, targets, now, recoveryStatus) {
  if (!targets.length) return null;
  const st = targets.map((t) => {
    const recovery = recoveryStatus(t);
    if (recovery.hard) return { ...recovery, pausePercent: null };
    const s = quotaSettingsFor(config, t);
    if (!s.enabled) return { available: true, detail: "guard off", pausePercent: null, resetsAt: null };
    const c = quotaCheck(config, usage, t, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent });
    return { available: !c.over, detail: c.detail, pausePercent: s.pausePercent, resetsAt: c.resetsAt };
  });
  const open = st.find((s) => s.available);
  const blocked = st.filter((s) => !s.available).sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
  const s = open ?? blocked;
  const probed = !open && s.kind === "probe";
  const probe = probed ? { probe: s.probe } : {};
  const kind = probed ? "probe" : "threshold";
  return { available: Boolean(open), kind: open ? null : kind, detail: s.detail ?? null, pausePercent: s.pausePercent ?? null, resetsAt: s.resetsAt ? new Date(s.resetsAt).toISOString() : null, ...probe };
}

// Every provider target the active profile uses, for any role. Normalized like `allParticipatingTargets`: a bare
// base is redundant next to the same base's pools, so quota pauses track per pool.
export const profileProviders = (config) => normalizeTargets(DISPATCH_ROLES.flatMap((r) => roleProviders(config, r)));

// The targets `apm-flow pause` arms for automatic resume besides the usage windows: recorded rejections still in
// force, suspended runs' pools and the engine's own quota pauses of providers.
export const heldQuotaTargets = (dir, store) => [
  ...Object.entries(stateOf(dir).doc("quota-rejections").get({})).filter(([, v]) => v?.retryAt > Date.now()).map(([k]) => k),
  ...listRuns(dir).filter((x) => x.state === "suspended" && x.suspension?.pool).map((r) => r.suspension.pool),
  ...store.runtime({ kind: "pause" }).filter((x) => x.by === "engine" && String(x.reason || "").startsWith("quota:") && x.provider).map((e) => e.provider),
];

// The targets of the profile whose usage window is at its pause threshold now.
export const overQuotaTargets = (config, usage, now = Date.now()) => profileProviders(config).filter((t) => {
  const s = quotaSettingsFor(config, t);
  return s.enabled && quotaCheck(config, usage, t, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent }).over;
});

const isQuotaPause = (e, target) => e.kind === "pause" && e.provider === target && e.by === "engine" && String(e.reason || "").startsWith(QUOTA_REASON);

// Writes and clears the engine's quota pauses from a usage report. Returns [{ provider, action: "pause"|"clear",
// detail }].
export function syncQuotaPauses(config, store, usage, now = Date.now()) {
  if (!store) return [];
  const out = [];
  const entries = store.runtime();
  for (const target of profileProviders(config)) {
    const s = quotaSettingsFor(config, target);
    const mine = entries.filter((e) => isQuotaPause(e, target));
    const c = s.enabled ? quotaCheck(config, usage, target, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent }) : { over: false, detail: "guard off" };
    if (c.over) {
      const reason = `${QUOTA_REASON} ${c.detail}`;
      const until = c.resetsAt ? new Date(c.resetsAt).toISOString() : undefined;
      if (mine.some((e) => (e.until ?? null) === (until ?? null))) continue;
      // Only when no other pause of the provider stands: a maintainer's pause is theirs.
      if (entries.some((e) => e.kind === "pause" && e.provider === target && !isQuotaPause(e, target))) continue;
      const cause = { kind: "quota", providers: [target], ...(c.window ? { window: c.window } : {}), ...(Number.isFinite(c.windowUsed) ? { usedPct: Math.round(c.windowUsed) } : {}), ...(Number.isFinite(c.pct) ? { limitPct: c.pct } : {}) };
      store.addRuntime({ kind: "pause", provider: target, until, reason, cause, by: "engine" }, { replace: (e) => isQuotaPause(e, target), by: "engine", replaceReason: "quota changed" });
      out.push({ provider: target, action: "pause", detail: c.detail });
    } else if (mine.length && c.detail !== "usage unknown") {
      store.removeRuntime((e) => isQuotaPause(e, target), { by: "engine", reason: "quota reset" });
      out.push({ provider: target, action: "clear", detail: c.detail });
    }
  }
  return out;
}

// The engine's own dispatch-wide quota pause (no provider): written by syncEngineQuotaPause.
export const isEngineQuotaDispatchPause = (e) => e?.kind === "pause" && !e.provider && e.by === "engine" && String(e.reason || "").startsWith(QUOTA_REASON);

const ENGINE_PAUSE_DOC = "engine-quota-pause";

// Pauses the whole engine (`noNew`: nothing new starts; in-flight runs, merges and cleanup go on) while every provider of
// the profile has the engine's quota pause. It lifts when one provider recovers, or at the earliest provider reset (the
// entry's `until`). The maintainer's resume before that time is respected: no new automatic pause until then (until the
// condition stops holding, when the pause had no end). A maintainer's dispatch-wide pause is never replaced or removed.
// State doc `engine-quota-pause`: { id, until } of the entry written, { suppressUntil | suppressOpen } after a resume.
// Returns { action: "pause"|"clear", detail } or null.
export function syncEngineQuotaPause(engine, now = engine.now?.() ?? Date.now()) {
  const store = engine.store;
  if (!store) return null;
  const doc = engineState(engine).doc(ENGINE_PAUSE_DOC);
  const saved = doc.get({}) || {};
  const entries = store.runtime({ kind: "pause" });
  const providers = profileProviders(engine.config);
  const held = providers.map((t) => entries.find((e) => isQuotaPause(e, t)));
  const all = providers.length > 0 && held.every(Boolean);
  const mine = entries.find(isEngineQuotaDispatchPause);
  const ends = held.filter(Boolean).map((e) => (typeof e.until === "string" ? Date.parse(e.until) : NaN));
  const until = all && ends.every(Number.isFinite) ? new Date(Math.min(...ends)).toISOString() : undefined;
  const events = engineState(engine).events;
  if (mine) {
    // The end differs from the one the engine wrote: the maintainer extended it, so it is theirs now.
    if (saved.id === mine.id && (saved.until ?? null) !== (mine.until ?? null)) return null;
    if (!all) {
      store.removeRuntime((e) => e.id === mine.id, { by: "engine", reason: "quota recovered" });
      doc.set({});
      events.append({ kind: "engine.quota_resume", pauseId: mine.id }, now);
      return { action: "clear", detail: "a provider has quota again" };
    }
    if ((mine.until ?? null) === (until ?? null)) return null;
  } else {
    // Another dispatch-wide pause stands (a maintainer's): it is theirs.
    // The engine's host load pause is not "another" pause: the quota pause below replaces it, because it holds more.
    const other = entries.some((e) => !e.provider && !isHostLoadPause(e));
    let next = saved;
    if (saved.id) {
      // We wrote it and it is gone. A maintainer's pause replaced it: nothing to hold back. Past its end it lapsed.
      // Before its end, or with no end, and no other pause: the maintainer resumed.
      const lapsed = saved.until && Date.parse(saved.until) <= now;
      next = other || lapsed ? {} : saved.until ? { suppressUntil: saved.until } : { suppressOpen: true };
    }
    if (!all) next = {};
    if (JSON.stringify(next) !== JSON.stringify(saved)) doc.set(next);
    if (!all || other) return null;
    if (next.suppressOpen || (next.suppressUntil && Date.parse(next.suppressUntil) > now)) return null;
  }
  const detail = `every provider of the profile is quota-paused (${providers.join(", ")})`;
  const entry = store.addRuntime({ kind: "pause", noNew: true, until, reason: `${QUOTA_REASON} ${detail}`, cause: { kind: "quota", providers }, by: "engine" }, { replace: (e) => e.id === mine?.id || isHostLoadPause(e), by: "engine", replaceReason: "quota changed" });
  doc.set({ id: entry.id, ...(until ? { until } : {}) });
  events.append({ kind: "engine.quota_pause", pauseId: entry.id, until: until ?? null, providers }, now);
  return { action: "pause", detail };
}

// Arms and auto-lifts maintainer pauses created with auto-resume on (`autoResumeOnQuota: true`) when observed quota
// exhaustion recovers. A pause written before the field existed has it empty, and empty counts as off: only a pause
// the maintainer explicitly armed can lift itself.
export function syncManualQuotaPauses(engine, usage, now = engine.now?.() ?? Date.now()) {
  if (!engine.store) return [];
  const entries = engine.store.runtime({ kind: "pause" });
  const manual = entries.filter((e) => e.by !== "engine" && e.autoResumeOnQuota === true);
  if (!manual.length) return [];
  const rejections = engineState(engine).doc("quota-rejections").get({});
  const suspendedPools = new Set(listRuns(engineState(engine), { state: "suspended" }).map((r) => r.suspension?.pool).filter(Boolean));
  const engineQuotaPools = new Set(entries.filter((e) => e.by === "engine" && String(e.reason || "").startsWith(QUOTA_REASON)).map((e) => e.provider).filter(Boolean));
  const activeRejected = new Set(Object.entries(rejections).filter(([, v]) => v?.retryAt > now).map(([k]) => k));
  const overInUsage = new Set();
  for (const target of profileProviders(engine.config)) {
    const s = quotaSettingsFor(engine.config, target);
    if (s.enabled && quotaCheck(engine.config, usage, target, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent }).over) overInUsage.add(target);
  }
  const exhaustedNow = [...new Set([...suspendedPools, ...engineQuotaPools, ...activeRejected, ...overInUsage])];
  const out = [];
  for (const entry of manual) {
    const scopeTargets = entry.provider ? exhaustedNow.filter((t) => t === entry.provider || t.startsWith(`${entry.provider}:`)) : exhaustedNow;
    const nextTargets = [...new Set([...(entry.quotaTargets || []), ...scopeTargets])];
    const nextArmed = Boolean(entry.quotaArmed || nextTargets.length > 0);
    if (nextTargets.length !== (entry.quotaTargets || []).length || nextArmed !== Boolean(entry.quotaArmed)) {
      engine.store.addRuntime({ ...entry, quotaArmed: nextArmed, quotaTargets: nextTargets }, { replace: (x) => x.id === entry.id });
    }
    if (!nextArmed || !nextTargets.length) continue;
    const allRecovered = nextTargets.every((t) => {
      if (activeRejected.has(t) || suspendedPools.has(t) || engineQuotaPools.has(t)) return false;
      const s = quotaSettingsFor(engine.config, t);
      if (!s.enabled) return true;
      const c = quotaCheck(engine.config, usage, t, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent });
      return !c.over && c.detail !== "usage unknown";
    });
    if (!allRecovered) continue;
    engine.store.removeRuntime((x) => x.id === entry.id, { by: "engine", reason: "quota recovered" });
    engineState(engine).events.append({ kind: "engine.auto_resume", pauseId: entry.id, quotaTargets: nextTargets }, now);
    if (Array.isArray(entry.stopped) && entry.stopped.length) {
      requeueStoppedRuns(engine.dir, entry.stopped, { state: engine.state, by: "engine", now });
    }
    out.push({ pauseId: entry.id, quotaTargets: nextTargets });
  }
  return out;
}

// Usage history (docs/design.md 9.2a): a 12-hour list of readings for each window of each provider, what the panel's
// burn speed (shared/burn-rate.ts currentSpeed) is computed from.
export const SAMPLE_EVERY_MS = 5 * 60_000;
export const KEEP_MS = 12 * 60 * 60_000;

// { v: 1, providers: { <paseo id>: { fetchedAt, plan?, windows: { <window id>: [{ at, usedPercent }] } } } }; a missing or
// corrupt doc reads as empty. `plan` is the account plan the provider's report named when the samples were stored.
// The valid samples of one window's stored list (anything else, a malformed entry or a non-list, is dropped).
const validSamples = (list) => (Array.isArray(list) ? list.filter((s) => Number.isFinite(s?.at) && typeof s.usedPercent === "number" && Number.isFinite(s.usedPercent)) : []);

export function readUsageHistory(dir) {
  try {
    const doc = stateOf(dir).doc("usage-history").get(null);
    if (!(doc && doc.v === 1 && doc.providers && typeof doc.providers === "object")) return { v: 1, providers: {} };
    const providers = {};
    for (const [id, p] of Object.entries(doc.providers)) {
      if (!p || typeof p !== "object" || !p.windows || typeof p.windows !== "object") continue;
      const windows = {};
      for (const [wid, list] of Object.entries(p.windows)) windows[wid] = validSamples(list);
      providers[id] = { ...p, windows };
    }
    return { v: 1, providers };
  } catch (e) {
    ignore("an unreadable usage history reads as empty", e);
    return { v: 1, providers: {} };
  }
}

// Adds one sample per measured window of every provider whose report is new (fetchedAt changed) and whose last sample
// is at least SAMPLE_EVERY_MS old. A sample's `at` is the report's fetchedAt, the time of the reading. Samples older
// than KEEP_MS are dropped; a window whose usage fell (a reset) starts again. When a new report names a plan different
// from the stored plan (both sides name one), the provider's samples are dropped first: the history of one provider
// never holds samples from two account plans. A missing plan on either side is not a switch. A report that is not
// new (same fetchedAt, or status error or unavailable) never counts as a switch. Returns the history it wrote.
export function recordUsageHistory(state, usage, now = Date.now()) {
  const history = readUsageHistory(state);
  const providers = {};
  for (const [id, u] of Object.entries(usage?.providers || {})) {
    const prev = history.providers[id];
    const fetched = Date.parse(u?.fetchedAt);
    const isNew = Number.isFinite(fetched) && u.fetchedAt !== prev?.fetchedAt && u.status !== "unavailable" && u.status !== "error";
    const switched = isNew && typeof u?.plan === "string" && u.plan !== "" && typeof prev?.plan === "string" && prev.plan !== "" && u.plan !== prev.plan;
    const windows = {};
    if (!switched) {
      for (const [wid, list] of Object.entries(prev?.windows || {})) {
        const kept = list.filter((s) => s.at > now - KEEP_MS);
        if (kept.length) windows[wid] = kept;
      }
    }
    if (isNew) {
      for (const w of u.windows || []) {
        if (typeof w.usedPct !== "number" || w.id == null) continue;
        const list = windows[w.id] || [];
        const last = list[list.length - 1];
        const reset = last && w.usedPct < last.usedPercent;
        if (last && !reset && fetched - last.at < SAMPLE_EVERY_MS) continue;
        windows[w.id] = [...(reset ? [] : list), { at: fetched, usedPercent: w.usedPct }];
      }
    }
    if (Object.keys(windows).length) {
      const fresh = isNew && typeof u?.plan === "string" && u.plan !== "" ? u.plan : undefined;
      const kept = typeof prev?.plan === "string" && prev.plan !== "" ? prev.plan : undefined;
      const plan = fresh ?? kept;
      providers[id] = { fetchedAt: isNew ? u.fetchedAt : prev?.fetchedAt ?? u.fetchedAt ?? null, ...(plan !== undefined ? { plan } : {}), windows };
    }
  }
  const next = { v: 1, providers };
  state.doc("usage-history").set(next);
  return next;
}

// The tick step: read usage from the backend that reports it, cache it, sync the pauses. Without such a backend the
// cached report (if fresh) still feeds admission, as it does when the backend has no report (a Paseo daemon
// without the usage RPC). Returns { providers, pauses } or null.
export async function refreshQuota(engine) {
  const now = engine.now();
  const backend = Object.values(engine.backends || {}).find((b) => typeof b.usage === "function");
  const prev = readUsage(engineState(engine));
  const wantedProviders = [...new Set(profileProviders(engine.config).map((t) => usageProviderId(parseTarget(t).provider)))];
  const report = backend ? await backend.usage({ providers: wantedProviders, lastManualRefreshAt: prev?.manualRefreshAt || {}, cliUsage: prev?.cliUsage || {} }) : null;
  const usage = report ? normalizeUsage(report, now) : prev;
  if (report) {
    writeUsage(engineState(engine), usage);
    try {
      recordUsageHistory(engineState(engine), usage, now);
    } catch (e) {
      ignore("a failed usage history write never fails the tick", e);
    }
  }
  const pauses = usage ? syncQuotaPauses(engine.config, engine.store, usage, now) : [];
  const autoResumed = syncManualQuotaPauses(engine, usage, now);
  const dismissed = !engine.dryRun
    ? dismissDecisions(engineState(engine), (d) => d.kind === "quota", "the weekly quota pause replaces this card", now)
    : [];
  if (!report && !autoResumed.length && !dismissed.length) return null;
  return { providers: usage ? Object.keys(usage.providers) : [], pauses, ...(autoResumed.length ? { autoResumed } : {}), ...(dismissed.length ? { dismissed } : {}) };
}

function mergeUsage(prev, next) {
  const manualRefreshAt = { ...prev?.manualRefreshAt, ...next.manualRefreshAt };
  const cliUsage = { ...prev?.cliUsage, ...next.cliUsage };
  return {
    ...next,
    providers: { ...prev?.providers, ...next.providers },
    ...(Object.keys(manualRefreshAt).length ? { manualRefreshAt } : {}),
    ...(Object.keys(cliUsage).length ? { cliUsage } : {}),
  };
}

function overThresholdTargets(config, usage, targets, now) {
  const over = [];
  for (const target of targets) {
    const s = quotaSettingsFor(config, target);
    if (!s.enabled) continue;
    const c = quotaCheck(config, usage, target, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent });
    if (c.over) over.push({ target, detail: c.detail, resetsAt: c.resetsAt });
  }
  return over;
}

// Forces a fresh usage read for one provider (or pool), writes the merged usage.json while keeping prior
// manualRefreshAt, cliUsage and other providers, and checks every matching target against its pausePercent.
function restorationError(config, usage, targets, now) {
  for (const target of targets) {
    const s = quotaSettingsFor(config, target);
    const check = quotaCheck(config, usage, target, s.pausePercent, { now, weeklyPct: Math.min(s.pausePercent, s.weeklyAskPercent) });
    if (check.over || check.detail === "usage unknown" || check.detail === "no windows") return `${target}: ${check.detail}`;
  }
  return null;
}

export async function refreshBlockedUsage(engine, blocked) {
  if (engine.dryRun || !blocked.size) return;
  const now = engine.now();
  const backend = Object.values(engine.backends || {}).find((b) => typeof b.usage === "function");
  if (!backend) return;
  const attempts = engineState(engine).doc("quota-refresh");
  const last = attempts.get({});
  const reports = new Set();
  for (const target of blocked) {
    const base = parseTarget(target).provider;
    const pool = `${base}:${quotaGroupOf(engine.config, target)}`;
    if (now - last[pool] < 60_000) continue;
    last[pool] = now;
    reports.add(base);
  }
  if (!reports.size) return;
  attempts.set(last);
  for (const provider of reports) {
    await refreshProviderUsage({ config: engine.config, dir: engineState(engine), backend, provider, now });
  }
}

function refreshTargets(config, provider) {
  const matched = profileProviders(config).filter((t) => t === provider || t.startsWith(`${provider}:`));
  return matched.length ? matched : [provider];
}

function retainValidReports(next, providers) {
  for (const id of providers) {
    const report = next.providers[id];
    if (!report?.windows.some((w) => w.usedPct != null) || ["error", "unavailable"].includes(report.status)) delete next.providers[id];
  }
}

export async function refreshProviderUsage({ config, dir, backend, provider, restoring = false, now = Date.now() }) {
  if (typeof backend?.usage !== "function") return { refreshed: false, reason: "no usage backend" };
  const targets = refreshTargets(config, provider);
  const providers = [...new Set(targets.map((t) => usageProviderId(parseTarget(t).provider)))];
  const state = stateOf(dir);
  const prev = readUsage(state);
  let report;
  try {
    report = await backend.usage({
      providers,
      force: providers,
      lastManualRefreshAt: prev?.manualRefreshAt || {},
      cliUsage: prev?.cliUsage || {},
    });
  } catch (e) {
    return { refreshed: false, reason: firstLine(e) || "usage fetch failed" };
  }
  if (!report) return { refreshed: false, reason: "no usage report" };
  if (report.forced?.error) return { refreshed: false, reason: firstLine(report.forced.error) };
  const next = normalizeUsage(report, now);
  if (!restoring) retainValidReports(next, providers);
  const usage = mergeUsage(prev, next);
  if (restoring) {
    const reason = restorationError(config, next, targets, now);
    if (reason) return { refreshed: false, reason };
  }
  writeUsage(state, usage);
  try {
    recordUsageHistory(state, usage, now);
  } catch (e) {
    ignore("a failed usage history write never fails provider resume", e);
  }
  if (providers.every((id) => !next.providers[id])) return { refreshed: false, reason: `no usage report for ${provider}` };
  return { refreshed: true, usage, over: overThresholdTargets(config, usage, targets, now) };
}

// One line per provider of the profile, for `apm-flow quota` and `supervisor start`.
export function formatQuota(config, usage, pauses = {}, now = Date.now(), status = usageProviderStatus(config, usage, now)) {
  return profileProviders(config).map((t) => {
    const s = quotaSettingsFor(config, t);
    const c = quotaCheck(config, usage, t, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent });
    const paused = pauses[t] ? ` · paused: ${pauses[t]}` : "";
    const ok = pauses[t] ? "PAUSED" : status(t).available ? "ok    " : "FULL  ";
    return `${ok} ${t.padEnd(14)} ${c.detail} (limit ${s.pausePercent}%${s.enabled ? "" : ", guard off"})${paused}`;
  });
}

// Whether Backlog work may start now ({ ok, note }, what `apm-flow pool` and the engine's Backlog step take): some
// implementer provider is unpaused and under dispatch.backlog.quotaPercent (and quota.startWorkPercent when set) on
// both session windows (including running-turn estimate) and weekly windows, so work already in flight keeps headroom.
// Unknown usage or the guard off: cap only.
export function backlogBudget(config, usage, now = Date.now(), { pausedProviders = {}, runs = null, blocked = null, history = null } = {}) {
  const b = config.dispatch.backlog;
  if (!b.enabled) return { ok: false, note: "dispatch.backlog.enabled is false" };
  const checks = roleProviders(config, "implementer").map((t) => {
    const paused = pausedProviders[t] ?? pausedProviders[parseTarget(t).provider] ?? null;
    if (paused) return { t, ok: false, paused: true, limit: b.quotaPercent, detail: `paused (${paused})` };
    const s = quotaSettingsFor(config, t);
    if (!s.enabled) return { t, ok: true, paused: false, limit: b.quotaPercent, detail: "guard off" };
    const limit = s.startWorkPercent != null ? Math.min(b.quotaPercent, s.pausePercent, s.startWorkPercent) : Math.min(b.quotaPercent, s.pausePercent);
    const estimate = runningTurnEstimate(config, usage, t, runs, { history, now });
    const c = quotaCheck(config, usage, t, limit, { now, weeklyPct: Math.min(limit, s.weeklyAskPercent), estimate });
    if (c.estimated && estimate.started) blocked?.add(t);
    return { t, ok: !c.over, paused: false, limit, detail: c.detail };
  });
  const hit = checks.find((c) => c.ok);
  if (hit) return { ok: true, note: `${hit.t}: ${hit.detail}, below ${hit.limit}% for Backlog work` };
  if (checks.length && checks.every((c) => !c.paused && c.limit === b.quotaPercent)) {
    return { ok: false, note: `every implementer provider at or above ${b.quotaPercent}% (${checks.map((c) => `${c.t}: ${c.detail}`).join("; ")})` };
  }
  return { ok: false, note: `no implementer provider available for Backlog work (${checks.map((c) => `${c.t}: ${c.detail}`).join("; ")})` };
}
