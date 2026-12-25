// The Runs list beyond the live feed: the feed carries the live rows only. Attention rows arrive on demand when the
// Needs attention filter is selected (`apm.attention.page`, one page, no history read). History pages arrive on demand
// when the All filter is selected (`apm.runs.page`, the first page with no `before`, then older than the last cursor).
// A deep link to a run outside the lists reads it with `apm.run.get`. Live slots always come from the feed alone, so
// they stay on screen while a section loads, fails and retries. The request lifecycle runs in
// client/runsSections.ts, so node tests can drive its orderings; this hook only wires it to React.
import { useRpc } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attentionPage, filterRuns, runGet, runsPage, type AttentionPage, type RunDetail, type RunFilter, type RunRow, type RunsPage } from "../shared/contracts";
import { msg } from "./kit";
import { createRunsTracker, type SectionsSnap } from "./runsSections.ts";
import { useLatest } from "./useLatest";
import { timeRpc } from "./useTabTiming";

// The Runs sections are Agents › Lite's (client/tab-timings.ts).
const AGENTS_VIEW: readonly string[] = ["agents"];

type Feed = { runs: RunRow[]; runsMore: number; runsCursor: string | null; error: string | null };

// One section's rows for the view: `null` is a section never read for its key.
export type Section = { rows: RunRow[] | null; loading: boolean; error: string | null; more: number };

// An open-run request (`request`) opens its run through `onRow`, then `onConsume` tells the parent it was handled.
type OpenRun ={ request: { run: string; nonce: number } | null | undefined; onRow(r: RunRow): void; onConsume?(): void };

export function useRunsPaging(repo: string, feed: Feed | null, filter: RunFilter, open: OpenRun) {
  const { request: openRun, onRow, onConsume } = open;
  const page = useRpc(runsPage);
  const attentionCall = useRpc(attentionPage);
  const get = useRpc(runGet);
  // The tracker outlives renders, so it reads the newest RPC callers through this ref instead of the ones from its first render.
  // A plain holder object, so handing it to the tracker's factory is not a ref read during render.
  const [rpc] = useState(() => ({ page, attentionCall, get }));
  useLayoutEffect(() => { rpc.page = page; rpc.attentionCall = attentionCall; rpc.get = get; }, [rpc, page, attentionCall, get]);
  const consume = useLatest(onConsume);
  const live = feed?.runs ?? null;
  const liveIds = useMemo(() => new Set((live ?? []).map((r) => r.run)), [live]);
  const base = useMemo(() => (live ? filterRuns(live, "attention").map((r) => r.run).sort().join(",") : ""), [live]);
  const [snap, setSnap] = useState<SectionsSnap>({ attention: null, history: null });
  // The nonce of the last open-run request this hook answered, so a request opens its sheet once.
  const handledNonce = useRef(0);
  // The tracker starts the reads; the guards inside it drop late answers. It stays for the life of this hook.
  const [tracker] = useState(() => createRunsTracker(
    {
      attentionPage: (r) => timeRpc(attentionPage, () => rpc.attentionCall({ repo: r }), AGENTS_VIEW) as Promise<AttentionPage>,
      runsPage: (r, before) => timeRpc(runsPage, () => (before === undefined ? rpc.page({ repo: r }) : rpc.page({ repo: r, before })), AGENTS_VIEW) as Promise<RunsPage>,
      runRecord: (r, run) => rpc.get({ repo: r, run }).then((d) => (d as RunDetail).run),
    },
    setSnap,
    msg,
  ));
  // `snap` is a dependency too: the tracker drops a section whose answer arrived under an old key (`dropAttention`,
  // `dropHistory`) and pushes, and the next select reads it again under the current key. Select is idempotent.
  useEffect(() => { tracker.select(repo, filter, base, liveIds); }, [tracker, repo, filter, base, liveIds, snap]);
  useEffect(() => () => { tracker.dispose(); }, [tracker]);

  // Every row the sheet can open: the live rows and both sections' rows. A run outside them is read with runGet.
  const all = useMemo(() => {
    if (!live) return null;
    const ids = new Set(live.map((r) => r.run));
    const extra = [...(snap.attention?.runs ?? []), ...(snap.history?.runs ?? [])].filter((r) => !ids.has(r.run));
    return [...live, ...extra];
  }, [live, snap]);
  // An open-run request (a nonce) opens its run's sheet once the run is in the list.
  // The sheet opens from an effect, never during render. A run outside the lists is read once per request.
  const run = openRun?.run ?? null;
  const nonce = openRun?.nonce ?? null;
  const wanted = useMemo(() => (run !== null && all ? all.find((r) => r.run === run) : undefined), [run, all]);
  const listed = all !== null;
  useEffect(() => {
    if (run === null || nonce === null || !listed || nonce === handledNonce.current) return;
    const settle = (n: number) => { handledNonce.current = n; consume.current?.(); };
    if (wanted) {
      onRow(wanted);
      settle(nonce);
      return;
    }
    tracker.deepLink(repo, run, nonce, onRow, settle);
  }, [tracker, repo, onRow, run, nonce, listed, wanted, consume]);

  // Retry the visible section: drop its rows so the next select reads them again.
  // The reference stays the same until the view changes, so a consumer registers it once. It selects again itself:
  // dropping the rows alone renders nothing, and the select effect no longer runs on every render.
  const retry = useCallback(() => { tracker.retry(); tracker.select(repo, filter, base, liveIds); }, [tracker, repo, filter, base, liveIds]);
  const attention = snap.attention;
  const history = snap.history;
  return {
    live,
    all,
    retry,
    attention: {
      rows: attention?.runs ?? null,
      loading: filter === "attention" && attention === null,
      error: filter === "attention" ? attention?.error ?? null : null,
      // Rows past the one page stay unread; the label keeps the live panel attention count while any remain.
      more: attention?.more ?? 0,
    },
    historyRows: history?.runs ?? null,
    historyLoading: filter === "all" && history === null,
    more: { count: history?.more ?? 0, loading: history?.loading ?? false, error: history?.error ?? null, onPress: () => { tracker.showMore(); } },
  };
}
