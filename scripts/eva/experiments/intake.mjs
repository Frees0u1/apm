// Eva intake eligibility: pure, offline decision which Phase 1 proposals can go to issue intake
// (workflow/spec/report.md, "Issue intake"). Each proposal is eligible, or has exactly one rejection reason. The module
// reads no file, no clock and no network, writes nothing, and imports no engine code and no gate. The caller gives the
// current revision, the time, the replay result, the stored cases and the local lineage, open work and decisions.
import { PROPOSALS_KIND, PROPOSALS_VERSION, SLOT_LIMIT } from "../proposals.mjs";
import { ID, REPO, SHA } from "../snapshot.mjs";
import { REPLAYABLE_DETECTORS, replayable } from "./sources.mjs";

export const INTAKE_VERSION = 1;
export const INTAKE_KIND = "eva.intake-eligibility";
export const INTAKE_DETECTORS = REPLAYABLE_DETECTORS;
export const GENERATED_P3_LIMIT = SLOT_LIMIT;
export const DEFAULT_MAX_REPLAY_AGE_MS = 7 * 86_400_000;
export const LINEAGE_NODE_LIMIT = 1000;
// The checks run in this order. The first check that fails gives the only reason.
export const REJECTION_REASONS = Object.freeze([
  "invalid",
  "not-replayed",
  "replay-missing",
  "replay-stopped",
  "replay-outdated",
  "replay-expired",
  "replay-failed",
  "stale",
  "unknown-origin",
  "eva-derived",
  "open-work",
  "rejected-unchanged",
  "capacity",
]);

const REPLAY_KIND = "eva.replay";
const REPLAY_VERSION = 1;
const FAILING = new Set(["missed", "falseAlarm", "unstable"]);
const ORIGINS = new Set(["human", "eva"]);

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const cmpStr = (a, b) => Number(a > b) - Number(a < b);
const list = (v, name) => {
  if (!Array.isArray(v)) throw new Error(`${name} must be a list`);
  return v;
};

// The age limit: a finite positive integer that is not above the default. Throws on anything else.
function resolveMaxAge(given) {
  if (given == null) return DEFAULT_MAX_REPLAY_AGE_MS;
  if (!Number.isSafeInteger(given) || given <= 0) throw new Error("maxReplayAgeMs must be a positive integer");
  if (given > DEFAULT_MAX_REPLAY_AGE_MS) throw new Error(`maxReplayAgeMs must not be above ${DEFAULT_MAX_REPLAY_AGE_MS}`);
  return given;
}

// The slot count: the caller can only lower the default. Throws on anything else.
function resolveSlots(given) {
  if (given == null) return SLOT_LIMIT;
  if (!Number.isSafeInteger(given) || given < 0) throw new Error("slots must be a non-negative integer");
  if (given > GENERATED_P3_LIMIT) throw new Error(`slots must not be above ${GENERATED_P3_LIMIT}`);
  return given;
}

function proposalUsable(p) {
  if (!isObject(p) || typeof p.key !== "string" || !ID.test(p.key)) return false;
  if (typeof p.detector !== "string" || !ID.test(p.detector) || typeof p.class !== "string" || !ID.test(p.class)) return false;
  if (p.revision !== null && !(typeof p.revision === "string" && SHA.test(p.revision))) return false;
  if (typeof p.fingerprint !== "string" || !isObject(p.evidence)) return false;
  return ["issues", "prs"].every((k) => Array.isArray(p.evidence[k]) && p.evidence[k].every((e) => typeof e === "string"));
}

function replayUsable(replay, repository) {
  return (
    isObject(replay) &&
    replay.kind === REPLAY_KIND &&
    replay.v === REPLAY_VERSION &&
    replay.repository === repository &&
    typeof replay.at === "string" &&
    !Number.isNaN(Date.parse(replay.at)) &&
    (replay.stopped === null || typeof replay.stopped === "string") &&
    Array.isArray(replay.cases) &&
    replay.cases.every((r) => isObject(r) && typeof r.detector === "string")
  );
}

// Holdout verdict of each detector and class. A row whose class is unknown takes the class of its pair. A failing row whose class
// stays unknown makes its whole detector fail, because the check cannot tell which class it belongs to.
function holdoutVerdicts(rows) {
  const byId = new Map(rows.filter((r) => typeof r.id === "string").map((r) => [r.id, r]));
  const known = (r) => (typeof r.class === "string" && r.class !== "unknown" ? r.class : null);
  const byClass = new Map(); // `${detector}\n${class}` -> { detected, bad }
  const blocked = new Set(); // detectors with a failing row of unknown class
  for (const r of rows) {
    if (r.split !== "holdout") continue;
    const cls = known(r) ?? (typeof r.pair === "string" && byId.has(r.pair) ? known(byId.get(r.pair)) : null);
    const bad = FAILING.has(r.outcome);
    if (cls === null) {
      if (bad) blocked.add(r.detector);
      continue;
    }
    const k = `${r.detector}\n${cls}`;
    const s = byClass.get(k) ?? { detected: 0, bad: 0 };
    if (r.outcome === "detected") s.detected++;
    if (bad) s.bad++;
    byClass.set(k, s);
  }
  return (detector, cls) => {
    const s = byClass.get(`${detector}\n${cls}`);
    return !blocked.has(detector) && s !== undefined && s.detected >= 1 && s.bad === 0;
  };
}

// Two entries for one id: Eva's when either says so, unknown when either is unknown, else human.
function mergeOrigin(a, b) {
  if (a === "eva" || b === "eva") return "eva";
  return a === null || b === null ? null : "human";
}

// The lineage index. An id with two entries is Eva's when either entry says so.
function indexLineage(entries) {
  const index = new Map();
  for (const e of entries) {
    if (!isObject(e) || typeof e.id !== "string") continue;
    const origin = ORIGINS.has(e.origin) ? e.origin : null;
    const links = Array.isArray(e.links) ? e.links.filter((l) => typeof l === "string") : [];
    const old = index.get(e.id);
    if (!old) index.set(e.id, { origin, links });
    else index.set(e.id, { origin: mergeOrigin(old.origin, origin), links: [...old.links, ...links] });
  }
  return index;
}

// Walks the evidence ids and their links. Returns "unknown-origin", "eva-derived" or null. The walk is safe against cycles and
// stops at a fixed node limit, which counts as an unknown origin.
function originReason(ids, index) {
  const seen = new Set();
  const queue = [...ids];
  let unknown = false;
  let eva = false;
  while (queue.length > 0) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    if (seen.size >= LINEAGE_NODE_LIMIT) return "unknown-origin";
    seen.add(id);
    const node = index.get(id);
    if (!node || node.origin === null) {
      unknown = true;
      continue;
    }
    if (node.origin === "eva") eva = true;
    queue.push(...node.links);
  }
  if (unknown) return "unknown-origin";
  return eva ? "eva-derived" : null;
}

function openCounts(openWork) {
  const p3 = openWork.filter((w) => isObject(w) && w.priority === "P3");
  return { human: p3.filter((w) => w.origin === "human").length, generated: p3.filter((w) => w.origin === "generated").length };
}

// Validates the input. Throws before any decision. Returns the parsed parts.
function checkArgs({ repository, proposals, cases, currentRevision, now, maxReplayAgeMs, lineage, openWork = [], decisions = [], slots }) {
  if (typeof repository !== "string" || !REPO.test(repository)) throw new Error("a repository is required");
  if (!(isObject(proposals) && proposals.kind === PROPOSALS_KIND && proposals.v === PROPOSALS_VERSION && proposals.repository === repository && Array.isArray(proposals.proposals))) {
    throw new Error("a version 2 eva.proposals result of this repository is required");
  }
  if (typeof currentRevision !== "string" || !SHA.test(currentRevision)) throw new Error("currentRevision must be a commit SHA");
  if (!Number.isFinite(now)) throw new Error("now must be a finite number of milliseconds");
  const storedAts = list(cases, "cases").map((c, i) => {
    const t = Date.parse(c?.storedAt);
    if (Number.isNaN(t)) throw new Error(`cases[${i}].storedAt is not a time`);
    return t;
  });
  return {
    maxAge: resolveMaxAge(maxReplayAgeMs),
    slotCount: resolveSlots(slots),
    storedAts,
    index: indexLineage(list(lineage, "lineage")),
    open: list(openWork, "openWork"),
    decided: list(decisions, "decisions"),
  };
}

// The replay checks that hold for every proposal:{ ok, reason, passes }. `passes(detector, class)` is the holdout rule.
function replayGate(replay, { repository, storedAts, now, maxAge }) {
  // A replay dated after `now` is not trusted: the clock of its host, or the file, is wrong.
  if (!replayUsable(replay, repository) || Date.parse(replay.at) > now) return { ok: false, reason: "replay-missing", passes: () => false };
  const at = Date.parse(replay.at);
  let reason = null;
  if (replay.stopped !== null) reason = "replay-stopped";
  else if (storedAts.some((t) => at < t)) reason = "replay-outdated";
  else if (now - at > maxAge) reason = "replay-expired";
  return { ok: true, reason, passes: reason ? () => false : holdoutVerdicts(replay.cases) };
}

// input: { repository, proposals, replay, cases, currentRevision, now, maxReplayAgeMs, lineage, openWork, decisions, slots }.
export function checkIntake(args = {}) {
  const { repository, proposals, replay = null, currentRevision, now } = args;
  const { maxAge, slotCount, storedAts, index, open, decided } = checkArgs(args);

  const openKeys = new Set(open.filter((w) => isObject(w) && typeof w.key === "string").map((w) => w.key));
  const rejectedKeys = new Map();
  for (const d of decided) {
    if (!isObject(d) || typeof d.key !== "string" || typeof d.fingerprint !== "string") continue;
    if (!rejectedKeys.has(d.key)) rejectedKeys.set(d.key, new Set());
    rejectedKeys.get(d.key).add(d.fingerprint);
  }

  const { ok: replayOk, reason: replayReason, passes } = replayGate(replay, { repository, storedAts, now, maxAge });

  const reasonOf = (p) => {
    if (!proposalUsable(p)) return "invalid";
    if (replayable({ detector: p.detector, class: p.class })) return "not-replayed";
    if (replayReason) return replayReason;
    if (!passes(p.detector, p.class)) return "replay-failed";
    // A failure proposal has no revision (revision null): there is nothing to compare. A proposal with a revision must match.
    if (p.revision !== null && p.revision !== currentRevision) return "stale";
    const origin = originReason([...p.evidence.issues, ...p.evidence.prs], index);
    if (origin) return origin;
    if (openKeys.has(p.key)) return "open-work";
    if (rejectedKeys.get(p.key)?.has(p.fingerprint)) return "rejected-unchanged";
    return null;
  };

  const passed = [];
  const rejections = [];
  const reject = (p, reason) => rejections.push({ key: typeof p?.key === "string" ? p.key : "", reason, class: typeof p?.class === "string" ? p.class : null, detector: typeof p?.detector === "string" ? p.detector : null });
  for (const p of proposals.proposals) {
    const reason = reasonOf(p);
    if (reason) reject(p, reason);
    else passed.push(p);
  }

  // Open human P3 work takes slots first, then open generated P3 work. The free slots go in the order of the proposals.
  const counts = openCounts(open);
  const human = Math.min(slotCount, counts.human);
  const generated = Math.min(slotCount - human, counts.generated);
  const free = slotCount - human - generated;
  const eligible = [];
  passed.forEach((p, i) => {
    if (i < free) eligible.push(p);
    else reject(p, "capacity");
  });

  rejections.sort((a, b) => cmpStr(a.reason, b.reason) || cmpStr(a.class ?? "", b.class ?? "") || cmpStr(a.key, b.key));
  const byReason = Object.fromEntries(REJECTION_REASONS.map((r) => [r, rejections.filter((x) => x.reason === r).length]));
  // A Map and Object.fromEntries keep a class such as "__proto__" as an own key; plain assignment would drop it.
  const notReplayed = new Map();
  for (const r of rejections) if (r.reason === "not-replayed") notReplayed.set(r.class ?? "unknown", (notReplayed.get(r.class ?? "unknown") ?? 0) + 1);
  const notReplayedByClass = Object.fromEntries(notReplayed);
  return {
    v: INTAKE_VERSION,
    kind: INTAKE_KIND,
    repository,
    replay: replayOk ? { at: replay.at } : null,
    budget: { slots: slotCount, human, generated, free, selected: eligible.length },
    eligible,
    rejections,
    counts: { proposals: proposals.proposals.length, eligible: eligible.length, rejected: rejections.length, byReason, notReplayedByClass },
  };
}
