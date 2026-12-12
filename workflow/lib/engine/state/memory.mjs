// The in-memory backend: the same state interface (common.mjs) over Maps, for tests. Records are copied on read and write,
// and a lock held twice throws BUSY the way a held mutex file does.
import { buildState, busy, clone } from "./common.mjs";

export function memoryState({ store = null, now = () => Date.now() } = {}) {
  const spaces = new Map();
  const space = (name) => spaces.get(name) ?? spaces.set(name, new Map()).get(name);
  const log = [];
  const held = new Set();
  const named = (name, fn) => {
    if (held.has(name)) throw busy(name);
    held.add(name);
    try {
      return fn();
    } finally {
      held.delete(name);
    }
  };
  const toMs = (t) => (typeof t === "number" ? t : Date.parse(t));
  const prims = {
    get: (name, key) => clone(space(name).get(String(key))) ?? null,
    put: (name, key, value) => void space(name).set(String(key), clone(value)),
    del: (name, key) => void space(name).delete(String(key)),
    all: (name) => [...space(name).values()].map(clone),
    guard: (name, key, fn) => named(`${name}.${key}`, fn),
    named,
    append: (e, at) => {
      const event = { at: new Date(at).toISOString(), ...clone(e) };
      log.push(event);
      return clone(event);
    },
    read: ({ since = null, run = null, kind = null } = {}) => log
      .filter((e) => (since == null || Date.parse(e.at) >= toMs(since)) && (!run || e.run === run) && (!kind || e.kind === kind))
      .map(clone),
  };
  return buildState(prims, { store, now });
}
