// The Agents tab (docs/design.md section 10) has two modes, Full flow and Lite (client/AgentsLite.tsx, the Runs panel alone).
// Full flow is the production line of the repository chosen in the title, live or replayed.
// Live, the line is `apm.line.at` at now and the track's events are `apm.line.events` for the range (Last day at first);
// both are read again when the server pushes `apm.line.changed` for the repository (a tick ended and the activity projection
// changed), so the line moves as runs start, end, hand on and merge. In replay the console sets a time `at`; the line is
// the frame read for it. The frame scheduler runs one read at a time and the line shows the newest frame that loaded (10.5).
// The view mounts only while its tab is shown, so nothing is read or subscribed otherwise.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { lineAt, lineChanged, lineEvents } from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useAct } from "./act";
import { useBoardSubscription } from "./board-subscription";
import { useMe, useRepoEngineSnapshot } from "./Apm";
import { AgentsLite } from "./AgentsLite";
import { AgentsLine, type RangeChoice, type ReplayProps } from "./AgentsLine";
import { Segmented } from "./kit";
import { keptRead, keptWrite, useKept } from "./kept";
import { AGENTS_MODES, AGENTS_MODE_KEY, DEFAULT_AGENTS_MODE, effectiveMode, type AgentsMode, arrivals, frameScheduler, lineRefresher, nextEventAt, nextSpeed, pendingEnterKey, PRESET_RANGES, rangeQuery, readSpeed, replayEvents, shouldEnterReplay, stepMs, validRangeKey, writeSpeed, type FrameScheduler, type LineData } from "./agents-line";
import { liveLine } from "./agents-plates";
import { useLatest } from "./useLatest";
import { useNow } from "./useNow";
import { useWebhookStatus } from "./useWebhookStatus";

export const LINE_KEY = ["apm", "line"] as const;
const NO_DATA: LineData = { crates: [], stations: [], engine: { word: "", tone: "muted", facts: [], running: false }, shipped: 0, shipItems: [], repo: [], supervisor: null };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const SCRUB_DEBOUNCE_MS = 150; // times asked for while the scrubber moves within this window cause one read

const rangeLabel = (key: string) => {
  const preset = (PRESET_RANGES as readonly { key: string; label: string }[]).find((p) => p.key === key);
  if (preset) return preset.label;
  if (key.startsWith("issue:")) return `#${key.slice(6)}`;
  return key;
};

// The repository comes from the Board title: this view has no picker of its own, and a switch remounts it (`key={repo}`).
// `full` and `onFull` belong to the Board screen, which hides its toolbar in full screen; this view stays in the same place in the tree, so nothing here remounts.
// The tab is a shell: it keeps the mode and mounts one body. Full flow holds every line hook (the queries, the push, the
// frame scheduler); Lite reads the runs feeds only. The other body is not mounted, so it reads nothing (`modeReads`).
export function AgentsTab({ repo, openAgent, full, onFull, openRun, liteRequest, onConsumeOpenRun, onSettings }: { repo: string; openAgent?: (agentId: string) => void; full: boolean; onFull(next: boolean): void; openRun?: { run: string; nonce: number } | null; liteRequest?: number; onConsumeOpenRun?(): void; onSettings?(): void }) {
  const [kept, setKept] = useKept<AgentsMode>(AGENTS_MODE_KEY, DEFAULT_AGENTS_MODE);
  const mode = effectiveMode(kept, openRun);
  // Lite has no full screen; leaving it for Lite (or opening a run) puts the board toolbar back.
  useEffect(() => { if (mode === "lite" && full) onFull(false); }, [mode, full, onFull]);
  // The open-run request is consumed once its brief opens; the kept mode must be Lite by then, or the tab would fall back to Full flow and drop the brief.
  useEffect(() => { if (openRun && kept !== "lite") setKept("lite"); }, [openRun, kept, setKept]);
  // A request to show Lite (the sidebar Running tile, an open-run link without a run) reaches a tab that is already mounted.
  // The last request applied is kept too, so a tab that mounts with a request applies it once, and a later remount does not.
  useEffect(() => {
    const n = liteRequest ?? 0;
    if (n === keptRead("agents.liteSeen", 0)) return;
    keptWrite("agents.liteSeen", 0, n);
    setKept("lite");
  }, [liteRequest, setKept]);
  const modeSwitch = <Segmented options={[...AGENTS_MODES]} value={mode} onChange={(m) => { if (m === "full") onConsumeOpenRun?.(); setKept(m); if (m === "lite") onFull(false); }} a11y="Agents mode" />;
  return mode === "lite"
    ? <AgentsLite repo={repo} openAgent={openAgent} openRun={openRun} onConsumeOpenRun={onConsumeOpenRun} onSettings={onSettings} modeSwitch={modeSwitch} />
    : <FullFlow repo={repo} openAgent={openAgent} full={full} onFull={onFull} modeSwitch={modeSwitch} />;
}

function FullFlow({ repo, openAgent, full, onFull, modeSwitch }: { repo: string; openAgent?: (agentId: string) => void; full: boolean; onFull(next: boolean): void; modeSwitch: ReactNode }) {
  const fetchLine = useRpc(lineAt);
  const fetchEvents = useRpc(lineEvents);
  const [rangeKey, setRangeKey] = useState("day");
  const [rangeOpen, setRangeOpen] = useState(false);
  // `at` is the replayed time (epoch ms), null when live.
  const [at, setAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(readSpeed);
  const [frame, setFrame] = useState<{ at: number; data: LineData } | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const line = useQuery({ queryKey: [...LINE_KEY, repo, "at"], queryFn: () => fetchLine({ repo, at: new Date().toISOString() }), staleTime: 0 });
  // One active event query keyed by repository and range. The `since` time is computed when the query runs,
  // so a cached day does not freeze the window.
  const activeValid = validRangeKey(rangeKey);
  const events = useQuery({
    queryKey: [...LINE_KEY, repo, "events", "range", rangeKey],
    queryFn: () => fetchEvents({ repo, ...rangeQuery(rangeKey, Date.now())! }),
    staleTime: 0, enabled: activeValid,
  });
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
  const { refetch: refetchEvents } = events;
  const readAgain = useCallback(() => {
    void refetchLine({ cancelRefetch: false });
    if (validRangeKey(rangeKey)) void refetchEvents({ cancelRefetch: false });
  }, [rangeKey, refetchLine, refetchEvents]);
  // The decisions (read now, keep the push, read once more, skip the first live) are `lineRefresher` of client/agents-line.ts.
  // It asks the query cache whether a read runs, not this component's render, so no push falls between the two.
  const qc = useQueryClient();
  const refresh = useLatest(readAgain);
  const refresher = useRef<ReturnType<typeof lineRefresher> | null>(null);
  useEffect(() => {
    const r = lineRefresher(qc, [...LINE_KEY, repo], () => refresh.current());
    refresher.current = r;
    return () => { r.stop(); refresher.current = null; };
  }, [qc, repo, refresh]);
  const onChange = useCallback(() => refresher.current?.push(), []);
  const feed = useBoardSubscription(lineChanged as never, { repo }, onChange, { notifyOnly: true });
  useEffect(() => {
    if (feed.status === "live") refresher.current?.live();
  }, [feed.status]);

  // The frame scheduler of the replay. The read goes through a ref: the rpc function is new every render.
  const readLine = useLatest(fetchLine);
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
  }, [repo, readLine]);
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
  const hook = useWebhookStatus().data;
  // The live marker stays off (null) until the status is read, and when it cannot be read.
  const live = hook ? hook.listening && hook.repos.some((r) => sameName(r.repo, repo)) : null;
  const { status: sStatus, inbox: sInbox, runs: sRuns, queued: sQueued, runtime: sRuntime } = snap;
  // The snapshot object is new on each render; its feeds change only on an event, so the line is rebuilt on those and on the clock.
  const shown = useMemo(
    () => (!frames.cur ? null : replaying ? (frame ? frames.cur : null) : liveLine(frames.cur, { status: sStatus, inbox: sInbox, runs: sRuns, queued: sQueued, runtime: sRuntime }, live, clockNow)),
    [frames.cur, replaying, frame, sStatus, sInbox, sRuns, sQueued, sRuntime, live, clockNow],
  );
  const fresh = useMemo(() => arrivals(frames.prev, shown ?? NO_DATA), [frames.prev, shown]);

  const list = useMemo(() => replayEvents(events.data?.events ?? []), [events.data]);
  const now = Math.max(line.dataUpdatedAt, events.dataUpdatedAt);
  const truncated = events.data?.truncated ?? false;

  // A range that was just picked enters the replay at its first event once its fresh events arrive. The key
  // is kept so a late response from a previous selection cannot move the replay position or replace the message;
  // a cached response still fetching, or a failed read, does not enter.
  const [enterKey, setEnterKey] = useState<string | null>(null);
  if (shouldEnterReplay(enterKey, rangeKey, !!events.data, events.isFetching, !!events.error)) {
    setEnterKey(pendingEnterKey({ kind: "clear" }));
    if (list.length) go(list[0].at);
  }

  // The active range's message: an empty range names what was asked for, and a truncated response always says
  // earlier history is missing, even with no events. A failed read shows nothing here; the banner offers Retry.
  const rangeIssue = rangeKey.startsWith("issue:") ? rangeKey.slice(6) : null;
  const rangeMessage = events.data && !events.isFetching ? (() => {
    const empty = list.length === 0;
    if (!empty && !truncated) return null;
    const parts: string[] = [];
    if (empty) parts.push(rangeIssue !== null ? `No recorded activity for issue #${rangeIssue}.` : `No recorded activity in ${rangeLabel(rangeKey)}.`);
    if (truncated) parts.push("Earlier history is missing.");
    return parts.join(" ");
  })() : null;

  // Play: one event at a time at the design's pace. At the last event it goes live on Last day and stops on another range.
  useEffect(() => {
    if (!playing || at === null) return;
    const id = setTimeout(() => {
      const t = nextEventAt(list, at);
      if (t !== null) go(t);
      else if (rangeKey === "day") goLive();
      else setPlaying(false);
    }, stepMs(speed));
    return () => clearTimeout(id);
  }, [playing, at, speed, list, rangeKey, go, goLive]);

  const choices = useMemo<RangeChoice[]>(() => (PRESET_RANGES as readonly { key: string; label: string }[]).map((p) => ({ key: p.key, group: "Range", label: p.label })), []);
  const replay: ReplayProps = {
    range: rangeLabel(rangeKey), rangeKey, choices, rangeOpen, events: list, now, at: at ?? now, live: !replaying, playing, speed, notice: rangeMessage,
    // A manual move takes over from a pending auto-enter: only an untouched pick jumps to its first event.
    onScrub: (t) => { setEnterKey(pendingEnterKey({ kind: "clear" })); scrubbed.current = t !== at; go(t); },
    onPlay: () => {
      if (playing) { setPlaying(false); return; }
      if (!list.length) return;
      if (at === null || nextEventAt(list, at) === null) go(list[0].at);
      setPlaying(true);
    },
    onSpeed: () => { const s = nextSpeed(speed); writeSpeed(s); setSpeed(s); },
    onNext: () => {
      setEnterKey(pendingEnterKey({ kind: "clear" }));
      const t = at === null ? list[0]?.at ?? null : nextEventAt(list, at);
      if (t !== null) go(t);
    },
    onNow: () => { setEnterKey(pendingEnterKey({ kind: "clear" })); goLive(); },
    onRangeOpen: setRangeOpen,
    onPick: (key) => {
      setRangeOpen(false);
      if (key === rangeKey) return;
      goLive();
      setRangeKey(key);
      setEnterKey(pendingEnterKey({ kind: "pick", key }));
    },
  };
  const failed = frameError ?? line.error ?? events.error;
  const retry = () => {
    void line.refetch(); void events.refetch();
    if (at !== null) { setFrameError(null); sched.current?.want(at); }
  };
  return (
    <AgentsLine data={shown} loading={!shown && (replaying ? !failed : line.isLoading)} error={failed ? message(failed) : null} onRetry={retry} fresh={fresh} replay={replay} openAgent={openAgent} full={full} onFull={onFull} modeSwitch={modeSwitch}
      brief={{ repo, runs: snap.runs, runtime: snap.runtime, me, a, toast }} />
  );
}
