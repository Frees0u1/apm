// Follow-ups (spec: workflow/spec/engine.md, "Follow-ups"). A follow-up is a question the maintainer wants answered
// again and again (one record in the `follow-ups` state document). The record lives in the engine state only: nothing
// here reads or writes GitHub, because the text can be private.
import { utcDay } from "../../../shared/helpers.mjs";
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
