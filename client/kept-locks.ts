// Which board writes kept data locks (docs/board.md, Actions that kept data locks). A source shows kept data while its saved
// answer stands in for the live event. A write that acts on a value on screen must not run from that value, so each surface asks
// `surfaceLocked`. The Needs you cards use `actionsLocked` (client/needs-you.ts) and the PR sheet asks the list at the press
// (`keptNow`, client/kept-read.ts). Pure and node-importable, so test/kept-locks.test.ts runs it.
import { actionsLocked } from "./needs-you.ts";

export const KEPT_LOCKED_SURFACES = ["followUpList", "runtime", "enginePanel", "engineBanners"] as const;
type KeptSurface = (typeof KEPT_LOCKED_SURFACES)[number];

type Gate = { stale?: boolean } | null | undefined;
export type KeptState = {
  forYou?: { stale?: boolean; inboxStale?: boolean };
  runtime?: Gate;
  status?: Gate;
  runs?: Gate;
};

// True when any given feed gate shows kept data.
const gateLocked = (...gates: Gate[]): boolean => gates.some((g) => !!g?.stale);

// The lock of each surface, from the feeds it reads. The follow-up list follows the For you source (the same lock as the
// Needs you cards); Runtime follows the runtime feed; the Engine panel the status and runs feeds; the banners the status feed.
export function surfaceLocked(surface: KeptSurface, s: KeptState): boolean {
  switch (surface) {
    case "followUpList": return actionsLocked(s.forYou ?? {});
    case "runtime": return gateLocked(s.runtime);
    case "enginePanel": return gateLocked(s.status, s.runs);
    case "engineBanners": return gateLocked(s.status);
  }
}
