// Bounded short-TTL cache for paginated board reads (`runsPage`, `attentionPage`).
// Keys start with `<repo>\n` so `clearRepo` invalidates every cached page of a repository (case-insensitive).
import { firstLine as textFirstLine } from "../shared/helpers.mjs";

type Entry<T> = { at: number; value: Promise<T>; done: boolean };

export function createPageCache({ ttlMs, max = 64, now, checkRepo }: { ttlMs: number; max?: number; now: () => number; checkRepo: (repo: string) => Promise<unknown> }) {
  const entries = new Map<string, Entry<unknown>>();

  async function get<T>(repo: string, subkey: string, load: () => Promise<T>): Promise<T> {
    await checkRepo(repo);
    const key = `${repo}\n${subkey}`;
    const hit = entries.get(key) as Entry<T> | undefined;
    if (hit && (!hit.done || now() - hit.at < ttlMs)) return hit.value;
    const t = now();
    for (const [k, e] of entries) if (e.done && t - e.at >= ttlMs) entries.delete(k);
    const entry: Entry<T> = { at: t, done: false, value: load() };
    entries.delete(key);
    entries.set(key, entry);
    while (entries.size > max) {
      const victim = [...entries].find(([, e]) => e.done)?.[0] ?? (entries.keys().next().value as string);
      entries.delete(victim);
    }
    void entry.value.then(
      () => {
        entry.done = true;
        entry.at = now();
      },
      () => {
        if (entries.get(key) === entry) entries.delete(key);
      },
    );
    return entry.value;
  }

  function clearRepo(repo: string): void {
    const want = repo.toLowerCase();
    for (const k of [...entries.keys()]) {
      if (textFirstLine(k).toLowerCase() === want) entries.delete(k);
    }
  }

  return { get, clearRepo, size: () => entries.size };
}
