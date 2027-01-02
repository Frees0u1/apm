/** The label names of an issue or PR: `[]` for a null item or no labels; string and `{ name }` entries; entries with no name are dropped. */
/** The same list with the names as GitHub holds them (an old state name is kept), for a writer that removes labels. */
export function rawLabelNames(item: { labels?: unknown } | null | undefined): string[];
export function labelNames(item: { labels?: unknown } | null | undefined): string[];
export function compareQueue<T extends { number: number; labels?: unknown }>(catalog: { name: string; group: string }[]): (a: T, b: T) => number;
