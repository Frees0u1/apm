// Types for markers.mjs, so the board's TypeScript can import it.
export const PHASES: string[];
export function leadingMarkers(body?: string): string[];
export function hasMarker(body: string | undefined, name: string): boolean;
export function reportBlockOf(body?: string): Record<string, unknown> | null;
export function phaseOf(body?: string): string | null;
export function planBlockOf(body?: string): Record<string, unknown> | null;
