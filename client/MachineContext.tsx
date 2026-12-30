// The machine feed of the board (docs/board.md, Machine page): one subscription for the whole screen, so the toolbar badge and
// the Machine page work with no repository configured and keep running across repository switches.
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { machineFeed, type FeedGateState, type MachineFeed } from "../shared/contracts";
import { machineBadgeCount } from "../shared/machine.mjs";
import { useBoardSubscription } from "./board-subscription";
import { feedGate } from "./feed-gate";
import { useT } from "./i18n";

export type MachineValue = { feed: MachineFeed | null; gate: FeedGateState; count: number };

const NONE: MachineValue = { feed: null, gate: { state: "loading", error: null, retry() {} }, count: 0 };
const MachineContext = createContext<MachineValue>(NONE);

// The open item count: the feed's own `badgeCount`, or the shared rule over the feed when a server leaves it out.
export const machineCount = (feed: MachineFeed | null): number => (feed ? feed.badgeCount ?? machineBadgeCount(feed) : 0);

export function MachineProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const [feed, setFeed] = useState<MachineFeed | null>(null);
  const sub = useBoardSubscription(machineFeed, {}, (event) => { setFeed(event as MachineFeed); });
  const value = useMemo<MachineValue>(
    () => ({ feed, gate: { ...feedGate(t, sub, feed !== null), retry: sub.retry }, count: machineCount(feed) }),
    [feed, t, sub.status, sub.error, sub.stalled, sub.retry], // eslint-disable-line react-hooks/exhaustive-deps -- `sub` is rebuilt every render; its fields are listed
  );
  return <MachineContext.Provider value={value}>{children}</MachineContext.Provider>;
}

export const useMachine = (): MachineValue => useContext(MachineContext);
