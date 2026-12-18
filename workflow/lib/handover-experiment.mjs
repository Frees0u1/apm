import { createHash } from "node:crypto";

const VERSION = "handover-preflight-v2";
const LAYOUT_VERSION = "prompt-layout-v1";
const HANDOVER_SALT = "018b8a4d7615f3d8b51ec56a103dd20e";
const LAYOUT_SALT = "f7da2272989b2559d0df6baef81354c5";
const FOLLOW_UP_HOURS = 48;
const FOLLOW_UP_MS = FOLLOW_UP_HOURS * 36e5;
// Minimum mature issues in each of the four cells. See "Sample size and stopping" in workflow/spec/context-experiment.md.
export const MATURE_TARGET_PER_CELL = 22;
const ARMS = ["control", "preflight"];
const LAYOUT_ARMS = ["control", "stable-prefix"];
const CELLS = ARMS.flatMap((handover) => LAYOUT_ARMS.map((layout) => `${handover} / ${layout}`));
const time = (run) => Date.parse(run.times?.started);
const empty = () => ({
  enrolled: 0, pending: 0, mature: 0, mixed: 0, merged: 0, turns: 0, revise: 0,
  handoverRevises: 0, handoverRevisesSq: 0, firstPass: 0, firstVerdicts: 0, mergeHours: 0, completeCostPrs: 0, completeCostUsd: 0,
  measuredCacheTurns: 0, firstWriteTokens: 0, firstReadTokens: 0,
  measuredFollowupCacheTurns: 0, followupWriteTokens: 0, followupReadTokens: 0,
  samples: { initial: bandLists(), followup: bandLists(), initialSession: bandLists(SESSION_BANDS), followupSession: bandLists(SESSION_BANDS) },
});
const BANDS = ["<1h", ">=1h", "unknown"];
const SESSION_BANDS = ["<5m", "5m-1h", ">=1h", "none"];
function bandLists(bands = BANDS) {
  return Object.fromEntries(bands.map((band) => [band, { writes: [], reads: [] }]));
}
// Same rules as the gap groups in scripts/context-experiment.mjs.
const bandOf = (gap) => !Number.isFinite(gap) || gap < 0 ? "unknown" : gap < 3600 ? "<1h" : ">=1h";
// Analysis stratum only: time since another session last sent a request. It does not predict a cache hit.
const sessionBandOf = (s) => !Number.isFinite(s) || s < 0 ? "none" : s < 300 ? "<5m" : s < 3600 ? "5m-1h" : ">=1h";
const ratio = (n, d) => d ? n / d : null;
const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
// Sample standard deviation from a sum and a sum of squares; needs two issues.
const sampleSd = (sum, sumSq, n) => n < 2 ? null : Math.sqrt(Math.max(0, (sumSq - sum * sum / n) / (n - 1)));
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const addSample = (lists, u, band = bandOf(u.gapSeconds)) => {
  lists[band].writes.push(u.firstWrite);
  lists[band].reads.push(u.firstRead);
};
const bandSummary = (lists, bands = BANDS) => Object.fromEntries(bands.map((band) => {
  const { writes, reads } = lists[band];
  return [band, {
    turns: writes.length, meanWrite: mean(writes), medianWrite: median(writes),
    meanRead: mean(reads), medianRead: median(reads),
  }];
}));
const allOf = (lists, key) => BANDS.flatMap((band) => lists[band][key]);

const armIndex = (salt, repo, issue) =>
  createHash("sha256").update(JSON.stringify([salt, repo, issue])).digest()[0] % 2;
const verifierRuns = (events) => events.filter((e) => e.source === "verifier" && /^revise:[\w.:-]+$/.test(e.key))
  .map((e) => e.key.slice("revise:".length));

export function handoverAssignment(repo, issue, events = []) {
  return {
    version: VERSION,
    arm: ARMS[armIndex(HANDOVER_SALT, repo, issue)],
    verifierRuns: verifierRuns(events),
  };
}

export function layoutAssignment(repo, issue, events = []) {
  return { version: LAYOUT_VERSION, arm: LAYOUT_ARMS[armIndex(LAYOUT_SALT, repo, issue)], verifierRuns: verifierRuns(events) };
}

const armOf = (assignment, version, arms) =>
  assignment?.version === version && arms.includes(assignment.arm) ? assignment.arm : null;
const handoverArm = (r) => armOf(r.handoverExperiment, VERSION, ARMS);
const layoutArm = (r) => armOf(r.promptLayoutExperiment, LAYOUT_VERSION, LAYOUT_ARMS);
const groupFor = (arms) => Object.fromEntries(arms.map((arm) => [arm, empty()]));
const emptyGroups = () => ({ arms: groupFor(ARMS), layoutArms: groupFor(LAYOUT_ARMS), cells: groupFor(CELLS) });
const counters = (groups, handover, layout) =>
  [groups.arms[handover], groups.layoutArms[layout], groups.cells[`${handover} / ${layout}`]].filter(Boolean);

const summarize = (group) => Object.fromEntries(Object.entries(group).map(([arm, { samples, ...a }]) => [arm, {
  ...a,
  initialCacheBands: bandSummary(samples.initial),
  followupCacheBands: bandSummary(samples.followup),
  initialSessionBands: bandSummary(samples.initialSession, SESSION_BANDS),
  followupSessionBands: bandSummary(samples.followupSession, SESSION_BANDS),
  medianFirstWriteTokens: median(allOf(samples.initial, "writes")),
  medianFirstReadTokens: median(allOf(samples.initial, "reads")),
  medianFollowupWriteTokens: median(allOf(samples.followup, "writes")),
  medianFollowupReadTokens: median(allOf(samples.followup, "reads")),
  revisePerIssue: ratio(a.revise, a.mature),
  handoverRevisesSd: sampleSd(a.handoverRevises, a.handoverRevisesSq, a.mature),
  handoverRevisesPerIssue: ratio(a.handoverRevises, a.mature),
  mergeRate: ratio(a.merged, a.mature),
  firstPassRate: ratio(a.firstPass, a.firstVerdicts),
  hoursToMerge: ratio(a.mergeHours, a.merged),
  implementerUsdPerMergedPr: ratio(a.completeCostUsd, a.completeCostPrs),
  meanFirstWriteTokens: ratio(a.firstWriteTokens, a.measuredCacheTurns),
  meanFirstReadTokens: ratio(a.firstReadTokens, a.measuredCacheTurns),
  meanFollowupWriteTokens: ratio(a.followupWriteTokens, a.measuredFollowupCacheTurns),
  meanFollowupReadTokens: ratio(a.followupReadTokens, a.measuredFollowupCacheTurns),
}]));

const effectMetrics = ["handoverRevisesPerIssue", "meanFirstWriteTokens", "meanFirstReadTokens",
  "implementerUsdPerMergedPr", "firstPassRate", "mergeRate", "hoursToMerge"];

function summarizeGroups(groups) {
  const cells = summarize(groups.cells);
  const effects = Object.fromEntries(effectMetrics.map((metric) => {
    const [a, b, c, d] = CELLS.map((cell) => cells[cell][metric]);
    const complete = [a, b, c, d].every(Number.isFinite);
    return [metric, {
      preflight: complete ? ((c - a) + (d - b)) / 2 : null,
      stablePrefix: complete ? ((b - a) + (d - c)) / 2 : null,
      interaction: complete ? (d - c) - (b - a) : null,
    }];
  }));
  return { arms: summarize(groups.arms), layoutArms: summarize(groups.layoutArms), cells, effects };
}

const targetStatus = (groups) => {
  const cells = Object.fromEntries(CELLS.map((cell) => [cell, groups.cells[cell].mature]));
  return {
    perCell: MATURE_TARGET_PER_CELL, cells,
    reached: Object.values(cells).every((n) => n >= MATURE_TARGET_PER_CELL),
  };
};

// An approximation from the verifier's summary. The inbox can mix verifier feedback with other work.
const handoverFinding = /\b(self-review|ponytail|must\/should\/nit|screenshots?|state[- ]chart|engine[- ]trace|local[- ]tests?|local checks?|test record|corrections table|check column)\b/i;

export function handoverReport(runs, mergedEvents, usageRows, { since = 0, now = Date.now() } = {}) {
  const issues = new Map();
  const verifiersByPr = new Map();
  const merges = new Map();
  const verdicts = new Map();
  for (const r of runs) {
    if (r.role === "verifier") {
      verdicts.set(r.run, r.result);
      if (r.ref?.pr && !r.ref.issue) {
        if (!verifiersByPr.has(r.ref.pr)) verifiersByPr.set(r.ref.pr, []);
        verifiersByPr.get(r.ref.pr).push(r);
      }
    }
    if (!r.ref?.issue || !(time(r) <= now)) continue;
    if (!issues.has(r.ref.issue)) issues.set(r.ref.issue, []);
    issues.get(r.ref.issue).push(r);
  }
  for (const e of mergedEvents) {
    const at = Date.parse(e.at);
    if (e.issue && e.pr && at <= now && at < (merges.get(e.issue)?.at ?? Infinity)) {
      merges.set(e.issue, { pr: e.pr, at });
    }
  }
  const usage = new Map(usageRows.filter((r) => !r.excluded && Number.isFinite(r.usd)).map((r) => [r.run, r]));
  const groups = emptyGroups();
  const strata = new Map();
  for (const [issue, records] of issues) {
    records.sort((a, b) => time(a) - time(b));
    const impl = records.filter((r) => r.role === "implementer");
    const first = impl[0];
    if (first?.phase !== "implement" || !(time(first) >= since)) continue;
    const handover = handoverArm(first), layout = layoutArm(first);
    if (!handover && !layout) continue;
    const key = JSON.stringify([first.profile, first.provider, first.model, first.thinking]);
    if (!strata.has(key)) strata.set(key, emptyGroups());
    const totals = [...counters(groups, handover, layout), ...counters(strata.get(key), handover, layout)];
    const deadline = time(first) + FOLLOW_UP_MS;
    for (const counts of totals) counts.enrolled++;
    if (deadline > now) {
      for (const counts of totals) counts.pending++;
      continue;
    }
    const merge = merges.get(issue);
    const merged = merge?.at >= time(first) && merge.at <= deadline;
    const end = merged ? merge.at : deadline;
    const eligible = impl.filter((r) => time(r) <= end);
    if (eligible.some((r) => handoverArm(r) !== handover || layoutArm(r) !== layout)) {
      for (const counts of totals) counts.mixed++;
      continue;
    }
    const linked = eligible.find((r) => r.ref.pr || r.result?.pr);
    const pr = merged ? merge.pr : linked?.ref.pr ?? linked?.result.pr;
    const checks = [...records, ...(verifiersByPr.get(pr) ?? [])].sort((a, b) => time(a) - time(b));
    const firstVerdict = checks.find((r) => r.role === "verifier" && (!pr || r.ref.pr === pr) &&
      r.reconciliation?.status !== "mismatch" && time(r) >= time(first) &&
      Date.parse(r.times?.ended) <= end && ["pass", "fail"].includes(r.result?.status));
    const revise = eligible.filter((r) => r.phase === "revise");
    const handoverRevises = eligible.filter((r) => (r.handoverExperiment ?? r.promptLayoutExperiment).verifierRuns?.some((id) => {
      const verdict = verdicts.get(id);
      return verdict?.status === "fail" && handoverFinding.test(verdict.summary ?? "");
    }));
    const cacheUsage = (r) => {
      const u = usage.get(r.run);
      return Date.parse(r.times?.ended) <= end && Number.isFinite(u?.firstWrite) && Number.isFinite(u?.firstRead) ? u : null;
    };
    const initialCache = cacheUsage(first);
    const followupCache = eligible.slice(1).map(cacheUsage).filter(Boolean);
    const followupWrite = followupCache.reduce((sum, r) => sum + r.firstWrite, 0);
    const followupRead = followupCache.reduce((sum, r) => sum + r.firstRead, 0);
    for (const counts of totals) {
      counts.mature++;
      counts.turns += eligible.length;
      counts.revise += revise.length;
      counts.handoverRevises += handoverRevises.length;
      counts.handoverRevisesSq += handoverRevises.length ** 2;
      counts.firstVerdicts += Number(Boolean(firstVerdict));
      counts.firstPass += Number(firstVerdict?.result.status === "pass");
      counts.measuredCacheTurns += Number(Boolean(initialCache));
      counts.firstWriteTokens += initialCache?.firstWrite ?? 0;
      counts.firstReadTokens += initialCache?.firstRead ?? 0;
      counts.measuredFollowupCacheTurns += followupCache.length;
      counts.followupWriteTokens += followupWrite;
      counts.followupReadTokens += followupRead;
      if (initialCache) {
        addSample(counts.samples.initial, initialCache);
        addSample(counts.samples.initialSession, initialCache, sessionBandOf(initialCache.otherSessionSeconds));
      }
      for (const u of followupCache) {
        addSample(counts.samples.followup, u);
        addSample(counts.samples.followupSession, u, sessionBandOf(u.otherSessionSeconds));
      }
      if (!merged) continue;
      counts.merged++;
      counts.mergeHours += (merge.at - time(first)) / 36e5;
      if (eligible.every((r) => usage.has(r.run) && Date.parse(r.times?.ended) <= end)) {
        counts.completeCostPrs++;
        counts.completeCostUsd += eligible.reduce((sum, r) => sum + usage.get(r.run).usd, 0);
      }
    }
  }
  return {
    version: VERSION, layoutVersion: LAYOUT_VERSION, since: new Date(since).toISOString(),
    asOf: new Date(now).toISOString(), followUpHours: FOLLOW_UP_HOURS, target: targetStatus(groups), ...summarizeGroups(groups),
    strata: [...strata].map(([key, group]) => ({ configuration: JSON.parse(key), ...summarizeGroups(group) })),
  };
}
