// Eva intervention and recovery collector: derives human-decision load and automatic-recovery measures from one
// delivery snapshot (workflow/spec/report.md, "Intervention and recovery").
// Pure and offline: it imports no engine code, makes no network call and writes nothing outside the Eva store.
import { parseInstant } from "./snapshot.mjs";

export const DETECTOR_ID = "intervention";
export const DETECTOR_VERSION = "1.0";
export const DEFAULT_HORIZON_MS = 24 * 60 * 60 * 1000;

const FAILED_STATES = new Set(["failed", "cancelled", "no_report", "error"]);
const SUCCESS_STATES = new Set(["done", "completed", "reported"]);
const FAILED_RESULTS = new Set(["failed", "no_report", "cancelled", "error"]);
const STALL_RECOVERY_CLASSES = new Set(["auto", "quota", "retry", "manual-retry", "maintainer"]);
const STALL_AUTO_CLASSES = new Set(["auto", "quota", "retry"]);

const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const rate = (n, d) => (d > 0 ? n / d : null);
const newBuckets = () => ({ total: 0, person: 0, automatic: 0, dismissed: 0, open: 0, unknownActor: 0, unattributed: 0 });

export function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function p90(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)];
}

function isFailedRun(r) {
  if (!r) return false;
  if (typeof r.state === "string" && FAILED_STATES.has(r.state)) return true;
  if (typeof r.result?.status === "string" && FAILED_RESULTS.has(r.result.status)) return true;
  return false;
}

function isSuccessfulRun(r) {
  if (!r || typeof r.state !== "string") return false;
  if (!SUCCESS_STATES.has(r.state)) return false;
  if (typeof r.result?.status === "string" && FAILED_RESULTS.has(r.result.status)) return false;
  return true;
}

function isUnknownOutcomeRun(r) {
  if (!r) return true;
  if (r.state == null || r.state === "unknown") return true;
  if (FAILED_STATES.has(r.state) || SUCCESS_STATES.has(r.state)) return false;
  // Non-terminal states (admitted, running, waiting) with no end time have no known outcome yet.
  return r.times?.ended == null;
}

function runEndMs(r) {
  return parseInstant(r.times?.ended)
    ?? parseInstant(r.times?.reported)
    ?? parseInstant(r.times?.updated)
    ?? parseInstant(r.times?.admitted);
}

function buildResolvers(runs, merged) {
  const prToIssue = new Map();
  const runToIssue = new Map();
  const runsById = new Map();
  for (const m of merged) {
    if (posInt(m?.pr) && posInt(m?.issue)) prToIssue.set(m.pr, m.issue);
  }
  for (const r of runs) {
    if (!r || typeof r.run !== "string") continue;
    runsById.set(r.run, r);
    const issue = posInt(r.ref?.issue);
    const pr = posInt(r.ref?.pr);
    if (pr && issue && !prToIssue.has(pr)) prToIssue.set(pr, issue);
  }
  for (const r of runs) {
    if (!r || typeof r.run !== "string") continue;
    const issue = posInt(r.ref?.issue) ?? (posInt(r.ref?.pr) ? prToIssue.get(r.ref.pr) ?? null : null);
    if (issue) runToIssue.set(r.run, issue);
  }

  function resolveIssue({ issue = null, pr = null, target = null, run = null, key = null } = {}) {
    if (posInt(issue)) return issue;
    if (posInt(pr) && prToIssue.has(pr)) return prToIssue.get(pr);
    if (typeof target === "string") {
      const im = /^issue-(\d+)$/.exec(target);
      if (im) return Number(im[1]);
      const pm = /^pr-(\d+)$/.exec(target);
      if (pm) return prToIssue.get(Number(pm[1])) ?? null;
    }
    if (typeof run === "string") {
      if (runToIssue.has(run)) return runToIssue.get(run);
      const bm = /^binding:(\d+)$/.exec(run);
      if (bm) return Number(bm[1]);
    }
    if (typeof key === "string") {
      const ik = /(?:^|:)issue-(\d+)(?:$|:|@)/.exec(key);
      if (ik) return Number(ik[1]);
      const pk = /(?:^|:)pr-(\d+)(?:$|:|@)/.exec(key);
      if (pk) return prToIssue.get(Number(pk[1])) ?? null;
      const sk = /^(?:implementer|orphan):(\d+)(?:$|@)/.exec(key);
      if (sk) return Number(sk[1]);
    }
    return null;
  }

  return { prToIssue, runToIssue, runsById, resolveIssue };
}

function dedupeEvents(rawEvents, since, until, take) {
  const seen = new Set();
  const out = [];
  for (const ev of rawEvents) {
    if (take && !take()) break;
    if (!ev || typeof ev !== "object") continue;
    const atMs = parseInstant(ev.at);
    if (atMs == null || atMs < since || atMs >= until) continue;
    const canon = JSON.stringify(ev);
    if (seen.has(canon)) continue;
    seen.add(canon);
    out.push({ ...ev, atMs });
  }
  out.sort((a, b) => a.atMs - b.atMs || String(a.kind).localeCompare(String(b.kind)) || String(a.id ?? "").localeCompare(String(b.id ?? "")));
  return out;
}

function measureDecisionCards(decisions, events, since, until, resolveIssue, admittedSet) {
  const byId = new Map();
  const supersedeLinks = new Map(); // olderId -> newerId

  for (const d of decisions) {
    if (!d || typeof d.id !== "string") continue;
    const atMs = parseInstant(d.at);
    if (atMs == null || atMs >= until) continue;
    const ansMs = d.answer?.at != null ? parseInstant(d.answer.at) : null;
    const closedMs = d.closedAt != null ? parseInstant(d.closedAt) : null;
    const ansInWindow = d.answer != null && (ansMs == null || ansMs < until);
    const closedInWindow = closedMs != null && closedMs < until;
    let status = d.status ?? "open";
    if (!ansInWindow && (status === "answered" || status === "applied")) status = "open";
    if (!closedInWindow && (status === "dismissed" || status === "superseded")) status = "open";
    const supersededBy = closedInWindow && typeof d.supersededBy === "string" ? d.supersededBy : null;
    if (supersededBy) supersedeLinks.set(d.id, supersededBy);
    byId.set(d.id, {
      id: d.id,
      kind: d.kind ?? null,
      key: d.key ?? null,
      target: d.target ?? null,
      issue: resolveIssue({ issue: d.ref?.issue, pr: d.ref?.pr, target: d.target, key: d.key }),
      status,
      atMs,
      ansMs: ansInWindow ? ansMs : null,
      closedMs: closedInWindow ? closedMs : null,
      supersededBy,
      answer: ansInWindow ? d.answer : null,
      fromRecord: true,
      touchedInWindow: (atMs >= since && atMs < until)
        || (ansInWindow && ansMs != null && ansMs >= since)
        || (closedInWindow && closedMs >= since),
    });
  }

  for (const ev of events) {
    if (ev.kind === "decision") {
      if (!ev.id) continue;
      if (Array.isArray(ev.supersedes)) {
        for (const oldId of ev.supersedes) {
          if (typeof oldId === "string" && oldId !== ev.id) supersedeLinks.set(oldId, ev.id);
        }
      }
      const cur = byId.get(ev.id);
      if (cur) {
        cur.touchedInWindow = true;
        if (cur.issue == null) cur.issue = resolveIssue({ issue: ev.issue, pr: ev.pr, target: ev.target, run: ev.run, key: ev.key });
        if (!cur.key && ev.key) cur.key = ev.key;
      } else {
        byId.set(ev.id, {
          id: ev.id,
          kind: ev.decisionKind ?? null,
          key: ev.key ?? null,
          target: ev.target ?? null,
          issue: resolveIssue({ issue: ev.issue, pr: ev.pr, target: ev.target, run: ev.run, key: ev.key }),
          status: "open",
          atMs: ev.atMs,
          ansMs: null,
          closedMs: null,
          supersededBy: null,
          answer: null,
          fromRecord: false,
          touchedInWindow: true,
        });
      }
    } else if (ev.kind === "decision.answer") {
      if (!ev.id) continue;
      let cur = byId.get(ev.id);
      if (!cur) {
        cur = {
          id: ev.id,
          kind: ev.decisionKind ?? null,
          key: ev.key ?? null,
          target: ev.target ?? null,
          issue: resolveIssue({ issue: ev.issue, pr: ev.pr, target: ev.target, run: ev.run, key: ev.key }),
          status: "answered",
          atMs: ev.atMs,
          ansMs: ev.atMs,
          closedMs: null,
          supersededBy: null,
          answer: { option: ev.option ?? null, at: ev.at, actor: "unknown" },
          fromRecord: false,
          touchedInWindow: true,
        };
        byId.set(ev.id, cur);
      } else {
        cur.touchedInWindow = true;
        // Without a decision record, never attribute an answer to a person (supervisor may use maintainer login).
        if (!cur.fromRecord) {
          cur.status = "answered";
          cur.ansMs = ev.atMs;
          cur.answer = { option: ev.option ?? null, at: ev.at, actor: "unknown" };
        }
      }
    } else if (ev.kind === "decision.reopened") {
      const cur = ev.id ? byId.get(ev.id) : null;
      if (cur) {
        cur.touchedInWindow = true;
        if (!cur.fromRecord) {
          cur.status = "open";
          cur.ansMs = null;
          cur.answer = null;
        }
      }
    } else if (ev.kind === "decision.applied") {
      const cur = ev.id ? byId.get(ev.id) : null;
      if (cur) {
        cur.touchedInWindow = true;
        if (!cur.fromRecord) cur.status = "applied";
      }
    } else if (ev.kind === "decision.dismissed") {
      const ids = Array.isArray(ev.ids) && ev.ids.length ? ev.ids : ev.id ? [ev.id] : [];
      for (const id of ids) {
        const cur = byId.get(id);
        if (cur) {
          cur.touchedInWindow = true;
          if (!cur.fromRecord) {
            cur.status = "dismissed";
            cur.closedMs = ev.atMs;
          }
        }
      }
    }
  }

  // Apply supersede links so event-only superseded cards inherit their successor.
  for (const [oldId, newId] of supersedeLinks.entries()) {
    const old = byId.get(oldId);
    if (!old) continue;
    if (!old.supersededBy) old.supersededBy = newId;
    if (!old.fromRecord && old.status === "open") old.status = "superseded";
  }

  function resolveSuccessor(card) {
    let cur = card;
    const seen = new Set([cur.id]);
    while (cur.supersededBy && byId.has(cur.supersededBy) && !seen.has(cur.supersededBy)) {
      seen.add(cur.supersededBy);
      cur = byId.get(cur.supersededBy);
    }
    return cur;
  }

  // Merge each superseded card into its terminal successor's (issue, key) group.
  const groups = new Map();
  for (const d of byId.values()) {
    const root = resolveSuccessor(d);
    if (!d.touchedInWindow && d.status !== "open" && !root.touchedInWindow && root.status !== "open") continue;
    const gKey = `${root.issue ?? "unattributed"}\0${root.key ?? root.id}`;
    if (!groups.has(gKey)) groups.set(gKey, { issue: root.issue, list: [] });
    groups.get(gKey).list.push(d);
  }

  const counts = newBuckets();
  const entries = [];
  let personInAdmitted = 0;
  let personOutsideAdmitted = 0;

  for (const { issue, list } of groups.values()) {
    list.sort((a, b) => a.atMs - b.atMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const first = list[0];
    counts.total++;
    if (issue == null) {
      counts.unattributed++;
      entries.push({ kind: "decision", id: first.id, issue: null, outcome: "unattributed", at: new Date(first.atMs).toISOString(), run: null });
      continue;
    }
    // If any card in the group required a person's answer, count the group as person.
    const personCard = list.find((d) => (d.status === "answered" || d.status === "applied") && d.answer?.actor === "person");
    if (personCard) {
      counts.person++;
      if (admittedSet.has(issue)) personInAdmitted++;
      else personOutsideAdmitted++;
      entries.push({ kind: "decision", id: personCard.id, issue, outcome: "person", at: new Date(first.atMs).toISOString(), run: null });
      continue;
    }
    const active = [...list].reverse().find((d) => d.status !== "superseded") ?? list[list.length - 1];
    let outcome = "unknownActor";
    if (active.status === "answered" || active.status === "applied") {
      const actor = active.answer?.actor ?? "unknown";
      outcome = actor === "agent" || actor === "engine" ? "automatic" : "unknownActor";
    } else if (active.status === "dismissed" || active.status === "superseded") {
      outcome = "dismissed";
    } else if (active.status === "open") {
      outcome = "open";
    }
    counts[outcome]++;
    entries.push({ kind: "decision", id: active.id, issue, outcome, at: new Date(first.atMs).toISOString(), run: null });
  }
  return { counts, personInAdmitted, personOutsideAdmitted, entries };
}

function measurePermissionAsks(events, resolveIssue, admittedSet) {
  const byReq = new Map();
  for (const ev of events) {
    if (ev.kind !== "permission" && ev.kind !== "permission.answer" && ev.kind !== "permission.resolved" && ev.kind !== "permission.timeout") continue;
    const reqKey = `${ev.run ?? "no-run"}\0${ev.id ?? ev.at}`;
    const issue = resolveIssue({ issue: ev.issue, pr: ev.pr, target: ev.target, run: ev.run });
    let cur = byReq.get(reqKey);
    if (!cur) {
      cur = { id: ev.id ?? null, run: ev.run ?? null, atMs: ev.atMs, issue, outcome: "open", answered: false };
      byReq.set(reqKey, cur);
    } else {
      if (cur.issue == null && issue != null) cur.issue = issue;
      if (ev.atMs < cur.atMs) cur.atMs = ev.atMs;
    }

    if (ev.kind === "permission.answer") {
      cur.answered = true;
      if (ev.resolutionClass === "maintainer") cur.outcome = "person";
      else if (ev.resolutionClass === "supervisor") cur.outcome = "automatic";
      else cur.outcome = "unknownActor";
    } else if (ev.kind === "permission" && ev.resolutionClass === "broker") {
      if (!cur.answered) cur.outcome = "automatic";
    } else if (ev.kind === "permission.resolved") {
      if (!cur.answered) {
        if (ev.resolutionClass === "broker") cur.outcome = "automatic";
        else if (ev.resolutionClass === "vanished" || ev.resolutionClass === "archived" || ev.resolutionClass === "covered") cur.outcome = "dismissed";
        else cur.outcome = "unknownActor";
      }
    }
    // `permission` (pending) and `permission.timeout` keep outcome as "open" unless already resolved.
  }

  const counts = newBuckets();
  const entries = [];
  let personInAdmitted = 0;
  let personOutsideAdmitted = 0;
  for (const item of byReq.values()) {
    counts.total++;
    if (item.issue == null) {
      counts.unattributed++;
      entries.push({ kind: "permission", id: item.id, issue: null, outcome: "unattributed", at: new Date(item.atMs).toISOString(), run: item.run });
      continue;
    }
    counts[item.outcome]++;
    if (item.outcome === "person") {
      if (admittedSet.has(item.issue)) personInAdmitted++;
      else personOutsideAdmitted++;
    }
    entries.push({ kind: "permission", id: item.id, issue: item.issue, outcome: item.outcome, at: new Date(item.atMs).toISOString(), run: item.run });
  }
  return { counts, personInAdmitted, personOutsideAdmitted, entries };
}

function measureRecovery(runs, events, since, until, horizonMs, runsById, resolveIssue) {
  const matureCutoff = until - horizonMs;
  const episodes = [];
  const activeStalls = new Map(); // key -> episode
  const retryEvents = [];

  for (const ev of events) {
    if (ev.kind === "stall") {
      const issue = resolveIssue({ issue: ev.issue, pr: ev.pr, target: ev.target, run: ev.run, key: ev.key });
      if (!ev.key && issue == null) {
        episodes.push({ kind: "stall", key: null, issue: null, failureClass: null, startMs: ev.atMs, autoAttempt: false, manualAttempt: false, recoveredAt: null, closedWithoutRecovery: false, missingKey: true });
        continue;
      }
      const stallKey = ev.key ?? `issue:${issue}`;
      if (activeStalls.has(stallKey)) continue; // refreshed stall while still active
      const ep = { kind: "stall", key: stallKey, issue, failureClass: `stall:${stallKey}`, startMs: ev.atMs, endedAt: null, autoAttempt: false, manualAttempt: false, recoveredAt: null, closedWithoutRecovery: false, missingKey: false };
      activeStalls.set(stallKey, ep);
      episodes.push(ep);
    } else if (ev.kind === "stall.cleared") {
      const ep = ev.key ? activeStalls.get(ev.key) : null;
      if (ep) {
        ep.endedAt = ev.atMs;
        if (STALL_RECOVERY_CLASSES.has(ev.reasonClass)) {
          ep.recoveredAt = ev.atMs;
          if (STALL_AUTO_CLASSES.has(ev.reasonClass)) ep.autoAttempt = true;
          else if (ev.reasonClass === "manual-retry") ep.manualAttempt = true;
        } else {
          ep.closedWithoutRecovery = true;
        }
        activeStalls.delete(ep.key);
      }
    } else if (ev.kind === "stall.resolved") {
      const issue = resolveIssue({ issue: ev.issue, pr: ev.pr, target: ev.target, run: ev.run, key: ev.key });
      let ep = ev.key ? activeStalls.get(ev.key) : null;
      if (!ep && issue != null) {
        for (const cand of activeStalls.values()) {
          if (cand.issue === issue) {
            ep = cand;
            break;
          }
        }
      }
      if (ep) {
        ep.endedAt = ev.atMs;
        ep.recoveredAt = ev.atMs;
        ep.autoAttempt = true;
        activeStalls.delete(ep.key);
      }
    } else if (ev.kind === "run.retry") {
      retryEvents.push(ev);
    }
  }

  // Dedupe manual run.retry events by run id (keeping earliest retry per run).
  const retryByRun = new Map();
  for (const rev of retryEvents) {
    const key = rev.run ?? `anon:${rev.at}`;
    if (!retryByRun.has(key)) retryByRun.set(key, rev);
  }

  // Mark stall episodes that received a manual run.retry for the same issue while stalled.
  for (const rev of retryByRun.values()) {
    const r = rev.run ? runsById.get(rev.run) : null;
    const issue = resolveIssue({ issue: rev.issue ?? r?.ref?.issue, pr: rev.pr ?? r?.ref?.pr, run: rev.run });
    if (issue == null) continue;
    for (const ep of episodes) {
      if (ep.kind !== "stall" || ep.issue !== issue) continue;
      const end = ep.recoveredAt ?? Math.min(until, ep.startMs + horizonMs);
      if (rev.atMs >= ep.startMs && rev.atMs <= end) ep.manualAttempt = true;
    }
  }

  const parsedRuns = runs
    .filter((r) => r && typeof r.run === "string")
    .map((r) => ({ r, admittedMs: parseInstant(r.times?.admitted), endMs: runEndMs(r) }))
    .filter((x) => x.admittedMs != null)
    .sort((a, b) => a.admittedMs - b.admittedMs);

  const handledRunIds = new Set();

  function evaluateRunFailure({ runId, r, startMs, retryAtMs, isManual }) {
    const issue = resolveIssue({ issue: r?.ref?.issue, pr: r?.ref?.pr, run: runId });
    const role = r?.role ?? null;
    const missingAttr = !r || issue == null || role == null;
    const horizonEnd = Math.min(until, startMs + horizonMs);
    const later = missingAttr
      ? []
      : parsedRuns.filter((x) => {
        if (x.r.run === runId) return false;
        if (resolveIssue({ issue: x.r.ref?.issue, pr: x.r.ref?.pr }) !== issue) return false;
        if (x.r.role !== role) return false;
        if (x.admittedMs < retryAtMs || x.admittedMs > horizonEnd) return false;
        if (!isManual && Number.isSafeInteger(r.attempt) && Number.isSafeInteger(x.r.attempt)) {
          return x.r.attempt > r.attempt;
        }
        return true;
      });

    const ep = {
      kind: isManual ? "run.retry" : "run.failure",
      key: runId ?? null,
      issue,
      role,
      failureClass: role ? `run:${role}` : null,
      startMs,
      autoAttempt: !isManual && later.length > 0,
      manualAttempt: isManual,
      recoveredAt: null,
      closedWithoutRecovery: false,
      missingOutcome: missingAttr,
    };

    if (!ep.missingOutcome && startMs < matureCutoff) {
      let recoveredAt = null;
      let hasUnknown = false;
      for (const x of later) {
        if (isSuccessfulRun(x.r)) {
          if (x.endMs != null && x.endMs <= startMs + horizonMs && x.endMs < until) {
            recoveredAt = x.endMs;
            break;
          }
        } else if (isUnknownOutcomeRun(x.r)) {
          hasUnknown = true;
        }
      }
      if (recoveredAt != null) ep.recoveredAt = recoveredAt;
      else if (hasUnknown) ep.missingOutcome = true;
    }
    return ep;
  }

  // Run failures from run records (captures automatic engine retries via attempt progression and unretried failures).
  for (const x of parsedRuns) {
    if (!isFailedRun(x.r)) continue;
    const startMs = x.endMs ?? x.admittedMs;
    if (startMs < since || startMs >= until) continue;
    handledRunIds.add(x.r.run);
    const rev = retryByRun.get(x.r.run) ?? null;
    const isManual = Boolean(rev);
    const retryAtMs = rev ? rev.atMs : startMs;
    episodes.push(evaluateRunFailure({ runId: x.r.run, r: x.r, startMs, retryAtMs, isManual }));
  }

  // Manual run.retry events whose run record is missing or ended before `since`.
  for (const rev of retryByRun.values()) {
    if (rev.run && handledRunIds.has(rev.run)) continue;
    const r = rev.run ? runsById.get(rev.run) ?? null : null;
    episodes.push(evaluateRunFailure({ runId: rev.run ?? null, r, startMs: rev.atMs, retryAtMs: rev.atMs, isManual: true }));
  }

  // Classify every episode into immature, closedWithoutRecovery, recovered, unrecovered or unknown.
  let mature = 0;
  let immature = 0;
  let recovered = 0;
  let unrecovered = 0;
  let unknown = 0;
  let closedWithoutRecovery = 0;
  let autoAttempts = 0;
  let manualAttempts = 0;
  const durations = [];

  for (const ep of episodes) {
    if (ep.autoAttempt) autoAttempts++;
    if (ep.manualAttempt) manualAttempts++;
    if (ep.startMs >= matureCutoff) {
      ep.outcome = "immature";
      immature++;
      continue;
    }
    mature++;
    if (ep.kind === "stall") {
      if (ep.missingKey) {
        ep.outcome = "unknown";
        unknown++;
      } else if (ep.closedWithoutRecovery) {
        ep.outcome = "closedWithoutRecovery";
        closedWithoutRecovery++;
      } else if (ep.recoveredAt != null && ep.recoveredAt <= ep.startMs + horizonMs && ep.recoveredAt < until) {
        ep.outcome = "recovered";
        recovered++;
        durations.push(Math.max(0, ep.recoveredAt - ep.startMs));
      } else {
        ep.outcome = "unrecovered";
        unrecovered++;
      }
    } else if (ep.recoveredAt != null) {
      ep.outcome = "recovered";
      recovered++;
      durations.push(Math.max(0, ep.recoveredAt - ep.startMs));
    } else if (ep.missingOutcome) {
      ep.outcome = "unknown";
      unknown++;
    } else {
      ep.outcome = "unrecovered";
      unrecovered++;
    }
  }

  // Recurrence: same (issue, failureClass) again within horizonMs after recovery.
  // Only recovered episodes with a complete recurrence window (recoveredAt + horizonMs <= until) enter the denominator.
  const byClass = new Map();
  for (const ep of episodes) {
    if (ep.issue == null || !ep.failureClass) continue;
    const k = `${ep.issue}\0${ep.failureClass}`;
    if (!byClass.has(k)) byClass.set(k, []);
    byClass.get(k).push(ep);
  }
  for (const list of byClass.values()) list.sort((a, b) => a.startMs - b.startMs);

  let repeated = 0;
  let recurrenceMature = 0;
  let recurrenceImmature = 0;
  for (const ep of episodes) {
    ep.repeated = false;
    if (ep.outcome !== "recovered" || ep.issue == null || !ep.failureClass) continue;
    if (ep.recoveredAt + horizonMs > until) {
      recurrenceImmature++;
      continue;
    }
    recurrenceMature++;
    const list = byClass.get(`${ep.issue}\0${ep.failureClass}`) ?? [];
    const recurred = list.some((other) => other !== ep && other.startMs > ep.recoveredAt && other.startMs <= ep.recoveredAt + horizonMs && other.startMs < until);
    if (recurred) {
      ep.repeated = true;
      repeated++;
    }
  }

  const knownMature = recovered + unrecovered;
  const totalFailures = episodes.length;
  const episodeList = episodes
    .map((ep) => ({
      kind: ep.kind,
      issue: ep.issue ?? null,
      failureClass: ep.failureClass ?? null,
      outcome: ep.outcome,
      startAt: new Date(ep.startMs).toISOString(),
      endedAt: (ep.endedAt ?? ep.recoveredAt) != null ? new Date(ep.endedAt ?? ep.recoveredAt).toISOString() : null,
      recoveredAt: ep.recoveredAt != null ? new Date(ep.recoveredAt).toISOString() : null,
      run: ep.kind === "stall" ? null : (ep.key ?? null),
      repeated: ep.repeated,
    }))
    .sort((a, b) =>
      (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : 0)
      || (a.issue ?? 0) - (b.issue ?? 0)
      || String(a.failureClass ?? "").localeCompare(String(b.failureClass ?? ""))
      || String(a.run ?? "").localeCompare(String(b.run ?? "")));

  return {
    failures: totalFailures,
    mature,
    immature,
    unknown,
    closedWithoutRecovery,
    attempts: { count: autoAttempts, denominator: totalFailures, rate: rate(autoAttempts, totalFailures) },
    manualAttempts: { count: manualAttempts, denominator: totalFailures, rate: rate(manualAttempts, totalFailures) },
    recovered: { count: recovered, denominator: knownMature, rate: rate(recovered, knownMature) },
    unrecovered: { count: unrecovered, denominator: knownMature, rate: rate(unrecovered, knownMature) },
    durationMs: { count: durations.length, median: median(durations), p90: p90(durations) },
    repeatedFailures: { count: repeated, denominator: recurrenceMature, rate: rate(repeated, recurrenceMature), immature: recurrenceImmature },
    episodes: episodeList,
  };
}

export function measureIntervention(snapshot, { horizonMs = DEFAULT_HORIZON_MS, take = null } = {}) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("a snapshot is required");
  const since = parseInstant(snapshot.window?.since);
  const until = parseInstant(snapshot.window?.until ?? snapshot.cutoff);
  if (since == null || until == null || since >= until) throw new Error("snapshot window must have valid since < until");
  if (typeof horizonMs !== "number" || !Number.isFinite(horizonMs) || horizonMs < 0) throw new Error("horizonMs must be a non-negative finite number");

  const rawRuns = Array.isArray(snapshot.runs) ? snapshot.runs : [];
  const rawMerged = Array.isArray(snapshot.merged) ? snapshot.merged : [];
  const rawEvents = Array.isArray(snapshot.events) ? snapshot.events : [];
  const rawDecisions = Array.isArray(snapshot.decisions) ? snapshot.decisions : [];

  const runs = [];
  for (const r of rawRuns) {
    if (take && !take()) break;
    runs.push(r);
  }
  const decisions = [];
  for (const d of rawDecisions) {
    if (take && !take()) break;
    decisions.push(d);
  }
  const events = dedupeEvents(rawEvents, since, until, take);

  const admittedSet = new Set();
  for (const r of runs) {
    const admittedMs = parseInstant(r?.times?.admitted);
    const issue = posInt(r?.ref?.issue);
    if (issue && admittedMs != null && admittedMs >= since && admittedMs < until) admittedSet.add(issue);
  }
  const admittedIssues = admittedSet.size;

  const { runsById, resolveIssue } = buildResolvers(runs, rawMerged);
  const cardRes = measureDecisionCards(decisions, events, since, until, resolveIssue, admittedSet);
  const permRes = measurePermissionAsks(events, resolveIssue, admittedSet);
  const decisionCards = cardRes.counts;
  const permissionAsks = permRes.counts;
  const personInAdmitted = cardRes.personInAdmitted + permRes.personInAdmitted;
  const personOutsideAdmitted = cardRes.personOutsideAdmitted + permRes.personOutsideAdmitted;

  const totals = {
    total: decisionCards.total + permissionAsks.total,
    person: decisionCards.person + permissionAsks.person,
    automatic: decisionCards.automatic + permissionAsks.automatic,
    dismissed: decisionCards.dismissed + permissionAsks.dismissed,
    open: decisionCards.open + permissionAsks.open,
    unknownActor: decisionCards.unknownActor + permissionAsks.unknownActor,
    unattributed: decisionCards.unattributed + permissionAsks.unattributed,
  };

  const decisionEntries = [...cardRes.entries, ...permRes.entries].sort((a, b) =>
    (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)
    || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0)
    || (a.issue ?? 0) - (b.issue ?? 0)
    || String(a.id ?? "").localeCompare(String(b.id ?? ""))
    || String(a.run ?? "").localeCompare(String(b.run ?? "")));

  // The admitted issues grouped by the origin, size and domain of their merge. An issue with no merge, or with no known value, is "unknown".
  const personIssues = decisionEntries.filter((e) => e.outcome === "person" && e.issue != null && admittedSet.has(e.issue)).map((e) => e.issue);
  const valueOf = (issue, dim) => {
    const v = rawMerged.filter((m) => m?.issue === issue).map((m) => m[dim]).find((x) => typeof x === "string" && x !== "unknown" && x !== "");
    return v ?? "unknown";
  };
  const groups = {};
  for (const dim of ["origin", "size", "domain"]) {
    const values = {};
    let labeled = 0;
    for (const issue of admittedSet) {
      const v = valueOf(issue, dim);
      if (v !== "unknown") labeled++;
      values[v] ??= { admittedIssues: 0, person: 0, perAdmittedIssue: null };
      values[v].admittedIssues++;
    }
    for (const issue of personIssues) values[valueOf(issue, dim)].person++;
    for (const g of Object.values(values)) g.perAdmittedIssue = rate(g.person, g.admittedIssues);
    groups[dim] = { coverage: { labeled, unknown: admittedIssues - labeled }, values: Object.fromEntries(Object.entries(values).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) };
  }

  return {
    detector: { id: DETECTOR_ID, version: DETECTOR_VERSION },
    window: { since: new Date(since).toISOString(), until: new Date(until).toISOString(), horizonMs },
    input: { kind: snapshot.kind ?? "eva.snapshot", v: snapshot.v ?? 1, revision: snapshot.revision ?? null },
    decisions: {
      admittedIssues,
      admittedIssueIds: [...admittedSet].sort((a, b) => a - b),
      personRequired: {
        count: personInAdmitted,
        denominator: admittedIssues,
        perAdmittedIssue: rate(personInAdmitted, admittedIssues),
        outsideAdmitted: personOutsideAdmitted,
      },
      totals,
      groups,
      decisionCards,
      permissionAsks,
      entries: decisionEntries,
    },
    recovery: measureRecovery(runs, events, since, until, horizonMs, runsById, resolveIssue),
  };
}

// Eva collector factory for scripts/eva/run.mjs (runCollectors).
export function interventionCollector({ snapshot, horizonMs = DEFAULT_HORIZON_MS } = {}) {
  return {
    id: DETECTOR_ID,
    version: DETECTOR_VERSION,
    run(ctx) {
      return measureIntervention(snapshot, {
        horizonMs,
        take: () => {
          if (ctx.signal?.aborted) return false;
          return ctx.take();
        },
      });
    },
  };
}
