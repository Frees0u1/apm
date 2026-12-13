// The engine's state interface (workflow/lib/engine/state/): one accessor per record kind, two backends with the same
// semantics. `filesState(dir, { store })` runs over today's layout, `memoryState({ store })` serves tests.
import { filesState } from "./files.mjs";
export { filesState };
export { memoryState } from "./memory.mjs";

// The bridge for callers that still hold the state directory: a state object passes through, a directory opens the files
// backend, until every caller holds the state and the directory branch goes.
export const stateOf = (dirOrState) => (typeof dirOrState === "string" ? filesState(dirOrState) : dirOrState);

// The state of an engine object: its own `state`, or (an engine built by hand without one) the files backend on its dir.
export const engineState = (engine) => engine.state ?? stateOf(engine.dir);
