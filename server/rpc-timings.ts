// The server time of each board RPC (docs/board.md "Tab opens"). Every request handler that index.server.ts registers is timed
// here: the ring keeps the last calls as { name, startedAt, endedAt } in server time. When a tab open record arrives, the log
// writer (server/tab-opens.ts) matches each RPC part of the record to one call of the ring. The match needs no clock that the
// client and the server share. A part with no match, or with more than one possible call, has no server time (`null`).
// The clock is injected, so tests run with a fake one.

const RING_SIZE = 500;
// The longest time between the end of a part and the arrival of its record that still gives a match, in ms.
const MAX_LAG_MS = 10_000;

// The server clock counts whole ms and the part time is rounded, so a call can read 1 or 2 ms longer than its round trip.
const ROUND_MS = 2;

type RpcCall = { name: string; startedAt: number; endedAt: number };
type RpcPart = { name: string; ms: number | null; status: string };

export function createRpcTimings(deps: { now(): number; size?: number } = { now: () => Date.now() }) {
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
    // The server time of each RPC part. `lags[i]` is the time from the end of part i to the send of the record, as the client
    // measured it (`undefined` for a part that did not end). A part gets a number only when exactly one call that no earlier
    // part took fits it: same name, ended before the part ended on the client, within MAX_LAG_MS, and no longer than the round trip.
    match(parts: readonly RpcPart[], lags: readonly (number | undefined)[], receivedAt: number): (number | null)[] {
      const taken = new Set<RpcCall>();
      return parts.map((p, i) => {
        const lag = lags[i];
        if (lag === undefined || p.ms === null || (p.status !== "ok" && p.status !== "error")) return null;
        const latest = receivedAt - lag;
        const fits = calls.filter((c) => !taken.has(c) && c.name === p.name && c.endedAt <= latest && c.endedAt >= latest - MAX_LAG_MS && c.endedAt - c.startedAt <= p.ms! + ROUND_MS);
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
