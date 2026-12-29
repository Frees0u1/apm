// The in-memory backend: the same state interface (common.mjs) over Maps, for tests. Records are copied on read and
// write. Locks need nothing here: nothing else shares the process, and re-entry is handled by the interface.
import { buildState, clone } from "./common.mjs";

// `root`: the directory `place` gives out (a test that starts checkouts passes a temporary one).
export function memoryState({ store = null, now = () => Date.now(), root = null } = {}) {
  const spaces = new Map();
  const space = (name) => spaces.get(name) ?? spaces.set(name, new Map()).get(name);
  const log = [];
  const lines = {};
  const tabOpens = [];
  const toMs = (t) => (typeof t === "number" ? t : Date.parse(t));
  const prims = {
    get: (name, key) => clone(space(name).get(String(key))) ?? null,
    put: (name, key, value) => void space(name).set(String(key), clone(value)),
    del: (name, key) => void space(name).delete(String(key)),
    all: (name) => [...space(name).values()].map(clone),
    place: (name) => {
      if (!root) throw new Error(`the in-memory state has no directory for "${name}"; pass { root }`);
      return `${root}/${name}`;
    },
    named: (name, fn) => fn(),
    append: (e, at) => {
      const event = { at: new Date(at).toISOString(), ...clone(e) };
      log.push(event);
      return clone(event);
    },
    appendLine: (name, record) => void (lines[name] ??= []).push(clone(record)),
    readLines: (name) => (lines[name] ?? []).map(clone),
    pruneLines: (name, keep) => {
      const records = lines[name] ?? [];
      lines[name] = records.filter(keep);
      return records.length - lines[name].length;
    },
    appendTabOpen: (record, at) => void tabOpens.push({ at: new Date(at).toISOString(), ...clone(record) }),
    readTabOpens: (sinceMs) => tabOpens.filter((r) => Date.parse(r.at) >= sinceMs).sort((a, b) => a.at.localeCompare(b.at)).map(clone),
    eventDays: () => [...new Set(log.map((e) => e.at.slice(0, 10)))].sort(),
    prune: ({ first }) => {
      const keep = log.filter((e) => e.at.slice(0, 10) >= first);
      const events = log.length - keep.length;
      log.splice(0, log.length, ...keep);
      return { events };
    },
    read: ({ since = null, run = null, kind = null } = {}) => log
      .filter((e) => (since == null || Date.parse(e.at) >= toMs(since)) && (!run || e.run === run) && (!kind || e.kind === kind))
      .map(clone),
  };
  return buildState(prims, { store, now });
}
