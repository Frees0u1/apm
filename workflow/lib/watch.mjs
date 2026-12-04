// The overseer's wake-up loop and the scheduled report. Both poll GitHub with gh only: zero LLM tokens.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pruneAcks, readAcks } from "./acks.mjs";
import { audit, pool } from "./ops.mjs";
import { expandCommand, quotaExceeded, resolveProvider } from "./providers.mjs";
import { numbersIn, readJson, stateDir, writeJson } from "./state.mjs";
import { formatSummary, needsUser, scan, summarize } from "./status.mjs";

// Quota from quota.json, refreshed through the provider when older than maxAgeMs.
export function currentQuota(config, dir, maxAgeMs = 10 * 60_000) {
  const file = path.join(dir, "quota.json");
  const cached = readJson(file, null);
  if (cached && Date.now() - cached.readAt < maxAgeMs) return cached;
  const read = resolveProvider(config, config.dispatch.provider).quota;
  const q = read ? read() : null;
  if (q) writeJson(file, { ...q, readAt: Date.now() });
  return q;
}

// "ok" | "paused: …". Writes PAUSED when the guard trips; a maintainer's `quota resume` override wins until it ends,
// except when the provider already refuses work.
export function quotaGate(config, dir) {
  if (!config.quota.enabled) return "ok";
  const paused = path.join(dir, "PAUSED");
  if (fs.existsSync(paused)) return `paused: ${fs.readFileSync(paused, "utf8").trim()} (apm-flow quota resume to continue)`;
  const q = currentQuota(config, dir);
  const override = Number(readJson(path.join(dir, "override.json"), { until: 0 }).until);
  if (!q || (!q.error && Date.now() < override) || !quotaExceeded(q, config.quota.pausePercent)) return "ok";
  const why = q.error || q.windows.map((w) => `${w.name} ${w.usedPercent}%`).join(", ");
  fs.writeFileSync(paused, `${new Date().toISOString()} ${why}`);
  return `paused: ${why}`;
}

// Whether Backlog work may start now: { ok, note }. Below dispatch.backlog.quotaPercent (under quota.pausePercent) so
// work already in flight keeps headroom. With the quota guard off or the quota unreadable, only the cap applies.
export function backlogBudget(config, dir) {
  const b = config.dispatch.backlog;
  if (!b.enabled) return { ok: false, note: "dispatch.backlog.enabled is false" };
  if (!config.quota.enabled) return { ok: true, note: "quota guard off, cap only" };
  const q = currentQuota(config, dir);
  if (!q) return { ok: true, note: "quota unreadable, cap only" };
  const usage = q.error || q.windows.map((w) => `${w.name} ${w.usedPercent}%`).join(", ");
  return quotaExceeded(q, b.quotaPercent) ? { ok: false, note: `quota ${usage}, at or above ${b.quotaPercent}%` } : { ok: true, note: `quota ${usage}, below ${b.quotaPercent}%` };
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
  for (;;) {
    guard();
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
