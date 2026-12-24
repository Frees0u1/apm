// The loading rule of every view that waits on a board subscription (docs/board.md, Loading): the view shows its
// skeleton while the first event is on its way, and an error with Retry when the feed has no data and failed, closed or
// stalled (no first event within STALL_MS, client/feed-watch.ts). Data always wins: a late event replaces the error.
// Kept free of React and react-native imports so Node tests can load it (test/feed-gate.test.ts).
import type { FeedGateState } from "../shared/cards.ts";
import type { SubscriptionStatus } from "./feed-watch.ts";

export type FeedWatchView = { status: SubscriptionStatus; error: Error | null; stalled: boolean };
export type FeedGateResult = Omit<FeedGateState, "retry">;

// What a stalled feed says: the view is still waiting, and Retry opens a new subscription.
export const STALLED_TEXT = "No answer yet";
const CLOSED_TEXT = "The connection closed";

export function feedGate(s: FeedWatchView, hasData: boolean): FeedGateResult {
  if (hasData) return { state: "data", error: null };
  if (s.status === "error") return { state: "failed", error: s.error?.message || CLOSED_TEXT };
  if (s.status === "closed") return { state: "failed", error: CLOSED_TEXT };
  if (s.stalled) return { state: "failed", error: STALLED_TEXT };
  return { state: "loading", error: null };
}

// Several feeds behind one view: failed when any failed (with the first one's error), loading when any loads, else data.
// Its Retry retries every feed that has no data.
export function mergeGates(...gates: (FeedGateState | null | undefined)[]): FeedGateState | null {
  const known = gates.filter((g): g is FeedGateState => !!g);
  if (!known.length) return null;
  const failed = known.find((g) => g.state === "failed");
  const loading = known.some((g) => g.state === "loading");
  let state: FeedGateState["state"] = "data";
  if (failed) state = "failed";
  else if (loading) state = "loading";
  const retry = () => { for (const g of known) if (g.state !== "data") g.retry(); };
  return { state, error: failed?.error ?? null, retry };
}
