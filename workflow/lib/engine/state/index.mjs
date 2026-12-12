// The engine's state interface (workflow/lib/engine/state/): one accessor per record kind, two backends with the same
// semantics. `filesState(dir, { store })` runs over today's layout, `memoryState({ store })` serves tests.
import { filesState } from "./files.mjs";

export { filesState };
export { memoryState } from "./memory.mjs";

// The state of a directory or a state: one cached files state per directory; a state object is returned unchanged. A
// function that takes either keeps working for a caller outside the engine (bin, doctor) that passes the directory.
const byDir = new Map();
export function stateOf(dirOrState) {
  if (typeof dirOrState !== "string") return dirOrState;
  if (!byDir.has(dirOrState)) byDir.set(dirOrState, filesState(dirOrState));
  return byDir.get(dirOrState);
}
