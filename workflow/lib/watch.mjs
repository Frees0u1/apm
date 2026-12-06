// The overseer's wake-up loop and the scheduled report. Both poll GitHub with gh only: zero LLM tokens.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pruneAcks, readAcks } from "./acks.mjs";
import { earliestHoldExpiry, pruneHolds, readHeldKeys } from "./holds.mjs";
import { describeLock, fleetHold } from "./mergelock.mjs";
import { audit, pool } from "./ops.mjs";
import { withMutex } from "./overseer.mjs";
import { isRateLimited, parseRetryAt, rateLimitReason } from "./protocol.mjs";
import { effectiveUsed, expandCommand, filterAgyQuota, parseTarget, quotaExceeded, resolveProvider, roleProviders } from "./providers.mjs";
import { reportedSince, syncLedger } from "./ledger.mjs";
import { endedAgents, parseCommandFor, pidAlive } from "./report.mjs";
import { numbersIn, readJson, stateDir, writeJson } from "./state.mjs";
import { formatSummary, needsUser, scan, summarize } from "./status.mjs";
import { deferredIssues } from "./config/runtime.mjs";

const safeFile = (s) => String(s || "").replace(/[^a-z0-9._-]+/gi, "_");
const quotaFile = (dir, baseProvider) => path.join(dir, `quota-${safeFile(baseProvider)}.json`);
const isoTime = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().replace(/\.\d+Z$/, "Z") : null);
const formatUsage = (q, now = Date.now()) => (!q ? "unreadable" : q.error || q.windows.map((w) => `${w.name} ${effectiveUsed(w, now)}%`).join(", ") || "empty");

export function quotaSettingsFor(config, target) {
  const { provider: base } = parseTarget(target);
  const byBase = config.quota?.providers?.[base] || {};
  const byTarget = target !== base ? config.quota?.providers?.[target] || {} : {};
  return {
    enabled: byTarget.enabled ?? byBase.enabled ?? Boolean(config.quota?.enabled),
    pausePercent: byTarget.pausePercent ?? byBase.pausePercent ?? (config.quota?.pausePercent ?? 90),
  };
}

// Active per-provider runtime cooldowns from dispatch.json (`providerCooldowns`), plus legacy global `cooldownUntil`
// when no per-provider cooldowns are present.
export function readProviderCooldowns(dir, now = Date.now()) {
  const state = readJson(path.join(dir, "dispatch.json"), null);
  const raw = state?.providerCooldowns && typeof state.providerCooldowns === "object" ? state.providerCooldowns : {};
  const cooldowns = {};
  for (const [target, entry] of Object.entries(raw)) {
    const until = Number(entry?.until);
    if (Number.isFinite(until) && until > now) {
      cooldowns[target] = { until, reason: String(entry?.reason || "usage limit reached"), setAt: Number(entry?.setAt) || 0 };
    }
  }
  const legacyRaw = Number(state?.cooldownUntil);
  const legacyUntil = !Object.keys(cooldowns).length && Number.isFinite(legacyRaw) && legacyRaw > now ? legacyRaw : 0;
  return { cooldowns, legacyUntil };
}

// dispatch.json holds the runtime cooldowns. Dispatch, spawn and a detached worker's exit all change it, so every
// change is a read-modify-write under this mutex (the same one-file mutex the ledger uses).
export const STATE_MUTEX = "dispatch.json.lock";

// Runs edit(state) on dispatch.json under the mutex and writes the result; retries for about 2 seconds while another
// process holds it. edit may return false to leave the file as it is. Returns the state, or null when it stayed busy.
export function withDispatchState(dir, edit, { now = Date.now(), retries = 20 } = {}) {
  const file = path.join(dir, "dispatch.json");
  for (let i = 0; i <= retries; i++) {
    const r = withMutex(dir, now, () => {
      const state = readJson(file, null) || { handled: {}, cooldownUntil: 0, providerCooldowns: {}, notified: {} };
      state.providerCooldowns ||= {};
      if (edit(state) !== false) writeJson(file, state);
      return { ok: true, state };
    }, STATE_MUTEX);
    if (!r?.busy) return r.state;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return null;
}

// The cooldown a rate-limited run earns: until the time its output names, else dispatch.cooldownMinutes from now.
export function cooldownEntry(config, texts, now = Date.now()) {
  const at = new Date(now);
  const parsed = texts.map((t) => parseRetryAt(t, at)).find(Boolean);
  const until = parsed && parsed > now ? Math.min(parsed, now + 7 * 24 * 3600_000) : now + config.dispatch.cooldownMinutes * 60_000;
  return { until, reason: rateLimitReason(...texts), setAt: now };
}

// Records a cooldown for `target` when any of the run's texts ends in a rate limit; { target, until, reason } or null.
// The patterns (protocol.mjs RATE_LIMIT_RE) are provider-neutral; nothing here knows one provider's wording.
export function recordRateLimit(config, dir, target, texts, { now = Date.now() } = {}) {
  if (!target || !texts.some((t) => isRateLimited(t))) return null;
  const entry = cooldownEntry(config, texts, now);
  const saved = withDispatchState(dir, (state) => {
    state.providerCooldowns[target] = entry;
  }, { now });
  return saved ? { target, ...entry } : null;
}

// A detached worker (`apm-flow spawn`) has ended without a report: when its log ends in a rate limit, the provider
// it ran on cools down, as it does for a dispatched run. The log's name carries the agent id.
export function recordWorkerExit(config, dir, { agent, provider, now = Date.now() }) {
  if (!agent || !provider) return null;
  const logs = path.join(dir, "logs");
  let name;
  try {
    name = fs.readdirSync(logs)
      .filter((f) => f.startsWith("spawn-issue-") && f.endsWith(".log") && f.includes(`-${agent}-`))
      .map((f) => ({ f, t: fs.statSync(path.join(logs, f)).mtimeMs }))
      .sort((a, b) => a.t - b.t).pop()?.f;
  } catch {
    return null;
  }
  if (!name) return null;
  const file = path.join(logs, name);
  let tail;
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    try {
      const len = Math.min(size, 40000);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      tail = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  return recordRateLimit(config, dir, provider, [tail], { now });
}

export function activeCooldownFor(cooldownState, target) {
  if (!cooldownState) return null;
  if (cooldownState.cooldowns?.[target]) return cooldownState.cooldowns[target];
  if (cooldownState.legacyUntil > 0) return { until: cooldownState.legacyUntil, reason: "rate limit cooldown", setAt: 0, legacy: true };
  return null;
}

export function pruneProviderCooldowns(state, now = Date.now()) {
  if (!state || typeof state !== "object") return;
  if (state.providerCooldowns && typeof state.providerCooldowns === "object") {
    for (const [k, v] of Object.entries(state.providerCooldowns)) {
      if (!(Number(v?.until) > now)) delete state.providerCooldowns[k];
    }
  }
  if (!(Number(state.cooldownUntil) > now)) state.cooldownUntil = 0;
}

// When all currently-exceeded quota windows for a provider will have reset (epoch ms), or null when unknown.
export function quotaResetAt(q, pausePercent, now = Date.now()) {
  if (!q) return null;
  if (q.error) {
    const parsed = parseRetryAt(q.error, new Date(q.readAt || now));
    return parsed && parsed > now ? parsed : null;
  }
  const exceeded = (q.windows || []).filter((w) => effectiveUsed(w, now) >= pausePercent);
  if (!exceeded.length) return null;
  const resets = exceeded.map((w) => (Number.isFinite(w.resetsAt) && w.resetsAt * 1000 > now ? w.resetsAt * 1000 : null));
  if (resets.some((r) => r === null)) return null;
  return Math.max(...resets);
}

export function earliestReset(checked, now = Date.now()) {
  const times = (checked || []).map((c) => c.resetsAt).filter((t) => Number.isFinite(t) && t > now);
  return times.length ? Math.min(...times) : null;
}

function readOverrideFor(dir, target, now = Date.now()) {
  const { provider: base } = parseTarget(target);
  const files = ["override.json", `override-${safeFile(base)}.json`, ...(target !== base ? [`override-${safeFile(target)}.json`] : [])];
  let best = { until: 0, at: 0 };
  for (const name of files) {
    const o = readJson(path.join(dir, name), null);
    const until = Number(o?.until) || 0;
    if (until > best.until) best = { until, at: Number(o?.at) || 0 };
  }
  return best.until > now ? best : { until: 0, at: 0 };
}

// Quota for one target ("claude", "agy:gemini", "agy:claude-gpt"): caches raw probe per base provider
// (`quota-<provider>.json`, falling back to legacy `quota.json` for dispatch.provider) and filters to the pool's bucket.
export function currentQuota(config, dir, maxAgeMs = 10 * 60_000, target = config.dispatch.provider, { now = Date.now(), probe = true } = {}) {
  const { provider: base } = parseTarget(target);
  const perFile = quotaFile(dir, base);
  const legacyFile = path.join(dir, "quota.json");
  const primary = base === parseTarget(config.dispatch.provider).provider;
  const p = resolveProvider(config, target);
  const cached = readJson(perFile, null) ?? (primary ? readJson(legacyFile, null) : null);
  let raw = null;
  if (cached) {
    const fresh = maxAgeMs === Infinity || now - (cached.readAt || 0) < maxAgeMs;
    const errRetryAt = cached.error ? parseRetryAt(cached.error, new Date(cached.readAt || now)) : null;
    const errExpired = probe && Boolean(errRetryAt && errRetryAt > (cached.readAt || 0) && now >= errRetryAt);
    if (fresh && !errExpired) raw = cached;
  }
  if (!raw && probe) {
    const probed = p.quota ? p.quota(p) : null;
    if (probed) {
      raw = { ...probed, provider: base, readAt: now };
      writeJson(perFile, raw);
      if (primary) writeJson(legacyFile, raw);
    }
  }
  if (!raw) return null;
  return base === "agy" || p.quotaGroup ? filterAgyQuota(raw, p) : raw;
}

export function providerQuotaStatus(config, dir, target, { maxAgeMs = 10 * 60_000, now = Date.now(), probe = true, ignoreQuota = false, ignoreCooldowns = false, cooldownState = null, startWork = false } = {}) {
  const { enabled, pausePercent: generalLimit } = quotaSettingsFor(config, target);
  const pausePercent = startWork ? Math.min(generalLimit, config.quota.startWorkPercent ?? generalLimit) : generalLimit;
  const cd = ignoreCooldowns ? null : activeCooldownFor(cooldownState ?? readProviderCooldowns(dir, now), target);
  if (!enabled) {
    if (cd) {
      const detail = `rate-limited (${cd.reason}), cooldown until ${isoTime(cd.until)}`;
      return {
        provider: target, enabled: false, pausePercent, quota: null, overrideUntil: 0,
        cooldownUntil: cd.until, cooldownReason: cd.reason, exceeded: true, available: false,
        skipKind: "cooldown", resetsAt: cd.until, usage: "guard off", detail,
      };
    }
    return {
      provider: target, enabled: false, pausePercent, quota: null, overrideUntil: 0,
      cooldownUntil: 0, cooldownReason: null, exceeded: false, available: true,
      skipKind: null, resetsAt: null, usage: "guard off", detail: "guard off",
    };
  }
  const q = currentQuota(config, dir, maxAgeMs, target, { now, probe });
  const usage = formatUsage(q, now);
  const ov = readOverrideFor(dir, target, now);
  const overrideActive = ov.until > now;
  // An active override ignores quota thresholds and generic probe failures; a fresh hard rate-limit refusal still counts.
  const probeErrorExceeded = !ignoreQuota && Boolean(q?.error) && (!overrideActive || isRateLimited(q.error));
  const thresholdExceeded = !ignoreQuota && Boolean(q) && !q.error && !overrideActive && quotaExceeded(q, pausePercent, now);
  const cooldownActive = Boolean(cd);
  const exceeded = cooldownActive || probeErrorExceeded || thresholdExceeded;
  const qReset = thresholdExceeded || probeErrorExceeded ? quotaResetAt(q, pausePercent, now) : null;
  let skipKind = null;
  let resetsAt = null;
  let detail = overrideActive ? `${usage} (override until ${isoTime(ov.until)})` : usage;
  if (cooldownActive) {
    skipKind = "cooldown";
    resetsAt = qReset ? Math.max(cd.until, qReset) : cd.until;
    const extra = thresholdExceeded ? `; quota ${usage} >= ${pausePercent}%` : probeErrorExceeded ? `; probe error: ${q.error}` : "";
    detail = `rate-limited (${cd.reason}), cooldown until ${isoTime(cd.until)}${extra}`;
  } else if (probeErrorExceeded) {
    skipKind = "error";
    resetsAt = qReset;
    detail = `probe error: ${q.error}${resetsAt ? `, resets ${isoTime(resetsAt)}` : ""}`;
  } else if (thresholdExceeded) {
    skipKind = "threshold";
    resetsAt = qReset;
    detail = `${usage} >= ${pausePercent}%${resetsAt ? `, resets ${isoTime(resetsAt)}` : ""}`;
  }
  return {
    provider: target, enabled: true, pausePercent, quota: q,
    overrideUntil: overrideActive ? ov.until : 0,
    cooldownUntil: cd ? cd.until : 0, cooldownReason: cd ? cd.reason : null,
    exceeded, available: !exceeded, skipKind, resetsAt, usage, detail,
  };
}

export function formatExhaustion(checked, now = Date.now()) {
  const earliest = earliestReset(checked, now);
  const parts = checked.map((c) => `${c.provider} (${c.detail})`).join("; ");
  return `all providers unavailable: ${parts} — ${earliest ? `earliest reset ${isoTime(earliest)}` : "reset time unknown"}`;
}

// Picks the first participating provider for `role` that has quota headroom and no active cooldown; falls back down
// the role's configured provider list before pausing. Returns { provider, fallback, reason, earliestResetAt, checked }.
export function selectProvider(config, dir, role = "implementer", { maxAgeMs = 10 * 60_000, now = Date.now(), probe = true, exclude = null, ignoreQuota = false, ignoreCooldowns = false, startWork = false } = {}) {
  const candidates = roleProviders(config, role);
  const skipSet = exclude ? new Set(exclude) : null;
  const liveCooldowns = readProviderCooldowns(dir, now);
  const checked = candidates.map((name) => {
    const excluded = Boolean(skipSet?.has(name));
    const st = providerQuotaStatus(config, dir, name, {
      maxAgeMs, now, probe, startWork,
      ignoreQuota: excluded ? false : ignoreQuota,
      ignoreCooldowns: excluded ? false : ignoreCooldowns,
      cooldownState: excluded || !ignoreCooldowns ? liveCooldowns : { cooldowns: {}, legacyUntil: 0 },
    });
    if (excluded && st.available) {
      return { ...st, exceeded: true, available: false, skipKind: "cooldown", detail: "tried and hit limit in this run" };
    }
    return st;
  });
  const chosen = checked.find((c) => c.available) || null;
  if (!chosen) {
    return { provider: null, fallback: false, reason: formatExhaustion(checked, now), earliestResetAt: earliestReset(checked, now), checked };
  }
  const fallback = chosen.provider !== checked[0].provider;
  const skipped = checked
    .slice(0, checked.indexOf(chosen))
    .map((c) => (c.skipKind === "cooldown" ? `${c.provider} ${c.detail}` : `${c.provider} exceeded (${c.detail})`))
    .join("; ");
  const reason = fallback ? `${skipped}; falling back to ${chosen.provider}` : "primary";
  return { provider: chosen.provider, fallback, reason, earliestResetAt: null, checked };
}

function writePausedFile(pausedFile, why, now) {
  const existing = fs.existsSync(pausedFile) ? fs.readFileSync(pausedFile, "utf8").trim() : "";
  if (existing && existing.endsWith(` ${why}`)) return;
  const tmp = `${pausedFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${new Date(now).toISOString()} ${why}`);
  fs.renameSync(tmp, pausedFile);
}

// Re-checks quotas and cooldowns even when PAUSED already exists: auto-clears PAUSED as soon as any provider recovers,
// and writes/updates PAUSED with every provider tried, why each was skipped, and the earliest reset time when exhausted.
export function evaluateQuotaGate(config, dir, role = "implementer", { now = Date.now(), maxAgeMs = 10 * 60_000, writePaused = true, startWork = false } = {}) {
  const pausedFile = path.join(dir, "PAUSED");
  const wasPaused = fs.existsSync(pausedFile);
  const candidates = roleProviders(config, role);
  const cooldownState = readProviderCooldowns(dir, now);
  const anyEnabled = config.quota.enabled || candidates.some((p) => quotaSettingsFor(config, p).enabled);
  const anyCooldown = cooldownState.legacyUntil > 0 || candidates.some((p) => Boolean(cooldownState.cooldowns[p]));
  if (!anyEnabled && !anyCooldown && !wasPaused) {
    return { status: "ok", message: "ok", provider: candidates[0], fallback: false, resumedFromPause: false, earliestResetAt: null, reason: "primary", checked: [] };
  }
  const sel = selectProvider(config, dir, role, { maxAgeMs, now });
  if (sel.provider) {
    const canClearGlobal = wasPaused && (role === "implementer" || Boolean(selectProvider(config, dir, "implementer", { maxAgeMs, now }).provider));
    if (writePaused && canClearGlobal) fs.rmSync(pausedFile, { force: true });
    const available = startWork && config.quota.startWorkPercent != null
      ? selectProvider(config, dir, role, { maxAgeMs, now, startWork: true }) : sel;
    return {
      status: available.provider ? "ok" : "reserved",
      message: available.provider ? "ok" : `new work deferred: ${available.reason}`,
      ...available, resumedFromPause: canClearGlobal,
    };
  }
  const shouldWriteGlobal = writePaused && (role === "implementer" || !selectProvider(config, dir, "implementer", { maxAgeMs, now }).provider);
  if (shouldWriteGlobal) writePausedFile(pausedFile, sel.reason, now);
  return {
    status: "paused", message: `paused: ${sel.reason}`, provider: null, fallback: false,
    resumedFromPause: false, earliestResetAt: sel.earliestResetAt, reason: sel.reason, checked: sel.checked,
  };
}

// "ok" | "paused: …". Writes PAUSED only when every participating provider for the role is over quota or in cooldown,
// and clears PAUSED automatically once any provider's window or cooldown resets.
export function quotaGate(config, dir, role = "implementer", opts = {}) {
  return evaluateQuotaGate(config, dir, role, opts).message;
}

// Read-only quota/pause/cooldown summary from files on disk (zero live probes), for `apm-flow status`.
export function readQuotaState(config, dir, role = "implementer", { now = Date.now() } = {}) {
  const pausedPath = path.join(dir, "PAUSED");
  const pausedFile = fs.existsSync(pausedPath) ? fs.readFileSync(pausedPath, "utf8").trim() : null;
  const dispatchState = readJson(path.join(dir, "dispatch.json"), null);
  const cooldownState = readProviderCooldowns(dir, now);
  const sel = selectProvider(config, dir, role, { maxAgeMs: Infinity, now, probe: false });
  const pausedResetMatch = pausedFile ? /earliest reset (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z)/.exec(pausedFile) : null;
  const pausedResetPassed = Boolean(pausedResetMatch && Number.isFinite(Date.parse(pausedResetMatch[1])) && Date.parse(pausedResetMatch[1]) <= now);
  const hadRecordedCooldown = Boolean(
    Object.keys(dispatchState?.providerCooldowns || {}).length || Number(dispatchState?.cooldownUntil) > 0,
  );
  const hasEvidence = pausedResetPassed || hadRecordedCooldown || sel.checked.some((c) => c.quota !== null || c.cooldownUntil > 0 || c.overrideUntil > 0);
  const paused = !sel.provider || (pausedFile !== null && !hasEvidence);
  const recovered = pausedFile !== null && !paused;
  const explanation = !sel.provider
    ? sel.reason
    : paused
      ? pausedFile
      : recovered
        ? `reset passed; next dispatch or watch will clear PAUSED and resume on ${sel.provider}`
        : sel.fallback
          ? sel.reason
          : null;
  return {
    paused,
    recovered,
    provider: sel.provider,
    fallback: sel.fallback,
    earliestResetAt: sel.earliestResetAt ? isoTime(sel.earliestResetAt) : null,
    explanation,
    pausedFile,
    cooldowns: Object.fromEntries(Object.entries(cooldownState.cooldowns).map(([k, v]) => [k, { until: isoTime(v.until), reason: v.reason }])),
    legacyCooldownUntil: cooldownState.legacyUntil ? isoTime(cooldownState.legacyUntil) : null,
    providers: sel.checked.map(({ quota, ...rest }) => ({ ...rest, resetsAt: rest.resetsAt ? isoTime(rest.resetsAt) : null })),
  };
}

// Clears PAUSED, runtime cooldowns in dispatch.json, and cached probe errors in quota-*.json, then writes an override.
export function resumeQuota(config, dir, { provider = null, hours = 5, now = Date.now() } = {}) {
  const pausedPath = path.join(dir, "PAUSED");
  const clearedPause = fs.existsSync(pausedPath);
  fs.rmSync(pausedPath, { force: true });

  const statePath = path.join(dir, "dispatch.json");
  const stateExists = fs.existsSync(statePath);
  const clearedCooldowns = [];
  // Under the same mutex as every other writer of dispatch.json, so a cooldown recorded meanwhile is not lost.
  const edit = (state) => {
    if (!state || typeof state !== "object") return false;
    const { provider: base, pool } = provider ? parseTarget(provider) : { provider: null, pool: null };
    if (state.providerCooldowns && typeof state.providerCooldowns === "object") {
      for (const key of Object.keys(state.providerCooldowns)) {
        const match = !provider || key === provider || (!pool && parseTarget(key).provider === base);
        if (match) {
          if (Number(state.providerCooldowns[key]?.until) > now) clearedCooldowns.push(key);
          delete state.providerCooldowns[key];
        }
      }
    }
    if (!provider || !Object.keys(state.providerCooldowns || {}).length) {
      if (Number(state.cooldownUntil) > now) clearedCooldowns.push("global");
      state.cooldownUntil = 0;
    }
    if (state.notified && typeof state.notified === "object") delete state.notified.quota;
    return stateExists || clearedCooldowns.length > 0;
  };
  if (stateExists) withDispatchState(dir, edit, { now });

  const clearedErrors = [];
  if (fs.existsSync(dir)) {
    const primaryBase = parseTarget(config.dispatch.provider).provider;
    const targetBase = provider ? parseTarget(provider).provider : null;
    const files = fs.readdirSync(dir).filter((f) => f === "quota.json" || /^quota-.+\.json$/.test(f));
    for (const file of files) {
      const match = !provider || file === `quota-${safeFile(targetBase)}.json` || (file === "quota.json" && targetBase === primaryBase);
      if (!match) continue;
      const full = path.join(dir, file);
      const cached = readJson(full, null);
      if (cached?.error) {
        fs.rmSync(full, { force: true });
        clearedErrors.push(file);
      }
    }
  }

  const until = now + hours * 3600_000;
  const overrideFile = provider ? `override-${safeFile(provider)}.json` : "override.json";
  writeJson(path.join(dir, overrideFile), { until, at: now });
  return { provider, hours, until, untilIso: isoTime(until), clearedPause, clearedCooldowns, clearedErrors };
}

// Whether Backlog work may start now: { ok, note }. Below dispatch.backlog.quotaPercent (under quota.pausePercent) so
// work already in flight keeps headroom. With the quota guard off or the quota unreadable, only the cap applies.
export function backlogBudget(config, dir, { now = Date.now() } = {}) {
  const b = config.dispatch.backlog;
  if (!b.enabled) return { ok: false, note: "dispatch.backlog.enabled is false" };
  const candidates = roleProviders(config, "implementer");
  const cooldownState = readProviderCooldowns(dir, now);
  const anyEnabled = config.quota.enabled || candidates.some((p) => quotaSettingsFor(config, p).enabled);
  const anyCooldown = cooldownState.legacyUntil > 0 || candidates.some((p) => Boolean(cooldownState.cooldowns[p]));
  if (!anyEnabled && !anyCooldown) return { ok: true, note: "quota guard off, cap only" };
  if (candidates.length === 1) {
    const cd = activeCooldownFor(cooldownState, candidates[0]);
    if (cd) return { ok: false, note: `${candidates[0]} rate-limited until ${isoTime(cd.until)}` };
    const q = currentQuota(config, dir, 10 * 60_000, candidates[0], { now });
    if (!q) return { ok: true, note: "quota unreadable, cap only" };
    const usage = formatUsage(q, now);
    return quotaExceeded(q, b.quotaPercent, now) ? { ok: false, note: `quota ${usage}, at or above ${b.quotaPercent}%` } : { ok: true, note: `quota ${usage}, below ${b.quotaPercent}%` };
  }
  const checks = candidates.map((name) => {
    const cd = activeCooldownFor(cooldownState, name);
    if (cd) return { name, ok: false, usage: `cooldown until ${isoTime(cd.until)}` };
    const settings = quotaSettingsFor(config, name);
    if (!settings.enabled) return { name, ok: true, usage: "guard off" };
    const q = currentQuota(config, dir, 10 * 60_000, name, { now });
    if (!q) return { name, ok: true, usage: "unreadable" };
    const usage = formatUsage(q, now);
    return { name, ok: !quotaExceeded(q, b.quotaPercent, now), usage };
  });
  const avail = checks.find((c) => c.ok);
  if (avail) return { ok: true, note: `${avail.name} quota ${avail.usage}, below ${b.quotaPercent}%` };
  return { ok: false, note: `all providers at or above ${b.quotaPercent}% (${checks.map((c) => `${c.name}: ${c.usage}`).join("; ")})` };
}

export const sendNotify = (config, title, message) => {
  if (!config.notify.length) return;
  try {
    const [cmd, ...args] = expandCommand(config.notify, { title, message });
    execFileSync(cmd, args, { stdio: "ignore" });
  } catch {}
};

// Every signal GitHub shows now, keyed as `number:signal` or `number:comment@time` (the form `ack` takes); the text
// names the key to ack.
export const signalKeys = (sum) =>
  [
    ...sum.toAct.map((x) => ({ key: `${x.number}:${x.signal}`, text: `${x.kind === "pr" ? "PR" : "issue"} #${x.number} ${x.signal}` })),
    ...sum.unanswered.map((u) => ({ key: `${u.number}:comment@${u.at}`, text: `issue #${u.number} unanswered maintainer comment` })),
  ].map((s) => ({ ...s, text: `${s.text} (ack ${s.key})` }));

// Entries to skip, written `number:signal` or `number:comment@time`: only that signal, so a newer one still wakes.
export function freshSignals(sum, exclude) {
  // Accept "420:land 421:revise" as one quoted argument as well as separate arguments.
  const skip = new Set(exclude.flatMap((e) => String(e).split(/\s+/)).filter(Boolean));
  return signalKeys(sum)
    .filter((s) => !skip.has(s.key))
    .map((s) => s.text);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Returns the reason to wake the overseer. Restart it after every wake-up. `guard` runs before every pass and throws
// (a WatchStop) to end the watch, e.g. when it lost its lock or its overseer claim. Acked signals (acks.mjs) are
// reread on every pass; `exclude` (the positional entries) is the older, fixed form of the same thing.
export async function watch(config, gh, exclude, { intervalMs = 120_000, guard = () => {}, now = () => Date.now() } = {}) {
  const dir = stateDir(config.root);
  let lastBeat = now();
  let pausedState = fs.existsSync(path.join(dir, "PAUSED"));
  let held = null;
  const holdWaitMs = (after) => {
    const exp = earliestHoldExpiry(dir, after);
    if (!exp) return intervalMs;
    return Math.min(intervalMs, Math.max(1, exp - now() + 50));
  };
  for (;;) {
    guard();
    // The ledger's ghosts are closed, then the agents whose report is due are named: a spawned worker whose process
    // ended, or any agent whose report is on GitHub but not recorded (ledger.mjs).
    syncLedger(dir, config, gh);
    const ledger = path.join(dir, "agents.md");
    const ended = endedAgents(fs.existsSync(ledger) ? fs.readFileSync(ledger, "utf8") : "", pidAlive, (a) => Boolean(reportedSince(config, gh, a)));
    if (ended.length) return `agent ended: ${ended.map((a) => `${a.ref} ${a.role} (${a.why}); record it: ${parseCommandFor(a)}`).join("; ")}`;
    // While an upgrade lands the fleet is held (mergelock.mjs): nothing can be dispatched, so signals that only
    // lead to dispatching stay quiet. One notice follows when the hold ends.
    const hold = fleetHold(dir);
    if (hold) {
      held = hold;
      await sleep(intervalMs);
      continue;
    }
    if (held) return `fleet hold released (${describeLock(held)}); resume dispatching`;
    const scannedAt = now();
    const s = scan(config, gh, { withUnanswered: true });
    const sum = summarize(s);
    const liveKeys = new Set(signalKeys(sum).map((k) => k.key));
    pruneAcks(dir, liveKeys, scannedAt);
    pruneHolds(dir, liveKeys, scannedAt);
    const news = freshSignals(sum, [...exclude, ...readAcks(dir), ...readHeldKeys(dir, scannedAt)]);
    if (news.length) return `new signal: ${news.join(", ")}`;
    const q = evaluateQuotaGate(config, dir, "implementer", { now: scannedAt });
    if (q.status === "paused") {
      if (!pausedState) return `quota guard: ${q.message}`;
      const minWait = Math.min(intervalMs, 5_000);
      const qWait = q.earliestResetAt && q.earliestResetAt > scannedAt
        ? Math.min(intervalMs, Math.max(minWait, q.earliestResetAt - scannedAt + 1_000))
        : intervalMs;
      await sleep(Math.min(qWait, holdWaitMs(scannedAt)));
      continue;
    }
    const handled = new Set([...numbersIn(path.join(dir, "handled.txt")), ...numbersIn(path.join(dir, "deferred.txt")), ...deferredIssues(config.root, { issues: s.ready })]);
    const canStart = config.quota.startWorkPercent == null ||
      Boolean(selectProvider(config, dir, "implementer", { now: scannedAt, startWork: true }).provider);
    const fresh = canStart ? s.ready.filter((i) => !handled.has(i.number)).map((i) => `#${i.number}`) : [];
    if (pausedState) {
      return `quota recovered: ${q.provider} available${fresh.length ? `; ready to dispatch: ${fresh.join(" ")}` : ""}`;
    }
    if (scannedAt - lastBeat >= 15 * 60_000) {
      lastBeat = scannedAt;
      const left = canStart ? pool(config, gh, backlogBudget(config, dir, { now: scannedAt })).items : [];
      if (left.length) return `pool not empty: ${left.join("; ")}`;
      const found = audit(config, gh).filter((l) => !l.includes("checklist ticked"));
      const last = path.join(dir, "audit-last.txt");
      if (found.length && found.join("\n") !== (fs.existsSync(last) ? fs.readFileSync(last, "utf8") : "")) {
        fs.writeFileSync(last, found.join("\n"));
        return `audit: ${found.join("; ")}`;
      }
    }
    if (fresh.length) return `ready to dispatch: ${fresh.join(" ")}`;
    await sleep(holdWaitMs(scannedAt));
  }
}

// Scheduled report: a notification when what needs the maintainer changes, and when the dispatcher looks stuck.
export function report(config, gh, { force = false, dryRun = false } = {}) {
  const dir = stateDir(config.root);
  const file = path.join(dir, "report.json");
  const last = readJson(file, { key: "", at: 0 });
  const sum = summarize(scan(config, gh, { withUnanswered: true }));
  const key = JSON.stringify([sum.toAct, sum.awaitingReview.map((p) => p.number), sum.blocked.map((b) => b.number), sum.unanswered]);
  const lines = [];
  if ((force || key !== last.key) && (force || Date.now() - last.at >= 10 * 60_000) && (force || needsUser(sum) || sum.toAct.length)) lines.push(formatSummary(sum));
  const dispatch = readJson(path.join(dir, "dispatch.json"), null);
  const stalled = config.schedule.jobs.includes("dispatch") && sum.readyQueue > 0 && dispatch?.lastRunAt && Date.now() - dispatch.lastRunAt > 90 * 60_000;
  if (stalled && Date.now() - (last.stallAt || 0) > 3 * 3600_000) lines.push(`Dispatcher has not run for ${Math.round((Date.now() - dispatch.lastRunAt) / 60_000)} minutes with ${sum.readyQueue} issue(s) ready.`);
  if (!lines.length) return null;
  const message = lines.join("\n");
  if (!dryRun) {
    sendNotify(config, needsUser(sum) ? "APM needs you" : "APM status", message.split("\n").slice(0, 3).join(" / "));
    writeJson(file, { key, at: Date.now(), stallAt: stalled ? Date.now() : last.stallAt || 0 });
  }
  return message;
}
