// The engine's state interface (workflow/lib/engine/state/): one accessor per record kind, two backends with the same
// semantics. `filesState(dir, { store })` runs over today's layout, `memoryState({ store })` serves tests.
import fs from "node:fs";
import { utcDay } from "../../../../shared/helpers.mjs";
import { MemoMap } from "../../memo-map.mjs";
import { filesState } from "./files.mjs";
import { reconcileActivity } from "./activity.mjs";
import { withActivityLock } from "./activity-lock.mjs";
import { expireBackups } from "../backups.mjs";
import { assertStateVersion, INCOMPATIBLE_STATE_VERSION, STATE_VERSION } from "./version.mjs";
export { filesState, assertStateVersion, INCOMPATIBLE_STATE_VERSION, STATE_VERSION };
export { memoryState } from "./memory.mjs";

// The bridge for callers that still hold the state directory: a state object passes through, a directory opens the files
// backend, until every caller holds the state and the directory branch goes. A directory keeps one state object: a lock
// is re-entrant only within one object, so two objects on one directory would block each other. With options (the
// engine's store and clock) a new state is built and replaces the cached one.
// The cache is bounded: a new directory first drops the states of directories that are gone, and the cap drops the
// oldest. A state is never dropped while it is busy (a lock held or a run-cache scope open) or pinned (built with options:
// the engine holds it as `engine.state` and later string calls expect that same object).
const BY_DIR_MAX = 256;
const pinned = new WeakSet();
const inUse = (s) => pinned.has(s) || s.busy?.();
const byDir = new MemoMap(BY_DIR_MAX, { keep: (_dir, s) => inUse(s) });
export function stateOf(dirOrState, opts = null) {
  if (typeof dirOrState !== "string") {
    dirOrState?.checkVersion?.();
    return dirOrState;
  }
  assertStateVersion(dirOrState, { maxVersion: opts?.maxVersion ?? STATE_VERSION });
  if (opts?.maxVersion != null && opts.maxVersion !== STATE_VERSION) return filesState(dirOrState, opts);
  let state = opts ? null : byDir.get(dirOrState);
  if (!state) {
    byDir.sweep((dir, s) => dir !== dirOrState && !fs.existsSync(dir) && !inUse(s));
    byDir.set(dirOrState, (state = filesState(dirOrState, opts ?? {})));
    if (opts) pinned.add(state);
  }
  return state;
}

// The state of an engine object: its own `state`, or (an engine built by hand without one) the files backend on its dir.
export const engineState = (engine) => {
  if (typeof engine.dir === "string") assertStateVersion(engine.dir, { maxVersion: engine.maxStateVersion ?? STATE_VERSION });
  const state = engine.state ?? stateOf(engine.dir);
  state?.checkVersion?.();
  return state;
};

// A quota rejection is read only while its `retryAt` is ahead. It stays 24 h past that (the longest reset the engine
// accepts, recovery.mjs MAX_RESET_MS) because the failure count of a repeated rejection still reads it. Returns how many went.
const REJECTION_GRACE_MS = 24 * 60 * 60_000;
function pruneQuotaRejections(st, at) {
  let removed = 0;
  // Inside the document's lock: recordQuotaRejection writes it too, and a rejection recorded meanwhile must stay.
  st.doc("quota-rejections").update((cur) => {
    const all = cur ?? {};
    const kept = Object.fromEntries(Object.entries(all).filter(([, v]) => !(v?.retryAt < at - REJECTION_GRACE_MS)));
    removed = Object.keys(all).length - Object.keys(kept).length;
    return removed ? kept : undefined;
  });
  return removed;
}

// The tick's daily prune: drops what is older than state.keepDays (default 30), at most once per UTC day (the day is kept in
// the retention document). It also drops quota rejections long past their retry time and backup folders older than keepDays. A failure throws before the day is recorded, so the next tick retries it. Returns what was
// removed, including signals, reviews, deadLetters and testRuns, or null when today's prune has run.
export function retention(engine, at) {
  const st = engineState(engine);
  const today = utcDay(at);
  if (st.doc("retention").get(null)?.day === today) return null;
  const keepDays = engine.config?.state?.keepDays ?? 30;
  const prune = (line = null) => {
    if (st.doc("retention").get(null)?.day === today) return { removed: null };
    const packed = st.pack ? st.pack({ at }) : 0;
    const removed = st.prune({ keepDays, at });
    const rejections = pruneQuotaRejections(st, at);
    const backups = engine.config?.root ? expireBackups(engine.config.root, keepDays, at) : 0;
    const projection = line && reconcileActivity(st.dir, line, { now: at });
    if (projection !== "changed") st.doc("retention").set({ day: today, at: new Date(at).toISOString(), keepDays, packed, removed, quotaRejections: rejections, backups });
    return { removed };
  };
  if (!st.dir) return prune().removed;
  const result = withActivityLock(st.dir, prune);
  if (result === "busy") return null;
  return (result === "unsupported" ? prune() : result).removed;
}
