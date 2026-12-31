/** The sentence every stand-alone skill carries word for word. */
export const GUIDANCE_SKILL_RULE: string;
/** The fixed frame around the repository guidance. */
export const GUIDANCE_FRAME: { open: string; close: string };
/** The framed lines of a config ({ guidance }), or [] when there is none to show. */
export function guidanceLines(config: { guidance?: unknown } | null | undefined): string[];
