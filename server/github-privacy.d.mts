export type PrivacyOptions = { home?: string; hostname?: string; user?: string; uid?: number };
export const LOCAL_CONFIG_PATTERN: string;
export function machineUser(): { user: string; uid: number };
export function machineTempPath(who: { user?: string; uid?: number }, flags?: string): RegExp | null;
export function privateContent(text: unknown, options?: PrivacyOptions): string[];
export function assertPublicText(text: string, options?: PrivacyOptions): void;
