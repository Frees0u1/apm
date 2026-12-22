// Eva CI recovery tracer: links local CI-fix events, CI-fix implementer runs and merges by issue, revision and time
// (workflow/spec/report.md, "CI recovery").
// Pure and offline: makes no network call, writes no file and imports no engine code.
import { ID, parseInstant, SHA } from "./snapshot.mjs";

export const COLLECTOR_ID = "ci-recovery";
export const CI_RECOVERY_VERSION = 1;

const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const safeId = (v) => (typeof v === "string" && ID.test(v) ? v : null);
const safeSha = (v) => (typeof v === "string" && SHA.test(v) ? v : null);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function sortObjectKeys(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort()) out[k] = obj[k];
  return out;
}

function normalizeEvent(raw) {
  if (!raw || typeof raw !== "object") return null;
  const atMs = parseInstant(raw.at);
  const issue = posInt(raw.issue);
  const head = safeSha(raw.head);
  const failures = safeId(raw.failures);
  if (atMs == null || issue == null || head == null || failures == null) return null;
  return {
    atMs,
    at: new Date(atMs).toISOString(),
    issue,
    pr: posInt(raw.pr),
    head,
    failures,
  };
}

const ACTIVE_RUN_STATES = new Set(["queued", "starting", "running", "waiting"]);

function normalizeRun(raw) {
  if (!raw || typeof raw !== "object") return null;
  const run = safeId(raw.run);
  const role = safeId(raw.role);
  const phase = safeId(raw.phase);
  const state = safeId(raw.state);
  const admittedMs = parseInstant(raw.times?.admitted);
  if (!run || !role || admittedMs == null) return null;
  const startedMs = parseInstant(raw.times?.started);
  const endedMs = parseInstant(raw.times?.ended);
  const status = safeId(raw.result?.status);
  return {
    run,
    role,
    phase,
    state,
    issue: posInt(raw.ref?.issue),
    pr: posInt(raw.ref?.pr),
    admittedMs,
    at: new Date(startedMs ?? admittedMs).toISOString(),
    endedMs,
    ended: endedMs != null ? new Date(endedMs).toISOString() : null,
    status,
  };
}

function normalizeMerge(raw) {
  if (!raw || typeof raw !== "object") return null;
  const atMs = parseInstant(raw.at);
  const pr = posInt(raw.pr);
  if (atMs == null || pr == null) return null;
  return {
    atMs,
    at: new Date(atMs).toISOString(),
    pr,
    issue: posInt(raw.issue),
    sha: safeSha(raw.sha),
  };
}

function makeAmbiguous(reason, { issue = null, pr = null, at = null, head = null, failures = null, run = null, phase = null } = {}) {
  return { reason, issue, pr, at, head, failures, run, phase };
}

function detectOverlappingCiFixRuns(ciFixRuns) {
  const overlapping = new Set();
  for (let i = 0; i < ciFixRuns.length; i++) {
    const a = ciFixRuns[i];
    const aActive = a.endedMs == null && ACTIVE_RUN_STATES.has(a.state);
    for (let j = i + 1; j < ciFixRuns.length; j++) {
      const b = ciFixRuns[j];
      if (aActive || (a.endedMs != null && b.admittedMs < a.endedMs)) {
        overlapping.add(a.run);
        overlapping.add(b.run);
      }
    }
  }
  return overlapping;
}

function runTrace(rawCiEvents, rawRuns, rawMerged, meta) {
  const nonCiWork = { revise: 0, reviewFix: 0, reviewer: 0, verifier: 0 };
  const coverage = {
    eventsRead: 0,
    runsRead: 0,
    matched: 0,
    ambiguous: 0,
    ambiguousByReason: {},
    unknown: 0,
  };

  const eventsByIssue = new Map();
  for (const raw of rawCiEvents) {
    const ev = normalizeEvent(raw);
    if (!ev) {
      coverage.unknown++;
      continue;
    }
    coverage.eventsRead++;
    if (!eventsByIssue.has(ev.issue)) eventsByIssue.set(ev.issue, []);
    eventsByIssue.get(ev.issue).push(ev);
  }

  const impRunsByIssue = new Map();
  const ambiguous = [];
  const pushAmbiguous = (rec) => {
    ambiguous.push(rec);
    coverage.ambiguous++;
    coverage.ambiguousByReason[rec.reason] = (coverage.ambiguousByReason[rec.reason] ?? 0) + 1;
  };

  for (const raw of rawRuns) {
    const r = normalizeRun(raw);
    if (!r) continue;
    if (r.role === "reviewer") {
      nonCiWork.reviewer++;
      continue;
    }
    if (r.role === "verifier") {
      nonCiWork.verifier++;
      continue;
    }
    if (r.role !== "implementer") continue;
    if (r.phase === "revise") nonCiWork.revise++;
    else if (r.phase === "review-fix") nonCiWork.reviewFix++;
    if (r.phase === "ci-fix") coverage.runsRead++;
    if (r.issue == null) {
      if (r.phase === "ci-fix") {
        pushAmbiguous(makeAmbiguous("missing-ci-event", { pr: r.pr, at: r.at, run: r.run, phase: r.phase }));
      }
      continue;
    }
    if (!impRunsByIssue.has(r.issue)) impRunsByIssue.set(r.issue, []);
    impRunsByIssue.get(r.issue).push(r);
  }

  const merges = [];
  for (const raw of rawMerged) {
    const m = normalizeMerge(raw);
    if (m) merges.push(m);
  }
  merges.sort((a, b) => a.atMs - b.atMs || a.pr - b.pr || cmpStr(a.sha ?? "", b.sha ?? ""));

  const issueSet = new Set(eventsByIssue.keys());
  for (const [issue, list] of impRunsByIssue) {
    if (list.some((r) => r.phase === "ci-fix")) issueSet.add(issue);
  }
  const issues = [...issueSet].sort((a, b) => a - b);

  const chains = [];
  let initialFailureCount = 0;
  let rerunCount = 0;
  let repairCount = 0;

  for (const issue of issues) {
    const events = (eventsByIssue.get(issue) ?? []).sort(
      (a, b) => a.atMs - b.atMs || cmpStr(a.head, b.head) || cmpStr(a.failures, b.failures),
    );
    const impRuns = (impRunsByIssue.get(issue) ?? []).sort((a, b) => a.admittedMs - b.admittedMs || cmpStr(a.run, b.run));
    const knownPrs = new Set();
    for (const ev of events) if (ev.pr != null) knownPrs.add(ev.pr);
    for (const r of impRuns) if (r.pr != null) knownPrs.add(r.pr);

    const issueMerges = merges.filter((m) => m.issue === issue || (m.issue == null && knownPrs.has(m.pr)));
    const overlappingCiFix = detectOverlappingCiFixRuns(impRuns.filter((r) => r.phase === "ci-fix"));
    const consumedRuns = new Set();

    // Map each event to the first implementer run admitted at or after it (before the next merge for its PR).
    const groupsByRun = new Map();
    const ungrouped = [];
    for (const ev of events) {
      const nextMerge = issueMerges.find((m) => m.atMs > ev.atMs && (ev.pr == null || m.pr === ev.pr)) ?? null;
      const nextRun =
        impRuns.find(
          (r) =>
            r.admittedMs >= ev.atMs &&
            (!nextMerge || r.admittedMs <= nextMerge.atMs) &&
            (ev.pr == null || r.pr == null || r.pr === ev.pr),
        ) ?? null;
      if (nextRun) {
        if (!groupsByRun.has(nextRun.run)) groupsByRun.set(nextRun.run, { run: nextRun, events: [] });
        groupsByRun.get(nextRun.run).events.push(ev);
      } else {
        ungrouped.push(ev);
      }
    }

    const matchedPairs = [];

    for (const { run, events: group } of groupsByRun.values()) {
      consumedRuns.add(run.run);
      if (group.length > 1) {
        for (const ev of group) {
          pushAmbiguous(
            makeAmbiguous("multiple-events-one-turn", {
              issue,
              pr: ev.pr ?? run.pr,
              at: ev.at,
              head: ev.head,
              failures: ev.failures,
              run: run.run,
              phase: run.phase,
            }),
          );
        }
        continue;
      }
      const ev = group[0];
      if (run.phase === "ci-fix") {
        if (overlappingCiFix.has(run.run)) {
          pushAmbiguous(
            makeAmbiguous("overlapping-repair", {
              issue,
              pr: ev.pr ?? run.pr,
              at: ev.at,
              head: ev.head,
              failures: ev.failures,
              run: run.run,
              phase: run.phase,
            }),
          );
        } else {
          matchedPairs.push({ ev, run });
          coverage.matched++;
        }
      } else if (run.phase === "revise" || run.phase === "review-fix") {
        pushAmbiguous(
          makeAmbiguous("stale-head", {
            issue,
            pr: ev.pr ?? run.pr,
            at: ev.at,
            head: ev.head,
            failures: ev.failures,
            run: run.run,
            phase: run.phase,
          }),
        );
      } else {
        pushAmbiguous(
          makeAmbiguous("other-phase-turn", {
            issue,
            pr: ev.pr ?? run.pr,
            at: ev.at,
            head: ev.head,
            failures: ev.failures,
            run: run.run,
            phase: run.phase,
          }),
        );
      }
    }

    for (const ev of ungrouped) {
      const activeRevise =
        impRuns.find(
          (r) =>
            (r.phase === "revise" || r.phase === "review-fix") &&
            r.admittedMs < ev.atMs &&
            (r.endedMs == null || r.endedMs >= ev.atMs),
        ) ?? null;
      if (activeRevise) {
        pushAmbiguous(
          makeAmbiguous("stale-head", {
            issue,
            pr: ev.pr ?? activeRevise.pr,
            at: ev.at,
            head: ev.head,
            failures: ev.failures,
            run: activeRevise.run,
            phase: activeRevise.phase,
          }),
        );
      } else {
        pushAmbiguous(
          makeAmbiguous("missing-ci-run", {
            issue,
            pr: ev.pr,
            at: ev.at,
            head: ev.head,
            failures: ev.failures,
          }),
        );
      }
    }

    for (const r of impRuns) {
      if (r.phase !== "ci-fix" || consumedRuns.has(r.run)) continue;
      const reason = overlappingCiFix.has(r.run) ? "overlapping-repair" : "missing-ci-event";
      pushAmbiguous(makeAmbiguous(reason, { issue, pr: r.pr, at: r.at, run: r.run, phase: r.phase }));
    }

    if (!matchedPairs.length) continue;

    matchedPairs.sort((a, b) => a.ev.atMs - b.ev.atMs || cmpStr(a.ev.head, b.ev.head) || cmpStr(a.ev.failures, b.ev.failures));

    // Group consecutive matched pairs into chains, closing a chain when a matching merge arrives before the next pair.
    const issueChains = [];
    let current = null;
    for (const pair of matchedPairs) {
      const pr = pair.ev.pr ?? pair.run.pr;
      if (current) {
        const splitMerge = issueMerges.find(
          (m) => m.atMs > current.lastEventAtMs && m.atMs <= pair.ev.atMs && (current.pr == null || m.pr === current.pr),
        );
        if (splitMerge) {
          current.merge = splitMerge;
          issueChains.push(current);
          current = null;
        }
      }
      if (!current) {
        current = { issue, pr, pairs: [], lastEventAtMs: pair.ev.atMs, merge: null };
      } else {
        if (current.pr == null && pr != null) current.pr = pr;
        current.lastEventAtMs = pair.ev.atMs;
      }
      current.pairs.push(pair);
    }
    if (current) {
      current.merge =
        issueMerges.find((m) => m.atMs > current.lastEventAtMs && (current.pr == null || m.pr === current.pr)) ?? null;
      issueChains.push(current);
    }

    for (const ch of issueChains) {
      const steps = [];
      let lastHead = null;
      let reruns = 0;
      for (const { ev, run } of ch.pairs) {
        const eventKind = lastHead !== null && ev.head === lastHead ? "rerun" : "initial-failure";
        if (eventKind === "rerun") {
          reruns++;
          rerunCount++;
        } else {
          initialFailureCount++;
        }
        lastHead = ev.head;
        steps.push({ kind: eventKind, at: ev.at, head: ev.head, failures: ev.failures });
        steps.push({ kind: "repair", run: run.run, at: run.at, ended: run.ended, status: run.status });
        repairCount++;
      }

      const firstAtMs = ch.pairs[0].ev.atMs;
      const mergedSuccess = Boolean(ch.merge?.sha && (ch.merge.sha !== lastHead || reruns > 0));
      const outcome = mergedSuccess ? "subsequent-success" : "unresolved";
      const resolvedAt = mergedSuccess ? ch.merge.at : null;
      const elapsedMs = mergedSuccess ? Math.max(0, ch.merge.atMs - firstAtMs) : null;
      const mergedSha = mergedSuccess ? ch.merge.sha : null;
      if (mergedSuccess) {
        steps.push({ kind: "subsequent-success", at: ch.merge.at, sha: ch.merge.sha });
      }
      chains.push({
        issue: ch.issue,
        pr: ch.pr ?? ch.merge?.pr ?? null,
        outcome,
        firstFailureAt: ch.pairs[0].ev.at,
        resolvedAt,
        elapsedMs,
        attempts: ch.pairs.length,
        reruns,
        mergedSha,
        steps,
      });
    }
  }

  chains.sort((a, b) => cmpStr(a.firstFailureAt, b.firstFailureAt) || a.issue - b.issue || (a.pr ?? 0) - (b.pr ?? 0));
  ambiguous.sort(
    (a, b) =>
      cmpStr(a.at ?? "", b.at ?? "") ||
      (a.issue ?? 0) - (b.issue ?? 0) ||
      cmpStr(a.reason, b.reason) ||
      cmpStr(a.run ?? "", b.run ?? "") ||
      cmpStr(a.head ?? "", b.head ?? "") ||
      cmpStr(a.failures ?? "", b.failures ?? ""),
  );

  const affectedIssueSet = new Set();
  const affectedPrSet = new Set();
  const outcomes = { "subsequent-success": 0, unresolved: 0 };
  const attemptCounts = [];
  const elapsedValues = [];
  let repeatedChains = 0;

  for (const ch of chains) {
    affectedIssueSet.add(ch.issue);
    if (ch.pr != null) affectedPrSet.add(ch.pr);
    outcomes[ch.outcome]++;
    attemptCounts.push(ch.attempts);
    if (ch.attempts > 1) repeatedChains++;
    if (ch.elapsedMs != null) elapsedValues.push(ch.elapsedMs);
  }

  coverage.ambiguousByReason = sortObjectKeys(coverage.ambiguousByReason);

  return {
    v: CI_RECOVERY_VERSION,
    kind: "eva.ci-recovery",
    snapshot: meta.revision,
    window: meta.window,
    cutoff: meta.cutoff,
    summary: {
      affectedIssues: affectedIssueSet.size,
      affectedPrs: affectedPrSet.size,
      chains: chains.length,
      outcomes,
      events: {
        "initial-failure": initialFailureCount,
        rerun: rerunCount,
      },
      repairs: repairCount,
      repeatedChains,
      attempts: {
        total: repairCount,
        max: attemptCounts.length ? Math.max(...attemptCounts) : 0,
        median: median(attemptCounts),
      },
      elapsedMs: {
        count: elapsedValues.length,
        median: median(elapsedValues),
        p90: percentile(elapsedValues, 90),
      },
    },
    nonCiWork,
    coverage,
    chains,
    ambiguous,
  };
}

function extractMeta(snapshot) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("a snapshot is required");
  if (snapshot.v != null && snapshot.v !== 1) throw new Error(`unsupported snapshot version: ${snapshot.v}`);
  return {
    revision: safeId(snapshot.revision),
    window:
      snapshot.window && typeof snapshot.window === "object"
        ? {
            since: parseInstant(snapshot.window.since) != null ? new Date(parseInstant(snapshot.window.since)).toISOString() : null,
            until: parseInstant(snapshot.window.until) != null ? new Date(parseInstant(snapshot.window.until)).toISOString() : null,
          }
        : null,
    cutoff: parseInstant(snapshot.cutoff ?? snapshot.window?.until) != null ? new Date(parseInstant(snapshot.cutoff ?? snapshot.window?.until)).toISOString() : null,
  };
}

// Pure offline tracer: reads an eva.snapshot object and returns CI recovery chains, metrics, non-CI work and coverage.
export function traceCiRecovery(snapshot) {
  const meta = extractMeta(snapshot);
  const ciEvents = Array.isArray(snapshot.ciEvents) ? snapshot.ciEvents : [];
  const runs = Array.isArray(snapshot.runs) ? snapshot.runs : [];
  const merged = Array.isArray(snapshot.merged) ? snapshot.merged : [];
  return runTrace(ciEvents, runs, merged, meta);
}

// Eva collector for runCollectors (scripts/eva/run.mjs). Charges one take() per snapshot record read and honors ctx.signal.
export function ciRecoveryCollector({ snapshot } = {}) {
  return {
    id: COLLECTOR_ID,
    version: CI_RECOVERY_VERSION,
    run(ctx) {
      const meta = extractMeta(snapshot);
      if ((snapshot.coverage?.events?.truncated ?? 0) > 0 || (snapshot.coverage?.runs?.truncated ?? 0) > 0) {
        ctx.coverage.truncated++;
      }
      let stopped = false;
      const takeAll = (list) => {
        const out = [];
        for (const item of Array.isArray(list) ? list : []) {
          if (stopped || ctx.signal.aborted) {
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
      const ciEvents = takeAll(snapshot.ciEvents);
      const runs = takeAll(snapshot.runs);
      const merged = takeAll(snapshot.merged);
      return runTrace(ciEvents, runs, merged, meta);
    },
  };
}
