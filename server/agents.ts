// The engine's records for a repository, read from the kit's state directory on this host
// (${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/, workflow/lib/state.mjs): runs/*.json and overseer.json.
// Read-only. A missing or unreadable file means no agents, never an error on the board.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MergeLock } from "./logic";
import { itemAgents, runsLedger, type LedgerAgent } from "../shared/agents.ts";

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

// The overseer's Paseo agent: the fresh claim's session agent, else the agent the engine created to answer its
// decisions (overseer.json agent); null when neither.
export function overseerAgent(claim: unknown, now = Date.now()): string | null {
  const c = claim as { seen?: unknown; paseoAgentId?: unknown; agent?: { agentId?: unknown } } | null;
  const fresh = !!c && typeof c.seen === "string" && now - Date.parse(c.seen) < CLAIM_STALE_MS;
  if (fresh && typeof c!.paseoAgentId === "string" && c!.paseoAgentId) return c!.paseoAgentId;
  return typeof c?.agent?.agentId === "string" && c.agent.agentId ? c.agent.agentId : null;
}

export type RepoAgents = { ledger: LedgerAgent[]; overseer: string | null };

const json = (file: string): unknown => {
  try {
    return JSON.parse(read(file) ?? "null");
  } catch {
    return null;
  }
};

export function repoAgents(repo: string, base = stateBase(), now = Date.now()): RepoAgents {
  const dir = stateDirOf(repo, base);
  if (!dir) return { ledger: [], overseer: null };
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, "runs")).filter((n) => n.endsWith(".json"));
  } catch {}
  return { ledger: runsLedger(names.map((n) => json(path.join(dir, "runs", n)))), overseer: overseerAgent(json(path.join(dir, "overseer.json")), now) };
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
