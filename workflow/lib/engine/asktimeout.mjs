// Measured asking (design 7.6): how long each permission request waits for the maintainer, a notification once it has
// waited `permissions.askTimeout`, and a lost run (routing retries it or asks the overseer) once it has waited `permissions.askTimeoutFatal`, so a stalled run
// never holds its slot overnight.
import { sendNotify } from "../notify.mjs";
import { ACTIVE_STATES, listRuns, transition, updateRun } from "./runs.mjs";
import { appendEvent, readEvents } from "./store.mjs";

const UNIT = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
export const durationMs = (v) => {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(String(v ?? "").trim());
  return m ? Number(m[1]) * UNIT[m[2]] : null;
};
export const waitMsOf = (ask, now) => (ask?.at ? Math.max(0, now - Date.parse(ask.at)) : null);

// One pass over the runs with a pending request. Each ask is notified once (`notified` on the ask) and fails its run
// at most once. Returns { notified: [...], failed: [...] } as { run, request, subject, waitMs }.
export async function askTimeouts(engine, { backend = null } = {}) {
  const now = engine.now();
  const soft = durationMs(engine.config?.permissions?.askTimeout ?? "5m");
  const hard = durationMs(engine.config?.permissions?.askTimeoutFatal ?? "60m");
  const out = { notified: [], failed: [] };
  if (!soft && !hard) return out;
  for (const r of listRuns(engine.dir).filter((x) => ACTIVE_STATES.includes(x.state))) {
    for (const [id, state] of Object.entries(r.permissions || {})) {
      const ask = r.asks?.[id];
      if (state !== "pending" || !ask) continue;
      const waitMs = waitMsOf(ask, now);
      if (waitMs == null) continue;
      const item = { run: r.run, request: id, subject: ask.subject, waitMs };
      const what = `${r.ref?.pr ? `PR #${r.ref.pr}` : r.ref?.issue ? `#${r.ref.issue}` : r.run} ${r.role}`;
      if (hard && waitMs >= hard) {
        const note = `permission ask timed out after ${engine.config?.permissions?.askTimeoutFatal ?? "60m"}: ${ask.subject}`;
        // The agent is archived and the run is `lost`: routing then retries it or asks the overseer, as for any lost run.
        try {
          const b = backend ?? engine.backends?.[r.backend?.kind];
          if (b && r.backend?.agentId) await b.archive(r.backend);
        } catch {}
        transition(engine.dir, r.run, "lost", { note }, now);
        appendEvent(engine.dir, { kind: "permission.timeout", run: r.run, request: id, subject: ask.subject, waitMs, resolution: "timeout" }, now);
        out.failed.push(item);
        break;
      }
      if (soft && waitMs >= soft && !ask.notified) {
        updateRun(engine.dir, r.run, (cur) => ({ asks: { ...(cur.asks || {}), [id]: { ...(cur.asks?.[id] || ask), notified: new Date(now).toISOString() } } }), now);
        sendNotify(engine.config, `${engine.repo}: ${what} is waiting`, `${what} has waited ${Math.round(waitMs / 60000)}m for permission to run: ${ask.subject}`);
        appendEvent(engine.dir, { kind: "permission.notify", run: r.run, request: id, subject: ask.subject, waitMs }, now);
        out.notified.push(item);
      }
    }
  }
  return out;
}

const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);

// Per profile: how many requests waited for the maintainer, how long (total and median), and the PRs merged under it, so
// "asks / merged PR" says how much a profile interrupts. A request counts once, however often it was decided again.
export function askStats(dir, { since = null } = {}) {
  const runs = new Map(listRuns(dir).map((r) => [r.run, r]));
  const profileOf = (run) => runs.get(run)?.profile ?? "(none)";
  const rows = new Map();
  const row = (p) => rows.get(p) ?? rows.set(p, { profile: p, asks: 0, merged: 0, waits: [] }).get(p);
  const seen = new Set();
  for (const e of readEvents(dir, { kind: "permission", since })) {
    const key = `${e.run}:${e.request}`;
    if (e.decision !== "pending" || seen.has(key)) continue;
    seen.add(key);
    row(profileOf(e.run)).asks++;
  }
  for (const e of [...readEvents(dir, { kind: "permission.answer", since }), ...readEvents(dir, { kind: "permission.resolved", since }), ...readEvents(dir, { kind: "permission.timeout", since })]) if (e.waitMs != null) row(profileOf(e.run)).waits.push(e.waitMs);
  for (const e of readEvents(dir, { kind: "merged", since })) {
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
