// The server time of each board RPC (docs/board.md "Tab opens"). Every request handler that index.server.ts registers is timed
// here: the ring keeps the last calls as { name, startedAt, endedAt } in server time. When a tab open record arrives, the log
// writer (server/tab-opens.ts) matches each RPC part of the record to one call of the ring. The match needs no clock that the
// client and the server share. A part with no match, or with more than one possible call, has no server time (`null`).
// The clock is injected, so tests run with a fake one. The real clock is monotonic (performance.now), so a step of the wall
// clock (NTP, sleep and wake) never gives a negative or a huge server time. The ring is also the clock of `match`: the
// arrival time of a record is read from it, not from the caller.

const RING_SIZE = 500;
// How far before the client-estimated end of a part (the arrival of the record minus the client lag) a call may end, in ms.
// It bounds the transport time of the answer and of the record. It does not bound how late the client sends the record:
// the client lag is subtracted first, so a record that the client sends 30 s after an answer still matches.
// The window covers a slow For you open: a 13,469 ms open spends most of its round trip outside the
// server, so the answer transport and the record transport can reach that size. 30 s keeps the guard (a call older than
// the window still gives null, and two calls that both fit still give null) while it records the server time of a slow open.
const MAX_LAG_MS = 30_000;
// How far before the client sent its request a call may start, in ms. A call cannot start before the client sent the
// request it answers, so the start must fall after the client-estimated start of the part (the estimated end minus the
// round trip), within this slack for the transport of the record. It bounds the window by the round trip of the part:
// a fast open gets a narrow window, so an older short call of another board does not fit it, while a slow open keeps
// a wide one. Two calls that both start after the send still give null.
const START_LAG_MS = 5_000;

// The part time is rounded to whole ms and the clocks of the client and the server differ in resolution, so a call can read
// 1 or 2 ms longer than its round trip, and its end can fall 1 or 2 ms past the estimated end of the part.
const ROUND_MS = 2;

type RpcCall = { name: string; startedAt: number; endedAt: number };
type RpcPart = { name: string; ms: number | null; status: string };

export function createRpcTimings(deps: { now(): number; size?: number } = { now: () => performance.now() }) {
  const size = deps.size ?? RING_SIZE;
  const calls: RpcCall[] = [];
  const add = (name: string, startedAt: number) => {
    calls.push({ name, startedAt, endedAt: deps.now() });
    if (calls.length > size) calls.shift();
  };

  return {
    // Runs `fn` and records the call when it settles (a value, a rejection or a synchronous throw). The result is the result of `fn`.
    time<A extends unknown[], R>(name: string, fn: (...args: A) => R): (...args: A) => R {
      return (...args: A): R => {
        const startedAt = deps.now();
        let out: R;
        try {
          out = fn(...args);
        } catch (e) {
          add(name, startedAt);
          throw e;
        }
        if (out && typeof (out as { then?: unknown }).then === "function") {
          // Two branches on the same promise: the caller still gets `out` itself, and a rejection stays the caller's to handle.
          (out as unknown as Promise<unknown>).then(() => add(name, startedAt), () => add(name, startedAt));
        } else {
          add(name, startedAt);
        }
        return out;
      };
    },
    // The server time of each RPC part, for a record that arrives now. `lags[i]` is the time from the end of part i to the send
    // of the record, as the client measured it (`undefined` for a part that did not end). Only an `ok` part can match: an `error`
    // part may have failed before or outside its handler (refused input, a dropped connection, a client timeout), and then its
    // own call is not in the ring, so a call of another client would be the only fit. A part gets a number only when exactly
    // one call that no earlier part took fits it: same name, ended at the client-estimated end of the part (within ROUND_MS)
    // and not more than MAX_LAG_MS before it, started after the client sent its request (not more than START_LAG_MS
    // before the estimated end minus the round trip), and no longer than the round trip (plus ROUND_MS).
    match(parts: readonly RpcPart[], lags: readonly (number | undefined)[]): (number | null)[] {
      const receivedAt = deps.now();
      const taken = new Set<RpcCall>();
      return parts.map((p, i) => {
        const lag = lags[i];
        if (lag === undefined || p.ms === null || p.status !== "ok") return null;
        const latest = receivedAt - lag;
        const fits = calls.filter((c) => !taken.has(c) && c.name === p.name && c.endedAt <= latest + ROUND_MS && c.endedAt >= latest - MAX_LAG_MS && c.startedAt >= latest - p.ms! - START_LAG_MS && c.endedAt - c.startedAt <= p.ms! + ROUND_MS);
        if (fits.length !== 1) return null;
        taken.add(fits[0]);
        return fits[0].endedAt - fits[0].startedAt;
      });
    },
    size: () => calls.length,
  };
}

export type RpcTimings = ReturnType<typeof createRpcTimings>;

// The timer of the board server: index.server.ts times the handlers into it, and the tab open log reads it.
export const rpcTimings = createRpcTimings();
