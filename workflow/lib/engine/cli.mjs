// What bin/apm-flow.mjs needs from the engine: the engine as the CLI runs it and the text the commands print.
import { repoSlug } from "../state.mjs";
import { allDecisions, describeDecision, openDecisions } from "./decisions.mjs";
import { ACTIVE_STATES } from "./runs.mjs";
import { botGh, makePublisher } from "./publisher.mjs";
import { pendingSignals } from "./signals.mjs";
import { ghMergedFacts } from "./landing.mjs";
import { createLauncher } from "./launcher.mjs";
import { refreshSnapshot } from "./snapshot.mjs";
import { providerQuotaStatus } from "../watch.mjs";
import { DEFAULT_INTERVAL_SECONDS, engineStale, readHealth, readQueue } from "./tick.mjs";

// The engine `apm-flow engine tick` runs. Without a backend it starts nothing: admitted work becomes a `ready` signal.
// With one (`engine tick --paseo`, how the board's engine host runs every tick) the launcher starts admitted work on
// it. The publisher posts reports with the bot identity (botGh, or `publishGh` when given) and archives agents on the
// backend. The runtime layer comes from store; the snapshot is refreshed from GitHub unless refresh is false. Admission
// gates each provider on its cached quota (cachedProviderStatus), the same status `engine panel` shows.
export function cliEngine(config, gh, dir, { store = null, refresh = true, now = () => Date.now(), backend = null, launcherDeps = {}, publishGh = null } = {}) {
  const backends = backend ? { [backend.kind]: backend } : {};
  return {
    dir, config, store, repo: repoSlug(config.root), now, gh,
    backends,
    launcher: backend ? createLauncher(config, dir, { backend: backend.kind, ...launcherDeps }) : null,
    publisher: makePublisher({ config, gh: publishGh ?? (() => botGh(config)), backends }),
    github: refresh ? { refresh: () => refreshSnapshot(dir, gh, config.root) } : null,
    mergedFacts: gh ? ghMergedFacts(gh) : null,
    intervalSeconds: config.engine?.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS,
    providerStatus: cachedProviderStatus(config, dir, now),
  };
}

// admit()'s providerStatus: the quota guard on the cached quota and the rate-limit cooldowns, never a probe (spec:
// engine.md, Providers). `engine panel` reports the same per provider, so the board shows "Paused (quota)" exactly
// when admission refuses for quota.
export const cachedProviderStatus = (config, dir, now = () => Date.now()) => (target, { startWork = false } = {}) =>
  providerQuotaStatus(config, dir, target, { probe: false, startWork, now: now() });

const age = (iso, now) => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};
const target = (r) => [r.ref?.issue ? `#${r.ref.issue}` : null, r.ref?.pr ? `PR #${r.ref.pr}` : null].filter(Boolean).join(" ") || "-";

export function formatRun(r, now = Date.now()) {
  const handle = r.backend?.agentId ? `agent ${String(r.backend.agentId).slice(0, 8)}` : r.backend?.kind ?? "-";
  const res = r.result ? ` · ${r.result.status} -> ${r.result.next}` : "";
  return `${r.run}  ${target(r)} ${r.role} ${r.state}${res} · ${r.provider || "-"} · ${handle} · attempt ${r.attempt ?? 1} · ${age(r.times?.updated || r.times?.admitted, now)} ago${r.note ? ` · ${r.note}` : ""}`;
}

// The runs that need someone: lost, no_report and failed runs not yet retried or answered, and waiting ones.
export const attentionRuns = (runs) => runs.filter((r) => (["lost", "no_report", "failed"].includes(r.state) && !r.routed) || r.state === "waiting");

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
