// The replay console of Agents › Full flow (client/AgentsTab.tsx): the range, the replayed time, Play, the frame read for
// that time and the pending auto-enter of a range just picked. They change together, so one reducer holds them. Each action
// is one thing the user (or the play timer, or the frame scheduler) did. The scheduler calls stay in the component.
// Pure: no React here, so node tests it.
import { nextEventAt, pendingEnterKey, type LineData, type ReplayEvent as Event } from "./agents-line.ts";

export type Replay = {
  rangeKey: string;
  rangeOpen: boolean;
  // The replayed time (epoch ms), null when live.
  at: number | null;
  playing: boolean;
  // The newest frame that loaded, and the error of the last frame read.
  frame: { at: number; data: LineData } | null;
  frameError: string | null;
  // The range whose fresh events enter the replay at their first event (client/agents-line.ts pendingEnterKey).
  enterKey: string | null;
};

export type ReplayAction =
  // A manual move takes over from a pending auto-enter.
  | { type: "scrub"; at: number }
  | { type: "play"; events: readonly Event[] }
  | { type: "pause" }
  | { type: "next"; events: readonly Event[] }
  // The Now button: back to the live line, and a pending auto-enter is dropped.
  | { type: "goLive" }
  | { type: "pickRange"; key: string }
  | { type: "setRangeOpen"; open: boolean }
  | { type: "frameLoaded"; at: number; data: LineData }
  | { type: "frameFailed"; error: string }
  | { type: "retry" }
  // The picked range's events arrived: enter at the first one (none: stay live).
  | { type: "enterReplay"; at: number | null }
  // One Play step ended: on to the next event; after the last, live on Last day and stopped on another range.
  | { type: "stepEnd"; events: readonly Event[] };

export const initialReplay: Replay = { rangeKey: "day", rangeOpen: false, at: null, playing: false, frame: null, frameError: null, enterKey: null };

const live = (s: Replay): Replay => ({ ...s, at: null, playing: false, frame: null, frameError: null });

const cleared = pendingEnterKey({ kind: "clear" });

// One transition per action type.
const transitions: { [K in ReplayAction["type"]]: (s: Replay, a: Extract<ReplayAction, { type: K }>) => Replay } = {
  scrub: (s, a) => ({ ...s, enterKey: cleared, at: a.at }),
  // Play starts at the first event when live or at the last event; with no events it does nothing.
  play: (s, a) => {
    if (!a.events.length) return s;
    return { ...s, playing: true, at: s.at === null || nextEventAt(a.events, s.at) === null ? a.events[0].at : s.at };
  },
  pause: (s) => ({ ...s, playing: false }),
  next: (s, a) => {
    const t = s.at === null ? a.events[0]?.at ?? null : nextEventAt(a.events, s.at);
    return { ...s, enterKey: cleared, at: t ?? s.at };
  },
  goLive: (s) => ({ ...live(s), enterKey: cleared }),
  // Picking the range already shown only closes the sheet; another range goes live and waits for its events.
  pickRange: (s, a) => (a.key === s.rangeKey
    ? { ...s, rangeOpen: false }
    : { ...live(s), rangeOpen: false, rangeKey: a.key, enterKey: pendingEnterKey({ kind: "pick", key: a.key }) }),
  setRangeOpen: (s, a) => ({ ...s, rangeOpen: a.open }),
  frameLoaded: (s, a) => ({ ...s, frame: { at: a.at, data: a.data }, frameError: null }),
  frameFailed: (s, a) => ({ ...s, frameError: a.error }),
  retry: (s) => (s.at === null ? s : { ...s, frameError: null }),
  enterReplay: (s, a) => ({ ...s, enterKey: cleared, at: a.at ?? s.at }),
  stepEnd: (s, a) => {
    if (s.at === null) return s;
    const t = nextEventAt(a.events, s.at);
    if (t !== null) return { ...s, at: t };
    return s.rangeKey === "day" ? live(s) : { ...s, playing: false };
  },
};

export function replayReducer(s: Replay, a: ReplayAction): Replay {
  return (transitions[a.type] as (s: Replay, a: ReplayAction) => Replay)(s, a);
}
