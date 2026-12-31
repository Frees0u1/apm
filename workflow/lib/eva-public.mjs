// The public form of the Eva count datasets (`apm-flow eva --json`). It builds the output field by field from an allowlist:
// counts, rates, numerators, denominators, medians and p90 in ms, names from fixed lists, and issue and PR numbers.
// It never copies an object and removes fields from the copy, so a field that a collector adds later stays out until
// this file names it. A free text field (file path, symbol, run ID, head, command) has no place in the output.
export const PUBLIC_VERSION = 1;
export const PUBLIC_KIND = "eva.counts";
export const MAX_ISSUES_PER_CLASS = 5;

export const FAILURE_CLASSES = [
  "regression", "rework", "verify-fail", "review-findings", "report-missing", "verify-failed", "review-failed",
  "human-intervention", "intervention-unknown-actor", "unrecovered-failure", "unknown-failure-outcome", "repeated-failure",
  "open-decision-wait", "stall-delay", "ci-unresolved", "ci-repeated", "ci-rerun",
];
export const TIERS = ["quality", "intervention", "delay"];
export const CAUSES = ["attributed", "unknown"];
export const REVIEW_CLASSES = ["review-findings", "review-clean", "review-failed", "verify-pass", "verify-fail", "verify-needs-user", "verify-failed", "report-missing"];
export const CI_OUTCOMES = ["subsequent-success", "unresolved"];
export const DIMENSIONS = ["origin", "size", "domain"];
// A group value or a measure name is a label that the repository sets (a size or area label, a role). It passes only as
// one short word of letters, digits and `_ . : -`: a path, a command or a sentence has a slash or a space.
const NAME = /^[A-Za-z][\w.:-]{0,39}$/;
const SAFE_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const issueNo = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const iso = (v) => (typeof v === "string" && SAFE_ISO.test(v) ? v : null);
const known = (list) => (v) => (typeof v === "string" && list.includes(v) ? v : null);
const name = (v) => (typeof v === "string" && NAME.test(v) ? v : null);

// { key: number } for the keys of `keys`, taken from `obj`.
const nums = (obj, keys) => Object.fromEntries(keys.map((k) => [k, num(obj?.[k])]));
const rateOf = (r) => ({ count: num(r?.count), denominator: num(r?.denominator), rate: num(r?.rate) });
const statOf = (s) => ({ count: num(s?.count), median: num(s?.median), p90: num(s?.p90) });

// A target `issues/<n>` or `prs/<n>` (or a number) becomes the number only.
export function targetNumber(v) {
  if (issueNo(v)) return v;
  const m = typeof v === "string" ? /^(?:issues|prs)\/(\d{1,9})$/.exec(v) : null;
  return m ? issueNo(Number(m[1])) : null;
}

function reviewOutcomes(r) {
  const c = r?.counts;
  return {
    ...nums(c, ["runs", "samples", "excluded", "unclassifiable", "noRevision", "duplicates", "outsideWindow"]),
    byClass: Object.fromEntries(REVIEW_CLASSES.map((k) => [k, num(c?.byClass?.[k])])),
  };
}

function ciRecovery(r) {
  const s = r?.summary;
  return {
    ...nums(s, ["affectedIssues", "affectedPrs", "chains", "repairs", "repeatedChains"]),
    outcomes: Object.fromEntries(CI_OUTCOMES.map((k) => [k, num(s?.outcomes?.[k])])),
    events: nums(s?.events, ["initial-failure", "rerun"]),
    attempts: nums(s?.attempts, ["total", "max", "median"]),
    elapsedMs: statOf(s?.elapsedMs),
    ambiguous: num(r?.coverage?.ambiguous),
  };
}

const OUTCOME_KEYS = ["firstPass", "rework", "blocked", "abandoned", "open", "unknown"];
const REGRESSION_KEYS = ["merges", "mature", "immature", "confirmed", "clean", "missing", "revertOnly"];
const RATE_KEYS = ["firstPass", "rework", "blocked", "abandoned", "regression"];
const tally = (t) => ({
  cohort: num(t?.cohort),
  outcomes: nums(t?.outcomes, OUTCOME_KEYS),
  regressions: nums(t?.regressions, REGRESSION_KEYS),
  rates: nums(t?.rates, RATE_KEYS),
  denominators: nums(t?.denominators, RATE_KEYS),
});

function quality(q) {
  const groups = {};
  let omitted = 0;
  for (const d of DIMENSIONS) {
    groups[d] = {};
    for (const [value, t] of Object.entries(q?.groups?.[d]?.values ?? {})) {
      if (name(value)) groups[d][value] = tally(t);
      else omitted++;
    }
  }
  return { ...tally(q), groups, omittedGroups: omitted };
}

// The outcome buckets of one decision class (a decision card or a permission ask).
const DECISION_BUCKETS = ["total", "person", "automatic", "dismissed", "open", "unknownActor", "unattributed"];

function intervention(iv) {
  const d = iv?.decisions;
  const rec = iv?.recovery;
  return {
    admittedIssues: num(d?.admittedIssues),
    personRequired: { ...nums(d?.personRequired, ["count", "denominator", "perAdmittedIssue", "outsideAdmitted"]) },
    decisionCards: nums(d?.decisionCards, DECISION_BUCKETS),
    permissionAsks: nums(d?.permissionAsks, DECISION_BUCKETS),
    recovery: {
      ...nums(rec, ["failures", "mature", "immature", "unknown", "closedWithoutRecovery"]),
      attempts: rateOf(rec?.attempts),
      manualAttempts: rateOf(rec?.manualAttempts),
      recovered: rateOf(rec?.recovered),
      unrecovered: rateOf(rec?.unrecovered),
      durationMs: statOf(rec?.durationMs),
      repeatedFailures: { ...rateOf(rec?.repeatedFailures), immature: num(rec?.repeatedFailures?.immature) },
    },
  };
}

function failures(f) {
  const candidates = [];
  for (const c of Array.isArray(f?.candidates) ? f.candidates : []) {
    const cls = known(FAILURE_CLASSES)(c?.class);
    const tier = known(TIERS)(c?.tier);
    const cause = known(CAUSES)(c?.cause);
    if (!cls || !tier || !cause) continue;
    const issues = (Array.isArray(c.issues) ? c.issues : []).map(issueNo).filter((n) => n != null).slice(0, MAX_ISSUES_PER_CLASS);
    candidates.push({ class: cls, tier, cause, affected: num(c.affected), exposed: num(c.exposed), rate: rateOf(c.rate), recurring: c.recurring === true, issues });
  }
  return { affectedIssues: num(f?.affectedIssues), candidates };
}

const side = (s) => ({ numerator: num(s?.numerator), denominator: num(s?.denominator), value: num(s?.value) });
const rows = (list) =>
  (Array.isArray(list) ? list : []).flatMap((r) => {
    const measure = name(r?.measure);
    return measure ? [{ measure, previous: side(r.previous), current: side(r.current), change: num(r.change) }] : [];
  });

function comparison(c) {
  const groups = {};
  for (const d of DIMENSIONS) {
    groups[d] = {};
    for (const [value, list] of Object.entries(c?.quality?.groups?.[d] ?? {})) if (name(value)) groups[d][value] = rows(list);
  }
  return {
    quality: { rows: rows(c?.quality?.rows), groups },
    intervention: rows(c?.intervention),
    ciRecovery: rows(c?.ciRecovery),
    failures: rows(c?.failures),
  };
}

const windowOf = (w) => ({ since: iso(w?.since), until: iso(w?.until) });

// One side of the coverage: records read and records cut for runs, events and decisions. It takes only these numbers from
// `parts`, so another object passes nothing else. A missing side is null.
const coverageSide = (parts) => {
  if (!isObject(parts)) return null;
  const part = (k) => ({ read: count(parts[k]?.read), cut: count(parts[k]?.cut) });
  const out = { runs: part("runs"), events: part("events"), decisions: part("decisions") };
  return { ...out, recordsCut: Object.values(out).reduce((a, p) => a + (p.cut ?? 0), 0) };
};

// Records read and records cut for one snapshot.
export function coverageOf(snapshot) {
  const cov = snapshot?.coverage ?? {};
  const part = (k) => ({ read: cov[k]?.records, cut: cov[k]?.truncated });
  return coverageSide({ runs: part("runs"), events: part("events"), decisions: part("decisions") });
}

// current: the map of collector results of the current window by id. comparison: the result of compareWindows.
export function publicReport({ complete, reason = null, current, windows, coverage, comparison: cmp }) {
  const r = isObject(current) ? current : {};
  return {
    v: PUBLIC_VERSION,
    kind: PUBLIC_KIND,
    complete: complete === true,
    ...(reason ? { reason: typeof reason === "string" && /^[a-z][\w:-]{0,40}$/i.test(reason) ? reason : "incomplete" } : {}),
    windows: { current: windowOf(windows?.current), previous: windowOf(windows?.previous) },
    coverage: { current: coverageSide(coverage?.current), previous: coverageSide(coverage?.previous) },
    ...(complete
      ? {
          reviewOutcomes: reviewOutcomes(r["review-outcomes"]),
          ciRecovery: ciRecovery(r["ci-recovery"]),
          quality: quality(r.quality),
          intervention: intervention(r.intervention),
          failures: failures(r.failures),
          comparison: comparison(cmp),
        }
      : {}),
  };
}
