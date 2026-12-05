// Phase markers, shared by the CLI (workflow/lib/protocol.mjs) and the board (server/logic.ts) so the list cannot drift.
// Normative text: workflow/spec/states.md §2.

// Phase markers move the line after which maintainer input counts as new; the others only mark agent text.
export const PHASES = ["plan", "design-review", "awaiting-approval", "needs-user", "done", "rejected"];

const MARKER_LINE = /^[ \t]*<!-- ([\w-]+):([\w-]+) -->/;

// The phase a comment body is in: its leading run of marker lines (consecutive `<!-- tool:word -->` lines at the
// top, in any order, so `apm:report` can come first) is read, and the last `apm:` phase marker in that run wins. A
// marker further down (quoted, in a code block) does not count, and text after a marker on its line ends the run.
export function phaseOf(body = "") {
  let phase = null;
  for (const line of String(body).trimStart().split("\n")) {
    const m = MARKER_LINE.exec(line);
    if (!m) break;
    if (m[1] === "apm" && PHASES.includes(m[2])) phase = m[2];
    if (line.slice(m[0].length).trim()) break;
  }
  return phase;
}
