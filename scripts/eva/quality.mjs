// Eva delivery quality: an offline measure of what happened to the work of a fixed cohort, from one delivery snapshot and an
// explicit local file of regression evidence (workflow/spec/report.md, "Delivery quality").
// It makes no network or GitHub call, imports no engine code and runs outside the engine tick. Only `writeBaseline` writes a file,
// and only under the Eva store. Missing evidence is never read as success.
import fs from "node:fs";
import path from "node:path";
import { isFirstPass, prFacts } from "../../workflow/lib/delivery-stats.mjs";
import { atomicWrite } from "./fsutil.mjs";
import { ID, parseInstant } from "./snapshot.mjs";

export const QUALITY_VERSION = 1;
export const QUALITY_KIND = "eva.quality";
export const EVIDENCE_VERSION = 1;
export const BASELINE_FILE = "quality-baseline.json";
export const DEFAULT_MATURITY_DAYS = 7;
export const COLLECTOR_ID = "quality";

const DAY = 864e5;
const DIMENSIONS = ["origin", "size", "domain"];
const KINDS = ["eva.regression", "eva.revert"];
const EVIDENCE_KEYS = new Set(["v", "kind", "pr", "evidence", "at", "coveredUntil"]);
const MAX_LINE = 1000;
const LIVE = new Set(["queued", "starting", "running", "waiting", "ended", "reported", "published"]);
const GONE = new Set(["failed", "cancelled", "lost", "no_report"]);

const ratio = (a, b) => (b ? Number((a / b).toFixed(3)) : null);
const iso = (ms) => new Date(ms).toISOString();
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const isObject = (v) => v && typeof v === "object" && !Array.isArray(v);
const byRun = (x, y) => (x.run < y.run ? -1 : x.run > y.run ? 1 : 0);
const admittedMs = (r) => Date.parse(r.times?.admitted);

// Parses JSONL regression evidence. A record is `{ v: 1, kind, pr, evidence, at, coveredUntil? }` and nothing else: a key that
// is not listed makes the line invalid, so free text cannot get in. A repeated (kind, pr, evidence) is counted once.
// `coveredUntil` says the file is complete up to that instant; the latest one in the file counts.
export function parseRegressionEvidence(text) {
  const coverage = { lines: 0, records: 0, invalid: 0, duplicate: 0 };
  const records = [];
  const seen = new Set();
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    coverage.lines++;
    let rec;
    try {
      rec = line.length <= MAX_LINE ? JSON.parse(line) : null;
    } catch {
      rec = null;
    }
    const at = isObject(rec) && typeof rec.at === "string" ? parseInstant(rec.at) : null;
    const until = isObject(rec) && rec.coveredUntil != null ? (typeof rec.coveredUntil === "string" ? parseInstant(rec.coveredUntil) : null) : undefined;
    const ok =
      isObject(rec) &&
      Object.keys(rec).every((k) => EVIDENCE_KEYS.has(k)) &&
      rec.v === EVIDENCE_VERSION &&
      KINDS.includes(rec.kind) &&
      posInt(rec.pr) &&
      typeof rec.evidence === "string" &&
      ID.test(rec.evidence) &&
      at != null &&
      until !== null;
    if (!ok) {
      coverage.invalid++;
      continue;
    }
    const key = `${rec.kind}\0${rec.pr}\0${rec.evidence}`;
    if (seen.has(key)) {
      coverage.duplicate++;
      continue;
    }
    seen.add(key);
    records.push({ kind: rec.kind, pr: rec.pr, evidence: rec.evidence, at: iso(at), ...(until === undefined ? {} : { coveredUntil: iso(until) }) });
    coverage.records++;
  }
  return { records, coverage };
}

const labelOf = (cov, dim, v) => {
  if (v == null || v === "unknown") {
    cov[dim].unknown++;
    return "unknown";
  }
  if (typeof v === "string" && ID.test(v)) {
    cov[dim].labeled++;
    return v;
  }
  cov[dim].invalid++;
  return "unknown";
};

// The outcome of one issue that has no merge, from its newest run. Nothing here infers success.
function unmergedOutcome(runs) {
  const last = [...runs].sort((x, y) => admittedMs(x) - admittedMs(y) || byRun(x, y)).at(-1);
  if (last.state === "suspended" || last.result?.status === "needs-user") return "blocked";
  // A live run keeps the issue open, even when a newer run of another role ended badly. A run that reported `failed` is not live.
  if (runs.some((r) => LIVE.has(r.state) && r.result?.status !== "failed")) return "open";
  if (GONE.has(last.state) || last.result?.status === "failed") return "abandoned";
  if (LIVE.has(last.state) || last.state === "recorded") return "open";
  return "unknown";
}

const OUTCOMES = ["firstPass", "rework", "blocked", "abandoned", "open", "unknown"];
const newOutcomes = () => Object.fromEntries(OUTCOMES.map((k) => [k, 0]));
const newRegressions = () => ({ merges: 0, mature: 0, immature: 0, confirmed: 0, clean: 0, missing: 0, revertOnly: 0 });

function tally(entries) {
  const outcomes = newOutcomes();
  const regressions = newRegressions();
  let merged = 0;
  for (const e of entries) {
    outcomes[e.outcome]++;
    if (e.outcome === "firstPass" || e.outcome === "rework") merged++;
    for (const m of e.merges) {
      regressions.merges++;
      regressions[m.status]++;
      if (m.status !== "immature") regressions.mature++;
      if (m.revertOnly) regressions.revertOnly++;
    }
  }
  const evaluated = regressions.confirmed + regressions.clean;
  return {
    cohort: entries.length,
    outcomes,
    regressions,
    rates: {
      firstPass: ratio(outcomes.firstPass, merged),
      rework: ratio(outcomes.rework, merged),
      blocked: ratio(outcomes.blocked, entries.length),
      abandoned: ratio(outcomes.abandoned, entries.length),
      regression: ratio(regressions.confirmed, evaluated),
    },
    denominators: { firstPass: merged, rework: merged, blocked: entries.length, abandoned: entries.length, regression: evaluated },
  };
}

// snapshot: a delivery snapshot (scripts/eva/snapshot.mjs). evidence: the result of `parseRegressionEvidence`, or null when no
// file was given. labels: an optional `{ <issue>: { origin, size, domain } }` map.
export function measureQuality({ snapshot, evidence = null, labels = null, maturityDays = DEFAULT_MATURITY_DAYS } = {}) {
  if (!snapshot || snapshot.kind !== "eva.snapshot") throw new Error("a snapshot is required");
  if (!Number.isSafeInteger(maturityDays) || maturityDays < 1) throw new Error("maturityDays must be a positive integer");
  const since = Date.parse(snapshot.window.since);
  const until = Date.parse(snapshot.window.until);
  const cutoff = Date.parse(snapshot.cutoff);
  const span = maturityDays * DAY;
  const runs = snapshot.runs ?? [];
  const merged = snapshot.merged ?? [];

  const prIssue = new Map(merged.filter((e) => e.issue != null).map((e) => [e.pr, e.issue]));
  const issueOf = (r) => r.ref?.issue ?? (r.ref?.pr != null ? prIssue.get(r.ref.pr) : undefined) ?? null;
  const byIssue = new Map();
  for (const r of runs) {
    const n = issueOf(r);
    if (n != null) byIssue.set(n, [...(byIssue.get(n) ?? []), r]);
  }

  // The cohort: the issues whose first visible implementer run was admitted in [since, until). The snapshot reads one window of
  // runs before `since`. An issue whose first visible implementer run is not an `implement` run probably began before that
  // reach, so it is left out and counted.
  const exclusions = { lookbackEdge: 0, mergedWithoutIssue: 0, mergedOutsideCohort: 0 };
  const cohort = [];
  for (const [issue, rs] of byIssue) {
    const first = rs.filter((r) => r.role === "implementer").sort((x, y) => admittedMs(x) - admittedMs(y) || byRun(x, y))[0];
    if (!first || admittedMs(first) < since || admittedMs(first) >= until) continue;
    if (first.phase !== "implement") {
      exclusions.lookbackEdge++;
      continue;
    }
    cohort.push({ issue, runs: rs });
  }
  cohort.sort((a, b) => a.issue - b.issue);
  const inCohort = new Set(cohort.map((c) => c.issue));
  for (const e of merged) {
    if (e.issue == null) exclusions.mergedWithoutIssue++;
    else if (!inCohort.has(e.issue)) exclusions.mergedOutsideCohort++;
  }

  const records = evidence?.records ?? [];
  const declared = records.map((r) => Date.parse(r.coveredUntil)).filter(Number.isFinite);
  // A line that was dropped may have held a regression, so a file with an invalid line makes no completeness claim.
  const coveredUntil = declared.length && !evidence?.coverage?.invalid ? Math.max(...declared) : null;

  const labelCov = Object.fromEntries(DIMENSIONS.map((d) => [d, { labeled: 0, unknown: 0, invalid: 0 }]));
  const entries = [];
  const prMerge = new Map();
  for (const c of cohort) {
    // The snapshot keeps one event for each (pr, sha), so a PR can appear twice; its earliest merge is its unit.
    const sorted = merged.filter((e) => e.issue === c.issue).sort((x, y) => Date.parse(x.at) - Date.parse(y.at) || x.pr - y.pr);
    const mine = sorted.filter((e, i) => sorted.findIndex((x) => x.pr === e.pr) === i);
    // An issue with more than one merge is judged on its earliest merge; every merge is still a regression unit.
    const outcome = mine.length ? (isFirstPass(prFacts(runs, mine[0])) ? "firstPass" : "rework") : unmergedOutcome(c.runs);
    const merges = mine.map((m) => {
      const at = Date.parse(m.at);
      const mature = at + span <= cutoff;
      const unit = { pr: m.pr, at, mature, status: mature ? "missing" : "immature", revertOnly: false };
      prMerge.set(m.pr, unit);
      return unit;
    });
    const given = isObject(labels?.[c.issue]) ? labels[c.issue] : {};
    const label = Object.fromEntries(DIMENSIONS.map((d) => [d, labelOf(labelCov, d, given[d] ?? mine.map((m) => m[d]).find((v) => v != null && v !== "unknown"))]));
    entries.push({ issue: c.issue, outcome, merges, label });
  }

  // Each record is placed once. Only a regression record inside [merge.at, merge.at + maturityDays) of a mature cohort merge
  // confirms. A revert record never does.
  const counts = { unattributed: 0, unscored: 0, afterCutoff: 0 };
  const confirmed = new Set();
  const reverted = new Set();
  for (const r of records) {
    const at = Date.parse(r.at);
    if (at >= cutoff) {
      counts.afterCutoff++;
      continue;
    }
    const m = prMerge.get(r.pr);
    if (!m || at < m.at || at >= m.at + span) {
      counts.unattributed++;
      continue;
    }
    if (!m.mature) {
      counts.unscored++;
      continue;
    }
    (r.kind === "eva.regression" ? confirmed : reverted).add(r.pr);
  }
  for (const m of prMerge.values()) {
    if (!m.mature) continue;
    if (confirmed.has(m.pr)) m.status = "confirmed";
    else if (coveredUntil != null && coveredUntil >= m.at + span) m.status = "clean";
    m.revertOnly = m.status !== "confirmed" && reverted.has(m.pr);
  }

  const whole = tally(entries);
  const issues = entries.map((e) => {
    const statuses = e.merges.map((m) => m.status);
    const regression = statuses.includes("confirmed")
      ? "confirmed"
      : statuses.length === 0
        ? null
        : statuses.includes("missing")
          ? "missing"
          : statuses.includes("immature")
            ? "immature"
            : "clean";
    return {
      issue: e.issue,
      outcome: e.outcome,
      prs: e.merges.map((m) => m.pr),
      regression,
      merges: e.merges.map((m) => ({ pr: m.pr, at: iso(m.at), status: m.status, revertOnly: m.revertOnly })),
    };
  });
  const groups = {};
  for (const d of DIMENSIONS) {
    const values = {};
    for (const v of [...new Set(entries.map((e) => e.label[d]))].sort()) values[v] = tally(entries.filter((e) => e.label[d] === v));
    groups[d] = { coverage: labelCov[d], exclusions: { ...exclusions }, values };
  }
  return {
    v: QUALITY_VERSION,
    kind: QUALITY_KIND,
    snapshot: snapshot.revision ?? null,
    window: { since: iso(since), until: iso(until) },
    cutoff: iso(cutoff),
    maturityDays,
    cohort: whole.cohort,
    outcomes: whole.outcomes,
    regressions: { ...whole.regressions, ...counts },
    rates: whole.rates,
    denominators: whole.denominators,
    groups,
    issues,
    coverage: {
      snapshot: snapshot.coverage ?? null,
      evidence: evidence ? { ...evidence.coverage, coveredUntil: coveredUntil == null ? null : iso(coveredUntil) } : null,
      labels: labelCov,
    },
    exclusions,
  };
}

const check = (r) => r && r.kind === QUALITY_KIND && r.v === QUALITY_VERSION && r.window && r.rates && r.groups;

// Reads the stored baseline: null when there is none. A file that exists but is not a quality result throws.
export function readBaseline(storeDir) {
  let text;
  try {
    text = fs.readFileSync(path.join(storeDir, BASELINE_FILE), "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  const b = JSON.parse(text);
  if (!check(b)) throw new Error("baseline is not an eva.quality result");
  return b;
}

// Stores `result` as the baseline. An existing baseline stays unless the caller passes `replace: true`.
export function writeBaseline(storeDir, result, { replace = false } = {}) {
  if (!check(result)) throw new Error("only an eva.quality result can be a baseline");
  const file = path.join(storeDir, BASELINE_FILE);
  let exists = true;
  try {
    fs.lstatSync(file);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    exists = false;
  }
  if (exists && !replace) throw new Error("a baseline exists; pass replace: true to replace it");
  atomicWrite(storeDir, BASELINE_FILE, `${JSON.stringify(result, null, 2)}\n`);
}

const delta = (a, b) => (a == null || b == null ? null : Number((a - b).toFixed(3)));
const deltas = (a, b) => Object.fromEntries(Object.keys(a).map((k) => [k, delta(a[k], b[k])]));

// Compares a result with a baseline. Only windows of the same length and the same maturity are comparable.
// Each delta is current minus baseline; it is null when either side has no rate.
export function compareToBaseline(current, baseline) {
  if (!check(current)) throw new Error("current is not an eva.quality result");
  if (baseline == null) return { comparable: false, reason: "no baseline" };
  if (!check(baseline)) return { comparable: false, reason: "baseline is not an eva.quality result" };
  const len = (r) => Date.parse(r.window.until) - Date.parse(r.window.since);
  if (len(current) !== len(baseline)) return { comparable: false, reason: "the windows have different lengths" };
  if (current.maturityDays !== baseline.maturityDays) return { comparable: false, reason: "the maturity periods differ" };
  const groups = {};
  for (const d of DIMENSIONS) {
    groups[d] = {};
    const names = new Set([...Object.keys(current.groups[d]?.values ?? {}), ...Object.keys(baseline.groups[d]?.values ?? {})]);
    for (const v of [...names].sort()) {
      const a = current.groups[d]?.values?.[v];
      const b = baseline.groups[d]?.values?.[v];
      groups[d][v] = { cohort: { current: a?.cohort ?? 0, baseline: b?.cohort ?? 0 }, rates: a && b ? deltas(a.rates, b.rates) : null };
    }
  }
  return {
    comparable: true,
    baseline: { window: baseline.window, snapshot: baseline.snapshot },
    cohort: { current: current.cohort, baseline: baseline.cohort },
    rates: deltas(current.rates, baseline.rates),
    groups,
  };
}

// A collector for runCollectors. The evidence file is read through ctx.read and each record is one record of the shared budget.
// A refused read or record leaves the run partial, and the measure then treats the evidence as missing. It writes no file.
// options: { snapshot, evidenceFile?, labels?, maturityDays? }
export function qualityCollector(options = {}) {
  const { snapshot, evidenceFile = null, labels = null, maturityDays = DEFAULT_MATURITY_DAYS } = options;
  return {
    id: COLLECTOR_ID,
    version: `1.0-q${QUALITY_VERSION}`,
    async run(ctx) {
      let evidence = null;
      if (evidenceFile) {
        const text = ctx.read(path.resolve(evidenceFile));
        if (text !== null) {
          const parsed = parseRegressionEvidence(text);
          const kept = [];
          for (const r of parsed.records) {
            if (!ctx.take()) break;
            kept.push(r);
          }
          if (kept.length === parsed.records.length) evidence = { records: kept, coverage: parsed.coverage };
        }
      }
      return measureQuality({ snapshot, evidence, labels, maturityDays });
    },
  };
}
