// Follow-ups (spec: workflow/spec/engine.md, "Follow-ups"). A follow-up is a question the maintainer wants answered
// again and again (one record in the `follow-ups` state document). The record lives in the engine state only: nothing
// here reads or writes GitHub, because the text can be private.
import { utcDay } from "../../../shared/helpers.mjs";
import { addCalendarDays, hostTimeZone, localParts, localToInstant } from "../../../shared/time-zone.mjs";
import { formatMissing } from "../denial-shape.mjs";
import { listRuns, ownsTarget } from "./runs.mjs";
import { readQueue } from "./store.mjs";
import { engineState, stateOf } from "./state/index.mjs";

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_FOLLOW_UP" });
const missing = (id) => Object.assign(new Error(`no follow-up ${id}`), { code: "NO_FOLLOW_UP" });

const EMPTY = { v: 1, seq: 0, followUps: [] };
const read = (state) => {
  const doc = stateOf(state).doc("follow-ups").get(null);
  return { ...EMPTY, ...doc, followUps: doc?.followUps ?? [] };
};
// Every change runs inside the document's lock, so the CLI and the engine never overwrite each other.
const edit = (state, fn) => stateOf(state).doc("follow-ups").update((doc) => fn({ ...EMPTY, ...doc, followUps: [...(doc?.followUps ?? [])] }));

const text = (value, name) => {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw invalid(`${name} must not be empty`);
  return s;
};

function parseDate(value, name = "until") {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) throw invalid(`${name} must be a date as YYYY-MM-DD`);
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || utcDay(d) !== value) throw invalid(`${name} is not a valid date: ${value}`);
  return value;
}

function parseTime(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value ?? "");
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw invalid(`time must be HH:MM from 00:00 to 23:59, not ${value}`);
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

// "daily" (or nothing) is every day; otherwise a comma list of mon..sun, kept in week order.
function parseDays(value) {
  if (value == null || value === "daily") return ["daily"];
  const names = String(value).toLowerCase().split(",").map((d) => d.trim());
  const bad = names.filter((d) => !DAYS.includes(d));
  if (!names.length || bad.length) throw invalid(`days must be "daily" or a list of ${DAYS.join(", ")}, not ${bad.join(",") || value}`);
  return DAYS.filter((d) => names.includes(d));
}

const subjectOf = (value) => {
  if (value == null) return null;
  const n = /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 1) throw invalid(`subject must be a positive issue or PR number, not ${value}`);
  return n;
};

// Adds a follow-up and returns it. input: { title, question, subject, hints, until, schedule: { time, days } }.
// A schedule is checked like `scheduleFollowUp` checks it and stored on; the tick sets `nextReportAt`.
export function addFollowUp(state, input, { by, now = Date.now() } = {}) {
  const schedule = input.schedule ? { time: parseTime(input.schedule.time), days: parseDays(input.schedule.days) } : null;
  const record = {
    title: text(input.title, "title"),
    question: text(input.question, "question"),
    subject: subjectOf(input.subject),
    hints: (input.hints ?? []).map((h) => text(h, "hint")),
    schedule,
    scheduleOn: schedule !== null,
    until: input.until == null ? null : parseDate(input.until),
    createdBy: by ?? null,
    createdAt: new Date(now).toISOString(),
    lastReportAt: null,
    nextReportAt: null,
    lastSkip: null,
    reports: [],
  };
  let added;
  edit(state, (doc) => {
    const seq = doc.seq + 1;
    added = { id: `fu-${seq}`, ...record };
    return { ...doc, seq, followUps: [...doc.followUps, added] };
  });
  return added;
}

// Older records can omit these fields.
const withDefaults = (f) => ({
  ...f, seenAt: f.seenAt ?? null, lastSkip: f.lastSkip ?? null,
  updatedBy: f.updatedBy ?? null, updatedAt: f.updatedAt ?? null, ignoredMissing: f.ignoredMissing ?? [],
});

// Adds the keys of missing-permission items to `ignoredMissing`, inside the document's lock. Returns the record.
export function ignoreMissing(state, id, keys) {
  let out;
  edit(state, (doc) => {
    const index = doc.followUps.findIndex((f) => f.id === id);
    if (index < 0) throw missing(id);
    const cur = withDefaults(doc.followUps[index]);
    const ignoredMissing = [...new Set([...cur.ignoredMissing, ...keys.map((k) => text(k, "key"))])];
    out = { ...cur, ignoredMissing };
    doc.followUps[index] = out;
    return doc;
  });
  return out;
}

export const listFollowUps = (state) => read(state).followUps.map(withDefaults);
export const getFollowUp = (state, id) => listFollowUps(state).find((f) => f.id === id) ?? null;

export function editFollowUp(state, id, change, { by, now = Date.now() } = {}) {
  let out;
  edit(state, (doc) => {
    const index = doc.followUps.findIndex((f) => f.id === id);
    if (index < 0) throw missing(id);
    const cur = withDefaults(doc.followUps[index]);
    const updatedBy = by === undefined ? null : text(by, "by");
    const next = { ...cur };
    for (const key of ["title", "question"]) {
      if (change[key] !== undefined) next[key] = text(change[key], key);
    }
    if (change.subject !== undefined) next.subject = subjectOf(change.subject);
    if (change.until !== undefined) next.until = change.until === null ? null : parseDate(change.until);
    const hints = change.hints === undefined ? cur.hints : change.hints.map((h) => text(h, "hint"));
    next.hints = [...hints, ...(change.addHints ?? []).map((h) => text(h, "hint"))];
    const sameHints = next.hints.length === cur.hints.length && next.hints.every((h, i) => h === cur.hints[i]);
    if (sameHints && next.title === cur.title && next.question === cur.question && next.subject === cur.subject && next.until === cur.until) {
      out = cur;
      return undefined;
    }
    out = { ...next, updatedBy, updatedAt: new Date(now).toISOString() };
    doc.followUps[index] = out;
    return doc;
  });
  return out;
}

// Marks the maintainer's read of the record: sets `seenAt`, inside the document's lock. Writes no event.
// With `at` (the time of the report on the maintainer's screen), `seenAt` becomes the later of the stored value and `at`: a report
// that is newer than `at` stays unseen, and a read never moves `seenAt` back. Without `at`, `seenAt` is the current time.
// An `at` later than the current time is refused: a report cannot be newer than now, and a wrong year would hide every report.
export function markFollowUpSeen(state, id, { now = Date.now(), at } = {}) {
  let seenAt = now;
  if (at !== undefined) {
    seenAt = Date.parse(at);
    if (!Number.isFinite(seenAt)) throw invalid(`--at needs an ISO time, got ${JSON.stringify(at)}`);
    if (seenAt > now) throw invalid(`--at ${at} is in the future; give the time of the report that was opened`);
  }
  let out;
  edit(state, (doc) => {
    const cur = doc.followUps.find((f) => f.id === id);
    if (!cur) throw missing(id);
    const stored = cur.seenAt ? Date.parse(cur.seenAt) : NaN;
    const next = at !== undefined && Number.isFinite(stored) ? Math.max(stored, seenAt) : seenAt;
    out = { ...cur, seenAt: new Date(next).toISOString() };
    return { ...doc, followUps: doc.followUps.map((f) => (f.id === id ? out : f)) };
  });
  return out;
}

// change: { time, days } sets the schedule and turns it on; { on: true|false } turns an existing schedule on or off.
// Every change clears `nextReportAt`: the tick calculates it again from now, so a time of an old schedule never starts a report.
export function scheduleFollowUp(state, id, change) {
  let out;
  edit(state, (doc) => {
    const cur = doc.followUps.find((f) => f.id === id);
    if (!cur) throw missing(id);
    let next;
    if (change.time !== undefined) next = { ...cur, schedule: { time: parseTime(change.time), days: parseDays(change.days) }, scheduleOn: true, nextReportAt: null };
    else if (change.on === true && !cur.schedule) throw invalid(`${id} has no schedule; set one with --at HH:MM`);
    else if (typeof change.on === "boolean") next = { ...cur, scheduleOn: change.on, nextReportAt: null };
    else throw invalid("schedule needs --at HH:MM, --off or --on");
    out = next;
    return { ...doc, followUps: doc.followUps.map((f) => (f.id === id ? next : f)) };
  });
  return out;
}

// Removes the record and writes one event with its id and title, both inside the document's lock.
export function removeFollowUp(state, id, { by, now = Date.now() } = {}) {
  const st = stateOf(state);
  let gone;
  edit(st, (doc) => {
    gone = doc.followUps.find((f) => f.id === id);
    if (!gone) throw missing(id);
    st.events.append({ kind: "follow-up.removed", id: gone.id, title: gone.title, by: by ?? null }, now);
    return { ...doc, followUps: doc.followUps.filter((f) => f.id !== id) };
  });
  return gone;
}

// ---- The follow-up run: queue, report check, store ----

export const FOLLOW_UP_FENCE = "apm-follow-up";
export const FOLLOW_UP_STATUSES = ["on-track", "needs-attention", "done", "unknown"];
// A record keeps this many reports, newest last.
export const REPORTS_KEPT = 20;
// Only the newest DETAILS_KEPT stored reports keep their v4 `details` (20000 characters each); older entries lose it.
export const DETAILS_KEPT = 5;
const RUN_ID = /^[\w.:-]{1,64}$/;

// The limits of a v4 report, in characters (code points). The schema, the validator, the prompt and the board read them.
export const REPORT_LIMITS = { summary: 100, needsYou: 5, items: 12, metrics: 5, changes: 5, reason: 100, action: 100, title: 60, stage: 24, blocker: 100, next: 100, label: 48, value: 40, change: 100, missing: 10, what: 100, provider: 32, details: 20000 };
// Who refused a read of a v3 `missing` item: the provider's own sandbox, an APM permission denial, or anything else.
export const MISSING_SOURCES = ["sandbox", "broker", "other"];
const L = REPORT_LIMITS;
const str = (max) => ({ type: "string", minLength: 1, maxLength: max });
const nullableStr = (max) => ({ anyOf: [str(max), { type: "null" }] });
const REF = { type: "object", additionalProperties: false, required: ["kind", "number"], properties: { kind: { enum: ["issue", "pr"] }, number: { type: "integer", minimum: 1 } } };
const list = (item, max) => ({ type: "array", maxItems: max, items: item });
const shape = (required, properties) => ({ type: "object", additionalProperties: false, required, properties });

// The report's JSON Schema (format v4). workflow/spec/follow-up-report.schema.json is this object (a test compares them);
// the prompt carries it, and Codex enforces it as the output schema (launcher.mjs). A report of format v1 (`v: 1`: summary,
// changes and action only), v2 (v3 without `missing`) or v3 (v4 without `details`) is still read and stored
// (validateFollowUpReport); an agent is asked for v4. `details` is a new required nullable field, so it is a new version:
// Codex strict mode needs every property in `required`.
export const FOLLOW_UP_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "APM follow-up report",
  type: "object",
  additionalProperties: false,
  required: ["v", "run", "status", "summary", "needsYou", "items", "metrics", "missing", "changes", "action", "details"],
  properties: {
    v: { const: 4 },
    run: { type: "string", pattern: "^[\\w.:-]{1,64}$" },
    status: { enum: FOLLOW_UP_STATUSES },
    summary: { ...str(L.summary), pattern: "^[^\\r\\n]+$" },
    needsYou: list(shape(["ref", "reason", "action"], { ref: { anyOf: [REF, { type: "null" }] }, reason: str(L.reason), action: str(L.action) }), L.needsYou),
    items: list(shape(["ref", "title", "stage", "blocker", "next"], { ref: REF, title: str(L.title), stage: str(L.stage), blocker: nullableStr(L.blocker), next: nullableStr(L.next) }), L.items),
    metrics: list(shape(["label", "value"], { label: str(L.label), value: str(L.value) }), L.metrics),
    missing: list(shape(["what", "reason", "provider", "source"], { what: str(L.what), reason: str(L.reason), provider: str(L.provider), source: { enum: MISSING_SOURCES } }), L.missing),
    changes: list(str(L.change), L.changes),
    action: nullableStr(L.action),
    details: nullableStr(L.details),
  },
};

// Queues one follow-up run for `id` (the tick starts it). Queues nothing, and says why, while a job or a live run for the
// same id exists. { queued: true, job } or { queued: false, why }. Throws NO_FOLLOW_UP for an unknown id.
export async function queueFollowUpReport(state, id, { by, now = Date.now() } = {}) {
  if (!getFollowUp(state, id)) throw missing(id);
  const live = listRuns(state).find((r) => r.role === "follow-up" && r.ref?.followUp === id && ownsTarget(r));
  if (live) return { queued: false, why: `a run for ${id} is already live (run ${live.run})` };
  if (readQueue(state).some((e) => e.job?.role === "follow-up" && e.job.followUp === id)) return { queued: false, why: `a job for ${id} is already queued` };
  // Loaded here: queue.mjs reads follow-up records, so a static import would be a cycle.
  const { enqueueJobs } = await import("./queue.mjs");
  const job = { role: "follow-up", followUp: id, phase: "follow-up", cause: `follow-up:${id}@${new Date(now).toISOString()}`, ...(by ? { by } : {}) };
  enqueueJobs(state, [job], now);
  return { queued: true, job };
}

// A trial run: a person asks for one report now, before or without the schedule. It follows the rules of a scheduled run: it
// queues nothing, and says why, while a pause or a quota gate stops every provider of the role (`noStartReason`), and
// then the refusals of `queueFollowUpReport`. { queued: true, job } or { queued: false, why }. Throws NO_FOLLOW_UP for an
// unknown id. `engine` is { state, config, store, dir }, built like the one of admission.
export async function tryFollowUpReport(engine, id, { by, now = Date.now() } = {}) {
  if (!getFollowUp(engine.state, id)) throw missing(id);
  const why = await noStartReason(engine, now);
  if (why) return { queued: false, why };
  return queueFollowUpReport(engine.state, id, { by, now });
}

// ---- The schedule: the tick queues a report when a time is due ----

// The first time strictly after `now` (ms) that matches `schedule` ({ time: "HH:MM", days }), in the local time zone of the
// zone `timeZone` (default: the host zone). The calendar day and its weekday come from that zone. A time that does not
// exist on a day (a spring gap) moves ahead by the gap. A time that occurs twice (an autumn overlap) means its first
// occurrence only. Returns an ISO string.
export function nextOccurrence(schedule, now, timeZone = hostTimeZone()) {
  const [hour, minute] = schedule.time.split(":").map(Number);
  const wanted = schedule.days[0] === "daily" ? null : schedule.days;
  const today = localParts(now, timeZone);
  for (let i = 0; i <= 7; i++) {
    const day = addCalendarDays(today, i);
    if (wanted && !wanted.includes(DAYS[(day.weekday + 6) % 7])) continue;
    const at = localToInstant({ year: day.year, month: day.month, day: day.day, hour, minute }, timeZone);
    if (at > now) return new Date(at).toISOString();
  }
  throw new Error(`no next time for schedule ${schedule.time} ${schedule.days.join(",")}`);
}

// Why no provider of the role `follow-up` can start a run now, or null when one can. The same facts as admission: a
// dispatch-wide pause, the engine's own quota pause, a pause of a provider, the quota guard of each target.
async function noStartReason(engine, now) {
  const [{ roleProviders, parseTarget }, { runtimeGates }, { recoveryProviderStatus }, { isEngineQuotaDispatchPause }, { activeDispatchPause }] = await Promise.all([
    import("../providers.mjs"), import("./admit.mjs"), import("./recovery.mjs"), import("./quota.mjs"), import("./work-stops.mjs"),
  ]);
  const gates = runtimeGates(engine.store ?? null);
  if (gates.paused.all) return `paused: ${gates.paused.all}`;
  if (isEngineQuotaDispatchPause(activeDispatchPause(engine.store ?? null))) return "no quota: every provider is out of quota";
  const status = recoveryProviderStatus(engine, now);
  const reasons = [];
  for (const target of roleProviders(engine.config, "follow-up")) {
    const paused = gates.paused.providers[target] ?? gates.paused.providers[parseTarget(target).provider] ?? null;
    if (paused) { reasons.push(`${target} paused: ${paused}`); continue; }
    const s = status(target, { role: "follow-up", admission: true });
    if (s?.available === false) { reasons.push(`no quota: ${target}${s.detail ? ` ${s.detail}` : ""}`); continue; }
    return null;
  }
  return reasons.join("; ") || "no provider";
}

// The tick step `follow-up-schedule`. For each record with its schedule on: a missing `nextReportAt` is set to the next
// occurrence (no report then); a due one gets exactly one report, however many times passed, and moves to the next
// occurrence after now. The move happens first, in the lock of the document, so a due time is never used twice. All
// times use `report.timeZone`. A future instant that differs from the next occurrence in the current zone (a zone
// change) is replaced, with no report. The report is queued only when a provider of the role can start; else the record
// keeps `lastSkip` and the event `follow-up.skipped` says why. `followUps.schedule: false` turns the step off
// (on-demand reports still run).
// Returns [{ id, queued, reason? }] for the records that were due.
export async function scheduleStep(engine) {
  if (engine.dryRun || engine.config?.followUps?.schedule === false) return [];
  const st = engineState(engine);
  const now = engine.now?.() ?? Date.now();
  const zone = engine.config?.report?.timeZone || hostTimeZone();
  const out = [];
  for (const rec of listFollowUps(st)) {
    if (!rec.schedule || !rec.scheduleOn) continue;
    let due = false;
    edit(st, (doc) => {
      const cur = doc.followUps.find((f) => f.id === rec.id);
      // undefined writes nothing: a tick that changes no record leaves follow-ups.json alone.
      if (!cur?.schedule || !cur.scheduleOn) return undefined;
      const at = cur.nextReportAt == null ? NaN : Date.parse(cur.nextReportAt);
      const next = nextOccurrence(cur.schedule, now, zone);
      if (Number.isFinite(at) && at > now) {
        // A future instant stays, unless a zone change made it obsolete. A due instant never reaches this branch.
        if (cur.nextReportAt === next) return undefined;
      } else due = Number.isFinite(at);
      return { ...doc, followUps: doc.followUps.map((f) => (f.id === rec.id ? { ...cur, nextReportAt: next } : f)) };
    });
    if (!due) continue;
    const why = await noStartReason(engine, now);
    const queued = why ? { queued: false, why } : await queueFollowUpReport(st, rec.id, { by: "schedule", now });
    const lastSkip = queued.queued ? null : { at: new Date(now).toISOString(), reason: queued.why };
    edit(st, (doc) => {
      if (!doc.followUps.some((f) => f.id === rec.id)) return undefined;
      if (lastSkip) st.events.append({ kind: "follow-up.skipped", id: rec.id, reason: lastSkip.reason }, now);
      return { ...doc, followUps: doc.followUps.map((f) => (f.id === rec.id ? { ...f, lastSkip } : f)) };
    });
    out.push({ id: rec.id, queued: queued.queued, ...(lastSkip ? { reason: lastSkip.reason } : {}) });
  }
  return out;
}

// The problems of a follow-up report (empty when it is valid). A report of format v2 follows
// workflow/spec/follow-up-report.schema.json. A report of format v1 (summary, changes, action) is still valid.
const V1_CHECKS = {
  v: [(x) => x === 1, "v must be 1"],
  run: [(x) => typeof x === "string" && RUN_ID.test(x), "run must be a run id"],
  status: [(x) => FOLLOW_UP_STATUSES.includes(x), `status must be one of ${FOLLOW_UP_STATUSES.join(", ")}`],
  summary: [(x) => typeof x === "string" && x.length >= 1, "summary must be a non-empty string"],
  changes: [(x) => Array.isArray(x) && x.every((c) => typeof c === "string"), "changes must be an array of strings"],
  action: [(x) => x === null || typeof x === "string", "action must be a string or null"],
};

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
// A string of 1..max characters (code points, as the schema counts them).
const textOf = (max) => (x) => typeof x === "string" && [...x].length >= 1 && [...x].length <= max;
const orNull = (check) => (x) => x === null || check(x);
const refOk = (x) => isObject(x) && Object.keys(x).every((k) => k === "kind" || k === "number") && (x.kind === "issue" || x.kind === "pr") && Number.isInteger(x.number) && x.number >= 1;
const REF_MSG = "ref must be { kind: issue or pr, number: a positive integer }";
const within = (name, max) => [textOf(max), `${name} must be 1 to ${max} characters`];
const orNullWithin = (name, max) => [orNull(textOf(max)), `${name} must be null or 1 to ${max} characters`];

// Problems of one object of a list: exactly the fields of `checks`, each with its own check.
function objectProblems(o, name, checks) {
  if (!isObject(o)) return [`${name} must be an object`];
  const fields = Object.keys(checks);
  return [
    ...Object.keys(o).filter((k) => !fields.includes(k)).map((k) => `${name}: unknown field ${k}`),
    ...fields.filter((k) => !(k in o)).map((k) => `${name}: ${k} is required`),
    ...fields.filter((k) => k in o && !checks[k][0](o[k])).map((k) => `${name}: ${checks[k][1]}`),
  ];
}
function listProblems(x, name, max, each) {
  if (!Array.isArray(x)) return [`${name} must be an array`];
  return [...(x.length > max ? [`${name} has at most ${max} entries`] : []), ...x.flatMap((e, i) => each(e, `${name}[${i}]`))];
}

const V2_FIELDS = ["v", "run", "status", "summary", "needsYou", "items", "metrics", "changes", "action"];
const V2_LISTS = {
  needsYou: [L.needsYou, { ref: [orNull(refOk), REF_MSG], reason: within("reason", L.reason), action: within("action", L.action) }],
  items: [L.items, { ref: [refOk, REF_MSG], title: within("title", L.title), stage: within("stage", L.stage), blocker: orNullWithin("blocker", L.blocker), next: orNullWithin("next", L.next) }],
  metrics: [L.metrics, { label: within("label", L.label), value: within("value", L.value) }],
};
// Format v3 is v2 plus the `missing` list.
const V3_FIELDS = [...V2_FIELDS.slice(0, -2), "missing", ...V2_FIELDS.slice(-2)];
const V3_LISTS = {
  ...V2_LISTS,
  missing: [L.missing, { what: within("what", L.what), reason: within("reason", L.reason), provider: within("provider", L.provider), source: [(x) => MISSING_SOURCES.includes(x), `source must be one of ${MISSING_SOURCES.join(", ")}`] }],
};
// Format v4 is v3 plus `details`: null, or Markdown of 1 to 20000 characters (newlines allowed).
const V4_FIELDS = [...V3_FIELDS, "details"];
// v2, v3 and v4 share this check: `version` (2, 3 or 4) picks the field list and the lists.
function v2Problems(report, version = 2) {
  const fields = { 2: V2_FIELDS, 3: V3_FIELDS, 4: V4_FIELDS }[version];
  const lists = version >= 3 ? V3_LISTS : V2_LISTS;
  const scalar = { v: [(x) => x === version, `v must be ${version}`], run: V1_CHECKS.run, status: V1_CHECKS.status, summary: [(x) => textOf(L.summary)(x) && !/[\r\n]/.test(x), `summary must be one line of 1 to ${L.summary} characters`], action: orNullWithin("action", L.action), ...(version === 4 ? { details: orNullWithin("details", L.details) } : {}) };
  return [
    ...Object.keys(report).filter((k) => !fields.includes(k)).map((k) => `unknown field ${k}`),
    ...fields.filter((k) => !(k in report)).map((k) => `${k} is required`),
    ...Object.keys(scalar).filter((k) => k in report && !scalar[k][0](report[k])).map((k) => scalar[k][1]),
    ...Object.entries(lists).filter(([k]) => k in report).flatMap(([k, [max, checks]]) => listProblems(report[k], k, max, (e, n) => objectProblems(e, n, checks))),
    ...("changes" in report ? listProblems(report.changes, "changes", L.changes, (e, n) => (textOf(L.change)(e) ? [] : [`${n} must be 1 to ${L.change} characters`])) : []),
  ];
}

function v1Problems(report) {
  const fields = Object.keys(V1_CHECKS);
  return [
    ...Object.keys(report).filter((k) => !fields.includes(k)).map((k) => `unknown field ${k}`),
    ...fields.filter((k) => !(k in report)).map((k) => `${k} is required`),
    ...fields.filter((k) => k in report && !V1_CHECKS[k][0](report[k])).map((k) => V1_CHECKS[k][1]),
  ];
}

export function validateFollowUpReport(report, { run = null } = {}) {
  if (!isObject(report)) return ["the report must be a JSON object"];
  // v1, v2 and v3 stay valid. Any other `v` is checked as v4, so its first problem reads "v must be 4".
  const errors = report.v === 1 ? v1Problems(report) : v2Problems(report, report.v === 2 || report.v === 3 ? report.v : 4);
  if (run && typeof report.run === "string" && RUN_ID.test(report.run) && report.run !== run) errors.push(`run must be ${run}`);
  return errors;
}

// The last ```apm-follow-up block of `text` (or the whole text as a bare JSON object: Codex answers under outputSchema).
// { report, errors }.
export function extractFollowUpReport(text) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  // The closing fence starts a line first: JSON escapes each line break inside a string, so a triple backtick in `details`
  // (a code block in the Markdown) never starts a line. A block whose closing fence follows the JSON on its line still reads.
  const open = "```" + FOLLOW_UP_FENCE + "[ \\t]*\\n";
  const lineStart = [...source.matchAll(new RegExp(open + "([\\s\\S]*?)\\n```", "g"))];
  const blocks = lineStart.length ? lineStart : [...source.matchAll(new RegExp(open + "([\\s\\S]*?)\\n?```", "g"))];
  const bare = !blocks.length && /^\{[\s\S]*\}$/.test(source.trim()) ? source.trim() : null;
  if (!blocks.length && !bare) return { report: null, errors: [`no \`\`\`${FOLLOW_UP_FENCE} block`] };
  try {
    return { report: JSON.parse(bare ?? blocks.at(-1)[1]), errors: [] };
  } catch (e) {
    return { report: null, errors: [`the ${FOLLOW_UP_FENCE} block is not JSON: ${e.message}`] };
  }
}

// The report of follow-up run `r` in `text`, in the shape delivery.mjs reportIn returns: { report, text, why }.
export function followUpReportIn(text, r) {
  if (text == null) return { report: null, text: null, why: "nothing to read" };
  const { report, errors } = extractFollowUpReport(text);
  if (!report) return { report: null, text: null, why: errors.join("; ") };
  const problems = validateFollowUpReport(report, { run: r.run });
  if (problems.length) return { report: null, text: null, why: problems.join("; ") };
  return { report: { ...report, role: "follow-up" }, text: String(text), why: null };
}

// What a run keeps when its agent gave no valid answer after the re-ask: a report with status `unknown` and the reason.
export const unknownReport = (run, error) => ({ v: 1, run, role: "follow-up", status: "unknown", summary: `No valid answer from the follow-up run: ${error}`.slice(0, 500), changes: [], action: null, error });

// Stores one report on the record, inside the document's lock: appends it, keeps the last REPORTS_KEPT, sets `lastReportAt`
// and writes the event `follow-up.reported`. A record removed meanwhile stores nothing and writes `follow-up.report-dropped`.
// Returns the stored entry, or null when it was dropped.
export function recordFollowUpReport(state, id, report, { run, now = Date.now() } = {}) {
  const st = stateOf(state);
  let stored = null;
  edit(st, (doc) => {
    const cur = doc.followUps.find((f) => f.id === id);
    if (!cur) {
      st.events.append({ kind: "follow-up.report-dropped", id, run: run ?? null }, now);
      return doc;
    }
    const at = new Date(now).toISOString();
    // A v2, v3 or v4 report keeps all its fields (v3 adds `missing`, v4 adds `details`). A v1 report and the `unknown` report of
    // a failed run keep the v1 fields only. A stored entry with no `v` is read as v1: an old record is never rewritten.
    const v2 = report.v >= 2 && report.v <= 4 ? { v: report.v, needsYou: report.needsYou, items: report.items, metrics: report.metrics, ...(report.v >= 3 ? { missing: report.missing } : {}), ...(report.v === 4 ? { details: report.details } : {}) } : {};
    stored = { at, run: run ?? report.run ?? null, ...v2, status: report.status, summary: report.summary, changes: report.changes ?? [], action: report.action ?? null, ...(report.error ? { error: report.error } : {}) };
    st.events.append({ kind: "follow-up.reported", id, run: stored.run, status: stored.status }, now);
    // Only the newest DETAILS_KEPT entries keep `details`; an older entry loses it (entries of v1 to v3 have none).
    const reports = [...cur.reports, stored].slice(-REPORTS_KEPT).map((r, i, all) => (i < all.length - DETAILS_KEPT && "details" in r ? Object.fromEntries(Object.entries(r).filter(([k]) => k !== "details")) : r));
    return { ...doc, followUps: doc.followUps.map((f) => (f.id === id ? { ...cur, reports, lastReportAt: at } : f)) };
  });
  return stored;
}

export function formatFollowUp(f) {
  const sched = f.schedule ? `${f.schedule.time} ${f.schedule.days.join(",")} (${f.scheduleOn ? "on" : "off"})` : "none";
  return [
    `${f.id}  ${f.title}`,
    `  question: ${f.question}`,
    `  subject: ${f.subject == null ? "none" : `#${f.subject}`}`,
    ...(f.hints.length ? [`  hints: ${f.hints.join("; ")}`] : []),
    `  schedule: ${sched}`,
    `  until: ${f.until ?? "none"}`,
    `  created: ${f.createdAt}${f.createdBy ? ` by ${f.createdBy}` : ""}`,
    ...(f.updatedAt ? [`  updated: ${f.updatedAt}${f.updatedBy ? ` by ${f.updatedBy}` : ""}`] : []),
    `  last report: ${f.lastReportAt ?? "never"}`,
    ...(f.schedule && f.scheduleOn ? [`  next report: ${f.nextReportAt ?? "not set yet"}`] : []),
    ...(f.lastSkip ? [`  last skip: ${f.lastSkip.at} ${f.lastSkip.reason}`] : []),
    ...(f.seenAt ? [`  seen: ${f.seenAt}`] : []),
    ...formatMissing(f.reports?.at(-1)?.missing),
  ].join("\n");
}

const scheduleLabel = (f) => {
  if (!f.schedule) return "no schedule";
  return f.scheduleOn ? `${f.schedule.time} ${f.schedule.days.join(",")}` : "schedule off";
};
export const formatFollowUpList = (all) => (all.length ? all.map((f) => `${f.id}  ${f.title}  [${scheduleLabel(f)}]`).join("\n") : "no follow-ups");
