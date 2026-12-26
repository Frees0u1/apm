// The React side of the tab open timings (client/tab-timings.ts): time a read, and mark the first drawn content of a tab.
import { useEffect } from "react";
import { tabTimings } from "./tab-timings.ts";

// Runs a read of the board and records its round trip on the tab open that is running, when the open is one of `views`, the views
// that wait for this read. A read that starts after the open drew (a background poll), or that the shell starts for every view,
// records nothing. `cached` is a read that refreshes kept data (client/kept-read.ts): the open records it as cached, not timed.
export async function timeRpc<T>(contract: { name: string }, run: () => Promise<T>, views: readonly string[], cached = false): Promise<T> {
  const handle = tabTimings.startRpc(contract.name, views, cached);
  try {
    const value = await run();
    handle.end("ok");
    return value;
  } catch (error) {
    // A read that throws before it returns a promise ends the record too.
    handle.end("error");
    throw error;
  }
}

// Marks the tab open ready when `ready` turns true, and drawn after the next paint (a frame, then a timer that runs after it).
// It sets no state, so it adds no render. `label` names the open when the tab has more than one body; `cached` names a
// subscription that already held data when the tab opened.
export function useTabFirstContent(ready: boolean, opts?: { label?: string; cached?: string; cachedKind?: "rpc" | "sub" }): void {
  const label = opts?.label;
  const cached = opts?.cached;
  const cachedKind = opts?.cachedKind;
  useEffect(() => {
    if (!ready) return;
    const id = tabTimings.currentId();
    if (id === null) return;
    if (cached) tabTimings.markCached(id, cached, cachedKind);
    tabTimings.markReady(id, label);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const afterFrame = () => { timer = setTimeout(() => tabTimings.markDrawn(id), 0); };
    const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(afterFrame) : undefined;
    if (frame === undefined) afterFrame();
    return () => {
      if (frame !== undefined && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [ready, label, cached, cachedKind]);
}
