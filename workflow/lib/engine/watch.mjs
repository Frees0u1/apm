// What the standby supervisor watches (docs/architecture-v3 section 9): facts the engine computes from its own state on
// every tick, deterministically, so the supervisor never has to read transcripts or diffs to see where the line is stuck.
// Stalls (stalls.mjs) are facts that already have a decision; these are observations that may need one:
//
//   stall         a recorded stall (stalls.json), with its reason
//   slow-turn     a live run older than 2 hours
//   quota-wait    a run suspended on quota for longer than an hour
//   idle          an open issue or PR in Working or PendingReview whose GitHub state has not changed for
//                 24 hours and that no live run covers
//   decision      an open decision nobody answered for an hour
//   permission    a permission request pending for an hour
//   ci-red        a PR whose current head has failed checks while no implementer turn runs or waits for it
//   design-wait   an open draft PR in PendingDesign whose newest phase marker is design-review, waiting an hour for the maintainer
//   conflict      an open outside-APM PR in PendingReview (or approved) that conflicts with the default branch
//   no-report     a role x provider x model whose runs over the last 7 days ended without a report (no_report, lost)
//                 at least a third of the time, over at least 4 runs
//   merged        a PR merged in the last hour (the supervisor tells the maintainer)
//   upgraded      the state was upgraded to v3 in the last day and something changed (upgrade.mjs; the supervisor reports it)
//
// watch.json { v: 1, at, digest, facts: [{ key, kind, issue, pr, text, since }] }. `digest` changes only when the set of
// facts changes, so the supervisor's 30-minute check wakes it only when something is new (supervisor-agent.mjs).
import crypto from "node:crypto";
import { shortSha } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { openDecisions } from "./decisions.mjs";
import { listBindings } from "./implementers.mjs";
import { runtimeGates } from "./admit.mjs";
import { isMaintainer, phaseOf } from "../protocol.mjs";
import { outsideBlock } from "./outside-blocked.mjs";
import { bindingRunId } from "./permissions.mjs";
import { ACTIVE_STATES, listRuns } from "./runs.mjs";
import { ciState } from "./snapshot.mjs";
import { engineState, stateOf } from "./state/index.mjs";
import { readStalls } from "./stalls.mjs";


const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const WATCH_LIMITS = { turnHours: 2, quotaHours: 1, idleHours: 24, decisionHours: 1, designHours: 1 };
const WATCHED_LABELS = ["Working", "PendingReview"];
const labelsOf = (x) => (x?.labels || []).map((l) => (typeof l === "string" ? l : l.name));
const ago = (ms) => (ms >= DAY ? `${Math.round(ms / DAY)} d` : ms >= HOUR ? `${Math.round(ms / HOUR)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`);
const target = (ref) => (ref?.pr ? `PR #${ref.pr}` : ref?.issue ? `#${ref.issue}` : "the engine");

// `dir`: the state directory or a state (here and in the other readers of this file).
export const readWatch = (dir) => stateOf(dir).doc("watch").get({ v: 1, at: null, digest: null, facts: [] });

// The rate of runs without a report per role x provider x model over `windowMs`: [{ role, provider, model, runs,
// noReport, rate }], sorted by rate. Used by the watch and the panel (the model observation of section 15).
export function reportRates(runs, now = Date.now(), windowMs = 7 * DAY) {
  const rows = new Map();
  for (const r of runs) {
    if (ACTIVE_STATES.includes(r.state) || !r.provider) continue;
    if (now - Date.parse(r.times?.admitted ?? r.times?.updated ?? 0) > windowMs) continue;
    const key = `${r.role}|${r.provider}|${r.model ?? ""}`;
    const row = rows.get(key) ?? { role: r.role, provider: r.provider, model: r.model ?? null, runs: 0, noReport: 0 };
    row.runs++;
    if (["no_report", "lost"].includes(r.state)) row.noReport++;
    rows.set(key, row);
  }
  return [...rows.values()].map((r) => ({ ...r, rate: Math.round((r.noReport / r.runs) * 100) / 100 })).sort((a, b) => b.rate - a.rate || b.runs - a.runs);
}

// The collectors below each add the facts of one kind to `w.add`, in the order computeWatch calls them (the narrative
// and the board read the facts in that order). w: { engine, dir, snap, now, runs, live, add }.
const ageOf = (w, at) => w.now - Date.parse(at);

const stallFacts = (w) => {
  for (const s of readStalls(w.engine.state)) w.add({ key: `stall:${s.key}`, kind: "stall", issue: s.issue, pr: s.pr, text: `${target(s)} stalled: ${s.reason}`, since: s.at });
};

const slowTurnFacts = (w) => {
  for (const r of w.live) {
    const since = Date.parse(r.times?.started ?? r.times?.admitted ?? "");
    if (since && w.now - since >= WATCH_LIMITS.turnHours * HOUR) w.add({ key: `slow-turn:${r.run}`, kind: "slow-turn", issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, text: `the ${r.role} of ${target(r.ref)} has been running for ${ago(w.now - since)} (run ${r.run})`, since: new Date(since).toISOString() });
  }
};

const quotaWaitFacts = (w) => {
  for (const r of w.runs.filter((x) => x.state === "suspended")) {
    const since = Date.parse(r.suspension?.at ?? r.times?.updated ?? "");
    if (since && w.now - since >= WATCH_LIMITS.quotaHours * HOUR) w.add({ key: `quota-wait:${r.run}`, kind: "quota-wait", issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, text: `the ${r.role} of ${target(r.ref)} has waited ${ago(w.now - since)} for ${r.provider ?? "its provider"}'s quota (run ${r.run}); it resumes by itself when the quota returns, or the maintainer can hand it off on the board (Hand off on the run)`, since: new Date(since).toISOString() });
  }
};

const decisionFacts = (w) => {
  for (const d of openDecisions(stateOf(w.dir))) {
    const since = Date.parse(d.at);
    if (w.now - since >= WATCH_LIMITS.decisionHours * HOUR) w.add({ key: `decision:${d.id}`, kind: "decision", issue: d.ref?.issue ?? null, pr: d.ref?.pr ?? null, text: `decision ${d.id} about ${target(d.ref)} has waited ${ago(w.now - since)} for an answer${d.maintainerOnly ? " from the maintainer" : ""}`, since: d.at });
  }
};

// The permission requests live runs wait on. `seen` collects `agent:request` so a bound session's copy of one is not told twice.
const runPermissionFacts = (w, seen) => {
  for (const r of w.live) {
    for (const [request, state] of Object.entries(r.permissions || {})) {
      if (state !== "pending") continue;
      if (r.backend?.agentId) seen.add(`${r.backend.agentId}:${request}`);
      const at = r.asks?.[request]?.at ?? r.times?.updated;
      if (at && ageOf(w, at) >= WATCH_LIMITS.decisionHours * HOUR) w.add({ key: `permission:${r.run}:${request}`, kind: "permission", issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, text: `the ${r.role} of ${target(r.ref)} has waited ${ago(ageOf(w, at))} for permission to run ${r.asks?.[request]?.subject ?? request}`, since: at });
    }
  }
};

// The requests a bound implementer session waits on that no live run shows.
const bindingPermissionFacts = (w, b, seen) => {
  const run = bindingRunId(b);
  const ref = { issue: b.issue, pr: b.pr ?? null };
  for (const [request, state] of Object.entries(b.permissions || {})) {
    if (state !== "pending") continue;
    if (seen.has(`${b.agent.agentId}:${request}`)) continue;
    seen.add(`${b.agent.agentId}:${request}`);
    const at = b.asks?.[request]?.at ?? b.orphanLive?.at;
    if (at && ageOf(w, at) >= WATCH_LIMITS.decisionHours * HOUR) w.add({ key: `permission:${run}:${request}`, kind: "permission", issue: b.issue, pr: b.pr ?? null, text: `the implementer of ${target(ref)} (agent ${b.agent.agentId}) has waited ${ago(ageOf(w, at))} for permission to run ${b.asks?.[request]?.subject ?? request}`, since: at });
  }
};

const orphanedSessionFact = (w, b, liveAgentIds) => {
  if (!b.orphanLive || liveAgentIds.has(b.agent.agentId)) return;
  const ref = { issue: b.issue, pr: b.pr ?? null };
  w.add({ key: `orphaned-session:${b.issue}:${b.agent.agentId}`, kind: "orphaned-session", issue: b.issue, pr: b.pr ?? null, text: `bound implementer session ${b.agent.agentId} for ${target(ref)} is ${b.orphanLive.status ?? "live"} in the backend with no live engine run${b.orphanLive.pendingPermissions ? ` (${b.orphanLive.pendingPermissions} pending permission)` : ""}`, since: b.orphanLive.at ?? null });
};

const permissionFacts = (w) => {
  const seen = new Set();
  runPermissionFacts(w, seen);
  const liveAgentIds = new Set(w.live.map((r) => r.backend?.agentId).filter(Boolean));
  for (const b of listBindings(w.engine.state)) {
    if (!b?.agent?.agentId) continue;
    bindingPermissionFacts(w, b, seen);
    orphanedSessionFact(w, b, liveAgentIds);
  }
};

// A live run covers an issue or PR.
const covered = (w, issue, pr) => w.live.some((r) => (issue && r.ref?.issue === issue) || (pr && r.ref?.pr === pr));

const idleFacts = (w, bindings) => {
  const { snap } = w;
  const prOf = (issue) => snap.prs.find((p) => bindings.find((b) => b.issue === issue)?.pr === p.number) ?? null;
  for (const item of [...snap.issues.map((i) => ({ i, pr: prOf(i.number) })), ...snap.prs.map((p) => ({ p }))]) {
    const x = item.i ?? item.p;
    if (!WATCHED_LABELS.some((l) => labelsOf(x).includes(l))) continue;
    const since = Date.parse(x.updated_at ?? x.updatedAt ?? "");
    const ref = item.i ? { issue: x.number, pr: item.pr?.number ?? null } : { issue: null, pr: x.number };
    if (!since || w.now - since < WATCH_LIMITS.idleHours * HOUR || covered(w, ref.issue, ref.pr)) continue;
    w.add({ key: `idle:${item.i ? "issue" : "pr"}-${x.number}`, kind: "idle", ...ref, text: `${item.i ? `#${x.number}` : `PR #${x.number}`} has been ${labelsOf(x).find((l) => WATCHED_LABELS.includes(l))} for ${ago(w.now - since)} with nothing running on it`, since: new Date(since).toISOString() });
  }
};

// The time a design draft has waited for the maintainer, as the marker time, or null: only a draft in PendingDesign
// whose newest phase marker is design-review, that nobody covers or answered (a revised draft gives a new key; an
// accepted or non-draft PR gives none). The marker time is the only clock: no marker among the comments read (a cut
// list, or none) gives no fact, so the key never follows updated_at.
function designWaitAt(w, p, bindings) {
  if (!p.isDraft || !labelsOf(p).includes("PendingDesign") || covered(w, null, p.number)) return null;
  const comments = p.comments || [];
  const mark = comments.filter((c) => phaseOf(c.body)).at(-1);
  if (!mark || phaseOf(mark.body) !== "design-review") return null;
  const at = Date.parse(mark.at);
  if (!at || w.now - at < WATCH_LIMITS.designHours * HOUR) return null;
  // The maintainer already answered (a comment after the marker), or the bound implementer has work for it.
  if (comments.some((c) => c.at > mark.at && isMaintainer(c.login, w.engine.config.maintainers))) return null;
  const b = bindings.find((x) => x.pr === p.number);
  if (b && (b.turn || b.wait || b.inbox?.length)) return null;
  if (w.runs.some((r) => r.state === "suspended" && r.ref?.pr === p.number)) return null;
  return at;
}

const designWaitFacts = (w, bindings) => {
  for (const p of w.snap.prs) {
    const at = designWaitAt(w, p, bindings);
    if (at === null) continue;
    const issue = bindings.find((x) => x.pr === p.number)?.issue ?? null;
    const title = issue ? w.snap.issues.find((i) => i.number === issue)?.title : p.title;
    w.add({ key: `design-wait:${p.number}:${new Date(at).toISOString()}`, kind: "design-wait", issue, pr: p.number, text: `the design draft PR #${p.number}${issue ? ` (#${issue}${title ? ` ${title}` : ""})` : title ? ` (${title})` : ""} has waited ${ago(w.now - at)} for the maintainer: convert the draft to Ready for review to accept, or comment to change it`, since: new Date(at).toISOString() });
  }
};

const conflictFact = (w, p, held) => {
  if (outsideBlock(p, w.snap, w.engine.config, held) !== "conflict") return;
  w.add({ key: `conflict:${p.number}:${p.headRefOid}`, kind: "conflict", pr: p.number, text: `PR #${p.number} conflicts with the default branch at head ${shortSha(p.headRefOid)}; it is outside APM, so nobody syncs it`, since: p.headSeenAt ?? null });
};

const ciRedFact = (w, p, bindings) => {
  if (ciState(p) !== "red") return;
  const b = bindings.find((x) => x.pr === p.number);
  const busy = w.live.some((r) => r.role === "implementer" && (r.ref?.pr === p.number || (b && r.ref?.issue === b.issue))) || (b && (b.turn || b.wait || b.inbox?.length));
  if (busy) return;
  w.add({ key: `ci-red:${p.number}:${p.headRefOid ?? ""}`, kind: "ci-red", issue: b?.issue ?? null, pr: p.number, text: `checks failed on PR #${p.number}'s head ${shortSha(p.headRefOid)} and no implementer turn is running or queued for it`, since: p.headSeenAt ?? null });
};

// The facts that need the GitHub snapshot: idle, design-wait, then conflict and ci-red per PR.
const snapshotFacts = (w) => {
  if (!w.snap) return;
  const bindings = listBindings(w.engine.state);
  idleFacts(w, bindings);
  designWaitFacts(w, bindings);
  const held = w.engine.store ? runtimeGates(w.engine.store).held : [];
  for (const p of w.snap.prs) {
    conflictFact(w, p, held);
    ciRedFact(w, p, bindings);
  }
};

const noReportFacts = (w) => {
  for (const r of reportRates(w.runs, w.now)) {
    if (r.runs < 4 || r.rate < 1 / 3) continue;
    w.add({ key: `no-report:${r.role}:${r.provider}:${r.model ?? ""}`, kind: "no-report", text: `${r.role} runs on ${r.provider}${r.model ? `/${r.model}` : ""} ended without a report ${r.noReport} of ${r.runs} times in 7 days`, since: null });
  }
};

const eventFacts = (w) => {
  for (const e of stateOf(w.dir).events.read({ kind: "merged", since: new Date(w.now - HOUR).toISOString() })) {
    w.add({ key: `merged:${e.pr}:${e.sha}`, kind: "merged", issue: e.issue ?? null, pr: e.pr, text: `PR #${e.pr}${e.issue ? ` (#${e.issue})` : ""} was merged`, since: e.at ?? null });
  }
  for (const e of stateOf(w.dir).events.read({ kind: "upgrade", since: new Date(w.now - DAY).toISOString() }).filter((x) => x.changes?.length)) {
    const what = e.changes.join("; ");
    w.add({ key: `upgraded:v${e.to}:${e.at}`, kind: "upgraded", text: `APM upgraded its state to v${e.to}: ${what}`, since: e.at ?? null });
  }
};

// The facts now. engine: { dir, config }; snap: the GitHub snapshot (null: the GitHub facts are left out).
export function computeWatch(engine, snap, now = engine.now()) {
  const dir = engine.dir;
  const runs = listRuns(stateOf(dir));
  const facts = [];
  const w = { engine, dir, snap, now, runs, live: runs.filter((r) => ACTIVE_STATES.includes(r.state)), add: (f) => facts.push({ issue: null, pr: null, ...f }) };
  for (const collect of [stallFacts, slowTurnFacts, quotaWaitFacts, decisionFacts, permissionFacts, snapshotFacts, noReportFacts, eventFacts]) collect(w);
  return facts;
}

// Computes and stores the watch; returns it. The digest covers the fact keys only, so a fact that merely ages does not
// count as a change.
export function updateWatch(engine, snap, now = engine.now()) {
  const facts = computeWatch(engine, snap, now);
  const digest = crypto.createHash("sha1").update(facts.map((f) => f.key).sort().join("\n")).digest("hex").slice(0, 12);
  const watch = { v: 1, at: new Date(now).toISOString(), digest, facts };
  engineState(engine).doc("watch").set(watch);
  return watch;
}

// Narrative: what the supervisor last told the maintainer (apm-flow supervisor say), shown on the board's APM panel.
export const readNarrative = (dir) => stateOf(dir).doc("narrative").get();

// { now, stuck, needs }: three plain-language parts (what runs now / what is stuck and why / what the maintainer needs
// to do). Each is required; `needs` may say "nothing".
export function writeNarrative(dir, { now: running, stuck, needs, by = null }, at = Date.now()) {
  for (const [k, v] of Object.entries({ now: running, stuck, needs })) if (!String(v ?? "").trim()) throw new Error(`supervisor say needs --${k} <text>`);
  const n = { v: 1, at: new Date(at).toISOString(), by, now: running.trim(), stuck: stuck.trim(), needs: needs.trim(), watch: readWatch(dir).digest ?? null };
  stateOf(dir).doc("narrative").set(n);
  // The history comes second: a failed append cannot lose the latest status.
  appendOutbox(dir, n);
  return n;
}

// Outbox: the newest messages of `supervisor say`, newest first, capped at OUTBOX_KEEP. A missing or malformed doc reads
// as an empty list, and a malformed entry is dropped. Every entry has the shape of narrativeSchema (shared/panel.ts): a
// missing or non-string `by` or `watch` reads as null, so the panel always parses.
export const OUTBOX_KEEP = 50;
const strOrNull = (v) => (typeof v === "string" ? v : null);
const messageOf = (m) => (m && typeof m === "object" && typeof m.at === "string" && ["now", "stuck", "needs"].every((k) => typeof m[k] === "string")
  ? { ...m, by: strOrNull(m.by), watch: strOrNull(m.watch) }
  : null);
const messagesOf = (doc) => (doc && doc.v === 1 && Array.isArray(doc.messages) ? doc.messages.map(messageOf).filter(Boolean) : []);

export function readOutbox(dir) {
  try {
    return messagesOf(stateOf(dir).doc("supervisor-outbox").get(null));
  } catch (e) {
    ignore("an unreadable supervisor outbox reads as empty", e);
    return [];
  }
}

// One locked read-modify-write, so two `say` processes at the same time both keep their message.
function appendOutbox(dir, message) {
  try {
    stateOf(dir).doc("supervisor-outbox").update((cur) => ({ v: 1, messages: [message, ...messagesOf(cur)].slice(0, OUTBOX_KEEP) }));
  } catch (e) {
    ignore("the outbox history is best effort; the latest narrative is already stored", e);
  }
}
