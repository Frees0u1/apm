// The Agents tab (docs/design.md section 10): the production line of the repository chosen in the title, read live. The
// line is `apm.line.at` at now and the track's events are `apm.line.events` for Today; both are read again whenever the
// engine pushes a new `apm.engine.status` for the repository, so the line moves as runs start, end, hand on and merge.
// The view mounts only while its tab is shown, so nothing is read or subscribed otherwise. The console's controls wait
// for the replay: they are shown, and not pressable.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { lineAt, lineEvents, webhookStatus } from "../shared/contracts";
import { useRepoEngineSnapshot } from "./Apm";
import { AgentsLine, type ReplayProps } from "./AgentsLine";
import { arrivals, replayEvents, type LineData } from "./agents-line";
import { liveLine } from "./agents-plates";
import { useNow } from "./useNow";

export const LINE_KEY = ["apm", "line"] as const;
const NO_DATA: LineData = { crates: [], stations: [], engine: { word: "", tone: "muted", facts: [], running: false }, shipped: 0, repo: [] };
const NOOP = () => {};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// The client's local midnight, as the start of Today.
function dayStart(now: number): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

// The repository comes from the Board title: this view has no picker of its own, and a switch remounts it (`key={repo}`).
export function AgentsTab({ repo }: { repo: string }) {
  const fetchLine = useRpc(lineAt);
  const fetchEvents = useRpc(lineEvents);
  const line = useQuery({ queryKey: [...LINE_KEY, repo, "at"], queryFn: () => fetchLine({ repo, at: new Date().toISOString() }), staleTime: 0 });
  const events = useQuery({ queryKey: [...LINE_KEY, repo, "events"], queryFn: () => fetchEvents({ repo, since: dayStart(Date.now()) }), staleTime: 0 });
  // A new engine event is a reason to read again. The first one only says the feed is open; the reads above are already running.
  const snap = useRepoEngineSnapshot(repo);
  const status = snap.status;
  const seen = useRef<unknown>(null);
  const { refetch: refetchLine } = line;
  const { refetch: refetchEvents } = events;
  useEffect(() => {
    if (!status) return;
    const first = seen.current === null;
    seen.current = status;
    // A read in progress is not cancelled (its CLI command would still run): the next event reads again after it.
    if (!first) { void refetchLine({ cancelRefetch: false }); void refetchEvents({ cancelRefetch: false }); }
  }, [status, refetchLine, refetchEvents]);

  // The line before the one shown, so what is new between the two (a crate, a robot, a stamp, a shipped item) animates.
  // A failed refresh keeps the line already shown.
  const [frames, setFrames] = useState<{ prev: LineData | null; cur: LineData | null }>({ prev: null, cur: null });
  const data = line.data ?? null;
  if (data && data !== frames.cur) setFrames({ prev: frames.cur, cur: data });
  // The plates and the booth are the engine's words now (the history keeps its own until the status feed speaks).
  const clockNow = useNow(5000);
  const webhook = useRpc(webhookStatus);
  const [live, setLive] = useState<boolean | null>(null);
  useEffect(() => {
    let on = true;
    webhook({}).then((w) => on && setLive(w.listening && w.repos.some((r) => r.repo.toLowerCase() === repo.toLowerCase()))).catch(() => {});
    return () => { on = false; };
  }, [repo]); // eslint-disable-line react-hooks/exhaustive-deps -- read once on mount; the rpc function is new every render
  const { status: sStatus, inbox: sInbox, runs: sRuns, queued: sQueued, runtime: sRuntime } = snap;
  // The snapshot object is new on each render; its feeds change only on an event, so the line is rebuilt on those and on the clock.
  const shown = useMemo(
    () => (frames.cur ? liveLine(frames.cur, { status: sStatus, inbox: sInbox, runs: sRuns, queued: sQueued, runtime: sRuntime }, live, clockNow) : null),
    [frames.cur, sStatus, sInbox, sRuns, sQueued, sRuntime, live, clockNow],
  );
  const fresh = useMemo(() => arrivals(frames.prev, shown ?? NO_DATA), [frames.prev, shown]);

  const list = useMemo(() => replayEvents(events.data?.events ?? []), [events.data]);
  const now = Math.max(line.dataUpdatedAt, events.dataUpdatedAt);
  const replay: ReplayProps = {
    range: "Today", events: list, now, at: now, playing: false, speed: 1, disabled: true,
    onScrub: NOOP, onPlay: NOOP, onSpeed: NOOP, onNext: NOOP, onNow: NOOP, onRange: NOOP,
  };
  const failed = line.error ?? events.error;
  const retry = () => { void line.refetch(); void events.refetch(); };
  return (
    <AgentsLine data={shown} loading={!shown && line.isLoading} error={failed ? message(failed) : null} onRetry={retry} fresh={fresh} replay={replay} />
  );
}
