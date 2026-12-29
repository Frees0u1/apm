// Shared permission brokering loop for live runs, bound implementers and the supervisor.
// Each target supplies a plain adapter: read/merge inside its lock, backend handle, decide, signal metadata and
// target-specific hooks. Pending re-decision, native-question backfill, stale-approval repair, gone cleanup and
// answered-meanwhile protection live here once.
import { ignore } from "../../../shared/ignore.mjs";
import { isNativeQuestion } from "../broker.mjs";
import { engineState } from "./state/index.mjs";
import { enqueue } from "./signals.mjs";

// The ids in `perms` the agent no longer lists. With `goneHeld`, every such id that still holds the value this pass
// started from (another pass may have decided it after the list was read); else only those in `goneStates`.
const goneFinder = (target, ids) => {
  const start = target.initial?.permissions || {};
  const goneStates = target.goneStates ?? ["pending"];
  const isGone = target.goneHeld ? (perms, id) => perms[id] === start[id] : (perms, id) => goneStates.includes(perms[id]);
  return (perms) => Object.keys(perms || {}).filter((id) => !ids.has(id) && isGone(perms, id));
};
const hasChanges = (state) => Object.keys(state.decided).length > 0 || Object.keys(state.backfill).length > 0;

function enqueueSignal(engine, target, q, d, at) {
  enqueue(engineState(engine), {
    key: target.signal.key(q.id),
    kind: "permission",
    text: target.signal.text(q, d),
    ref: target.signal.ref,
  }, at);
}

function mergeAsk(nextAsk, prevAsk, keepSupervisor) {
  return {
    ...nextAsk,
    ...(prevAsk?.deliveryError ? { deliveryError: prevAsk.deliveryError } : {}),
    ...(keepSupervisor && prevAsk?.supervisor ? { supervisor: prevAsk.supervisor } : {}),
  };
}

// `findGone` is null without a request list (a backend that only counts them): then nothing is known to be gone.
function applyMerge(state, { curPerms, curAsks, findGone, keepSupervisor }) {
  const permissions = { ...(curPerms || {}) };
  const asks = { ...(curAsks || {}) };
  for (const [id, v] of Object.entries(state.decided)) {
    const repaired = state.staleApprovals.has(id) && permissions[id] === "approve" && v === "deny";
    if (permissions[id] && permissions[id] !== "pending" && !repaired) continue;
    permissions[id] = v;
    if (state.asked[id]) asks[id] = mergeAsk(state.asked[id], asks[id], keepSupervisor);
    else if (v !== "pending") delete asks[id];
  }
  for (const [id, bf] of Object.entries(state.backfill)) {
    if (permissions[id] !== "pending") continue;
    asks[id] = {
      ...(asks[id] || {}),
      ...bf,
      at: asks[id]?.at ?? bf.at,
      ...(asks[id]?.deliveryError ? { deliveryError: asks[id].deliveryError } : {}),
    };
  }
  const goneIds = findGone ? findGone(permissions) : [];
  for (const id of goneIds) {
    delete permissions[id];
    delete asks[id];
  }
  return { permissions, asks, goneIds };
}

// Sends a repeated decision. `logAgainBeforeSend` (the supervisor) logs it before the send, else after a good send.
async function sendAgain(ctx, q, again) {
  const { target, backend, state, now } = ctx;
  const before = Boolean(target.logAgainBeforeSend);
  if (before) target.onAgainSent?.(q, again, now());
  try {
    await backend.respondToPermission(target.handle, q.id, again.response);
  } catch (e) {
    ignore("the repeated answer could not be sent: the request stays open for the maintainer", e);
    return false;
  }
  state.decided[q.id] = again.decision;
  if (!before) target.onAgainSent?.(q, again, now());
  return true;
}

// A request left pending (or a stale approval) is decided again every tick: a grant added since, or a newer broker,
// may settle it without the maintainer. Returns 1 while it stays open.
async function processAgain(ctx, q, cur) {
  const { engine, target, state, now } = ctx;
  const again = target.decide(q);
  if (again.response) {
    if (target.onAgainDecided?.(q, again, cur)) return 1;
    if (await sendAgain(ctx, q, again)) return 0;
    // The supervisor retries a failed send next tick and keeps its ask and signal as they are.
    if (target.logAgainBeforeSend) return 1;
  }
  // A stale approval retries transport next tick: never offer an allow button for that question.
  if (state.staleApprovals.has(q.id)) return 1;
  const at = now();
  const existingAsk = cur.asks?.[q.id] ?? null;
  if (isNativeQuestion(q) && (!existingAsk?.question || existingAsk.kind !== "question")) {
    state.backfill[q.id] = target.buildAsk(q, again, existingAsk, undefined, at);
  }
  // Dedupe keeps an existing signal; one the expiry dropped meanwhile comes back.
  enqueueSignal(engine, target, q, again, at);
  return 1;
}

async function processFirst(ctx, q) {
  const { engine, target, backend, state, now } = ctx;
  const d = await target.decideFirst(q, now());
  if (d.response) {
    try {
      await backend.respondToPermission(target.handle, q.id, d.response);
    } catch {
      d.finishClaim?.(false);
      return 1;
    }
    d.finishClaim?.(true);
    state.decided[q.id] = d.decision;
    return 0;
  }
  const at = now();
  state.decided[q.id] = "pending";
  state.asked[q.id] = target.buildAsk(q, d, null, target.askWhere, at);
  if (target.enqueueOnFirstPending !== false) enqueueSignal(engine, target, q, d, at);
  return 1;
}

// One listed request: skipped, decided again, decided first, or already answered. Returns 1 while it stays open.
async function brokerOne(ctx, q) {
  const { target, state } = ctx;
  const cur = target.read();
  const prior = cur.permissions?.[q.id];
  const skipped = target.skip?.(q, cur, prior);
  if (skipped) return skipped === "left" ? 1 : 0;
  // Older brokers sent a bare allow for a question. Paseo can still list it on the next turn.
  if (prior === "approve" && target.staleApprovals?.(q)) state.staleApprovals.add(q.id);
  if (prior === "pending" || state.staleApprovals.has(q.id)) return processAgain(ctx, q, cur);
  if (prior) return 0; // answered on an earlier tick; the agent has not dropped it yet
  return processFirst(ctx, q);
}

// Brokers the requests `agent` lists for one target. The adapter `target` holds:
// - read(): the current record { permissions, asks, raw? }, read again for each request;
//   merge(apply): runs apply(curPerms, curAsks) -> { permissions, asks, goneIds } inside the record's lock.
// - handle, decide(q) (a repeated pass), decideFirst(q, at) (a first pass, with its event), buildAsk(q, d, existing, where, at), askWhere, signal { key, text, ref }.
// - Hooks with defaults: skip(q, cur, prior) -> "skip" | "left" | null, staleApprovals(q), goneStates (["pending"]), goneHeld,
//   onAgainDecided(q, d, cur) -> true when it took the request, onAgainSent(q, d, at), logAgainBeforeSend,
//   enqueueOnFirstPending (true), onGone(ids, at), alwaysMerge, keepSupervisorOnAsk (true), now, result(left, listed).
// Returns how many listed requests are still open (the target's result() can change that).
export async function brokerTarget(engine, target, agent, backend) {
  const listed = Array.isArray(agent?.requests) ? agent.requests.filter((q) => q?.id) : null;
  // Without a request list (a backend that only counts them) nothing is known to be gone. A pending request the agent
  // no longer lists was answered in Paseo itself, or its turn was cancelled.
  const findGone = listed ? goneFinder(target, new Set(listed.map((q) => q.id))) : null;
  const gone = findGone ? findGone(target.initial?.permissions) : [];
  const now = target.now ?? (() => engine.now());
  const state = { decided: {}, asked: {}, backfill: {}, staleApprovals: new Set() };
  const ctx = { engine, target, backend, state, now };
  let left = 0;
  for (const q of listed ?? []) left += await brokerOne(ctx, q);
  if (gone.length) target.onGone?.(gone, now());
  if (target.alwaysMerge || gone.length || hasChanges(state)) {
    const keepSupervisor = target.keepSupervisorOnAsk !== false;
    target.merge((curPerms, curAsks) => applyMerge(state, { curPerms, curAsks, findGone, keepSupervisor }));
  }
  if (target.result) return target.result(left, listed);
  return listed?.length ? left : agent?.pendingPermissions ?? 0;
}
