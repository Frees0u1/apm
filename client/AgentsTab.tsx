// The Agents tab (docs/design.md section 10): the production line of the repository chosen in the title, live or replayed.
// Live, the line is `apm.line.at` at now and the track's events are `apm.line.events` for the range (Today at first);
// both are read again when the server pushes `apm.line.changed` for the repository (a tick ended and the activity projection
// changed), so the line moves as runs start, end, hand on and merge. In replay the console sets a time `at`; the line is
// the frame read for it. The frame scheduler runs one read at a time and the line shows the newest frame that loaded (10.5).
// The view mounts only while its tab is shown, so nothing is read or subscribed otherwise.
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { lineAt, lineChanged, lineEvents, webhookStatus } from "../shared/contracts";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useAct } from "./act";
import { useMe, useRepoEngineSnapshot } from "./Apm";
import { AgentsLine, type RangeChoice, type ReplayProps } from "./AgentsLine";
import { arrivals, dayStart, frameScheduler, lineRefresher, nextEventAt, nextSpeed, rangeQuery, readSpeed, replayEvents, stepMs, writeSpeed, type FrameScheduler, type LineData } from "./agents-line";
import { liveLine } from "./agents-plates";
import { useNow } from "./useNow";

export const LINE_KEY = ["apm", "line"] as const;
const NO_DATA: LineData = { crates: [], stations: [], engine: { word: "", tone: "muted", facts: [], running: false }, shipped: 0, shipItems: [], repo: [], supervisor: null };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const MAX_ISSUES = 30; // issues offered in the range sheet
const SCRUB_DEBOUNCE_MS = 150; // times asked for while the scrubber moves within this window cause one read

const rangeLabel = (key: string) => (key === "today" ? "Today" : key.startsWith("issue:") ? `#${key.slice(6)}` : `Since PR ${key.slice(6)} merged`);

// The repository comes from the Board title: this view has no picker of its own, and a switch remounts it (`key={repo}`).
// `full` and `onFull` belong to the Board screen, which hides its toolbar in full screen; this view stays in the same place in the tree, so nothing here remounts.
export function AgentsTab({ repo, openAgent, full, onFull }: { repo: string; openAgent?: (agentId: string) => void; full: boolean; onFull(next: boolean): void }) {
  const fetchLine = useRpc(lineAt);
  const fetchEvents = useRpc(lineEvents);
  const [rangeKey, setRangeKey] = useState("today");
  const [rangeOpen, setRangeOpen] = useState(false);
  // `at` is the replayed time (epoch ms), null when live.
  const [at, setAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(readSpeed);
  const [frame, setFrame] = useState<{ at: number; data: LineData } | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const line = useQuery({ queryKey: [...LINE_KEY, repo, "at"], queryFn: () => fetchLine({ repo, at: new Date().toISOString() }), staleTime: 0 });
  const today = useQuery({ queryKey: [...LINE_KEY, repo, "events", "today"], queryFn: () => fetchEvents({ repo, since: dayStart(Date.now()) }), staleTime: 0 });
  const other = rangeKey !== "today";
  // Its key never equals Today's: a disabled observer sharing that entry would write its own options there, and a refresh would run them.
  const hasPicked = other && rangeQuery(rangeKey) !== null;
  const picked = useQuery({ queryKey: [...LINE_KEY, repo, "events", "range", rangeKey], queryFn: () => fetchEvents({ repo, ...rangeQuery(rangeKey)! }), staleTime: 0, enabled: hasPicked });
  const events = other ? picked : today;
  const snap = useRepoEngineSnapshot(repo);
  const toast = useToast();
  const a = useAct(toast);
  const me = useMe();
  // The server says when the line moved (`apm.line.changed`: a tick ended and the projection changed). That is the reason to
  // read again; the engine status feed is not (it pushes every 10 s). A read in progress is not cancelled (its CLI command
  // would still run), and it may have started before the change: a push that arrives while a read runs is kept, and one
  // more read follows when the running ones end. The feed says nothing about what changed while it was down, so the tab
  // reads again each time it becomes live after the first time.
  const { refetch: refetchLine } = line;
  const { refetch: refetchToday } = today;
  const { refetch: refetchPicked } = picked;
  const readAgain = useCallback(() => {
    void refetchLine({ cancelRefetch: false });
    void refetchToday({ cancelRefetch: false });
    if (hasPicked) void refetchPicked({ cancelRefetch: false });
  }, [hasPicked, refetchLine, refetchToday, refetchPicked]);
  // The decisions (read now, keep the push, read once more, skip the first live) are `lineRefresher` of client/agents-line.ts.
  // It asks the query cache whether a read runs, not this component's render, so no push falls between the two.
  const qc = useQueryClient();
  const refresh = useRef(readAgain);
  useEffect(() => { refresh.current = readAgain; });
  const refresher = useRef<ReturnType<typeof lineRefresher> | null>(null);
  useEffect(() => {
    const r = lineRefresher(qc, [...LINE_KEY, repo], () => refresh.current());
    refresher.current = r;
    return () => { r.stop(); refresher.current = null; };
  }, [qc, repo]);
  const onChange = useCallback(() => refresher.current?.push(), []);
  const feed = useSubscription(lineChanged as never, { repo }, onChange);
  useEffect(() => {
    if (feed.status === "live") refresher.current?.live();
  }, [feed.status]);

  // The frame scheduler of the replay. The read goes through a ref: the rpc function is new every render.
  const readLine = useRef(fetchLine);
  useEffect(() => { readLine.current = fetchLine; });
  const sched = useRef<FrameScheduler | null>(null);
  useEffect(() => {
    const s = frameScheduler(
      (t: number) => readLine.current({ repo, at: new Date(t).toISOString() }),
      (t, data) => { setFrame({ at: t, data }); setFrameError(null); },
      (e) => setFrameError(message(e)),
      { debounceMs: SCRUB_DEBOUNCE_MS },
    );
    sched.current = s;
    return () => s.stop();
  }, [repo]);
  // The scheduler follows `at`: a time to read the frame for, or null to drop what it wants.
  // A scrub waits for a newer time (the debounce); Play, Next and a range pick read at once.
  const scrubbed = useRef(false);
  useEffect(() => {
    if (at === null) { sched.current?.idle(); return; }
    sched.current?.want(at, scrubbed.current);
    scrubbed.current = false;
  }, [at]);
  const go = setAt;
  // `idle` here, not only in the effect above: a read that ends before that effect runs must not set a frame.
  const goLive = useCallback(() => { sched.current?.idle(); setAt(null); setPlaying(false); setFrame(null); setFrameError(null); }, []);

  const replaying = at !== null;
  // The line before the one shown, so what is new between the two (a crate, a robot, a stamp, a shipped item) animates.
  // A failed refresh keeps the line already shown; in replay, until the first frame arrives, nothing is shown (loading), and the first frame does not animate against the live line.
  const [frames, setFrames] = useState<{ prev: LineData | null; cur: LineData | null; replay: boolean }>({ prev: null, cur: null, replay: false });
  const data = replaying ? frame?.data ?? null : line.data ?? null;
  if (data && data !== frames.cur) setFrames({ prev: frames.replay === replaying ? frames.cur : null, cur: data, replay: replaying });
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
    () => (!frames.cur ? null : replaying ? (frame ? frames.cur : null) : liveLine(frames.cur, { status: sStatus, inbox: sInbox, runs: sRuns, queued: sQueued, runtime: sRuntime }, live, clockNow)),
    [frames.cur, replaying, frame, sStatus, sInbox, sRuns, sQueued, sRuntime, live, clockNow],
  );
  const fresh = useMemo(() => arrivals(frames.prev, shown ?? NO_DATA), [frames.prev, shown]);

  const list = useMemo(() => replayEvents(events.data?.events ?? []), [events.data]);
  const todayList = useMemo(() => replayEvents(today.data?.events ?? []), [today.data]);
  const now = Math.max(line.dataUpdatedAt, today.dataUpdatedAt);

  // A range that was just picked enters the replay at its first event once its events arrive.
  const [enter, setEnter] = useState(false);
  if (enter && events.data) {
    setEnter(false);
    if (list.length) go(list[0].at);
  }
  // Play: one event at a time at the design's pace. At the last event it goes live on Today and stops on another range.
  useEffect(() => {
    if (!playing || at === null) return;
    const id = setTimeout(() => {
      const t = nextEventAt(list, at);
      if (t !== null) go(t);
      else if (rangeKey === "today") goLive();
      else setPlaying(false);
    }, stepMs(speed));
    return () => clearTimeout(id);
  }, [playing, at, speed, list, rangeKey, go, goLive]);

  const choices = useMemo<RangeChoice[]>(() => [
    { key: "today", group: "Today", label: "Today" },
    ...[...(line.data?.crates ?? [])].sort((a, b) => b.issue - a.issue).slice(0, MAX_ISSUES).map((c) => ({ key: `issue:${c.issue}`, group: "An issue's life", label: `#${c.issue}`, sub: c.title })),
    ...todayList.filter((e) => e.kind === "merge" && e.pr).reverse().map((e) => ({ key: `merge:${e.pr}`, group: "Since a merge", label: `PR ${e.pr} merged`, sub: e.clock })),
  ], [line.data, todayList]);
  const replay: ReplayProps = {
    range: rangeLabel(rangeKey), rangeKey, choices, rangeOpen, events: list, now, at: at ?? now, live: !replaying, playing, speed,
    onScrub: (t) => { scrubbed.current = t !== at; go(t); },
    onPlay: () => {
      if (playing) { setPlaying(false); return; }
      if (!list.length) return;
      if (at === null || nextEventAt(list, at) === null) go(list[0].at);
      setPlaying(true);
    },
    onSpeed: () => { const s = nextSpeed(speed); writeSpeed(s); setSpeed(s); },
    onNext: () => {
      const t = at === null ? list[0]?.at ?? null : nextEventAt(list, at);
      if (t !== null) go(t);
    },
    onNow: goLive,
    onRangeOpen: setRangeOpen,
    onPick: (key) => {
      setRangeOpen(false);
      if (key === rangeKey) return;
      goLive();
      setRangeKey(key);
      setEnter(true);
    },
  };
  const failed = frameError ?? line.error ?? events.error;
  const retry = () => {
    void line.refetch(); void events.refetch();
    if (at !== null) { setFrameError(null); sched.current?.want(at); }
  };
  return (
    <AgentsLine data={shown} loading={!shown && (replaying ? !failed : line.isLoading)} error={failed ? message(failed) : null} onRetry={retry} fresh={fresh} replay={replay} openAgent={openAgent} full={full} onFull={onFull}
      brief={{ repo, runs: snap.runs, runtime: snap.runtime, me, a, toast }} />
  );
}
