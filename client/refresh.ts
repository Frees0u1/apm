// The refresh indicator (pull-to-refresh spinner, toolbar Refresh button) belongs to a refresh the user started.
// Polls, webhook invalidations, focus refetches and refetches after a change update the data silently, so the
// indicator is local state set by the user's own pull or press, never the query's fetching state.
import { useCallback, useEffect, useRef, useState } from "react";
import { useLatest } from "./useLatest.ts";

export const REFRESH_MS = 60_000;
// While the webhook listener is up the lists are refetched on each delivery; polling only catches a missed one.
export const LIVE_REFRESH_MS = 10 * 60_000;
// A list fetched this recently is reused when a view mounts or the window gains focus; webhook deliveries, mutations and
// the Refresh button invalidate the query and still refetch.
export const LIST_STALE_MS = 30_000;
// The issue, PR and login queries keep their last data this long after the board closes, so a reopen shows the last
// cards at once and refetches in the background (they are stale by then). Needs a host that keeps its query client.
export const LIST_GC_MS = 30 * 60_000;
// A PR summary (keyed by head) is reused this long when its sheet reopens; a webhook with PR scope invalidates it.
export const SUMMARY_STALE_MS = 60_000;

// What a pull refreshes on a phone. The toolbar Refresh does the same with one key (Screen.tsx): ["apm","config"] for APM,
// ["apm","docs"] for Docs. The APM pull also reads the webhook status that Recent activity shows.
export const DOCS_KEY = ["apm", "docs"] as const;
type Invalidator = { invalidateQueries(f: { queryKey: readonly unknown[]; exact?: boolean }): Promise<unknown> };
export const refreshDocs = (qc: Invalidator) => qc.invalidateQueries({ queryKey: DOCS_KEY });
export const refreshApm = (qc: Invalidator) => Promise.all([
  qc.invalidateQueries({ queryKey: ["apm", "config"] }),
  qc.invalidateQueries({ queryKey: ["apm", "webhook-status"] }),
]);

// About (About › Refresh, and the toolbar Refresh on Settings and About). The server answers the workflow files and the
// issue forms from a one-minute cache; a Refresh asks GitHub again. The flag lasts for the one fetch that takes it, so
// polls and remounts stay on the cache. The workflow files are read first: the diagnostics then find them in the cache
// that read filled, so GitHub is asked once for them.
export const ABOUT_KEY = ["apm", "about"] as const;
export const WORKFLOWS_KEY = ["apm", "workflows"] as const;
export const FORMATS_KEY = ["apm", "workflows", "formats"] as const;
const freshNext = new Set<string>();
export const takeFresh = (name: "workflows" | "formats"): true | undefined => (freshNext.delete(name) ? true : undefined);
export async function refreshAbout(qc: Invalidator): Promise<void> {
  freshNext.add("workflows");
  freshNext.add("formats");
  try {
    await qc.invalidateQueries({ queryKey: WORKFLOWS_KEY, exact: true });
    await Promise.all([
      qc.invalidateQueries({ queryKey: FORMATS_KEY }),
      qc.invalidateQueries({ queryKey: ABOUT_KEY }),
      qc.invalidateQueries({ queryKey: ["apm", "config"] }),
    ]);
  } finally {
    // A query that is not mounted (Refresh on Settings with About closed) never took its flag: it must not wait for a later open.
    freshNext.delete("workflows");
    freshNext.delete("formats");
  }
}

export type UserRefresh ={ readonly active: boolean; start(): void };

// Pure core, testable in node: `run` starts one refresh; `active` is true from `start` until the latest started
// refresh settles (success or failure), and nothing is reported after `dispose`.
export function createUserRefresh(run: () => Promise<unknown> | unknown, onChange: (active: boolean) => void): UserRefresh & { dispose(): void } {
  let pending = 0;
  let disposed = false;
  const set = (active: boolean) => { if (!disposed) onChange(active); };
  return {
    get active() { return pending > 0; },
    start() {
      pending++;
      set(true);
      const done = () => { pending--; if (pending === 0) set(false); };
      let result: Promise<unknown> | unknown;
      try { result = run(); } catch { return done(); }
      Promise.resolve(result).then(done, done);
    },
    dispose() { disposed = true; },
  };
}

// `refreshing` is true only while a refresh started by `start` runs. `run` is read at press time.
export function useUserRefresh(run: () => Promise<unknown> | unknown): { refreshing: boolean; start(): void } {
  const [refreshing, setRefreshing] = useState(false);
  const latest = useLatest(run);
  const core = useRef<ReturnType<typeof createUserRefresh> | null>(null);
  useEffect(() => {
    const c = createUserRefresh(() => latest.current(), setRefreshing);
    core.current = c;
    return () => { c.dispose(); core.current = null; };
  }, [latest]);
  const start = useCallback(() => core.current?.start(), []);
  return { refreshing, start };
}
