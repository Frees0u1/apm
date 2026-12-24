// Eva window comparison: a pure function that sets the measures of one window beside the same measures of the previous window
// of equal length (workflow/spec/report.md, "Offline report"). It reads two maps of collector results, makes no I/O and reads no
// clock, so the same inputs give the same output.
//
// Every measure is one row: { measure, previous, current, change }. A side is { numerator, denominator, value }. A side that is
// missing is all null. `change` is current minus previous. It is null ("unknown") and never 0 when either side has a null
// value or a denominator that is 0, null or missing. A plain count has no denominator (`denominator: null` with
// `counted: true`): its change is the difference of the two counts.

const COMPARE_VERSION = 1;

const EMPTY = Object.freeze({ numerator: null, denominator: null, value: null });
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const round = (v) => Number(v.toFixed(3));

// A measure with a denominator. `value` is the rate the collector reported, or the ratio when it reported none.
const rated = (numerator, denominator, value) => {
  if (!isNum(numerator) && !isNum(denominator) && !isNum(value)) return EMPTY;
  return { numerator: isNum(numerator) ? numerator : null, denominator: isNum(denominator) ? denominator : null, value: isNum(value) ? value : null };
};
// A plain count: the value is the count itself.
const counted = (n) => (isNum(n) ? { numerator: n, denominator: null, value: n, counted: true } : EMPTY);

const side = (s) => {
  const { counted: _c, ...rest } = s;
  return rest;
};

export function row(measure, previous, current) {
  const plain = previous.counted === true || current.counted === true;
  const known = (s) => (plain ? isNum(s.value) : isNum(s.value) && isNum(s.denominator) && s.denominator > 0);
  const change = known(previous) && known(current) ? round(current.value - previous.value) : null;
  return { measure, previous: side(previous), current: side(current), change };
}

const ratio = (a, b) => (isNum(a) && isNum(b) && b > 0 ? round(a / b) : null);

// Rows over the union of the keys of two objects, in sorted order.
const keys = (a, b) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();

const QUALITY_RATES = { firstPass: (r) => r.outcomes?.firstPass, rework: (r) => r.outcomes?.rework, blocked: (r) => r.outcomes?.blocked, abandoned: (r) => r.outcomes?.abandoned, regression: (r) => r.regressions?.confirmed };
const DIMENSIONS = ["origin", "size", "domain"];
const ZERO_TALLY = {
  cohort: 0,
  outcomes: { firstPass: 0, rework: 0, blocked: 0, abandoned: 0 },
  regressions: { confirmed: 0 },
  rates: { firstPass: null, rework: null, blocked: null, abandoned: null, regression: null },
  denominators: { firstPass: 0, rework: 0, blocked: 0, abandoned: 0, regression: 0 },
};

function qualitySide(q, rate) {
  if (!q) return EMPTY;
  return rated(QUALITY_RATES[rate](q), q.denominators?.[rate], q.rates?.[rate]);
}

function qualityRows(prev, cur) {
  const rates = (p, c, prefix = "") => [
    ...Object.keys(QUALITY_RATES).map((k) => row(`${prefix}${k}`, qualitySide(p, k), qualitySide(c, k))),
  ];
  const cohort = (p, c, prefix = "") => row(`${prefix}cohort`, counted(p?.cohort), counted(c?.cohort));
  const groups = {};
  for (const d of DIMENSIONS) {
    groups[d] = {};
    for (const v of keys(prev?.groups?.[d]?.values, cur?.groups?.[d]?.values)) {
      // A label that a measured window does not have is a known empty tally there, not a missing result.
      const p = prev?.groups?.[d]?.values?.[v] ?? (prev ? ZERO_TALLY : undefined);
      const c = cur?.groups?.[d]?.values?.[v] ?? (cur ? ZERO_TALLY : undefined);
      groups[d][v] = [cohort(p, c), ...rates(p, c)];
    }
  }
  return { rows: [cohort(prev, cur), ...rates(prev, cur)], groups };
}

const rateSide = (r) => (r ? rated(r.count, r.denominator, r.rate) : EMPTY);

function interventionRows(prev, cur) {
  const pd = prev?.decisions?.personRequired;
  const cd = cur?.decisions?.personRequired;
  const rows = [
    row("personRequired", pd ? rated(pd.count, pd.denominator, pd.perAdmittedIssue) : EMPTY, cd ? rated(cd.count, cd.denominator, cd.perAdmittedIssue) : EMPTY),
    row("admittedIssues", counted(prev?.decisions?.admittedIssues), counted(cur?.decisions?.admittedIssues)),
    row("failures", counted(prev?.recovery?.failures), counted(cur?.recovery?.failures)),
  ];
  for (const k of ["attempts", "recovered", "unrecovered", "repeatedFailures"]) rows.push(row(k, rateSide(prev?.recovery?.[k]), rateSide(cur?.recovery?.[k])));
  return rows;
}

function ciRows(prev, cur) {
  const ps = prev?.summary;
  const cs = cur?.summary;
  const of = (s, count) => (s ? rated(count, s.chains, ratio(count, s.chains)) : EMPTY);
  const rows = [row("chains", counted(ps?.chains), counted(cs?.chains))];
  for (const k of keys(ps?.outcomes, cs?.outcomes)) rows.push(row(`outcome:${k}`, of(ps, ps?.outcomes?.[k]), of(cs, cs?.outcomes?.[k])));
  rows.push(row("repairs", of(ps, ps?.repairs), of(cs, cs?.repairs)));
  // The elapsed time is a statistic over the chains that have a time: its denominator is the count of those chains.
  const elapsed = (s, k) => (s?.elapsedMs ? rated(null, s.elapsedMs.count, s.elapsedMs[k]) : EMPTY);
  for (const k of ["median", "p90"]) rows.push(row(`elapsedMs.${k}`, elapsed(ps, k), elapsed(cs, k)));
  return rows;
}

function failureRows(prev, cur) {
  const rows = [row("affectedIssues", counted(prev?.affectedIssues), counted(cur?.affectedIssues)), row("candidates", counted(prev?.candidates?.length), counted(cur?.candidates?.length))];
  const by = (r) => new Map((r?.candidates ?? []).map((c) => [c.class, c]));
  const p = by(prev);
  const c = by(cur);
  const sideOf = (x) => (x ? rated(x.affected, x.rate?.denominator, x.rate?.rate) : EMPTY);
  for (const k of [...new Set([...p.keys(), ...c.keys()])].sort()) rows.push(row(`class:${k}`, sideOf(p.get(k)), sideOf(c.get(k))));
  return rows;
}

// Permission rows. A slice is the map of measure nodes for all records or for one dimension value. A slice of a window with
// no permissions result is null, and every side of it is empty. A measure node that a measured window lacks (a label that
// the measure did not see) is an empty node: its counts are 0 and its rates have no denominator, so each change is unknown.
const PERMISSION_MEASURES = ["volume", "outcomes", "asks", "denials", "compliance", "grants"];
const nodeOf = (slice, m) => (slice ? slice[m] ?? {} : null);
const permCount = (node, n) => (node ? counted(n ?? 0) : EMPTY);
const permRate = (node, n, d, v) => (node ? rated(n ?? 0, d, isNum(v) ? round(v) : v) : EMPTY);

function permissionSliceRows(p, c, labels) {
  const rows = [];
  const add = (measure, side) => rows.push(row(measure, side(p), side(c)));
  const vol = (s) => nodeOf(s, "volume");
  add("volume.decisions", (s) => permCount(vol(s), vol(s)?.decisions));
  add("volume.perRun", (s) => permRate(vol(s), vol(s)?.numerator, vol(s)?.denominator, vol(s)?.perRun));
  const out = (s) => nodeOf(s, "outcomes");
  for (const k of labels.outcomes) add(`outcome:${k}`, (s) => permRate(out(s), out(s)?.numerator?.[k], out(s)?.denominator, out(s)?.rates?.[k]));
  const asks = (s) => nodeOf(s, "asks");
  add("asks", (s) => permCount(asks(s), asks(s)?.denominator));
  for (const k of labels.asks) add(`asks.settled:${k}`, (s) => permRate(asks(s), asks(s)?.numerator?.[k], asks(s)?.denominator, asks(s)?.rates?.[k]));
  // A wait statistic is over the asks that have a wait: its denominator is the count of those asks.
  for (const k of ["median", "p90"]) add(`asks.waitMs.${k}`, (s) => (asks(s) ? rated(null, asks(s).waitMs?.count ?? 0, asks(s).waitMs?.[k]) : EMPTY));
  const share = (s) => asks(s)?.waitingShare;
  add("asks.waitingShare", (s) => permRate(asks(s), share(s)?.numerator, share(s)?.denominator, share(s)?.rate));
  const den = (s) => nodeOf(s, "denials");
  for (const k of labels.denials) add(`denial:${k}`, (s) => permRate(den(s), den(s)?.numerator?.[k], den(s)?.denominator, den(s)?.rates?.[k]));
  const comp = (s) => nodeOf(s, "compliance");
  add("compliance.repeatRate", (s) => permRate(comp(s), comp(s)?.numerator, comp(s)?.denominator, comp(s)?.rate));
  const gr = (s) => nodeOf(s, "grants");
  add("grants", (s) => permRate(gr(s), gr(s)?.numerator?.grants, gr(s)?.denominator?.answers, gr(s)?.rates?.grants));
  add("ruleGaps", (s) => permCount(gr(s), gr(s)?.denominator?.ruleGaps));
  const answered = (n) => (n ? (n.allow ?? 0) + (n.ignore ?? 0) : 0);
  add("ruleGaps.answered", (s) => permRate(gr(s), answered(gr(s)?.numerator), gr(s)?.denominator?.ruleGaps, gr(s)?.rates?.ruleGapsAnswered));
  return rows;
}

const classLabels = (po, co, m) => keys(po?.[m]?.numerator, co?.[m]?.numerator);
const perAdmittedSide = (o) => {
  const x = o?.volume?.perAdmittedIssue;
  return o ? permRate(o, x?.numerator, x?.denominator, x?.rate) : EMPTY;
};
// The values of one dimension that any measure of either window reports, sorted.
const dimValues = (slices, dim) => [...new Set(slices.flatMap((o) => PERMISSION_MEASURES.flatMap((m) => Object.keys(o?.[m]?.by?.[dim] ?? {}))))].sort();
// The measure nodes of one dimension value; null for a window with no result.
const valueSlice = (o, dim, v) => (o ? Object.fromEntries(PERMISSION_MEASURES.map((m) => [m, o[m]?.by?.[dim]?.[v]]).filter(([, n]) => n)) : null);

function permissionRows(prev, cur) {
  const po = prev ? prev.measures ?? {} : null;
  const co = cur ? cur.measures ?? {} : null;
  // The class labels come from the overall nodes, so every group has the same rows.
  const labels = { outcomes: classLabels(po, co, "outcomes"), asks: classLabels(po, co, "asks"), denials: classLabels(po, co, "denials") };
  const rows = [...permissionSliceRows(po, co, labels), row("volume.perAdmittedIssue", perAdmittedSide(po), perAdmittedSide(co))];
  const groups = {};
  for (const dim of new Set([...(prev?.dimensions ?? []), ...(cur?.dimensions ?? [])])) {
    groups[dim] = {};
    for (const v of dimValues([po, co], dim)) groups[dim][v] = permissionSliceRows(valueSlice(po, dim, v), valueSlice(co, dim, v), labels);
  }
  return { rows, groups };
}

const personCoverage = (iv) => (iv ? { outsideAdmitted: iv.decisions?.personRequired?.outsideAdmitted ?? null, unattributed: iv.decisions?.totals?.unattributed ?? null } : null);

// The coverage and exclusions of one window, as each collector reports them.
function windowCoverage(r) {
  return {
    quality: r.quality ? { coverage: r.quality.coverage ?? null, exclusions: r.quality.exclusions ?? null } : null,
    intervention: personCoverage(r.intervention),
    ciRecovery: r["ci-recovery"] ? { ambiguous: r["ci-recovery"].coverage?.ambiguous ?? null } : null,
    failures: r.failures ? { unknownCause: r.failures.coverage?.unknownCause ?? null } : null,
    permissions: r.permissions
      ? { counts: r.permissions.counts ?? null, coverage: r.permissions.measures?.volume?.coverage ?? null, exclusions: r.permissions.measures?.volume?.exclusions ?? null }
      : null,
  };
}

// `current` and `previous` are maps `{ quality, intervention, "ci-recovery", failures, permissions }` of collector results.
export function compareWindows(current, previous) {
  const q = qualityRows(previous.quality, current.quality);
  const p = permissionRows(previous.permissions, current.permissions);
  return {
    v: COMPARE_VERSION,
    quality: { rows: q.rows, groups: q.groups },
    intervention: interventionRows(previous.intervention, current.intervention),
    ciRecovery: ciRows(previous["ci-recovery"], current["ci-recovery"]),
    failures: failureRows(previous.failures, current.failures),
    permissions: { rows: p.rows, groups: p.groups },
    coverage: { previous: windowCoverage(previous), current: windowCoverage(current) },
  };
}
