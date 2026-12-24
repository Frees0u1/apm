// The engine snapshot of the selected repository (status, inbox, runs, runtime), split by who needs it:
// the shell keeps the status (Supervisor outbox) and the inbox (For you badge, Needs you) on every tab;
// For you and Tasks add the live runs and the runtime holds while they are open (TabEnginesProvider).
// Tasks cards (Start now refusal reasons, Working run lookup, Blocked engine waits) read both parts.
// It shares the same cached `engine panel --live --json` read as EngineChip on the server (server/apm.ts).
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { inboxItems, type EngineStatus, type RepoEngineSnapshot } from "../shared/contracts";
import { useShellEngine, useTabEngine } from "./Apm";
import { answered } from "./answered";

// Opens the APM panel on a repository, optionally opening a specific run's sheet (docs/design.md 9.2).
export const OpenApmContext = createContext<(repo: string) => void>(() => {});
// Opens Agents › Lite, with the task brief of the run when one is named.
export const OpenRunsContext = createContext<(repo: string, runId?: string) => void>(() => {});

export const RepoEnginesContext = createContext<Map<string, RepoEngineSnapshot>>(new Map());

// The cards shown in Needs you: the overlaid inbox once it is loaded, so an answered card leaves the chip at once too.
export function useEngineWaits(repo: string, data: EngineStatus | null): number {
  const inboxNow = useContext(RepoEnginesContext).get(repo.toLowerCase())?.inbox;
  return inboxNow && !inboxNow.error ? inboxItems(inboxNow).length : data?.counts.waits ?? 0;
}

// The shell part, for the selected repository only. The `answered` overlay and settleInbox stay here, so every tab sees them.
export function RepoEnginesProvider({ repo, children }: { repo: string; children: ReactNode }) {
  const snap = useShellEngine(repo);
  useEffect(() => {
    if (snap.inbox) answered.settleInbox(repo, snap.inbox); // ignores a failed read: its empty lists say nothing about the cards
  }, [repo, snap.inbox]);
  // The cards the user just answered stay out of every inbox reader (Needs you, the For you badge) until the engine drops them (client/answered.ts).
  const version = useSyncExternalStore(answered.subscribe, answered.version);
  const shown = useMemo(() => {
    void version;
    const k = repo.toLowerCase();
    const inbox = snap.inbox ? answered.overlayInbox(k, snap.inbox) : snap.inbox;
    const feeds = { status: snap.gates.status, inbox: snap.gates.inbox };
    return new Map<string, RepoEngineSnapshot>([[k, { status: snap.status, inbox, inboxError: snap.inboxError, runs: null, queued: null, runtime: null, runtimeError: null, feeds }]]);
  }, [repo, snap.status, snap.inbox, snap.inboxError, snap.gates.status, snap.gates.inbox, version]);
  return <RepoEnginesContext.Provider value={shown}>{children}</RepoEnginesContext.Provider>;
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
