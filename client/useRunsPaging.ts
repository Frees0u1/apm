// The Runs list beyond the feed: the feed carries the live, attention and newest runs of the 24 h window; "Show more" adds
// older pages (`apm.runs.page`), merged by run id, and a deep link to a run outside the list reads it with `apm.run.get`.
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState } from "react";
import { rowOfRecord, runGet, runsPage, type RunDetail, type RunRow } from "../shared/contracts";
import { msg } from "./kit";

type Feed = { runs: RunRow[]; runsMore: number; runsCursor: string | null; error: string | null };
type Older = { runs: RunRow[]; more: number; cursor: string | null; loading: boolean; error: string | null };

export function useRunsPaging(repo: string, feed: Feed | null, openRun: { run: string; nonce: number } | null | undefined, onRow: (r: RunRow) => void) {
  const page = useRpc(runsPage);
  const get = useRpc(runGet);
  const [older, setOlder] = useState<Older | null>(null);
  const [openedNonce, setOpenedNonce] = useState(0);
  const runs = useMemo(() => {
    if (!feed) return null;
    const ids = new Set(feed.runs.map((r) => r.run));
    return [...feed.runs, ...(older?.runs ?? []).filter((r) => !ids.has(r.run))];
  }, [feed, older]);
  const more = older ? older.more : feed?.runsMore ?? 0;
  const showMore = async () => {
    const before = older ? older.cursor : feed?.runsCursor;
    if (!before || older?.loading) return;
    setOlder((o) => ({ runs: o?.runs ?? [], more: o?.more ?? feed?.runsMore ?? 0, cursor: o?.cursor ?? before, loading: true, error: null }));
    try {
      const r = await page({ repo, before });
      setOlder((o) => ({ runs: [...(o?.runs ?? []), ...(r.runs as RunRow[])], more: r.more, cursor: r.cursor, loading: false, error: null }));
    } catch (e) {
      setOlder((o) => (o ? { ...o, loading: false, error: msg(e) } : null));
    }
  };
  // An open-run request (a nonce) opens its run's sheet once the run is in the list; a run outside it is read with runGet.
  const pending = openRun && openRun.nonce !== openedNonce ? openRun : null;
  const wanted = pending && runs ? runs.find((r) => r.run === pending.run) : undefined;
  if (pending && wanted) {
    setOpenedNonce(pending.nonce);
    onRow(wanted);
  }
  const outside = pending && runs && !wanted ? pending : null;
  useEffect(() => {
    if (!outside) return;
    let live = true;
    get({ repo, run: outside.run }).then((d) => {
      if (!live) return;
      const row = rowOfRecord((d as RunDetail).run);
      if (row) onRow(row);
      setOpenedNonce(outside.nonce);
    }, () => live && setOpenedNonce(outside.nonce));
    return () => { live = false; };
  }, [outside?.run, outside?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps -- fetch once per request
  return { runs, openedNonce, more: { count: more, loading: !!older?.loading, error: older?.error ?? null, onPress: () => void showMore() } };
}
