import type { SidebarSummary } from "../shared/contracts";

// part names what the icon stands for, in the tooltip and to a screen reader; text is the state alone.
export type SidebarStatus = { part: "Engine" | "Supervisor"; text: string; tone: "on" | "off" | "error" | "unknown" };
// live: the count is above zero. Only a live tile gets its color; a zero is muted.
export type SidebarTile = { id: "decisions" | "approve" | "running"; label: string; value: string; live: boolean };
// failed: the feed failed, closed or stalled; the sidebar shows Unavailable and a Retry.
export type SidebarView = { failed: boolean; status: SidebarStatus[]; tiles: SidebarTile[]; today: { id: "opened" | "merged"; label: string; value: string; live: boolean }[] };

// What the rich sidebar shows (docs/design.md 2.7), totalled over every board repository. Before the first summary every
// value is "…"; when the subscription failed, closed or stalled before its first summary, the engine says so and no old number stays.
export function sidebarView(s: SidebarSummary | null, failed = false): SidebarView {
  const known = failed ? null : s;
  const value = (n: number | undefined) => (n === undefined ? (failed ? "–" : "…") : String(n));
  const tile = (id: SidebarTile["id"], label: string, n: number | undefined): SidebarTile => ({ id, label, value: value(n), live: !!n });
  return {
    failed,
    status: known ? [engineOf(known), supervisorOf(known)]
      : [{ part: "Engine", text: failed ? "Unavailable" : value(undefined), tone: failed ? "error" : "unknown" }],
    tiles: [tile("decisions", "Decide", known?.decisions), tile("approve", "Approve", known?.toApprove), tile("running", "Running", known?.running)],
    today: [
      { id: "opened", label: "Issues opened today", value: value(known?.todayOpened), live: !!known?.todayOpened },
      { id: "merged", label: "PRs merged today", value: value(known?.todayMerged), live: !!known?.todayMerged },
    ],
  };
}

function engineOf({ repos, engine: { running, stopped, error } }: SidebarSummary): SidebarStatus {
  const part = "Engine";
  if (!repos) return { part, text: "–", tone: "unknown" };
  if (error) return { part, text: `${error} error${error === 1 ? "" : "s"}`, tone: "error" };
  if (!stopped) return { part, text: "On", tone: "on" };
  return { part, text: running ? `${running}/${repos} on` : "Off", tone: "off" };
}

// One mode everywhere reads as that mode; several read as the most active one with its share. An offline one leads.
function supervisorOf({ supervisor: n }: SidebarSummary): SidebarStatus {
  const part = "Supervisor";
  const total = n.idle + n.copilot + n.autopilot + n.offline;
  if (!total) return { part, text: "–", tone: "unknown" };
  const mode = (["offline", "autopilot", "copilot", "idle"] as const).find((m) => n[m] > 0)!;
  const text = n[mode] < total ? `${n[mode]}/${total} ${mode}` : mode[0].toUpperCase() + mode.slice(1);
  return { part, text, tone: mode === "offline" ? "error" : mode === "idle" ? "off" : "on" };
}

// The start of the client's local calendar day, in epoch ms.
export const localDayStart = (now: number): number => {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
