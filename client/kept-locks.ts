// Which board writes kept data locks (docs/board.md, Kept data). A source shows kept data while its saved answer stands in for
// the live event. A write that acts on a value on screen must not run from that value, so each surface asks one of these.
// Pure and node-importable, so test/kept-locks.test.ts runs it.
import { actionsLocked } from "./needs-you.ts";

export const KEPT_LOCKED_SURFACES = [
  "followUpSeen", "followUpList", "runtime", "enginePanel", "engineBanners", "prManual",
] as const;
export type KeptSurface = (typeof KEPT_LOCKED_SURFACES)[number];

type Gate = { stale?: boolean } | null | undefined;
export type KeptState = {
  forYou?: { stale?: boolean; inboxStale?: boolean };
  runtime?: Gate;
  status?: Gate;
  runs?: Gate;
  prsKept?: boolean;
};

// True when any given feed gate shows kept data.
export const gateLocked = (...gates: Gate[]): boolean => gates.some((g) => !!g?.stale);

// The lock of each surface, from the feeds it reads. Follow-up reads and writes follow the For you source (the same lock as the
// Needs you cards); Runtime follows the runtime feed; the Engine panel the status and runs feeds; the banners the status feed;
// Take over / Hand back follow the PR list.
export function surfaceLocked(surface: KeptSurface, s: KeptState): boolean {
  switch (surface) {
    case "followUpSeen":
    case "followUpList": return actionsLocked(s.forYou ?? {});
    case "runtime": return gateLocked(s.runtime);
    case "enginePanel": return gateLocked(s.status, s.runs);
    case "engineBanners": return gateLocked(s.status);
    case "prManual": return !!s.prsKept;
  }
}
