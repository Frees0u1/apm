// `apm-flow merge-lock`: one landing at a time per repository. A lander acquires the lock before it rebases and
// releases it after its post-merge steps (or whenever it stops), so two landings never rebase onto, merge into or
// upgrade the same default branch at once; a second lander waits its turn. With --fleet (a merge that changes what
// running agents use: the CLI, its config schema, skills, the report envelope; the repository's preMerge steps say
// when) the lock also holds the fleet: `apm-flow spawn` and `apm-flow dispatch` start nothing, and the lander waits
// until no other agent runs before it merges. A lock not refreshed for STALE_MS is ignored, so a lander that died
// never blocks the queue for long.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pidAlive } from "./report.mjs";
import { readJson, writeJson } from "./state.mjs";

export const MERGE_LOCK = "merge-lock.json";
export const STALE_MS = 2 * 3600_000;

const file = (dir) => path.join(dir, MERGE_LOCK);

// The lock in force, or null (none, or stale).
export function activeLock(dir, now = Date.now()) {
  const l = readJson(file(dir), null);
  return l && now - Date.parse(l.seen || l.since) < STALE_MS ? l : null;
}
// The lock when it holds the fleet, else null.
export const fleetHold = (dir, now = Date.now()) => (activeLock(dir, now)?.fleet ? activeLock(dir, now) : null);

export const describeLock = (l) => `PR #${l.pr} is landing${l.fleet ? " an upgrade (the fleet is held)" : ""} on ${l.host}, since ${l.since}`;

// { ok, lock } or { ok: false, other }. The same PR acquiring again refreshes its lock and may add the fleet hold
// (never drop it: a fleet hold lasts until release).
export function takeLock(dir, { pr, fleet = false, now = Date.now(), host = os.hostname() }) {
  const other = activeLock(dir, now);
  if (other && other.pr !== pr) return { ok: false, other };
  const at = new Date(now).toISOString();
  const lock = { pr, fleet: Boolean(fleet || other?.fleet), host, since: other?.since || at, seen: at };
  fs.mkdirSync(dir, { recursive: true });
  writeJson(file(dir), lock);
  return { ok: true, lock };
}

// Removes the lock, only for the PR that holds it.
export function releaseLock(dir, pr) {
  const l = readJson(file(dir), null);
  if (!l) return null;
  if (l.pr !== pr) return `the merge lock belongs to PR #${l.pr}`;
  fs.rmSync(file(dir), { force: true });
  return null;
}

// The agents.md lines that keep the fleet busy: running, except the lander's own (its issue or PR) and agents
// `apm-flow spawn` started whose process has ended. Agents without a pid (subagents) count while their line runs.
export function busyAgents(text, { pr, issue = null }, alive = pidAlive) {
  const own = [`PR #${pr} lander `, ...(issue ? [`#${issue} lander `] : [])];
  return String(text || "")
    .split("\n")
    .filter((l) => / running -> /.test(l) && !own.some((o) => l.startsWith(o)))
    .filter((l) => {
      const pid = Number(/ · pid:(\d+)/.exec(l)?.[1]);
      return !(pid > 0) || alive(pid);
    })
    .map((l) => l.split(" · ")[0]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits for the lock (another lander's turn), then with fleet for the other agents to finish. Refreshes the lock
// while it waits. { ok: true, lock } or, after timeoutMs, { ok: false, other } (another lander still holds it) or
// { ok: false, busy } (agents still run; the fleet hold is dropped again, the lock kept for the lander to release).
// ledger() returns the agents.md text the fleet wait judges (the CLI heals it and leaves out agents whose report is due).
export async function acquire(dir, { pr, issue = null, fleet = false, timeoutMs = 30 * 60_000, intervalMs = 30_000, alive = pidAlive, log = () => {}, ledger = null }) {
  const until = Date.now() + timeoutMs;
  let t;
  for (;;) {
    t = takeLock(dir, { pr });
    if (t.ok) break;
    if (Date.now() >= until) return { ok: false, other: t.other };
    log(`waiting for the merge lock: ${describeLock(t.other)}`);
    await sleep(Math.min(intervalMs, Math.max(0, until - Date.now())));
  }
  if (!fleet) return { ok: true, lock: t.lock };
  const before = t.lock;
  for (;;) {
    const held = takeLock(dir, { pr, fleet: true }).lock;
    const agentsFile = path.join(dir, "agents.md");
    const text = ledger ? await ledger() : fs.existsSync(agentsFile) ? fs.readFileSync(agentsFile, "utf8") : "";
    const busy = busyAgents(text, { pr, issue }, alive);
    if (!busy.length) return { ok: true, lock: held };
    if (Date.now() >= until) {
      if (!before.fleet) writeJson(file(dir), { ...held, fleet: false });
      return { ok: false, busy };
    }
    log(`fleet held; waiting for: ${busy.join(", ")}`);
    await sleep(Math.min(intervalMs, Math.max(0, until - Date.now())));
  }
}
