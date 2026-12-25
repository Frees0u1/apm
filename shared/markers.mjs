// Markers in an agent comment, shared by the CLI (workflow/lib/protocol.mjs, report.mjs) and the board
// (server/logic.ts) so the phase list cannot drift. Normative text: workflow/spec/states.md §2.

// Phase markers move the line after which maintainer input counts as new; the others only mark agent text.
export const PHASES = ["plan", "design-review", "awaiting-approval", "needs-user", "done", "rejected"];

const MARKER_LINE = /^[ \t]*<!-- ([\w-]+):([\w-]+) -->/;

// The `tool:word` names in a comment's leading run of marker lines: consecutive `<!-- tool:word -->` lines at the top,
// in any order. Leading blank lines are skipped; a blank line, other text, or text after a marker on its line ends the
// run. A marker further down (quoted, in a code block) is not in it.
export function leadingMarkers(body = "") {
  const found = [];
  for (const line of String(body).trimStart().split("\n")) {
    const m = MARKER_LINE.exec(line);
    if (!m) break;
    found.push(`${m[1]}:${m[2]}`);
    if (line.slice(m[0].length).trim()) break;
  }
  return found;
}

// The JSON of the last ```apm-report block in a comment, or null (none, or not an object). Parsing only; validating the
// report is workflow/lib/report.mjs's job. The board uses it to read a verifier report's role, status and head.
export function reportBlockOf(body = "") {
  const source = String(body).replace(/\r\n?/g, "\n");
  const last = [...source.matchAll(/```apm-report[ \t]*\n([\s\S]*?)\n?```/g)].at(-1);
  if (!last) return null;
  try {
    const r = JSON.parse(last[1]);
    return r && typeof r === "object" && !Array.isArray(r) ? r : null;
  } catch {
    return null;
  }
}

export const hasMarker = (body, name) => leadingMarkers(body).includes(`apm:${name}`);

// The phase a comment is in: the last `apm:` phase marker in its leading run, or null.
export const phaseOf = (body = "") =>
  leadingMarkers(body).map((m) => (m.startsWith("apm:") ? m.slice(4) : "")).filter((w) => PHASES.includes(w)).at(-1) ?? null;

// The JSON of the last ```apm-plan block in a comment, or null (none, or not an object). Parsing only; a plan's rules are
// workflow/lib/plan.mjs `validatePlan`. The board uses it to tell a Planned issue (server/logic.ts `hasCurrentPlan`).
export function planBlockOf(body = "") {
  const source = String(body).replace(/\r\n?/g, "\n");
  const last = [...source.matchAll(/```apm-plan[ \t]*\n([\s\S]*?)\n?```/g)].at(-1);
  if (!last) return null;
  try {
    const p = JSON.parse(last[1]);
    return p && typeof p === "object" && !Array.isArray(p) ? p : null;
  } catch {
    return null;
  }
}
