// The engine state interface (docs: one accessor per record kind, operations named by intent) written once over a few
// storage primitives. A backend (files.mjs, memory.mjs) supplies only the primitives, so the two cannot differ in
// semantics: they differ in where the bytes live. No paths are built here.
//
// Primitives a backend gives:
//   get(space, key) -> value | null        put(space, key, value)        del(space, key)
//   all(space) -> [value]                  (every record of a keyed space, unordered)
//   named(name, fn)                        runs fn under a named lock (throws BUSY when another process holds it)
//   append(event, now) -> event            read({ since, run, kind }) -> [event]   (events, oldest first)   migrate() (optional)
//   appendLine(name, record)  readLines(name) -> [record]  pruneLines(name, keep) -> removed count
//   appendTabOpen(record, now)  readTabOpens(sinceMs) -> [record]   (the board's tab open log, oldest first; prune does not touch it)
//   eventDays() -> ["YYYY-MM-DD"] (days that hold events)   prune({ first, ms }) -> counts (optional: events and logs older than day `first`)
// Spaces: "runs", "signals", "decisions", the keyed documents (KEYED) and the single documents (SINGLE, key null).
import { utcDay } from "../../../../shared/helpers.mjs";
import { ACTIVE_STATES, OWNING_STATES, TERMINAL_STATES } from "../runs.mjs";
import { SIGNAL_KINDS, validKey } from "../signals.mjs";
import { fileKey } from "../store.mjs";

export const SINGLE = ["stalls", "merges", "queue", "snapshot", "health", "engine.lease", "drops", "works", "watch", "narrative", "supervisor-outbox", "usage", "usage-history", "quota-refresh", "quota-rejections", "preflight", "seen", "hand-blocked-seen", "stage-seen", "cleanup", "merge-lock", "merge-queue", "dispatch-order", "card-facts", "version", "repo-base", "decision-seq", "retention", "supervisor", "quiesce", "host-health", "host-load", "engine-quota-pause", "non-blocking", "notify", "filings", "follow-ups", "duplicate-waivers"];
// The real directories the engine keeps files in (checkouts are git worktrees, agent projects are Paseo project roots,
// requests holds the shared New request directory).
export const PLACES = ["checkouts", "projects/agents", "requests"];
export const KEYED = ["implementers", "reviews"];

// "history: 2026-11-15 to 2026-12-14" (or "history: empty"): what range() says, for the readers that list history.
export const formatRange = (r) => (r?.from ? `history: ${r.from} to ${r.to}` : "history: empty");
export const clone = (v) => (v === undefined ? v : structuredClone(v));
const toMs = (t) => (typeof t === "number" ? t : Date.parse(t));
const err = (message, code) => Object.assign(new Error(message), { code });

const matchRun = (r, f) => (f.state ? r.state === f.state : true)
  && (f.states ? f.states.includes(r.state) : true)
  && (f.role ? r.role === f.role : true)
  && (f.issue ? r.ref?.issue === f.issue : true)
  && (f.pr ? r.ref?.pr === f.pr : true)
  && (f.active ? ACTIVE_STATES.includes(r.state) : true);
// A run is in the files backend's runs/active.json index while it is live, not yet routed, carrying an active wait, or
// pending historical quota reconciliation; every other run is found by the UTC day of `times.admitted`.
export const RECENT_DAYS = 2;
const pendingQuotaCheck = (r) =>
  (["no_report", "failed"].includes(r.state) || (["reported", "published"].includes(r.state) && r.result?.status === "failed"))
  && !r.quotaReconciledAt
  && (r.quotaChecks ?? 0) < 2
  && !r.goneAt
  && Boolean(r.backend?.agentId);
export const indexed = (r) => !TERMINAL_STATES.includes(r.state) || !r.routed || Boolean(r.wait) || pendingQuotaCheck(r);
export const runDay = (r) => {
  const t = Date.parse(r?.times?.admitted ?? "");
  return Number.isFinite(t) ? utcDay(t) : null;
};
const updatedDay = (r) => {
  const t = Date.parse(r?.times?.updated ?? "");
  return Number.isFinite(t) ? utcDay(t) : null;
};
export const packable = (r, bound, firstRecent) => {
  if (!r?.run || indexed(r) || bound.has(r.run)) return false;
  const admitted = runDay(r);
  const updated = updatedDay(r);
  return admitted !== null && updated !== null && admitted < firstRecent && updated < firstRecent;
};
const boundRunIds = (p) => {
  const ids = new Set();
  for (const b of p.all("implementers")) {
    if (b?.agent?.run) ids.add(b.agent.run);
    if (b?.turn?.run) ids.add(b.turn.run);
  }
  return ids;
};
const TERMINAL_DECISIONS = ["applied", "superseded", "dismissed"];
// The UTC day a closed decision was last touched: the newest of its closing times, else when it was opened.
const closedDay = (d) => {
  const t = Math.max(...[d.at, d.closedAt, d.answer?.at, d.answer?.applied?.at, d.dismissed?.at].map((x) => Date.parse(x ?? "")).filter(Number.isFinite));
  return Number.isFinite(t) ? utcDay(t) : null;
};
export const byAdmitted = (a, b) => String(a.times?.admitted).localeCompare(String(b.times?.admitted)) || a.run.localeCompare(b.run);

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
function docOf(p, guard, space, key = null) {
  const get = (fallback = null) => clone(p.get(space, key)) ?? fallback;
  return {
    get,
    set: (value) => guard(space, key, () => {
      p.put(space, key, clone(value));
      return value;
    }),
    update: (fn) => guard(space, key, () => {
      const cur = get(null);
      const next = fn(cur);
      if (next === undefined) return cur;
      p.put(space, key, clone(next));
      return next;
    }),
    delete: () => guard(space, key, () => p.del(space, key)),
  };
}

// The lock of a record: the space's own name for a single document, signals and decisions (`queue`, `signals`), else the
// space and the encoded key (`runs.<run>`, `implementers.<issue>`). state.lock(name) and the accessors share these names.
const lockName = (space, key) => (key == null ? space : `${space}.${fileKey(key)}`);

export function buildState(p, { store = null, now = () => Date.now() } = {}) {
  // Locks are re-entrant within one call stack (state code is synchronous), so a caller can hold state.lock(name) and
  // call the accessor of the same record inside it; another process still sees the lock held.
  const held = new Set();
  const lock = (name, fn) => {
    if (held.has(name)) return fn();
    held.add(name);
    try {
      return p.named(name, fn);
    } finally {
      held.delete(name);
    }
  };
  const guard = (space, key, fn) => lock(lockName(space, key), fn);
  // The per-tick run cache (runs.withCache): while a scope is open, every run list reads one Map of the live/indexed
  // records and the day folders in the 2-UTC-day recent window (never runs/archive/), loaded at the first read; this
  // state's own writes update it. A write by another process is not seen until the scope ends.
  // The decisions cache lives in the same scope: decisions.all() and open() read decisions/ once; put and update keep it in
  // step, a prune clears it, and a card written by another process shows at the next scope.
  let cache = null;
  let decisionCache = null;
  let scopes = 0;
  let scopeNow = null;
  const recentMs = () => (scopeNow ? scopeNow() : now()) - (RECENT_DAYS - 1) * 86_400_000;
  const loadRecent = () => {
    const ms = recentMs();
    if (p.runsFrom) return p.runsFrom(ms, { archives: false });
    const first = utcDay(ms);
    return p.all("runs").filter((r) => indexed(r) || (runDay(r) ?? "") >= first);
  };
  const cached = () => {
    if (!cache) cache = new Map(loadRecent().filter((r) => r?.run).map((r) => [r.run, r]));
    return [...cache.values()];
  };
  const wrote = (id, record) => {
    if (!cache) return;
    if (record) cache.set(id, clone(record));
    else cache.delete(id);
  };
  const runsFrom = (since, uncached = false) => {
    if (scopes && !uncached) {
      const all = cached();
      if (since == null) return all;
      const first = utcDay(toMs(since));
      return all.filter((r) => indexed(r) || (runDay(r) ?? "") >= first);
    }
    if (since == null) return p.all("runs");
    if (p.runsFrom) return p.runsFrom(toMs(since));
    const first = utcDay(toMs(since));
    return p.all("runs").filter((r) => indexed(r) || (runDay(r) ?? "") >= first);
  };
  const runs = {
    get: (id) => {
      const rec = p.get("runs", id);
      if (scopes) wrote(id, rec);
      return clone(rec);
    },
    create: (record) => guard("runs", record.run, () => {
      if (p.get("runs", record.run)) throw err(`run ${record.run} already exists`, "EXISTS");
      p.put("runs", record.run, clone(record));
      wrote(record.run, record);
      return record;
    }),
    // fn(record) returns the next record, or null/undefined to write nothing. The current record is read from the backend
    // under the run lock, never from the cache.
    update: (id, fn) => guard("runs", id, () => {
      const cur = clone(p.get("runs", id));
      wrote(id, cur);
      if (!cur) throw err(`no run ${id}`, "NO_RUN"); // the cache holds the latest record seen, also when fn throws or writes nothing
      const next = fn(cur);
      if (!next) return p.get("runs", id);
      p.put("runs", id, clone(next));
      wrote(id, next);
      return next;
    }),
    // Runs fn (sync or async) with the per-tick run cache open; the cache goes when fn settles. A nested call joins the outer scope.
    withCache: (fn, { now: at = null } = {}) => {
      if (!scopes && typeof at === "function") scopeNow = at;
      scopes += 1;
      const done = () => {
        scopes -= 1;
        if (!scopes) {
          cache = null;
          decisionCache = null;
          scopeNow = null;
        }
      };
      let out;
      try {
        out = fn();
      } catch (e) {
        done();
        throw e;
      }
      if (typeof out?.then !== "function") {
        done();
        return out;
      }
      return out.finally(done);
    },
    // filter.since (ms or ISO) narrows where to look: the index plus the day folders from its UTC day on; without it,
    // every run outside withCache (or the live and recent set inside withCache, unless uncached: true is passed).
    list: ({ since = null, uncached = false, ...filter } = {}) => runsFrom(since, uncached).filter((r) => r.v === 2 && r.run && matchRun(r, filter)).sort(byAdmitted).map(clone),
    live: () => (scopes ? cached() : p.live ? p.live() : p.all("runs")).filter((r) => r.v === 2 && r.run && OWNING_STATES.includes(r.state)).sort(byAdmitted).map(clone),
    // The indexed records only (the index, no day folder is opened): live runs and runs that are not yet routed (every
    // run `attentionRuns` selects). Without a `live` primitive the backend lists every run and the index filter applies.
    indexed: () => (scopes ? cached() : p.live ? p.live() : p.all("runs")).filter((r) => r.v === 2 && r.run && indexed(r)).sort(byAdmitted).map(clone),
    // By times.updated, so a run admitted on an earlier day and updated since is returned: it reads every run.
    since: (t) => runs.list().filter((r) => Date.parse(r.times?.updated ?? r.times?.admitted ?? "") >= toMs(t)),
  };

  const events = {
    append: (e, at = now()) => p.append(e, at),
    since: (t, kinds = null) => p.read({ since: t }).filter((e) => !kinds || kinds.includes(e.kind)),
    read: ({ since = null, run = null, kind = null } = {}) => p.read({ since, run, kind }),
    // Folds a log of an older layout into the current one (files only); returns the number of lines moved.
    migrate: () => p.migrate?.() ?? 0,
  };

  // The supervisor's dead-letter log, oldest first.
  const deadLetters = {
    append: (record) => lock("dead-letters", () => void p.appendLine("dead-letters", clone(record))),
    list: () => p.readLines("dead-letters"),
  };

  // The board's tab open log (shared/tab-opens.mjs): one record per finished tab open, oldest first. The board server writes the
  // files; this accessor reads them for `apm-flow stats --tabs`. `append` is for tests (the files backend writes the same layout).
  const tabOpens = {
    append: (record) => void p.appendTabOpen(clone(record), now()),
    list: ({ since = null } = {}) => p.readTabOpens(since == null ? 0 : toMs(since)).map(clone),
  };

  const signals = {
    put: (sig, at = now()) => lock("signals", () => {
      const r = planSignal(p.get("signals", sig.key), sig, at);
      if (r.write) p.put("signals", sig.key, r.signal);
      return { added: r.added, reopened: r.reopened, signal: clone(r.signal) };
    }),
    all: () => p.all("signals").map(clone).sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.key.localeCompare(b.key)),
    pending: () => signals.all().filter((s) => !s.ack),
    // Acking twice keeps the first ack.
    ack: (keys, by = null, at = now()) => lock("signals", () => {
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
    // Removes the keys that exist and, when `only` is given, whose current record it accepts: it is evaluated inside the
    // lock, so a signal re-opened since the caller read it is kept. Returns the removed keys.
    remove: (keys, only = null) => lock("signals", () => keys.filter((key) => {
      const s = p.get("signals", key);
      if (!s || (only && !only(clone(s)))) return false;
      p.del("signals", key);
      return true;
    })),
  };

  const decisions = {
    get: (id) => clone(p.get("decisions", id)),
    put: (d) => lock("decisions", () => {
      p.put("decisions", d.id, clone(d));
      if (decisionCache) decisionCache.set(d.id, clone(d));
      return d;
    }),
    // fn(decision | null) returns the next record, or undefined to write nothing; read, check and write run under the lock,
    // from the backend and never from the cache.
    update: (id, fn) => lock("decisions", () => {
      const cur = clone(p.get("decisions", id));
      const next = fn(cur);
      if (next === undefined) return cur;
      p.put("decisions", id, clone(next));
      if (decisionCache) decisionCache.set(id, clone(next));
      return next;
    }),
    // While a runs.withCache scope is open, the folder is read once, at the first call. A call made while the caller holds
    // the decisions lock reads the files (and refreshes the cache): code that checks and then writes a card must see the
    // answer another process wrote a moment ago.
    all: () => {
      if (scopes && !held.has("decisions") && decisionCache) return [...decisionCache.values()].map(clone).sort((a, b) => a.seq - b.seq);
      const records = p.all("decisions");
      if (scopes) decisionCache = new Map(records.map((d) => [d.id, d]));
      return records.map(clone).sort((a, b) => a.seq - b.seq);
    },
    open: () => decisions.all().filter((d) => d.status === "open"),
    // The highest seq ever issued: past every record and past the stored mark, which a prune keeps so an id it removed is
    // never reused. Raises the mark.
    highWater: () => lock("decisions", () => {
      const mark = Math.max(p.get("decision-seq", null)?.seq ?? 0, ...p.all("decisions").map((d) => d.seq || 0));
      p.put("decision-seq", null, { seq: mark });
      return mark;
    }),
    nextSeq: () => lock("decisions", () => {
      const seq = decisions.highWater() + 1;
      p.put("decision-seq", null, { seq });
      return seq;
    }),
  };

  // Packs ended, routed, unbound runs older than RECENT_DAYS UTC days into one archive file per day (files backend).
  const pack = ({ at = now() } = {}) => {
    const firstRecent = utcDay(toMs(at) - (RECENT_DAYS - 1) * 86400000);
    const bound = boundRunIds(p);
    const packed = p.pack?.({ bound, firstRecent }) ?? 0;
    if (packed) cache = null;
    return packed;
  };

  const pruneReviews = (openPrs, cutoff) => {
    if (openPrs == null) {
      const prs = p.get("snapshot", null)?.prs;
      if (!Array.isArray(prs)) return 0;
      openPrs = prs.map(pr => pr.number);
    }
    const protectedPrs = new Set(openPrs);
    for (const binding of p.all("implementers")) protectedPrs.add(binding.pr);
    for (const run of runs.indexed()) {
      const pr = run.ref?.pr ?? run.pr;
      if (pr != null) protectedPrs.add(pr);
    }
    const old = rec => {
      if (!rec?.pr || protectedPrs.has(rec.pr)) return false;
      const times = [rec.at, rec.released?.at].map(toMs).filter(Number.isFinite);
      return times.length > 0 && Math.max(...times) < cutoff;
    };
    let count = 0;
    for (const { pr } of p.all("reviews").filter(old)) {
      guard("reviews", pr, () => {
        if (!old(p.get("reviews", pr))) return;
        p.del("reviews", pr);
        count++;
      });
    }
    return count;
  };

  // Today counts as one UTC day.
  const prune = ({ keepDays, at = now(), openPrs }) => {
    const first = utcDay(toMs(at) - (keepDays - 1) * 86400000);
    const removed = { first, runs: 0, decisions: 0, events: 0, logs: 0 };
    const boundRuns = boundRunIds(p);
    removed.runs += p.pruneArchives?.({ first, bound: boundRuns }) ?? 0;
    for (const r of p.all("runs")) {
      if (r.run && !indexed(r) && !boundRuns.has(r.run) && (runDay(r) ?? "9999") < first) {
        guard("runs", r.run, () => {
          const cur = p.get("runs", r.run);
          if (cur && !indexed(cur) && !boundRuns.has(r.run)) {
            p.del("runs", r.run);
            removed.runs += 1;
          }
        });
      }
    }
    lock("decisions", () => {
      const old = p.all("decisions").filter((d) => TERMINAL_DECISIONS.includes(d.status) && (closedDay(d) ?? "9999") < first);
      if (!old.length) return;
      // The mark is raised before any record goes.
      decisions.highWater();
      for (const d of old) p.del("decisions", d.id);
      removed.decisions = old.length;
    });
    const ms = Date.parse(first);
    const stale = s => !s.ack && (s.kind === "github" || s.kind === "ready") && toMs(s.queued ?? s.at) < ms;
    removed.signals = signals.remove(p.all("signals").filter(stale).map(s => s.key), stale).length;
    removed.reviews = pruneReviews(openPrs, ms);
    removed.deadLetters = lock("dead-letters", () => {
      const ledger = p.get("supervisor", null)?.ledger;
      return p.pruneLines?.("dead-letters", record => {
        const entry = ledger?.[record?.id];
        if (entry?.dead && !entry.acked) return true;
        const dead = toMs(record?.deadAt);
        const last = Array.isArray(record?.deliveries) ? record.deliveries.at(-1) : null;
        const time = Number.isFinite(dead) ? dead : toMs(last);
        return !Number.isFinite(time) || time >= ms;
      }) ?? 0;
    });
    Object.assign(removed, { testRuns: 0 }, p.prune?.({ first, ms }) ?? {});
    cache = null; // the prune removed records behind the cache's back
    decisionCache = null;
    return removed;
  };

  // The oldest and newest day the history holds, from its events, run records and decisions; null days when empty.
  const range = () => {
    const days = [
      ...p.eventDays(),
      ...p.all("runs").map(runDay),
      ...p.all("decisions").map((d) => String(d.at).slice(0, 10)),
    ].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d ?? "")).sort();
    return { from: days[0] ?? null, to: utcDay(now()) };
  };

  const single = (name) => docOf(p, guard, name);
  const keyed = (name) => ({
    get: (key, fallback = null) => docOf(p, guard, name, key).get(fallback),
    update: (key, fn) => docOf(p, guard, name, key).update(fn),
    set: (key, value) => docOf(p, guard, name, key).set(value),
    remove: (key) => docOf(p, guard, name, key).delete(),
    list: () => p.all(name).map(clone),
  });

  return {
    // True while a lock is held or a run-cache scope is open: the state cannot be dropped from stateOf's cache then.
    busy: () => held.size > 0 || scopes > 0,
    runs, events, signals, decisions, pack, prune, range, deadLetters, tabOpens,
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
    lock: (name, fn) => lock(name, fn),
    // The lock of one run's record, for a caller that updates the record and logs its event as one step.
    runLock: (id, fn) => guard("runs", id, fn),
    // The directory of a place (PLACES): the only source of a state-directory path outside the backends.
    place: (name) => {
      if (!PLACES.includes(name)) throw new Error(`no state place "${name}"; one of ${PLACES.join(", ")}`);
      return p.place(name);
    },
  };
}

// Every record kind of a state, as one plain object (`apm-flow state export`): the kinds are read from the interface's own
// lists (SINGLE, KEYED), so the export cannot drift from it. `runs` are the v2 run records (a v1 or malformed record is
// not a run and is left out). `runtime` is the config store's runtime entries (pauses, holds, overrides: they live in the
// store, not in the state), given as `runtime`, the store itself; without it the list is empty.
export function exportAll(state, runtime = null) {
  const out = {
    runtime: runtime ? runtime.runtime({ includeExpired: true }) : [],
    runs: state.runs.list(),
    events: state.events.read(),
    signals: state.signals.all(),
    decisions: state.decisions.all(),
  };
  out.bindings = state.bindings.list();
  out.reviews = state.reviews.list();
  for (const name of SINGLE) out[name] = state.doc(name).get(null);
  return out;
}
