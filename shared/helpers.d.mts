/** First non-blank line of an error (its `message`) or of any value, trimmed. */
export function firstLine(value: unknown): string;
/** The first `length` (default 7) characters of a commit SHA; `""` for a falsy SHA. */
export function shortSha(sha: unknown, length?: number): string;
/** Whether two names are the same text without case; `false` when either value is not a string. */
export function sameName(a: unknown, b: unknown): boolean;
/** The UTC calendar day (`YYYY-MM-DD`) of a time in milliseconds, a Date or an ISO string. */
export function utcDay(time: number | string | Date): string;
