// The Runs list beyond the live feed: the feed carries the live rows only. Attention rows arrive on demand when the
// Needs attention filter is selected (`apm.attention.page`, one page, no history read). History pages arrive on demand
// when the All filter is selected (`apm.runs.page`, the first page with no `before`, then older than the last cursor).
// A deep link to a run outside the lists reads it with `apm.run.get`. Live slots always come from the feed alone, so
// they stay on screen while a section loads, fails and retries. The request lifecycle runs in
// client/runsSections.ts, so node tests can drive its orderings; this hook only wires it to React.
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { attentionPage, filterRuns, runGet, runsPage, type AttentionPage, type RunDetail, type RunFilter, type RunRow, type RunsPage } from "../shared/contracts";
import { msg } from "./kit";
import { createRunsTracker, type SectionsSnap } from "./runsSections.ts";

type Feed = { runs: RunRow[]; runsMore: number; runsCursor: string | null; error: string | null };

// One section's rows for the view: `null` is a section never read for its key.
export type Section = { rows: RunRow[] | null; loading: boolean; error: string | null; more: number };

export function useRunsPaging(repo: string, feed: Feed | null, filter: RunFilter, openRun: { run: string; nonce: number } | null | undefined, onRow: (r: RunRow) => void) {
  const page = useRpc(runsPage);
  const attentionCall = useRpc(attentionPage);
  const get = useRpc(runGet);
  const live = feed?.runs ?? null;
  const liveIds = useMemo(() => new Set((live ?? []).map((r) => r.run)), [live]);
  const base = useMemo(() => (live ? filterRuns(live, "attention").map((r) => r.run).sort().join(",") : ""), [live]);
  const [snap, setSnap] = useState<SectionsSnap>({ attention: null, history: null });
  const [openedNonce, setOpenedNonce] = useState(0);
  // The tracker starts the reads; the guards inside it drop late answers. It stays for the life of this hook.
  const trackerRef = useRef<ReturnType<typeof createRunsTracker> | null>(null);
  if (trackerRef.current === null) {
    trackerRef.current = createRunsTracker(
      {
        attentionPage: (r) => attentionCall({ repo: r }) as Promise<AttentionPage>,
        runsPage: (r, before) => (before === undefined ? page({ repo: r }) : page({ repo: r, before })) as Promise<RunsPage>,
        runRecord: (r, run) => get({ repo: r, run }).then((d) => (d as RunDetail).run),
      },
      setSnap,
      msg,
    );
  }
  useEffect(() => { trackerRef.current?.select(repo, filter, base, liveIds); });
  useEffect(() => () => { trackerRef.current?.dispose(); }, []);

  // Every row the sheet can open: the live rows and both sections' rows. A run outside them is read with runGet.
  const all = useMemo(() => {
    if (!live) return null;
    const ids = new Set(live.map((r) => r.run));
    const extra = [...(snap.attention?.runs ?? []), ...(snap.history?.runs ?? [])].filter((r) => !ids.has(r.run));
    return [...live, ...extra];
  }, [live, snap]);
  // An open-run request (a nonce) opens its run's sheet once the run is in the list.
  const pending = openRun && openRun.nonce !== openedNonce ? openRun : null;
  const wanted = pending && all ? all.find((r) => r.run === pending.run) : undefined;
  if (pending && wanted) {
    setOpenedNonce(pending.nonce);
    onRow(wanted);
  }
  const outsideRun = pending && all && !wanted ? pending.run : null;
  const outsideNonce = pending && all && !wanted ? pending.nonce : null;
  useEffect(() => {
    if (outsideRun === null || outsideNonce === null) return;
    trackerRef.current?.deepLink(repo, outsideRun, outsideNonce, onRow, setOpenedNonce);
  }, [repo, onRow, outsideRun, outsideNonce]);

  // Retry the visible section: drop its rows so the next select reads them again.
  const retry = () => { trackerRef.current?.retry(); };
  const attention = snap.attention;
  const history = snap.history;
  return {
    live,
    all,
    openedNonce,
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
    more: { count: history?.more ?? 0, loading: history?.loading ?? false, error: history?.error ?? null, onPress: () => { trackerRef.current?.showMore(); } },
  };
}
