// The machine feed of the board (docs/board.md, Machine page): one subscription for the whole screen, so the toolbar badge and
// the Machine page work with no repository configured and keep running across repository switches.
import { createContext, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { answered } from "./answered";
import { machineFeed, type FeedGateState, type MachineFeed } from "../shared/contracts";
import { machineBadgeCount } from "../shared/machine.mjs";
import { useBoardSubscription } from "./board-subscription";
import { feedGate } from "./feed-gate";
import { useT } from "./i18n";

type MachineValue = { feed: MachineFeed | null; gate: FeedGateState; count: number };

const NONE: MachineValue = { feed: null, gate: { state: "loading", error: null, retry() {} }, count: 0 };
const MachineContext = createContext<MachineValue>(NONE);

// The open item count: the feed's own `badgeCount`, or the shared rule over the feed when a server leaves it out.
const machineCount = (feed: MachineFeed | null): number => (feed ? feed.badgeCount ?? machineBadgeCount(feed) : 0);

export function MachineProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const [feed, setFeed] = useState<MachineFeed | null>(null);
  // A pushed feed settles the machine answers it has caught up with (client/answered.ts); a heartbeat has no decisions and is no push.
  const sub = useBoardSubscription(machineFeed, {}, (event) => {
    const next = event as MachineFeed;
    if (Array.isArray(next.decisions)) answered.settleMachine(next);
    setFeed(next);
  });
  const { status, error, stalled, retry } = sub;
  // The feed without the cards that have a pending answer, and the badge count without them.
  const version = useSyncExternalStore(answered.subscribe, answered.version);
  const shown = useMemo(() => (version >= 0 && feed ? answered.overlayMachine(feed) : null), [feed, version]);
  const value = useMemo<MachineValue>(
    () => ({ feed: shown, gate: { ...feedGate(t, { status, error, stalled }, feed !== null), retry }, count: machineCount(shown) }),
    [shown, feed, t, status, error, stalled, retry],
  );
  return <MachineContext.Provider value={value}>{children}</MachineContext.Provider>;
}

export const useMachine = (): MachineValue => useContext(MachineContext);
