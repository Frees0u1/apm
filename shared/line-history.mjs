// The line history (docs/design.md section 10.10, spec: engine.md "Line history"): a pure read model over what the engine
// already records, so the Agents tab can show the production line as it stood at any time and replay what happened.
// `lineEvents` folds the run records and the event log into time-ordered line events; `lineAt` builds the line
// (client/agents-line.ts `LineData`) at one time. Nothing here writes: the sources are the engine state interface
// (memoryState, or a files state) or `readOnlyState(dir)` (state/files.mjs), which also folds and migrates nothing.
//
// Sources: the `run` transition events and the run records (when a run began, ended and reported, its role, its
// provider and its report), `run.suspended` and `run.resumed` (quota waits), `merged` (merges), `issue.closed` (closes) and the
// config store's `runtime.add` and `runtime.remove` entries of kind hold (holds). Only the history `state.keepDays` keeps is there;
// a time before its first day answers `truncated: true`.
// The fold lives in shared/ so the board server reads the same projection in its own process (docs/design.md 10.12.2);
// workflow/lib/engine/history.mjs re-exports it. It imports no Node built-in.
import { KNOWN_PROVIDERS } from "./config-schema.mjs";

export const STATIONS = ["plan", "implement", "review", "verify", "approval", "merge"];
const STATION_OF = { planner: "plan", implementer: "implement", verifier: "verify", reviewer: "review" };
// The report statuses that hand the item on (workflow/spec/report.md); `needs-user` and `failed` leave the item where it is.
const HANDS_ON = { planner: ["planned"], implementer: ["awaiting-approval", "design-review", "split"], verifier: ["pass", "fail"], reviewer: ["reviewed"] };
const LIVE =["queued", "starting", "running", "waiting"];
const ENDED = ["ended", "failed", "lost", "no_report", "cancelled"];
const REPORTED = ["reported", "published", "recorded"];
const MERGE_REWORK = new Set(["merge-refused", "conflict"]);
const ms = (t) => (typeof t === "number" ? t : Date.parse(t));
const iso = (t) => new Date(t).toISOString();
const fail = (message) => Object.assign(new Error(message), { usage: true });

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const runDay = (r) => {
  const t = Date.parse(r?.times?.admitted ?? "");
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
};

// The read-only source over a valid projection (`line/activity.json`, parsed): { events(filter), runs(), range() }. The CLI
// (state/activity.mjs `activitySource`) and the board server (server/line.ts) both build it here, so the two paths fold the
// same rows. `today()` is the UTC day the range ends on, read at each `range()` call.
export function projectionSource(cache, today = () => new Date().toISOString().slice(0, 10)) {
  const dayOf = (rel) => rel.slice("events/".length, "events/".length + 10);
  // The projection cannot change under this source, so the unfiltered events and the runs are built once. The fold only
  // reads them (it never changes what `events` and `runs` return).
  let allEvents = null;
  let allRuns = null;
  const events = (filter = {}) => {
    const { since = null, run = null, kind = null } = filter;
    if (since == null && !run && !kind) return (allEvents ??= build(filter));
    return build(filter);
  };
  const build = ({ since = null, run = null, kind = null } = {}) => {
    const from = since == null ? null : typeof since === "number" ? since : Date.parse(since);
    const first = from == null || !Number.isFinite(from) ? null : new Date(from).toISOString().slice(0, 10);
    const seen = new Set();
    const out = [];
    for (const group of cache.events) {
      if (first !== null && group.path.startsWith("events/") && dayOf(group.path) < first) continue;
      for (const { digest: id, event } of group.rows) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (from != null && !(Date.parse(event.at) >= from)) continue;
        if (run && event.run !== run) continue;
        if (kind && event.kind !== kind) continue;
        out.push(event);
      }
    }
    return out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  };
  // A record appears once; the copy with the newer times.updated wins, as runsStore.peek does.
  const records = () => {
    const by = new Map();
    for (const group of cache.runs) {
      const list = Array.isArray(group.rows) ? group.rows : [group.row];
      for (const row of list) {
        if (!row) continue;
        const old = by.get(row.run);
        if (!old || String(row.times?.updated ?? "") > String(old.times?.updated ?? "")) by.set(row.run, row);
      }
    }
    return [...by.values()];
  };
  const runs = () => (allRuns ??= records().filter((r) => r.v === 2 && r.run).map((r) => {
    if (!object(r.result) || !Object.hasOwn(r.result, "findings")) return r;
    return { ...r, result: { ...r.result, findings: Array.from({ length: r.result.findings }) } };
  }));
  const range = () => {
    const days = [
      ...cache.events.filter((g) => g.path.startsWith("events/")).map((g) => dayOf(g.path)),
      ...records().map(runDay),
    ].filter((d) => DAY.test(d ?? "")).sort();
    return { from: days[0] ?? null, to: today() };
  };
  // `immutable` tells the reads that the events and runs never change under this source, so they keep the fold of it.
  return { events, runs, range, immutable: true };
}

// The projection's format (docs/design.md 10.12.2): the keys a compact row may hold, and the check both readers apply.
export const PROJECTION_VERSION = 2;
export const RUN_KEYS = ["v", "run", "role", "phase", "profile", "ref", "provider", "model", "attempt", "state", "times", "note", "backend", "result"];
export const EVENT_KEYS = [
  "at", "kind", "type", "run", "from", "to", "note", "issue", "pr", "title", "pool", "requeued",
  "decision", "again", "request", "subject", "answer", "resolution", "by", "waitMs", "entry",
  "id", "head", "ref", "eventKind", "reason", "role", "for", "file", "provider", "mode", "failure", "agentId",
  "decidedAt",
  "event", "source", "key", "sha", "mergedAt",
];
export const HOLD_KEYS = ["kind", "id", "issue", "pr", "by", "paused", "reason"];
const IDENTITY_KEYS = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
export const RUN_PATH = /^runs\/(?:(?:\d{4}-\d{2}-\d{2}|_migrating)\/)?[^/]+\.json$/;
export const RUN_ARCHIVE_PATH = /^runs\/archive\/\d{4}-\d{2}-\d{2}\.json$/;
const EVENT_PATH = /^(?:events\/\d{4}-\d{2}-\d{2}|events(?:\.1)?)\.jsonl$/;
const HEX = /^[0-9a-f]{64}$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)$/;
const fits = (row, keys) => object(row) && Object.keys(row).every((key) => keys.includes(key));
const validRun = (row) => row === null || (fits(row, RUN_KEYS) &&
  (!object(row.result) || (fits(row.result, ["status", "head", "findings"]) &&
    (!Object.hasOwn(row.result, "findings") ||
      (Number.isSafeInteger(row.result.findings) && row.result.findings >= 0 && row.result.findings <= 0xffffffff)))));
const validEvent = (row) => object(row) && typeof row.digest === "string" && HEX.test(row.digest) &&
  fits(row.event, EVENT_KEYS) && (!Object.hasOwn(row.event, "entry") || fits(row.event.entry, HOLD_KEYS));
const validGroups = (groups, paths, valid) => Array.isArray(groups) && groups.length === paths.length &&
  groups.every((group, index) => object(group) && group.path === paths[index] && valid(group));

// "valid", "newer" (a format this build does not read) or "invalid" for a parsed `line/activity.json`. `digest(text)` is the
// SHA-256 hex of a string (the caller's own: this module imports no Node built-in). A newer format is detected before any v1 field is read.
export function checkProjection(cache, digest) {
  const { meta, runs, events, checksum } = cache ?? {};
  if (Number.isInteger(meta?.v) && meta.v > PROJECTION_VERSION) return "newer";
  if (meta?.v !== PROJECTION_VERSION || !Array.isArray(meta.files) || typeof checksum !== "string") return "invalid";
  const seen = new Set();
  const runPaths = [];
  const eventPaths = [];
  for (const file of meta.files) {
    if (!object(file) || typeof file.path !== "string" || seen.has(file.path) ||
        !IDENTITY_KEYS.every((key) => typeof file[key] === "string" && DECIMAL.test(file[key])) ||
        file.ino === "0" || file.ctimeNs === "0" || file.size.startsWith("-")) return "invalid";
    if ((RUN_PATH.test(file.path) || RUN_ARCHIVE_PATH.test(file.path)) && file.path !== "runs/active.json") runPaths.push(file.path);
    else if (EVENT_PATH.test(file.path)) eventPaths.push(file.path);
    else return "invalid";
    seen.add(file.path);
  }
  if (!validGroups(runs, runPaths, (group) => RUN_ARCHIVE_PATH.test(group.path) ? Array.isArray(group.rows) && group.rows.every(validRun) : validRun(group.row)) ||
      !validGroups(events, eventPaths, (group) => Array.isArray(group.rows) && group.rows.every(validEvent)) ||
      digest(JSON.stringify({ meta, runs, events })) !== checksum) return "invalid";
  return "valid";
}

// The part of a state the fold reads: { events(filter), runs(), snapshot(), range() }.
function sourceOf(state) {
  if (typeof state.events === "function") return state;
  return { events: (f) => state.events.read(f), runs: () => state.runs.list(), snapshot: () => state.snapshot.get(), range: () => state.range() };
}

// A run's moves, oldest first: its `run` events (`moves`, in log order), else (its events are past retention) what its
// record's times say.
function timelineOf(run, moves) {
  // Sorted here too, so a source that lists a legacy file after the day files cannot put an end before its start.
  const own = moves.map((e) => ({ at: ms(e.at), to: e.to })).filter((x) => Number.isFinite(x.at)).sort((a, b) => a.at - b.at);
  if (own.length) return own;
  const t = run.times ?? {};
  const synth = [["admitted", "queued"], ["starting", "starting"], ["started", "running"], ["ended", ENDED.includes(run.state) ? run.state : "ended"], ["reported", "reported"], ["published", "published"], ["recorded", "recorded"]];
  return synth.map(([k, to]) => ({ at: ms(t[k] ?? ""), to })).filter((x) => Number.isFinite(x.at)).sort((a, b) => a.at - b.at);
}

// What one run did: when it began, ended and reported (ms, null when it has not), and the state it was in at each move.
function factsOf(run, moves) {
  const line = timelineOf(run, moves);
  const first = (states) => line.find((x) => states.includes(x.to))?.at ?? null;
  const station = STATION_OF[run.role] ?? null;
  const status = run.result?.status ?? null;
  const findings = Array.isArray(run.result?.findings) ? run.result.findings.length : 0;
  // A verdict that sends the work back is a fail stamp: a verifier `fail`, or a reviewer report with a finding (design 10.3).
  const failed = (run.role === "verifier" && status === "fail") || (run.role === "reviewer" && findings > 0);
  // A stamp says the role handed the item on (design 10.3): only these reports leave one.
  const stamps = HANDS_ON[run.role]?.includes(status);
  return {
    run, line, station, issue: run.ref?.issue ?? null, pr: run.ref?.pr ?? null,
    start: line[0]?.at ?? ms(run.times?.admitted ?? ""),
    end: first(ENDED),
    reported: stamps ? first(REPORTED) ?? first(ENDED) : null,
    outcome: failed ? "fail" : "done",
    // `line` is sorted by time: the state is the last move at or before `t`, found by a binary search.
    stateAt: (t) => {
      let lo = 0;
      let hi = line.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (line[mid].at <= t) lo = mid + 1;
        else hi = mid;
      }
      return lo === 0 ? null : line[lo - 1].to ?? null;
    },
  };
}

// Every run's facts, and the issue each PR belongs to (a run of a PR may name only the PR). The `run` events are grouped
// by run in one pass, so the fold is linear in runs plus events (design 10.12.1), not runs times events.
function foldRuns(source, events) {
  const moves = new Map();
  for (const e of events) {
    if (e.kind !== "run") continue;
    const own = moves.get(e.run);
    if (own) own.push(e);
    else moves.set(e.run, [e]);
  }
  const facts = source.runs().map((r) => factsOf(r, moves.get(r.run) ?? [])).filter((f) => Number.isFinite(f.start));
  const issueOfPr = new Map();
  for (const f of facts) if (f.issue && f.pr) issueOfPr.set(f.pr, f.issue);
  for (const e of events) if (e.kind === "merged" && e.issue && e.pr) issueOfPr.set(e.pr, e.issue);
  for (const f of facts) f.issue ??= issueOfPr.get(f.pr) ?? null;
  return { facts, issueOfPr };
}

// The fold of a source and what it derives, built once for a source whose rows cannot change (`immutable`, the projection
// source) and kept on it, so the board's reads of one projection share it (docs/design.md 10.12.2). Any other source folds
// anew at each read. A reader never changes what the fold holds: it copies before it sorts.
const FOLDS = new WeakMap();
function foldOf(state) {
  const source = sourceOf(state);
  const keep = source.immutable === true;
  const hit = keep ? FOLDS.get(source) : undefined;
  if (hit) return hit;
  const log = source.events({});
  const fold = { source, log, ...foldRuns(source, log), index: null, list: null };
  if (keep) FOLDS.set(source, fold);
  return fold;
}

// The indexes `lineAt` reads, so that it makes no pass over the log or the run facts for each crate. Each list holds every
// row of its key in log order (the time cutoff stays in `lineAt`).
function pushTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
const byKind = (rows) => Object.assign(Object.create(null), rows);
// The index step of each log kind: (event, index, issueOfPr). A kind with no row adds nothing.
const INDEX_ROWS = byKind({
  merged: (e, index, issueOfPr) => {
    const x = { ...e, issue: e.issue ?? issueOfPr.get(e.pr) ?? null };
    pushTo(index.mergedBy, x.issue, x);
    if (x.issue) index.everShipped.add(x.issue);
  },
  "merge.done": (e, index, issueOfPr) => {
    const x = { ...e, issue: e.issue ?? issueOfPr.get(e.pr) ?? null };
    pushTo(index.donesBy, x.issue, x);
    if (x.issue) index.everShipped.add(x.issue);
  },
  "issue.closed": (e, index, issueOfPr) => {
    pushTo(index.closedBy, e.issue, e);
    const issue = e.issue ?? issueOfPr.get(e.pr);
    if (issue) index.everShipped.add(issue);
  },
  approval: (e, index) => pushTo(index.approvalsBy, e.pr, e),
  "supervisor.approve": (e, index) => index.supervisorApproves.push(e),
  "merge.start": (e, index) => pushTo(index.mergeStartBy, e.pr, e),
  "implementer.event": (e, index) => {
    if (e.event === "sync-main" && MERGE_REWORK.has(e.reason)) pushTo(index.reworkBy, e.pr, e);
  },
});
function indexOf(fold) {
  if (fold.index) return fold.index;
  const { log, facts, issueOfPr, source } = fold;
  const index = {
    mergedBy: new Map(), donesBy: new Map(), closedBy: new Map(), approvalsBy: new Map(), reworkBy: new Map(),
    mergeStartBy: new Map(), factsBy: new Map(), supervisorApproves: [], everShipped: new Set(), skips: null,
  };
  for (const e of log) INDEX_ROWS[e.kind]?.(e, index, issueOfPr);
  for (const f of facts) if (f.issue) pushTo(index.factsBy, f.issue, f);
  index.issues = [...index.factsBy.keys()].sort((a, b) => a - b);
  index.skips = skipOf(log, source.reviewOf);
  fold.index = index;
  return index;
}

const holdEntry = (e) => (e.type === "runtime.add" && e.entry?.kind === "hold" ? e.entry : null);
const isHoldRemoved = (e) => e.type === "runtime.remove" && e.kind === "hold";
// A hold's target: the issue, else its PR. The brief of an issue always names that issue.
const holdRef = (h) => (h.issue ? `#${h.issue}` : `PR ${h.pr}`);
const holdText = (h, ref) => `${h.paused ? "paused" : "held"} ${ref}${h.reason ? `: ${h.reason}` : ""}`;
// The hold an `add` event made (null for any other event), kept by id so that the later `remove` event can name it.
function trackHold(holds, e) {
  const h = holdEntry(e);
  if (h) holds.set(h.id, h);
  return h;
}
const label = (f) => (f.pr ? `PR ${f.pr}` : f.issue ? `#${f.issue}` : "the repository");
const VERDICT_WORD = { done: "passed", fail: "failed" };

// The supervisor's acts and moves (design 10.4). Approve and escalate belong to the item they act on. Allow and confine
// name a role or a file, so they are events of the repository (issue null).
const SUPERVISOR_KINDS = ["supervisor.approve", "supervisor.escalate", "supervisor.allow", "supervisor.confine", "supervisor.created", "supervisor.off", "supervisor.mode"];
function supervisorEvent(e, issueOfPr) {
  if (e.kind === "supervisor.approve") return { kind: e.kind, pr: e.pr ?? null, issue: issueOfPr.get(e.pr) ?? null, text: `supervisor approved PR ${e.pr}` };
  if (e.kind === "supervisor.escalate") {
    const pr = e.ref?.pr ?? null;
    const issue = e.ref?.issue ?? issueOfPr.get(pr) ?? null;
    return { kind: e.kind, pr, issue, text: `supervisor escalated ${pr ? `PR ${pr}` : issue ? `#${issue}` : "a request"}` };
  }
  if (e.kind === "supervisor.allow") return { kind: e.kind, text: `supervisor allowed ${e.role ?? "a role"}${e.for ? ` for ${e.for}` : ""}` };
  if (e.kind === "supervisor.confine") return { kind: e.kind, text: `supervisor confined ${e.file ?? "a file"}` };
  if (e.kind === "supervisor.created") return { kind: "supervisor.start", provider: e.provider ?? null, text: "supervisor started" };
  if (e.kind === "supervisor.off") return { kind: "supervisor.stop", text: "supervisor stopped" };
  return { kind: "supervisor.mode", text: `supervisor mode ${e.mode}` };
}

// An approval decision event (`approval` kind): who decided what on which head.
// The event carries the observation time in `at` and the GitHub or answer
// time in `decidedAt`. `role` is the actor (`human` or `supervisor`),
// `decision` is `approved` or `rejected`, `reason` names the source.
// The text of a decision is `<actor> <word>`: the actor is `human` or `supervisor`, the word `approved` or `rejected`.
const approvalWord = (e) => (e.decision === "rejected" ? "rejected" : "approved");
const approvalText = (actor, e) => `${actor} ${approvalWord(e)} PR ${e.pr}`;
// The actor of an approval event (docs/design.md 10.3): `supervisor` when a `supervisor.approve` matches the approved
// decision's PR and head, else the event's `role`. Where both records carry a review id, only the id decides (the
// `supervisor.approve` writer stores `id: review:<reviewId>`). Else the same login and a `supervisor.approve` at or before
// the approval event's observation time decide. `supervisorApproves` holds the supervisor.approve events the caller may read.
const reviewIdOfEvent = (e) => (typeof e.id === "string" && e.id.startsWith("review:") ? e.id : null);
function approvalActor(e, supervisorApproves) {
  if (e.decision === "approved" && e.role !== "supervisor") {
    const id = reviewIdOfEvent(e);
    const by = String(e.by ?? "").toLowerCase();
    const matched = supervisorApproves.some((s) => {
      if (s.pr !== e.pr || s.head !== e.head) return false;
      const sid = reviewIdOfEvent(s);
      if (id && sid) return id === sid;
      return by !== "" && String(s.by ?? "").toLowerCase() === by && ms(s.at) <= ms(e.at);
    });
    if (matched) return "supervisor";
  }
  return e.role === "supervisor" ? "supervisor" : "human";
}
function approvalLineEvent(e, issueOfPr, supervisorApproves) {
  const actor = approvalActor(e, supervisorApproves);
  return {
    kind: "approval",
    pr: e.pr ?? null,
    issue: e.issue ?? issueOfPr.get(e.pr) ?? null,
    outcome: e.decision ?? null,
    text: approvalText(actor, e),
    approval: { state: approvalState(actor, e.decision), by: e.by ?? null, actor, pr: e.pr ?? null, head: e.head ?? null, at: e.decidedAt ?? e.at },
  };
}
const approvalState = (actor, decision) => {
  if (decision === "rejected") return actor === "supervisor" ? "Supervisor rejected" : "Human rejected";
  if (actor === "supervisor") return "Supervisor approved";
  return "Human approved";
};

// The supervisor at `t`: the agent the latest `supervisor.created` made, unless a `supervisor.off` came after it, and the
// latest mode (copilot, the default, with none). `supervisor.retired` retires a tracked item, not the agent, so it is not read.
function supervisorAt(log, at) {
  const seen = log.filter((e) => SUPERVISOR_KINDS.includes(e.kind) && ms(e.at) <= at).sort((a, b) => ms(a.at) - ms(b.at));
  const agentEvent = seen.filter((e) => e.kind === "supervisor.created" || e.kind === "supervisor.off").at(-1);
  if (agentEvent?.kind !== "supervisor.created") return null;
  const latest = seen.filter((e) => e.kind === "supervisor.mode").at(-1)?.mode;
  const mode = ["idle", "copilot", "autopilot"].includes(latest) ? latest : "copilot";
  return {
    agentId: agentEvent.agentId ?? null, provider: providerOf(agentEvent.provider), since: iso(ms(agentEvent.at)),
    mode, status: mode === "idle" ? "idle" : "running",
  };
}

// The events of a range, oldest first: { events, range: { from, to }, truncated }. `since` / `until` (ISO or ms) bound it,
// `issue` keeps one item's events, `sinceMerge` starts after the merge of that PR. `truncated`: the range starts before
// the first day the history keeps.
export function lineEvents(state, { since = null, until = null, issue = null, sinceMerge = null } = {}) {
  const fold = foldOf(state);
  const source = fold.source;
  // The ordered events do not depend on the filter, so a kept fold keeps them too; the filters below only read them.
  let list = (fold.list ??= allLineEvents(fold));
  const range = source.range();
  const mergeAt = sinceMerge === null ? null : list.find((e) => e.kind === "merge" && e.pr === sinceMerge)?.at ?? null;
  if (sinceMerge !== null && mergeAt === null) throw fail(`--since-merge: no merge of PR ${sinceMerge} in the history`);
  const from = since === null ? null : ms(since);
  const to = until === null ? null : ms(until);
  if ((from !== null && Number.isNaN(from)) || (to !== null && Number.isNaN(to))) throw fail("a time is not an ISO time");
  list = list.filter((e) => (from === null || ms(e.at) >= from) && (to === null || ms(e.at) <= to) && (mergeAt === null || ms(e.at) > ms(mergeAt)) && (issue === null || e.issue === issue));
  const first = range.from ? Date.parse(range.from) : null;
  const lower = [from, mergeAt === null ? null : ms(mergeAt)].find((x) => x !== null) ?? null;
  return { events: list, range, truncated: first !== null && lower !== null && lower < first };
}

// The line event of each log kind: (event, ctx), where ctx holds `add`, `out`, `issueOfPr`, `supervisorApproves`, `runOf` and
// the `holds` seen so far. A row that returns `false` leaves the event to the checks after the table.
const issueOfEvent = (e, c) => e.issue ?? c.issueOfPr.get(e.pr) ?? null;
const mergeRow = (kind, text) => (e, c) => c.add(ms(e.at), kind, { issue: issueOfEvent(e, c), pr: e.pr ?? null, text: text(e) });
const quotaRow = (kind, text) => (e, c) => {
  const f = c.runOf.get(e.run);
  const base = f ? { issue: f.issue, pr: f.pr, role: f.run.role, station: f.station, run: e.run, provider: f.run.provider ?? null } : { run: e.run };
  c.add(ms(e.at), kind, { ...base, text: text(base.role ?? "run", e.pool) });
};
const supervisorRow = (e, c) => {
  const s = supervisorEvent(e, c.issueOfPr);
  c.add(ms(e.at), s.kind, s);
};
const LINE_ROWS = byKind({
  merged: mergeRow("merge", (e) => `PR ${e.pr} merged${e.issue ? ` (#${e.issue})` : ""}`),
  "merge.start": mergeRow("merge.start", (e) => `merge of PR ${e.pr} started`),
  "merge.failed": mergeRow("merge.failed", (e) => `merge of PR ${e.pr} failed${e.failure ? `: ${e.failure}` : ""}`),
  "merge.unknown": mergeRow("merge.unknown", (e) => `merge of PR ${e.pr} has an unknown outcome`),
  "merge.done": mergeRow("merge.done", (e) => `merge of PR ${e.pr} finished`),
  "implementer.event": (e, c) => {
    if (e.event !== "sync-main" || !MERGE_REWORK.has(e.reason)) return false;
    return mergeRow("rework", (x) => `PR ${x.pr} sent back for rework`)(e, c);
  },
  "issue.closed": (e, c) => c.add(ms(e.at), "close", { issue: e.issue ?? null, pr: e.pr ?? null, text: `#${e.issue} closed` }),
  "run.suspended": quotaRow("quota.wait", (role, pool) => `${role} waits for ${pool} quota`),
  "run.resumed": quotaRow("quota.resumed", (role, pool) => `${role} resumed on ${pool}`),
  ...Object.fromEntries(SUPERVISOR_KINDS.map((kind) => [kind, supervisorRow])),
  approval: (e, c) => {
    const s = approvalLineEvent(e, c.issueOfPr, c.supervisorApproves);
    c.out.push({ at: iso(ms(e.at)), kind: s.kind, issue: s.issue, pr: s.pr, role: s.approval.actor, station: null, run: null, outcome: s.outcome, provider: null, text: s.text, approval: s.approval });
  },
});
function lineEventOf(e, c) {
  const row = LINE_ROWS[e.kind];
  if (row && row(e, c) !== false) return;
  const at = ms(e.at);
  const h = trackHold(c.holds, e);
  if (h) c.add(at, "hold", { issue: h.issue ?? c.issueOfPr.get(h.pr) ?? null, pr: h.pr ?? null, text: holdText(h, holdRef(h)) });
  else if (isHoldRemoved(e)) {
    const gone = c.holds.get(e.id);
    c.add(at, "hold.cleared", { issue: gone?.issue ?? null, pr: gone?.pr ?? null, text: `${gone ? holdRef(gone) : "a hold"} released` });
  }
}

// Every line event of the history, in time order, before any filter.
function allLineEvents({ log, facts, issueOfPr }) {
  const supervisorApproves = log.filter((e) => e.kind === "supervisor.approve");
  const out = [];
  const add = (at, kind, f = {}) => out.push({ at: iso(at), kind, issue: f.issue ?? null, pr: f.pr ?? null, role: f.role ?? null, station: f.station ?? null, run: f.run ?? null, outcome: f.outcome ?? null, provider: f.provider ?? null, text: f.text });
  runLineEvents(facts, add);
  const runOf = new Map(facts.map((f) => [f.run.run, f]));
  const ctx = { add, out, issueOfPr, supervisorApproves, runOf, holds: new Map() };
  for (const e of log) lineEventOf(e, ctx);
  // Time order; events at one time keep the order they were made in (start, bind, handover, verdict, end).
  return out.map((e, i) => [e, i]).sort((a, b) => ms(a[0].at) - ms(b[0].at) || a[1] - b[1]).map((x) => x[0]);
}

// The events of the runs: start, bind, handover, verdict and end of each.
function runLineEvents(facts, add) {
  const seen = new Set();
  const sorted = [...facts].sort((a, b) => a.start - b.start);
  // The run before each run on its issue: the issue's newest run with a station that started earlier (of several at that
  // time, the first). One pass, a start time at a time, so a run never counts one that started with it.
  const newest = new Map();
  const beforeOf = new Map();
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && sorted[j].start === sorted[i].start) j += 1;
    const group = sorted.slice(i, j);
    for (const f of group) if (f.issue) beforeOf.set(f, newest.get(f.issue));
    for (const f of group.toReversed()) if (f.issue && f.station) newest.set(f.issue, f);
    i = j;
  }
  for (const f of sorted) {
    const r = f.run;
    const base = { issue: f.issue, pr: f.pr, role: r.role, station: f.station, run: r.run, provider: r.provider ?? null };
    add(f.start, "run.start", { ...base, text: `${r.role} started on ${label(f)}` });
    if (r.role === "implementer" && f.issue && !seen.has(`bind:${f.issue}`)) {
      seen.add(`bind:${f.issue}`);
      add(f.start, "bind", { ...base, text: `implementer bound to #${f.issue}` });
    }
    const before = beforeOf.get(f);
    if (f.station && before && before.station !== f.station) add(f.start, "handover", { ...base, text: `${before.station} handed #${f.issue} to ${f.station}` });
    if (f.reported !== null) add(f.reported, "verdict", { ...base, outcome: f.outcome, text: `${r.role} ${VERDICT_WORD[f.outcome]} ${label(f)}` });
    if (f.end !== null) add(f.end, "run.end", { ...base, outcome: f.line.at(-1)?.to ?? null, text: `${r.role} ended on ${label(f)}` });
  }
}

// The brief of one item (spec: engine.md "Line history", the brief): the life of an issue as one ordered list, from the
// first run to the merge or the close. Run entries carry their waits and report; item events sit between them. Each
// entry has its `round` (a new round starts at each implementer run that follows a fail stamp) and `sinceMs`, the time
// since the entry before it. `durations` sums the time per role per round and the time that waits on the maintainer.
// Pure and read-only, like `lineEvents`. `truncated`: history before the first day kept is missing.
const RUN_STAMP_MS = (a, b) => (a !== null && b !== null ? Math.max(0, b - a) : null);
const isoOrNull = (t) => (t === null || t === undefined ? null : iso(t));

// A run's quota waits (`run.suspended` to `run.resumed`) and permission waits (a `waiting` move with a permission note, matched
// to the `permission` / `permission.answer` events of the run by request).
function waitsOf(f, log) {
  const id = f.run.run;
  const quota = [];
  for (const e of log) {
    if (e.run !== id) continue;
    // `run.quota_reconciled` (recovery) suspends a run too, unless it only requeued it.
    if ((e.kind === "run.suspended" || (e.kind === "run.quota_reconciled" && !e.requeued)) && !quota.some((q) => q.to === null)) quota.push({ from: ms(e.at), to: null, pool: e.pool ?? null });
    else if (e.kind === "run.resumed") {
      const open = quota.findLast((q) => q.to === null);
      if (open) open.to = ms(e.at);
    }
  }
  // One wait per request the broker left pending, closed by the answer, the resolution (the agent moved on) or a repeat
  // decision with its `waitMs`. A `permission.timeout` only notes the wait, so it does not close it.
  const permission = [];
  for (const e of log) {
    if (e.run !== id) continue;
    if (e.kind === "permission" && e.decision === "pending" && !e.again) permission.push({ from: ms(e.at), to: null, request: e.request ?? null, subject: e.subject ?? null, decision: "pending", answer: null, by: null, waitMs: null });
    else if (e.kind === "permission.answer" || e.kind === "permission.resolved" || (e.kind === "permission" && e.again)) {
      const open = permission.find((p) => p.to === null && p.request === (e.request ?? null));
      if (!open) continue;
      open.to = ms(e.at);
      open.answer = e.answer ?? e.resolution ?? e.decision ?? null;
      open.by = e.by ?? null;
      open.waitMs = e.waitMs ?? RUN_STAMP_MS(open.from, open.to);
    }
  }
  return { quota, permission };
}

// The brief entry of each log kind: (event, at, bc, add). `bc` holds the issue and what the rows read. A row adds nothing
// for an event of another item.
const BRIEF_MERGE_TEXT = {
  "merge.queue.added": (e) => `PR ${e.pr} joined the merge queue`,
  "merge.synced": (e) => `PR ${e.pr} synced with the default branch`,
  "merge.start": (e) => `merge of PR ${e.pr} started`,
  "merge.done": (e) => `merge of PR ${e.pr} finished`,
  "merge.failed": (e) => `merge of PR ${e.pr} failed${e.failure ? `: ${e.failure}` : ""}`,
  "merge.unknown": (e) => `merge of PR ${e.pr} has an unknown outcome`,
  merged: (e) => `PR ${e.pr} merged`,
};
const BRIEF_MARKS = new Set(["merge.queue.added", "merge.start"]);
const briefMergeRow = (text) => (e, at, bc, add) => {
  if (bc.issueOf(e) !== bc.issue) return;
  add(at, { kind: e.kind, pr: e.pr ?? null, head: e.head ?? null, text: text(e) });
  if (BRIEF_MARKS.has(e.kind)) bc.mark.push({ at, kind: e.kind });
};
const ofIssue = (e, bc) => e.issue === bc.issue || bc.issueOfPr.get(e.pr) === bc.issue;
const BRIEF_ROWS = byKind({
  // One entry for the PR the skip was recorded for, at the recorded time, with the full plan reason. It adds no
  // run or reviewer time: the durations only sum runs.
  "review.planned": (e, at, bc, add) => {
    const s = bc.skips.get(e.pr);
    if (s && s.issue === bc.issue && s.at === at) add(s.at, { kind: "review.skip", pr: e.pr, text: `Review skipped: ${s.reason}` });
  },
  "supervisor.approve": (e, at, bc, add) => {
    if (bc.issueOf(e) !== bc.issue) return;
    add(at, { kind: "supervisor.approve", pr: e.pr, by: e.by ?? null, head: e.head ?? null, text: `supervisor approved PR ${e.pr}` });
    bc.mark.push({ at, kind: e.kind });
  },
  approval: (e, at, bc, add) => {
    if (!ofIssue(e, bc)) return;
    const actor = approvalActor(e, bc.supervisorApproves);
    add(at, { kind: "approval", pr: e.pr ?? null, by: e.by ?? null, head: e.head ?? null, role: actor, outcome: e.decision ?? null, text: approvalText(actor, e) });
    if (e.decision === "approved") bc.mark.push({ at, kind: e.kind });
  },
  "supervisor.escalate": (e, at, bc, add) => {
    if (e.ref?.issue !== bc.issue && !(e.ref?.pr && bc.issueOfPr.get(e.ref.pr) === bc.issue)) return;
    add(at, { kind: "supervisor.escalate", pr: e.ref?.pr ?? null, text: `supervisor escalated ${e.eventKind ?? "an event"}${e.reason ? ` (${e.reason})` : ""}` });
  },
  "supervisor.allow": (e, at, bc, add) => {
    if (!bc.live.some((l) => l.role === e.role && l.from <= at && at <= l.to)) return;
    add(at, { kind: "supervisor.allow", role: e.role ?? null, by: e.by ?? null, text: `supervisor allowed ${e.role} for ${e.for ?? "a while"}` });
  },
  ...Object.fromEntries(Object.entries(BRIEF_MERGE_TEXT).map(([kind, text]) => [kind, briefMergeRow(text)])),
  "implementer.event": (e, at, bc, add) => {
    if (e.event !== "sync-main" || !MERGE_REWORK.has(e.reason) || !ofIssue(e, bc)) return;
    add(at, { kind: "rework", pr: e.pr ?? null, head: e.head ?? null, text: `PR ${e.pr} sent back for rework` });
  },
  "issue.cleaned": (e, at, bc, add) => {
    if (e.issue === bc.issue && !bc.merged) add(at, { kind: "closed", pr: null, text: `#${bc.issue} closed` });
  },
});

// The note of a run: the note of its last ended move, else the run's own, unless that is a permission note.
const runNote = (r, log) => {
  const endMove = [...log].reverse().find((e) => e.kind === "run" && e.run === r.run && ENDED.includes(e.to) && e.note);
  return endMove?.note ?? (ENDED.includes(r.state) && r.note && !String(r.note).startsWith("permission:") ? r.note : null);
};
const findingCount = (r) => {
  if (r.role !== "reviewer") return null;
  return Array.isArray(r.result?.findings) ? r.result.findings.length : 0;
};
// The handover entry (before its run) and the run entry of one run of the issue; it also records the run's waits and its span.
function briefRunEntry(f, i, { mine, log, issue, push, firstMove, endAts, runWaits, live }) {
  const r = f.run;
  const before = mine.slice(0, i).findLast((x) => x.station);
  const idx = firstMove.get(r.run) ?? -1;
  if (f.station && before && before.station !== f.station) push(f.start, { kind: "handover", pr: f.pr, text: `${before.station} handed #${issue} to ${f.station}` }, idx, 0);
  const w = waitsOf(f, log);
  runWaits.set(r.run, w);
  const started = f.line.find((x) => x.to === "running")?.at ?? null;
  const reportedAt = f.line.find((x) => REPORTED.includes(x.to))?.at ?? null;
  const endAt = endAts.get(f);
  live.push({ role: r.role, from: f.start, to: endAt ?? Infinity });
  push(f.start, {
    kind: "run", run: r.run, role: r.role, station: f.station, provider: r.provider ?? null, model: r.model ?? null, attempt: r.attempt ?? 1, pr: f.pr,
    queued: iso(f.start), started: isoOrNull(started), ended: isoOrNull(endAt), reported: isoOrNull(reportedAt),
    status: r.result?.status ?? null, findings: findingCount(r),
    head: r.result?.head ?? null, note: runNote(r, log),
    quotaWaits: w.quota.map((q) => ({ from: iso(q.from), to: isoOrNull(q.to), pool: q.pool, ms: RUN_STAMP_MS(q.from, q.to) })),
    permissionWaits: w.permission.map((p) => ({ from: iso(p.from), to: isoOrNull(p.to), request: p.request, subject: p.subject, decision: p.decision, answer: p.answer, by: p.by, waitMs: p.waitMs })),
  }, idx, 1);
}

// Durations: time in each role per round (started to ended, less its quota waits), the waits per round.
function briefRounds(mine, { runWaits, endAts, roundAt }) {
  const rounds = new Map();
  const roundOf = (n) => rounds.get(n) ?? rounds.set(n, { round: n, roles: {}, quotaWait: 0, permissionWait: 0 }).get(n);
  for (const f of mine) {
    const w = runWaits.get(f.run.run);
    const row = roundOf(roundAt(f.start));
    const quota = w.quota.reduce((s, q) => s + (RUN_STAMP_MS(q.from, q.to) ?? 0), 0);
    const permission = w.permission.reduce((s, p) => s + (p.waitMs ?? 0), 0);
    const began = f.line.find((x) => x.to === "running")?.at ?? f.start;
    // Only the part of a quota wait inside started..ended comes off the role's time (a run waits for quota before it runs).
    const endAt = endAts.get(f);
    const inside = endAt === null ? 0 : w.quota.reduce((s, q) => s + Math.max(0, Math.min(q.to ?? endAt, endAt) - Math.max(q.from, began)), 0);
    if (endAt !== null) row.roles[f.run.role] = (row.roles[f.run.role] ?? 0) + Math.max(0, endAt - began - inside);
    row.quotaWait += quota;
    row.permissionWait += permission;
  }
  return [...rounds.values()].sort((a, b) => a.round - b.round);
}

export function lineBrief(state, { issue } = {}) {
  if (!Number.isSafeInteger(issue) || issue < 1) throw fail("--issue: not a positive integer");
  const fold = foldOf(state);
  const { source, log, facts, issueOfPr } = fold;
  const skips = skipOf(log, source.reviewOf);
  const supervisorApproves = log.filter((e) => e.kind === "supervisor.approve");
  const issueOf = (e) => e.issue ?? issueOfPr.get(e.pr ?? e.ref?.pr) ?? null;
  const mine = facts.filter((f) => f.issue === issue && f.run.role !== "setup").sort((a, b) => a.start - b.start);
  const fallback = mine.some((f) => !log.some((e) => e.kind === "run" && e.run === f.run.run));

  // Rounds: a new one at each implementer run that starts after a fail stamp (the hand-back rule of `restStation`).
  const stamps = mine.filter((f) => f.outcome === "fail" && f.reported !== null).map((f) => f.reported);
  const starts = [];
  let prevImpl = null;
  for (const f of mine.filter((x) => x.run.role === "implementer")) {
    const back = prevImpl !== null && stamps.some((s) => s > prevImpl && s <= f.start);
    starts.push({ at: f.start, round: (starts.at(-1)?.round ?? 1) + (back ? 1 : 0) });
    prevImpl = f.start;
  }
  const roundAt = (t) => starts.filter((s) => s.at <= t).at(-1)?.round ?? 1;

  // Entries at one time keep the order the engine made them in: its position in the log (a run entry takes the position of
  // its first `run` move; a handover comes just before the run it leads to).
  const out = [];
  const push = (at, e, idx = -1, sub = 1) => out.push({ at, e, idx, sub });
  const firstMove = new Map();
  log.forEach((e, i) => { if (e.kind === "run" && !firstMove.has(e.run)) firstMove.set(e.run, i); });
  // A run can end, be asked for its report again, and end again (delivery), or wait for quota after an end: its end is the
  // last ended move before its first report move, else the last ended move.
  const endOf = (f) => {
    const reportedAt = f.line.find((x) => REPORTED.includes(x.to))?.at ?? Infinity;
    const ends = f.line.filter((x) => ENDED.includes(x.to));
    return (ends.filter((x) => x.at <= reportedAt).at(-1) ?? ends.at(-1))?.at ?? null;
  };
  const endAts = new Map(mine.map((f) => [f, endOf(f)]));
  const runWaits = new Map();
  const live = [];
  const rc = { mine, log, issue, push, firstMove, endAts, runWaits, live };
  mine.forEach((f, i) => briefRunEntry(f, i, rc));

  const merged = log.some((e) => e.kind === "merged" && issueOf(e) === issue);
  const holds = new Map();
  const mark = [];
  const bc = { issue, issueOfPr, issueOf, skips, supervisorApproves, live, mark, merged };
  for (const [i, e] of log.entries()) {
    const at = ms(e.at);
    const add = (t, x) => push(t, x, i);
    const h = trackHold(holds, e);
    const holdOfIssue = (hold) => hold.issue === issue || issueOfPr.get(hold.pr) === issue;
    if (h) {
      if (holdOfIssue(h)) add(at, { kind: "hold", pr: h.pr ?? null, by: h.by ?? null, text: holdText(h, `#${issue}`) });
    } else if (isHoldRemoved(e)) {
      const gone = holds.get(e.id);
      if (gone && holdOfIssue(gone)) add(at, { kind: "hold.cleared", pr: gone.pr ?? null, by: e.by ?? null, text: `hold on #${issue} released` });
    } else BRIEF_ROWS[e.kind]?.(e, at, bc, add);
  }

  const list = out.sort((a, b) => a.at - b.at || a.idx - b.idx || a.sub - b.sub);
  let prev = null;
  const entries = list.map(({ at, e }) => {
    const entry = { at: iso(at), sinceMs: prev === null ? null : at - prev, round: roundAt(at), issue, ...e };
    prev = at;
    return entry;
  });

  // The time that waits on the maintainer.
  const waitSpans = [];
  const closeAt = (from, extra) => [...mark.filter((m) => m.at > from).map((m) => m.at), ...mine.filter((f) => f.start > from).map((f) => f.start), ...extra].sort((a, b) => a - b)[0] ?? null;
  for (const f of mine) {
    const status = f.run.result?.status;
    const when = f.line.find((x) => REPORTED.includes(x.to))?.at ?? endAts.get(f);
    if (when === null || when === undefined) continue;
    if (f.run.role === "verifier" && status === "pass") waitSpans.push({ why: "pass", from: when, to: closeAt(when, []) });
    else if (status === "needs-user") waitSpans.push({ why: "needs-user", from: when, to: mine.find((x) => x.start > when)?.start ?? null });
  }
  const spans = waitSpans.map((s) => ({ why: s.why, from: iso(s.from), to: isoOrNull(s.to), ms: RUN_STAMP_MS(s.from, s.to) }));
  const range = source.range();
  const first = range.from ? Date.parse(range.from) : null;
  // A run queued before the first day kept still has its later moves: its first move kept is not `queued`, or its record says
  // it was admitted before that day.
  const partial = mine.some((f) => f.line[0]?.to !== "queued" || (first !== null && ms(f.run.times?.admitted ?? "") < first));
  return {
    issue, entries,
    durations: { rounds: briefRounds(mine, { runWaits, endAts, roundAt }), maintainerWait: { totalMs: spans.reduce((s, x) => s + (x.ms ?? 0), 0), spans } },
    range, truncated: fallback || partial || (first !== null && list.length > 0 && list[0].at < first),
  };
}

// The avatar family of a pool name (`agy:gemini` is agy); a provider the kit does not know is "other" (shared/agents.ts).
const providerOf = (p) => {
  const base = String(p ?? "").split(":")[0].trim().toLowerCase();
  return KNOWN_PROVIDERS.includes(base) ? base : "other";
};
// A robot is the run's Paseo agent when it has one (`open: "self"` opens its conversation while the run is live); its name
// says the phase or role and the issue, so the profile tells what it does.
const agentOf = (f, t, title = null) => {
  const agentId = f.run.backend?.agentId ?? null;
  const live = f.stateAt(t) !== null && (LIVE.includes(f.stateAt(t)) || f.stateAt(t) === "suspended");
  const ref = f.issue ? ` #${f.issue}${title ? ` ${title}` : ""}` : f.pr ? ` PR ${f.pr}` : "";
  return { id: agentId ?? f.run.run, run: f.run.run, name: `${f.run.phase ?? f.run.role}${ref ? ` ·${ref}` : ""}`, role: f.run.role, provider: providerOf(f.run.provider), model: f.run.model ?? null, status: f.stateAt(t) === "suspended" ? "idle" : "running", since: iso(f.start), open: agentId && live ? "self" : null };
};

// A recorded zero-reviewer plan per PR (PR to { at, reason, issue }): the `review.planned` event's own reason for a new
// skip, else the retained review record when it says the plan named no reviewer for a recorded reason. A missing plan
// (`no plan`), a missing or unreadable record, and a plan that names reviewers are unknown. One entry per PR (its first
// head). The record is read through `reviewOf` only for a reason-less event, so a frame whose skips all carry their
// reason costs no record read.
function skipOf(log, reviewOf) {
  const skips = new Map();
  for (const e of log) {
    if (e.kind !== "review.planned" || e.pr == null || skips.has(e.pr)) continue;
    if (typeof e.reason === "string" && e.reason) skips.set(e.pr, { at: ms(e.at), reason: e.reason, issue: e.issue ?? null });
    else if (typeof reviewOf === "function") {
      const rec = reviewOf(e.pr);
      if (rec && rec.planned === 0 && typeof rec.why === "string" && rec.why && rec.why !== "no plan") {
        skips.set(e.pr, { at: ms(e.at), reason: rec.why, issue: e.issue ?? null });
      }
    }
  }
  return skips;
}

// Where a crate with no live run waits, from its trail (stamps by report time). The stamps after the newest implement stamp
// are the round of the current head: a fail in it (a verifier fail, or a reviewer with a finding, whichever reported
// first) sends the crate back to implement; a verifier pass leaves only the approval, so it waits at approval; a clean
// review waits at verify, because reviewers come before the verifier (engine.md, The reviewer gate); after implement it
// waits at review, after plan at implement. Approval leaves no stamp and no run role maps to it.
function restStation(trail) {
  const from = trail.findLastIndex((s) => s.station === "implement") + 1;
  const round = trail.slice(from).filter((s) => s.station === "review" || s.station === "verify");
  if (round.some((s) => s.outcome === "fail")) return "implement";
  if (round.some((s) => s.station === "verify")) return "approval";
  if (round.length) return "verify";
  if (from > 0) return "review";
  return "implement";
}

// The merge attempts active at `t`, by PR: a `merge.start` opens one for its PR and head; a matching `merge.failed`,
// `merge.unknown` or `merge.done` (same PR, same head when both carry one), a `merged` for the PR, or a newer start for
// the same PR with another head ends it. Back-off stays idle: any failure ends the attempt until a new start.
function mergeProgressAt(log, at, issueOfPr) {
  const active = new Map();
  const ordered = log.filter((e) => ["merge.start", "merge.failed", "merge.unknown", "merge.done", "merged"].includes(e.kind) && ms(e.at) <= at)
    .map((e, i) => [e, i]).sort((a, b) => ms(a[0].at) - ms(b[0].at) || a[1] - b[1]).map((x) => x[0]);
  for (const e of ordered) {
    const pr = e.pr ?? null;
    if (pr == null) continue;
    if (e.kind === "merge.start") {
      if (!e.head) continue;
      active.set(pr, { head: e.head, since: ms(e.at), issue: e.issue ?? issueOfPr.get(pr) ?? null });
    } else if (e.kind === "merge.failed" || e.kind === "merge.unknown") {
      const cur = active.get(pr);
      if (cur && (!e.head || !cur.head || e.head === cur.head)) active.delete(pr);
    } else if (e.kind === "merge.done") {
      const cur = active.get(pr);
      if (cur && (!e.head || !cur.head || e.head === cur.head)) active.delete(pr);
      else if (!cur) active.delete(pr);
    } else if (e.kind === "merged") {
      active.delete(pr);
    }
  }
  return active;
}

// One shipment per confirmed PR merged at or before `t`: GitHub's merge time when the `merged` event carries a valid
// one, else the event time. A close or a snapshot absence yields none. Later work on the same issue keeps the first PR's
// item while the history keeps it.
function shipItemsAt(log, at, issueOfPr, titles) {
  const byPr = new Map();
  const fromDone = new Map();
  for (const e of log) {
    if (e.kind !== "merged" && e.kind !== "merge.done") continue;
    const time = ms(e.at);
    if (!Number.isFinite(time) || time > at || e.pr == null) continue;
    if (e.kind === "merged") {
      const mergeTime = Number.isFinite(Date.parse(e.mergedAt ?? "")) ? Date.parse(e.mergedAt) : time;
      const issue = e.issue ?? issueOfPr.get(e.pr) ?? null;
      const title = e.title ?? titles.get(e.pr) ?? (issue != null ? titles.get(issue) ?? null : null) ?? `PR ${e.pr}`;
      const prev = byPr.get(e.pr);
      if (!prev || mergeTime < ms(prev.at)) byPr.set(e.pr, { pr: e.pr, issue, title, at: iso(mergeTime) });
    } else if (e.kind === "merge.done") {
      if (byPr.has(e.pr) || fromDone.has(e.pr)) continue;
      const issue = e.issue ?? issueOfPr.get(e.pr) ?? null;
      const title = titles.get(e.pr) ?? (issue != null ? titles.get(issue) ?? null : null) ?? `PR ${e.pr}`;
      fromDone.set(e.pr, { pr: e.pr, issue, title, at: iso(time) });
    }
  }
  for (const [pr, item] of fromDone) if (!byPr.has(pr)) byPr.set(pr, item);
  return [...byPr.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.pr - a.pr);
}

// The line at time `t` (ISO or ms): `LineData` of client/agents-line.ts plus `at`, `range` and `truncated`. One crate per
// issue with work at or before `t`. Its station is where its live run works; with no live run, the next station after its
// last stamp (a fail stamp sends it back to implement; a verifier pass waits at approval, an approved decision moves it
// to merge); a merged or closed one is shipped (`merged`, `issue.closed`, or the
// last activity of an issue the snapshot no longer lists as open). Its trail holds the stamps at or before
// `t`, so a verifier fail followed by a new implementer run reads as a hand-back. `merge` names the crate's active merge
// attempt, if its PR has one; `rework` names the active PR's merge hand-back; `shipItems` lists every confirmed PR shipment at or before `t`.
export function lineAt(state, t) {
  const at = ms(t);
  if (!Number.isFinite(at)) throw fail("--at: not an ISO time");
  const fold = foldOf(state);
  const { source, log: full, facts: all, issueOfPr } = fold;
  const index = indexOf(fold);
  const { skips, everShipped } = index;
  const snap = source.snapshot() ?? {};
  const titles = new Map([...(snap.issues ?? []), ...(snap.prs ?? [])].map((x) => [x.number, x.title]));
  const facts = all.filter((f) => f.start <= at);
  const live = (f) => f.stateAt(at) !== null && (LIVE.includes(f.stateAt(at)) || f.stateAt(at) === "suspended");
  // A crate ships at its newest `merged`, `merge.done` (confirmation-time fallback), or `issue.closed` event at or
  // before `t`. An issue that is open now (the snapshot holds the open issues) ignores the events older than its newest
  // run at `t`: it was reopened, or the merged PR did not close it, and its work went on. An issue with neither event
  // that is not open now shipped at its last recorded activity. Without a snapshot nothing ships by that rule.
  // The events of one issue come from the indexes, in the order `merged`, `merge.done`, `issue.closed`.
  const upTo = (list) => (list ?? []).filter((e) => ms(e.at) <= at);
  const shipOf = (issue) => ({ merged: upTo(index.mergedBy.get(issue)), dones: upTo(index.donesBy.get(issue)), closed: upTo(index.closedBy.get(issue)) });
  const openNow = Array.isArray(snap.issues) ? new Set(snap.issues.map((i) => i.number)) : null;
  const lastActivity = (issue) => Math.max(...(index.factsBy.get(issue) ?? []).flatMap((f) => [f.start, f.end, f.reported]).filter((x) => Number.isFinite(x)));
  const shipTime = (issue, ship, issueFacts) => {
    const newestRun = openNow?.has(issue) ? Math.max(-Infinity, ...issueFacts.map((f) => f.start)) : -Infinity;
    const own = [...ship.merged, ...ship.dones, ...ship.closed].map((e) => ms(e.at)).filter((x) => x >= newestRun);
    if (own.length) return Math.max(...own);
    if (openNow && !openNow.has(issue) && !everShipped.has(issue)) {
      const last = lastActivity(issue);
      if (last <= at) return last;
    }
    return null;
  };
  // The approval state of one crate at `at`: only a crate waiting at approval
  // or merge carries one. The current head is the newest verifier pass of the
  // current round; a decision on another head, or before a new implement
  // round, does not carry over. With no decision yet, the crate awaits
  // approval.
  const crateApproval = (issue, trail, mine) => {
    const from = trail.findLastIndex((s) => s.station === "implement") + 1;
    const round = trail.slice(from);
    const pass = round.filter((s) => s.station === "verify" && s.outcome === "done").at(-1);
    if (!pass) return undefined;
    const verifiers = mine
      .filter((f) => f.run.role === "verifier" && f.reported !== null && f.reported <= at && f.outcome === "done")
      .sort((a, b) => a.reported - b.reported);
    // The head is the newest verified head; when it is unknown, no decision
    // matches. An old approval never carries into a round its head does not
    // name, so the crate awaits approval instead of showing a stale outcome.
    const head = verifiers.at(-1)?.run?.result?.head ?? null;
    const decisions = head === null ? [] : (index.approvalsBy.get(pass.pr) ?? [])
      .filter((e) => ms(e.at) <= at && (e.issue === issue || issueOfPr.get(e.pr) === issue) && e.head === head)
      .sort((a, b) => ms(a.at) - ms(b.at));
    const last = decisions.at(-1);
    if (!last) return { state: "Awaiting approval", by: null, actor: null, pr: pass.pr, head, at: iso(pass.at) };
    const actor = approvalActor(last, upTo(index.supervisorApproves));
    return { state: approvalState(actor, last.decision), by: last.by ?? null, actor, pr: last.pr ?? pass.pr, head: last.head ?? head, at: last.decidedAt ?? last.at };
  };
  const progress = mergeProgressAt(full, at, issueOfPr);
  const shipItems = shipItemsAt(full, at, issueOfPr, titles);
  const crates = [];
  for (const issue of index.issues) {
    const issueFacts = index.factsBy.get(issue).filter((f) => f.start <= at);
    const mine = issueFacts.filter((f) => f.station).sort((a, b) => a.start - b.start);
    if (!mine.length) continue;
    const ship = shipOf(issue);
    const trail = mine.filter((f) => f.reported !== null && f.reported <= at).sort((a, b) => a.reported - b.reported)
      .map((f) => ({ station: f.station, outcome: f.outcome, at: f.reported, pr: f.pr }));
    const running = mine.filter(live);
    const shippedAt = shipTime(issue, ship, issueFacts);
    let station;
    let since;
    // A live run keeps its lane, also on an issue that already shipped (a verifier started after the merge).
    if (running.length) {
      const newest = running.sort((a, b) => b.start - a.start)[0];
      station = newest.station;
      since = newest.start;
    } else if (shippedAt !== null) {
      station = "shipped";
      since = shippedAt;
    } else {
      station = trail.length ? restStation(trail) : mine.at(-1).station;
      since = trail.length ? trail.at(-1).at : mine.at(-1).start;
    }
    const prs = [...new Set([...mine.map((f) => f.pr), ...ship.merged.map((e) => e.pr), ...ship.dones.map((e) => e.pr)].filter(Boolean))].sort((a, b) => a - b);
    const title = [...ship.merged, ...ship.dones, ...ship.closed].find((e) => e.title)?.title ?? titles.get(issue) ?? `#${issue}`;
    const agents = running.map((f) => agentOf(f, at, title === `#${issue}` ? null : title));
    // The PR active in the frame is the newest run's PR at or before `t`; its recorded zero-reviewer plan, if any,
    // marks the review station skipped from the recorded time. A later PR without a skip clears an earlier PR's mark.
    const activePr = mine.filter((f) => f.start <= at && f.pr != null).at(-1)?.pr ?? null;
    // The rework mark for the active PR: the newest merge-related `sync-main`
    // hand-back at or before `t`. A later implement run or a later merge
    // attempt clears it. Kept at the frame time like every other cutoff.
    const reworkEvents = activePr === null ? [] : (index.reworkBy.get(activePr) ?? [])
      .filter((e) => ms(e.at) <= at && (e.issue === issue || issueOfPr.get(e.pr) === issue))
      .sort((a, b) => ms(a.at) - ms(b.at));
    const lastRework = reworkEvents.at(-1);
    const reworkAt = lastRework ? ms(lastRework.at) : null;
    const clearedByImpl = reworkAt !== null && mine.some((f) => f.run.role === "implementer" && f.start > reworkAt && f.start <= at);
    const clearedByMerge = reworkAt !== null && (index.mergeStartBy.get(activePr) ?? []).some((e) => ms(e.at) > reworkAt && ms(e.at) <= at);
    const rework = lastRework && !clearedByImpl && !clearedByMerge ? { pr: activePr, at: reworkAt } : undefined;
    let approval = (station === "approval" || station === "merge") ? crateApproval(issue, trail, mine) : undefined;
    // An approved decision on the current head moves the crate to Merge. A
    // rejected decision or no decision keeps it at Approval.
    if (station === "approval" && approval && (approval.state === "Human approved" || approval.state === "Supervisor approved")) {
      station = "merge";
      since = ms(approval.at);
    }
    const skip = activePr === null ? undefined : skips.get(activePr);
    const reviewSkip = skip && skip.at <= at && (skip.issue === null || skip.issue === issue) ? { pr: activePr, at: skip.at, reason: skip.reason } : null;
    // The current head is the newest verified head of the current round; a
    // merge attempt on another head is stale (a later round kept the PR but
    // moved the head), so only an attempt on the current head reads as
    // progress. With no verified head yet every open attempt still reads, as
    // before.
    const verifiedHead = mine
      .filter((f) => f.run.role === "verifier" && f.reported !== null && f.reported <= at && f.outcome === "done")
      .sort((a, b) => a.reported - b.reported).at(-1)?.run?.result?.head ?? null;
    const openMerge = activePr != null ? progress.get(activePr) : undefined;
    const merge = openMerge && (verifiedHead === null || openMerge.head === verifiedHead) ? { pr: activePr, head: openMerge.head, since: openMerge.since } : undefined;
    crates.push({
      issue, title, prs, station, agents, since, trail,
      ...((station === "approval" || station === "merge") && !agents.length ? { waitsOnYou: true } : {}),
      ...(running.some((f) => f.stateAt(at) === "suspended") ? { paused: true } : {}),
      ...(approval ? { approval } : {}),
      ...(rework ? { rework } : {}),
      ...(reviewSkip ? { reviewSkip } : {}),
      ...(merge ? { merge } : {}),
    });
  }
  const stationState = (station) => {
    const states = facts.filter((f) => f.station === station).map((f) => f.stateAt(at));
    if (states.some((s) => ["starting", "running", "waiting"].includes(s))) return { station, word: "Running", tone: "ok", slots: null };
    if (states.includes("suspended")) return { station, word: "Quota wait", tone: "warn", slots: null };
    if (states.includes("queued")) return { station, word: "Queued", tone: "muted", slots: null };
    return { station, word: "Idle", tone: "muted", slots: null };
  };
  const stations = STATIONS.map(stationState);
  const liveRuns = facts.filter(live);
  const running = liveRuns.some((f) => ["starting", "running", "waiting"].includes(f.stateAt(at)));
  const waiting = liveRuns.some((f) => f.stateAt(at) === "suspended");
  const engine = running ? { word: "Running", tone: "ok" } : waiting ? { word: "Quota wait", tone: "warn" } : { word: "Idle", tone: "muted" };
  const range = source.range();
  const first = range.from ? Date.parse(range.from) : null;
  return {
    at: iso(at), crates, stations,
    engine: { ...engine, facts: liveRuns.length ? [`${liveRuns.length} run${liveRuns.length === 1 ? "" : "s"} live`] : [], running: running || waiting },
    shipped: shipItems.length,
    shipItems,
    repo: facts.filter((f) => f.run.role === "setup" && live(f)).map((f) => agentOf(f, at)),
    supervisor: supervisorAt(full, at),
    range, truncated: first !== null && at < first,
  };
}
