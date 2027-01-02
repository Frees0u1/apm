// The Agents tab (docs/design.md section 10) has two modes, Full flow and Lite (client/AgentsLite.tsx, the Runs panel alone).
// Full flow is the live production line of the repository chosen in the title: `apm.line.at` now, read again when the server
// pushes `apm.line.changed` for the repository (a tick ended and the activity projection changed), so the line moves as runs
// start, end, hand on and merge. The line has no replay: the footer's Issue history opens the task brief of one issue (10.5).
// The view mounts only while its tab is shown, so nothing is read or subscribed otherwise.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hostSample, lineAt, lineChanged, type HostSample, type RunFilter } from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useAct } from "./act";
import { useBoardSubscription } from "./board-subscription";
import { useLaneIssues } from "./board-context";
import { feedGate } from "./feed-gate";
import { useMe, useRepoEngineSnapshot } from "./Apm";
import { AgentsLite } from "./AgentsLite";
import { AgentsLine } from "./AgentsLine";
import { useT } from "./i18n";
import { useBoardTimeZone } from "./language";
import { Segmented } from "./kit";
import { keptRead, keptWrite, useKept } from "./kept";
import { AGENTS_MODES, AGENTS_MODE_KEY, DEFAULT_AGENTS_MODE, effectiveMode, type AgentsMode, arrivals, lineRefresher, type LineData } from "./agents-line";
import { liveLine } from "./agents-plates";
import { useLatest } from "./useLatest";
import { useNow } from "./useNow";
import { TAB, tabTimings } from "./tab-timings.ts";
import { useSharedSubTiming, useTabFirstContent } from "./useTabTiming";
import { keptOptions, keptSince, readKept } from "./kept-read";
import { useWebhookStatus } from "./useWebhookStatus";

export const LINE_KEY = ["apm", "line"] as const;
const AGENTS_VIEW: readonly string[] = ["agents"];
const NO_DATA: LineData = { crates: [], stations: [], engine: { word: "", tone: "muted", facts: [], running: false }, shipped: 0, shipItems: [], repo: [], supervisor: null };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// The repository comes from the Board title: this view has no picker of its own, and a switch remounts it (`key={repo}`).
// `full` and `onFull` belong to the Board screen, which hides its toolbar in full screen; this view stays in the same place in the tree, so nothing here remounts.
// The tab is a shell: it keeps the mode and mounts one body. Full flow holds every line hook (the query and the push);
// Lite reads the runs feeds only. The other body is not mounted, so it reads nothing (`modeReads`).
export function AgentsTab({ repo, openAgent, full, onFull, openRun, liteRequest, runsFilter, onConsumeOpenRun, onConsumeRunsFilter, onSettings }: { repo: string; openAgent?: (agentId: string) => void; full: boolean; onFull(next: boolean): void; openRun?: { run: string; nonce: number } | null; liteRequest?: number; runsFilter?: { filter: RunFilter; nonce: number } | null; onConsumeOpenRun?(): void; onConsumeRunsFilter?(): void; onSettings?(): void }) {
  const t = useT();
  const [kept, setKept] = useKept<AgentsMode>(AGENTS_MODE_KEY, DEFAULT_AGENTS_MODE);
  const mode = effectiveMode(kept, openRun ?? runsFilter);
  // Lite has no full screen; leaving it for Lite (or opening a run) puts the board toolbar back.
  useEffect(() => { if (mode === "lite" && full) onFull(false); }, [mode, full, onFull]);
  // The open-run or runs-filter request is consumed once handled; the kept mode must be Lite by then, or the tab would fall back to Full flow.
  useEffect(() => { if ((openRun || runsFilter) && kept !== "lite") setKept("lite"); }, [openRun, runsFilter, kept, setKept]);
  // A request to show Lite (the sidebar Running tile, an open-run link without a run) reaches a tab that is already mounted.
  // The last request applied is kept too, so a tab that mounts with a request applies it once, and a later remount does not.
  useEffect(() => {
    const n = liteRequest ?? 0;
    if (n === keptRead("agents.liteSeen", 0)) return;
    keptWrite("agents.liteSeen", 0, n);
    setKept("lite");
  }, [liteRequest, setKept]);
  const modeSwitch = <Segmented options={AGENTS_MODES.map((m) => ({ value: m.value, label: t(m.labelKey) }))} value={mode} onChange={(m) => { if (m !== mode) tabTimings.begin(m === "lite" ? TAB.lite : TAB.full, repo, "agents"); if (m === "full") { onConsumeOpenRun?.(); onConsumeRunsFilter?.(); } setKept(m); if (m === "lite") onFull(false); }} a11y={t("agents.mode.a11y")} />;
  return mode === "lite"
    ? <AgentsLite repo={repo} openAgent={openAgent} openRun={openRun} runsFilter={runsFilter} onConsumeOpenRun={onConsumeOpenRun} onConsumeRunsFilter={onConsumeRunsFilter} onSettings={onSettings} modeSwitch={modeSwitch} />
    : <FullFlow repo={repo} openAgent={openAgent} full={full} onFull={onFull} modeSwitch={modeSwitch} />;
}

function FullFlow({ repo, openAgent, full, onFull, modeSwitch }: { repo: string; openAgent?: (agentId: string) => void; full: boolean; onFull(next: boolean): void; modeSwitch: ReactNode }) {
  const t = useT();
  const fetchLine = useRpc(lineAt);
  const lineKey = [...LINE_KEY, repo, "at"] as const;
  const line = useQuery({
    queryKey: lineKey, queryFn: (ctx) => readKept(ctx, { repo, contract: lineAt, views: AGENTS_VIEW }, () => fetchLine({ repo })),
    ...keptOptions({ key: lineKey, repo, name: lineAt.name, schema: lineAt.output, staleMs: 0 }),
  });
  const snap = useRepoEngineSnapshot(repo);
  const [fedAtOpen] = useState(() => snap.status !== null);
  // The issue states and the Tasks dispatch order, for the lane groups (the issues query is shared with Tasks).
  const issues = useLaneIssues(repo);
  const toast = useToast();
  const a = useAct(toast);
  const me = useMe(repo);
  // The server says when the line moved (`apm.line.changed`: a tick ended and the projection changed). That is the reason to
  // read again; the engine status feed is not (it pushes every 10 s). A read in progress is not cancelled (its CLI command
  // would still run), and it may have started before the change: a push that arrives while a read runs is kept, and one
  // more read follows when the running ones end. The feed says nothing about what changed while it was down, so the tab
  // reads again each time it becomes live after the first time.
  const { refetch: refetchLine } = line;
  const readAgain = useCallback(() => { void refetchLine({ cancelRefetch: false }); }, [refetchLine]);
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
  // The host load for the booth (`apm.host.sample`): only Full flow holds this feed, so the server samples only while a board
  // shows it. A feed that is not live shows no line (no old values, no error card); the host sample is optional.
  const [host, setHost] = useState<HostSample | null>(null);
  const hostFeed = useBoardSubscription(hostSample, { repo }, (e) => setHost(e));
  // A feed that drops forgets its sample, so a reconnect shows nothing until the next push, never an old value.
  if (hostFeed.status !== "live" && host !== null) setHost(null);
  const hostShown = hostFeed.status === "live" ? host : null;

  // The line before the one shown, so what is new between the two (a crate, a robot, a stamp, a shipped item) animates.
  // A failed refresh keeps the line already shown.
  const [frames, setFrames] = useState<{ prev: LineData | null; cur: LineData | null }>({ prev: null, cur: null });
  const data = line.data ?? null;
  if (data && data !== frames.cur) setFrames({ prev: frames.cur, cur: data });
  // The plates and the booth are the engine's words (the line keeps its own until the status feed speaks).
  const clockNow = useNow(5000);
  const timeZone = useBoardTimeZone();
  const hook = useWebhookStatus().data;
  // The live marker stays off (null) until the status is read, and when it cannot be read.
  const live = hook ? hook.listening && hook.repos.some((r) => sameName(r.repo, repo)) : null;
  const { status: sStatus, inbox: sInbox, runs: sRuns, queued: sQueued, runtime: sRuntime } = snap;
  // The snapshot object is new on each render; its feeds change only on an event, so the line is rebuilt on those and on the clock.
  const shown = useMemo(
    () => (frames.cur ? liveLine(frames.cur, { status: sStatus, inbox: sInbox, runs: sRuns, queued: sQueued, runtime: sRuntime }, t, { live, now: clockNow, issues, timeZone }) : null),
    [frames.cur, sStatus, sInbox, sRuns, sQueued, sRuntime, live, clockNow, t, issues, timeZone],
  );
  const fresh = useMemo(() => arrivals(frames.prev, shown ?? NO_DATA, issues), [frames.prev, shown, issues]);
  useSharedSubTiming("apm.engine.status", snap.status !== null, snap.feeds?.status?.state === "failed", AGENTS_VIEW);
  useTabFirstContent(shown !== null || !!line.error, { label: TAB.full, cached: fedAtOpen ? "apm.engine.status" : undefined });

  // The push feed has no data of its own: it fails when it errored, closed or never opened within STALL_MS.
  const pushGate = feedGate(t, feed, false);
  const push = pushGate.state === "failed" ? { error: pushGate.error, retry: feed.retry } : null;
  const inboxGate = snap.feeds?.inbox;
  const inboxError = inboxGate?.state === "failed" ? { error: snap.inboxError ?? inboxGate.error, retry: inboxGate.retry } : null;
  return (
    <AgentsLine keptAt={keptSince(lineKey, line)} data={shown} host={hostShown} issues={issues} loading={!shown && line.isLoading} error={line.error ? message(line.error) : null} onRetry={() => void line.refetch()} push={push} inboxError={inboxError} fresh={fresh} openAgent={openAgent} full={full} onFull={onFull} modeSwitch={modeSwitch}
      brief={{ repo, runs: snap.runs, queued: snap.queued, runtime: snap.runtime, me, a, toast }} />
  );
}
