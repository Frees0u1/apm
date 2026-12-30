// The supervisor claim (supervisor-session.json in the state directory): one supervisor session per repository at a time.
// `apm-flow supervisor start` (or `supervisor claim`) takes it and prints its id; the holder refreshes it by id. A claim not
// refreshed for STALE_MS belongs to an supervisor that is gone. A claim changes only supervisor-session.json: runs, decisions,
// signals and runtime entries belong to the repository and stay where they are.
//
// supervisor-session.json: { id, host, since, seen, paseoAgentId?, agent?, briefQueue?, lastDeliveredAt? }. paseoAgentId is
// the claiming session's own Paseo agent (PASEO_AGENT_ID), so the board opens its conversation and the engine briefs it.
// agent is the supervisor agent the engine created when no session held the claim (engine/supervisor-agent.mjs); a claim
// keeps it. agent.briefs counts the briefs delivered to it, agent.at is its creation time and agent.version is the kit
// version that created it: all three drive the engine's rotation to a fresh agent. briefQueue holds one brief per send with its tries, backoff and last error. lastDeliveredAt
// is the last delivered brief. A rotated agent is recorded as previousAgent with rotated: true.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { withFileLock, withMutex } from "./mutex.mjs";
import { readJson, writeJson } from "./state.mjs";

export { withMutex };
export const LOCK = "supervisor-session.json";
export const LEGACY_LOCK = "overseer.json";
export const STALE_MS = 60 * 60_000;
// A claim in progress, so two claims at the same moment cannot both win; an older one was interrupted.
const MUTEX = "supervisor.claiming";

const lockFile = (dir) => path.join(dir, LOCK);

// One-time atomic migration from legacy supervisor-session.json to supervisor-session.json.
function migrateSessionFile(dir) {
  if (!dir) return;
  const target = lockFile(dir);
  const legacy = path.join(dir, LEGACY_LOCK);
  if (!fs.existsSync(target) && fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, target);
    } catch (e) {
      ignore("another process migrated overseer.json concurrently", e);
    }
  }
}

// supervisor-session.json as written, or null.
export const readSession = (dir) => {
  migrateSessionFile(dir);
  return readJson(lockFile(dir), null);
};

// The claim if an supervisor is online (refreshed within STALE_MS), else null.
export function activeSession(dir, now = Date.now()) {
  const lock = readSession(dir);
  return lock?.id && now - Date.parse(lock.seen) < STALE_MS ? lock : null;
}

// True when `agentId` is a supervisor agent the engine created (the recorded one or the rotated one). Such an agent also
// runs `supervisor start`, so a fresh claim can name it; it is not a maintainer's chat.
export const isEngineAgent = (lock, agentId) => Boolean(agentId) && (lock?.agent?.agentId === agentId || lock?.previousAgent?.agentId === agentId);

// Read-modify-write of supervisor-session.json under the claim mutex. edit(current) returns the new content, or undefined to
// leave it. Returns { ok, value } or { ok: false, busy: true }.
export function editSession(dir, edit, now = Date.now(), tries = 1) {
  fs.mkdirSync(dir, { recursive: true });
  const apply = () => {
    const cur = readSession(dir);
    const next = edit(cur);
    if (next !== undefined) writeJson(lockFile(dir), next);
    return { ok: true, value: next ?? cur };
  };
  if (tries > 1) return withFileLock(dir, MUTEX, apply, { now: () => now, tries });
  return withMutex(dir, now, apply, MUTEX);
}

function engineFields(lock) {
  const fields = {};
  for (const key of ["agent", "previousAgent", "asyncCards", "briefQueue"]) {
    if (lock?.[key]) fields[key] = lock[key];
  }
  return fields;
}

// {ok, lock, other?, resumed?, busy?}.
// mine: the id this supervisor holds. If the claim still carries it (fresh or stale: nobody took over), or the claim was
// taken by the same Paseo session (paseoAgentId), it is refreshed and keeps its id.
// Otherwise a new claim is refused while another supervisor is online, unless force (the maintainer's take-over); it gets
// a new id. paseoAgentId replaces the recorded one; a refresh without one keeps it.
export function claimSession(dir, { force = false, mine = null, now = Date.now(), host = os.hostname(), id = crypto.randomBytes(4).toString("hex"), paseoAgentId = null, authorizedAgentId = null } = {}) {
  let result;
  const r = editSession(dir, (current) => {
    const at = new Date(now).toISOString();
    // The holder by id, or the same Paseo session again (its PASEO_AGENT_ID, after a context reset): a refresh.
    if (current?.id && ((mine && current.id === mine) || (paseoAgentId && current.paseoAgentId === paseoAgentId))) {
      const lock = { ...current, seen: at, ...(paseoAgentId ? { paseoAgentId } : {}) };
      result = { ok: true, lock, resumed: true };
      return lock;
    }
    const other = activeSession(dir, now);
    // An engine agent's fresh claim passes to the engine's current or authorized agent with no force: the rotation moved
    // the rights, and the engine's own write that drops the old claim may have been refused.
    const handOff = Boolean(other && paseoAgentId && other.paseoAgentId !== paseoAgentId && isEngineAgent(current, other.paseoAgentId)
      && (paseoAgentId === current.agent?.agentId || paseoAgentId === authorizedAgentId));
    if (other && !force && !handOff) {
      result = { ok: false, other };
      return undefined;
    }
    // The engine's own supervisor agent stays recorded: a claim takes over the conversation, not the agent.
    const lock = { id, host, since: at, seen: at, ...(paseoAgentId ? { paseoAgentId } : {}), ...engineFields(current) };
    result = { ok: true, lock, ...(other ? { other } : {}) };
    return lock;
  }, now);
  return r.busy ? { ok: false, busy: true } : result;
}

// The session without its claim, when that claim belongs to `agentId` (its paseoAgentId); else `cur` unchanged. Call it
// inside an editSession write, so the check and the removal run under the claim mutex. The engine's agent record stays.
export function dropClaimOf(cur, agentId) {
  if (!agentId || !cur?.id || cur.paseoAgentId !== agentId) return cur;
  const { id, host, since, seen, paseoAgentId, ...rest } = cur;
  return rest;
}

// Releases the claim only for its holder (its id), so a stale session cannot drop a newer supervisor's claim. The
// engine's agent record stays.
export function releaseSession(dir, id, now = Date.now()) {
  let err = null;
  const r = editSession(dir, (lock) => {
    if (!lock?.id) {
      err = "no supervisor is online";
      return undefined;
    }
    if (lock.id !== id) {
      err = `the claim belongs to supervisor ${lock.id}, not ${id}`;
      return undefined;
    }
    return { ...engineFields(lock) };
  }, now);
  return r.busy ? "another supervisor is claiming right now; try again" : err;
}

export const describe = (lock, now = Date.now()) => `supervisor ${lock.id} on ${lock.host}, since ${lock.since}, last seen ${Math.round((now - Date.parse(lock.seen)) / 60_000)} min ago`;
