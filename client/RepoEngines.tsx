// The per-repository engine snapshot (status, inbox, runs, runtime), subscribed once per repository for the whole screen:
// Tasks cards (Start now refusal reasons, Working run lookup, Blocked engine waits), the For you badge and Needs you read it.
// It shares the same cached `engine panel --live --json` read as EngineChip on the server (server/apm.ts).
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { inboxItems, type EngineStatus, type RepoEngineSnapshot } from "../shared/contracts";
import { useRepoEngineSnapshot } from "./Apm";
import { answered } from "./answered";

// Opens the APM panel on a repository, optionally opening a specific run's sheet (docs/design.md 9.2).
export const OpenApmContext = createContext<(repo: string, runId?: string) => void>(() => {});

export const RepoEnginesContext = createContext<Map<string, RepoEngineSnapshot>>(new Map());

// The cards shown in Needs you: the overlaid inbox once it is loaded, so an answered card leaves the chip at once too.
export function useEngineWaits(repo: string, data: EngineStatus | null): number {
  const inboxNow = useContext(RepoEnginesContext).get(repo.toLowerCase())?.inbox;
  return inboxNow && !inboxNow.error ? inboxItems(inboxNow).length : data?.counts.waits ?? 0;
}

function RepoEngineSub({ repo, onUpdate }: { repo: string; onUpdate(repo: string, snap: RepoEngineSnapshot): void }) {
  const snap = useRepoEngineSnapshot(repo);
  useEffect(() => {
    onUpdate(repo, snap);
  }, [repo, snap.status, snap.inbox, snap.inboxError, snap.runs, snap.queued, snap.runtime, snap.runtimeError, onUpdate]); // eslint-disable-line react-hooks/exhaustive-deps -- snap is a new object each render; its fields are listed
  return null;
}

export function RepoEnginesProvider({ repos, children }: { repos: string[]; children: ReactNode }) {
  const [map, setMap] = useState<Map<string, RepoEngineSnapshot>>(() => new Map());
  const repoKey = repos.map((r) => r.toLowerCase()).join("\0");
  // Snapshots of repositories that left the list are dropped (adjusted during render).
  const keep = new Set(repoKey ? repoKey.split("\0") : []);
  let stale = false;
  for (const k of map.keys()) if (!keep.has(k)) { stale = true; break; }
  if (stale) {
    const next = new Map<string, RepoEngineSnapshot>();
    for (const [k, v] of map) if (keep.has(k)) next.set(k, v);
    setMap(next);
  }
  const onUpdate = useMemo(() => (repo: string, snap: RepoEngineSnapshot) => {
    const k = repo.toLowerCase();
    if (snap.inbox) answered.settleInbox(repo, snap.inbox); // ignores a failed read: its empty lists say nothing about the cards
    setMap((prev) => {
      const cur = prev.get(k);
      if (cur && cur.status === snap.status && cur.inbox === snap.inbox && cur.inboxError === snap.inboxError && cur.runs === snap.runs && cur.queued === snap.queued && cur.runtime === snap.runtime && cur.runtimeError === snap.runtimeError) return prev;
      const next = new Map(prev);
      next.set(k, snap);
      return next;
    });
  }, []);
  // The cards the user just answered stay out of every inbox reader (Needs you, the For you badge) until the engine drops them (client/answered.ts).
  const version = useSyncExternalStore(answered.subscribe, answered.version);
  const shown = useMemo(() => {
    void version;
    const out = new Map(map);
    for (const [k, v] of map) if (v.inbox) out.set(k, { ...v, inbox: answered.overlayInbox(k, v.inbox) });
    return out;
  }, [map, version]);
  return (
    <RepoEnginesContext.Provider value={shown}>
      {repos.map((r) => <RepoEngineSub key={r} repo={r} onUpdate={onUpdate} />)}
      {children}
    </RepoEnginesContext.Provider>
  );
}
