// Delivery numbers for `apm-flow stats --json` (`delivery`): merged PRs, median cycle time, first-pass verifier rate and
// reviewer findings per PR, for a window and the window before it. Pure: it takes the engine's run records and `merged`
// events, reads no file and no GitHub. Definitions: workflow/spec/report.md, "Delivery metrics".
import { utcDay as dayOf } from "../../shared/helpers.mjs";
import { addCalendarDays, dayStart, localParts, localToInstant } from "../../shared/time-zone.mjs";

const DAY = 864e5;
const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const median = (xs) => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b), m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const ratio = (a, b) => (b ? Number((a / b).toFixed(3)) : null);

// The PR's runs: matched by ref.pr, or by ref.issue for a run that has no PR yet (as askStats does).
const runsOf = (runs, e) => runs.filter((r) => (e.pr != null && r.ref?.pr === e.pr) || (e.issue && r.ref?.issue === e.issue && r.ref?.pr == null));

const pad = (n) => String(n).padStart(2, "0");
// YYYY-MM-DD of an instant (epoch ms) in the zone.
const zoneDay = (t, timeZone) => {
  const p = localParts(t, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
};

// One merged PR as numbers. cycleMs is null when no implementer run has a start time (it is left out of the median).
// With a timeZone, zoneDay is the calendar day of the merge in that zone.
export function prFacts(runs, e, timeZone) {
  const mine = runsOf(runs, e);
  const impl = mine.filter((r) => r.role === "implementer");
  const at = ms(e.at);
  const starts = impl.map((r) => ms(r.times?.started ?? r.times?.admitted)).filter(Number.isFinite);
  const cycleMs = starts.length && Number.isFinite(at) ? Math.max(0, at - Math.min(...starts)) : null;
  const firstPass = !mine.some((r) => r.role === "verifier" && r.result?.status === "fail");
  const findings = mine.filter((r) => r.role === "reviewer").reduce((n, r) => n + (r.result?.findings?.length || 0), 0);
  const first = [...impl].sort((x, y) => ms(x.times?.started ?? x.times?.admitted) - ms(y.times?.started ?? y.times?.admitted))[0];
  const profile = first?.profile ?? "(none)";
  return { key: e.issue ?? e.pr, at, day: dayOf(at), ...(timeZone && Number.isFinite(at) ? { zoneDay: zoneDay(at, timeZone) } : {}), cycleMs, firstPass, findings, profile, revise: impl.filter((r) => r.phase === "revise").length };
}

// First pass for Eva (scripts/eva/quality.mjs): no verifier fail and no revise round.
export const isFirstPass = (f) => f.firstPass && f.revise === 0;

function summarize(facts) {
  const n = facts.length;
  const cycles = facts.map((f) => f.cycleMs).filter((x) => x != null);
  return {
    merged: n,
    cycleMedianMs: median(cycles),
    cycleN: cycles.length,
    firstPassRate: ratio(facts.filter((f) => f.firstPass).length, n),
    findingsPerPr: ratio(facts.reduce((a, f) => a + f.findings, 0), n),
  };
}

// One value per UTC day of [since, until), zero or null days kept.
function series(facts, since, until) {
  const out = [];
  for (let t = Math.floor(since / DAY) * DAY; t < until; t += DAY) {
    const day = dayOf(t);
    const s = summarize(facts.filter((f) => f.day === day));
    out.push({ day, merged: s.merged, cycleMedianMs: s.cycleMedianMs, firstPassRate: s.firstPassRate, findingsPerPr: s.findingsPerPr });
  }
  return out;
}

// One row per calendar day of the zone, from the day that holds `since` to the last day that starts before `until`. The
// days step on calendar parts, so a 23-hour or 25-hour day is one row. A merge counts in the day it falls in; the first row
// holds only what is at or after `since` (facts are already cut to the window).
function zoneDays(facts, since, until, timeZone) {
  const first = localParts(dayStart(since, timeZone), timeZone);
  const rows = [];
  for (let n = 0; ; n++) {
    const p = addCalendarDays(first, n);
    if (localToInstant({ year: p.year, month: p.month, day: p.day }, timeZone) >= until) break;
    const day = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
    const s = summarize(facts.filter((f) => f.zoneDay === day));
    rows.push({ day, merged: s.merged, cycleMedianMs: s.cycleMedianMs, firstPassRate: s.firstPassRate, findingsPerPr: s.findingsPerPr });
  }
  return { timeZone, rows };
}

const delta = (a, b) => (a == null || b == null ? null : Number((a - b).toFixed(3)));

// since, until: epoch ms. The window is [since, until); the previous one defaults to
// [since - (until - since), since), so an event on a boundary lands in exactly one window. A caller may pass an
// explicit `previous: { since, until }` instead (the calendar day before yesterday, whose length can differ across
// a clock change). transcripts: the runs read from the agent transcripts (stats.collect), for the cost and tokens.
// timeZone (an IANA name) adds `days`: one row per calendar day of that zone. `series` keeps its UTC days.
export function deliveryStats(runs, mergedEvents, { since, until, previous, prevSince, prevUntil, timeZone }, transcripts = []) {
  if (!(until > since)) return null;
  const prev = previous ?? (prevSince != null ? { since: prevSince, until: prevUntil ?? since } : null);
  const prevStart = prev ? prev.since : since - (until - since);
  const prevEnd = prev ? (prev.until ?? since) : since;
  const all = mergedEvents.map((e) => ({ e, f: prFacts(runs, e, timeZone) })).filter(({ f }) => Number.isFinite(f.at));
  const inWin = (lo, hi) => all.filter(({ f }) => f.at >= lo && f.at < hi).map(({ f }) => f);
  const cur = inWin(since, until);
  const prevFacts = inWin(prevStart, prevEnd);
  const a = summarize(cur);
  const b = summarize(prevFacts);
  // A PR belongs to the profile of its first implementer run (by start); its merge and cycle time are credited there too.
  const owner = new Map();
  for (const r of runs.filter((x) => x.role === "implementer")) {
    const k = r.ref?.issue ?? r.ref?.pr;
    const t = ms(r.times?.started ?? r.times?.admitted);
    const row = owner.get(k) ?? owner.set(k, { profile: r.profile ?? "(none)", first: t, revise: 0 }).get(k);
    if (t < row.first) Object.assign(row, { profile: r.profile ?? "(none)", first: t });
    if (r.phase === "revise") row.revise++;
  }
  const agents = new Map();
  const row = (p) => agents.get(p) ?? agents.set(p, { agent: p, prs: new Set(), merged: 0, reviseRounds: 0, cycles: [], costUsd: null, tokens: null, unpriced: null }).get(p);
  for (const [k, o] of owner) if (o.first >= since && o.first < until) row(o.profile).prs.add(k);
  for (const f of cur) {
    const r = row(f.profile);
    r.prs.add(f.key);
    r.merged++;
    if (f.cycleMs != null) r.cycles.push(f.cycleMs);
  }
  // Transcript runs are credited to the profile that owns their issue, or their PR when no issue names an owner. A run
  // with no owner is left out, so the agent rows can add up to less than the total. A row with no run keeps null.
  const byPr = new Map();
  for (const r of runs) if (r.role === "implementer" && r.ref?.pr != null) byPr.set(r.ref.pr, owner.get(r.ref.issue ?? r.ref.pr));
  for (const t of transcripts) {
    const o = (t.issue != null ? owner.get(t.issue) : null) ?? (t.pr != null ? byPr.get(t.pr) ?? owner.get(t.pr) : null);
    if (!o) continue;
    const r = row(o.profile);
    r.costUsd = (r.costUsd ?? 0) + (t.costUsd || 0);
    r.tokens = (r.tokens ?? 0) + Object.values(t.tokens ?? {}).reduce((n, x) => n + (x || 0), 0);
    r.unpriced = Boolean(r.unpriced) || (t.unpriced?.length ?? 0) > 0;
  }
  return {
    window: { since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    previous: { since: new Date(prevStart).toISOString(), until: new Date(prevEnd).toISOString(), ...b },
    ...a,
    change: { merged: delta(a.merged, b.merged), cycleMedianMs: delta(a.cycleMedianMs, b.cycleMedianMs), firstPassRate: delta(a.firstPassRate, b.firstPassRate), findingsPerPr: delta(a.findingsPerPr, b.findingsPerPr) },
    series: series(cur, since, until),
    ...(timeZone ? { days: zoneDays(cur, since, until, timeZone) } : {}),
    byAgent: [...agents.values()].map(({ prs, cycles, ...r }) => ({ ...r, prs: prs.size, reviseRounds: [...prs].reduce((n, k) => n + (owner.get(k)?.revise ?? 0), 0), medianMs: median(cycles) })).sort((x, y) => y.merged - x.merged || x.agent.localeCompare(y.agent)),
  };
}

const dur = (v) => (v == null ? "-" : v < 36e5 ? `${Math.round(v / 6e4)}m` : `${(v / 36e5).toFixed(1)}h`);
const pct = (v) => (v == null ? "-" : `${Math.round(v * 100)}%`);
const sign = (v, f = String) => (v == null ? "-" : `${v > 0 ? "+" : ""}${f(v)}`);

export function formatDelivery(d) {
  const rows = [
    ["Merged PRs", d.merged, d.previous.merged, sign(d.change.merged)],
    ["Median cycle time", dur(d.cycleMedianMs), dur(d.previous.cycleMedianMs), sign(d.change.cycleMedianMs, dur)],
    ["First-pass verifier rate", pct(d.firstPassRate), pct(d.previous.firstPassRate), sign(d.change.firstPassRate, pct)],
    ["Reviewer findings / PR", d.findingsPerPr ?? "-", d.previous.findingsPerPr ?? "-", sign(d.change.findingsPerPr)],
  ];
  const out = ["", "Delivery (window vs the window before it)", ...rows.map(([k, a, b, c]) => `  ${String(k).padEnd(26)} ${String(a).padStart(8)} ${String(b).padStart(8)} ${String(c).padStart(8)}`)];
  // A profile with transcript cost but no PR started in the window has a row for the board, but nothing to say here.
  const agents = d.byAgent.filter((r) => r.prs > 0);
  if (agents.length) out.push("", "  By agent", ...agents.map((r) => `  ${r.agent.padEnd(16)} ${r.prs} PRs · ${r.merged} merged · ${r.reviseRounds} revise rounds · median ${dur(r.medianMs)}`));
  return out.join("\n");
}

// The CLI gets runs and `readMerged(sinceIso)` from the read-only delivery source in engine/state/files.mjs.
// The previous window is read too, so events start at its start. Null without a bounded window (--since all).
// A caller may pass an explicit previous window whose length can differ (the calendar day before yesterday).
export function deliveryFrom(runs, readMerged, since, until = Date.now(), { transcripts = [], previous = null, timeZone } = {}) {
  if (!since) return null;
  const prev = previous ?? { since: since - (until - since), until: since };
  return deliveryStats(runs, readMerged(new Date(prev.since).toISOString()), { since, until, previous: prev, timeZone }, transcripts);
}
