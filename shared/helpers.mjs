// Three small helpers the code used to write inline. No Node import: client/ loads this file too.

/** First non-blank line of an error (its `message`, when that has text) or of any value (`String(value ?? "")`), trimmed. */
export function firstLine(value) {
  const text = typeof value?.message === "string" && value.message.trim() ? value.message : String(value ?? "");
  return text.trim().split("\n")[0].trim();
}

/** The first `length` characters of a commit SHA; `""` for a falsy SHA. A caller that wants a placeholder adds it: `shortSha(x) || "-"`. */
export function shortSha(sha, length = 7) {
  return sha ? String(sha).slice(0, length) : "";
}

/** Whether two names are the same text without case. Only strings match: `null` or `undefined` on either side is `false`. */
export function sameName(a, b) {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

/** The UTC calendar day (`YYYY-MM-DD`) of a time: milliseconds, a Date or an ISO string. Throws on an invalid time, as `toISOString` does. */
export function utcDay(time) {
  return new Date(time).toISOString().slice(0, 10);
}
