// Eva repair proposals: pure, offline selection of local repair proposals from ranked failures and repository samples
// (workflow/spec/report.md, "Repair proposals"). It keys and deduplicates candidates, applies local open-work and
// rejection fixtures, and simulates a small P3 slot budget. It publishes nothing, imports no engine code,
// makes no network call and writes no file.
import crypto from "node:crypto";
import { sampleId, validateSample } from "./sample.mjs";
import { ID, REPO } from "./snapshot.mjs";

export const COLLECTOR_ID = "proposals";
export const PROPOSALS_VERSION = 1;
export const PROPOSALS_KIND = "eva.proposals";
export const SLOT_LIMIT = 2;
export const MAX_EVIDENCE = 100;
export const FAILURES_DETECTOR = "failures";
export const EXCLUSION_REASONS = [
  "capacity",
  "duplicate",
  "incomplete-scan",
  "no-template",
  "not-recurring",
  "open-work",
  "rejected-unchanged",
  "unknown-evidence",
];

// Fixed table: one row for each class that may become a proposal. Every value is an ID, never free text.
const table = (cls, risk, rollback) => ({
  hypothesis: `hyp-${cls}`,
  acceptance: `ac-${cls}`,
  risk,
  rollback,
});
export const TEMPLATES = {
  // Repository sample classes.
  "missing-local-target": table("missing-local-target", "risk-low", "revert-change"),
  "active-violation": table("active-violation", "risk-low", "revert-change"),
  "obsolete-suppression": table("obsolete-suppression", "risk-low", "revert-change"),
  "complex-uncovered-branch": table("complex-uncovered-branch", "risk-low", "revert-change"),
  // Ranked failure classes with an attributed cause.
  regression: table("regression", "risk-medium", "revert-change"),
  rework: table("rework", "risk-medium", "revert-change"),
  "verify-fail": table("verify-fail", "risk-medium", "revert-change"),
  "review-findings": table("review-findings", "risk-medium", "revert-change"),
  "human-intervention": table("human-intervention", "risk-medium", "revert-change"),
  "unrecovered-failure": table("unrecovered-failure", "risk-medium", "revert-change"),
  "repeated-failure": table("repeated-failure", "risk-medium", "revert-change"),
  "stall-delay": table("stall-delay", "risk-medium", "revert-change"),
  "open-decision-wait": table("open-decision-wait", "risk-medium", "revert-change"),
  "ci-unresolved": table("ci-unresolved", "risk-medium", "revert-change"),
  "ci-repeated": table("ci-repeated", "risk-medium", "revert-change"),
  "ci-rerun": table("ci-rerun", "risk-medium", "revert-change"),
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

// The stable identity. It holds no revision, no time and no line number.
export function proposalKey({ repository, detector, class: cls, path = null, symbol = null }) {
  return hash([repository, detector, cls, path, symbol]);
}

// Evidence IDs that hash the revision: `sha:` (failures), `check:` (doc-links) and `chk-` (eslint-suppressions).
const REVISION_EVIDENCE = ["sha:", "check:", "chk-"];

// The evidence fingerprint. Revision-salted evidence IDs are removed, so a new revision alone changes nothing.
export function evidenceFingerprint(evidence) {
  const ids = [...new Set(evidence.filter((e) => typeof e === "string" && !REVISION_EVIDENCE.some((p) => e.startsWith(p))))].sort(cmpStr);
  return hash(ids);
}

function sourceUsable(src) {
  if (!isObject(src) || typeof src.id !== "string" || !ID.test(src.id)) return false;
  if (src.complete !== true) return false;
  return src.status === undefined || src.status === "ok";
}

function openCounts(list) {
  const p3 = (Array.isArray(list) ? list : []).filter((w) => isObject(w) && w.priority === "P3");
  return {
    human: p3.filter((w) => w.origin === "human").length,
    generated: p3.filter((w) => w.origin === "generated").length,
  };
}

// input: { repository, failures, sources, openWork, decisions, slots }.
export function selectProposals({ repository, failures = null, sources = [], openWork = [], decisions = [], slots = SLOT_LIMIT } = {}) {
  if (typeof repository !== "string" || !REPO.test(repository)) throw new Error("a repository is required");
  if (failures !== null && !(isObject(failures) && failures.kind === "eva.failures" && failures.v === 1)) {
    throw new Error("a version 1 eva.failures result is required");
  }
  const slotCount = Number.isSafeInteger(slots) && slots >= 0 ? slots : SLOT_LIMIT;

  const raw = []; // every input record that is a candidate: { origin, key, cls, detector, path, symbol, evidence, recurring, cause, revision, at, usable, order }
  const exclusions = [];
  const sourceReports = [];
  let invalid = 0;

  // 1. Failure candidates keep the ranking order of rankFailures.
  (failures?.candidates ?? []).forEach((c, i) => {
    if (!isObject(c) || typeof c.class !== "string" || !ID.test(c.class)) {
      invalid++;
      return;
    }
    raw.push({
      origin: "failure",
      key: proposalKey({ repository, detector: FAILURES_DETECTOR, class: c.class, symbol: c.class }),
      cls: c.class,
      detector: FAILURES_DETECTOR,
      path: null,
      symbol: c.class,
      evidence: Array.isArray(c.evidence) ? c.evidence.filter((e) => typeof e === "string" && ID.test(e)) : [],
      recurring: c.recurring === true,
      cause: c.cause === "unknown" ? "unknown" : "attributed",
      revision: null,
      at: null,
      usable: true,
      order: i,
    });
  });

  // 2. Repository samples. A source that is not complete, or whose status is not ok, gives no proposal.
  for (const src of sources) {
    const id = isObject(src) && typeof src.id === "string" && ID.test(src.id) ? src.id : null;
    if (!id) {
      invalid++;
      continue;
    }
    const usable = sourceUsable(src);
    const samples = Array.isArray(src.samples) ? src.samples : [];
    sourceReports.push({
      id,
      complete: src.complete === true,
      status: typeof src.status === "string" && ID.test(src.status) ? src.status : null,
      samples: samples.length,
      unknown: isObject(src.unknown) ? Object.fromEntries(Object.entries(src.unknown).filter(([k, v]) => ID.test(k) && Number.isFinite(v)).sort(([a], [b]) => cmpStr(a, b))) : {},
    });
    for (const rec of samples) {
      const v = validateSample(rec);
      if (!v.ok || v.sample.repository !== repository) {
        invalid++;
        continue;
      }
      const s = v.sample;
      raw.push({
        origin: "sample",
        key: sampleId(s),
        cls: s.class,
        detector: s.detector.id,
        path: s.target.path,
        symbol: s.target.symbol ?? null,
        evidence: s.evidence,
        recurring: true,
        cause: "attributed",
        revision: s.observation.revision,
        at: s.observation.at,
        usable,
        order: 0,
      });
    }
  }
  sourceReports.sort((a, b) => cmpStr(a.id, b.id));

  // Failure candidates first (ranking order), then samples by class, key and revision.
  raw.sort((a, b) => {
    if (a.origin !== b.origin) return a.origin === "failure" ? -1 : 1;
    if (a.origin === "failure") return a.order - b.order;
    return cmpStr(a.cls, b.cls) || cmpStr(a.key, b.key) || cmpStr(a.revision ?? "", b.revision ?? "");
  });

  const excl = (r, reason) => exclusions.push({ key: r.key, reason, class: r.cls, detector: r.detector });

  // 3. Collapse to one candidate for each key. A repeat of a key is a duplicate and adds its evidence.
  const primaries = new Map();
  for (const r of raw) {
    if (!r.usable) {
      excl(r, "incomplete-scan");
      continue;
    }
    const first = primaries.get(r.key);
    if (first) {
      excl(r, "duplicate");
      first.evidence = [...new Set([...first.evidence, ...r.evidence])].sort(cmpStr);
      if (r.at && (!first.at || r.at > first.at)) {
        first.at = r.at;
        first.revision = r.revision;
      }
    } else {
      primaries.set(r.key, { ...r, evidence: [...new Set(r.evidence)].sort(cmpStr) });
    }
  }

  const openKeys = new Set((Array.isArray(openWork) ? openWork : []).filter((w) => isObject(w) && typeof w.key === "string").map((w) => w.key));
  const rejected = new Map();
  for (const d of Array.isArray(decisions) ? decisions : []) {
    if (isObject(d) && typeof d.key === "string" && typeof d.fingerprint === "string") {
      if (!rejected.has(d.key)) rejected.set(d.key, new Set());
      rejected.get(d.key).add(d.fingerprint);
    }
  }

  // 4. Qualify each candidate.
  const eligible = [];
  for (const c of primaries.values()) {
    c.evidence = c.evidence.slice(0, MAX_EVIDENCE);
    c.fingerprint = evidenceFingerprint(c.evidence);
    if (c.cause === "unknown" || c.evidence.length === 0) excl(c, "unknown-evidence");
    else if (!Object.hasOwn(TEMPLATES, c.cls)) excl(c, "no-template");
    else if (c.origin === "failure" && !c.recurring) excl(c, "not-recurring");
    else if (openKeys.has(c.key)) excl(c, "open-work");
    else if (rejected.get(c.key)?.has(c.fingerprint)) excl(c, "rejected-unchanged");
    else eligible.push(c);
  }

  // 5. Budget: open human P3 work first, then open generated P3 work, then the free slots go in a fixed order.
  const open = openCounts(openWork);
  const human = Math.min(slotCount, open.human);
  const generated = Math.min(slotCount - human, open.generated);
  const free = slotCount - human - generated;
  const proposals = [];
  eligible.forEach((c, i) => {
    if (i < free) {
      const t = TEMPLATES[c.cls];
      proposals.push({
        key: c.key,
        detector: c.detector,
        class: c.cls,
        target: { path: c.path, symbol: c.symbol },
        revision: c.revision,
        evidence: c.evidence,
        fingerprint: c.fingerprint,
        hypothesis: t.hypothesis,
        acceptance: t.acceptance,
        risk: t.risk,
        rollback: t.rollback,
      });
    } else excl(c, "capacity");
  });

  exclusions.sort((a, b) => cmpStr(a.reason, b.reason) || cmpStr(a.class, b.class) || cmpStr(a.key, b.key));
  const byReason = Object.fromEntries(EXCLUSION_REASONS.map((r) => [r, exclusions.filter((e) => e.reason === r).length]));

  return {
    v: PROPOSALS_VERSION,
    kind: PROPOSALS_KIND,
    repository,
    budget: { slots: slotCount, human, generated, free, selected: proposals.length },
    proposals,
    exclusions,
    counts: { candidates: raw.length, selected: proposals.length, excluded: exclusions.length, byReason, invalid },
    coverage: { failures: typeof failures?.snapshot === "string" && ID.test(failures.snapshot) ? failures.snapshot : null, sources: sourceReports },
  };
}

// Eva collector for runCollectors (scripts/eva/run.mjs). Charges one take() for each input record and honors ctx.signal.
export function proposalsCollector({ repository, failures = null, sources = [], openWork = [], decisions = [], slots } = {}) {
  return {
    id: COLLECTOR_ID,
    version: PROPOSALS_VERSION,
    run(ctx) {
      let stopped = false;
      const takeAll = (list) => {
        const out = [];
        for (const item of Array.isArray(list) ? list : []) {
          if (stopped || ctx.signal?.aborted || !ctx.take()) {
            stopped = true;
            break;
          }
          out.push(item);
        }
        return out;
      };
      const boundedFailures = failures ? { ...failures, candidates: takeAll(failures.candidates) } : null;
      const boundedSources = (Array.isArray(sources) ? sources : []).map((s) => (isObject(s) ? { ...s, samples: takeAll(s.samples) } : s));
      return selectProposals({
        repository,
        failures: boundedFailures,
        sources: boundedSources,
        openWork: takeAll(openWork),
        decisions: takeAll(decisions),
        slots,
      });
    },
  };
}
