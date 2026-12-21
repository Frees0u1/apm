// The Runs list beyond the feed: the feed carries the live, attention and newest runs of the 24 h window; "Show more" adds
// older pages (`apm.runs.page`), merged by run id, and a deep link to a run outside the list reads it with `apm.run.get`.
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState } from "react";
import { filterRuns, rowOfRecord, runGet, runsPage, type RunDetail, type RunRow } from "../shared/contracts";
import { msg } from "./kit";

type Feed = { runs: RunRow[]; runsMore: number; runsCursor: string | null; error: string | null };
// base: the feed snapshot the pages were read against: its runsCursor plus its attention set. When the feed's cursor
// moves (a run ended and took a place in the newest 50), the pages no longer join the feed without a gap, so they are
// dropped and read again on demand. The same drop happens when the attention set changes: a run that leaves attention
// between pages would otherwise vanish from the history pages.
type Older = { base: string | null; runs: RunRow[]; more: number; cursor: string | null; loading: boolean; error: string | null };

export function useRunsPaging(repo: string, feed: Feed | null, openRun: { run: string; nonce: number } | null | undefined, onRow: (r: RunRow) => void) {
  const page = useRpc(runsPage);
  const get = useRpc(runGet);
  const [olderRaw, setOlder] = useState<Older | null>(null);
  const base = `${feed?.runsCursor ?? ""}|${feed ? filterRuns(feed.runs, "attention").map((r) => r.run).sort().join(",") : ""}`;
  const older = olderRaw && olderRaw.base === base ? olderRaw : null;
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
    const same = (o: Older | null) => (o && o.base === base ? o : null);
    setOlder((o) => ({ base, runs: same(o)?.runs ?? [], more: same(o)?.more ?? feed?.runsMore ?? 0, cursor: same(o)?.cursor ?? before, loading: true, error: null }));
    try {
      const r = await page({ repo, before });
      // A restarted page starts over (its cursor named no stored run), so it replaces the old pages instead of joining them.
      setOlder((o) => (o && o.base !== base ? o : { base, runs: r.restarted ? [...(r.runs as RunRow[])] : [...(o?.runs ?? []), ...(r.runs as RunRow[])], more: r.more, cursor: r.cursor, loading: false, error: null }));
    } catch (e) {
      setOlder((o) => (o && o.base === base ? { ...o, loading: false, error: msg(e) } : o));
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
