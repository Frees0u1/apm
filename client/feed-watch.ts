// Pure resubscribe state machine and framework-free driver for board subscriptions (client/board-subscription.ts).
// Kept free of React and @getpaseo/plugin runtime imports so Node tests can drive it with a fake subscribe and clock.
import { HEARTBEAT_MS, isHeartbeat } from "../shared/heartbeat.ts";

export const STALL_MS = 15_000;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_CAP_MS = 30_000;
export const LIVENESS_MS = 2 * HEARTBEAT_MS;

export type SubscriptionStatus = "connecting" | "live" | "closed" | "error";

export type FeedWatchOptions = {
  notifyOnly?: boolean;
  // Record the time to the first push on the tab open that is running, when it is one of these views (client/tab-timings.ts).
  // Only the feeds a tab waits for set it.
  trackTiming?: readonly string[];
  cachedAtStart?: boolean;
};

export type FeedWatchState = {
  attempt: number;
  status: SubscriptionStatus;
  error: Error | null;
  hasEvent: boolean;
  stalled: boolean;
  notifyOnly: boolean;
  seenHeartbeat: boolean;
  failures: number;
  // Deltas that did not fit since the last delta that did (a full event does not reset it), and whether the pending backoff
  // belongs to one: a live subscription keeps pushing events and heartbeats, which must not cancel that wait.
  resyncs: number;
  resyncing: boolean;
  stallAt: number | null;
  backoffAt: number | null;
  livenessAt: number | null;
  timerAt: number | null;
};

export type FeedWatchInput =
  | { type: "opened" }
  | { type: "event" }
  | { type: "heartbeat" }
  | { type: "closed" }
  | { type: "error"; error: Error }
  | { type: "timer" }
  | { type: "host-online" }
  | { type: "retry" }
  // A delta did not fit the state: open a new subscription after the backoff, as for a dropped feed.
  | { type: "resync" }
  // A delta fitted: the resync backoff starts again from its base.
  | { type: "applied" };

export type FeedWatchAction =
  | { type: "subscribe"; attempt: number }
  | { type: "set-timer"; ms: number }
  | { type: "clear-timer" };

type FeedWatchStep = {
  state: FeedWatchState;
  actions: FeedWatchAction[];
};

function nextDeadline(s: Pick<FeedWatchState, "stallAt" | "backoffAt" | "livenessAt">): number | null {
  let earliest: number | null = null;
  for (const t of [s.stallAt, s.backoffAt, s.livenessAt]) {
    if (t !== null && (earliest === null || t < earliest)) earliest = t;
  }
  return earliest;
}

function finalize(
  prev: FeedWatchState,
  next: FeedWatchState,
  now: number,
  actions: FeedWatchAction[],
  timerFired: boolean,
): FeedWatchStep {
  const deadline = nextDeadline(next);
  // When a timer input just fired, the caller has already cleared its handle; treat the previous timer as gone
  // so an early wake (clock step back or early setTimeout) always re-arms the remaining deadline.
  const armedAt = timerFired ? null : prev.timerAt;
  if (deadline === null) {
    if (armedAt !== null) actions.push({ type: "clear-timer" });
    return { state: { ...next, timerAt: null }, actions };
  }
  if (deadline !== armedAt) {
    actions.push({ type: "set-timer", ms: Math.max(0, deadline - now) });
  }
  return { state: { ...next, timerAt: deadline }, actions };
}

function backoffMs(failures: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures, 10));
}

export function initialFeedWatch(now: number, opts?: FeedWatchOptions): FeedWatchStep {
  const stallAt = now + STALL_MS;
  const state: FeedWatchState = {
    attempt: 0,
    status: "connecting",
    error: null,
    hasEvent: false,
    stalled: false,
    notifyOnly: Boolean(opts?.notifyOnly),
    seenHeartbeat: false,
    failures: 0,
    resyncs: 0,
    resyncing: false,
    stallAt,
    backoffAt: null,
    livenessAt: null,
    timerAt: stallAt,
  };
  return {
    state,
    actions: [
      { type: "subscribe", attempt: 0 },
      { type: "set-timer", ms: STALL_MS },
    ],
  };
}

function stepTimer(state: FeedWatchState, now: number, actions: FeedWatchAction[]): FeedWatchState {
  const stallDue = state.stallAt !== null && now >= state.stallAt;
  const stalled = state.stalled || stallDue;
  const stallAt = stallDue ? null : state.stallAt;
  const backoffDue = state.backoffAt !== null && now >= state.backoffAt;
  const livenessDue = state.livenessAt !== null && now >= state.livenessAt;

  if (!backoffDue && !livenessDue) {
    return { ...state, stalled, stallAt };
  }
  const attempt = state.attempt + 1;
  actions.push({ type: "subscribe", attempt });
  // Keep error/closed status across backoff retries so error banners and offline indicators do not blink until
  // the new subscription opens or delivers; lost-heartbeat retries clear any error (AC-2).
  const keepStatus = backoffDue && !livenessDue;
  return {
    ...state,
    attempt,
    status: keepStatus ? state.status : "connecting",
    error: keepStatus ? state.error : null,
    stalled,
    stallAt,
    backoffAt: null,
    resyncing: false,
    livenessAt: state.seenHeartbeat ? now + LIVENESS_MS : null,
  };
}

function stepResubscribe(state: FeedWatchState, now: number, actions: FeedWatchAction[], resetStall: boolean): FeedWatchState {
  const attempt = state.attempt + 1;
  actions.push({ type: "subscribe", attempt });
  let stallAt = state.stallAt;
  if (resetStall) stallAt = state.hasEvent ? null : now + STALL_MS;
  return {
    ...state,
    attempt,
    status: "connecting",
    error: null,
    stalled: resetStall ? false : state.stalled,
    failures: 0,
    resyncing: false,
    stallAt,
    backoffAt: null,
    livenessAt: state.seenHeartbeat ? now + LIVENESS_MS : null,
  };
}

// While a resync waits, the open subscription's events, heartbeats and opening leave its backoff alone.
const waiting = (s: FeedWatchState) => (s.resyncing ? s.backoffAt : null);

// Pure step function: (state, input, now) -> { state, actions }.
// Keeps at most one pending timer (the earliest of stall, backoff, and liveness).
export function feedWatch(state: FeedWatchState, input: FeedWatchInput, now: number): FeedWatchStep {
  const actions: FeedWatchAction[] = [];
  let next: FeedWatchState = state;
  const liveness = state.seenHeartbeat ? now + LIVENESS_MS : state.livenessAt;

  switch (input.type) {
    case "opened":
      next = {
        ...state,
        status: "live",
        error: null,
        stalled: state.notifyOnly ? false : state.stalled,
        stallAt: state.notifyOnly ? null : state.stallAt,
        backoffAt: waiting(state),
        livenessAt: liveness,
      };
      break;
    case "event":
      next = { ...state, status: "live", error: null, hasEvent: true, stalled: false, failures: 0, stallAt: null, backoffAt: waiting(state), livenessAt: liveness };
      break;
    case "heartbeat":
      next = { ...state, status: "live", error: null, seenHeartbeat: true, backoffAt: waiting(state), livenessAt: now + LIVENESS_MS };
      break;
    case "closed":
    case "error":
      next = {
        ...state,
        status: input.type === "error" ? "error" : "closed",
        error: input.type === "error" ? input.error : null,
        failures: state.failures + 1,
        resyncing: false,
        backoffAt: now + backoffMs(state.failures),
        livenessAt: null,
      };
      break;
    case "resync":
      // A resync that comes while one waits changes nothing: the wait is already running.
      next = state.resyncing ? state : { ...state, resyncs: state.resyncs + 1, resyncing: true, backoffAt: now + backoffMs(state.resyncs) };
      break;
    case "applied":
      next = state.resyncs ? { ...state, resyncs: 0 } : state;
      break;
    case "timer":
      next = stepTimer(state, now, actions);
      break;
    case "host-online":
      next = stepResubscribe(state, now, actions, false);
      break;
    case "retry":
      next = stepResubscribe(state, now, actions, true);
      break;
  }

  return finalize(state, next, now, actions, input.type === "timer");
}

export type DriverClock = {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
};

export type DriverObserver = {
  opened(): void;
  event(e: unknown): void;
  closed(error?: Error): void;
};

// Framework-free driver used by tests (and matching the hook's semantics) with a fake subscribe and fake clock.
export function createBoardSubscriptionDriver(opts: {
  subscribe(attempt: number, observer: DriverObserver): () => void;
  // Returns "resubscribe" for an event that does not fit the feed's state, and "delta" for a delta that was applied, as the
  // hook's onEvent does.
  onEvent(event: unknown): unknown;
  onState?(state: FeedWatchState): void;
  clock: DriverClock;
  notifyOnly?: boolean;
}) {
  let stopped = false;
  let timer: unknown = null;
  let closeHandle: (() => void) | null = null;
  let activeAttempt = -1;

  const clearPending = () => {
    if (timer !== null) {
      opts.clock.clearTimer(timer);
      timer = null;
    }
  };

  const closeCurrent = () => {
    const close = closeHandle;
    closeHandle = null;
    if (close) close();
  };

  const init = initialFeedWatch(opts.clock.now(), { notifyOnly: opts.notifyOnly });
  let state = init.state;

  const applyActions = (actions: FeedWatchAction[]) => {
    for (const action of actions) {
      if (action.type === "clear-timer") {
        clearPending();
      } else if (action.type === "set-timer") {
        clearPending();
        timer = opts.clock.setTimer(() => {
          timer = null;
          if (!stopped) dispatch({ type: "timer" });
        }, action.ms);
      } else if (action.type === "subscribe") {
        closeCurrent();
        const attempt = action.attempt;
        activeAttempt = attempt;
        closeHandle = opts.subscribe(attempt, {
          opened: () => {
            if (!stopped && activeAttempt === attempt) dispatch({ type: "opened" });
          },
          event: (e) => {
            if (stopped || activeAttempt !== attempt) return;
            if (isHeartbeat(e)) {
              dispatch({ type: "heartbeat" });
              return;
            }
            dispatch({ type: "event" });
            const result = opts.onEvent(e);
            if (result === "resubscribe") dispatch({ type: "resync" });
            else if (result === "delta") dispatch({ type: "applied" });
          },
          closed: (error) => {
            if (stopped || activeAttempt !== attempt) return;
            dispatch(error ? { type: "error", error } : { type: "closed" });
          },
        });
      }
    }
  };

  const dispatch = (input: FeedWatchInput) => {
    if (stopped) return;
    const step = feedWatch(state, input, opts.clock.now());
    state = step.state;
    opts.onState?.(state);
    applyActions(step.actions);
  };

  opts.onState?.(state);
  applyActions(init.actions);

  return {
    hostOnline: () => dispatch({ type: "host-online" }),
    retry: () => dispatch({ type: "retry" }),
    getState: () => state,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearPending();
      closeCurrent();
    },
  };
}
