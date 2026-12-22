// Eva detector: reviewer findings and verifier failures from a delivery snapshot (workflow/spec/report.md, "Review outcome samples").
// It reads only the projected snapshot (scripts/eva/snapshot.mjs), which holds no finding text, summary or path.
// It reads no file, calls no network and imports no engine code. It publishes nothing.
import { SAMPLE_VERSION, sampleId, validateSample } from "./sample.mjs";
import { ID, REPO, SHA, parseInstant } from "./snapshot.mjs";

export const DETECTOR_ID = "review-outcomes";
export const DETECTOR_VERSION = "1.0";
export const INPUT = { kind: "eva.snapshot", v: 1 };
export const CLASSES = ["review-findings", "review-clean", "review-failed", "verify-pass", "verify-fail", "verify-needs-user", "verify-failed", "report-missing"];

// A run whose report the engine collected. The other final states carry no report.
const REPORTED = new Set(["reported", "published", "recorded"]);
const MISSING = new Set(["no_report", "lost"]);
const REVIEWER = { reviewed: "review-clean", failed: "review-failed" };
const VERIFIER = { pass: "verify-pass", fail: "verify-fail", "needs-user": "verify-needs-user", failed: "verify-failed" };

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The class of one run, or { skip: "excluded" | "unclassifiable" }.
function classify(run) {
  const { role, state } = run;
  if (role !== "reviewer" && role !== "verifier") return null;
  if (MISSING.has(state)) return { cls: "report-missing" };
  if (!REPORTED.has(state)) return { skip: "excluded" };
  const status = run.result?.status;
  const findings = run.result?.findings;
  if (role === "verifier") return VERIFIER[status] ? { cls: VERIFIER[status] } : { skip: "unclassifiable" };
  if (status === "reviewed") {
    if (!Number.isSafeInteger(findings) || findings < 0) return { skip: "unclassifiable" };
    return { cls: findings > 0 ? "review-findings" : "review-clean" };
  }
  return REVIEWER[status] ? { cls: REVIEWER[status] } : { skip: "unclassifiable" };
}

// snapshot: the result of readSnapshot. Returns { samples, counts }. A malformed run is counted and never throws.
// A snapshot that is not an eva.snapshot of major version 1 is refused.
export function extractReviewOutcomes(snapshot, { repository = snapshot?.repo } = {}) {
  if (typeof repository !== "string" || !REPO.test(repository)) throw new Error("repository must be owner/name");
  if (!isObject(snapshot) || snapshot.kind !== "eva.snapshot" || snapshot.v !== 1) throw new Error("a version 1 eva.snapshot is required");
  const since = parseInstant(snapshot.window?.since);
  const until = parseInstant(snapshot.window?.until);
  if (since == null || until == null || since >= until) throw new Error("the snapshot window is not valid");

  const counts = { runs: 0, samples: 0, byClass: Object.fromEntries(CLASSES.map((c) => [c, 0])), excluded: 0, unclassifiable: 0, noRevision: 0, duplicates: 0, outsideWindow: 0 };
  const runs = (Array.isArray(snapshot.runs) ? snapshot.runs : [])
    .filter(isObject)
    .map((r) => ({ r, admitted: parseInstant(r.times?.admitted) }))
    .sort((a, b) => (a.admitted ?? 0) - (b.admitted ?? 0) || cmp(String(a.r.run), String(b.r.run)));

  // The newest head seen on each PR so far, for a run that reported no head.
  const prHead = new Map();
  const kept = new Map();
  for (const { r } of runs) {
    const issue = posInt(r.ref?.issue);
    const pr = posInt(r.ref?.pr);
    const head = typeof r.result?.head === "string" && SHA.test(r.result.head) ? r.result.head : null;
    const c = classify(r);
    const inherited = pr && !head ? (prHead.get(pr) ?? null) : null;
    if (pr && head) prHead.set(pr, head);
    if (c === null) continue;
    counts.runs++;
    if (c.skip) {
      counts[c.skip]++;
      continue;
    }
    // The run ID goes into the evidence entry `run:<run>`, which must pass the 64-character ID rule too.
    const run = typeof r.run === "string" && ID.test(`run:${r.run}`) ? r.run : null;
    const at = [r.times?.reported, r.times?.ended, r.times?.updated].map(parseInstant).find((x) => x != null);
    if (!run || at == null || (!issue && !pr)) {
      counts.unclassifiable++;
      continue;
    }
    // A run that reported, was sent back by the publisher and then ended with no report keeps its own head.
    const revision = c.cls === "report-missing" ? (head ?? inherited) : head;
    if (!revision) {
      counts.noRevision++;
      continue;
    }
    const target = issue ? `issues/${issue}` : `prs/${pr}`;
    const attempt = Number.isSafeInteger(r.attempt) && r.attempt >= 0 ? r.attempt : null;
    const evidence = [`run:${run}`];
    if (issue) evidence.push(`issue-${issue}`);
    if (pr) evidence.push(`pr-${pr}`);
    if (attempt != null) evidence.push(`attempt-${attempt}`);
    if (r.role === "reviewer" && c.cls !== "report-missing" && Number.isSafeInteger(r.result?.findings) && r.result.findings >= 0) evidence.push(`findings-${r.result.findings}`);
    const key = `${target}\0${r.role}\0${c.cls}\0${revision}`;
    const old = kept.get(key);
    // One outcome on one revision is one sample. The earliest record stays; a repeat is counted.
    if (old) {
      counts.duplicates++;
      if (at >= old.at) continue;
    }
    kept.set(key, { at, run, cls: c.cls, role: r.role, target, revision, evidence });
  }

  const samples = [];
  for (const k of kept.values()) {
    // The window is checked after the dedupe, so a repeat in the next window does not count the outcome twice.
    if (k.at < since || k.at >= until) {
      counts.outsideWindow++;
      continue;
    }
    const rec = {
      v: "1.0",
      kind: "eva.sample",
      source: DETECTOR_ID,
      domain: "unknown",
      size: "unknown",
      repository,
      detector: { id: DETECTOR_ID, version: DETECTOR_VERSION },
      class: k.cls,
      target: { path: k.target, symbol: k.role },
      evidence: k.evidence,
      observation: { at: new Date(k.at).toISOString(), revision: k.revision },
      input: INPUT,
    };
    rec.id = sampleId(rec);
    const v = validateSample(rec);
    if (!v.ok) {
      counts.unclassifiable++;
      continue;
    }
    samples.push(v.sample);
    counts.samples++;
    counts.byClass[k.cls]++;
  }
  samples.sort((a, b) => cmp(a.id, b.id) || cmp(a.observation.revision, b.observation.revision));
  return { samples, counts };
}

// A collector for runCollectors. The snapshot is given in the options. Each sample is one record of the shared budget.
// A refused record or an abort makes the run partial: the list does not look complete.
export function reviewOutcomesCollector({ snapshot, repository } = {}) {
  return {
    id: DETECTOR_ID,
    version: DETECTOR_VERSION,
    async run(ctx) {
      const result = extractReviewOutcomes(snapshot, { repository });
      const kept = [];
      for (const s of result.samples) {
        if (ctx.signal.aborted || !ctx.take()) break;
        kept.push(s);
      }
      return { ...result, samples: kept };
    },
  };
}

// Commits the samples to an open history store (scripts/eva/history.mjs). The input is a snapshot and not a file,
// so the checkpoint has no files. The store removes a sample it has already: `commit` returns { appended, duplicates, expired }.
export function commitReviewOutcomes(history, samples) {
  const { checkpoint } = history.checkpoint(DETECTOR_ID, { detector: { id: DETECTOR_ID, version: DETECTOR_VERSION }, sample: SAMPLE_VERSION.major, input: INPUT });
  return history.commit(DETECTOR_ID, samples, checkpoint);
}
