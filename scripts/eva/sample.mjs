// Eva delivery sample: the one record format that every detector emits after it reads a snapshot
// (workflow/spec/report.md, "Delivery sample"). Pure functions: no file, network or engine access.
import crypto from "node:crypto";
import { privateContent } from "../../server/github-privacy.mjs";
import { ID, REPO, SAFE_PATH, SHA, parseInstant } from "./snapshot.mjs";

export const SAMPLE_VERSION = { major: 1, minor: 0 };
export const SAMPLE_KIND = "eva.sample";
export const DOMAINS = ["frontend", "backend", "docs", "workflow", "unknown"];
export const SIZES = ["S", "M", "L", "unknown"];
export const MAX_EVIDENCE = 100;

const VERSION = /^(\d{1,4})\.(\d{1,4})$/;
const SYMBOL = /^[\w.$#:-]{1,100}$/;
const KNOWN = ["v", "kind", "id", "source", "domain", "size", "repository", "detector", "class", "target", "evidence", "observation", "input"];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => Number.isSafeInteger(v) && v > 0;

// The stable identity. It holds no time and no revision, and no line number: a finding keeps its id when the code moves.
export function sampleId(rec) {
  const t = rec?.target ?? {};
  const key = [rec?.repository, rec?.detector?.id, rec?.class, t.path ?? null, t.symbol ?? null];
  return crypto.createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32);
}

function checkExtra(value, where, errors, depth = 0) {
  if (typeof value === "string") {
    // A value of an unknown field is an ID: ASCII, no "/", no spaces, at most 64 characters. It cannot hold prose or a path.
    if (!ID.test(value)) errors.push(`${where}: free-text`);
  } else if (Array.isArray(value)) {
    if (depth > 4) errors.push(`${where}: too-deep`);
    else value.forEach((x, i) => checkExtra(x, `${where}[${i}]`, errors, depth + 1));
  } else if (isObject(value)) {
    if (depth > 4) errors.push(`${where}: too-deep`);
    else
      for (const [k, x] of Object.entries(value)) {
        if (!ID.test(k) || k === "__proto__") errors.push(`${where}.${k}: bad-key`);
        else checkExtra(x, `${where}.${k}`, errors, depth + 1);
      }
  } else if (value !== null && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) errors.push(`${where}: bad-type`);
}

function scanPrivate(value, where, errors, options, depth = 0) {
  if (depth > 6) return;
  if (typeof value === "string") {
    for (const kind of privateContent(value, options)) errors.push(`${where}: private-content (${kind})`);
  } else if (Array.isArray(value)) value.forEach((x, i) => scanPrivate(x, `${where}[${i}]`, errors, options, depth + 1));
  else if (isObject(value))
    for (const [k, x] of Object.entries(value)) {
      scanPrivate(k, `${where}.<key>`, errors, options, depth + 1);
      scanPrivate(x, `${where}.${k}`, errors, options, depth + 1);
    }
}

// Returns { ok: true, sample } or { ok: false, errors }. Each error reads "<field>: <code>".
// `options` go to privateContent (tests pass explicit `home` and `hostname`).
export function validateSample(rec, options) {
  if (!isObject(rec)) return { ok: false, errors: ["record: not-an-object"] };
  const m = typeof rec.v === "string" ? VERSION.exec(rec.v) : null;
  if (!m) return { ok: false, errors: ["v: bad-version"] };
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major !== SAMPLE_VERSION.major) return { ok: false, errors: [`v: unsupported-major (${major})`] };

  const errors = [];
  scanPrivate(rec, "record", errors, options);
  const str = (value, re, where) => {
    if (typeof value === "string" && re.test(value)) return value;
    errors.push(`${where}: ${value == null ? "missing" : "bad-value"}`);
    return null;
  };
  const oneOf = (value, set, where) => {
    if (set.includes(value)) return value;
    errors.push(`${where}: ${value == null ? "missing" : "bad-value"}`);
    return null;
  };

  if (rec.kind !== SAMPLE_KIND) errors.push("kind: bad-value");
  const source = rec.source === "unknown" ? "unknown" : str(rec.source, ID, "source");
  // A later minor version may add a domain or size value. This reader keeps it as "unknown".
  const later = minor > SAMPLE_VERSION.minor;
  const domain = later && typeof rec.domain === "string" && !DOMAINS.includes(rec.domain) ? "unknown" : oneOf(rec.domain, DOMAINS, "domain");
  const size = later && typeof rec.size === "string" && !SIZES.includes(rec.size) ? "unknown" : oneOf(rec.size, SIZES, "size");
  const repository = str(rec.repository, REPO, "repository");
  const cls = str(rec.class, ID, "class");

  let detector = null;
  if (isObject(rec.detector)) {
    detector = { id: str(rec.detector.id, ID, "detector.id"), version: str(rec.detector.version, ID, "detector.version") };
  } else errors.push("detector: missing");

  let target = null;
  if (isObject(rec.target)) {
    target = { path: null };
    // A canonical path only: the id hashes the string, so "./a" and "a" must not both pass.
    if (typeof rec.target.path === "string" && SAFE_PATH.test(rec.target.path) && rec.target.path.split("/").every((s) => s !== "" && s !== ".")) target.path = rec.target.path;
    else errors.push(`target.path: ${rec.target.path == null ? "missing" : "unsafe-path"}`);
    if (rec.target.line != null) {
      if (posInt(rec.target.line)) target.line = rec.target.line;
      else errors.push("target.line: bad-value");
    }
    if (rec.target.symbol != null) target.symbol = str(rec.target.symbol, SYMBOL, "target.symbol");
  } else errors.push("target: missing");

  let evidence = [];
  if (Array.isArray(rec.evidence) && rec.evidence.length <= MAX_EVIDENCE) {
    const ids = rec.evidence.map((e, i) => str(e, ID, `evidence[${i}]`));
    evidence = [...new Set(ids.filter(Boolean))].sort();
  } else errors.push(`evidence: ${Array.isArray(rec.evidence) ? "too-many" : "missing"}`);

  let observation = null;
  if (isObject(rec.observation)) {
    const at = typeof rec.observation.at === "string" && rec.observation.at.endsWith("Z") ? parseInstant(rec.observation.at) : null;
    if (at == null) errors.push("observation.at: bad-time");
    observation = { at: at == null ? null : new Date(at).toISOString(), revision: str(rec.observation.revision, SHA, "observation.revision") };
  } else errors.push("observation: missing");

  let input = null;
  if (isObject(rec.input)) {
    input = { kind: str(rec.input.kind, ID, "input.kind"), v: posInt(rec.input.v) ? rec.input.v : null };
    if (input.v == null) errors.push("input.v: bad-value");
  } else errors.push("input: missing");

  // A newer minor version may add fields, at the top level and in each object. The same or an older minor may not.
  const extra = {};
  const keepExtras = (src, known, dest, where) => {
    for (const k of Object.keys(src)) {
      if (known.includes(k)) continue;
      const name = where ? `${where}.${k}` : k;
      if (minor <= SAMPLE_VERSION.minor) errors.push(`${name}: unknown-field`);
      else if (!ID.test(k) || k === "__proto__") errors.push(`${name}: bad-key`);
      else {
        checkExtra(src[k], name, errors);
        dest[k] = src[k];
      }
    }
  };
  keepExtras(rec, KNOWN, extra, "");
  if (detector) keepExtras(rec.detector, ["id", "version"], detector, "detector");
  if (target) keepExtras(rec.target, ["path", "line", "symbol"], target, "target");
  if (observation) keepExtras(rec.observation, ["at", "revision"], observation, "observation");
  if (input) keepExtras(rec.input, ["kind", "v"], input, "input");

  if (!errors.length) {
    const expected = sampleId({ repository, detector, class: cls, target });
    if (rec.id !== expected) errors.push("id: mismatch");
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  return {
    ok: true,
    sample: { ...extra, v: rec.v, kind: SAMPLE_KIND, id: rec.id, source, domain, size, repository, detector, class: cls, target, evidence, observation, input },
  };
}

const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);

// Canonical JSON: sorted keys, one line, no trailing newline. The same sample always gives the same text.
export function serializeSample(sample) {
  return JSON.stringify(sortKeys(sample));
}

// Parses and validates one sample. Throws an Error with the validation errors.
export function parseSample(text, options) {
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    throw new Error("record: not-json");
  }
  const r = validateSample(rec, options);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.sample;
}
