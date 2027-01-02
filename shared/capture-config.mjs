// Validation of `verification[].capture`, the declaration that the Autopilot capture gate reads from the default branch.
// Pure ESM; the gate repeats the checks that matter for trust (workflow/lib/supervisor-gates.mjs).
import { safeRelPath } from "./safe-rel-path.mjs";

const SHELL_META = /[&;|`<>()\n]|\$\(/;

// The errors of one verification entry's `capture` (none when it has no `capture` key).
export function captureErrors(entry, i) {
  if (entry?.capture === undefined) return [];
  const errors = [];
  const at = `verification[${i}].capture`;
  const c = entry.capture;
  if (entry.browser !== true) errors.push(`${at}: only an entry with browser: true can declare a capture`);
  if (typeof c?.command === "string" && SHELL_META.test(c.command)) errors.push(`${at}.command: "${c.command}" must be one plain command (no &, ;, |, backticks, redirects, parentheses or $( )`);
  (Array.isArray(c?.sources) ? c.sources : []).forEach((g, j) => {
    if (typeof g === "string" && (!safeRelPath(g) || g.includes("\\") || /^\.apm(?:\/|$)/.test(g))) errors.push(`${at}.sources[${j}]: "${g}" must be a relative glob inside the repository (no absolute paths, .., .git, .apm or backslash)`);
  });
  return errors;
}
