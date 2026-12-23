// Pure helpers for `--ref` with the Agents page: no Chrome, git or file access, so a unit test can cover them.

// Reads the `AGENT_STATES` list from the text of a ref's scripts/screenshots/agents-fixtures.ts.
export function parseAgentStates(source, ref) {
  const m = /export const AGENT_STATES\s*=\s*\[([^\]]*)\]/.exec(source ?? "");
  const states = m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
  if (!states.length) throw new Error(`Cannot read AGENT_STATES from scripts/screenshots/agents-fixtures.ts of ${ref}.`);
  return states;
}

// Picks the states to render against a ref. `requested` is the --states list (null for the default list).
// An explicit state that the ref does not know is an error. The default list keeps the known states and reports the others.
export function resolveAgentStates({ requested, defaults, refStates, ref }) {
  if (requested) {
    const unknown = requested.filter((s) => !refStates.includes(s));
    if (unknown.length) throw new Error(`${ref} does not know the Agents state ${unknown.join(", ")}. It knows: ${refStates.join(", ")}.`);
    return { states: requested, skipped: [] };
  }
  return { states: defaults.filter((s) => refStates.includes(s)), skipped: defaults.filter((s) => !refStates.includes(s)) };
}

export const missingHarnessMessage = (ref) => `${ref} has no scripts/screenshots/agents-harness.tsx, so it cannot render the Agents page. Leave out --ref, or use a newer ref.`;
