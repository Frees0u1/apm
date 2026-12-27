// Single subscription hook for the board (docs/board.md, workflow/spec/engine.md).
// Wraps Paseo's useSubscription (which never resubscribes after closed/error) with backoff, liveness checks on
// heartbeats, host-online recovery, stall detection, and manual retry. A lint rule refuses direct useSubscription
// imports anywhere else in client/.
import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import { useHosts, useSubscription, type PluginSubscriptionState } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";
import { isHeartbeat, type HeartbeatEvent } from "../shared/heartbeat.ts";
import {
  feedWatch,
  initialFeedWatch,
  type FeedWatchAction,
  type FeedWatchInput,
  type FeedWatchOptions,
  type FeedWatchState,
  type SubscriptionStatus,
} from "./feed-watch.ts";
import { tabTimings, type PartHandle } from "./tab-timings.ts";
import { useLatest } from "./useLatest";

type BoardSubscriptionState = {
  status: SubscriptionStatus;
  error: Error | null;
  stalled: boolean;
  retry(): void;
};

type WireInput<Value> = Value extends Uint8Array ? Uint8Array : Value;
type ViewState = { attempt: number; status: SubscriptionStatus; error: Error | null; stalled: boolean };

function shallowEqualRecord(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

const toView = (s: FeedWatchState): ViewState => ({ attempt: s.attempt, status: s.status, error: s.error, stalled: s.stalled });

// Every board subscription goes through this hook.
// Adds an `attempt` key to the input to force Paseo's useSubscription to close the old handle and open a new one
// (every subscription input schema in shared/contracts.ts is a non-strict z.object that strips unknown keys).
export function useBoardSubscription<InputSchema extends ZodType, EventSchema extends ZodType>(
  contract: PluginSubscriptionContract<InputSchema, EventSchema>,
  input: WireInput<ZodInput<InputSchema>>,
  // Returns "resubscribe" for an event that does not fit the feed's state (a delta, shared/feed-delta.ts): the hook then
  // opens a new subscription after the backoff, whose first event is full. It returns "delta" for a delta that fitted,
  // which starts that backoff again from its base.
  onEvent: (event: Exclude<ZodOutput<EventSchema>, HeartbeatEvent>) => void | "resubscribe" | "delta",
  options?: FeedWatchOptions,
): BoardSubscriptionState {
  const onEventRef = useLatest(onEvent);
  const notifyOnly = Boolean(options?.notifyOnly);

  // Keep a stable reference for caller input so shallow-equal object literals do not reset the watcher.
  const [target, setTarget] = useState({ contract, input, notifyOnly, cachedAtStart: options?.cachedAtStart });
  const [view, setView] = useState<ViewState>({ attempt: 0, status: "connecting", error: null, stalled: false });
  if (target.contract !== contract || target.notifyOnly !== notifyOnly || !shallowEqualRecord(target.input, input)) {
    setTarget({ contract, input, notifyOnly, cachedAtStart: options?.cachedAtStart });
    setView({ attempt: 0, status: "connecting", error: null, stalled: false });
  }
  const stableInput = target.input;
  const stateRef = useRef<FeedWatchState | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  // The tab open's record of this subscription's first push, while it waits for one (options.trackTiming).
  const trackTiming = options?.trackTiming?.join(",") ?? "";
  const firstPushRef = useRef<PartHandle | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const applyTimer = useCallback(
    (actions: FeedWatchAction[], runStep: (event: FeedWatchInput) => void) => {
      for (const action of actions) {
        if (action.type === "clear-timer") {
          clearTimer();
        } else if (action.type === "set-timer") {
          clearTimer();
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            if (!unmountedRef.current) runStep({ type: "timer" });
          }, action.ms);
        }
      }
    },
    [clearTimer],
  );

  const dispatch = useCallback(
    (event: FeedWatchInput) => {
      if (unmountedRef.current) return;
      const now = Date.now();
      const prev = stateRef.current ?? initialFeedWatch(now, { notifyOnly: target.notifyOnly }).state;
      const step = feedWatch(prev, event, now);
      stateRef.current = step.state;
      applyTimer(step.actions, dispatch);
      // A failure or a stall before the first push ends the record with that word.
      if (firstPushRef.current && !step.state.hasEvent) {
        if (step.state.status === "error") { firstPushRef.current.end("error"); firstPushRef.current = null; }
        else if (step.state.stalled) { firstPushRef.current.end("stalled"); firstPushRef.current = null; }
      }
      if (
        prev.attempt !== step.state.attempt ||
        prev.status !== step.state.status ||
        prev.error !== step.state.error ||
        prev.stalled !== step.state.stalled
      ) {
        setView(toView(step.state));
      }
    },
    [applyTimer, target.notifyOnly],
  );

  // Arm the initial stall timer on mount and reset when contract or caller input changes.
  useEffect(() => {
    unmountedRef.current = false;
    const reset = initialFeedWatch(Date.now(), { notifyOnly: target.notifyOnly });
    stateRef.current = reset.state;
    applyTimer(reset.actions, dispatch);
    firstPushRef.current = trackTiming ? tabTimings.startSub(target.contract.name, trackTiming.split(",")) : null;
    if (target.cachedAtStart) {
      firstPushRef.current?.end("cached");
      firstPushRef.current = null;
    }
    return () => {
      clearTimer();
      firstPushRef.current = null;
    };
  }, [target.contract, target.notifyOnly, target.cachedAtStart, stableInput, trackTiming, applyTimer, clearTimer, dispatch]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearTimer();
    };
  }, [clearTimer]);

  const wireInput = useMemo(() => {
    if (typeof stableInput === "object" && stableInput !== null) {
      return { ...(stableInput as Record<string, unknown>), attempt: view.attempt } as WireInput<ZodInput<InputSchema>>;
    }
    return stableInput;
  }, [stableInput, view.attempt]);

  const handleEvent = useCallback(
    (raw: ZodOutput<EventSchema>) => {
      if (isHeartbeat(raw)) {
        dispatch({ type: "heartbeat" });
        return;
      }
      dispatch({ type: "event" });
      firstPushRef.current?.end("ok");
      firstPushRef.current = null;
      const result = onEventRef.current(raw as Exclude<ZodOutput<EventSchema>, HeartbeatEvent>);
      if (result === "resubscribe") dispatch({ type: "resync" });
      else if (result === "delta") dispatch({ type: "applied" });
    },
    [dispatch, onEventRef],
  );

  const subState = useSubscription(contract, wireInput as never, handleEvent);
  const seenSubKeyRef = useRef({ contract, wireInput });
  const lastSubStateRef = useRef<PluginSubscriptionState | null>(null);

  useEffect(() => {
    // On the commit where contract or wireInput changes, subState still belongs to the previous handle until
    // useSubscription's effect updates it; clearing lastSubStateRef ensures a batched CLOSED/LIVE singleton is seen.
    if (seenSubKeyRef.current.contract !== contract || seenSubKeyRef.current.wireInput !== wireInput) {
      seenSubKeyRef.current = { contract, wireInput };
      lastSubStateRef.current = null;
      return;
    }
    if (subState === lastSubStateRef.current) return;
    lastSubStateRef.current = subState;
    if (subState.status === "live") {
      dispatch({ type: "opened" });
    } else if (subState.status === "closed") {
      dispatch({ type: "closed" });
    } else if (subState.status === "error") {
      dispatch({ type: "error", error: subState.error });
    }
  }, [subState, contract, wireInput, dispatch]);

  // Resubscribe at once when a configured host transitions back to online.
  const hosts = useHosts();
  const prevHostsRef = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    const prev = prevHostsRef.current;
    const next = new Map<string, string>();
    let cameOnline = false;
    for (const h of hosts) {
      next.set(h.serverId, h.status);
      if (prev !== null) {
        const was = prev.get(h.serverId);
        if (was !== undefined && was !== "online" && h.status === "online") {
          cameOnline = true;
        }
      }
    }
    prevHostsRef.current = next;
    if (cameOnline) dispatch({ type: "host-online" });
  }, [hosts, dispatch]);

  const retry = useCallback(() => {
    dispatch({ type: "retry" });
  }, [dispatch]);

  return {
    status: view.status,
    error: view.error,
    stalled: view.stalled,
    retry,
  };
}
