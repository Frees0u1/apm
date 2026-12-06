// One engine tick (03 section 3.5): snapshot -> reconcile -> collect -> route -> fill -> signals -> health.
// Deterministic code with no LLM context. Every step catches its own error, so one failing step never stops the
// others, and the health record says what failed.
//
// engine = {
//   dir, config, repo,
//   backends: { [kind]: backend }   launcher backends (backend.mjs); runs are reconciled by the backend of their kind
//   launcher: { backend, build(job, decision, run) -> { prompt, cwd, title } } | null
//                                    null: the engine admits ready work but starts nothing; it queues a `ready` signal
//                                    for the overseer instead (only when a slot is free, #138)
//   publisher: async (run) -> { published: true } | null   (W3; without one, reports stay `reported`)
//   github: { refresh() -> snapshot } | null                 null: the cached snapshot is used
//   gh: the live gh helper (for scan() on the snapshot) | null
//   retryBudget (default 1), startGraceMs (default 120 s), reasks (default 2), now()
// }
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pickIssue } from "../protocol.mjs";
import { extractReport, formatLine, pidAlive, routeOf } from "../report.mjs";
import { scan, summarize } from "../status.mjs";
import { signalKeys } from "../watch.mjs";
import { admit, gatherAdmitContext } from "./admit.mjs";
import { runLabels, runTitle, stateFromAgent } from "./backend.mjs";
import { answeredDecisions, markApplied, requestDecision } from "./decisions.mjs";
import { syncLedgerView } from "./ledgerview.mjs";
import { awaitsRecord, createRun, listRuns, newRun, transition, updateRun } from "./runs.mjs";
import { enqueue, pruneSignals } from "./signals.mjs";
import { readSnapshot, snapshotGh } from "./snapshot.mjs";
import { ENGINE, locked, QUEUE, readJson, writeJson } from "./store.mjs";

export const DEFAULT_INTERVAL_SECONDS = 30;
// How long a legacy run may stay ended without `report parse --record` before it needs someone (status, a run signal).
export const RECORD_GRACE_MS = 10 * 60_000;
export const unrecordedTooLong = (r, now = Date.now(), graceMs = RECORD_GRACE_MS) =>
  awaitsRecord(r) && now - Date.parse(r.times?.ended || r.times?.updated) > graceMs;
// The key of a `ready` signal: a PR's job by its PR, an issue's by its issue, so neither collides with the other.
export const readyKey = (job) => `ready:${job.role}:${job.pr ? `pr-${job.pr}` : `issue-${job.issue}`}`;
// The message that re-asks an agent for its report (spike S3: the same loop the Paseo CLI uses).
export const REASK = "Your run ended without a valid apm-report block. Respond again with only your final report: one ```apm-report fenced JSON block as workflow/spec/report.md describes, nothing else.";
const LIVE = ["starting", "running", "waiting"];
const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

const jobOf = (r, extra = {}) => ({ role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, phase: r.phase, ...extra });

// 2. Reconcile: list every backend's agents by label and compare with the registry. Events are hints only (spike S1).
export async function reconcile(engine, runs) {
  const now = engine.now();
  const out = [];
  for (const [kind, backend] of Object.entries(engine.backends || {})) {
    const mine = runs.filter((r) => r.backend?.kind === kind && LIVE.includes(r.state));
    if (!mine.length) continue;
    const agents = await backend.list({ labels: { "apm.repo": engine.repo }, runs: mine });
    const byRun = new Map(agents.map((a) => [a.labels?.["apm.run"], a]));
    for (const r of mine) {
      const agent = byRun.get(r.run) ?? null;
      // A run that is still starting may not be listed yet.
      if (!agent && r.state === "starting" && now - Date.parse(r.times.starting || r.times.admitted) < (engine.startGraceMs ?? 120_000)) continue;
      const to = stateFromAgent(agent);
      if (!to || to === r.state) continue;
      const note = to === "lost" ? "backend gone, no end event" : to === "ended" && agent?.status === "error" ? "agent ended in error" : null;
      transition(engine.dir, r.run, to, note ? { note } : {}, now);
      out.push({ run: r.run, from: r.state, to });
    }
  }
  return out;
}

// Whether a report found for a run belongs to it: its role, and its run id, issue and PR where the report names them.
export function reportMatches(report, r) {
  if (!report || report.role !== r.role) return false;
  if (report.run && report.run !== r.run) return false;
  if (report.issue && r.ref?.issue && Number(report.issue) !== Number(r.ref.issue)) return false;
  if (report.pr && r.ref?.pr && Number(report.pr) !== Number(r.ref.pr)) return false;
  return true;
}

// Collect: an ended run's report from its last turn; re-ask up to `reasks` times; then no_report with the sources
// checked. A backend with legacy delivery (the worker posts its own report) is never moved from here: its run stays
// `ended` (marked legacy, the log's report kept as a hint) until `report parse --record` confirms the comment, and
// `status` lists it past the grace (attentionRuns), so it is never silent and never recorded from the log alone.
export async function collect(engine, runs) {
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.state === "ended")) {
    const backend = engine.backends?.[r.backend?.kind];
    if (!backend) continue;
    const turn = await backend.lastTurn(r.backend);
    const { report, errors } = turn ? extractReport(turn.text, { lenient: true }) : { report: null, errors: ["no last turn"] };
    const valid = reportMatches(report, r) ? report : null;
    if (backend.delivery === "legacy") {
      const logReport = valid ? formatLine(valid) : null;
      if (!r.delivery?.legacy || r.delivery.logReport !== logReport) updateRun(engine.dir, r.run, { delivery: { ...(r.delivery || {}), legacy: true, logReport } }, now);
      continue;
    }
    if (valid) {
      transition(engine.dir, r.run, "reported", { result: valid, delivery: { ...(r.delivery || {}), source: "last-turn", at: turn.at ?? new Date(now).toISOString() } }, now);
      out.push({ run: r.run, to: "reported", line: formatLine(valid) });
      continue;
    }
    const asks = r.delivery?.asks ?? 0;
    const why = report && report.role !== r.role ? `report role ${report.role} is not ${r.role}` : report ? `the report names another run (${report.run ?? `#${report.issue ?? report.pr}`})` : errors.join("; ");
    if (asks < (engine.reasks ?? 2)) {
      await backend.send(r.backend, REASK);
      transition(engine.dir, r.run, "running", { delivery: { ...(r.delivery || {}), asks: asks + 1, lastError: why } }, now);
      out.push({ run: r.run, to: "running", reask: asks + 1 });
    } else {
      transition(engine.dir, r.run, "no_report", { note: why, delivery: { ...(r.delivery || {}), checked: ["last turn"], lastError: why } }, now);
      out.push({ run: r.run, to: "no_report" });
    }
  }
  return out;
}

// Publish (W3 plugs in engine.publisher). Without a publisher, a report stays `reported` and is still routed.
export async function publish(engine, runs) {
  if (!engine.publisher) return [];
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.state === "reported")) {
    const res = await engine.publisher(r);
    if (res?.published) {
      transition(engine.dir, r.run, "published", { delivery: { ...(r.delivery || {}), published: res } }, now);
      out.push({ run: r.run, to: "published" });
    }
  }
  return out;
}

const retryDecision = (r, what) => ({
  key: `run:${r.run}:${r.state}`,
  question: `${r.role} for ${r.ref?.pr ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} (run ${r.run}, attempt ${r.attempt}) ${what}.`,
  options: [{ id: "A", label: "retry" }, { id: "B", label: "ask the maintainer" }, { id: "C", label: "drop it" }],
  ref: r.ref, run: r.run,
});

// 3. Route: apply the routing table to reported results; lost, no_report and failed runs are retried within the budget
// or raise a decision request. Each run is routed once (`routed`). A legacy run ended for longer than the record grace
// without `report parse --record` raises a run signal. Returns { routed, jobs, signals }.
export function route(engine, runs) {
  const now = engine.now();
  const jobs = [];
  const sigs = [];
  const routed = [];
  const budget = engine.retryBudget ?? 1;
  for (const r of runs) {
    if (r.routed) continue;
    if (["reported", "published"].includes(r.state) && r.result) {
      const res = r.result;
      const rt = routeOf(res);
      if (!rt) continue;
      sigs.push({ key: `run:${r.run}:${res.status}`, kind: "run", text: `${formatLine(res)} (run ${r.run})`, ref: r.ref });
      if (rt.next === "verify" && r.ref?.pr) jobs.push({ role: "verifier", issue: r.ref.issue, pr: r.ref.pr, cause: r.run });
      else if (rt.next === "verify" && res.pr) jobs.push({ role: "verifier", issue: r.ref?.issue ?? res.issue, pr: res.pr, cause: r.run });
      else if (rt.next === "implementer" && (r.ref?.pr || res.pr)) jobs.push({ role: "implementer", phase: "revise", issue: r.ref?.issue ?? res.issue, pr: r.ref?.pr ?? res.pr, cause: r.run });
      else if (rt.next === "retry") {
        if ((r.attempt ?? 1) <= budget) jobs.push(jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: r.run, continuation: true }));
        else requestDecision(engine.dir, retryDecision(r, `reported failed again: ${res.summary || "no summary"}`), now);
      }
      if (r.state === "published") transition(engine.dir, r.run, "recorded", { routed: { at: new Date(now).toISOString(), next: rt.next } }, now);
      else updateRun(engine.dir, r.run, { routed: { at: new Date(now).toISOString(), next: rt.next } }, now);
      routed.push({ run: r.run, next: rt.next });
    } else if (["lost", "no_report", "failed"].includes(r.state)) {
      const what = r.state === "lost" ? "was lost (its agent is gone and no end was seen)" : r.state === "failed" ? `failed to start (${r.note || "no detail"})` : `ended without a report (${r.note || "checked the last turn"})`;
      sigs.push({ key: `run:${r.run}:${r.state}`, kind: "run", text: `${r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} ${r.role} ${r.state} (run ${r.run})`, ref: r.ref });
      if ((r.attempt ?? 1) <= budget) jobs.push(jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: r.run, continuation: true }));
      else requestDecision(engine.dir, retryDecision(r, what), now);
      updateRun(engine.dir, r.run, { routed: { at: new Date(now).toISOString(), next: (r.attempt ?? 1) <= budget ? "retry" : "decision" } }, now);
      routed.push({ run: r.run, next: (r.attempt ?? 1) <= budget ? "retry" : "decision" });
    } else if (unrecordedTooLong(r, now, engine.recordGraceMs ?? RECORD_GRACE_MS)) {
      // The worker posts its own report: the engine never records it from the log, it only says the run is due.
      sigs.push({ key: `run:${r.run}:unrecorded`, kind: "run", text: `${r.ref?.pr && r.role !== "implementer" ? `PR #${r.ref.pr}` : `#${r.ref?.issue}`} ${r.role} ended without a recorded report (run ${r.run}${r.delivery?.logReport ? `; its log says ${r.delivery.logReport}` : ""}): record it with apm-flow report parse --record --run ${r.run}`, ref: r.ref });
    }
  }
  // Answered decisions about runs: A retry, B a signal for the maintainer, C nothing.
  for (const d of answeredDecisions(engine.dir)) {
    const r = d.run ? runs.find((x) => x.run === d.run) : null;
    const opt = d.answer.option;
    if (r && opt === "A") jobs.push(jobOf(r, { attempt: (r.attempt ?? 1) + 1, cause: d.id, continuation: true }));
    if (opt === "B") sigs.push({ key: `decision:${d.id}`, kind: "decision", text: `${d.id} needs the maintainer: ${d.question}${d.answer.note ? ` (${d.answer.note})` : ""}`, ref: d.ref });
    markApplied(engine.dir, d.id, opt === "A" ? "retry" : opt === "B" ? "maintainer" : "none", now);
  }
  return { routed, jobs, signals: sigs };
}

// Ready implementer work from the snapshot: PendingPick issues without a PR, in pick order (scan()'s rule). An issue
// with an implementer run admitted since the issue last changed is not ready again: that run (or its retry, which
// routing owns) is its work, even while the snapshot still shows the old label.
export function readyFromSnapshot(snap, config, runsList = []) {
  if (!snap) return [];
  const taken = (i) => runsList.some((r) => r.role === "implementer" && r.ref?.issue === i.number && !(Date.parse(i.updated_at) > Date.parse(r.times?.admitted)));
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => (p.headRefName?.startsWith(config.branchPrefix) ? Number(p.headRefName.slice(config.branchPrefix.length)) : null)).filter(Boolean));
  let rest = snap.issues.filter((i) => names(i).includes("PendingPick") && !linked.has(i.number) && !taken(i));
  const out = [];
  for (let next; (next = pickIssue(rest, open, config.dependsPattern, config.labels || [])); rest = rest.filter((i) => i !== next)) out.push(next);
  return out;
}

// Starts one admitted job on the launcher's backend. Returns the run.
export async function launch(engine, job, decision) {
  const now = engine.now();
  const backend = engine.backends[engine.launcher.backend];
  const record = newRun({
    repo: engine.repo, issue: job.issue, pr: job.pr, role: job.role, phase: decision.job.phase, attempt: job.attempt ?? 1,
    provider: decision.provider, model: decision.model, thinking: decision.thinking, permission: decision.permission,
    startedBy: { kind: "engine", cause: job.cause ?? null }, backend: { kind: backend.kind },
  }, now);
  createRun(engine.dir, record, now);
  transition(engine.dir, record.run, "starting", {}, now);
  try {
    const built = await engine.launcher.build(job, decision, record);
    const handle = await backend.create({
      run: record.run, title: runTitle(record, built.title), cwd: built.cwd, worktree: built.worktree ?? null, prompt: built.prompt,
      provider: decision.paseo?.provider ?? decision.provider, model: decision.paseo?.model ?? decision.model, thinking: decision.paseo?.thinking ?? decision.thinking,
      mode: decision.permission?.mode, labels: runLabels(record), metadata: { "apm.run": record.run }, idempotencyKey: record.run,
    });
    return transition(engine.dir, record.run, "running", { backend: { ...handle, kind: backend.kind } }, engine.now());
  } catch (e) {
    return transition(engine.dir, record.run, "failed", { note: `start failed: ${e.message}` }, engine.now());
  }
}

// The durable job queue: jobs routing made (a verifier to start, a retry) survive a refusal (capacity, quota, a hold)
// and are tried again every tick. A job refused because the same run is already live is dropped.
const jobKey = (j) => `${j.role}:${j.issue ?? "-"}:${j.pr ?? "-"}:${j.phase ?? "-"}:${j.attempt ?? 1}`;
export const readQueue = (dir) => readJson(path.join(dir, QUEUE), { v: 1, jobs: [] }).jobs || [];
export function editQueue(dir, edit) {
  return locked(dir, "queue.lock", () => {
    const jobs = edit(readQueue(dir));
    writeJson(path.join(dir, QUEUE), { v: 1, jobs });
    return jobs;
  });
}
export function enqueueJobs(dir, jobs, now = Date.now()) {
  if (!jobs.length) return readQueue(dir);
  return editQueue(dir, (q) => {
    const have = new Set(q.map((x) => x.key));
    return [...q, ...jobs.filter((j) => !have.has(jobKey(j))).map((j) => ({ key: jobKey(j), job: j, at: new Date(now).toISOString(), reasons: [] }))];
  });
}

// 4. Fill capacity: route's jobs first, then ready work. Each job passes admit(); admitted ones are launched, or, with no
// launcher, announced once as a `ready` signal. Work refused for capacity is never announced (#138). Without a
// launcher a queued job stays queued (and keeps its slot) until a run for it exists, so an ignored signal loses nothing.
export async function fill(engine, jobs, snap) {
  const out = { started: [], admitted: [], refused: [] };
  if (!engine.dryRun) enqueueJobs(engine.dir, jobs, engine.now());
  const queued = engine.dryRun ? jobs.map((j) => ({ key: jobKey(j), job: j })) : readQueue(engine.dir);
  const done = new Set();
  const why = new Map();
  const open = snap ? new Set(snap.issues.map((i) => i.number)) : undefined;
  const working = snap ? snap.issues.filter((i) => names(i).includes("Working")).length : null;
  const extra = {};
  const ready = readyFromSnapshot(snap, engine.config, listRuns(engine.dir)).map((i) => ({ role: "implementer", issue: i.number, phase: "implement", ready: true }));
  for (const { key, job } of [...queued, ...ready.map((j) => ({ key: null, job: j }))]) {
    const issue = snap && job.issue ? snap.issues.find((i) => i.number === job.issue) ?? null : undefined;
    const ctx = gatherAdmitContext(engine.config, engine.dir, { job, now: engine.now(), working, issue, openIssues: open });
    for (const [role, n] of Object.entries(extra)) ctx.active[role] = (ctx.active[role] || 0) + n;
    const d = admit(job, ctx);
    if (!d.ok) {
      out.refused.push({ job, reasons: d.reasons });
      if (key && d.reasons.some((r) => r.startsWith("already running"))) done.add(key);
      else if (key) why.set(key, d.reasons);
      continue;
    }
    if (engine.launcher && !engine.dryRun) {
      if (key) done.add(key);
      const run = await launch(engine, job, d);
      out.started.push({ job, run: run.run, state: run.state });
    } else {
      extra[job.role] = (extra[job.role] || 0) + 1;
      out.admitted.push({ job, decision: d });
    }
  }
  if (!engine.dryRun) editQueue(engine.dir, (q) => q.filter((x) => !done.has(x.key)).map((x) => (why.has(x.key) ? { ...x, reasons: why.get(x.key) } : x)));
  return out;
}

// The GitHub signals the snapshot shows (the keys `ack` takes), via scan() on the snapshot.
export function githubSignals(engine, snap) {
  if (!snap || !engine.gh) return [];
  const sum = summarize(scan(engine.config, snapshotGh(engine.gh, snap), { withUnanswered: true }));
  return signalKeys(sum).map((s) => ({ key: s.key, kind: "github", text: s.text }));
}

export const readHealth = (dir) => readJson(path.join(dir, ENGINE), null);

// The single-engine lease (engine.lease): one tick at a time per repository, so two `engine tick`s never both admit
// and launch the same job. A lease whose holder is gone (same host, dead pid) or older than LEASE_MS is taken over.
export const LEASE = "engine.lease";
export const LEASE_MS = 10 * 60_000;
export function acquireLease(dir, { now = Date.now(), host = os.hostname(), pid = process.pid, alive = pidAlive } = {}) {
  return locked(dir, "engine.lease.lock", () => {
    const file = path.join(dir, LEASE);
    const cur = readJson(file, null);
    const held = cur && !(cur.host === host && cur.pid === pid) && now - Date.parse(cur.at) < LEASE_MS && !(cur.host === host && !alive(cur.pid));
    if (held) return { ok: false, holder: cur };
    const lease = { v: 1, host, pid, at: new Date(now).toISOString(), token: `${host}:${pid}:${now}` };
    writeJson(file, lease);
    return { ok: true, lease };
  });
}
export function releaseLease(dir, lease) {
  return locked(dir, "engine.lease.lock", () => {
    const file = path.join(dir, LEASE);
    if (readJson(file, null)?.token === lease?.token) fs.rmSync(file, { force: true });
  });
}

// One tick under the engine lease. Returns the summary also written (without the detail lists) to engine.json, or
// { skipped: "lease", holder } when another engine is ticking.
export async function tick(engine) {
  const got = acquireLease(engine.dir, { now: engine.now(), host: engine.host ?? os.hostname() });
  if (!got.ok) return { skipped: "lease", holder: got.holder, errors: [] };
  try {
    return await tickOnce(engine);
  } finally {
    releaseLease(engine.dir, got.lease);
  }
}

async function tickOnce(engine) {
  const started = engine.now();
  const errors = [];
  const step = async (name, fn, fallback) => {
    try {
      return await fn();
    } catch (e) {
      errors.push({ step: name, error: String(e?.message || e).split("\n")[0] });
      return fallback;
    }
  };
  const result = { at: new Date(started).toISOString(), hints: (engine.hints || []).length };
  // 1. Snapshot.
  const snap = await step("snapshot", () => (engine.github ? engine.github.refresh() : readSnapshot(engine.dir)), null);
  result.snapshot = snap ? { at: snap.at, issues: snap.issues.length, prs: snap.prs.length } : null;
  // 2. Reconcile and collect.
  result.reconciled = await step("reconcile", () => reconcile(engine, listRuns(engine.dir)), []);
  result.collected = await step("collect", () => collect(engine, listRuns(engine.dir)), []);
  result.published = await step("publish", () => publish(engine, listRuns(engine.dir)), []);
  // 3. Route.
  const routed = await step("route", () => route(engine, listRuns(engine.dir)), { routed: [], jobs: [], signals: [] });
  result.routed = routed.routed;
  // 4. Fill.
  const filled = await step("fill", () => fill(engine, routed.jobs, snap), { started: [], admitted: [], refused: [] });
  result.started = filled.started;
  result.admitted = filled.admitted.map((a) => ({ job: a.job, provider: a.decision.provider }));
  result.refused = filled.refused;
  // 5. Signals: run outcomes, admitted work without a launcher (a free slot exists), GitHub signals.
  const sigs = [
    ...routed.signals,
    ...filled.admitted.map((a) => ({ key: readyKey(a.job), kind: "ready", text: `${a.job.role} for ${a.job.issue ? `#${a.job.issue}` : `PR #${a.job.pr}`} can start on ${a.decision.provider} (a slot is free)`, ref: { issue: a.job.issue ?? null, pr: a.job.pr ?? null } })),
    ...(await step("github-signals", () => githubSignals(engine, snap), [])),
  ];
  result.signals = await step("signals", () => sigs.map((s) => enqueue(engine.dir, s, engine.now())).filter((x) => x.added || x.reopened).map((x) => x.signal.key), []);
  // Acked GitHub and ready signals whose situation is gone are dropped, so the same situation later wakes again.
  if (snap) await step("signals-prune", () => pruneSignals(engine.dir, { live: new Set(sigs.map((s) => s.key)), before: started, kinds: engine.gh ? ["github", "ready"] : ["ready"] }), []);
  // The rendered agents.md view.
  result.ledger = await step("ledger", () => syncLedgerView(engine.dir), []);
  // 6. Health.
  const ended = engine.now();
  const counts = {};
  for (const r of listRuns(engine.dir)) counts[r.state] = (counts[r.state] || 0) + 1;
  const health = {
    v: 1, host: engine.host ?? os.hostname(), pid: process.pid, lastTick: new Date(ended).toISOString(), durationMs: ended - started,
    error: errors.length ? errors.map((e) => `${e.step}: ${e.error}`).join("; ") : null, runs: counts, snapshotAt: snap?.at ?? null,
    intervalSeconds: engine.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS,
  };
  try {
    writeJson(path.join(engine.dir, ENGINE), health);
  } catch (e) {
    errors.push({ step: "health", error: e.message });
  }
  return { ...result, errors, durationMs: health.durationMs, health };
}

// The engine is stale when its last tick is older than three intervals (the board's "Engine error", doctor).
export function engineStale(health, now = Date.now()) {
  if (!health?.lastTick) return true;
  return now - Date.parse(health.lastTick) > 3 * (health.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS) * 1000;
}
