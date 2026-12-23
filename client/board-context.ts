import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { boardIssuePreview, boardIssues, boardPrPreview, boardPrs } from "../shared/contracts";
import { applied, type IssueList, type PrList } from "./applied";
import { scopeIssues } from "./repo-scope";
import { LIST_GC_MS, LIST_STALE_MS, LIVE_REFRESH_MS, REFRESH_MS } from "./refresh";

export const LiveContext = createContext(false);
const useRefreshMs = () => (useContext(LiveContext) ? LIVE_REFRESH_MS : REFRESH_MS);

export function useIssues() {
  const list = useRpc(boardIssues);
  const ms = useRefreshMs();
  // What the user just did is laid over the server's list until the server shows it (client/applied.ts).
  const version = useSyncExternalStore(applied.subscribe, applied.version);
  const repo = useContext(ReposContext)[0] ?? "";
  // Scoped to the selected repository after the overlay, so a pending change of another repository never shows here.
  const select = useCallback(<T extends IssueList & Parameters<typeof scopeIssues>[0]>(d: T) => { void version; return scopeIssues(applied.overlayIssues(d), repo); }, [version, repo]); // a new select re-runs when a record is added or dropped or the repository changes
  // Keyed by repository: the server reads only the selected one, and each repository keeps its own cache entry.
  // A Retry reads the config again on the server; the flag lasts for that one fetch.
  const fresh = useRef(false);
  const q = useQuery({
    queryKey: ["apm", "issues", repo],
    queryFn: () => { const f = fresh.current; fresh.current = false; return list(f ? { fresh: true, repo } : { repo }); },
    refetchInterval: ms, staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS, select,
  });
  const qc = useQueryClient();
  useEffect(() => {
    const raw = qc.getQueryData<IssueList>(["apm", "issues", repo]);
    if (raw) applied.settleIssues(raw, Date.now(), [repo]);
  }, [qc, repo, q.dataUpdatedAt]);
  const { refetch } = q;
  const retry = useCallback(() => { fresh.current = true; return refetch(); }, [refetch]);
  return { ...q, retry };
}

// The local preview of one repository's issues (the engine's snapshot, no config read), keyed by repository so a late
// answer for another repository lands in its own entry.
export function useIssuePreview(repo: string) {
  const read = useRpc(boardIssuePreview);
  return useQuery({ queryKey: ["apm", "issues-preview", repo], queryFn: () => read({ repo }), enabled: !!repo, staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS });
}
// ApmScreen sits outside LiveContext, so it passes the interval (the same one useIssues reads from the context).
export function usePrs(enabled: boolean, ms: number, repo: string) {
  const list = useRpc(boardPrs);
  // A Retry reads the config again on the server; the flag lasts for that one fetch.
  const fresh = useRef(false);
  // What the user just did is laid over the server's list until the server shows it (client/applied.ts).
  const version = useSyncExternalStore(applied.subscribe, applied.version);
  const select = useCallback((d: PrList) => applied.overlayPrs(d), [version]); // eslint-disable-line react-hooks/exhaustive-deps -- re-selects when a record is added or dropped
  const q = useQuery({
    queryKey: ["apm", "prs", repo],
    queryFn: () => { const f = fresh.current; fresh.current = false; return list(f ? { fresh: true, repo } : { repo }); },
    refetchInterval: ms, staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS, enabled, select,
  });
  const qc = useQueryClient();
  useEffect(() => {
    const raw = qc.getQueryData<PrList>(["apm", "prs", repo]);
    if (raw) applied.settlePrs(raw, Date.now(), [repo]);
  }, [qc, repo, q.dataUpdatedAt]);
  const { refetch } = q;
  const retry = useCallback(() => { fresh.current = true; return refetch(); }, [refetch]);
  return { ...q, retry };
}

// The local preview of one repository's PRs (the engine's snapshot, no login or config), keyed by repository so a late
// answer for another repository lands in its own entry.
export function usePrPreview(repo: string) {
  const read = useRpc(boardPrPreview);
  return useQuery({ queryKey: ["apm", "prs-preview", repo], queryFn: () => read({ repo }), enabled: !!repo, staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS });
}

// The issue a New request just filed: its card is outlined for 2 s (docs/design.md 6.4 step 7).
export const HighlightContext = createContext<string | null>(null);
// The one repository the Board shows, as a list of one (docs/design.md section 7): every view reads its repository here.
export const ReposContext = createContext<string[]>([]);
// Opens the For you view focused on a PR (expanding its summary) from a Tasks card's Review / Review design button.
// consume clears the request once the For you list has opened it.
export const FocusPrContext = createContext<{ focus: { key: string; nonce: number } | null; consume(): void }>({ focus: null, consume: () => {} });
// Opens the For you view scrolled to Needs you (the engine chip with cards waiting). The nonce changes on every request.
export const OpenNeedsContext = createContext<{ nonce: number; open(): void }>({ nonce: 0, open: () => {} });
