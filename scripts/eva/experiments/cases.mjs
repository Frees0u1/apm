// Eva replay cases: the format of a frozen replay case and the deterministic freeze with a train/holdout split
// (workflow/spec/report.md, "Replay cases"). Pure functions: no file, network, clock or engine access.
import crypto from "node:crypto";
import { privateContent } from "../../../server/github-privacy.mjs";
import { COLLECTOR_ID as FAILURES_ID, FAILURES_VERSION } from "../failures.mjs";
import { validateSample } from "../sample.mjs";
import { ID, REPO, SAFE_PATH, SHA } from "../snapshot.mjs";
import { replayable } from "./sources.mjs";

export const CASE_VERSION = { major: 1, minor: 1 };
export const CASE_KIND = "eva.case";
export const CASES_KIND = "eva.cases";
export const EXPECTED = ["detect", "clean"];
export const SPLITS = ["train", "holdout"];
export const EXCLUSION_REASONS = ["duplicate", "invalid", "no-control", "no-revision", "not-replayable", "other-repository", "private-content"];
export const DEFAULT_HOLDOUT_PERCENT = 20;

const VERSION = /^(\d{1,4})\.(\d{1,4})$/;
const KNOWN = ["v", "kind", "id", "repository", "base", "environment", "input", "expected", "pair", "group", "split", "source", "class"];
const LINK_EVIDENCE = /^(?:issue|pr)-\d+$/;
const CASE_V = `${CASE_VERSION.major}.${CASE_VERSION.minor}`;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => Number.isSafeInteger(v) && v > 0;
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
}
const hash = (value) => crypto.createHash("sha256").update(typeof value === "string" ? value : (JSON.stringify(sortKeys(value)) ?? "null")).digest("hex");
const byText = (a, b) => Number(a > b) - Number(a < b);
const canonicalPath = (p) => typeof p === "string" && SAFE_PATH.test(p) && p.split("/").every((s) => s !== "" && s !== ".");

// The stable identity. It holds no time: the same repository, revision, input and outcome give the same id.
export function caseId(rec) {
  return hash([rec?.repository, rec?.base, rec?.input?.ref, rec?.expected]).slice(0, 32);
}

function scanPrivate(value, where, errors, options, depth = 0) {
  if (depth > 6) return;
  if (typeof value === "string") for (const kind of privateContent(value, options)) errors.push(`${where}: private-content (${kind})`);
  else if (Array.isArray(value)) value.forEach((x, i) => scanPrivate(x, `${where}[${i}]`, errors, options, depth + 1));
  else if (isObject(value))
    for (const [k, x] of Object.entries(value)) {
      scanPrivate(k, `${where}.<key>`, errors, options, depth + 1);
      scanPrivate(x, `${where}.${k}`, errors, options, depth + 1);
    }
}

// Field checks that push "<field>: <code>" errors and return the value or null.
function checker(errors) {
  const gap = (value) => (value == null ? "missing" : "bad-value");
  return {
    str(value, re, where) {
      if (typeof value === "string" && re.test(value)) return value;
      errors.push(`${where}: ${gap(value)}`);
      return null;
    },
    oneOf(value, set, where) {
      if (set.includes(value)) return value;
      errors.push(`${where}: ${gap(value)}`);
      return null;
    },
    object(value, where, known) {
      if (!isObject(value)) {
        errors.push(`${where}: missing`);
        return null;
      }
      for (const k of Object.keys(value)) if (!known.includes(k)) errors.push(`${where}.${k}: unknown-field`);
      return value;
    },
  };
}

function checkEnvironment(raw, errors) {
  const c = checker(errors);
  const e = c.object(raw, "environment", ["node", "detector", "input"]);
  if (!e) return null;
  const detector = c.object(e.detector, "environment.detector", ["id", "version"]);
  const input = c.object(e.input, "environment.input", ["kind", "v"]);
  if (!posInt(e.node)) errors.push(`environment.node: ${e.node == null ? "missing" : "bad-value"}`);
  if (input && !posInt(input.v)) errors.push("environment.input.v: bad-value");
  return {
    node: e.node,
    detector: detector && { id: c.str(detector.id, ID, "environment.detector.id"), version: c.str(detector.version, ID, "environment.detector.version") },
    input: input && { kind: c.str(input.kind, ID, "environment.input.kind"), v: input.v },
  };
}

function checkInput(raw, errors) {
  const c = checker(errors);
  const i = c.object(raw, "input", ["kind", "ref", "path"]);
  if (!i) return null;
  const input = { kind: c.str(i.kind, ID, "input.kind"), ref: c.str(i.ref, ID, "input.ref") };
  if (i.path != null) {
    if (canonicalPath(i.path)) input.path = i.path;
    else errors.push("input.path: unsafe-path");
  }
  return input;
}

// A later minor version may add a top-level field. The same or an older minor may not. A value is a boolean, a number, null or an ID.
function checkExtras(rec, minor, errors) {
  const extra = {};
  const plain = (v) => v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
  for (const k of Object.keys(rec).filter((key) => !KNOWN.includes(key))) {
    if (minor <= CASE_VERSION.minor) errors.push(`${k}: unknown-field`);
    else if (!ID.test(k) || k === "__proto__") errors.push(`${k}: bad-key`);
    else if (!plain(rec[k]) && !(typeof rec[k] === "string" && ID.test(rec[k]))) errors.push(`${k}: free-text`);
    else extra[k] = rec[k];
  }
  return extra;
}

// Returns { ok: true, case } or { ok: false, errors }. Each error reads "<field>: <code>".
// `options` go to privateContent (tests pass explicit `home` and `hostname`).
export function validateCase(rec, options) {
  if (!isObject(rec)) return { ok: false, errors: ["record: not-an-object"] };
  const m = typeof rec.v === "string" ? VERSION.exec(rec.v) : null;
  if (!m) return { ok: false, errors: ["v: bad-version"] };
  if (Number(m[1]) !== CASE_VERSION.major) return { ok: false, errors: [`v: unsupported-major (${m[1]})`] };

  const errors = [];
  scanPrivate(rec, "record", errors, options);
  const c = checker(errors);
  if (rec.kind !== CASE_KIND) errors.push("kind: bad-value");
  const out = {
    repository: c.str(rec.repository, REPO, "repository"),
    base: c.str(rec.base, SHA, "base"),
    expected: c.oneOf(rec.expected, EXPECTED, "expected"),
    pair: c.str(rec.pair, ID, "pair"),
    group: c.str(rec.group, ID, "group"),
    split: c.oneOf(rec.split, SPLITS, "split"),
    source: c.str(rec.source, ID, "source"),
    environment: checkEnvironment(rec.environment, errors),
    input: checkInput(rec.input, errors),
  };
  // The optional class (minor 1.1). A 1.0 record has none.
  if (rec.class !== undefined) out.class = c.str(rec.class, ID, "class");
  const extra = checkExtras(rec, Number(m[2]), errors);
  if (!errors.length) {
    if (rec.id !== caseId(out)) errors.push("id: mismatch");
    if (out.pair === rec.id) errors.push("pair: self");
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  return { ok: true, case: { ...extra, v: rec.v, kind: CASE_KIND, id: rec.id, ...out } };
}

// Canonical JSON: sorted keys, one line, no trailing newline.
export function serializeCase(c) {
  return JSON.stringify(sortKeys(c));
}

// Parses and validates one case. Throws an Error with the validation errors.
export function parseCase(text, options) {
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    throw new Error("record: not-json");
  }
  const r = validateCase(rec, options);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.case;
}

// The split of one group: a hash of the group key, so every member of a group has the same split.
export function splitOf(group, { holdoutPercent = DEFAULT_HOLDOUT_PERCENT } = {}) {
  if (!Number.isInteger(holdoutPercent) || holdoutPercent < 0 || holdoutPercent > 100) throw new Error("holdoutPercent must be an integer from 0 to 100");
  return parseInt(hash(`split\0${group}`).slice(0, 8), 16) % 100 < holdoutPercent ? "holdout" : "train";
}

// The group key of a set of related members: a hash of the smallest member key.
export function groupKey(memberKeys) {
  return hash(`group\0${[...memberKeys].sort(byText)[0]}`).slice(0, 32);
}

const linksOf = (ids) => ids.filter((e) => LINK_EVIDENCE.test(e)).map((e) => `ev:${e}`);

// Valid samples of this repository. Any other sample is excluded with its reason.
function readSamples(samples, repository, privacy, exclude) {
  const valid = [];
  for (const raw of samples) {
    const r = validateSample(raw, privacy);
    if (!r.ok) exclude(raw, r.errors.some((e) => e.includes("private-content")) ? "private-content" : "invalid");
    else if (r.sample.repository !== repository) exclude(raw, "other-repository");
    else valid.push(r.sample);
  }
  return valid;
}

// The revisions that each (source, detector) observed, oldest first, with the finding ids and the target paths seen at each.
function observedRevisions(valid) {
  const seen = new Map();
  for (const s of valid) {
    const key = `${s.source}\0${s.detector.id}\0${s.observation.revision}`;
    const e = seen.get(key) ?? { source: s.source, detector: s.detector.id, revision: s.observation.revision, at: s.observation.at, ids: new Set(), paths: new Set() };
    if (s.observation.at < e.at) e.at = s.observation.at;
    e.ids.add(s.id);
    e.paths.add(s.target.path);
    seen.set(key, e);
  }
  return [...seen.values()].sort((a, b) => byText(a.at, b.at) || byText(a.revision, b.revision));
}

// One detect candidate for each valid sample. Its control is the earliest later revision where the same detector of the same source
// saw another finding on the same target path and not this one. Only that shows the detector looked at the path.
function sampleItems(valid, environment) {
  const revisions = observedRevisions(valid);
  return valid.map((s) => {
    const control = revisions.find((r) => r.source === s.source && r.detector === s.detector.id && r.at > s.observation.at && !r.ids.has(s.id) && r.paths.has(s.target.path));
    return {
      raw: s,
      at: s.observation.at,
      base: s.observation.revision,
      environment: { node: environment.node, detector: { id: s.detector.id, version: s.detector.version }, input: { kind: s.input.kind, v: s.input.v } },
      input: { kind: "eva.sample", ref: s.id, path: s.target.path },
      source: s.source,
      class: s.class,
      control: control?.revision ?? null,
      links: [`id:${s.id}`, `tgt:${s.detector.id}\0${s.class}\0${s.target.path}`, ...linksOf(s.evidence)],
    };
  });
}

// One detect candidate for each failure candidate that has a `sha:` evidence ID. Its control is an eva.revert record of its PR.
// A candidate with more than one PR has no control: the evidence does not say which PR a `sha:` ID belongs to.
function failureItems(candidates, evidence, environment, exclude) {
  const reverts = (Array.isArray(evidence?.records) ? evidence.records : []).filter((r) => r?.kind === "eva.revert" && typeof r.evidence === "string" && SHA.test(r.evidence.slice(4)) && r.evidence.startsWith("sha:"));
  const env = { node: environment.node, detector: { id: FAILURES_ID, version: String(FAILURES_VERSION) }, input: { kind: "eva.snapshot", v: 1 } };
  const items = [];
  for (const c of candidates) {
    const ids = (Array.isArray(c?.evidence) ? c.evidence : []).filter((e) => typeof e === "string" && ID.test(e)).sort(byText);
    if (typeof c?.class !== "string" || !ID.test(c.class)) exclude(c, "invalid");
    else if (!ids.some((e) => e.startsWith("sha:") && SHA.test(e.slice(4)))) exclude(c, "no-revision");
    else {
      const base = ids.find((e) => e.startsWith("sha:") && SHA.test(e.slice(4))).slice(4);
      const prs = [...new Set(ids.filter((e) => /^pr-\d+$/.test(e)))];
      const pr = prs.length === 1 ? Number(prs[0].slice(3)) : null;
      const control = reverts.filter((r) => r.pr === pr && r.evidence.slice(4) !== base).map((r) => r.evidence.slice(4)).sort(byText)[0] ?? null;
      // The ref holds only the class and the base: a later window that adds an issue to the candidate keeps the same ref.
      const ref = `fc-${hash([c.class, base]).slice(0, 29)}`;
      items.push({ raw: c, at: "", base, environment: env, input: { kind: "eva.failure", ref }, source: FAILURES_ID, class: c.class, control, links: [`id:${ref}`, ...linksOf(ids)] });
    }
  }
  return items;
}

// Builds the detect and clean ids of each item. One control belongs to one failure case. The later observation of a finding
// is the nearer one to the control, so it wins (then a fixed hash order). An item that another item holds is a duplicate.
function claimCases(items, repository, exclude) {
  const taken = new Set();
  const entries = [];
  const ordered = items.map((it) => ({ it, key: hash(it.raw) })).sort((a, b) => byText(b.it.at, a.it.at) || byText(a.key, b.key));
  for (const { it } of ordered) {
    const detect = { repository, base: it.base, input: it.input, expected: "detect" };
    detect.id = caseId(detect);
    const control = it.control && { repository, base: it.control, input: it.input, expected: "clean" };
    if (control) control.id = caseId(control);
    if (taken.has(detect.id) || (control && taken.has(control.id))) exclude(it.raw, "duplicate");
    else if (!control) exclude(it.raw, "no-control");
    else {
      taken.add(detect.id).add(control.id);
      entries.push({ it, detect, control });
    }
  }
  return entries.sort((a, b) => byText(a.detect.id, b.detect.id));
}

// Union-find over the shared link keys. Related failures end in one group, and the group key is a hash of its smallest case id.
function groupsOf(entries) {
  const parent = entries.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const owner = new Map();
  entries.forEach((e, i) => {
    for (const link of e.it.links) {
      if (owner.has(link)) parent[find(i)] = find(owner.get(link));
      else owner.set(link, i);
    }
  });
  const members = new Map();
  entries.forEach((e, i) => members.set(find(i), [...(members.get(find(i)) ?? []), e.detect.id]));
  return entries.map((_, i) => groupKey(members.get(find(i))));
}

// Freezes replay cases from Phase 1 output. Input:
// - repository, environment: { node }. The caller gives the Node major version, so the freeze reads no process state.
// - samples: delivery samples in any order (see sampleItems).
// - canReplay: the replay source check, `replayable` from sources.mjs. A test passes another to cover a class that replay cannot run yet.
// - failures: the result of rankFailures, or its candidates (see failureItems), and evidence: the result of parseRegressionEvidence.
// Returns { v, kind, repository, cases, exclusions, counts }. The same input in any order gives the same result.
export function freezeCases({ repository, environment, samples = [], failures = null, evidence = null, holdoutPercent = DEFAULT_HOLDOUT_PERCENT, privacy, canReplay = replayable } = {}) {
  if (typeof repository !== "string" || !REPO.test(repository)) throw new Error("repository must be owner/name");
  if (!posInt(environment?.node)) throw new Error("environment.node must be a positive integer");
  splitOf("", { holdoutPercent });

  const exclusions = [];
  const exclude = (raw, reason) => exclusions.push({ ref: `x-${hash(raw).slice(0, 16)}`, reason });
  const list = Array.isArray(failures) ? failures : failures?.candidates;
  const candidates = Array.isArray(list) ? list : [];
  // Replay reads the same list (replay.mjs, replayableCase): an item that replay cannot run is no case.
  const items = [...sampleItems(readSamples(samples, repository, privacy, exclude), environment), ...failureItems(candidates, evidence, environment, exclude)].filter((it) => {
    if (canReplay({ detector: it.environment.detector.id, input: it.input.kind, class: it.class }) === null) return true;
    exclude(it.raw, "not-replayable");
    return false;
  });
  const entries = claimCases(items, repository, exclude);
  const groups = groupsOf(entries);

  const cases = [];
  entries.forEach((e, i) => {
    const split = splitOf(groups[i], { holdoutPercent });
    const common = { v: CASE_V, kind: CASE_KIND, repository, group: groups[i], split, source: e.it.source, ...(typeof e.it.class === "string" && ID.test(e.it.class) ? { class: e.it.class } : {}), environment: e.it.environment, input: e.it.input };
    cases.push({ ...common, id: e.detect.id, base: e.detect.base, expected: "detect", pair: e.control.id });
    cases.push({ ...common, id: e.control.id, base: e.control.base, expected: "clean", pair: e.detect.id });
  });
  cases.sort((a, b) => byText(a.group, b.group) || byText(a.id, b.id));
  exclusions.sort((a, b) => byText(a.reason, b.reason) || byText(a.ref, b.ref));

  const byReason = Object.fromEntries(EXCLUSION_REASONS.map((r) => [r, exclusions.filter((x) => x.reason === r).length]));
  const bySplit = Object.fromEntries(SPLITS.map((s) => [s, cases.filter((c) => c.split === s).length]));
  const counts = { candidates: entries.length + exclusions.length, cases: entries.length, controls: entries.length, excluded: exclusions.length, byReason, bySplit };
  return { v: CASE_V, kind: CASES_KIND, repository, cases, exclusions, counts };
}
