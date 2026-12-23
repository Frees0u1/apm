// What a failed turn left behind, so the maintainer can tell a provider failure (a quota wall it did not name, a crash,
// an empty session) from a task failure before deciding: how long after its message the turn ended, the start of its
// last message, and the backend's error. Recorded on the run (delivery.evidence, the last 3 turns) whenever a turn ends
// without a report, and quoted in the stall's reason.
import { firstLine } from "../../../shared/helpers.mjs";
import { formatDenials } from "../denial-shape.mjs";

const MAX_TEXT = 300;
const KEEP = 3;

export function turnEvidence(r, turn, now) {
  const from = Date.parse(r.delivery?.askedAt ?? r.delivery?.dispatchedAt ?? r.times?.started ?? "");
  const to = Date.parse(r.delivery?.idleObservedAt ?? r.times?.ended ?? "") || now;
  const text = turn?.text ? String(turn.text).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT) : null;
  return {
    at: new Date(now).toISOString(),
    seconds: Number.isFinite(from) ? Math.max(0, Math.round((to - from) / 1000)) : null,
    text: text || null,
    error: r.delivery?.backendError ? firstLine(r.delivery.backendError).slice(0, MAX_TEXT) : null,
  };
}

// The run's evidence with one more turn added (the last KEEP).
export const withEvidence = (r, turn, now) => [...(r.delivery?.evidence ?? []), turnEvidence(r, turn, now)].slice(-KEEP);

export function denialsClause(r) {
  const formatted = formatDenials(r?.denials);
  return formatted ? `; broker denied ${formatted}` : "";
}

// One clause for a stall's reason: "; its turns ended 2 s, 1 s after their message; last message: “…”; backend error: …".
// Empty when the run left nothing.
export function evidenceText(r) {
  const ev = r?.delivery?.evidence ?? [];
  const denied = denialsClause(r);
  if (!ev.length) {
    const from = Date.parse(r?.times?.started ?? "");
    const to = Date.parse(r?.times?.ended ?? r?.times?.updated ?? "");
    const ran = Number.isFinite(from) && Number.isFinite(to) ? `; it ran ${Math.max(0, Math.round((to - from) / 1000))} s` : "";
    return `${ran}${denied}`;
  }
  const secs = ev.map((e) => e.seconds).filter((x) => x != null);
  const last = ev.at(-1);
  const text = [...ev].reverse().find((e) => e.text)?.text ?? null;
  const error = [...ev].reverse().find((e) => e.error)?.error ?? null;
  return [
    secs.length ? `; ${secs.length > 1 ? "its turns" : "its turn"} ended ${secs.map((x) => `${x} s`).join(", ")} after ${secs.length > 1 ? "their message" : "its message"}` : "",
    text ? `; last message: “${text}”` : last ? "; no last message" : "",
    error ? `; backend error: ${error}` : "",
    denied,
  ].join("");
}
