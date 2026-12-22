// Eva delivery snapshot: an offline, read-only, bounded read of the engine's run records, `merged` events and
// `implementer.event` records for one fixed UTC window, written as one versioned JSON document
// (workflow/spec/report.md, "Delivery snapshot").
// It imports no engine code: it never migrates, locks or writes the state directory.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBudget, DEFAULT_LIMITS, resolveLimits } from "./budget.mjs";

export const SNAPSHOT_VERSION = 1;
export { DEFAULT_LIMITS };
const SNAPSHOT_LIMITS = ["maxBytes", "maxFileBytes", "maxRecords"];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const EVENT_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LEGACY_EVENTS = ["events.1.jsonl", "events.jsonl"];
// The field patterns are shared with the sample format (scripts/eva/sample.mjs).
export const ID = /^[\w.:-]{1,64}$/;
const MODEL = /^(?!\/)(?![A-Za-z]:)(?!.*:\/)(?!.*\.\.)[\w.:/-]{1,64}$/;
export const SHA = /^[0-9a-f]{7,40}$/;
export const REPO = /^[\w.-]{1,64}\/[\w.-]{1,100}$/;
export const SAFE_PATH = /^(?![/~])(?!.*(^|\/)\.\.(\/|$))[\w.@+/-]{1,200}$/;
const MAX_FILES_PER_PR = 200;

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

export function parseInstant(v) {
  if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) <= 8.64e15 ? v : null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const list = (dir) => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return null;
  }
};

const newCoverage = () => ({ files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 });

const field = (cov, v, re) => {
  if (v == null) return null;
  if (typeof v === "string" && re.test(v)) return v;
  cov.nulled++;
  return null;
};
const time = (cov, v) => {
  if (v == null) return null;
  const ms = parseInstant(v);
  if (ms == null) {
    cov.nulled++;
    return null;
  }
  return new Date(ms).toISOString();
};

function projectRun(rec, cov) {
  const admitted = parseInstant(rec.times?.admitted);
  const run = typeof rec.run === "string" && ID.test(rec.run) ? rec.run : null;
  if (!run || admitted == null) return null;
  const t = rec.times ?? {};
  const f = rec.result?.findings;
  const findings = Array.isArray(f) ? f.length : Number.isSafeInteger(f) && f >= 0 ? f : null;
  return {
    admittedMs: admitted,
    updated: typeof t.updated === "string" ? t.updated : "",
    out: {
      run,
      role: field(cov, rec.role, ID),
      phase: field(cov, rec.phase, ID),
      attempt: Number.isSafeInteger(rec.attempt) && rec.attempt >= 0 ? rec.attempt : null,
      state: field(cov, rec.state, ID),
      ref: { issue: posInt(rec.ref?.issue), pr: posInt(rec.ref?.pr) },
      profile: field(cov, rec.profile, MODEL),
      provider: field(cov, rec.provider, MODEL),
      model: field(cov, rec.model, MODEL),
      times: {
        admitted: new Date(admitted).toISOString(),
        started: time(cov, t.started),
        ended: time(cov, t.ended),
        reported: time(cov, t.reported),
        updated: time(cov, t.updated),
      },
      result: { status: field(cov, rec.result?.status, ID), findings, head: field(cov, rec.result?.head, SHA) },
    },
  };
}

function projectMerged(rec, cov) {
  const at = parseInstant(rec.at);
  const pr = posInt(rec.pr);
  if (at == null || pr == null) return null;
  const files = [];
  if (Array.isArray(rec.files)) {
    for (const x of rec.files) {
      if (typeof x === "string" && SAFE_PATH.test(x)) {
        if (files.length < MAX_FILES_PER_PR) files.push(x);
        else cov.truncated++;
      } else cov.nulled++;
    }
  }
  return {
    atMs: at,
    out: {
      pr,
      issue: posInt(rec.issue),
      sha: field(cov, rec.sha, SHA),
      base: field(cov, rec.base, MODEL),
      at: new Date(at).toISOString(),
      files: files.sort(),
      origin: "unknown",
      domain: "unknown",
      size: "unknown",
    },
  };
}

function failureHash(key) {
  if (typeof key !== "string" || !key.startsWith("ci-fix:")) return null;
  const sep = key.indexOf(":", 7);
  if (sep < 0) return null;
  const part = key.slice(sep + 1);
  if (!part) return null;
  return crypto.createHash("sha256").update(part).digest("hex").slice(0, 16);
}

function projectCiEvent(rec, cov) {
  const at = parseInstant(rec.at);
  const issue = posInt(rec.issue);
  const head = field(cov, rec.head, SHA);
  const failures = failureHash(rec.key);
  if (failures == null && rec.key != null) cov.nulled++;
  if (at == null || issue == null || head == null || failures == null) return null;
  const pr = posInt(rec.pr);
  if (pr == null && rec.pr != null) cov.nulled++;
  return {
    atMs: at,
    out: {
      at: new Date(at).toISOString(),
      issue,
      pr,
      head,
      failures,
    },
  };
}

function projectImplementerEvent(rec, cov) {
  const at = parseInstant(rec.at);
  const issue = posInt(rec.issue);
  const event = field(cov, rec.event, ID);
  if (at == null || issue == null || event == null) return null;
  const pr = posInt(rec.pr);
  if (pr == null && rec.pr != null) cov.nulled++;
  return {
    atMs: at,
    out: {
      at: new Date(at).toISOString(),
      issue,
      pr,
      event,
    },
  };
}

function readRuns(dir, win, b, cov) {
  const root = path.join(dir, "runs");
  const names = list(root);
  if (!names) {
    cov.missing++;
    return [];
  }
  const files = [];
  const lo = dayOf(win.since - (win.until - win.since));
  const hi = dayOf(win.until);
  for (const n of names) {
    if (DAY.test(n)) {
      if (n < lo || n > hi) continue;
      for (const f of list(path.join(root, n)) ?? []) if (f.endsWith(".json")) files.push(path.join(root, n, f));
    } else if (n.endsWith(".json") && n !== "active.json") files.push(path.join(root, n));
  }
  for (const f of list(path.join(root, "_migrating")) ?? []) if (f.endsWith(".json")) files.push(path.join(root, "_migrating", f));
  const by = new Map();
  for (const file of files) {
    const text = b.read(file, cov);
    if (text == null) continue;
    if (!b.take(cov)) break;
    let rec;
    try {
      rec = JSON.parse(text);
    } catch {
      cov.invalid++;
      continue;
    }
    const p = isObject(rec) ? projectRun(rec, cov) : null;
    if (!p) {
      cov.invalid++;
      continue;
    }
    if (p.admittedMs >= win.until) {
      cov.afterCutoff++;
      continue;
    }
    if (p.admittedMs < win.since - (win.until - win.since)) continue;
    const old = by.get(p.out.run);
    if (!old || p.updated > old.updated) by.set(p.out.run, p);
  }
  return [...by.values()]
    .sort((x, y) => x.admittedMs - y.admittedMs || (x.out.run < y.out.run ? -1 : x.out.run > y.out.run ? 1 : 0))
    .map((p) => p.out);
}

function readEvents(dir, win, b, cov) {
  const root = path.join(dir, "events");
  const names = list(root);
  // The pre-day layout files are read in place, never migrated; dedupe covers a line that is in both layouts.
  const legacy = LEGACY_EVENTS.filter((n) => fs.existsSync(path.join(dir, n)));
  if (!names && !legacy.length) {
    cov.missing++;
    return { merged: [], ciEvents: [], implementerEvents: [] };
  }
  const lookbackSince = win.since - (win.until - win.since);
  const lo = dayOf(lookbackSince);
  const hi = dayOf(win.until);
  const files = legacy.map((n) => path.join(dir, n));
  for (const n of names ?? []) {
    const m = EVENT_FILE.exec(n);
    if (m && m[1] >= lo && m[1] <= hi) files.push(path.join(root, n));
  }
  const mergedBy = new Map();
  const ciBy = new Map();
  const impBy = new Map();
  outer: for (const file of files) {
    const text = b.read(file, cov);
    if (text == null) continue;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        cov.invalid++;
        continue;
      }
      if (!isObject(ev)) {
        cov.invalid++;
        continue;
      }
      if (ev.kind === "merged") {
        // At the limit the rest of this file is left; each later file is counted as truncated by the budget.
        if (!b.take(cov)) continue outer;
        const p = projectMerged(ev, cov);
        if (!p) {
          cov.invalid++;
          continue;
        }
        if (p.atMs >= win.until) {
          cov.afterCutoff++;
          continue;
        }
        if (p.atMs < win.since) continue;
        mergedBy.set(`${p.out.pr}\0${p.out.sha}`, p);
      } else if (ev.kind === "implementer.event" && ev.event === "ci-fix") {
        if (!b.take(cov)) continue outer;
        const p = projectCiEvent(ev, cov);
        if (!p) {
          cov.invalid++;
          continue;
        }
        if (p.atMs >= win.until) {
          cov.afterCutoff++;
          continue;
        }
        if (p.atMs < lookbackSince) continue;
        const k = `${p.out.issue}\0${p.out.head}\0${p.out.failures}`;
        const old = ciBy.get(k);
        if (!old || p.atMs < old.atMs) ciBy.set(k, p);
      } else if (ev.kind === "implementer.event") {
        if (!b.take(cov)) continue outer;
        const p = projectImplementerEvent(ev, cov);
        if (!p) {
          cov.invalid++;
          continue;
        }
        if (p.atMs >= win.until) {
          cov.afterCutoff++;
          continue;
        }
        if (p.atMs < lookbackSince) continue;
        impBy.set(`${p.out.issue}\0${p.out.event}\0${p.out.at}`, p);
      }
    }
  }
  const merged = [...mergedBy.values()]
    .sort((x, y) => x.atMs - y.atMs || x.out.pr - y.out.pr || String(x.out.sha).localeCompare(String(y.out.sha)))
    .map((p) => p.out);
  const ciEvents = [...ciBy.values()]
    .sort(
      (x, y) =>
        x.atMs - y.atMs ||
        x.out.issue - y.out.issue ||
        (x.out.head < y.out.head ? -1 : x.out.head > y.out.head ? 1 : 0) ||
        (x.out.failures < y.out.failures ? -1 : x.out.failures > y.out.failures ? 1 : 0),
    )
    .map((p) => p.out);
  const implementerEvents = [...impBy.values()]
    .sort(
      (x, y) =>
        x.atMs - y.atMs ||
        x.out.issue - y.out.issue ||
        (x.out.event < y.out.event ? -1 : x.out.event > y.out.event ? 1 : 0),
    )
    .map((p) => p.out);
  return { merged, ciEvents, implementerEvents };
}

// Reads `dir` (the engine state directory) and returns the snapshot. `since` and `until` are ISO instants or ms; both
// are required, and nothing defaults to the current time.
// `budget` is an optional shared budget (scripts/eva/budget.mjs); without one the reader makes its own from `limits`.
export function readSnapshot(dir, { since, until, limits = {}, repo = null, budget = null } = {}) {
  const s = parseInstant(since);
  const u = parseInstant(until);
  if (s == null || u == null) throw new Error("since and until are required ISO instants with a time zone");
  if (s >= u) throw new Error("since must be before until");
  const lim = resolveLimits(limits, SNAPSHOT_LIMITS);
  const win = { since: s, until: u };
  const b = budget ?? createBudget(lim);
  if (budget) for (const k of SNAPSHOT_LIMITS) lim[k] = budget.limits[k];
  const runCov = newCoverage();
  const eventCov = newCoverage();
  const runs = readRuns(dir, win, b, runCov);
  const { merged, ciEvents, implementerEvents } = readEvents(dir, win, b, eventCov);
  const snapshot = {
    v: SNAPSHOT_VERSION,
    kind: "eva.snapshot",
    repo: typeof repo === "string" && REPO.test(repo) ? repo : null,
    revision: null,
    window: { since: new Date(s).toISOString(), until: new Date(u).toISOString() },
    cutoff: new Date(u).toISOString(),
    limits: { maxBytes: lim.maxBytes, maxFileBytes: lim.maxFileBytes, maxRecords: lim.maxRecords },
    inputs: { runs: { recordVersion: 2 }, events: { kinds: ["merged", "implementer.event"] } },
    coverage: { runs: runCov, events: eventCov },
    runs,
    merged,
    ciEvents,
    implementerEvents,
  };
  // The revision names the content: the same input always gives the same revision.
  snapshot.revision = crypto.createHash("sha256").update(JSON.stringify([snapshot.window, runs, merged, ciEvents, implementerEvents])).digest("hex").slice(0, 16);
  return snapshot;
}

const USAGE = "usage: eva:snapshot --since <ISO> --until <ISO> [--state-dir <dir>] [--repo <owner/name>] [--max-bytes n] [--max-file-bytes n] [--max-records n]";

export async function main(argv, out = process.stdout) {
  const opts = {};
  const names = { "--since": "since", "--until": "until", "--state-dir": "stateDir", "--repo": "repo", "--max-bytes": "maxBytes", "--max-file-bytes": "maxFileBytes", "--max-records": "maxRecords" };
  for (let i = 0; i < argv.length; i += 2) {
    const k = names[argv[i]];
    if (!k || argv[i + 1] == null) throw new Error(USAGE);
    opts[k] = argv[i + 1];
  }
  if (!opts.since || !opts.until) throw new Error(`--since and --until are required. ${USAGE}`);
  const limits = {};
  for (const k of ["maxBytes", "maxFileBytes", "maxRecords"]) if (opts[k] != null) limits[k] = Number(opts[k]);
  let dir = opts.stateDir;
  if (!dir) {
    // statePath() does not create the directory (stateDir() does).
    const { statePath } = await import("../../workflow/lib/state.mjs");
    dir = statePath(process.cwd());
  }
  out.write(`${JSON.stringify(readSnapshot(dir, { since: opts.since, until: opts.until, limits, repo: opts.repo }), null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
