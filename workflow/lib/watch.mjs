// The overseer's wake-up loop and the scheduled report. Both poll GitHub with gh only: zero LLM tokens.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pruneAcks, readAcks } from "./acks.mjs";
import { describeLock, fleetHold } from "./mergelock.mjs";
import { audit, pool } from "./ops.mjs";
import { expandCommand, filterAgyQuota, parseTarget, quotaExceeded, resolveProvider, roleProviders } from "./providers.mjs";
import { reportedSince, syncLedger } from "./ledger.mjs";
import { endedAgents, parseCommandFor, pidAlive } from "./report.mjs";
import { numbersIn, readJson, stateDir, writeJson } from "./state.mjs";
import { formatSummary, needsUser, scan, summarize } from "./status.mjs";

const safeFile = (s) => String(s || "").replace(/[^a-z0-9._-]+/gi, "_");
const quotaFile = (dir, baseProvider) => path.join(dir, `quota-${safeFile(baseProvider)}.json`);
const formatUsage = (q) => (!q ? "unreadable" : q.error || q.windows.map((w) => `${w.name} ${w.usedPercent}%`).join(", ") || "empty");

export function quotaSettingsFor(config, target) {
  const { provider: base } = parseTarget(target);
  const byBase = config.quota?.providers?.[base] || {};
  const byTarget = target !== base ? config.quota?.providers?.[target] || {} : {};
  return {
    enabled: byTarget.enabled ?? byBase.enabled ?? Boolean(config.quota?.enabled),
    pausePercent: byTarget.pausePercent ?? byBase.pausePercent ?? (config.quota?.pausePercent ?? 90),
  };
}

// Quota for one target ("claude", "agy:gemini", "agy:claude-gpt"): caches raw probe per base provider
// (`quota-<provider>.json`, falling back to legacy `quota.json` for dispatch.provider) and filters to the pool's bucket.
export function currentQuota(config, dir, maxAgeMs = 10 * 60_000, target = config.dispatch.provider) {
  const { provider: base } = parseTarget(target);
  const perFile = quotaFile(dir, base);
  const legacyFile = path.join(dir, "quota.json");
  const primary = base === parseTarget(config.dispatch.provider).provider;
  const p = resolveProvider(config, target);
  const cached = readJson(perFile, null) ?? (primary ? readJson(legacyFile, null) : null);
  let raw = cached && Date.now() - cached.readAt < maxAgeMs ? cached : null;
  if (!raw) {
    const probed = p.quota ? p.quota(p) : null;
    if (probed) {
      raw = { ...probed, provider: base, readAt: Date.now() };
      writeJson(perFile, raw);
      if (primary) writeJson(legacyFile, raw);
    }
  }
  if (!raw) return null;
  return base === "agy" || p.quotaGroup ? filterAgyQuota(raw, p) : raw;
}

export function providerQuotaStatus(config, dir, target, { maxAgeMs = 10 * 60_000, now = Date.now() } = {}) {
  const { provider: base } = parseTarget(target);
  const { enabled, pausePercent } = quotaSettingsFor(config, target);
  if (!enabled) return { provider: target, enabled: false, pausePercent, quota: null, exceeded: false, available: true, usage: "guard off" };
  const q = currentQuota(config, dir, maxAgeMs, target);
  const globalOverride = Number(readJson(path.join(dir, "override.json"), { until: 0 }).until);
  const baseOverride = Number(readJson(path.join(dir, `override-${safeFile(base)}.json`), { until: 0 }).until);
  const targetOverride = target !== base ? Number(readJson(path.join(dir, `override-${safeFile(target)}.json`), { until: 0 }).until) : 0;
  const override = Math.max(globalOverride, baseOverride, targetOverride);
  const exceeded = Boolean(q) && (Boolean(q.error) || (now >= override && quotaExceeded(q, pausePercent, now)));
  return { provider: target, enabled: true, pausePercent, quota: q, exceeded, available: !exceeded, usage: formatUsage(q) };
}

// Picks the first participating provider for `role` that has quota headroom; falls back down the role's provider list
// before pausing. Returns { provider, fallback, reason, checked }.
export function selectProvider(config, dir, role = "implementer", { maxAgeMs = 10 * 60_000, now = Date.now() } = {}) {
  const candidates = roleProviders(config, role);
  const checked = candidates.map((name) => providerQuotaStatus(config, dir, name, { maxAgeMs, now }));
  const chosen = checked.find((c) => c.available) || null;
  if (!chosen) return { provider: null, fallback: false, reason: checked.map((c) => `${c.provider}: ${c.usage}`).join("; "), checked };
  const fallback = chosen.provider !== checked[0].provider;
  const reason = fallback ? `${checked[0].provider} exceeded (${checked[0].usage}); falling back to ${chosen.provider}` : "primary";
  return { provider: chosen.provider, fallback, reason, checked };
}

// "ok" | "paused: …". Writes PAUSED only when every participating provider for the role is over quota; a maintainer's
// `quota resume` override wins until it ends, except when the provider already refuses work.
export function quotaGate(config, dir, role = "implementer") {
  const candidates = roleProviders(config, role);
  const anyEnabled = config.quota.enabled || candidates.some((p) => quotaSettingsFor(config, p).enabled);
  if (!anyEnabled) return "ok";
  const paused = path.join(dir, "PAUSED");
  if (fs.existsSync(paused)) return `paused: ${fs.readFileSync(paused, "utf8").trim()} (apm-flow quota resume to continue)`;
  const sel = selectProvider(config, dir, role);
  if (sel.provider) return "ok";
  const why = sel.checked.length === 1 ? sel.checked[0].usage : sel.reason;
  fs.writeFileSync(paused, `${new Date().toISOString()} ${why}`);
  return `paused: ${why}`;
}

// Whether Backlog work may start now: { ok, note }. Below dispatch.backlog.quotaPercent (under quota.pausePercent) so
// work already in flight keeps headroom. With the quota guard off or the quota unreadable, only the cap applies.
export function backlogBudget(config, dir) {
  const b = config.dispatch.backlog;
  if (!b.enabled) return { ok: false, note: "dispatch.backlog.enabled is false" };
  const candidates = roleProviders(config, "implementer");
  const anyEnabled = config.quota.enabled || candidates.some((p) => quotaSettingsFor(config, p).enabled);
  if (!anyEnabled) return { ok: true, note: "quota guard off, cap only" };
  if (candidates.length === 1) {
    const q = currentQuota(config, dir, 10 * 60_000, candidates[0]);
    if (!q) return { ok: true, note: "quota unreadable, cap only" };
    const usage = formatUsage(q);
    return quotaExceeded(q, b.quotaPercent) ? { ok: false, note: `quota ${usage}, at or above ${b.quotaPercent}%` } : { ok: true, note: `quota ${usage}, below ${b.quotaPercent}%` };
  }
  const checks = candidates.map((name) => {
    const settings = quotaSettingsFor(config, name);
    if (!settings.enabled) return { name, ok: true, usage: "guard off" };
    const q = currentQuota(config, dir, 10 * 60_000, name);
    if (!q) return { name, ok: true, usage: "unreadable" };
    const usage = formatUsage(q);
    return { name, ok: !quotaExceeded(q, b.quotaPercent), usage };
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
export async function watch(config, gh, exclude, { intervalMs = 120_000, guard = () => {} } = {}) {
  const dir = stateDir(config.root);
  let lastBeat = Date.now();
  let held = null;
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
    const scannedAt = Date.now();
    const s = scan(config, gh, { withUnanswered: true });
    const sum = summarize(s);
    pruneAcks(dir, new Set(signalKeys(sum).map((k) => k.key)), scannedAt);
    const news = freshSignals(sum, [...exclude, ...readAcks(dir)]);
    if (news.length) return `new signal: ${news.join(", ")}`;
    const q = quotaGate(config, dir);
    if (q !== "ok") return `quota guard: ${q}`;
    if (Date.now() - lastBeat >= 15 * 60_000) {
      lastBeat = Date.now();
      const left = pool(config, gh, backlogBudget(config, dir)).items;
      if (left.length) return `pool not empty: ${left.join("; ")}`;
      const found = audit(config, gh).filter((l) => !l.includes("checklist ticked"));
      const last = path.join(dir, "audit-last.txt");
      if (found.length && found.join("\n") !== (fs.existsSync(last) ? fs.readFileSync(last, "utf8") : "")) {
        fs.writeFileSync(last, found.join("\n"));
        return `audit: ${found.join("; ")}`;
      }
    }
    const handled = new Set([...numbersIn(path.join(dir, "handled.txt")), ...numbersIn(path.join(dir, "deferred.txt"))]);
    const fresh = s.ready.filter((i) => !handled.has(i.number)).map((i) => `#${i.number}`);
    if (fresh.length) return `ready to dispatch: ${fresh.join(" ")}`;
    await sleep(intervalMs);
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
