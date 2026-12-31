// The captured instant of one Stats selection (docs/design.md 13.6 "One cutoff per selection"). The view captures one instant when it
// opens a selection (repository, window, zone, and for Last day the report day) and again on each refresh: a pull, the toolbar
// Refresh, and a refocus after the reuse period. A retry keeps the instant, so it keeps the bounds. A selection that is opened again
// within the reuse period (a tab switch, a window toggle back) takes the instant it had, so it meets its own query and its kept figures.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { STATS_REUSE_MS, takeCutoff, type Cut } from "./stats-bounds.ts";
import { nowMs } from "./useNow.ts";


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

// The last instant of each selection, so a view that mounts again finds it (takeCutoff in client/stats-bounds.ts has the rules).
const seen = new Map<string, { at: number; epoch: number }>();
const take = (sel: string, e: number, forced: boolean): Cut => takeCutoff(seen, sel, e, forced, nowMs());

// `sel` names the selection; another `sel` is a new open. Returns the instant (epoch ms), whether the read must bypass the server
// cache (a refresh the user asked for), and `recapture` for the pull.
// `takeForced` is true once for a forced instant, so the silent poll of a stale read does not bypass the server cache again.
// Each read of the selection (the stats read and the Eva read) spends the forced instant once, under its own `channel`.
export function useStatsCutoff(sel: string): { at: number; forced: boolean; takeForced(channel?: string): boolean; recapture(): void } {
  const spent = useRef<Record<string, number>>({});
  const e = useSyncExternalStore(subscribe, current, current);
  const [cut, setCut] = useState<Cut>(() => take(sel, e, false));
  let live = cut;
  if (cut.sel !== sel || cut.epoch !== e) {
    live = take(sel, e, cut.sel === sel);
    setCut(live);
  }
  // A window that regains focus after the reuse period takes a new instant, so figures do not stay as old as the last open.
  useEffect(() => {
    const g = globalThis as { addEventListener?(n: string, f: () => void): void; removeEventListener?(n: string, f: () => void): void };
    const on = () => setCut((c) => (nowMs() - c.at > STATS_REUSE_MS ? take(c.sel, c.epoch, false) : c));
    g.addEventListener?.("focus", on);
    return () => g.removeEventListener?.("focus", on);
  }, []);
  const takeForced = (channel = "stats") => {
    if (!live.forced || spent.current[channel] === live.at) return false;
    spent.current[channel] = live.at;
    return true;
  };
  return { at: live.at, forced: live.forced, takeForced, recapture: () => setCut((c) => take(c.sel, c.epoch, true)) };
}
