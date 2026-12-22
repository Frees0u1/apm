// The scheduled report (`apm-flow report`, schedule job `report`): a notification through `notify` when what needs the
// maintainer changes, and when the engine looks stalled. It polls GitHub with gh only: zero LLM tokens.
import { execFileSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import path from "node:path";
import { openDecisions } from "./engine/decisions.mjs";
import { readMergeQueue } from "./engine/merge-queue.mjs";
import { filesState, stateOf } from "./engine/state/index.mjs";
import { notifyEvent } from "./notify-events.mjs";
import { engineStale, readHealth, readQueue } from "./engine/tick.mjs";
import { listBindings } from "./engine/implementers.mjs";
import { readReview } from "./engine/reviews.mjs";
import { listRuns } from "./engine/runs.mjs";
import { expandCommand } from "./providers.mjs";
import { readJson, stateDir, writeJson } from "./state.mjs";
import { supervisorModeOf } from "./supervisor-mode.mjs";
import { formatSummary, needsUser, scan, summarize } from "./status.mjs";

// Equal pushes inside this window collapse into one.
export const NOTIFY_WINDOW_MS = 30 * 60_000;

// Records `key` in the `notify` state doc under the state lock. Returns false when the same key was sent inside the window.
function claimWindow(dir, key, now, windowMs) {
  let fresh = true;
  stateOf(dir).doc("notify").update((cur) => {
    const sent = Object.fromEntries(Object.entries(cur?.sent ?? {}).filter(([, at]) => now - at < windowMs));
    fresh = !(key in sent);
    return { v: 1, sent: fresh ? { ...sent, [key]: now } : sent };
  });
  return fresh;
}

// With `dir`, a push whose key (default: title and message) was sent inside `windowMs` is skipped. The process starts after
// the lock is released. Without `dir`, every call pushes.
const sendPush = (config, title, message, { dir = null, key = `${title}\n${message}`, windowMs = NOTIFY_WINDOW_MS, now = Date.now(), run = execFileSync } = {}) => {
  if (!config.notify.length) return false;
  try {
    if (dir && !claimWindow(dir, key, now, windowMs)) return false;
    const [cmd, ...args] = expandCommand(config.notify, { title, message });
    run(cmd, args, { stdio: "ignore" });
    return true;
  } catch (e) {
    ignore("a notification is best effort: a failing notify command must not stop the caller", e);
    return false;
  }
};

const CHANNELS = { push: sendPush };

// The only way to send a notification. `eventId` names an entry of the catalog (notify-events.mjs); an unknown id is a
// programming error and throws. `opts` (dir, key, windowMs, now, run) goes to the channel unchanged.
export const emitNotify = (config, eventId, { title, message }, opts = {}) => {
  const ev = notifyEvent(eventId);
  if (!ev) throw new Error(`unknown notify event: ${eventId}`);
  return CHANNELS[ev.channel](config, title, message, opts);
};

export function report(config, gh, { force = false, dryRun = false, now = Date.now() } = {}) {
  const dir = stateDir(config.root);
  const file = path.join(dir, "report.json");
  const last = readJson(file, { key: "", at: 0 });
  const state = filesState(dir);
  const sum = summarize(scan(config, gh, { withUnanswered: true }), { queue: readMergeQueue(state), runs: listRuns(dir), queued: readQueue(dir), bindings: listBindings(state), reviews: (pr) => readReview(state, pr) ?? null, decisions: openDecisions(dir) });
  // In autopilot the supervisor settles the rest: only what the maintainer must act on changes the key or pushes.
  const autopilot = supervisorModeOf(config, dir) === "autopilot";
  const decisions = autopilot ? sum.decisions.filter((d) => d.maintainerOnly) : sum.decisions;
  const key = JSON.stringify([autopilot ? [] : sum.toAct, sum.awaitingReview.map((p) => p.number), sum.blocked.map((b) => b.number), sum.unanswered, decisions.map((d) => d.id)]);
  const lines = [];
  const sentSummary = (force || key !== last.key) && (force || now - last.at >= 10 * 60_000) && (force || needsUser(sum) || (!autopilot && sum.toAct.length));
  if (sentSummary) lines.push(formatSummary(sum));
  // The engine host ticks every repository; a stale engine.json with ready work means it stopped.
  const health = readHealth(dir);
  const stalled = sum.readyQueue > 0 && engineStale(health, now);
  if (stalled && now - (last.stallAt || 0) > 3 * 3600_000) lines.push(`The engine has not ticked ${health?.lastTick ? `since ${health.lastTick}` : "yet"} with ${sum.readyQueue} issue(s) ready: open the APM board in Paseo (apm-flow doctor names the fix).`);
  if (!lines.length) return null;
  const message = lines.join("\n");
  if (!dryRun) {
    const needs = needsUser(sum);
    const eventId = stalled && lines.length === 1 && !sentSummary ? "engine.stalled" : needs ? "report.needs-you" : "report.status";
    emitNotify(config, eventId, { title: needs ? "APM needs you" : "APM status", message: message.split("\n").slice(0, sum.decisions.length ? 4 : 3).join(" / ") });
    writeJson(file, { key, at: now, stallAt: stalled ? now : last.stallAt || 0 });
  }
  return message;
}
