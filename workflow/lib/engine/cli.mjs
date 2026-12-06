// What bin/apm-flow.mjs needs from the engine: the engine as the CLI runs it, the bridge from the older record paths
// into the registry, and the text the commands print.
import { repoSlug } from "../state.mjs";
import { processBackend } from "./backends/process.mjs";
import { allDecisions, describeDecision, openDecisions } from "./decisions.mjs";
import { ACTIVE_STATES, createRun, newRun, readRun, transition } from "./runs.mjs";
import { pendingSignals } from "./signals.mjs";
import { refreshSnapshot } from "./snapshot.mjs";
import { engineStale, readHealth, readQueue } from "./tick.mjs";

// The engine `apm-flow engine tick` runs: the process backend for runs `spawn` started, no launcher yet (the Paseo
// launcher is W2: admitted work becomes a `ready` signal), the snapshot refreshed from GitHub unless refresh is false.
export function cliEngine(config, gh, dir, { refresh = true, now = () => Date.now() } = {}) {
  return {
    dir, config, repo: repoSlug(config.root), now, gh,
    backends: { process: processBackend() },
    launcher: null,
    github: refresh ? { refresh: () => refreshSnapshot(dir, gh, config.root) } : null,
  };
}

// Records `apm-flow spawn`'s detached process as a run (process backend), so the registry tracks it like any run.
export function recordSpawn(dir, { run, repo, issue, pr, role, phase, provider, model, effort, permissionMode, pid, logFile, overseer = null }, now = Date.now()) {
  const record = newRun({
    run, repo, issue, pr, role, phase, provider, model: model && model !== "(default)" ? model : null, thinking: effort && effort !== "(default)" ? effort : null,
    permission: permissionMode ? { policy: null, mode: permissionMode } : null, startedBy: { kind: "spawn", overseer }, backend: { kind: "process" },
  }, now);
  createRun(dir, record, now);
  transition(dir, run, "starting", {}, now);
  return transition(dir, run, "running", { backend: { kind: "process", pid, logFile } }, now);
}

// `report parse --record` of a run the registry knows: the worker posted its own report (legacy delivery), so the run
// is ended, reported and recorded in one step. An invalid report changes nothing here (the ledger counts the miss).
// Returns the run's new state, or null when the registry does not know the run.
export function recordReport(dir, run, report, now = Date.now()) {
  const cur = run ? readRun(dir, run) : null;
  if (!cur || !report) return null;
  if (ACTIVE_STATES.includes(cur.state)) {
    if (cur.state === "queued") return transition(dir, run, "cancelled", { note: "recorded before it started" }, now).state;
    transition(dir, run, "ended", {}, now);
  }
  const at = readRun(dir, run);
  if (at.state === "ended") transition(dir, run, "reported", { result: report, delivery: { ...(at.delivery || {}), source: "comment", at: new Date(now).toISOString() } }, now);
  const rep = readRun(dir, run);
  if (["reported", "published"].includes(rep.state)) return transition(dir, run, "recorded", { routed: { at: new Date(now).toISOString(), next: report.next, by: "report parse --record" } }, now).state;
  return rep.state;
}

const age = (iso, now) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};
const target = (r) => [r.ref?.issue ? `#${r.ref.issue}` : null, r.ref?.pr ? `PR #${r.ref.pr}` : null].filter(Boolean).join(" ") || "-";

export function formatRun(r, now = Date.now()) {
  const handle = r.backend?.agentId ? `agent ${String(r.backend.agentId).slice(0, 8)}` : r.backend?.pid ? `pid ${r.backend.pid}` : r.backend?.kind ?? "-";
  const res = r.result ? ` · ${r.result.status} -> ${r.result.next}` : "";
  return `${r.run}  ${target(r)} ${r.role} ${r.state}${res} · ${r.provider || "-"} · ${handle} · attempt ${r.attempt ?? 1} · ${age(r.times?.updated || r.times?.admitted, now)} ago${r.note ? ` · ${r.note}` : ""}`;
}

// The runs that need someone: lost and no_report runs not yet retried or answered, and waiting ones.
export const attentionRuns = (runs) => runs.filter((r) => (["lost", "no_report"].includes(r.state) && !r.routed) || r.state === "waiting");

export function formatEngineStatus(dir, runs, now = Date.now()) {
  const h = readHealth(dir);
  const counts = {};
  for (const r of runs) counts[r.state] = (counts[r.state] || 0) + 1;
  const lines = [
    h ? `Engine       last tick ${age(h.lastTick, now)} ago on ${h.host} (${h.durationMs} ms)${engineStale(h, now) ? " · stale: no tick for three intervals" : ""}${h.error ? ` · error: ${h.error}` : ""}` : "Engine       no tick yet (apm-flow engine tick)",
    `Snapshot     ${h?.snapshotAt ? `${age(h.snapshotAt, now)} old` : "none"}`,
    `Runs         ${Object.keys(counts).length ? Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") : "none"}`,
    `Queue        ${readQueue(dir).length} job(s) waiting to start`,
    `Signals      ${pendingSignals(dir).length} pending`,
    `Decisions    ${openDecisions(dir).length} open`,
  ];
  return lines.join("\n");
}

export function formatDecisions(dir, { all = false } = {}) {
  const ds = all ? allDecisions(dir) : openDecisions(dir);
  if (!ds.length) return all ? "no decision requests" : "no open decision requests";
  return ds.map((d) => (d.status === "open" ? describeDecision(d) : `${d.id} ${d.status}: ${d.answer?.option}${d.answer?.note ? ` (${d.answer.note})` : ""} by ${d.answer?.by ?? "-"} · ${d.question}`)).join("\n");
}

export { ACTIVE_STATES };
