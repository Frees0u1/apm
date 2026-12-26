// Follow-ups (spec: workflow/spec/engine.md, "Follow-ups"). A follow-up is a question the maintainer wants answered
// again and again (one record in the `follow-ups` state document). The record lives in the engine state only: nothing
// here reads or writes GitHub, because the text can be private.
import { utcDay } from "../../../shared/helpers.mjs";
import { listRuns, ownsTarget } from "./runs.mjs";
import { readQueue } from "./store.mjs";
import { stateOf } from "./state/index.mjs";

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

// Adds a follow-up and returns it. input: { title, question, subject, hints, until }.
export function addFollowUp(state, input, { by, now = Date.now() } = {}) {
  const record = {
    title: text(input.title, "title"),
    question: text(input.question, "question"),
    subject: subjectOf(input.subject),
    hints: (input.hints ?? []).map((h) => text(h, "hint")),
    schedule: null,
    scheduleOn: false,
    until: input.until == null ? null : parseDate(input.until),
    createdBy: by ?? null,
    createdAt: new Date(now).toISOString(),
    lastReportAt: null,
    nextReportAt: null,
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

export const listFollowUps = (state) => read(state).followUps;
export const getFollowUp = (state, id) => read(state).followUps.find((f) => f.id === id) ?? null;

// change: { time, days } sets the schedule and turns it on; { on: true|false } turns an existing schedule on or off.
export function scheduleFollowUp(state, id, change) {
  let out;
  edit(state, (doc) => {
    const cur = doc.followUps.find((f) => f.id === id);
    if (!cur) throw missing(id);
    let next;
    if (change.time !== undefined) next = { ...cur, schedule: { time: parseTime(change.time), days: parseDays(change.days) }, scheduleOn: true };
    else if (change.on === true && !cur.schedule) throw invalid(`${id} has no schedule; set one with --at HH:MM`);
    else if (typeof change.on === "boolean") next = { ...cur, scheduleOn: change.on };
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
const RUN_ID = /^[\w.:-]{1,64}$/;

// The report's JSON Schema. workflow/spec/follow-up-report.schema.json is this object (a test compares them); the prompt
// carries it, and Codex enforces it as the output schema (launcher.mjs).
export const FOLLOW_UP_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "APM follow-up report",
  type: "object",
  additionalProperties: false,
  required: ["v", "run", "status", "summary", "changes", "action"],
  properties: {
    v: { const: 1 },
    run: { type: "string", pattern: "^[\\w.:-]{1,64}$" },
    status: { enum: FOLLOW_UP_STATUSES },
    summary: { type: "string", minLength: 1 },
    changes: { type: "array", items: { type: "string" } },
    action: { anyOf: [{ type: "string" }, { type: "null" }] },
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

// The problems of a follow-up report (empty when it is valid). The same rules as workflow/spec/follow-up-report.schema.json.
const FIELD_CHECKS = {
  v: [(x) => x === 1, "v must be 1"],
  run: [(x) => typeof x === "string" && RUN_ID.test(x), "run must be a run id"],
  status: [(x) => FOLLOW_UP_STATUSES.includes(x), `status must be one of ${FOLLOW_UP_STATUSES.join(", ")}`],
  summary: [(x) => typeof x === "string" && x.length >= 1, "summary must be a non-empty string"],
  changes: [(x) => Array.isArray(x) && x.every((c) => typeof c === "string"), "changes must be an array of strings"],
  action: [(x) => x === null || typeof x === "string", "action must be a string or null"],
};

export function validateFollowUpReport(report, { run = null } = {}) {
  if (report === null || typeof report !== "object" || Array.isArray(report)) return ["the report must be a JSON object"];
  const fields = Object.keys(FIELD_CHECKS);
  const errors = [
    ...Object.keys(report).filter((k) => !fields.includes(k)).map((k) => `unknown field ${k}`),
    ...fields.filter((k) => !(k in report)).map((k) => `${k} is required`),
    ...fields.filter((k) => k in report && !FIELD_CHECKS[k][0](report[k])).map((k) => FIELD_CHECKS[k][1]),
  ];
  if (run && typeof report.run === "string" && RUN_ID.test(report.run) && report.run !== run) errors.push(`run must be ${run}`);
  return errors;
}

// The last ```apm-follow-up block of `text` (or the whole text as a bare JSON object: Codex answers under outputSchema).
// { report, errors }.
export function extractFollowUpReport(text) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  const blocks = [...source.matchAll(new RegExp("```" + FOLLOW_UP_FENCE + "[ \\t]*\\n([\\s\\S]*?)\\n?```", "g"))];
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
    stored = { at, run: run ?? report.run ?? null, status: report.status, summary: report.summary, changes: report.changes ?? [], action: report.action ?? null, ...(report.error ? { error: report.error } : {}) };
    st.events.append({ kind: "follow-up.reported", id, run: stored.run, status: stored.status }, now);
    return { ...doc, followUps: doc.followUps.map((f) => (f.id === id ? { ...cur, reports: [...cur.reports, stored].slice(-REPORTS_KEPT), lastReportAt: at } : f)) };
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
    `  last report: ${f.lastReportAt ?? "never"}`,
  ].join("\n");
}

const scheduleLabel = (f) => {
  if (!f.schedule) return "no schedule";
  return f.scheduleOn ? `${f.schedule.time} ${f.schedule.days.join(",")}` : "schedule off";
};
export const formatFollowUpList = (all) => (all.length ? all.map((f) => `${f.id}  ${f.title}  [${scheduleLabel(f)}]`).join("\n") : "no follow-ups");
