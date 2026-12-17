export const OLD_STATE: string;
export const NEW_STATE: string;
export function staleStateErrors(config?: { labels?: unknown; unblockTo?: unknown }): string[];
export function renameInText(text: string): { text: string; count: number };
export function renameInValue<T>(value: T): { value: T; count: number };
