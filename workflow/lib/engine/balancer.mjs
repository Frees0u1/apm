// Provider load balancer. Admission (admit.mjs) calls it for a new run of a role with several providers, and the supervisor
// (supervisor-agent.mjs) for a new supervisor agent that has no provider to keep; both only when `balancer.enabled`.
//
// pickProvider() chooses which provider the next agent should use from a list of candidate targets (a role's providers
// in a mixed profile, the supervisor's, any role or scenario). It is pure: it reads the usage cache and a load map and
// returns the choice with the reasons, so a caller can log it and a test can pin it.
//
//   1. A candidate is excluded when it is paused, when the quota guard puts it over its threshold (the same check
//      admission uses, `startWork` honoured), or when `isAvailable` says no.
//   2. Each remaining candidate scores `headroom - loadWeight * load`. headroom is 100 minus the highest used percent of
//      its session windows (a fully used weekly window excludes it); unknown usage counts as `unknownHeadroom`.
//      load is the number of agents the candidate runs now (`load[target]`), divided by its `capacity[target]` (default 1).
//   3. The highest score wins. A tie goes to the earlier candidate, so the profile's order stays the preference.
import { roleProviders } from "../providers.mjs";
import { quotaCheck, quotaSettingsFor, usageFor, isLongWindow } from "./quota.mjs";
import { ownsTarget } from "./runs.mjs";

// Running runs per provider target (any role), the balancer's load.
export const loadOf = (runs = []) => runs.filter((r) => ownsTarget(r) && r.provider).reduce((m, r) => ({ ...m, [r.provider]: (m[r.provider] ?? 0) + 1 }), {});

// Whether admission balances this role: `balancer.enabled` and more than one provider to choose from. A single-provider
// profile (claude-only, agy-only, ...) never balances, whatever the flag says.
export const balancing = (config, role) => Boolean(config.balancer?.enabled) && roleProviders(config, role).length > 1;

export const DEFAULT_BALANCER = { loadWeight: 10, unknownHeadroom: 50 };

// Highest used percent over the session windows; null when usage is unknown.
function usedPercent(config, usage, target, now) {
  const u = usageFor(config, usage, target, now);
  if (!u) return null;
  const session = u.windows.filter((w) => !isLongWindow(w));
  return session.length ? Math.max(...session.map((w) => w.usedPct)) : 0;
}

// opts: { config, usage, candidates: string[], load?: {target: n}, capacity?: {target: n}, paused?: Iterable<string>,
//   startWork?: boolean, isAvailable?: (target) => boolean, loadWeight?, unknownHeadroom?, now? }
// Returns { target: string|null, reason, ranked: [{ target, score, headroom, load, excluded?: string }] }.
export function pickProvider(opts) {
  const { config = {}, usage = null, candidates = [], load = {}, capacity = {}, startWork = true, isAvailable, now = Date.now() } = opts;
  const loadWeight = opts.loadWeight ?? config.balancer?.loadWeight ?? DEFAULT_BALANCER.loadWeight;
  const unknownHeadroom = opts.unknownHeadroom ?? config.balancer?.unknownHeadroom ?? DEFAULT_BALANCER.unknownHeadroom;
  const paused = new Set(opts.paused || []);
  const ranked = [];
  candidates.forEach((target, order) => {
    const used = usedPercent(config, usage, target, now);
    const headroom = used == null ? unknownHeadroom : Math.max(0, 100 - used);
    const n = load[target] ?? 0;
    const row = { target, order, headroom, load: n, score: headroom - loadWeight * (n / Math.max(1, capacity[target] ?? 1)) };
    const s = quotaSettingsFor(config, target);
    const pct = startWork && s.startWorkPercent != null ? Math.min(s.pausePercent, s.startWorkPercent) : s.pausePercent;
    if (paused.has(target)) row.excluded = "paused";
    else if (s.enabled && quotaCheck(config, usage, target, pct, { now, weeklyPct: s.weeklyAskPercent }).over) row.excluded = "over quota";
    else if (isAvailable && !isAvailable(target)) row.excluded = "unavailable";
    ranked.push(row);
  });
  const live = ranked.filter((r) => !r.excluded).sort((a, b) => b.score - a.score || a.order - b.order);
  const out = [...live, ...ranked.filter((r) => r.excluded)].map(({ order, ...r }) => r);
  if (!live.length) return { target: null, reason: candidates.length ? "no candidate available" : "no candidates", ranked: out };
  const win = live[0];
  return { target: win.target, reason: `${win.target}: ${Math.round(win.headroom)}% headroom, load ${win.load}`, ranked: out };
}
