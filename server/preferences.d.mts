type Env = Record<string, string | undefined>;
export function isLanguageTag(value: unknown): value is string;
export function parsePreferences(text: string): { language: string | null; data: Record<string, unknown> | null; error: string | null };
export function readPreferences(env?: Env): { language: string | null; file: string; error: string | null; needsMigration?: boolean };
export function readTimeZone(env?: Env): { timeZone: string; hostTimeZone: string; timeZoneSource: "settings" | "host-zone" };
// `language` sets the language. `timeZone` sets report.timeZone, and null removes it. Give at least one.
export function writePreferences(env: Env | undefined, prefs: { language?: string; timeZone?: string | null }): { language?: string; file: string };
