// Sends each finished tab open to the board server's log (server/tab-opens.ts). The send never waits, sets no state and
// swallows every error, so a failed send changes nothing in the board. Free of React so Node tests can drive it.
import { ignore } from "../shared/ignore.mjs";
import type { TabOpenRecord } from "./tab-timings.ts";

type Listening = { onFinished(listener: (r: TabOpenRecord) => void): () => void };

// The record the server stores: the measured fields only. The server checks them again against its allowlist.
// Each RPC part that ended (`ok` or `error`) also carries `sinceEndMs`: the time from its answer to this send, on the client
// clock. The server uses it to find the handler call of the part and keeps only the server time (docs/board.md "Tab opens").
// A cached or pending part carries none. `now` is the client clock of the timings.
export function tabOpenPayload(r: TabOpenRecord, now: () => number = () => performance.now()) {
  const { tab, mode, repo, cold, first, totalMs, lastDataMs, renderMs, subs } = r;
  const at = now();
  const rpcs = r.rpcs.map((p, i) => {
    const endedAt = r.rpcEnds[i];
    const ended = (p.status === "ok" || p.status === "error") && endedAt !== null;
    return ended ? { ...p, sinceEndMs: Math.max(0, Math.round(at - endedAt)) } : p;
  });
  return { tab, mode, repo, cold, first, totalMs, lastDataMs, renderMs, rpcs, subs };
}

// Returns the stop function. `now` is the clock of the timings (the real one by default).
export function logTabOpens(timings: Listening, send: (input: { repo: string; record: ReturnType<typeof tabOpenPayload> }) => Promise<unknown>, now?: () => number): () => void {
  return timings.onFinished((r) => {
    try {
      send({ repo: r.repo, record: tabOpenPayload(r, now) }).catch((e) => ignore("a failed send of a tab open changes nothing", e));
    } catch (e) {
      ignore("a failed send of a tab open changes nothing", e);
    }
  });
}
