// Measured asking (design 7.6): how long each permission request waits for the maintainer, a notification once it has
// waited `permissions.askTimeout`, and a second one once it has waited `permissions.askTimeoutFatal`. The run keeps waiting: an ask never ends an agent.
import { engineState, stateOf } from "./state/index.mjs";
import { emitNotify } from "../notify.mjs";
import { readMode, supervisorModeOf } from "../supervisor-mode.mjs";
import { ACTIVE_STATES, listRuns, updateRun } from "./runs.mjs";


const UNIT = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
export const durationMs = (v) => {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(String(v ?? "").trim());
  return m ? Number(m[1]) * UNIT[m[2]] : null;
};
export const waitMsOf = (ask, now) => (ask?.at ? Math.max(0, now - Date.parse(ask.at)) : null);

// One pass over the runs with a pending request. Each ask is notified once (`notified` on the ask) and escalated once
// (`escalated` on the ask). Returns { notified: [...], escalated: [...] } as { run, request, subject, waitMs }.
export async function askTimeouts(engine) {
  const now = engine.now();
  const soft = durationMs(engine.config?.permissions?.askTimeout ?? "5m");
  const hard = durationMs(engine.config?.permissions?.askTimeoutFatal ?? "60m");
  const out = { notified: [], escalated: [] };
  if (!soft && !hard) return out;
  for (const r of listRuns(engineState(engine)).filter((x) => ACTIVE_STATES.includes(x.state))) {
    for (const [id, state] of Object.entries(r.permissions || {})) {
      const ask = r.asks?.[id];
      if (state !== "pending" || !ask) continue;
      const waitMs = waitMsOf(ask, now);
      if (waitMs == null) continue;
      const item = { run: r.run, request: id, subject: ask.subject, waitMs };
      const what = `${r.ref?.pr ? `PR #${r.ref.pr}` : r.ref?.issue ? `#${r.ref.issue}` : r.run} ${r.role}`;
      // An unanswered ask never ends the agent: only finishing the work or the maintainer's cancel or deny does. Past the
      // fatal threshold the maintainer is reminded once more, and the run keeps waiting under Waits on you.
      if (hard && waitMs >= hard && !ask.escalated) {
        updateRun(engineState(engine), r.run, (cur) => ({ asks: { ...(cur.asks || {}), [id]: { ...(cur.asks?.[id] || ask), escalated: new Date(now).toISOString() } } }), now);
        emitNotify(engine.config, "permission.still-waiting", { title: `${engine.repo}: ${what} is still waiting`, message: `${what} has waited ${Math.round(waitMs / 60000)}m for permission to run: ${ask.subject}. It keeps waiting until you answer.` }, { dir: engine.dir, now });
        engineState(engine).events.append({ kind: "permission.timeout", run: r.run, request: id, subject: ask.subject, waitMs, resolution: "waiting" }, now);
        out.escalated.push(item);
        continue;
      }
      if (soft && waitMs >= soft && !ask.notified) {
        updateRun(engineState(engine), r.run, (cur) => ({ asks: { ...(cur.asks || {}), [id]: { ...(cur.asks?.[id] || ask), notified: new Date(now).toISOString() } } }), now);
        // In autopilot the supervisor settles routine requests first and escalates a stuck one itself, so no soft push.
        // While it cannot act (quiet period, or no authorized agent) nobody escalates, so the soft push stays.
        const supervisorActs = supervisorModeOf(engine.config, engine.dir) === "autopilot" && !engineState(engine).doc("supervisor").get(null)?.quiet && Boolean(readMode(engine.dir)?.authorizedAgentId);
        const pushed = !supervisorActs;
        if (pushed) emitNotify(engine.config, "permission.waiting", { title: `${engine.repo}: ${what} is waiting`, message: `${what} has waited ${Math.round(waitMs / 60000)}m for permission to run: ${ask.subject}` }, { dir: engine.dir, now });
        engineState(engine).events.append({ kind: "permission.notify", run: r.run, request: id, subject: ask.subject, waitMs, ...(pushed ? {} : { pushed: false, reason: "autopilot" }) }, now);
        out.notified.push(item);
      }
    }
  }
  return out;
}

const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);

// Per profile: how many requests waited for the maintainer, how long (total and median), and the PRs merged under it, so
// "asks / merged PR" says how much a profile interrupts. A request counts once, however often it was decided again.
const ASK_KINDS = new Set(["permission", "permission.answer", "permission.resolved", "permission.timeout", "merged"]);

export function askStats(dir, { since = null, runRecords = () => listRuns(stateOf(dir)), read = ({ since }) => stateOf(dir).events.read({ since }) } = {}) {
  const runs = new Map(runRecords().map((r) => [r.run, r]));
  const events = Object.groupBy(read({ since, kinds: ASK_KINDS }), (event) => event.kind);
  const profileOf = (run) => runs.get(run)?.profile ?? "(none)";
  const rows = new Map();
  const row = (p) => rows.get(p) ?? rows.set(p, { profile: p, asks: 0, merged: 0, waits: [] }).get(p);
  const seen = new Set();
  for (const e of events.permission ?? []) {
    const key = `${e.run}:${e.request}`;
    if (e.decision !== "pending" || seen.has(key)) continue;
    seen.add(key);
    row(profileOf(e.run)).asks++;
  }
  for (const kind of ["permission.answer", "permission.resolved", "permission.timeout"]) {
    for (const e of events[kind] ?? []) if (e.waitMs != null) row(profileOf(e.run)).waits.push(e.waitMs);
  }
  for (const e of events.merged ?? []) {
    // The engine merges; the merge counts for the profile the issue's implementer ran under.
    const impl = [...runs.values()].filter((r) => r.role === "implementer" && (r.ref?.pr === e.pr || (e.issue && r.ref?.issue === e.issue))).at(-1);
    row(impl?.profile ?? "(none)").merged++;
  }
  return [...rows.values()].map(({ waits, ...r }) => ({ ...r, perMerged: r.merged ? Number((r.asks / r.merged).toFixed(2)) : null, waitTotalMs: waits.reduce((a, b) => a + b, 0), waitMedianMs: median(waits) }));
}

export function formatAskStats(rows) {
  if (!rows.length) return "";
  const mins = (ms) => (ms == null ? "-" : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);
  return ["", "Permission asks (requests that waited for you)", ...rows.map((r) => `  ${r.profile.padEnd(16)} ${String(r.asks).padStart(4)} asks · ${r.merged} merged${r.perMerged != null ? ` · ${r.perMerged} asks/merged PR` : ""} · wait ${mins(r.waitTotalMs)} total, ${mins(r.waitMedianMs)} median`)].join("\n");
}
