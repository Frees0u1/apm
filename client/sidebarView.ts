import type { SidebarSummary } from "../shared/contracts";
import type { Translate } from "./i18n/index.ts";

// id names which part the icon stands for (the view picks the icon by it, never by the text); part is its name, in the
// tooltip and to a screen reader; text is the state alone.
export type SidebarStatus = { id: "engine" | "supervisor"; part: string; text: string; tone: "on" | "off" | "error" | "unknown" };
// live: the count is above zero. Only a live tile gets its color; a zero is muted.
export type SidebarTile = { id: "needsYou" | "inFlight" | "running"; label: string; value: string; live: boolean };
// failed: the feed failed, closed or stalled; the sidebar shows Unavailable and a Retry.
export type SidebarView = { failed: boolean; status: SidebarStatus[]; tiles: SidebarTile[]; today: { id: "opened" | "merged"; label: string; value: string; live: boolean }[] };

// What the rich sidebar shows (docs/design.md 2.7), totalled over every board repository. Before the first summary every
// value is "…"; when the subscription failed, closed or stalled before its first summary, the engine says so and no old number stays.
export function sidebarView(s: SidebarSummary | null, failed: boolean, t: Translate): SidebarView {
  const known = failed ? null : s;
  const value = (n: number | undefined) => (n === undefined ? (failed ? "–" : "…") : String(n));
  const tile = (id: SidebarTile["id"], n: number | undefined): SidebarTile => ({ id, label: t(`sidebar.tile.${id}`), value: value(n), live: !!n });
  return {
    failed,
    status: known ? [engineOf(known, t), supervisorOf(known, t)]
      : [{ id: "engine", part: t("sidebar.part.engine"), text: failed ? t("sidebar.unavailable") : value(undefined), tone: failed ? "error" : "unknown" }],
    tiles: [tile("needsYou", known?.needsYou), tile("inFlight", known?.inFlight), tile("running", known?.running)],
    today: [
      { id: "opened", label: t("sidebar.today.opened"), value: value(known?.todayOpened), live: !!known?.todayOpened },
      { id: "merged", label: t("sidebar.today.merged"), value: value(known?.todayMerged), live: !!known?.todayMerged },
    ],
  };
}

function engineOf({ repos, engine: { running, stopped, error } }: SidebarSummary, t: Translate): SidebarStatus {
  const part = t("sidebar.part.engine");
  const id = "engine";
  if (!repos) return { id, part, text: "–", tone: "unknown" };
  if (error) return { id, part, text: t("sidebar.engine.errors", { count: error }), tone: "error" };
  if (!stopped) return { id, part, text: t("sidebar.engine.on"), tone: "on" };
  return { id, part, text: running ? t("sidebar.engine.someOn", { running, repos }) : t("sidebar.engine.off"), tone: "off" };
}

// One mode everywhere reads as that mode; several read as the most active one with its share. An offline one leads.
function supervisorOf({ supervisor: n }: SidebarSummary, t: Translate): SidebarStatus {
  const part = t("sidebar.part.supervisor");
  const id = "supervisor";
  const total = n.idle + n.copilot + n.autopilot + n.offline;
  if (!total) return { id, part, text: "–", tone: "unknown" };
  const mode = (["offline", "autopilot", "copilot", "idle"] as const).find((m) => n[m] > 0)!;
  const text = n[mode] < total ? t(`sidebar.supervisor.share.${mode}`, { count: n[mode], total }) : t(`sidebar.supervisor.${mode}`);
  return { id, part, text, tone: mode === "offline" ? "error" : mode === "idle" ? "off" : "on" };
}

export function otherRepoNeeds(summary: SidebarSummary | null, failed: boolean, repos: string[], currentRepo: string) {
  const counts = new Map<string, number>();
  if (!failed && summary) {
    for (const { repo, needsYou } of summary.byRepo) {
      if (repo !== currentRepo && repos.includes(repo)) counts.set(repo, needsYou);
    }
  }
  return { counts, total: [...counts.values()].reduce((sum, n) => sum + n, 0) };
}

// The start of the client's local calendar day, in epoch ms.
export const localDayStart = (now: number): number => {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
