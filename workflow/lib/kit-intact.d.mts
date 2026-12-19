export { INSTALL_IN_PROGRESS_EXIT, INSTALL_IN_PROGRESS_MARKER } from "../../shared/install-marker.mjs";
export interface KitIdentity { root: string; ino: number | bigint | null; retired: string[] }
type Stat = (p: string) => { ino: number | bigint };
type Readdir = (p: string) => string[];
export function retiredSiblings(root: string, readdir?: Readdir): string[];
export function recordKitIdentity(opts?: { root?: string; stat?: Stat; readdir?: Readdir }): KitIdentity;
export function kitProblem(start: KitIdentity, opts?: { stat?: Stat; readdir?: Readdir }): string | null;
export function assertKitIntact(opts?: { start?: KitIdentity; stat?: Stat; readdir?: Readdir; exit?: (code: number) => unknown; err?: (m: string) => void }): boolean;
export function exitOnLoadFailure(e: unknown, opts?: { exit?: (code: number) => never; err?: (m: string) => void }): never;
