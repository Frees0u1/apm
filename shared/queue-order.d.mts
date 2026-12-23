/** The label names of an issue or PR: `[]` for a null item or no labels; string and `{ name }` entries; entries with no name are dropped. */
export function labelNames(item: { labels?: unknown } | null | undefined): string[];
export function compareQueue<T extends { number: number; labels?: unknown }>(catalog: { name: string; group: string }[]): (a: T, b: T) => number;
