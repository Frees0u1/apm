// The scheduled report (`apm-flow report`, schedule job `report`): a notification through `notify` when what needs the
// maintainer changes, and when the engine looks stalled. It polls GitHub with gh only: zero LLM tokens.
import { execFileSync } from "node:child_process";
import { ignore } from "../../shared/ignore.mjs";
import path from "node:path";
import { openDecisions } from "./engine/decisions.mjs";
import { readMergeQueue } from "./engine/merge-queue.mjs";
import { filesState, stateOf } from "./engine/state/index.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import { hostTimeZone, localParts } from "../../shared/time-zone.mjs";
import { notifyEvent, renderNotify } from "../../shared/notify-events.mjs";
import { engineStale, readHealth, readQueue } from "./engine/tick.mjs";
import { listBindings } from "./engine/implementers.mjs";
import { readReview } from "./engine/reviews.mjs";
import { listRuns } from "./engine/runs.mjs";
import { quiesced } from "./engine/quiesce.mjs";
import { durationMs } from "./engine/asktimeout.mjs";
import { expandCommand } from "./providers.mjs";
import { readJson, repoSlug, stateDir, writeJson } from "./state.mjs";
import { supervisorModeOf } from "./supervisor-mode.mjs";
import { formatSummary, needsUser, scan, summarize } from "./status.mjs";

// Equal pushes inside this window collapse into one, unless `notifications.mergeWindow` says another.
export const NOTIFY_WINDOW_MS = 30 * 60_000;
// The inbox log keeps this many newest entries.
const LOG_MAX = 200;

const minutesOfDay = (at, timeZone) => {
  const { hour, minute } = localParts(at, timeZone);
  return hour * 60 + minute;
};
const clock = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

// True when `now` is inside quiet hours, read as local time in `timeZone` (default: the host zone). A window with
// from > to crosses midnight; from = to is empty.
const inQuietHours = (quiet, now, timeZone = hostTimeZone()) => {
  if (!quiet) return false;
  const [from, to, m] = [clock(quiet.from), clock(quiet.to), minutesOfDay(now, timeZone)];
  return from <= to ? m >= from && m < to : m >= from || m < to;
};

// The channel an event takes before the rate limit: the event's own, then the override for the supervisor mode, then
// quiet hours (a push becomes inbox). Pure: the caller passes the mode and the time.
export function resolveChannel(config, ev, { mode = null, now = Date.now() } = {}) {
  const rule = config.notifications?.events?.[ev.id];
  let channel = rule?.modes?.[mode]?.channel ?? rule?.channel ?? ev.channel;
  if (channel === "push" && inQuietHours(config.notifications?.quietHours, now, config.report?.timeZone || undefined)) channel = "inbox";
  return channel;
}

const windowOf = (config, ev) => durationMs(config.notifications?.events?.[ev.id]?.mergeWindow ?? config.notifications?.mergeWindow) ?? NOTIFY_WINDOW_MS;

// `sent` maps a key to { until, channel }: each entry expires at its own time, so a short window of one call never drops the
// keys of another. An entry from before this shape is a bare send time: it lives for the default window as a push.
const liveEntry = (e) => (typeof e === "number" ? { until: e + NOTIFY_WINDOW_MS, channel: "push" } : e);

// Under the state lock of the `notify` doc: collapses an equal key inside its window (null), turns a push over the rate
// limit into inbox, and appends the entry to the bounded log. A key recorded as inbox (quiet hours, rate limit) does not
// block a later push of the same key: quiet hours and the rate limit delay a notification, they never drop it.
// Returns the channel to act on, or null when collapsed.
function claim(dir, ev, channel, { key, title, message, repo, ref, now, windowMs, rateLimit }) {
  let result = null;
  stateOf(dir).doc("notify").update((cur) => {
    const sent = Object.fromEntries(Object.entries(cur?.sent ?? {}).map(([k, e]) => [k, liveEntry(e)]).filter(([, e]) => e.until > now));
    const log = cur?.log ?? [];
    const prior = sent[key];
    if (prior && !(prior.channel === "inbox" && channel === "push")) return { v: 1, sent, log };
    let final = channel;
    const per = rateLimit ? durationMs(rateLimit.per) : null;
    if (final === "push" && per && log.filter((e) => e.channel === "push" && now - e.at < per).length >= rateLimit.max) final = "inbox";
    result = final;
    return { v: 1, sent: { ...sent, [key]: { until: now + windowMs, channel: final } }, log: [...log, { at: now, event: ev.id, channel: final, title, message, repo, ref }].slice(-LOG_MAX) };
  });
  return result;
}

// The only way to send a notification. `eventId` names an entry of the catalog (shared/notify-events.mjs); an unknown id is a
// programming error and throws. The channel comes from `config.notifications` (resolveChannel): `off` sends nothing, `inbox`
// records the notification, `push` records it and runs the `notify` command. Returns true when it was pushed or recorded.
// With `dir`, an equal key (default: title and message) inside the merge window is skipped, and the supervisor mode, the
// rate limit and the log apply. Without `dir`, every call pushes and nothing is recorded. The process starts after the
// lock is released. `vars` feed the template of the event, which builds the title and the message. `opts`: dir, key
// (default: title and message), windowMs (wins over the config), now, run, repo (`owner/name` or null) and ref
// (`{ kind: "issue" | "pr", number }` or null): the log records both, and the template reads them as variables.
export const emitNotify = (config, eventId, vars, { dir = null, key, windowMs, now = Date.now(), run = execFileSync, repo = null, ref = null } = {}) => {
  const { title, message, channel: planned } = route(config, eventId, vars, { dir, key, windowMs, now, repo, ref, needCommand: true });
  try {
    const channel = planned();
    if (channel === "off" || !channel) return false;
    if (channel === "inbox") return Boolean(dir);
    const [cmd, ...args] = expandCommand(config.notify, { title, message });
    run(cmd, args, { stdio: "ignore" });
    return true;
  } catch (e) {
    ignore("a notification is best effort: a failing notify command must not stop the caller", e);
    return false;
  }
};

// The record step of a notification, without the delivery: resolves the channel, claims the key and writes the log under
// `dir`. For a sender that delivers the push itself (the board, `apm-flow notify emit`). A `push` is recorded even when
// `config.notify` is empty. Returns { channel, title, message }: `channel` is `off` (nothing recorded), `inbox`, `push`, or
// null when the merge window collapsed the key (nothing recorded). Unlike emitNotify, an error reaches the caller.
export const routeNotify = (config, eventId, vars, { dir, key, windowMs, now = Date.now(), repo = null, ref = null }) => {
  const { title, message, channel } = route(config, eventId, vars, { dir, key, windowMs, now, repo, ref, needCommand: false });
  return { channel: channel(), title, message };
};

// Shared by both senders. Throws on an unknown id (a programming error). Returns the text and `channel`, a function that
// resolves the channel and records it: emitNotify runs it inside its try, routeNotify lets errors out.
function route(config, eventId, vars, { dir, key, windowMs, now, repo, ref, needCommand }) {
  const ev = notifyEvent(eventId);
  if (!ev) throw new Error(`unknown notify event: ${eventId}`);
  const { title, message } = renderNotify(eventId, { ...vars, repo, ref }, config.report?.language ?? "en");
  key ??= `${title}\n${message}`;
  const channel = () => {
    let c = resolveChannel(config, ev, { mode: dir ? supervisorModeOf(config, dir) : null, now });
    if (c === "off" || (needCommand && c === "push" && !config.notify?.length)) return needCommand ? null : "off";
    if (dir) c = claim(dir, ev, c, { key, title, message, repo, ref, now, windowMs: windowMs ?? windowOf(config, ev), rateLimit: config.notifications?.rateLimit });
    return c;
  };
  return { title, message, channel };
}

// The notification log, newest first. An entry from before `repo` and `ref` existed reads with both null.
export const readNotifyLog = (dir) => (stateOf(dir).doc("notify").get(null)?.log ?? []).map((e) => ({ ...e, repo: e.repo ?? null, ref: e.ref ?? null })).reverse();

// The engine must be silent this long before the report job reloads the plugin: longer than a slow tick or a hot update's reload.
const RELOAD_AFTER_MS = 10 * 60_000;
const paseoReload = () => execFileSync("paseo", ["plugin", "reload", "apm"], { stdio: "pipe", encoding: "utf8", timeout: 60_000 });

// A stopped plugin: Paseo does not restart it, so the report job reloads it. Returns the line it told the maintainer, or
// null. plugin-reload.json in the repository's state directory holds { seen, reloadFor }, both a last tick:
//   - two looks: the first run that sees a stale tick only notes it (`seen`), and the next run reloads when the tick is
//     still the same. A machine that woke from sleep, or a hot update that just ended, has an old tick for a moment;
//   - once for each stopped period: `reloadFor` names the tick, and a plugin that stays stopped needs the maintainer;
//   - once for the machine: one plugin serves every repository, so plugin-reload.json beside the state directories holds
//     the time of the last reload, and no job reloads again inside RELOAD_AFTER_MS.
// Not while a quiesce marker explains the silence, and not for an engine that never ticked.
// The second look comes at least this long after the first: an engine that a hot update just started again ticks in that time.
const SECOND_LOOK_MS = 2 * 60_000;
function reloadStalledPlugin(config, dir, { now, dryRun, reloadPlugin }) {
  if (config.schedule?.reloadStalledPlugin === false) return null;
  const health = readHealth(dir);
  const tick = health?.lastTick;
  if (!tick || !(now - Date.parse(tick) > RELOAD_AFTER_MS) || !engineStale(health, now)) return null;
  const file = path.join(dir, "plugin-reload.json");
  const last = readJson(file, {});
  // A hot update stops the ticks on purpose and reloads the plugin itself. A look in its quiet window does not count,
  // and it drops the look before it: the two looks must both come after the window, with time for a tick between them.
  if (quiesced(dir, now)) {
    if (!dryRun && last.seen) writeJson(file, { reloadFor: last.reloadFor });
    return null;
  }
  if (last.reloadFor === tick) return null;
  if (last.seen !== tick) {
    if (!dryRun) writeJson(file, { ...last, seen: tick, seenAt: now });
    return null;
  }
  if (now - (last.seenAt || 0) < SECOND_LOOK_MS) return null;
  const shared = path.join(path.dirname(dir), "plugin-reload.json");
  if (now - (readJson(shared, {}).at || 0) < RELOAD_AFTER_MS) return null;
  if (dryRun) return `The engine has not ticked since ${tick}: would reload the APM plugin.`;
  writeJson(shared, { at: now });
  let outcome;
  try {
    reloadPlugin();
    outcome = "reloaded the APM plugin (paseo plugin reload apm). If it does not tick again, restart Paseo from the current login session and run apm-flow doctor";
  } catch (e) {
    outcome = `could not reload the APM plugin (${(firstLine(e.stderr) || firstLine(e.message)).slice(0, 200)}): run paseo plugin reload apm and apm-flow doctor`;
  }
  writeJson(file, { seen: tick, reloadFor: tick });
  const line = `The engine has not ticked since ${tick}: ${outcome}.`;
  emitNotify(config, "engine.stalled", { summary: line, needs: true }, { dir, now, windowMs: 0, repo: repoSlug(config.root) });
  return line;
}

export function report(config, gh, { force = false, dryRun = false, now = Date.now(), reloadPlugin = paseoReload, env = process.env } = {}) {
  const dir = stateDir(config.root, env);
  // First, and with its own notification: it needs no GitHub call, and a stopped engine is often a host without one.
  const reloaded = reloadStalledPlugin(config, dir, { now, dryRun, reloadPlugin });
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
  if (!lines.length) return reloaded;
  const message = lines.join("\n");
  if (!dryRun) {
    const needs = needsUser(sum);
    const eventId = !sentSummary ? "engine.stalled" : needs ? "report.needs-you" : "report.status";
    emitNotify(config, eventId, { summary: message.split("\n").slice(0, sum.decisions.length ? 4 : 3).join(" / "), needs }, { dir, now, windowMs: 0, repo: repoSlug(config.root) });
    writeJson(file, { key, at: now, stallAt: stalled ? now : last.stallAt || 0 });
  }
  return reloaded ? `${reloaded}\n${message}` : message;
}
