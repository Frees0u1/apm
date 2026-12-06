// The overseer's records for a repository, read from the kit's state directory on this host
// (${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/, workflow/lib/state.mjs): agents.md and overseer.json.
// Read-only. A missing or unreadable file means no agents, never an error on the board.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MergeLock } from "./logic";
import { itemAgents, parseLedger, type LedgerAgent } from "../shared/agents.ts";

// workflow/lib/overseer.mjs STALE_MS: a claim not refreshed for an hour belongs to an overseer that is gone.
export const CLAIM_STALE_MS = 60 * 60_000;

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

// The fresh claim's Paseo agent id, or null (no claim, stale, or claimed outside Paseo).
export function freshOverseer(claim: unknown, now = Date.now()): { fresh: boolean; paseoAgentId: string | null } {
  const c = claim as { seen?: unknown; paseoAgentId?: unknown } | null;
  const fresh = !!c && typeof c.seen === "string" && now - Date.parse(c.seen) < CLAIM_STALE_MS;
  return { fresh, paseoAgentId: fresh && typeof c!.paseoAgentId === "string" && c!.paseoAgentId ? c!.paseoAgentId : null };
}

// The board re-reads these on every poll with blocking reads; only the newest archives are kept (names sort by time).
export const MAX_ARCHIVES = 50;

export type RepoAgents = { ledger: LedgerAgent[]; overseer: string | null };

const subdirs = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).sort().map((p) => path.join(dir, p));
  } catch {
    return [];
  }
};

export function repoAgents(repo: string, base = stateBase(), now = Date.now()): RepoAgents {
  const dir = stateDirOf(repo, base);
  if (!dir) return { ledger: [], overseer: null };
  let claim: unknown = null;
  try {
    claim = JSON.parse(read(path.join(dir, "overseer.json")) ?? "null");
  } catch {}
  const { fresh, paseoAgentId } = freshOverseer(claim, now);
  // Archived overseers' ledgers (previous/*/agents.md) supply past agents; they never count as running from disk.
  const archived = subdirs(path.join(dir, "previous")).slice(-MAX_ARCHIVES).flatMap((d) => parseLedger(read(path.join(d, "agents.md")) ?? "", false));
  const current = parseLedger(read(path.join(dir, "agents.md")) ?? "", fresh);
  return { ledger: [...archived, ...current], overseer: paseoAgentId };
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
