export const LEGACY_STATES: Record<string, string>;
export const MIGRATE_HINT: string;
/** The current name of a state: an old name gives its new name, any other value is returned as it is. */
export function canonicalState<T>(name: T): T | string;
export function isLegacyState(name: unknown): boolean;
export function legacyNamesOf(name: string): string[];
/** A label list with an old state name read as the new one; no duplicates; the entry shape is kept. */
export function canonicalLabels<T>(labels: T): T;
export function canonicalConfigStates(config?: { labels?: unknown; unblockTo?: unknown }): { labels: unknown; unblockTo: unknown; warnings: string[] };
