// Each repository's overseer status (docs/design.md section 7), read from the kit's state directory on this host:
// ${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/ (workflow/lib/state.mjs). That is the state of the overseer
// working in this host's checkout of the repository. Read only: no writes, no locks, no apm-flow.
import { readdir, readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { Overseer, OverseerState } from "../shared/contracts.ts";

// The kit's rules: a lock refreshed within an hour is online (workflow/lib/overseer.mjs STALE_MS).
export const STALE_MS = 60 * 60_000;
// The scheduled dispatcher runs every schedule.intervalMinutes (default 10), a personal setting the board cannot
// read; three default intervals count as "scheduled".
export const SCHEDULED_MS = 30 * 60_000;

// The files the status is derived from; null when absent. previous: the archived records of earlier overseers.
export type StateFiles = {
  pausedDispatch: string | null;
  paused: string | null;
  overseer: string | null;
  watch: string | null;
  dispatch: string | null;
  dispatchLog: string | null;
  agents: string[];
  handled: string[];
  quotas: string[];
};

type Lock = { id?: string; host?: string; since?: string; seen?: string };
type WatchLock = { pid?: number; id?: string; host?: string };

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
const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

// "9h ago", "3d ago": the last sign of life, as on cards (client/format.ts age, without the import across sides).
export function ago(t: number, now: number): string {
  const m = Math.max(0, Math.round((now - t) / 60_000));
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24);
  return d < 14 ? `${d}d ago` : `${Math.round(d / 7)}w ago`;
}

// Every number the overseer or the dispatcher dispatched, from what they already store:
// - handled.txt: the numbers the overseer dispatched (apm-overseer skill), one per line, `# reason` allowed;
// - agents.md: one line per agent that reported, `#12 implementer …` or `PR #12 …` (older lines start `12 …`);
// - dispatch.json handled keys: `issue12` / `pr13`, the signals the dispatcher acted on;
// - logs/dispatch.log: `start <phase> issue #12 PR #13`, every run the dispatcher started.
// The archived copies of earlier overseers (previous/*/) count too. A PR the log ties to its issue counts once, as
// the issue; GitHub numbers issues and PRs in one sequence, so numbers never collide.
export function dispatchedOf(f: Pick<StateFiles, "handled" | "agents" | "dispatch" | "dispatchLog">): number[] {
  const seen = new Set<number>();
  const add = (n: number) => { if (Number.isSafeInteger(n) && n > 0) seen.add(n); };
  for (const text of f.handled) for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s*(?:#.*)?$/.exec(line);
    if (m) add(Number(m[1]));
  }
  for (const text of f.agents) for (const line of text.split("\n")) {
    const m = /^\s*(?:PR\s+)?#?(\d+)\s+\w/.exec(line);
    if (m) add(Number(m[1]));
  }
  const prOfIssue = new Set<number>();
  for (const m of (f.dispatchLog ?? "").matchAll(/\] start \S+ issue #(\d+)(?: PR #(\d+))?/g)) {
    add(Number(m[1]));
    if (m[2]) prOfIssue.add(Number(m[2]));
  }
  const handled = parse<{ handled?: Record<string, unknown> }>(f.dispatch)?.handled ?? {};
  for (const key of Object.keys(handled)) {
    const m = /^(issue|pr)(\d+)$/.exec(key);
    if (m && !(m[1] === "pr" && prOfIssue.has(Number(m[2])))) add(Number(m[2]));
  }
  for (const n of prOfIssue) seen.delete(n);
  return [...seen].sort((a, b) => a - b);
}

// The cached quota per provider (quota-<provider>.json, written by apm-flow's quota guard).
export function quotaText(files: string[]): string | null {
  const parts = files.flatMap((text) => {
    const q = parse<{ provider?: string; error?: string | null; windows?: { name?: string; usedPercent?: number }[] }>(text);
    if (!q?.provider) return [];
    if (q.error) return [`${q.provider}: ${q.error}`];
    const w = (q.windows ?? []).filter((x) => x.name && typeof x.usedPercent === "number").map((x) => `${x.name} ${x.usedPercent}%`);
    return w.length ? [`${q.provider} ${w.join(", ")}`] : [];
  });
  return parts.length ? parts.join("; ") : null;
}

// The status from the files (docs/design.md 7.3); the first rule that matches wins. alive: whether a pid runs here.
export function deriveOverseer(repo: string, dir: string | null, f: StateFiles | null, now: number, here = hostname(), alive: (pid: number) => boolean = isAlive): Overseer {
  const base = { repo, detail: null, host: null, since: null, seen: null, watching: false, dispatcherAt: null, quota: null, dispatched: [] as number[], dir };
  if (!dir || !f) return { ...base, state: "unknown" };
  const lock = parse<Lock>(f.overseer);
  const seenAt = time(lock?.seen);
  // A time in the future (a skewed clock) is not taken as fresh forever.
  const online = seenAt !== null && Math.abs(now - seenAt) < STALE_MS;
  const watch = parse<WatchLock>(f.watch);
  const watching = online && Number.isSafeInteger(watch?.pid) && watch!.pid! > 0 && typeof lock?.id === "string" && watch!.id === lock.id
    && watch!.host === here && alive(watch!.pid!);
  const lastRun = time(parse<{ lastRunAt?: unknown }>(f.dispatch)?.lastRunAt);
  const facts = {
    ...base, host: lock?.host ?? null, since: lock?.since ?? null, seen: lock?.seen ?? null, watching,
    dispatcherAt: iso(lastRun), quota: f.paused?.trim() || quotaText(f.quotas), dispatched: dispatchedOf(f),
  };
  const is = (state: OverseerState, detail: string | null = null): Overseer => ({ ...facts, state, detail });
  if (f.pausedDispatch !== null) return is("stopped", online ? "overseer online" : null);
  if (f.paused !== null) return is("paused", "quota");
  if (online) return is("running");
  if (lastRun !== null && Math.abs(now - lastRun) < SCHEDULED_MS) return is("scheduled");
  const last = Math.max(seenAt ?? -Infinity, lastRun ?? -Infinity);
  return is("off", Number.isFinite(last) ? `seen ${ago(last, now)}` : null);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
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
  const previous = (await list(join(dir, "previous"))).map((p) => join(dir, "previous", p));
  const all = async (name: string) => (await Promise.all([dir, ...previous].map((d) => readOr(join(d, name))))).filter((t): t is string => t !== null);
  const quotaNames = (await list(dir)).filter((n) => /^quota-[\w.-]+\.json$/.test(n));
  const [pausedDispatch, paused, overseer, watch, dispatch, dispatchLog, agents, handled, quotas] = await Promise.all([
    readOr(join(dir, "PAUSED_DISPATCH")), readOr(join(dir, "PAUSED")), readOr(join(dir, "overseer.json")), readOr(join(dir, "watch.json")),
    readOr(join(dir, "dispatch.json")), readOr(join(dir, "logs", "dispatch.log")), all("agents.md"), all("handled.txt"),
    Promise.all(quotaNames.map((n) => readOr(join(dir, n)))).then((xs) => xs.filter((t): t is string => t !== null)),
  ]);
  return { pausedDispatch, paused, overseer, watch, dispatch, dispatchLog, agents, handled, quotas };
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
