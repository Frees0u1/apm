import type { SidebarSummary } from "../shared/contracts";

// The rich sidebar's rows: a terse label and its value. Totals over every board repository. Before the first summary every
// value is "…"; when the subscription failed or closed, the engine row says so and no old number stays.
export function sidebarRows(s: SidebarSummary | null, failed = false): { id: string; label: string; value: string }[] {
  if (failed || !s) {
    const value = failed ? "–" : "…";
    return [
      { id: "engine", label: "Engine", value: failed ? "unavailable" : value },
      { id: "decisions", label: "Decisions", value },
      { id: "approve", label: "To approve", value },
      { id: "runs", label: "Runs today", value },
      { id: "merged", label: "Merged today", value },
    ];
  }
  const { running, stopped, error } = s.engine;
  const engine = error ? `${error} error${error === 1 ? "" : "s"}` : stopped ? `${running}/${s.repos} on` : "on";
  return [
    { id: "engine", label: "Engine", value: s.repos ? engine : "–" },
    { id: "decisions", label: "Decisions", value: String(s.decisions) },
    { id: "approve", label: "To approve", value: String(s.toApprove) },
    { id: "runs", label: "Runs today", value: `${s.running} / ${s.todayRuns}` },
    { id: "merged", label: "Merged today", value: String(s.todayMerged) },
  ];
}

// The start of the client's local calendar day, in epoch ms.
export const localDayStart = (now: number): number => {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
