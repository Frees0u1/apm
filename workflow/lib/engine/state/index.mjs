// The engine's state interface (workflow/lib/engine/state/): one accessor per record kind, two backends with the same
// semantics. `filesState(dir, { store })` runs over today's layout, `memoryState({ store })` serves tests.
import { filesState } from "./files.mjs";
export { filesState };
export { memoryState } from "./memory.mjs";

// The bridge for callers that still hold the state directory: a state object passes through, a directory opens the files
// backend, until every caller holds the state and the directory branch goes. A directory keeps one state object: a lock
// is re-entrant only within one object, so two objects on one directory would block each other. With options (the
// engine's store and clock) a new state is built and replaces the cached one.
const byDir = new Map();
export function stateOf(dirOrState, opts = null) {
  if (typeof dirOrState !== "string") return dirOrState;
  let state = opts ? null : byDir.get(dirOrState);
  if (!state) byDir.set(dirOrState, (state = filesState(dirOrState, opts ?? {})));
  return state;
}

// The state of an engine object: its own `state`, or (an engine built by hand without one) the files backend on its dir.
export const engineState = (engine) => engine.state ?? stateOf(engine.dir);
