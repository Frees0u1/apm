// What the intake does when a request's session ends: release it (workspace, project, files) and remember what could
// not be removed until a later try works; plus the periodic sweep of what no request claims. The removal itself is
// server/request-cleanup.ts, injected through IntakeDeps.
import type { PaseoApi } from "@getpaseo/client";
import type { IntakeDeps } from "./intake.ts";

const SWEEP_EVERY_MS = 5 * 60_000;

export function createReleases(deps: Pick<IntakeDeps, "release" | "sweep" | "now">, log: (m: string) => void, show: (id: string, text: string | null) => void) {
  // What the cleanup of an ended session left, per request, until a later release removes it.
  const leftovers = new Map<string, string>();
  // Requests released in this process: the age-out of an old agent does not release it again on every reconcile.
  const released = new Set<string>();
  let lastSweep = 0;

  function markLeft(id: string, left: string[]) {
    if (left.length) {
      leftovers.set(id, left.join("; "));
      log(`${id}: left ${left.join("; ")}`);
    } else {
      leftovers.delete(id);
    }
    show(id, leftovers.get(id) ?? null);
  }

  return {
    leftOf: (id: string) => leftovers.get(id) ?? null,
    // True once this process released the request with nothing left.
    done: (id: string) => released.has(id),

    // The session of a request has ended (and no agent of it will start again): remove its workspace, project and files.
    async release(id: string) {
      if (!deps.release) return;
      let left: string[];
      try {
        left = await deps.release(id);
      } catch (e) {
        left = [`cleanup failed: ${(e as Error).message.split("\n")[0]}`];
      }
      markLeft(id, left);
      if (left.length) released.delete(id);
      else released.add(id);
    },

    // Releases what no request claims: leftovers of sessions that ended before a restart or a failed cleanup. An agent
    // still running anywhere under the requests directory keeps its request, whichever repository it belongs to.
    async sweep(api: Pick<PaseoApi, "agents">, keep: (id: string) => boolean) {
      if (!deps.sweep || deps.now() - lastSweep < SWEEP_EVERY_MS) return;
      try {
        const busy: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 50; page++) {
          const res = await api.agents.list({ includeBackground: true, filter: { includeBackground: true, includeArchived: false }, page: { limit: 100, ...(cursor ? { cursor } : {}) } });
          busy.push(...res.entries.filter((e) => !e.agent.archivedAt).map((e) => e.agent.cwd));
          if (!res.pageInfo.hasMore || !res.pageInfo.nextCursor) break;
          cursor = res.pageInfo.nextCursor;
        }
        const left = await deps.sweep(keep, busy);
        lastSweep = deps.now();
        for (const [id, why] of left) markLeft(id, why);
      } catch (e) {
        log(`sweep: ${(e as Error).message}`);
      }
    },
  };
}
