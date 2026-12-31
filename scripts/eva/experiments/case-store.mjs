// Eva replay case store: one file of frozen replay cases for one granted repository, with finite limits
// (workflow/spec/report.md, "Replay case store"). An experiment module: scripts/eva/cases.mjs loads it with import()
// only after the gate said yes. Every path comes from experimentDir, and the gate is asked again before each write and prune.
import fs from "node:fs";
import path from "node:path";
import { experimentDir } from "../../../workflow/lib/eva-gate.mjs";
import { atomicWrite, guardWrite } from "../fsutil.mjs";
import { CASE_KIND, parseCase, serializeCase } from "./cases.mjs";

export const STORE_VERSION = 1;
export const STORE_KIND = "eva.case-store";
export const STORE_FILE = "cases.json";
export const DEFAULT_CASE_LIMITS = Object.freeze({ maxCases: 5000, maxBytes: 8 * 1024 * 1024, maxAgeDays: 90 });

const DAY_MS = 86_400_000;
// The scratch file of atomicWrite for cases.json: `.cases.json.<8 hex>.tmp`. Prune removes this name and nothing else.
const SCRATCH = /^\.cases\.json\.[0-9a-f]{8}\.tmp$/;

// The limits to use: each flag is a finite positive integer that is not above its default. Throws on anything else.
export function resolveLimits(given = {}) {
  const out = { ...DEFAULT_CASE_LIMITS };
  for (const [key, max] of Object.entries(DEFAULT_CASE_LIMITS)) {
    if (given[key] == null) continue;
    const v = given[key];
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`${key} must be a positive integer`);
    if (v > max) throw new Error(`${key} must not be above ${max}`);
    out[key] = v;
  }
  return out;
}

// Asks the gate and the signal. Returns the folder of the store. Throws the gate's reason on a no, or the abort reason.
function allowed({ env, slug, signal }) {
  signal?.throwIfAborted();
  return experimentDir({ env, slug, capability: "replay" });
}

const isExpired = (entry, now, maxAgeDays) => Date.parse(entry.storedAt) + maxAgeDays * DAY_MS < now;

// Drops each expired entry and its pair together, so that no orphan control stays.
function withoutExpired(entries, now, maxAgeDays) {
  const gone = new Set();
  for (const e of entries) if (isExpired(e, now, maxAgeDays)) gone.add(e.case.id).add(e.case.pair);
  const kept = entries.filter((e) => !gone.has(e.case.id));
  // A case whose pair is not among the kept cases is an orphan, whatever made it: drop it too.
  const ids = new Set(kept.map((e) => e.case.id));
  return kept.filter((e) => ids.has(e.case.pair));
}

// The incoming cases as validated records. Throws before any write when one case is invalid, belongs to another repository,
// or has a pair that is not in the same freeze: such a case would make the stored file unreadable.
function checkIncoming(cases, slug) {
  const pairs = new Map(cases.map((c) => [c?.id, c?.pair]));
  return cases.map((c, i) => {
    let ok;
    try {
      ok = parseCase(serializeCase(c));
    } catch (e) {
      throw new Error(`frozen case ${i} is refused: ${e.message}`);
    }
    if (ok.repository !== slug) throw new Error(`frozen case ${i} is refused: it belongs to another repository`);
    if (pairs.get(ok.pair) !== ok.id) throw new Error(`frozen case ${i} is refused: its pair is not in the freeze, or does not point back`);
    return ok;
  });
}

const render = (slug, entries) => `${JSON.stringify({ v: STORE_VERSION, kind: STORE_KIND, repository: slug, cases: entries.map((e) => ({ storedAt: e.storedAt, case: JSON.parse(serializeCase(e.case)) })) })}\n`;

// Reads the store file. A missing file is an empty store. A damaged file, or a file of another repository, throws.
function readFile(dir, slug) {
  const file = guardWrite(dir, path.join(dir, STORE_FILE));
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { entries: [], text: "" };
    throw e;
  }
  const bad = (why) => new Error(`${STORE_FILE} is damaged (${why}). Move the file away to start a new store.`);
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    throw bad("not-json");
  }
  if (rec?.kind !== STORE_KIND || rec.v !== STORE_VERSION || !Array.isArray(rec.cases)) throw bad("bad-header");
  if (rec.repository !== slug) throw new Error(`${STORE_FILE} belongs to ${String(rec.repository)}, not to ${slug}. Refused: two repositories share this folder key.`);
  const entries = rec.cases.map((e, i) => {
    if (typeof e?.storedAt !== "string" || Number.isNaN(Date.parse(e.storedAt))) throw bad(`cases[${i}].storedAt`);
    try {
      return { storedAt: e.storedAt, case: parseCase(JSON.stringify(e.case)) };
    } catch (err) {
      throw bad(`cases[${i}]: ${err.message}`);
    }
  });
  if (entries.some((e) => e.case.repository !== slug || e.case.kind !== CASE_KIND)) throw bad("repository");
  return { entries, text };
}

// The stored entries of one granted repository.
export function readStore({ env = process.env, slug, signal } = {}) {
  return readFile(allowed({ env, slug, signal }), slug).entries;
}

// Writes the store. The gate and the signal are asked again just before the rename, inside the write, so that a revocation
// or an abort during the write leaves the old file and no temp file.
function writeStore({ env, slug, signal, io = {} }, entries) {
  const dir = allowed({ env, slug, signal });
  const rename = io.rename ?? fs.renameSync;
  atomicWrite(dir, STORE_FILE, render(slug, entries), {
    ...io,
    rename: (from, to) => {
      allowed({ env, slug, signal });
      rename(from, to);
    },
  });
}

// Adds frozen cases (the result of freezeCases) to the store. Returns { written, added, kept, expired } or, when a limit
// stops it, { written: false, refused: <reason> } with nothing written.
export function addCases({ env = process.env, slug, frozen, now, limits, signal, io } = {}) {
  const lim = resolveLimits(limits);
  if (frozen?.repository !== slug || !Array.isArray(frozen.cases)) throw new Error("frozen cases belong to another repository");
  const incoming = checkIncoming(frozen.cases, slug);
  const dir = allowed({ env, slug, signal });
  const { entries: stored, text: before } = readFile(dir, slug);
  const live = withoutExpired(stored, now, lim.maxAgeDays);
  signal?.throwIfAborted();
  // A stored case keeps its first group and split (workflow/spec/report.md, "Scope of a group"). A pair is added whole, or not at all:
  // when either case of an incoming pair is stored, both incoming copies are dropped, so a changed control cannot leave an orphan.
  const have = new Set(live.map((e) => e.case.id));
  const storedAt = new Date(now).toISOString();
  const fresh = incoming.filter((c) => !have.has(c.id) && !have.has(c.pair)).map((c) => ({ storedAt, case: c }));
  const merged = [...live, ...fresh];
  const text = render(slug, merged);
  const counts = { added: fresh.length, kept: live.length, expired: stored.length - live.length };
  if (merged.length > lim.maxCases) return { written: false, refused: `the store would hold ${merged.length} cases; the limit is ${lim.maxCases}`, ...counts };
  if (Buffer.byteLength(text) > lim.maxBytes) return { written: false, refused: `the store would hold ${Buffer.byteLength(text)} bytes; the limit is ${lim.maxBytes}`, ...counts };
  signal?.throwIfAborted();
  if (text === before) return { written: false, ...counts };
  writeStore({ env, slug, signal, io }, merged);
  return { written: true, ...counts };
}

// Removes expired entries (with their pairs) and leftover scratch files of the store file. Touches no other name.
export function pruneStore({ env = process.env, slug, now, limits, signal, io } = {}) {
  const lim = resolveLimits(limits);
  const dir = allowed({ env, slug, signal });
  let rewritten = false;
  const { entries } = readFile(dir, slug);
  const live = withoutExpired(entries, now, lim.maxAgeDays);
  if (live.length !== entries.length) {
    writeStore({ env, slug, signal, io }, live);
    rewritten = true;
  }
  const removed = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  for (const name of names.filter((n) => SCRATCH.test(n)).sort()) {
    // A symlink or a folder with the scratch name is not ours: lstat does not follow it, and it stays.
    const file = path.join(dir, name);
    if (!fs.lstatSync(file).isFile()) continue;
    allowed({ env, slug, signal });
    fs.rmSync(file, { force: true });
    removed.push(name);
  }
  return { expired: entries.length - live.length, rewritten, scratch: removed };
}
