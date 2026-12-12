// The engine state interface (docs: one accessor per record kind, operations named by intent) written once over a few
// storage primitives. A backend (files.mjs, memory.mjs) supplies only the primitives, so the two cannot differ in
// semantics: they differ in where the bytes live. No paths are built here.
//
// Primitives a backend gives:
//   get(space, key) -> value | null        put(space, key, value)        del(space, key)
//   all(space) -> [value]                  (every record of a keyed space, unordered)
//   guard(space, key, fn)                  runs fn under the lock of that record (throws BUSY when it stays held)
//   named(name, fn)                        runs fn under a named lock
//   append(event, now) -> event            read({ since, run, kind }) -> [event]   (events, oldest first)
// Spaces: "runs", "signals", "decisions", the keyed documents (KEYED) and the single documents (SINGLE, key null).
import { ACTIVE_STATES, OWNING_STATES } from "../runs.mjs";
import { SIGNAL_KINDS, validKey } from "../signals.mjs";

export const SINGLE = ["stalls", "merges", "queue", "snapshot", "health", "drops", "works", "watch", "narrative", "usage", "quota-rejections", "preflight", "seen", "cleanup", "merge-lock"];
export const KEYED = ["implementers", "reviews"];

export const clone = (v) => (v === undefined ? v : structuredClone(v));
export const busy = (name) => Object.assign(new Error(`${name} is held by another apm-flow; try again`), { code: "BUSY" });
const toMs = (t) => (typeof t === "number" ? t : Date.parse(t));
const err = (message, code) => Object.assign(new Error(message), { code });

const matchRun = (r, f) => (f.state ? r.state === f.state : true)
  && (f.states ? f.states.includes(r.state) : true)
  && (f.role ? r.role === f.role : true)
  && (f.issue ? r.ref?.issue === f.issue : true)
  && (f.pr ? r.ref?.pr === f.pr : true)
  && (f.active ? ACTIVE_STATES.includes(r.state) : true);
const byAdmitted = (a, b) => String(a.times?.admitted).localeCompare(String(b.times?.admitted)) || a.run.localeCompare(b.run);

function planSignal(old, sig, now) {
  if (!validKey(sig.key)) throw new Error(`signal key "${sig.key}": 1-200 of letters, digits and # @ . : + - _`);
  if (!SIGNAL_KINDS.includes(sig.kind)) throw new Error(`signal kind is one of ${SIGNAL_KINDS.join(", ")}`);
  const at = sig.at ?? new Date(now).toISOString();
  // A key already queued (acked or not) stays unless the new signal names an `at` newer than the queued one.
  if (old && (sig.at == null || !(Date.parse(at) > Date.parse(old.at)))) return { added: false, reopened: false, signal: old, write: false };
  const signal = { key: sig.key, kind: sig.kind, text: sig.text ?? "", ref: sig.ref ?? null, at, queued: new Date(now).toISOString(), ack: null };
  return { added: !old, reopened: Boolean(old), signal, write: true };
}

// A document: one record, read, replaced or removed under its lock. update(fn): fn(current | null) returns the next value;
// undefined writes nothing; a throw leaves the record as it was.
function docOf(p, space, key = null) {
  const get = (fallback = null) => clone(p.get(space, key)) ?? fallback;
  return {
    get,
    set: (value) => p.guard(space, key, () => {
      p.put(space, key, clone(value));
      return value;
    }),
    update: (fn) => p.guard(space, key, () => {
      const cur = get(null);
      const next = fn(cur);
      if (next === undefined) return cur;
      p.put(space, key, clone(next));
      return next;
    }),
    delete: () => p.guard(space, key, () => p.del(space, key)),
  };
}

export function buildState(p, { store = null, now = () => Date.now() } = {}) {
  const runs = {
    get: (id) => clone(p.get("runs", id)),
    create: (record) => p.guard("runs", record.run, () => {
      if (p.get("runs", record.run)) throw err(`run ${record.run} already exists`, "EXISTS");
      p.put("runs", record.run, clone(record));
      return record;
    }),
    // fn(record) returns the next record, or null/undefined to write nothing.
    update: (id, fn) => p.guard("runs", id, () => {
      const cur = clone(p.get("runs", id));
      if (!cur) throw err(`no run ${id}`, "NO_RUN");
      const next = fn(cur);
      if (!next) return p.get("runs", id);
      p.put("runs", id, clone(next));
      return next;
    }),
    list: (filter = {}) => p.all("runs").filter((r) => r.v === 2 && r.run && matchRun(r, filter)).sort(byAdmitted).map(clone),
    live: () => runs.list().filter((r) => OWNING_STATES.includes(r.state)),
    since: (t) => runs.list().filter((r) => Date.parse(r.times?.updated ?? r.times?.admitted ?? "") >= toMs(t)),
  };

  const events = {
    append: (e, at = now()) => p.append(e, at),
    since: (t, kinds = null) => p.read({ since: t }).filter((e) => !kinds || kinds.includes(e.kind)),
    read: ({ run = null, kind = null } = {}) => p.read({ run, kind }),
  };

  const signals = {
    put: (sig, at = now()) => p.named("signals", () => {
      const r = planSignal(p.get("signals", sig.key), sig, at);
      if (r.write) p.put("signals", sig.key, r.signal);
      return { added: r.added, reopened: r.reopened, signal: clone(r.signal) };
    }),
    all: () => p.all("signals").map(clone).sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.key.localeCompare(b.key)),
    pending: () => signals.all().filter((s) => !s.ack),
    // Acking twice keeps the first ack.
    ack: (keys, by = null, at = now()) => p.named("signals", () => {
      const acked = [];
      const missing = [];
      for (const key of keys) {
        const s = p.get("signals", key);
        if (!s) missing.push(key);
        else {
          if (!s.ack) p.put("signals", key, { ...s, ack: { by, at: new Date(at).toISOString() } });
          acked.push(key);
        }
      }
      return { acked, missing };
    }),
    remove: (keys) => p.named("signals", () => keys.filter((key) => (p.get("signals", key) ? (p.del("signals", key), true) : false))),
  };

  const decisions = {
    get: (id) => clone(p.get("decisions", id)),
    put: (d) => p.named("decisions", () => {
      p.put("decisions", d.id, clone(d));
      return d;
    }),
    all: () => p.all("decisions").map(clone).sort((a, b) => a.seq - b.seq),
    open: () => decisions.all().filter((d) => d.status === "open"),
  };

  const single = (name) => docOf(p, name);
  const keyed = (name) => ({
    get: (key, fallback = null) => docOf(p, name, key).get(fallback),
    update: (key, fn) => docOf(p, name, key).update(fn),
    set: (key, value) => docOf(p, name, key).set(value),
    remove: (key) => docOf(p, name, key).delete(),
    list: () => p.all(name).map(clone),
  });

  return {
    runs, events, signals, decisions,
    bindings: keyed("implementers"),
    reviews: keyed("reviews"),
    stalls: single("stalls"),
    merges: single("merges"),
    queue: single("queue"),
    snapshot: single("snapshot"),
    health: single("health"),
    runtime: store,
    // The other small JSON documents, by name (SINGLE).
    doc: (name) => {
      if (!SINGLE.includes(name)) throw new Error(`no state document "${name}"; one of ${SINGLE.join(", ")}`);
      return single(name);
    },
    lock: (name, fn) => p.named(name, fn),
  };
}
