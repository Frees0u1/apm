// The engine's records for a repository, read from the kit's state directory on this host
// (${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/, workflow/lib/state.mjs): runs/*.json and overseer.json.
// Read-only. A missing or unreadable file means no agents, never an error on the board.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MergeLock } from "./logic";
import { itemAgents, runsLedger, type LedgerAgent } from "../shared/agents.ts";

export const stateBase = (env: NodeJS.ProcessEnv = process.env) =>
  path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state"), "apm");

// The kit names the directory from the origin remote's spelling; the board's may differ in case.
export function stateDirOf(repo: string, base = stateBase()): string | null {
  const want = repo.replace("/", "-").toLowerCase();
  try {
    const hit = fs.readdirSync(base).find((d) => d.toLowerCase() === want);
    return hit ? path.join(base, hit) : null;
  } catch {
    return null;
  }
}

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// The engine's overseer agent (overseer.json agent, written by workflow/lib/engine/overseer.mjs when it creates one to
// answer its decisions); null when it has none.
export function overseerAgent(lock: unknown): string | null {
  const id = (lock as { agent?: { agentId?: unknown } } | null)?.agent?.agentId;
  return typeof id === "string" && id ? id : null;
}

export type RepoAgents = { ledger: LedgerAgent[]; overseer: string | null };

const json = (file: string): unknown => {
  try {
    return JSON.parse(read(file) ?? "null");
  } catch {
    return null;
  }
};

export function repoAgents(repo: string, base = stateBase()): RepoAgents {
  const dir = stateDirOf(repo, base);
  if (!dir) return { ledger: [], overseer: null };
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, "runs")).filter((n) => n.endsWith(".json"));
  } catch {}
  return { ledger: runsLedger(names.map((n) => json(path.join(dir, "runs", n)))), overseer: overseerAgent(json(path.join(dir, "overseer.json"))) };
}

// The merge locks `apm-flow merge-lock` holds for this repository on this host, one per base branch; [] when none
// or unreadable.
export function mergeLocksOf(repo: string, base = stateBase()): MergeLock[] {
  const dir = stateDirOf(repo, base);
  if (!dir) return [];
  try {
    const l = JSON.parse(read(path.join(dir, "merge-lock.json")) ?? "null");
    if (l?.v !== 2 || !l.locks || typeof l.locks !== "object") return [];
    return Object.values(l.locks).filter((x): x is MergeLock => !!x && typeof x === "object" && typeof (x as MergeLock).pr === "number");
  } catch {
    return [];
  }
}

export const agentsOf = (r: RepoAgents, numbers: number | number[]) =>
  itemAgents(r.ledger, Array.isArray(numbers) ? numbers : [numbers]).map((a) => ({ id: a.id!, role: a.role, status: a.status, since: a.since, provider: a.provider }));

export type CachedSnapshotItem = { body: string; at: string; login: string; bot: boolean; url?: string };
export type CachedSnapshotIssue = {
  number: number; title: string; body: string; labels: { name: string }[];
  type?: { name: string } | null; updated_at: string; items: CachedSnapshotItem[]; complete?: boolean;
};
export type CachedSnapshotPr = {
  number: number; title: string; body?: string; isDraft: boolean; headRefName?: string; headRefOid: string; baseRefName?: string;
  author: { login: string }; labels: { name: string }[]; updated_at: string; headAt?: string | null;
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
  const s = json(path.join(dir, "snapshot.json")) as CachedSnapshot | null;
  if (!s || s.v !== 1 || !Array.isArray(s.issues) || !Array.isArray(s.prs)) return null;
  if (typeof s.repo !== "string" || s.repo.toLowerCase() !== repo.toLowerCase()) return null;
  const age = now - Date.parse(s.at);
  return age >= 0 && age <= maxAgeMs ? s : null;
}
