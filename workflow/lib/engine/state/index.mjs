// The engine's state interface (workflow/lib/engine/state/): one accessor per record kind, two backends with the same
// semantics. `filesState(dir, { store })` runs over today's layout, `memoryState({ store })` serves tests.
export { filesState } from "./files.mjs";
export { memoryState } from "./memory.mjs";
export { SINGLE as DOCUMENTS, KEYED as KEYED_DOCUMENTS } from "./common.mjs";
