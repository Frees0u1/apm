// Each repository's engine and overseer status (docs/design.md section 7), read from the kit's state directory on this
// host: ${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/ (workflow/lib/state.mjs). The engine runs the delivery
// loop; an overseer session only answers its decision requests. Read only: no writes, no locks, no apm-flow.
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Overseer, OverseerState } from "../shared/contracts.ts";

// The kit's rules: a claim refreshed within an hour is online (workflow/lib/overseer.mjs STALE_MS); the engine is
// stale when its last tick is older than three intervals (workflow/lib/engine/tick.mjs engineStale).
export const STALE_MS = 60 * 60_000;
export const DEFAULT_INTERVAL_SECONDS = 30;

// The files the status is derived from; null when absent. runs: every runs/<run>.json.
export type StateFiles = { overseer: string | null; engine: string | null; usage: string | null; runs: string[] };

const parse = <T>(text: string | null): T | null => {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" ? (v as T) : null;
  } catch {
    return null;
  }
};
const time = (v: unknown): number | null => {
  const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

// "9h ago", "3d ago": the last sign of life, as on cards (client/format.ts age, without the import across sides).
export function ago(t: number, now: number): string {
  const m = Math.max(0, Math.round((now - t) / 60_000));
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 14 ? `${d}d ago` : `${Math.round(d / 7)}w ago`;
}

// Every issue (or PR without an issue) the engine started a run for, from the run registry.
export function dispatchedOf(runs: string[]): number[] {
  const seen = new Set<number>();
  for (const text of runs) {
    const ref = parse<{ ref?: { issue?: unknown; pr?: unknown } }>(text)?.ref;
    const n = Number(ref?.issue ?? ref?.pr);
    if (Number.isSafeInteger(n) && n > 0) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

// The usage Paseo reported per provider (usage.json, written by the engine's quota step).
type Usage = { providers?: Record<string, { error?: unknown; windows?: { label?: string; id?: string; usedPct?: number }[] }> };
export function quotaText(text: string | null): string | null {
  const parts = Object.entries(parse<Usage>(text)?.providers ?? {}).flatMap(([id, p]) => {
    if (p?.error) return [`${id}: ${typeof p.error === "string" ? p.error : "error"}`];
    const w = (p?.windows ?? []).filter((x) => typeof x.usedPct === "number").map((x) => `${x.label ?? x.id} ${Math.round(x.usedPct!)}%`);
    return w.length ? [`${id} ${w.join(", ")}`] : [];
  });
  return parts.length ? parts.join("; ") : null;
}

// The status from the files (docs/design.md 7.3): running while the engine ticks, off when it stopped.
export function deriveOverseer(repo: string, dir: string | null, f: StateFiles | null, now: number): Overseer {
  const base = { repo, detail: null, host: null, since: null, seen: null, engineAt: null, quota: null, dispatched: [] as number[], dir };
  if (!dir || !f) return { ...base, state: "unknown" };
  const lock = parse<{ id?: string; host?: string; since?: string; seen?: string }>(f.overseer);
  const seenAt = time(lock?.seen);
  // A time in the future (a skewed clock) is not taken as fresh forever.
  const online = !!lock?.id && seenAt !== null && Math.abs(now - seenAt) < STALE_MS;
  const health = parse<{ lastTick?: string; intervalSeconds?: number }>(f.engine);
  const tick = time(health?.lastTick);
  const ticking = tick !== null && Math.abs(now - tick) <= 3 * (health?.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS) * 1000;
  const facts = {
    ...base, host: online ? lock?.host ?? null : null, since: online ? lock?.since ?? null : null, seen: lock?.seen ?? null,
    engineAt: tick === null ? null : new Date(tick).toISOString(), quota: quotaText(f.usage), dispatched: dispatchedOf(f.runs),
  };
  const is = (state: OverseerState, detail: string | null = null): Overseer => ({ ...facts, state, detail });
  if (ticking) return is("running", online ? "overseer online" : null);
  return is("off", tick !== null ? `ticked ${ago(tick, now)}` : null);
}

export const stateRoot = (env: NodeJS.ProcessEnv = process.env) => join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "apm");

// The kit names the directory <owner>-<name> after the checkout's origin remote; GitHub names are case-insensitive.
export function stateDirName(repo: string, names: string[]): string | null {
  const want = repo.replace("/", "-").toLowerCase();
  return names.find((n) => n.toLowerCase() === want) ?? null;
}

const readOr = (path: string) => readFile(path, "utf8").then((t) => t, () => null);
const list = (path: string) => readdir(path).then((x) => x, () => [] as string[]);

async function readFiles(dir: string): Promise<StateFiles> {
  const runNames = (await list(join(dir, "runs"))).filter((n) => n.endsWith(".json"));
  const [overseer, engine, usage, runs] = await Promise.all([
    readOr(join(dir, "overseer.json")), readOr(join(dir, "engine.json")), readOr(join(dir, "usage.json")),
    Promise.all(runNames.map((n) => readOr(join(dir, "runs", n)))).then((xs) => xs.filter((t): t is string => t !== null)),
  ]);
  return { overseer, engine, usage, runs };
}

export async function readOverseers(repos: string[], now = Date.now()): Promise<Overseer[]> {
  const root = stateRoot();
  const names = await list(root);
  return Promise.all(repos.map(async (repo) => {
    const name = stateDirName(repo, names);
    const dir = name ? join(root, name) : null;
    return deriveOverseer(repo, dir, dir ? await readFiles(dir) : null, now);
  }));
}
