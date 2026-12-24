// The handlers of the two board subscriptions that index.server.ts serves from its own state: `apm.requests` (the
// Requests list) and `apm.board.changes` (webhook bursts). Each one also sends a heartbeat every HEARTBEAT_MS (docs/board.md
// "Subscription heartbeat"). The timers are injected so test/board-heartbeat.test.ts drives the same code with fakes.
import type { RequestRow } from "../shared/contracts.ts";
import type { HeartbeatEvent } from "../shared/heartbeat.ts";
import { ignore } from "../shared/ignore.mjs";
import { heartbeat, type ApmDeps } from "./apm.ts";

export type BoardChange = { version: number; live: boolean; repo: string | null; events: string[] };
type Timers = { setTimer: ApmDeps["setTimer"]; clearTimer: ApmDeps["clearTimer"] };
type Ctx<E> = { push(event: E | HeartbeatEvent): Promise<void>; signal: AbortSignal };

// `apm.requests`: each event is the whole list. `subscribe` pushes the list now and after each change, until the abort.
export function requestsFeedHandler<Api>(subscribe: (api: Api, push: (rows: RequestRow[]) => void, signal: AbortSignal) => void, timers: Timers) {
  return (_input: unknown, { push, signal, paseo }: Ctx<{ requests: RequestRow[] }> & { paseo: Api }): void => {
    if (signal.aborted) return;
    subscribe(paseo, (requests) => void push({ requests }).catch((e) => ignore("the subscriber is gone; the next push or the abort ends it", e)), signal);
    heartbeat(push, signal, timers.setTimer, timers.clearTimer);
  };
}

// `apm.board.changes`: the current state on subscribing, then one event per burst that a watcher hears.
export function boardChangesHandler(watchers: Set<(event: BoardChange) => void>, current: () => BoardChange, timers: Timers) {
  return (_input: unknown, { push, signal }: Ctx<BoardChange>): void => {
    if (signal.aborted) return;
    const send = (event: BoardChange) => void push(event).catch((e) => ignore("the subscriber is gone; the next push or the abort ends it", e));
    watchers.add(send);
    signal.addEventListener("abort", () => watchers.delete(send), { once: true });
    send(current());
    heartbeat(push, signal, timers.setTimer, timers.clearTimer);
  };
}
