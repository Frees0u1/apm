// The engine's state interface (workflow/lib/engine/state/): one accessor per record kind, two backends with the same
// semantics. `filesState(dir, { store })` runs over today's layout, `memoryState({ store })` serves tests.
import { filesState } from "./files.mjs";

export { filesState };
export { memoryState } from "./memory.mjs";

// The state of a directory or a state: one cached files state per directory; a state object is returned unchanged. A
// function that takes either keeps working for a caller outside the engine (bin, doctor) that passes the directory.
// Given `opts` (store, now: what cliEngine passes), the state is made with them and becomes the cached one, so the engine's
// `engine.state` and every `stateOf(dir)` of its modules are one object and share its locks.
const byDir = new Map();
export function stateOf(dirOrState, opts = null) {
  if (typeof dirOrState !== "string") return dirOrState;
  if (opts || !byDir.has(dirOrState)) byDir.set(dirOrState, filesState(dirOrState, opts ?? {}));
  return byDir.get(dirOrState);
}

// The state an engine-side caller uses: the engine's own, else the cached one of its directory (a hand-built engine).
export const engineState = (engine) => engine.state ?? stateOf(engine.dir);
