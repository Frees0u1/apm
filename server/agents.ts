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

// The engine's overseer agent (overseer.json agent, written by workflow/lib/engine/overseer.mjs, which keeps one per
// repository from engine start); null when it has none.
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
