// The engine's records for a repository, read from the kit's state directory on this host
// (${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/, workflow/lib/state.mjs): runs/ (active.json and the day folders) and supervisor-session.json.
// Read-only. A missing or unreadable file means no agents, never an error on the board.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stateBase } from "./apm-paths.mjs";
import { itemAgents, runsLedger, type LedgerAgent } from "../shared/agents.ts";
import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";
import { STATE_VERSION } from "../shared/state-version.mjs";
import { readTextOrNull } from "./read-text.ts";
import { CARD_FACTS_MAX_AGE_MS, CARD_FACTS_VERSION } from "../shared/card-facts.mjs";
import { snapshotReadMaxAgeMs } from "../shared/snapshot-age.mjs";
import type { Raw as ProgressRaw } from "../shared/progress.ts";
import type { MergeQueueEntryLike, QueuedJobLike, RunLike } from "../shared/review-placement.d.mts";

export { stateBase };

// The kit names the directory from the origin remote's spelling; the board's may differ in case.
export function stateDirOf(repo: string, base = stateBase()): string | null {
  const want = repo.replace("/", "-").toLowerCase();
  try {
    const hit = fs.readdirSync(base).find((d) => d.toLowerCase() === want);
    return hit ? path.join(base, hit) : null;
  } catch (e) {
    ignore("an unreadable directory counts as no match", e);
    return null;
  }
}


// The engine's supervisor agent (supervisor-session.json agent, written by workflow/lib/engine/supervisor-agent.mjs when it creates one to
// answer its decisions); null when it has none.
export function supervisorAgent(lock: unknown): string | null {
  const id = (lock as { agent?: { agentId?: unknown } } | null)?.agent?.agentId;
  return typeof id === "string" && id ? id : null;
}

export type RepoAgents = { ledger: LedgerAgent[]; supervisor: string | null };

const json = (file: string): unknown => {
  try {
    return JSON.parse(readTextOrNull(file) ?? "null");
  } catch (e) {
    ignore("a file that is not JSON counts as no record", e);
    return null;
  }
};

// The oldest engine snapshot (and the records written from its time) the board accepts: its own limit, or the effective
// limit the live engine records in engine.json for an idle repository (shared/snapshot-age.mjs).
// The engine.json read happens only for an age past the board's own limit.
const readAgeMs = (dir: string, now: number, floorMs: number, age: number): number => (age <= floorMs ? floorMs : snapshotReadMaxAgeMs(json(path.join(dir, "engine.json")), now, floorMs));

export function repoAgents(repo: string, base = stateBase()): RepoAgents {
  const dir = stateDirOf(repo, base);
  if (!dir) return { ledger: [], supervisor: null };
  return { ledger: runsLedger(runRecords(dir)), supervisor: supervisorAgent(json(path.join(dir, "supervisor-session.json")) ?? json(path.join(dir, "overseer.json"))) };
}

// A file name for a run id (workflow/lib/engine/store.mjs `fileKey`): capitals are
// percent-encoded, so the board finds the indexed file without reading a folder.
const fileKey = (key: string) =>
  Array.from(String(key), (c) => (/[.A-Z]/.test(c) ? `%${c.charCodeAt(0).toString(16).toUpperCase()}` : encodeURIComponent(c))).join("");

// The state layout version in state.json, or null when it is missing or unreadable.
function stateVersionOf(dir: string): number | null {
  const v = json(path.join(dir, "state.json")) as { v?: unknown } | null;
  return typeof v?.v === "number" ? v.v : null;
}

// The card facts the engine writes each tick (workflow/lib/engine/card-facts.mjs):
// compact rows for open work, or null when the file is missing, unreadable, of
// another version, or older than the max age (a stopped engine or a failed
// snapshot writes none, so stale facts would keep showing long-gone agents).
export function cardFactsOf(dir: string, now: number = Date.now(), maxAgeMs: number = CARD_FACTS_MAX_AGE_MS): unknown[] | null {
  const doc = json(path.join(dir, "card-facts.json")) as { v?: unknown; at?: unknown; runs?: unknown } | null;
  if (!doc || doc.v !== CARD_FACTS_VERSION || typeof doc.at !== "string" || !Array.isArray(doc.runs)) return null;
  const age = now - Date.parse(doc.at);
  if (!Number.isFinite(age) || age < 0 || age > readAgeMs(dir, now, maxAgeMs, age)) return null;
  return doc.runs;
}

// The indexed run records only, by file name for each `{run: day}` entry of
// runs/active.json. Finished runs come from the card facts, so no day folder is scanned.
function indexedRecords(dir: string): unknown[] {
  const root = path.join(dir, "runs");
  const index = json(path.join(root, "active.json")) as Record<string, string> | null;
  if (!index || typeof index !== "object" || Array.isArray(index)) return [];
  const dayRe = /^\d{4}-\d{2}-\d{2}$/;
  const kept = parsedRecords.get(root) ?? new Map<string, ParsedRecord>();
  parsedRecords.set(root, kept);
  const files = new Set(Object.entries(index)
    .filter(([id, day]) => typeof id === "string" && id && typeof day === "string" && dayRe.test(day))
    .map(([id, day]) => path.join(root, day, `${fileKey(id)}.json`)));
  for (const f of kept.keys()) if (!files.has(f)) kept.delete(f);
  return [...files].map((f) => recordOf(kept, f));
}

const updatedOf = (r: unknown): number => {
  const t = (r as { times?: { updated?: unknown } } | null)?.times?.updated;
  const n = typeof t === "string" ? Date.parse(t) : NaN;
  return Number.isFinite(n) ? n : -Infinity;
};

const runIdOf = (r: unknown): string | null => {
  const id = (r as { run?: unknown } | null)?.run;
  return typeof id === "string" && id ? id : null;
};

type ParsedRecord = { mtimeMs: number; size: number; value: unknown };
const parsedRecords = new Map<string, Map<string, ParsedRecord>>();
// A repository left the settings: drop the parsed files of its state directory. The keys are state directories (`<dir>/runs`,
// `<dir>/<sub>`, `<dir>\0top`, `<dir>\0snapshot`), not repositories.
export function forgetRepo(repo: string, base = stateBase()): void {
  const dir = stateDirOf(repo, base);
  if (!dir) return;
  for (const key of [...parsedRecords.keys()]) {
    if (key === dir || key.startsWith(`${dir}${path.sep}`) || key.startsWith(`${dir}\0`)) parsedRecords.delete(key);
  }
}
// The parsed files of one cache key; the records are shared, so callers must not change them.
function keptOf(key: string): Map<string, ParsedRecord> {
  let kept = parsedRecords.get(key);
  if (!kept) parsedRecords.set(key, (kept = new Map()));
  return kept;
}
function recordOf(kept: Map<string, ParsedRecord>, file: string): unknown {
  // The status is read before the content: a change in between shows as a new parse on the next read.
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    ignore("a file that is gone leaves the cache; the caller reads it as missing", e);
    kept.delete(file);
    return null;
  }
  const hit = kept.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.value;
  const value = json(file);
  // A file that could not be read or parsed (a half-written record) is not kept: the next read tries it again.
  if (value === null) kept.delete(file);
  else kept.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  return value;
}

// The run records the board needs: runs/active.json (the live and unrouted runs, id -> day), the last two UTC day folders
// (runs/<YYYY-MM-DD>/<run>.json) and the top-level files an unmigrated state still has.
function boundedRecords(dir: string): unknown[] {
  const root = path.join(dir, "runs");
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch (e) {
    ignore("no runs directory: no runs", e);
  }
  const files = new Set<string>(names.filter((n) => n.endsWith(".json") && n !== "active.json").map((n) => path.join(root, n)));
  const index = json(path.join(root, "active.json")) as Record<string, string> | null;
  // A day folder holding an indexed run is read whole (the id's file name is the engine's own encoding).
  const dayRe = /^\d{4}-\d{2}-\d{2}$/;
  const days = new Set([...names.filter((n) => dayRe.test(n)).sort().slice(-2), ...Object.values(index ?? {}).filter((d) => dayRe.test(d))]);
  for (const day of days) {
    try {
      for (const n of fs.readdirSync(path.join(root, day))) if (n.endsWith(".json")) files.add(path.join(root, day, n));
    } catch (e) {
      ignore("a day folder that vanished holds no runs", e);
    }
  }
  // A record is parsed again only when its file changed (modification time, size). The entries of one state directory
  // keep only the files of this read, so a removed record goes. The records are shared: callers must not change them.
  const kept = keptOf(root);
  for (const f of kept.keys()) if (!files.has(f)) kept.delete(f);
  return [...files].map((f) => recordOf(kept, f));
}

// The merged run records the board reads: the indexed records plus the card
// facts, by run id, with the newer `times.updated` winning (a tie keeps the
// live indexed record: the facts row can only be older than or equal to it).
// A missing, unreadable, versioned or stale facts file, or a state directory
// newer than this build reads, uses the bounded scan, so no card loses data.
function runRecords(dir: string): unknown[] {
  const version = stateVersionOf(dir);
  if (version !== null && version > STATE_VERSION) return boundedRecords(dir);
  const facts = cardFactsOf(dir);
  if (!facts) return boundedRecords(dir);
  const merged = new Map<string, unknown>();
  for (const r of indexedRecords(dir)) {
    const id = runIdOf(r);
    if (id) merged.set(id, r);
  }
  for (const f of facts) {
    const id = runIdOf(f);
    if (!id) continue;
    const old = merged.get(id);
    if (!old || updatedOf(f) > updatedOf(old)) merged.set(id, f);
  }
  return [...merged.values()];
}

// The engine's v3 records for this repository on this host, for the cards' progress line: the implementer bindings
// (implementers/<issue>.json), the reviewer records (reviews/pr-<n>.json) and the stalls (stalls.json). Empty maps when
// there is no state directory or a file is unreadable.
type Binding = NonNullable<ProgressRaw["binding"]>;
type Review = NonNullable<ProgressRaw["review"]>;
type Stall = { reason: string; issue?: number; pr?: number };
type RunWait = NonNullable<ProgressRaw["runWaits"]>[number];
export type EngineRecords = {
  bindings: Map<number, Binding>;
  reviews: Map<number, Review>;
  stalls: Stall[];
  runWaits: Map<number, RunWait[]>;
  mergeQueue: { prs?: MergeQueueEntryLike[]; holds?: MergeQueueEntryLike[] } | null;
  queued: QueuedJobLike[];
  runs: RunLike[];
};
// The optional facts of the Recently merged row that the engine wrote into `merged` events (events/<UTC day>.jsonl).
type MergedLocal = { pr: number; priority?: string; epic?: boolean; rework?: number };
// Reads only the day files named in `days` (UTC `YYYY-MM-DD`), never the whole history. A missing file or a torn line is skipped.
export function mergedLocalOf(repo: string, days: readonly string[], base = stateBase()): MergedLocal[] {
  const dir = stateDirOf(repo, base);
  if (!dir) return [];
  const out: MergedLocal[] = [];
  for (const day of new Set(days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, "events", `${day}.jsonl`), "utf8");
    } catch (e) {
      ignore("a day with no event file holds no merges", e);
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.includes('"merged"')) continue;
      try {
        const e = JSON.parse(line) as { kind?: string; pr?: unknown; priority?: unknown; epic?: unknown; rework?: unknown };
        if (e.kind !== "merged" || typeof e.pr !== "number") continue;
        out.push({ pr: e.pr, ...(typeof e.priority === "string" ? { priority: e.priority } : {}), ...(e.epic === true ? { epic: true } : {}), ...(typeof e.rework === "number" ? { rework: e.rework } : {}) });
      } catch (e) {
        ignore("a torn event line is skipped", e);
      }
    }
  }
  return out;
}

export function engineRecordsOf(repo: string, base = stateBase()): EngineRecords {
  const out: EngineRecords = { bindings: new Map(), reviews: new Map(), stalls: [], runWaits: new Map(), mergeQueue: null, queued: [], runs: [] };
  const dir = stateDirOf(repo, base);
  if (!dir) return out;
  const records = <T>(sub: string): T[] => {
    try {
      const files = new Set(fs.readdirSync(path.join(dir, sub)).filter((n) => n.endsWith(".json")).map((n) => path.join(dir, sub, n)));
      const kept = keptOf(path.join(dir, sub));
      for (const f of kept.keys()) if (!files.has(f)) kept.delete(f);
      return [...files].map((f) => recordOf(kept, f) as T | null).filter((x): x is T => !!x);
    } catch (e) {
      ignore("a missing or unreadable record directory holds no records", e);
      return [];
    }
  };
  const top = <T>(name: string): T | null => recordOf(keptOf(`${dir}\0top`), path.join(dir, name)) as T | null;
  for (const b of records<Binding & { issue?: unknown }>("implementers")) if (typeof b.issue === "number") out.bindings.set(b.issue, b);
  for (const r of records<Review & { pr?: unknown }>("reviews")) if (typeof r.pr === "number") out.reviews.set(r.pr, r);
  const allRuns = runRecords(dir).filter((r): r is RunLike & { wait?: RunWait["wait"] | null } => !!r && typeof r === "object" && typeof (r as { state?: unknown }).state === "string");
  out.runs = allRuns;
  // A verifier run that subscribed (runs/<id>.json `wait`) waits on its PR; the reviewer's wait is on its slot.
  for (const r of allRuns) {
    if (r.role !== "verifier" || !r.wait || typeof r.ref?.pr !== "number") continue;
    out.runWaits.set(r.ref.pr, [...(out.runWaits.get(r.ref.pr) ?? []), { role: r.role, wait: r.wait }]);
  }
  out.stalls = (top<{ stalls?: Stall[] }>("stalls.json")?.stalls ?? []);
  const mq = top<{ prs?: MergeQueueEntryLike[]; holds?: MergeQueueEntryLike[] }>("merge-queue.json");
  if (mq && (Array.isArray(mq.prs) || Array.isArray(mq.holds))) out.mergeQueue = mq;
  const q = top<QueuedJobLike[] | { jobs?: QueuedJobLike[] }>("queue.json");
  out.queued = Array.isArray(q) ? q : Array.isArray(q?.jobs) ? q.jobs : [];
  return out;
}

export const agentsOf = (r: RepoAgents, numbers: number | number[]) =>
  itemAgents(r.ledger, Array.isArray(numbers) ? numbers : [numbers]).map((a) => ({ id: a.id!, role: a.role, status: a.status, since: a.since, provider: a.provider }));

export type CachedSnapshotItem = { body: string; at: string; login: string; bot: boolean; url?: string };
export type CachedSnapshotIssue = {
  number: number; title: string; body: string; labels: { name: string }[];
  type?: { name: string } | null; updated_at: string; items: CachedSnapshotItem[]; complete?: boolean;
  // The body's last edit and its editor (workflow/lib/engine/snapshot.mjs): an edit after the plan makes it stale.
  lastEditedAt?: string | null; editor?: string | null; editorBot?: boolean;
};
export type CachedSnapshotPr = {
  number: number; title: string; body?: string; isDraft: boolean; headRefName?: string; headRefOid: string; baseRefName?: string;
  author: { login: string }; labels: { name: string }[]; updated_at: string; headAt?: string | null; mergeable?: string | null;
  statusCheckRollup?: { __typename?: string; name?: string; status?: string; conclusion?: string; context?: string; state?: string }[];
  comments: CachedSnapshotItem[];
  reviewItems: (CachedSnapshotItem & { approved?: boolean; changes?: boolean; commit?: string | null })[];
  complete?: boolean;
};
export type CachedSnapshot = { v: number; repo: string; at: string; issues: CachedSnapshotIssue[]; prs: CachedSnapshotPr[] };

// Reads the engine's cached snapshot.json when present and younger than maxAgeMs (default 15 min, matching the
// webhook-backed 10 min cache with margin); null when missing, stale, or unreadable.
export function repoSnapshot(repo: string, maxAgeMs = 15 * 60_000, base = stateBase(), now = Date.now()): CachedSnapshot | null {
  const dir = stateDirOf(repo, base);
  if (!dir) return null;
  const s = recordOf(keptOf(`${dir}\0snapshot`), path.join(dir, "snapshot.json")) as CachedSnapshot | null;
  if (!s || s.v !== 1 || !Array.isArray(s.issues) || !Array.isArray(s.prs)) return null;
  if (!sameName(s.repo, repo)) return null;
  const age = now - Date.parse(s.at);
  return age >= 0 && age <= readAgeMs(dir, now, maxAgeMs, age) ? s : null;
}

// The order the engine takes new Ready and Backlog work (dispatch-order.json, workflow/spec/engine.md): issue numbers,
// next first. Null when the record is missing, unreadable, of another version, or older than the snapshot window.
export type DispatchOrder = { at: string; ready: number[]; backlog: number[] };
export function dispatchOrderOf(repo: string, base = stateBase(), now = Date.now(), maxAgeMs = 15 * 60_000): DispatchOrder | null {
  const dir = stateDirOf(repo, base);
  if (!dir) return null;
  const r = json(path.join(dir, "dispatch-order.json")) as { v?: unknown; at?: unknown; ready?: unknown; backlog?: unknown } | null;
  const numbers = (x: unknown): x is number[] => Array.isArray(x) && x.every((n) => Number.isInteger(n));
  if (!r || r.v !== 1 || typeof r.at !== "string" || !numbers(r.ready) || !numbers(r.backlog)) return null;
  const age = now - Date.parse(r.at);
  return age >= 0 && age <= readAgeMs(dir, now, maxAgeMs, age) ? { at: r.at, ready: r.ready, backlog: r.backlog } : null;
}

const stripAt = (file: string): string => {
  const raw = readTextOrNull(file);
  if (raw === null) return "";
  try {
    const doc = JSON.parse(raw);
    if (doc && typeof doc === "object" && !Array.isArray(doc)) {
      delete (doc as Record<string, unknown>).at;
      return JSON.stringify(doc);
    }
  } catch (e) {
    ignore("half-written or non-JSON file: fall back to raw text", e);
  }
  return raw;
};

// Stable digest of the local engine files that back board lists (ignoring top-level `at` timestamps), so idle ticks
// do not emit spurious boardChanges events. Null when the repository has no state directory.
export function boardStateFingerprint(repo: string, base = stateBase()): string | null {
  const dir = stateDirOf(repo, base);
  if (!dir) return null;
  const hash = crypto.createHash("sha256");
  for (const name of ["snapshot.json", "card-facts.json", "merge-queue.json", "dispatch-order.json"]) {
    hash.update(name);
    hash.update("\0");
    hash.update(stripAt(path.join(dir, name)));
    hash.update("\0");
  }
  return hash.digest("hex");
}
