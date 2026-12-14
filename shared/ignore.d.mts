/** Deliberately ignore `err`; `reason` (non-empty) says why. Logged to stderr when APM_DEBUG is set. */
export function ignore(reason: string, err?: unknown): void;
