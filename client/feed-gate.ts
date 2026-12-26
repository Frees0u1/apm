// The loading rule of every view that waits on a board subscription (docs/board.md, Loading): the view shows its
// skeleton while the first event is on its way, and an error with Retry when the feed has no data and failed, closed or
// stalled (no first event within STALL_MS, client/feed-watch.ts). Data always wins: a late event replaces the error.
// Kept free of React and react-native imports so Node tests can load it (test/feed-gate.test.ts).
import type { FeedGateState } from "../shared/cards.ts";
import type { EngineStatus } from "../shared/panel.ts";
import type { SubscriptionStatus } from "./feed-watch.ts";
import { errorText } from "./format.ts";
import type { MessageKey, useT } from "./i18n/index.ts";

export function matchesRepo(key: string, event: { repo: string }) {
  return event.repo.toLowerCase() === key;
}

export function savedFeed<T extends { repo: string }>(key: string, saved: { value: T; savedAt: number } | null) {
  if (saved && matchesRepo(key, saved.value)) return { key, value: saved.value, keptAt: saved.savedAt };
  return { key, value: null, keptAt: null };
}

type FeedWatchView = { status: SubscriptionStatus; error: Error | null; stalled: boolean };
type FeedGateResult = Omit<FeedGateState, "retry">;
type T = ReturnType<typeof useT>;

// What a stalled feed says: the view is still waiting, and Retry opens a new subscription. A key, translated by `feedGate`.
export const STALLED_TEXT = "common.feed.stalled" satisfies MessageKey;
const CLOSED_TEXT = "common.feed.closed" satisfies MessageKey;

export function feedGate(t: T, s: FeedWatchView, hasData: boolean, stale = false): FeedGateResult {
  if (hasData && !stale) return { state: "data", error: null };
  // The transport wraps an RPC error ("Request failed: <reason> requestType=… code=…"); the view shows the reason.
  if (s.status === "error") return { state: "failed", error: s.error?.message ? errorText(s.error.message) : t(CLOSED_TEXT) };
  if (s.status === "closed") return { state: "failed", error: t(CLOSED_TEXT) };
  if (s.stalled) return { state: "failed", error: t(STALLED_TEXT) };
  return { state: hasData ? "data" : "loading", error: null };
}

// A status event with no engine panel is data that a panel view cannot show: the panel read failed (error), or this host
// has no checkout of the repository. The view shows why in place of its skeleton. Null when the panel is there.
export function noPanelText(t: T, status: Pick<EngineStatus, "repo" | "panel" | "error"> | null): string | null {
  if (!status || status.panel) return null;
  return status.error ? errorText(status.error) : t("common.feed.noCheckout", { repo: status.repo });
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
  const saved = known.flatMap((g) => g.stale && g.keptAt != null ? [g.keptAt] : []);
  const age = saved.length ? { stale: true, keptAt: Math.min(...saved) } : {};
  return { ...age, state, error: failed?.error ?? null, retry };
}

export function savedText(t: T, keptAt: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - keptAt) / 60_000));
  return minutes ? t("common.feed.saved", { minutes }) : t("common.feed.justSaved");
}
