// The supervisor's mode (workflow/spec/supervisor.md): idle, copilot or autopilot.
//
// The mode is runtime state only (not in profile config), so the maintainer switches it from the board or
// `apm-flow supervisor mode` and the engine honors it immediately (every tick, every `apm-flow decide`), with no
// profile save and no restart. It lives in supervisor-mode.json in the state directory: { mode, by, at }.
//
// When supervisor-mode.json does not exist yet, the default is `copilot`. Legacy `supervisor.mode` in old profiles is
// migrated once into supervisor-mode.json by `workflow/lib/config/upgrade.mjs`.
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { readJson, writeJson } from "./state.mjs";
import { activeSession, isEngineAgent } from "./supervisor-session.mjs";

export const SUPERVISOR_MODES = ["idle", "copilot", "autopilot"];
export const DEFAULT_SUPERVISOR_MODE = "copilot";
export const MODE_FILE = "supervisor-mode.json";

const FROM_LEGACY = { on: "autopilot", recommend: "copilot", off: "idle" };

export const isSupervisorMode = (m) => SUPERVISOR_MODES.includes(m);
export const normalizeLegacyMode = (m) => (isSupervisorMode(m) ? m : FROM_LEGACY[m] ?? null);

// The runtime record as written, or null (a missing or damaged file, or an unknown mode, reads as unset).
export function readMode(dir) {
  const r = dir ? readJson(path.join(dir, MODE_FILE), null) : null;
  return r && isSupervisorMode(r.mode) ? r : null;
}

// The mode in force: the maintainer's runtime switch in supervisor-mode.json, else `copilot`.
export const supervisorModeOf = (_config, dir = null) => readMode(dir)?.mode ?? DEFAULT_SUPERVISOR_MODE;

// Switches the mode. Atomic (writeJson replaces the file), so a reader sees the old or the new mode, never a torn one.
// `authorize: true` (maintainer-initiated Autopilot click/command) grants a single-use token (`authorizePending`) so
// the engine archives any old agent, creates one fresh Autopilot agent, and binds `authorizedAgentId` to it.
export function setMode(dir, mode, { by = null, now = Date.now(), authorize = false } = {}) {
  if (!isSupervisorMode(mode)) throw new Error(`the supervisor mode is one of ${SUPERVISOR_MODES.join(", ")}, not ${JSON.stringify(mode)}`);
  fs.mkdirSync(dir, { recursive: true });
  const previous = readMode(dir)?.mode ?? null;
  const record = {
    mode,
    by,
    at: new Date(now).toISOString(),
    authorizedAgentId: null,
    authorizePending: mode === "autopilot" && Boolean(authorize),
    reauthNotified: false,
    boundClaim: false,
  };
  writeJson(path.join(dir, MODE_FILE), record);
  try {
    stateOf(dir).events.append({ kind: "supervisor.mode", mode, from: previous, by, ...(record.authorizePending ? { authorizePending: true } : {}) }, now);
  } catch (e) {
    ignore("mode switch outside an initialized engine state directory: no event appended", e);
  }
  return record;
}

// Atomically binds a newly created Autopilot agent to the maintainer's single-use authorization.
export function bindAuthorizedAgent(dir, agentId, { now = Date.now() } = {}) {
  const cur = readMode(dir);
  // Only the maintainer's pending click authorizes: a click withdrawn while the agent was created leaves no rights.
  if (!cur || cur.mode !== "autopilot" || !cur.authorizePending || !agentId) return null;
  const next = { ...cur, authorizedAgentId: agentId, authorizePending: false, reauthNotified: false, boundClaim: false, authorizedAt: new Date(now).toISOString() };
  writeJson(path.join(dir, MODE_FILE), next);
  try {
    stateOf(dir).events.append({ kind: "supervisor.authorized", agentId, by: cur.by ?? null }, now);
  } catch (e) {
    ignore("bindAuthorizedAgent outside an initialized engine state directory: no event appended", e);
  }
  return next;
}

// Moves the Autopilot binding from the bound agent to the replacement the engine created for it (a rotation, or the
// continuation of an archived agent; not a maintainer's click). It acts only in autopilot, with no click pending, when
// the binding names exactly `fromId`. `reason` is recorded on the event.
export function transferAuthorizedAgent(dir, fromId, toId, { now = Date.now(), reason = "rotation" } = {}) {
  const cur = readMode(dir);
  if (!cur || cur.mode !== "autopilot" || cur.authorizePending || !fromId || !toId || cur.authorizedAgentId !== fromId) return null;
  const next = { ...cur, authorizedAgentId: toId, reauthNotified: false, boundClaim: false, authorizedAt: new Date(now).toISOString() };
  writeJson(path.join(dir, MODE_FILE), next);
  try {
    stateOf(dir).events.append({ kind: "supervisor.authorized", agentId: toId, by: cur.by ?? null, reason, from: fromId }, now);
  } catch (e) {
    ignore("transferAuthorizedAgent outside an initialized engine state directory: no event appended", e);
  }
  return next;
}

// The maintainer binds the chat that holds the fresh claim (`apm-flow supervisor claim`) to autopilot. The agent id comes
// from the claim itself (paseoAgentId), never from the caller. One write replaces any old binding and marks it
// `boundClaim`, so the engine never adopts, rotates or archives the maintainer's chat. Returns { ok, record } or { ok: false, error }.
export function bindClaimedAgent(dir, { by = null, now = Date.now() } = {}) {
  const claim = activeSession(dir, now);
  const agentId = claim?.paseoAgentId ?? null;
  if (!claim) return { ok: false, error: "no supervisor claim is fresh; run apm-flow supervisor claim in the chat first" };
  if (!agentId) return { ok: false, error: "the supervisor claim has no Paseo agent id; claim again from the chat" };
  if (isEngineAgent(claim, agentId)) return { ok: false, error: "the claim belongs to a supervisor agent the engine created; claim from your own chat" };
  fs.mkdirSync(dir, { recursive: true });
  const cur = readMode(dir);
  if (cur?.mode === "autopilot" && cur.authorizedAgentId === agentId) return { ok: true, unchanged: true, agentId, record: cur };
  const at = new Date(now).toISOString();
  const record = { ...(cur ?? {}), mode: "autopilot", by, at, authorizedAgentId: agentId, authorizePending: false, reauthNotified: false, authorizedAt: at, boundClaim: true };
  writeJson(path.join(dir, MODE_FILE), record);
  try {
    const events = stateOf(dir).events;
    if (cur?.mode !== "autopilot") events.append({ kind: "supervisor.mode", mode: "autopilot", from: cur?.mode ?? null, by }, now);
    events.append({ kind: "supervisor.authorized", agentId, by, reason: "claim", from: cur?.authorizedAgentId ?? null }, now);
  } catch (e) {
    ignore("bindClaimedAgent outside an initialized engine state directory: no event appended", e);
  }
  return { ok: true, agentId, record };
}

// Clears the Autopilot binding and records that the maintainer was told. The engine calls it when autopilot has no bound
// agent (a switch from idle without --authorize); an archived bound agent is continued, not cleared.
export function clearAuthorizedAgent(dir, { notified = false, now = Date.now() } = {}) {
  const cur = readMode(dir);
  // A maintainer's click (authorizePending) must survive a tick that read the record before it.
  if (!cur || cur.mode !== "autopilot" || cur.authorizePending) return null;
  const next = { ...cur, authorizedAgentId: null, authorizePending: false, reauthNotified: Boolean(cur.reauthNotified || notified) };
  writeJson(path.join(dir, MODE_FILE), next);
  try {
    if (notified && !cur.reauthNotified) stateOf(dir).events.append({ kind: "supervisor.reauth-needed", previousAgentId: cur.authorizedAgentId ?? null }, now);
  } catch (e) {
    ignore("clearAuthorizedAgent outside an initialized engine state directory: no event appended", e);
  }
  return next;
}

// True only when live mode is `autopilot` AND `agentId` is the exact agent created under the maintainer's click.
export function isAuthorizedAgent(dir, agentId) {
  if (!dir || !agentId) return false;
  const cur = readMode(dir);
  return cur?.mode === "autopilot" && cur.authorizedAgentId === agentId;
}

// One-time migration from legacy `supervisor.mode` or `supervisor.mode` in a profile into supervisor-mode.json.
// Never overwrites an existing runtime switch.
export function migrateLegacyMode(dir, rawMode, { by = "upgrade", now = Date.now() } = {}) {
  if (!dir || readMode(dir)) return null;
  const mapped = normalizeLegacyMode(rawMode);
  if (!mapped) return null;
  return setMode(dir, mapped, { by, now });
}
