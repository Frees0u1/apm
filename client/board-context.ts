import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { boardIssuePreview, boardIssues, boardPrPreview, boardPrs } from "../shared/contracts";
import { applied, type IssueList, type PrList } from "./applied";
import { issuesShown, issuesView, PREVIEW_MAX_AGE_MS, scopeIssues } from "./repo-scope";
import { laneIssues, type LaneIssue } from "./agents-line";
import { timeRpc } from "./useTabTiming";
import { LIST_GC_MS, LIST_STALE_MS, LIVE_REFRESH_MS, REFRESH_MS } from "./refresh";

// The views that wait for each read (client/tab-timings.ts): the PR list is For you's, the issue list Tasks' and the Agents lanes'.
const FOR_YOU_VIEW: readonly string[] = ["reviews"];
const TASKS_VIEW: readonly string[] = ["tasks"];
const ISSUE_VIEWS: readonly string[] = ["tasks", "agents"];

export const LiveContext = createContext(false);
const useRefreshMs = () => (useContext(LiveContext) ? LIVE_REFRESH_MS : REFRESH_MS);

function useIssues() {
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
    queryFn: () => { const f = fresh.current; fresh.current = false; return timeRpc(boardIssues, () => list(f ? { fresh: true, repo } : { repo }), ISSUE_VIEWS); },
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

// What the Agents line reads of the issues: per issue its state, its tracker mark and its place in the Tasks dispatch order
// (`laneIssues`), read from the same `["apm","issues",repo]` query Tasks uses (one cache, one RPC). Undefined while the list has
// not answered (loading, or failed), so the lanes then decide from their own marks and the planned lanes sort by issue number.
export function useLaneIssues(repo: string): Map<number, LaneIssue> | undefined {
  const list = useRpc(boardIssues);
  const ms = useRefreshMs();
  const q = useQuery({ queryKey: ["apm", "issues", repo], queryFn: () => timeRpc(boardIssues, () => list({ repo }), ISSUE_VIEWS), refetchInterval: ms, staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS, enabled: !!repo });
  return useMemo(() => (q.data ? laneIssues(q.data.issues) : undefined), [q.data]);
}

// The local preview of one repository's issues (the engine's snapshot, no config read), keyed by repository so a late
// answer for another repository lands in its own entry.
function useIssuePreview(repo: string) {
  const read = useRpc(boardIssuePreview);
  return useQuery({ queryKey: ["apm", "issues-preview", repo], queryFn: () => timeRpc(boardIssuePreview, () => read({ repo }), TASKS_VIEW), enabled: !!repo, staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS });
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
    queryFn: () => { const f = fresh.current; fresh.current = false; return timeRpc(boardPrs, () => list(f ? { fresh: true, repo } : { repo }), FOR_YOU_VIEW); },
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

const NO_SUPERVISORS: { repo: string; agentId: string }[] = [];

// What Tasks reads: the full list drives every action. While it has not answered or a read failed, the local preview
// (the engine's snapshot) stands in for it as cards without actions (`readOnly`). `q` has the shape of the list query; its
// refetch is the Retry (config read again, preview read again). `snapshotAt` is the time of the preview on screen.
// The preview expires at the snapshot limit even when no read comes in: a timer renders the screen again then.
export function useTasksSource() {
  const list = useIssues();
  const repo = useContext(ReposContext)[0] ?? "";
  const preview = useIssuePreview(repo);
  const [now, setNow] = useState(() => Date.now());
  const previewAt = preview.data?.preview ? Date.parse(preview.data.preview.at) : null;
  useEffect(() => {
    if (previewAt === null) return;
    const left = previewAt + PREVIEW_MAX_AGE_MS - Date.now();
    // An already old preview (read again after a long wait) must not be judged by a clock from before: take the time now.
    const t = setTimeout(() => setNow(Date.now()), left <= 0 ? 0 : left + 1000);
    return () => clearTimeout(t);
  }, [previewAt]);
  const view = issuesView({ data: list.data, failed: !!list.error, loading: list.isLoading, repo, preview: preview.data, now });
  const previewData = view.kind === "preview" ? view.preview : null;
  const data = useMemo(() => issuesShown(view.kind, previewData, list.data, NO_SUPERVISORS), [view.kind, previewData, list.data]);
  const { retry } = list;
  const { refetch } = preview;
  const q = { ...list, isLoading: view.kind === "loading", data, refetch: () => { void refetch(); return retry(); } };
  // Only a full, error-free list brings the actions: a failed read with no valid preview shows no card either.
  return { q, readOnly: view.kind !== "full", snapshotAt: previewData?.at ?? null };
}

// The local preview of one repository's PRs (the engine's snapshot, no login or config), keyed by repository so a late
// answer for another repository lands in its own entry.
export function usePrPreview(repo: string) {
  const read = useRpc(boardPrPreview);
  return useQuery({ queryKey: ["apm", "prs-preview", repo], queryFn: () => timeRpc(boardPrPreview, () => read({ repo }), FOR_YOU_VIEW), enabled: !!repo, staleTime: LIST_STALE_MS, gcTime: LIST_GC_MS });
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
