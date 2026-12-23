// Eva failure ranking: pure, offline ranker of recurring delivery failures with traceable evidence from one
// delivery snapshot (workflow/spec/report.md, "Failure ranking").
// Reuses the Phase 1 measures (quality, intervention, review-outcomes, ci-recovery), imports no engine code,
// makes no network call and writes no file.
import { prFacts } from "../../workflow/lib/delivery-stats.mjs";
import { traceCiRecovery } from "./ci-recovery.mjs";
import { DEFAULT_HORIZON_MS, measureIntervention } from "./intervention.mjs";
import { DEFAULT_MATURITY_DAYS, measureQuality } from "./quality.mjs";
import { extractReviewOutcomes } from "./review-outcomes.mjs";
import { ID, parseInstant, REPO, SHA } from "./snapshot.mjs";

export const COLLECTOR_ID = "failures";
export const FAILURES_VERSION = 1;
export const FAILURES_KIND = "eva.failures";
export const MAX_EVIDENCE = 100;
export const RECURRING_MIN_ISSUES = 3;

// Fixed sub-cause rules. Each maps the count of verifier fail runs of one issue to a sub-cause ID, or null.
// A sub-cause qualifies when it covers at least RECURRING_MIN_ISSUES issues. Only recorded run fields are used.
// For rework the count is 1 when the earliest merged PR had a verifier fail; for verify-fail it is all fails of the issue.
export const SUB_CAUSES = {
  rework: (fails) => (fails > 0 ? "verify-fail-first" : "revise-without-verify-fail"),
  "verify-fail": (fails) => (fails >= 2 ? "repeat-fail" : null),
};

const TIER_ORDER = { quality: 0, intervention: 1, delay: 2 };
const CI_DELAY_CLASSES = new Set(["ci-unresolved", "ci-repeated", "ci-rerun"]);
const MISSING_REPORT_STATES = new Set(["no_report", "lost"]);
const REPORTED_STATES = new Set(["reported", "published", "recorded"]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const iso = (ms) => new Date(ms).toISOString();
const safeId = (v) => (typeof v === "string" && ID.test(v) ? v : null);
const makeRate = (count, denominator) => ({
  count,
  denominator,
  rate: denominator > 0 ? Number((count / denominator).toFixed(3)) : null,
});

function mergeIntervals(intervals) {
  const valid = intervals
    .filter((x) => Array.isArray(x) && Number.isFinite(x[0]) && Number.isFinite(x[1]) && x[1] > x[0])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (!valid.length) return [];
  const merged = [[valid[0][0], valid[0][1]]];
  for (let i = 1; i < valid.length; i++) {
    const cur = merged[merged.length - 1];
    const next = valid[i];
    if (next[0] <= cur[1]) {
      if (next[1] > cur[1]) cur[1] = next[1];
    } else {
      merged.push([next[0], next[1]]);
    }
  }
  return merged;
}

function intervalDuration(merged) {
  let sum = 0;
  for (const [s, e] of merged) sum += e - s;
  return sum;
}

function overlapDuration(a, b) {
  let i = 0;
  let j = 0;
  let sum = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]);
    const hi = Math.min(a[i][1], b[j][1]);
    if (hi > lo) sum += hi - lo;
    if (a[i][1] < b[j][1]) i++;
    else j++;
  }
  return sum;
}

function buildPrIssueMap(snapshot) {
  const map = new Map();
  for (const m of Array.isArray(snapshot.merged) ? snapshot.merged : []) {
    if (posInt(m?.pr) && posInt(m?.issue)) map.set(m.pr, m.issue);
  }
  for (const r of Array.isArray(snapshot.runs) ? snapshot.runs : []) {
    if (posInt(r?.ref?.pr) && posInt(r?.ref?.issue) && !map.has(r.ref.pr)) map.set(r.ref.pr, r.ref.issue);
  }
  return map;
}

function sampleIssue(sample, prToIssue) {
  const p = sample?.target?.path;
  if (typeof p !== "string") return null;
  const im = /^issues\/(\d+)$/.exec(p);
  if (im) return posInt(Number(im[1]));
  const pm = /^prs\/(\d+)$/.exec(p);
  if (pm) return prToIssue.get(Number(pm[1])) ?? null;
  return null;
}

function createAccumulator() {
  const byClass = new Map();

  function getOrCreate(cls, tier, cause) {
    let entry = byClass.get(cls);
    if (!entry) {
      entry = {
        class: cls,
        tier,
        cause,
        issues: new Set(),
        evidence: new Set(),
        intervalsByIssue: new Map(),
        evidenceByIssue: new Map(),
      };
      byClass.set(cls, entry);
    } else if (cause === "unknown") {
      entry.cause = "unknown";
    }
    return entry;
  }

  function add(cls, tier, issue, evidenceIds = [], { cause = "attributed", interval = null } = {}) {
    if (!posInt(issue)) return;
    const entry = getOrCreate(cls, tier, cause);
    entry.issues.add(issue);
    for (const raw of evidenceIds) {
      const id = safeId(raw);
      if (!id) continue;
      entry.evidence.add(id);
      if (!entry.evidenceByIssue.has(issue)) entry.evidenceByIssue.set(issue, new Set());
      entry.evidenceByIssue.get(issue).add(id);
    }
    if (tier === "delay" && Array.isArray(interval) && Number.isFinite(interval[0]) && Number.isFinite(interval[1]) && interval[1] > interval[0]) {
      if (!entry.intervalsByIssue.has(issue)) entry.intervalsByIssue.set(issue, []);
      entry.intervalsByIssue.get(issue).push([interval[0], interval[1]]);
    }
  }

  return { byClass, add };
}

function buildWatchSignals(snapshot, since, until, intervention) {
  const runs = Array.isArray(snapshot.runs) ? snapshot.runs : [];
  const merged = Array.isArray(snapshot.merged) ? snapshot.merged : [];
  const ciEvents = Array.isArray(snapshot.ciEvents) ? snapshot.ciEvents : [];

  const seenCi = new Set();
  for (const e of ciEvents) {
    const t = parseInstant(e?.at);
    const issue = posInt(e?.issue);
    const head = typeof e?.head === "string" && SHA.test(e.head) ? e.head : null;
    if (t == null || t < since || t >= until || !issue || !head) continue;
    seenCi.add(`${issue}\0${posInt(e?.pr) ?? ""}\0${head}`);
  }
  const ciCount = seenCi.size;
  const mergedCount = merged.filter((m) => {
    const t = parseInstant(m?.at);
    return t != null && t >= since && t < until;
  }).length;
  const noReportCount = runs.filter((r) => {
    if (!r || !MISSING_REPORT_STATES.has(r.state)) return false;
    const t = [r.times?.ended, r.times?.updated, r.times?.admitted].map(parseInstant).find((x) => x != null);
    return t != null && t >= since && t < until;
  }).length;
  const permCount = intervention.decisions.permissionAsks.total;
  const stallCount = (intervention.recovery.episodes ?? []).filter((ep) => ep.kind === "stall").length;
  const decisionCount = intervention.decisions.decisionCards.total;

  // Covers every fact kind from workflow/spec/supervisor.md §3, sorted by kind.
  return [
    { kind: "ci-red", available: true, source: "snapshot.ciEvents", count: ciCount },
    { kind: "conflict", available: false, reason: "no-mergeability-state" },
    { kind: "decision", available: true, source: "snapshot.decisions", count: decisionCount },
    { kind: "design-wait", available: false, reason: "no-draft-marker-state" },
    { kind: "idle", available: false, reason: "no-github-activity-times" },
    { kind: "merged", available: true, source: "snapshot.merged", count: mergedCount },
    { kind: "no-report", available: true, source: "snapshot.runs", count: noReportCount },
    { kind: "permission", available: true, source: "snapshot.events", count: permCount },
    { kind: "quota-wait", available: false, reason: "no-quota-state" },
    { kind: "slow-turn", available: false, reason: "no-live-turn-clock" },
    { kind: "stall", available: true, source: "snapshot.events", count: stallCount },
    { kind: "upgraded", available: false, reason: "no-upgrade-log" },
  ];
}

// Pure offline ranker: reads one eva.snapshot and returns ranked failure candidates, affected issue count,
// overlapping delay accounting and supervisor watch-signal availability.
export function rankFailures(
  snapshot,
  { evidence = null, horizonMs = DEFAULT_HORIZON_MS, maturityDays = DEFAULT_MATURITY_DAYS, repository = snapshot?.repo } = {},
) {
  if (!isObject(snapshot) || snapshot.kind !== "eva.snapshot" || snapshot.v !== 1) {
    throw new Error("a version 1 eva.snapshot is required");
  }
  const since = parseInstant(snapshot.window?.since);
  const until = parseInstant(snapshot.window?.until);
  const cutoff = parseInstant(snapshot.cutoff ?? snapshot.window?.until);
  if (since == null || until == null || cutoff == null || since >= until) {
    throw new Error("snapshot window must have valid since < until");
  }

  const repo = typeof repository === "string" && REPO.test(repository) ? repository : "local/snapshot";
  const quality = measureQuality({ snapshot, evidence, maturityDays });
  const intervention = measureIntervention(snapshot, { horizonMs });
  const reviewOutcomes = extractReviewOutcomes(snapshot, { repository: repo });
  const ciRecovery = traceCiRecovery(snapshot);

  const prToIssue = buildPrIssueMap(snapshot);
  const acc = createAccumulator();

  // Denominator sets for each source.
  const regressionExposedIssues = new Set();
  const verifierExposedIssues = new Set();
  const reviewerExposedIssues = new Set();
  const reviewOrVerifyExposedIssues = new Set();
  const ciExposedIssues = new Set();

  // 1. Quality tier: regressions and rework from measureQuality.
  for (const item of quality.issues ?? []) {
    const hasEvaluated = (item.merges ?? []).some((m) => m.status === "confirmed" || m.status === "clean");
    if (hasEvaluated) regressionExposedIssues.add(item.issue);
    if (item.regression === "confirmed") {
      const ev = [`issue-${item.issue}`, ...item.merges.filter((m) => m.status === "confirmed").map((m) => `pr-${m.pr}`)];
      acc.add("regression", "quality", item.issue, ev, { cause: "attributed" });
    }
    if (item.outcome === "rework") {
      const ev = [`issue-${item.issue}`, ...item.prs.map((pr) => `pr-${pr}`)];
      acc.add("rework", "quality", item.issue, ev, { cause: "attributed" });
    }
  }

  // 2. Quality tier: verifier fails, reviewer findings and missing reports from extractReviewOutcomes.
  for (const s of reviewOutcomes.samples) {
    const issue = sampleIssue(s, prToIssue);
    if (!issue) continue;
    const role = s.target?.symbol;
    if (role === "verifier") verifierExposedIssues.add(issue);
    if (role === "reviewer") reviewerExposedIssues.add(issue);
    if (role === "verifier" || role === "reviewer") reviewOrVerifyExposedIssues.add(issue);

    if (s.class === "verify-fail") {
      acc.add("verify-fail", "quality", issue, s.evidence, { cause: "attributed" });
    } else if (s.class === "review-findings") {
      acc.add("review-findings", "quality", issue, s.evidence, { cause: "attributed" });
    } else if (s.class === "report-missing") {
      acc.add("report-missing", "quality", issue, s.evidence, { cause: "unknown" });
    } else if (s.class === "verify-failed") {
      acc.add("verify-failed", "quality", issue, s.evidence, { cause: "unknown" });
    } else if (s.class === "review-failed") {
      acc.add("review-failed", "quality", issue, s.evidence, { cause: "unknown" });
    }
  }

  // Also capture verifier fails and missing reports that had no revision head (skipped into reviewOutcomes.counts.noRevision).
  for (const r of Array.isArray(snapshot.runs) ? snapshot.runs : []) {
    if (!isObject(r) || (r.role !== "verifier" && r.role !== "reviewer")) continue;
    const issue = posInt(r.ref?.issue) ?? (posInt(r.ref?.pr) ? prToIssue.get(r.ref.pr) ?? null : null);
    if (!issue) continue;
    const at = [r.times?.reported, r.times?.ended, r.times?.updated, r.times?.admitted].map(parseInstant).find((x) => x != null);
    if (at == null || at < since || at >= until) continue;
    if (r.role === "verifier") verifierExposedIssues.add(issue);
    if (r.role === "reviewer") reviewerExposedIssues.add(issue);
    reviewOrVerifyExposedIssues.add(issue);

    const hasHead = typeof r.result?.head === "string" && SHA.test(r.result.head);
    const ev = [r.run ? `run:${r.run}` : null, `issue-${issue}`, posInt(r.ref?.pr) ? `pr-${r.ref.pr}` : null].filter(Boolean);
    if (MISSING_REPORT_STATES.has(r.state) && !hasHead) {
      acc.add("report-missing", "quality", issue, ev, { cause: "unknown" });
    } else if (r.role === "verifier" && REPORTED_STATES.has(r.state) && r.result?.status === "fail" && !hasHead) {
      acc.add("verify-fail", "quality", issue, ev, { cause: "unknown" });
    }
  }

  // 3. Intervention tier + stall/decision delay from measureIntervention.
  for (const entry of intervention.decisions.entries ?? []) {
    if (!posInt(entry.issue)) continue;
    const ev = [
      entry.id ? `${entry.kind}:${entry.id}` : null,
      entry.run ? `run:${entry.run}` : null,
      `issue-${entry.issue}`,
    ].filter(Boolean);
    if (entry.outcome === "person") {
      acc.add("human-intervention", "intervention", entry.issue, ev, { cause: "attributed" });
    } else if (entry.outcome === "unknownActor") {
      acc.add("intervention-unknown-actor", "intervention", entry.issue, ev, { cause: "unknown" });
    } else if (entry.outcome === "open") {
      const startMs = parseInstant(entry.at);
      acc.add("open-decision-wait", "delay", entry.issue, ev, {
        cause: "attributed",
        interval: startMs != null ? [startMs, cutoff] : null,
      });
    }
  }

  for (const ep of intervention.recovery.episodes ?? []) {
    if (!posInt(ep.issue)) continue;
    const ev = [
      ep.run ? `run:${ep.run}` : null,
      ep.failureClass ?? null,
      `issue-${ep.issue}`,
    ].filter(Boolean);
    if (ep.outcome === "unrecovered") {
      acc.add("unrecovered-failure", "intervention", ep.issue, ev, { cause: "attributed" });
    } else if (ep.outcome === "unknown") {
      acc.add("unknown-failure-outcome", "intervention", ep.issue, ev, { cause: "unknown" });
    }
    if (ep.repeated) {
      acc.add("repeated-failure", "intervention", ep.issue, ev, { cause: "attributed" });
    }
    if (ep.kind === "stall") {
      const startMs = parseInstant(ep.startAt);
      const endMs = parseInstant(ep.recoveredAt ?? ep.endedAt) ?? cutoff;
      acc.add("stall-delay", "delay", ep.issue, ev, {
        cause: ep.outcome === "unknown" ? "unknown" : "attributed",
        interval: startMs != null && endMs != null ? [startMs, endMs] : null,
      });
    }
  }

  // 4. Delay tier: CI chains from traceCiRecovery.
  for (const ev of Array.isArray(snapshot.ciEvents) ? snapshot.ciEvents : []) {
    const issue = posInt(ev?.issue);
    const t = parseInstant(ev?.at);
    if (issue && t != null && t >= since && t < until) ciExposedIssues.add(issue);
  }
  for (const ch of ciRecovery.chains) {
    if (!posInt(ch.issue)) continue;
    ciExposedIssues.add(ch.issue);
    const startMs = parseInstant(ch.firstFailureAt);
    const endMs = ch.resolvedAt != null ? parseInstant(ch.resolvedAt) : cutoff;
    const interval = startMs != null && endMs != null ? [startMs, endMs] : null;
    const ev = [`issue-${ch.issue}`];
    if (posInt(ch.pr)) ev.push(`pr-${ch.pr}`);
    for (const st of ch.steps ?? []) {
      if (st.run) ev.push(`run:${st.run}`);
      if (st.head) ev.push(`sha:${st.head}`);
    }
    if (ch.outcome === "unresolved") {
      acc.add("ci-unresolved", "delay", ch.issue, ev, { cause: "attributed", interval });
    }
    if (ch.attempts > 1) {
      acc.add("ci-repeated", "delay", ch.issue, ev, { cause: "attributed", interval });
    }
    if (ch.reruns > 0) {
      acc.add("ci-rerun", "delay", ch.issue, ev, { cause: "attributed", interval });
    }
  }

  const admittedIssueIds = intervention.decisions.admittedIssueIds ?? [];
  const interventionExposed = (issues) => {
    if (intervention.decisions.admittedIssues === 0) return 0;
    const union = new Set(admittedIssueIds);
    for (const issue of issues) union.add(issue);
    return union.size;
  };

  const exposedFor = (cls, issues) => {
    switch (cls) {
      case "regression":
        return regressionExposedIssues.size;
      case "rework":
        return quality.denominators.rework;
      case "verify-fail":
      case "verify-failed":
        return verifierExposedIssues.size;
      case "review-findings":
      case "review-failed":
        return reviewerExposedIssues.size;
      case "report-missing":
        return reviewOrVerifyExposedIssues.size;
      case "human-intervention":
      case "intervention-unknown-actor":
      case "unrecovered-failure":
      case "repeated-failure":
      case "unknown-failure-outcome":
      case "stall-delay":
      case "open-decision-wait":
        return interventionExposed(issues);
      case "ci-unresolved":
      case "ci-repeated":
      case "ci-rerun":
        return ciExposedIssues.size;
      default:
        return 0;
    }
  };

  // Merge wait intervals per (delay class, issue) and compute cross-class overlaps without summing twice.
  // CI delay classes share the same underlying CI chain waits, so pairs within CI_DELAY_CLASSES are not cross-waits.
  const delayEntries = [...acc.byClass.values()].filter((e) => e.tier === "delay");
  const mergedByClass = new Map();
  for (const entry of delayEntries) {
    const byIssue = new Map();
    for (const [issue, list] of entry.intervalsByIssue.entries()) {
      const m = mergeIntervals(list);
      if (m.length) byIssue.set(issue, m);
    }
    mergedByClass.set(entry.class, byIssue);
  }

  const overlapsByClass = new Map(delayEntries.map((e) => [e.class, []]));
  const overlappingDelayIssues = new Set();
  for (let i = 0; i < delayEntries.length; i++) {
    const a = delayEntries[i];
    const aMap = mergedByClass.get(a.class);
    for (let j = i + 1; j < delayEntries.length; j++) {
      const b = delayEntries[j];
      if (CI_DELAY_CLASSES.has(a.class) && CI_DELAY_CLASSES.has(b.class)) continue;
      const bMap = mergedByClass.get(b.class);
      for (const [issue, aInt] of aMap.entries()) {
        const bInt = bMap.get(issue);
        if (!bInt) continue;
        const ms = overlapDuration(aInt, bInt);
        if (ms > 0) {
          overlapsByClass.get(a.class).push({ issue, withClass: b.class, overlapMs: ms });
          overlapsByClass.get(b.class).push({ issue, withClass: a.class, overlapMs: ms });
          overlappingDelayIssues.add(issue);
        }
      }
    }
  }

  // Total delay across delay families (ci, stall-delay, open-decision-wait) per issue: interval union prevents double-counting.
  const familyDelayByIssue = new Map();
  for (const entry of delayEntries) {
    const family = CI_DELAY_CLASSES.has(entry.class) ? "ci" : entry.class;
    const byIssue = mergedByClass.get(entry.class);
    for (const [issue, list] of byIssue.entries()) {
      if (!familyDelayByIssue.has(issue)) familyDelayByIssue.set(issue, new Map());
      const famMap = familyDelayByIssue.get(issue);
      if (!famMap.has(family)) famMap.set(family, []);
      famMap.get(family).push(...list);
    }
  }
  let rawDelayMs = 0;
  let mergedDelayMs = 0;
  for (const famMap of familyDelayByIssue.values()) {
    const allForIssue = [];
    for (const list of famMap.values()) {
      const mergedFam = mergeIntervals(list);
      rawDelayMs += intervalDuration(mergedFam);
      allForIssue.push(...mergedFam);
    }
    mergedDelayMs += intervalDuration(mergeIntervals(allForIssue));
  }

  // Verifier fail runs for each issue, for the sub-cause rules.
  const verifierFails = new Map();
  for (const r of Array.isArray(snapshot.runs) ? snapshot.runs : []) {
    if (!isObject(r) || r.role !== "verifier" || r.result?.status !== "fail") continue;
    const issue = posInt(r.ref?.issue) ?? (posInt(r.ref?.pr) ? prToIssue.get(r.ref.pr) ?? null : null);
    if (issue) verifierFails.set(issue, (verifierFails.get(issue) ?? 0) + 1);
  }
  // Rework is judged on the runs of the earliest merged PR (quality.mjs). The rework rule counts a verifier fail on those runs only.
  const runsAll = Array.isArray(snapshot.runs) ? snapshot.runs : [];
  const reworkFails = (issue) => {
    const first = (Array.isArray(snapshot.merged) ? snapshot.merged : [])
      .filter((m) => m?.issue === issue && parseInstant(m.at) != null)
      .sort((a, b) => parseInstant(a.at) - parseInstant(b.at) || a.pr - b.pr)[0];
    return first && !prFacts(runsAll, first).firstPass ? 1 : 0;
  };
  const subCausesOf = (entry) => {
    const rule = SUB_CAUSES[entry.class];
    if (!rule) return [];
    const groups = new Map();
    for (const issue of entry.issues) {
      const fails = entry.class === "rework" ? reworkFails(issue) : verifierFails.get(issue) ?? 0;
      const id = rule(fails);
      if (id) groups.set(id, [...(groups.get(id) ?? []), issue]);
    }
    return [...groups]
      .filter(([, list]) => list.length >= RECURRING_MIN_ISSUES)
      .map(([id, list]) => ({
        id,
        issues: list.sort((a, b) => a - b),
        evidence: [...new Set(list.flatMap((n) => [...(entry.evidenceByIssue.get(n) ?? [])]))].sort(cmpStr).slice(0, MAX_EVIDENCE),
      }))
      .sort((a, b) => cmpStr(a.id, b.id));
  };

  const allAffectedIssues = new Set();
  let evidenceTruncated = 0;
  const candidates = [];

  for (const entry of acc.byClass.values()) {
    const affected = entry.issues.size;
    if (affected === 0) continue;
    for (const issue of entry.issues) allAffectedIssues.add(issue);
    const exposed = exposedFor(entry.class, entry.issues);
    const allEv = [...entry.evidence].sort(cmpStr);
    if (allEv.length > MAX_EVIDENCE) evidenceTruncated += allEv.length - MAX_EVIDENCE;
    const overlaps = (overlapsByClass.get(entry.class) ?? []).sort(
      (a, b) => a.issue - b.issue || cmpStr(a.withClass, b.withClass),
    );
    candidates.push({
      class: entry.class,
      tier: entry.tier,
      affected,
      exposed,
      rate: makeRate(affected, exposed),
      recurring: affected >= RECURRING_MIN_ISSUES,
      cause: entry.cause,
      issues: [...entry.issues].sort((a, b) => a - b),
      subCauses: subCausesOf(entry),
      evidence: allEv.slice(0, MAX_EVIDENCE),
      overlaps,
    });
  }

  candidates.sort(
    (a, b) =>
      TIER_ORDER[a.tier] - TIER_ORDER[b.tier]
      || Number(b.recurring) - Number(a.recurring)
      || b.affected - a.affected
      || (b.rate.rate ?? -1) - (a.rate.rate ?? -1)
      || cmpStr(a.class, b.class),
  );

  const watchSignals = buildWatchSignals(snapshot, since, until, intervention);

  return {
    v: FAILURES_VERSION,
    kind: FAILURES_KIND,
    snapshot: safeId(snapshot.revision),
    window: { since: iso(since), until: iso(until) },
    cutoff: iso(cutoff),
    affectedIssues: allAffectedIssues.size,
    delay: {
      mergedMs: mergedDelayMs,
      overlapMs: Math.max(0, rawDelayMs - mergedDelayMs),
      overlappingIssues: overlappingDelayIssues.size,
    },
    candidates,
    watchSignals,
    coverage: {
      snapshot: snapshot.coverage ?? null,
      unknownCause: candidates.filter((c) => c.cause === "unknown").length,
      evidenceTruncated,
      sources: {
        quality: { cohort: quality.cohort },
        intervention: { admittedIssues: intervention.decisions.admittedIssues, failures: intervention.recovery.failures },
        reviewOutcomes: {
          runs: reviewOutcomes.counts.runs,
          samples: reviewOutcomes.counts.samples,
          noRevision: reviewOutcomes.counts.noRevision,
        },
        ciRecovery: { chains: ciRecovery.chains.length, ambiguous: ciRecovery.coverage.ambiguous },
      },
    },
  };
}

// Eva collector for runCollectors (scripts/eva/run.mjs). Charges one take() per snapshot record read and honors ctx.signal.
export function failuresCollector({
  snapshot,
  evidence = null,
  horizonMs = DEFAULT_HORIZON_MS,
  maturityDays = DEFAULT_MATURITY_DAYS,
  repository,
} = {}) {
  return {
    id: COLLECTOR_ID,
    version: FAILURES_VERSION,
    run(ctx) {
      if (!isObject(snapshot) || snapshot.kind !== "eva.snapshot" || snapshot.v !== 1) {
        throw new Error("a version 1 eva.snapshot is required");
      }
      let stopped = false;
      const takeAll = (list) => {
        const out = [];
        for (const item of Array.isArray(list) ? list : []) {
          if (stopped || ctx.signal?.aborted) {
            stopped = true;
            break;
          }
          if (!ctx.take()) {
            stopped = true;
            break;
          }
          out.push(item);
        }
        return out;
      };
      const bounded = {
        ...snapshot,
        runs: takeAll(snapshot.runs),
        merged: takeAll(snapshot.merged),
        events: takeAll(snapshot.events),
        decisions: takeAll(snapshot.decisions),
        ciEvents: takeAll(snapshot.ciEvents),
        implementerEvents: takeAll(snapshot.implementerEvents),
      };
      return rankFailures(bounded, { evidence, horizonMs, maturityDays, repository });
    },
  };
}
