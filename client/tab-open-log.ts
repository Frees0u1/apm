// Sends each finished tab open to the board server's log (server/tab-opens.ts). The send never waits, sets no state and
// swallows every error, so a failed send changes nothing in the board. Free of React so Node tests can drive it.
import { ignore } from "../shared/ignore.mjs";
import type { TabOpenRecord } from "./tab-timings.ts";

type Listening = { onFinished(listener: (r: TabOpenRecord) => void): () => void };

// The record the server stores: the measured fields only. The server checks them again against its allowlist.
export function tabOpenPayload(r: TabOpenRecord) {
  const { tab, mode, repo, cold, first, totalMs, lastDataMs, renderMs, rpcs, subs } = r;
  return { tab, mode, repo, cold, first, totalMs, lastDataMs, renderMs, rpcs, subs };
}

// Returns the stop function.
export function logTabOpens(timings: Listening, send: (input: { repo: string; record: ReturnType<typeof tabOpenPayload> }) => Promise<unknown>): () => void {
  return timings.onFinished((r) => {
    try {
      send({ repo: r.repo, record: tabOpenPayload(r) }).catch((e) => ignore("a failed send of a tab open changes nothing", e));
    } catch (e) {
      ignore("a failed send of a tab open changes nothing", e);
    }
  });
}
