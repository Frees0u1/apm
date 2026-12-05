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

export const hasMarker = (body, name) => leadingMarkers(body).includes(`apm:${name}`);

// The phase a comment is in: the last `apm:` phase marker in its leading run, or null.
export const phaseOf = (body = "") =>
  leadingMarkers(body).map((m) => (m.startsWith("apm:") ? m.slice(4) : "")).filter((w) => PHASES.includes(w)).at(-1) ?? null;
