export { GUIDANCE_FRAME, guidanceLines } from "../../../shared/guidance-rule.mjs";
export const GUIDANCE_CHANGED_LINE: string;
export const GUIDANCE_REMOVED_LINE: string;
export function guidanceHash(config: { guidance?: unknown } | null | undefined): string | null;
export function guidanceDeltaLines(recorded: string | null | undefined, config: { guidance?: unknown } | null | undefined): string[];
