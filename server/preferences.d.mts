type Env = Record<string, string | undefined>;
export const LANGUAGE_TAG: RegExp;
export function isLanguageTag(value: unknown): value is string;
export function parsePreferences(text: string): { language: string | null; data: Record<string, unknown> | null; error: string | null };
export function readPreferences(env?: Env): { language: string | null; file: string; error: string | null };
export function writePreferences(env: Env | undefined, prefs: { language: string }): { language: string; file: string };
