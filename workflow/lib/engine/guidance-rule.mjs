// The engine side of the repository guidance rule. The frame and the formatter live in shared/guidance-rule.mjs, which
// the board imports too. The launcher (every role's prompt) and the supervisor (first prompt and briefs) put the lines
// in; a reused session gets them again only after the text changed (guidanceDeltaLines).
import { GUIDANCE_FRAME, guidanceLines } from "../../../shared/guidance-rule.mjs";
import { hashText } from "../handover-experiment.mjs";

export { GUIDANCE_FRAME, guidanceLines };

export const GUIDANCE_CHANGED_LINE = "The repository guidance changed since your last turn.";
export const GUIDANCE_REMOVED_LINE = "The repository guidance was removed since your last turn. Do not apply the earlier guidance any more.";

const textOf = (config) => (typeof config?.guidance === "string" ? config.guidance.trim() : "");

// The hash of the guidance a prompt carries, or null when there is none. Null is never recorded.
export function guidanceHash(config) {
  const text = textOf(config);
  return text ? hashText(text) : null;
}

// The guidance lines for a session that already got a prompt. recorded: the hash it last received (null: no record).
// Same hash: nothing. Changed: one line and the framed text. Removed: one line. No record: the text, or nothing.
export function guidanceDeltaLines(recorded, config) {
  const current = guidanceHash(config);
  if (current === (recorded ?? null)) return [];
  if (!current) return [GUIDANCE_REMOVED_LINE];
  return [...(recorded ? [GUIDANCE_CHANGED_LINE] : []), ...guidanceLines(config)];
}
