// Eva repair proposals: pure, offline selection of local repair proposals from ranked failures and repository samples
// (workflow/spec/report.md, "Repair proposals"). It keys and deduplicates candidates, applies local open-work and
// rejection fixtures, and simulates a small P3 slot budget. It publishes nothing, imports no engine code,
// makes no network call and writes no file.
import crypto from "node:crypto";
import { RECURRING_MIN_ISSUES } from "./failures.mjs";
import { sampleId, validateSample } from "./sample.mjs";
import { ID, REPO } from "./snapshot.mjs";

export const COLLECTOR_ID = "proposals";
export const PROPOSALS_VERSION = 2;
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
// A repository sample class is a repair. A failure class without a qualifying sub-cause is a diagnosis task.
const table = (cls, risk, rollback, prefix = "") => ({
  hypothesis: `hyp-${prefix}${cls}`,
  acceptance: `ac-${prefix}${cls}`,
  risk,
  rollback,
});
const diagnosis = (cls) => table(cls, "risk-medium", "revert-change", "diagnose-");
export const TEMPLATES = {
  // Repository sample classes.
  "missing-local-target": table("missing-local-target", "risk-low", "revert-change"),
  "active-violation": table("active-violation", "risk-low", "revert-change"),
  "obsolete-suppression": table("obsolete-suppression", "risk-low", "revert-change"),
  "complex-uncovered-branch": table("complex-uncovered-branch", "risk-low", "revert-change"),
  // Ranked failure classes with an attributed cause.
  regression: diagnosis("regression"),
  rework: diagnosis("rework"),
  "verify-fail": diagnosis("verify-fail"),
  "review-findings": diagnosis("review-findings"),
  "human-intervention": diagnosis("human-intervention"),
  "unrecovered-failure": diagnosis("unrecovered-failure"),
  "repeated-failure": diagnosis("repeated-failure"),
  "stall-delay": diagnosis("stall-delay"),
  "open-decision-wait": diagnosis("open-decision-wait"),
  "ci-unresolved": diagnosis("ci-unresolved"),
  "ci-repeated": diagnosis("ci-repeated"),
  "ci-rerun": diagnosis("ci-rerun"),
};
// Repair rows for a failure class and a qualifying sub-cause (the rules are SUB_CAUSES in failures.mjs).
export const SUB_TEMPLATES = {
  "rework:verify-fail-first": table("rework-verify-fail-first", "risk-medium", "revert-change"),
  "rework:revise-without-verify-fail": table("rework-revise-without-verify-fail", "risk-medium", "revert-change"),
  "verify-fail:repeat-fail": table("verify-fail-repeat-fail", "risk-medium", "revert-change"),
};

// What a failure class counts, in plain words.
const CLASS_TEXT = {
  regression: "merged changes that a later regression record confirmed",
  rework: "merged pull requests that needed more than one pass",
  "verify-fail": "pull requests that the verifier failed",
  "review-findings": "pull requests where reviewers reported findings",
  "human-intervention": "issues that needed a person to step in",
  "unrecovered-failure": "failed runs that no later run recovered",
  "repeated-failure": "failures that happened again on the same issue",
  "stall-delay": "issues that waited in a stalled run",
  "open-decision-wait": "issues that waited on an open decision card",
  "ci-unresolved": "pull requests whose CI stayed red",
  "ci-repeated": "pull requests that needed more than one CI fix attempt",
  "ci-rerun": "pull requests whose CI needed a rerun",
};

// Fixed plain-English text for every template ID. A summary reads this table; the report keeps only the IDs.
export const TEMPLATE_TEXT = {
  "risk-low": "Low risk: the change is small and local.",
  "risk-medium": "Medium risk: the change can alter how delivery runs behave.",
  "revert-change": "Revert the change.",
  "hyp-missing-local-target": "A local link or target points to a file that does not exist. Fix or remove the link.",
  "ac-missing-local-target": "The link check finds no missing target.",
  "hyp-active-violation": "A lint rule is broken in the listed place. Change the code to follow the rule.",
  "ac-active-violation": "The lint run reports no violation for this place.",
  "hyp-obsolete-suppression": "A lint suppression no longer hides anything. Remove it.",
  "ac-obsolete-suppression": "The lint run passes with the suppression removed.",
  "hyp-complex-uncovered-branch": "A complex branch has no test. Add a test that runs it.",
  "ac-complex-uncovered-branch": "The coverage report shows the branch as covered.",
  "hyp-rework-verify-fail-first": "The verifier failed these pull requests before they merged. Find the check that fails most often and make it easier to pass first time.",
  "ac-rework-verify-fail-first": "In the next window, fewer merged pull requests of this kind have a verifier fail.",
  "hyp-rework-revise-without-verify-fail": "These pull requests needed revise rounds with no verifier fail. The cause is maintainer feedback or CI. Find the common request and put it in the implementer instructions or a check.",
  "ac-rework-revise-without-verify-fail": "In the next window, fewer merged pull requests of this kind need a revise round.",
  "hyp-verify-fail-repeat-fail": "The verifier failed the same issue more than once. Find what the implementer misses after the first fail and fix that step.",
  "ac-verify-fail-repeat-fail": "In the next window, fewer issues fail verification twice.",
};
for (const [cls, what] of Object.entries(CLASS_TEXT)) {
  TEMPLATE_TEXT[`hyp-diagnose-${cls}`] = `No recorded sub-cause explains the ${what}. Read the listed issues and find what they share before any change.`;
  TEMPLATE_TEXT[`ac-diagnose-${cls}`] = "A written finding names the common cause, or says that none exists.";
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

// The stable identity. It holds no revision, no time and no line number.
export function proposalKey({ repository, detector, class: cls, path = null, symbol = null }) {
  return hash([repository, detector, cls, path, symbol]);
}

// Evidence IDs that hash the revision: `sha:` (failures), `check:` (doc-links) and `chk-` (eslint-suppressions).
const REVISION_EVIDENCE = ["sha:", "check:", "chk-"];

// Split evidence IDs into issues, pull requests, runs and other IDs. Counters (`attempt-`, `findings-`) are dropped.
export function groupEvidence(evidence) {
  const out = { issues: [], prs: [], runs: [], other: [] };
  for (const e of [...new Set(evidence)].sort(cmpStr)) {
    if (typeof e !== "string" || e.startsWith("attempt-") || e.startsWith("findings-")) continue;
    if (e.startsWith("issue-")) out.issues.push(e);
    else if (e.startsWith("pr-")) out.prs.push(e);
    else if (e.startsWith("run:")) out.runs.push(e);
    else out.other.push(e);
  }
  return out;
}

// The evidence fingerprint. Revision-salted evidence IDs and counters are removed, so a new revision alone changes nothing.
// It takes a flat ID list or the grouped lists.
// The hash is over one flat sorted list, so a fingerprint of IDs without counters equals the one of version 1.
export function evidenceFingerprint(evidence) {
  const g = Array.isArray(evidence) ? groupEvidence(evidence) : evidence;
  const ids = [...g.issues, ...g.prs, ...g.runs, ...g.other].filter((e) => !REVISION_EVIDENCE.some((p) => e.startsWith(p)));
  return hash([...new Set(ids)].sort(cmpStr));
}

const issueNumbers = (ids) => ids.map((e) => Number(e.slice("issue-".length))).filter((n) => Number.isSafeInteger(n) && n > 0);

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
    const evidence = Array.isArray(c.evidence) ? c.evidence.filter((e) => typeof e === "string" && ID.test(e)) : [];
    const posInts = (list) => (Array.isArray(list) ? [...new Set(list.filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b) : []);
    // Each qualifying sub-cause with a repair template makes its own repair candidate, largest first.
    // With none, the class is one diagnosis task.
    const subs = (Array.isArray(c.subCauses) ? c.subCauses : [])
      .filter((s) => isObject(s) && typeof s.id === "string" && ID.test(s.id) && Object.hasOwn(SUB_TEMPLATES, `${c.class}:${s.id}`) && posInts(s.issues).length >= RECURRING_MIN_ISSUES)
      .sort((a, b) => posInts(b.issues).length - posInts(a.issues).length || cmpStr(a.id, b.id));
    const own = posInts(c.issues);
    const classIssues = own.length > 0 ? own : posInts(issueNumbers(groupEvidence(evidence).issues));
    const classKey = proposalKey({ repository, detector: FAILURES_DETECTOR, class: c.class, symbol: c.class });
    for (const sub of subs.length ? subs : [null]) {
      const symbol = sub ? `${c.class}:${sub.id}` : c.class;
      // A repair keeps only the evidence of its own issues, so an unrelated issue does not change its fingerprint.
      const subEvidence = sub && Array.isArray(sub.evidence) ? sub.evidence.filter((e) => typeof e === "string" && ID.test(e)) : evidence;
      raw.push({
        origin: "failure",
        key: sub ? proposalKey({ repository, detector: FAILURES_DETECTOR, class: c.class, symbol }) : classKey,
        classKey,
        cls: c.class,
        detector: FAILURES_DETECTOR,
        path: null,
        symbol,
        kind: sub ? "repair" : "diagnosis",
        templateKey: symbol,
        issues: sub ? posInts(sub.issues) : classIssues,
        evidence: subEvidence,
        recurring: c.recurring === true,
        cause: c.cause === "unknown" ? "unknown" : "attributed",
        revision: null,
        at: null,
        usable: true,
        order: i,
      });
    }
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
        kind: "repair",
        templateKey: s.class,
        issues: [],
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
    if (c.origin === "sample") c.issues = [...new Set(issueNumbers(groupEvidence(c.evidence).issues))].sort((a, b) => a - b);
    if (c.cause === "unknown" || c.evidence.length === 0) excl(c, "unknown-evidence");
    else if (!Object.hasOwn(TEMPLATES, c.cls)) excl(c, "no-template");
    else if (c.origin === "failure" && !c.recurring) excl(c, "not-recurring");
    else if (openKeys.has(c.key) || (c.classKey && openKeys.has(c.classKey))) excl(c, "open-work");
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
      const t = SUB_TEMPLATES[c.templateKey] ?? TEMPLATES[c.cls];
      proposals.push({
        key: c.key,
        detector: c.detector,
        class: c.cls,
        kind: c.kind,
        target: { path: c.path, symbol: c.symbol },
        revision: c.revision,
        affected: c.issues.length,
        issues: c.issues,
        evidence: groupEvidence(c.evidence),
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
