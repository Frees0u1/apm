// The engine snapshot of the selected repository (status, inbox, runs, runtime), split by who needs it:
// the shell keeps the status (Supervisor outbox) and the inbox (the engine chip, the Tasks cards and the answered overlay) on every tab;
// For you and Tasks add the live runs and the runtime holds while they are open (TabEnginesProvider).
// Tasks cards (Start now refusal reasons, Working run lookup, Blocked engine waits) read both parts.
// It shares the same cached `engine panel --live --json` read as EngineChip on the server (server/apm.ts).
// The shell also keeps the For you model (`apm.for-you`) of the selected repository: Needs you, In flight and the For you badge read it.
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { inboxItems, type EngineStatus, type FeedGateState, type InFlightRow, type RepoEngineSnapshot, type RunFilter } from "../shared/contracts";
import type { FollowUpRow, MergedRow } from "../shared/panel.ts";
import { useForYouFeed, useShellEngine, useTabEngine, type ShellEngine } from "./Apm";
import { answered } from "./answered";
import { applied } from "./applied";
import { actedCards, type InFlightActed } from "./in-flight";
import { dropNeeds, type NeedsYouModel } from "./needs-you";

// Opens the APM panel on a repository, optionally opening a specific run's sheet (docs/design.md 9.2).
export const OpenApmContext = createContext<(repo: string) => void>(() => {});
// Opens Agents › Lite, with the task brief of the run when one is named, or a Runs filter when one is asked for.
export const OpenRunsContext = createContext<(repo: string, runId?: string, filter?: RunFilter) => void>(() => {});

export const RepoEnginesContext = createContext<Map<string, RepoEngineSnapshot>>(new Map());

// The For you model, by lowercase repository: Needs you with the `answered` and PR act overlays applied, and the In flight
// rows as the server sent them. `acted` holds the PR cards the PR act overlay took out of Needs you, so In flight shows
// them until a push places them. `needsYou` and `inFlight` are null until the first push. `error` is the push's own error
// (a source the server could not read; the model holds what the other sources gave). `feedError` is why the subscription
// failed or stalled before its first push; `retry` opens it again.
export type ForYouShown = {
  inFlightIssues?: import("../shared/panel.ts").InFlightIssueRow[];
  stale?: boolean;
  inboxStale?: boolean;
  gate?: FeedGateState;
  inboxGate?: FeedGateState;
  needsYou: NeedsYouModel | null; inFlight: InFlightRow[] | null; recentlyMerged: MergedRow[]; followUps: FollowUpRow[]; acted: InFlightActed[]; error: string | null; feedError: string | null; retry?: () => void;
};
export const ForYouContext = createContext<Map<string, ForYouShown>>(new Map());

// The cards shown in Needs you: the overlaid inbox once it is loaded, so an answered card leaves the chip at once too.
export function useEngineWaits(repo: string, data: EngineStatus | null): number {
  const inboxNow = useContext(RepoEnginesContext).get(repo.toLowerCase())?.inbox;
  return inboxNow && !inboxNow.error ? inboxItems(inboxNow).length : data?.counts.waits ?? 0;
}

// The shell feeds (status, inbox and their gates) of the selected repository, read from RepoEnginesContext so views do not
// open duplicate subscriptions. Falls back to a loading gate when no provider entry exists yet.
const LOADING_GATE: FeedGateState = { state: "loading", error: null, retry: () => {} };
export function useShellFeeds(repo: string): ShellEngine {
  const entry = useContext(RepoEnginesContext).get(repo.toLowerCase());
  return {
    status: entry?.status ?? null,
    inbox: entry?.inbox ?? null,
    inboxError: entry?.inboxError ?? null,
    gates: {
      status: entry?.feeds?.status ?? LOADING_GATE,
      inbox: entry?.feeds?.inbox ?? LOADING_GATE,
    },
  };
}

// Only a For you open waits for the For you feed, and only APM and Agents opens wait for the engine status feed
// (client/tab-timings.ts); the inbox shell feed is no part of any open.
const FOR_YOU_VIEW: readonly string[] = ["reviews"];
const ENGINE_STATUS_VIEWS: readonly string[] = ["apm", "agents"];

// The shell part, for the selected repository only. The `answered` overlay and settleInbox stay here, so every tab sees them.
export function RepoEnginesProvider({ repo, children }: { repo: string; children: ReactNode }) {
  const snap = useShellEngine(repo, ENGINE_STATUS_VIEWS);
  useEffect(() => {
    if (snap.inbox && !snap.gates.inbox.stale) answered.settleInbox(repo, snap.inbox); // ignores a failed read: its empty lists say nothing about the cards
  }, [repo, snap.inbox, snap.gates.inbox.stale]);
  // The cards the user just answered stay out of every inbox reader, and out of the For you model below, until the engine drops them (client/answered.ts).
  const version = useSyncExternalStore(answered.subscribe, answered.version);
  const shown = useMemo(() => {
    void version;
    const k = repo.toLowerCase();
    const inbox = snap.inbox ? answered.overlayInbox(k, snap.inbox) : snap.inbox;
    const feeds = { status: snap.gates.status, inbox: snap.gates.inbox };
    return new Map<string, RepoEngineSnapshot>([[k, { status: snap.status, inbox, inboxError: snap.inboxError, runs: null, queued: null, runtime: null, runtimeError: null, feeds }]]);
  }, [repo, snap.status, snap.inbox, snap.inboxError, snap.gates.status, snap.gates.inbox, version]);
  // One For you subscription, for the selected repository. The inbox feed above settles the answered cards for it too.
  // A PR the user just approved, accepted or sent back leaves Needs you at once too, until the PR list shows the act
  // (client/applied.ts actedPrs): the server reads its PR list again after the act, but the push can come later.
  const forYou = useForYouFeed(repo, FOR_YOU_VIEW);
  const actVersion = useSyncExternalStore(applied.subscribe, applied.version);
  const forYouShown = useMemo(() => {
    void version;
    void actVersion;
    const k = repo.toLowerCase();
    const feed = forYou.data;
    const acted = applied.actedPrs(k);
    const needs = feed ? answered.overlayNeedsYou(k, feed.forYou.needsYou) : null;
    const value: ForYouShown = {
      stale: forYou.stale, inboxStale: snap.gates.inbox.stale,
      gate: forYou.gate, inboxGate: snap.gates.inbox,
      needsYou: needs ? dropNeeds(needs, (it) => it.kind === "pr" && acted.has(it.pr)) : null,
      inFlight: feed?.forYou.inFlight ?? null,
      inFlightIssues: feed?.forYou.inFlightIssues ?? [],
      recentlyMerged: feed?.forYou.recentlyMerged ?? [],
      followUps: feed?.forYou.followUps ?? [],
      acted: actedCards(needs, acted),
      error: feed?.error ?? null,
      feedError: forYou.gate.state === "failed" ? forYou.gate.error : null,
      retry: forYou.gate.retry,
    };
    return new Map<string, ForYouShown>([[k, value]]);
  }, [repo, forYou.data, forYou.stale, forYou.gate, snap.gates.inbox, version, actVersion]);
  return (
    <RepoEnginesContext.Provider value={shown}>
      <ForYouContext.Provider value={forYouShown}>{children}</ForYouContext.Provider>
    </RepoEnginesContext.Provider>
  );
}

// The tab part: mounted around For you and Tasks, so the runs and runtime feeds open with the tab and close when it leaves.
export function TabEnginesProvider({ repo, children }: { repo: string; children: ReactNode }) {
  const shell = useContext(RepoEnginesContext);
  const tab = useTabEngine(repo);
  const merged = useMemo(() => {
    const k = repo.toLowerCase();
    const out = new Map(shell);
    const base = shell.get(k);
    const { gates, ...rest } = tab;
    out.set(k, { status: base?.status ?? null, inbox: base?.inbox ?? null, inboxError: base?.inboxError ?? null, ...rest, feeds: { ...base?.feeds, ...gates } });
    return out;
  }, [shell, repo, tab.runs, tab.queued, tab.runtime, tab.runtimeError, tab.gates.runs, tab.gates.runtime]); // eslint-disable-line react-hooks/exhaustive-deps -- tab is a new object each render; its fields are listed
  return <RepoEnginesContext.Provider value={merged}>{children}</RepoEnginesContext.Provider>;
}
