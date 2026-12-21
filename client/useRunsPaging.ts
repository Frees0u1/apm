// The Runs list beyond the live feed: the feed carries the live rows only. Attention rows arrive on demand when the
// Needs attention filter is selected (`apm.attention.page`, one page, no history read). History pages arrive on demand
// when the All filter is selected (`apm.runs.page`, the first page with no `before`, then older than the last cursor).
// A deep link to a run outside the lists reads it with `apm.run.get`. Live slots always come from the feed alone, so
// they stay on screen while a section loads, fails and retries.
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { attentionPage, filterRuns, isCurrent, joinPage, rowOfRecord, runGet, runsPage, type AttentionPage, type RunDetail, type RunFilter, type RunRow, type RunsPage, type SectionAsk } from "../shared/contracts";
import { msg } from "./kit";

type Feed = { runs: RunRow[]; runsMore: number; runsCursor: string | null; error: string | null };

// One section's rows: the request they were read against (`forAsk`), the kept rows, and the read state. `null` is a
// section never read for its key: the attention key is the repository, the history key the repository and the page base.
export type Section = { forAsk: SectionAsk; runs: RunRow[]; more: number; cursor: string | null; loading: boolean; error: string | null };

export function useRunsPaging(repo: string, feed: Feed | null, filter: RunFilter, openRun: { run: string; nonce: number } | null | undefined, onRow: (r: RunRow) => void) {
  const page = useRpc(runsPage);
  const attentionCall = useRpc(attentionPage);
  const get = useRpc(runGet);
  const live = feed?.runs ?? null;
  const liveIds = useMemo(() => new Set((live ?? []).map((r) => r.run)), [live]);
  const base = useMemo(() => (live ? filterRuns(live, "attention").map((r) => r.run).sort().join(",") : ""), [live]);
  const [attention, setAttention] = useState<Section | null>(null);
  const [history, setHistory] = useState<Section | null>(null);
  const [openedNonce, setOpenedNonce] = useState(0);
  // The current ask, read by late answers. The update runs before the fetch effects below, so an answer to the
  // request they start always finds a current ask.
  const curRef = useRef<SectionAsk>({ repo, filter, base });
  useEffect(() => { curRef.current = { repo, filter, base }; });
  // The current live ids, read when a page joins: the first-page effect does not depend on them, so a live tick
  // while the first page loads neither drops its answer nor sends the request twice.
  const liveIdsRef = useRef(liveIds);
  useEffect(() => { liveIdsRef.current = liveIds; });

  // A new repository starts both sections over; a new history base starts history over: their rows, cursors and errors
  // belong to the old key. Leaving a filter keeps its rows: coming back shows them at once and reads nothing again.
  const [seenRepo, setSeenRepo] = useState(repo);
  const [seenBase, setSeenBase] = useState(base);
  if (seenRepo !== repo || seenBase !== base) {
    setSeenRepo(repo);
    setSeenBase(base);
    setAttention(seenRepo !== repo ? null : attention);
    setHistory(null);
  }

  // The first selection of Needs attention reads its one page. Exactly one request runs: the effect starts it and
  // answers settle it, and a late answer (the repository or the filter moved on) writes nothing.
  useEffect(() => {
    if (filter !== "attention" || attention !== null) return;
    const req: SectionAsk = { repo, filter, base };
    let liveReq = true;
    void attentionCall({ repo }).then(
      (r) => {
        if (!liveReq || !isCurrent(req, curRef.current)) return;
        const p = r as AttentionPage;
        setAttention({ forAsk: req, runs: [...p.runs], more: p.more, cursor: p.cursor, loading: false, error: null });
      },
      (e) => {
        if (!liveReq || !isCurrent(req, curRef.current)) return;
        setAttention({ forAsk: req, runs: [], more: 0, cursor: null, loading: false, error: msg(e) });
      },
    );
    return () => { liveReq = false; };
  }, [repo, filter, base, attention, attentionCall]);

  // The first selection of All reads the first page with no `before`. A base change reads it again, so a run that
  // left attention between pages is not missed.
  useEffect(() => {
    if (filter !== "all" || history !== null) return;
    const req: SectionAsk = { repo, filter, base };
    let liveReq = true;
    void page({ repo }).then(
      (r) => {
        if (!liveReq || !isCurrent(req, curRef.current)) return;
        const p = r as RunsPage;
        setHistory({ forAsk: req, runs: joinPage([], [...p.runs], p.restarted, liveIdsRef.current), more: p.more, cursor: p.cursor, loading: false, error: null });
      },
      (e) => {
        if (!liveReq || !isCurrent(req, curRef.current)) return;
        setHistory({ forAsk: req, runs: [], more: 0, cursor: null, loading: false, error: msg(e) });
      },
    );
    return () => { liveReq = false; };
  }, [repo, filter, base, history, page]);

  const showMore = () => {
    const h = history;
    if (filter !== "all" || !h || h.loading || h.forAsk.base !== curRef.current.base || (h.cursor === null && h.runs.length > 0)) return;
    const req = h.forAsk;
    const before = h.cursor ?? undefined;
    setHistory({ ...h, loading: true, error: null });
    void page({ repo, ...(before ? { before } : {}) }).then(
      (r) => {
        if (!isCurrent(req, curRef.current)) return;
        const p = r as RunsPage;
        setHistory((o) => (o && o.forAsk === req ? { ...o, runs: joinPage(o.runs, [...p.runs], p.restarted, liveIds), more: p.more, cursor: p.cursor, loading: false, error: null } : o));
      },
      (e) => {
        if (!isCurrent(req, curRef.current)) return;
        setHistory((o) => (o && o.forAsk === req ? { ...o, loading: false, error: msg(e) } : o));
      },
    );
  };

  // Every row the sheet can open: the live rows and both sections' rows. A run outside them is read with runGet.
  const all = useMemo(() => {
    if (!live) return null;
    const ids = new Set(live.map((r) => r.run));
    const extra = [...(attention?.runs ?? []), ...(history?.runs ?? [])].filter((r) => !ids.has(r.run));
    return [...live, ...extra];
  }, [live, attention, history]);
  // An open-run request (a nonce) opens its run's sheet once the run is in the list.
  const pending = openRun && openRun.nonce !== openedNonce ? openRun : null;
  const wanted = pending && all ? all.find((r) => r.run === pending.run) : undefined;
  if (pending && wanted) {
    setOpenedNonce(pending.nonce);
    onRow(wanted);
  }
  const outside = pending && all && !wanted ? pending : null;
  const outsideRun = outside?.run ?? null;
  const outsideNonce = outside?.nonce ?? null;
  // A deep link outside the lists reads its run with runGet. The request captures the repository: an answer that
  // arrives after a repository switch writes nothing and consumes no nonce in the new repository.
  useEffect(() => {
    if (outsideRun === null || outsideNonce === null) return;
    const reqRepo = repo;
    let liveEffect = true;
    get({ repo: reqRepo, run: outsideRun }).then((d) => {
      if (!liveEffect || reqRepo !== curRef.current.repo) return;
      const row = rowOfRecord((d as RunDetail).run);
      if (row) onRow(row);
      setOpenedNonce(outsideNonce);
    }, () => { if (liveEffect && reqRepo === curRef.current.repo) setOpenedNonce(outsideNonce); });
    return () => { liveEffect = false; };
  }, [repo, get, onRow, outsideRun, outsideNonce]);
  // Retry the visible section: drop its rows so its effect reads them again.
  const retry = () => {
    if (filter === "attention") setAttention(null);
    else if (filter === "all") setHistory(null);
  };
  return {
    live,
    all,
    openedNonce,
    retry,
    attention: {
      rows: attention?.runs ?? null,
      loading: filter === "attention" && attention === null,
      error: filter === "attention" ? attention?.error ?? null : null,
      // Rows past the one page stay unread; the label keeps the live panel count while any remain.
      more: attention?.more ?? 0,
    },
    historyRows: history?.runs ?? null,
    historyLoading: filter === "all" && history === null,
    more: { count: history?.more ?? 0, loading: history?.loading ?? false, error: history?.error ?? null, onPress: () => void showMore() },
  };
}
