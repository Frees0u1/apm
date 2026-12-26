// Kept reads (docs/board.md "Kept data"): a react-query read that starts from the last good answer of the kept store
// (client/kept-data.ts) and replaces it with the fresh answer. The kept answer is `initialData` with its save time as
// `initialDataUpdatedAt`, so the query is old by the time it was saved. A query that holds kept data is read again at once,
// even within its stale time. Free of React, so Node tests drive it with a query client.
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { ZodType } from "zod";
import { KEPT_CONTRACTS, keptGet, keptPut } from "./kept-data.ts";
import { timeRpc } from "./useTabTiming.ts";

// For each query key, the save time of the kept entry that seeded the query. The data of a query is kept data while its
// `dataUpdatedAt` is that time: a fresh answer sets a new time, also when it equals the old rows (structural sharing then
// returns the same object, so the data itself cannot tell).
const seeds = new Map<string, number>();

// The store names an entry by the export name of the contract (client/kept-data.ts KEPT_CONTRACTS); the callers pass the name of
// the RPC (`apm.whoami`), which the contract object carries.
export function keptKey(rpcName: string): string {
  const hit = Object.entries(KEPT_CONTRACTS).find(([, contract]) => contract.name === rpcName);
  if (!hit) throw new Error(`${rpcName} is not a kept contract`);
  return hit[0];
}
const idOf = (key: QueryKey) => JSON.stringify(key);

export function isKeptAt(key: QueryKey, dataUpdatedAt: number): boolean {
  return dataUpdatedAt > 0 && seeds.get(idOf(key)) === dataUpdatedAt;
}

// The save time of the kept data a query shows now, or null when it shows a fresh answer or none.
export function keptSince(key: QueryKey, q: { data: unknown; dataUpdatedAt: number }): number | null {
  return q.data !== undefined && isKeptAt(key, q.dataUpdatedAt) ? q.dataUpdatedAt : null;
}

// The same for the query in the cache, read at the moment of a write (an action must not trust a render that is old).
export function keptNow(qc: QueryClient, key: QueryKey): boolean {
  const state = qc.getQueryState(key);
  return !state || state.data === undefined || isKeptAt(key, state.dataUpdatedAt);
}

// `schema` is the contract's output unless the stored value has another shape (Stats keeps its window beside the figures); then
// `pick` takes the query data out of it, or null when it does not fit the query (another Stats window).
type Seed<S, T> = { key: QueryKey; repo: string; name: string; schema: ZodType<S>; staleMs: number; pick?(stored: S): T | null };

// The options a kept read adds to its `useQuery`. A repository that is not chosen yet has no kept data.
export function keptOptions<S, T = S>(a: Seed<S, T>) {
  let hit: { value: T; savedAt: number } | null = null;
  return {
    initialData: (): T | undefined => {
      const kept = a.repo ? keptGet(a.repo, keptKey(a.name), a.schema) : null;
      let value: T | null = null;
      if (kept) value = a.pick ? a.pick(kept.value) : (kept.value as unknown as T);
      hit = kept && value !== null ? { value, savedAt: kept.savedAt } : null;
      if (hit) seeds.set(idOf(a.key), hit.savedAt);
      else seeds.delete(idOf(a.key));
      return hit?.value;
    },
    initialDataUpdatedAt: (): number | undefined => hit?.savedAt,
    staleTime: (query: { queryKey: QueryKey; state: { dataUpdatedAt: number } }): number => (isKeptAt(query.queryKey, query.state.dataUpdatedAt) ? 0 : a.staleMs),
  };
}

// True when the query function now running reads for a query that holds kept data (its Tab opens part is then `cached`).
function readsKept(ctx: { queryKey: QueryKey; client?: QueryClient }): boolean {
  const state = ctx.client?.getQueryState(ctx.queryKey);
  return !!state && state.data !== undefined && isKeptAt(ctx.queryKey, state.dataUpdatedAt);
}

// A list answer with no repository error inside it: the only list answer that is kept.
export const noErrors = <T extends { errors: readonly unknown[] }>(r: T) => r.errors.length === 0;

// The text of the first repository error of a list answer, or null when it has none. A list read passes it as `failure`.
export const listFailure = <T extends { errors: readonly { message: string }[] }>(r: T): string | null => r.errors[0]?.message ?? null;

// The query function of a kept read: it times the read (as cached while it refreshes kept data) and stores a good answer.
// `good` tells a good answer from one that carries an error inside a successful call (a list with a repository error is not
// stored, and the older entry stays the last good one). `failure` gives the text of such an error: while the query holds kept
// data, the read then throws it, so the kept rows and the mark stay and the view shows the error with Retry (an answer with an
// error would replace the kept data and clear the kept state). `store` is the stored form of the answer when it is not the
// answer itself. `views` are the views that wait for the read (client/tab-timings.ts).
type Kept<T> = { repo: string; contract: { name: string }; views: readonly string[]; good?(value: T): boolean; failure?(value: T): string | null; store?(value: T): unknown };
export async function readKept<T>(ctx: { queryKey: QueryKey; client?: QueryClient }, how: Kept<T>, run: () => Promise<T>): Promise<T> {
  const { repo, contract, views, good = () => true, failure, store = (v: T) => v } = how;
  const kept = readsKept(ctx);
  const value = await timeRpc(contract, run, views, kept);
  if (repo && good(value)) keptPut(repo, keptKey(contract.name), store(value));
  const failed = kept && !good(value) ? failure?.(value) : null;
  if (failed) throw new Error(failed);
  return value;
}
