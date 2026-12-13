// Delivery numbers for `apm-flow stats --json` (`delivery`): merged PRs, median cycle time, first-pass verifier rate and
// reviewer findings per PR, for a window and the window before it. Pure: it takes the engine's run records and `merged`
// events, reads no file and no GitHub. Definitions: workflow/spec/report.md, "Delivery metrics".

const DAY = 864e5;
const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);
const ratio = (a, b) => (b ? Number((a / b).toFixed(3)) : null);
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

// The PR's runs: matched by ref.pr, or by ref.issue for a run that has no PR yet (as askStats does).
const runsOf = (runs, e) => runs.filter((r) => (e.pr != null && r.ref?.pr === e.pr) || (e.issue && r.ref?.issue === e.issue && r.ref?.pr == null));

// One merged PR as numbers. cycleMs is null when no implementer run has a start time (it is left out of the median).
function prFacts(runs, e) {
  const mine = runsOf(runs, e);
  const impl = mine.filter((r) => r.role === "implementer");
  const at = ms(e.at);
  const starts = impl.map((r) => ms(r.times?.started ?? r.times?.admitted)).filter(Number.isFinite);
  const cycleMs = starts.length && Number.isFinite(at) ? Math.max(0, at - Math.min(...starts)) : null;
  const firstPass = !mine.some((r) => r.role === "verifier" && r.result?.status === "fail");
  const findings = mine.filter((r) => r.role === "reviewer").reduce((n, r) => n + (r.result?.findings?.length || 0), 0);
  const profile = impl.at(-1)?.profile ?? "(none)";
  return { at, day: dayOf(at), cycleMs, firstPass, findings, profile, revise: impl.filter((r) => r.phase === "revise").length };
}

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

const delta = (a, b) => (a == null || b == null ? null : Number((a - b).toFixed(3)));

// since, until: epoch ms. The window is [since, until); the previous one is [since - (until - since), since), so an event
// on a boundary lands in exactly one window.
export function deliveryStats(runs, mergedEvents, { since, until }) {
  const len = until - since;
  const prevSince = since - len;
  const all = mergedEvents.map((e) => ({ e, f: prFacts(runs, e) })).filter(({ f }) => Number.isFinite(f.at));
  const inWin = (lo, hi) => all.filter(({ f }) => f.at >= lo && f.at < hi).map(({ f }) => f);
  const cur = inWin(since, until);
  const prev = inWin(prevSince, since);
  const a = summarize(cur);
  const b = summarize(prev);
  const agents = new Map();
  for (const r of runs.filter((x) => x.role === "implementer")) {
    const t = ms(r.times?.started ?? r.times?.admitted);
    if (!(t >= since && t < until)) continue;
    const row = agents.get(r.profile ?? "(none)") ?? agents.set(r.profile ?? "(none)", { agent: r.profile ?? "(none)", prs: new Set(), merged: 0, reviseRounds: 0, cycles: [] }).get(r.profile ?? "(none)");
    row.prs.add(r.ref?.pr ?? `issue-${r.ref?.issue}`);
    if (r.phase === "revise") row.reviseRounds++;
  }
  for (const f of cur) {
    const row = agents.get(f.profile) ?? agents.set(f.profile, { agent: f.profile, prs: new Set(), merged: 0, reviseRounds: 0, cycles: [] }).get(f.profile);
    row.merged++;
    if (f.cycleMs != null) row.cycles.push(f.cycleMs);
  }
  return {
    window: { since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    previous: { since: new Date(prevSince).toISOString(), until: new Date(since).toISOString(), ...b },
    ...a,
    change: { merged: delta(a.merged, b.merged), cycleMedianMs: delta(a.cycleMedianMs, b.cycleMedianMs), firstPassRate: delta(a.firstPassRate, b.firstPassRate), findingsPerPr: delta(a.findingsPerPr, b.findingsPerPr) },
    series: series(cur, since, until),
    byAgent: [...agents.values()].map(({ prs, cycles, ...r }) => ({ ...r, prs: prs.size, medianMs: median(cycles) })).sort((x, y) => y.merged - x.merged || x.agent.localeCompare(y.agent)),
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
  if (d.byAgent.length) out.push("", "  By agent", ...d.byAgent.map((r) => `  ${r.agent.padEnd(16)} ${r.prs} PRs · ${r.merged} merged · ${r.reviseRounds} revise rounds · median ${dur(r.medianMs)}`));
  return out.join("\n");
}

// The CLI's read: `runs` are the registry's records, `readMerged(sinceIso)` the event log's `merged` events from there on.
// The previous window is read too, so events start at `since - length`. Null without a bounded window (--since all).
export function deliveryFrom(runs, readMerged, since, until = Date.now()) {
  return since ? deliveryStats(runs, readMerged(new Date(since - (until - since)).toISOString()), { since, until }) : null;
}
