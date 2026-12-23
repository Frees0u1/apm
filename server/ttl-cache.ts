// A cache whose entries are promises: one load per key at a time (a second caller waits for it), and a failed load is
// dropped at once so the next request tries again. Every insert removes the entries that have expired, and a size cap
// removes the oldest entry, so no cache grows without limit.
type Entry<T> = { at: number; life: number; value: Promise<T>; done: boolean; result?: { v: T } };
type TtlCacheOptions<T> = {
  // How long a finished entry lives, in ms: one number, or a function of the value it settled with.
  ttl: number | ((value: T) => number);
  // The most entries kept; an insert over it removes the oldest.
  max: number;
  now?: () => number;
  // Called when a load settles and its entry is still the current one: not after a clear or delete, not after a newer load.
  onValue?: (key: string, value: T) => void;
};

export function ttlCache<T>({ ttl, max, now = () => Date.now(), onValue }: TtlCacheOptions<T>) {
  const map = new Map<string, Entry<T>>();
  const lifeOf = (v: T) => (typeof ttl === "function" ? ttl(v) : ttl);
  const fresh = (e: Entry<T>) => e.done && now() - e.at < e.life;
  // Only finished, expired entries go: a load under way keeps its place.
  const sweep = () => { for (const [k, e] of map) if (e.done && !fresh(e)) map.delete(k); };
  const insert = (key: string, entry: Entry<T>) => {
    sweep();
    // A key set again moves to the end, so the oldest entry is the first one.
    map.delete(key);
    map.set(key, entry);
    // The oldest finished entry goes first: a load under way is dropped only when every entry is one.
    while (map.size > max) {
      const victim = [...map].find(([, e]) => e.done)?.[0] ?? (map.keys().next().value as string);
      map.delete(victim);
    }
  };
  const get = (key: string, refresh: boolean, load: () => Promise<T>): Promise<T> => {
    const hit = map.get(key);
    // A refresh skips a finished load, but joins one still running rather than starting a second.
    if (hit && (!hit.done || (!refresh && fresh(hit)))) return hit.value;
    const entry: Entry<T> = { at: now(), life: 0, value: load(), done: false };
    insert(key, entry);
    // The age counts from when the load finished, so a slow load is not already stale when it lands.
    entry.value.then((v) => {
      entry.done = true; entry.at = now(); entry.life = lifeOf(v); entry.result = { v };
      if (map.get(key) === entry) onValue?.(key, v);
    }, () => { if (map.get(key) === entry) map.delete(key); });
    return entry.value;
  };
  // fresh: a finished load inside its TTL; running: a load under way; idle: none, or one that has expired.
  const state = (key: string): "fresh" | "running" | "idle" => {
    const hit = map.get(key);
    if (!hit) return "idle";
    if (!hit.done) return "running";
    return fresh(hit) ? "fresh" : "idle";
  };
  // The value of a fresh finished entry, without waiting; undefined when there is none.
  const peek = (key: string): T | undefined => {
    const hit = map.get(key);
    return hit && fresh(hit) ? hit.result!.v : undefined;
  };
  const set = (key: string, value: T) => {
    insert(key, { at: now(), life: lifeOf(value), value: Promise.resolve(value), done: true, result: { v: value } });
  };
  return Object.assign(get, {
    state, peek, set,
    delete: (key: string) => map.delete(key),
    clear: () => map.clear(),
    size: () => map.size,
  });
}
