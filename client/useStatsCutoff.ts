// The captured instant of one Stats selection (docs/design.md 13.6 "One cutoff per selection"). The view captures one instant when it
// opens a selection (repository, window, zone, and for Last day the report day) and again on each refresh: a pull, the toolbar
// Refresh, and a refocus after the reuse period. A retry keeps the instant, so it keeps the bounds.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { nowMs } from "./useNow.ts";

// A cutoff is reused this long; the server caches a read for as long (server/stats.ts STATS_TTL).
export const STATS_REUSE_MS = 2 * 60_000;

let epoch = 0;
const listeners = new Set<() => void>();
// The toolbar Refresh (refreshStats): every open Stats view takes a new instant, and asks the server past its cache.
export function bumpStatsCutoff(): void {
  epoch++;
  for (const l of [...listeners]) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const current = () => epoch;

type Cut = { sel: string; epoch: number; at: number; forced: boolean };

// `sel` names the selection; another `sel` is a new open. Returns the instant (epoch ms), whether the read must bypass the server
// cache (a refresh the user asked for), and `recapture` for the pull.
// `takeForced` is true once for a forced instant, so the silent poll of a stale read does not bypass the server cache again.
export function useStatsCutoff(sel: string): { at: number; forced: boolean; takeForced(): boolean; recapture(): void } {
  const spent = useRef(-1);
  const e = useSyncExternalStore(subscribe, current, current);
  const [cut, setCut] = useState<Cut>(() => ({ sel, epoch: e, at: nowMs(), forced: false }));
  let live = cut;
  if (cut.sel !== sel || cut.epoch !== e) {
    live = { sel, epoch: e, at: nowMs(), forced: cut.sel === sel };
    setCut(live);
  }
  // A window that regains focus after the reuse period takes a new instant, so figures do not stay as old as the last open.
  useEffect(() => {
    const g = globalThis as { addEventListener?(n: string, f: () => void): void; removeEventListener?(n: string, f: () => void): void };
    const on = () => setCut((c) => (nowMs() - c.at > STATS_REUSE_MS ? { ...c, at: nowMs(), forced: false } : c));
    g.addEventListener?.("focus", on);
    return () => g.removeEventListener?.("focus", on);
  }, []);
  const takeForced = () => {
    if (!live.forced || spent.current === live.at) return false;
    spent.current = live.at;
    return true;
  };
  return { at: live.at, forced: live.forced, takeForced, recapture: () => setCut((c) => ({ ...c, at: nowMs(), forced: true })) };
}
