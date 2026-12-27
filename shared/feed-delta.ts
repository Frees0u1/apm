// Delta pushes for the board feeds (docs/board.md "Delta pushes"). After its first event, a subscription that asked for
// `delta: true` gets only what changed: a keyed, field-level patch of the last event it was sent. The server side
// (`deltaSequencer`) diffs and falls back to the full event when the patch is not smaller; the client side
// (`createFeedReceiver`) applies it and asks for a new subscription when the patch does not fit its state.
// Every full event of a delta subscription carries `seq`; a delta carries `seq` and `baseSeq`, the `seq` of the event
// it was made from. Heartbeats never take part (shared/heartbeat.ts).
import { z, type ZodObject, type ZodRawShape, type ZodType } from "zod";

type Rec = Record<string, unknown>;
// One node of a patch. `v`: replace the value. `o`/`d`: change the listed keys of an object, drop the keys in `d`.
// `i`/`a`/`k`: change the listed items of an array whose items have the key `k` (`a`: the new order of keys, left out
// when the order did not change). A new item or key is always a `v` node.
type Patch = { v: unknown } | { o: Record<string, Patch>; d?: string[] } | { i: Record<string, Patch>; a?: string[]; k: string };

const isObj = (x: unknown): x is Rec => typeof x === "object" && x !== null && !Array.isArray(x);
// Own keys only: `constructor` or `toString` of a plain object is not a key of the feed.
const defined = (o: Rec, k: string) => Object.hasOwn(o, k) && o[k] !== undefined;

// How an item of a list is told apart from the others, in the order tried: the first one that gives each item of both
// lists its own key wins. Whatever wins, the patch is exact: a key that is not unique is never used.
const KEYS: Array<[string, (x: Rec) => string | null]> = [
  ["run:request", (x) => (typeof x.run === "string" && (typeof x.request === "string" || typeof x.request === "number") ? `${x.run}:${x.request}` : null)],
  ...["id", "run", "pr", "key", "name", "role"].map((f): [string, (x: Rec) => string | null] => [f, (x) => (typeof x[f] === "string" || typeof x[f] === "number" ? String(x[f]) : null)]),
];
const keyedBy = (name: string) => KEYS.find(([n]) => n === name)?.[1];

function keysOf(list: unknown[], key: (x: Rec) => string | null): string[] | null {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of list) {
    const k = isObj(x) ? key(x) : null;
    if (k === null || k === "" || k === "__proto__" || seen.has(k)) return null;
    seen.add(k);
    out.push(k);
  }
  return out;
}

const hasProtoKey = (o: Rec) => Object.keys(o).includes("__proto__");

const sameJson = (p: unknown, n: unknown) => JSON.stringify(p) === JSON.stringify(n);

function diffObject(p: Rec, n: Rec): Patch | null {
  if (hasProtoKey(p) || hasProtoKey(n)) return sameJson(p, n) ? null : { v: n };
  const o: Record<string, Patch> = {};
  const d: string[] = [];
  for (const k of Object.keys(n)) {
    if (!defined(n, k)) continue;
    const s = defined(p, k) ? diffValue(p[k], n[k]) : { v: n[k] };
    if (s) o[k] = s;
  }
  for (const k of Object.keys(p)) if (defined(p, k) && !defined(n, k)) d.push(k);
  if (!Object.keys(o).length && !d.length) return null;
  return d.length ? { o, d } : { o };
}

function diffList(p: unknown[], n: unknown[]): Patch | null {
  for (const [name, key] of p.length && n.length ? KEYS : []) {
    const pk = keysOf(p, key);
    const nk = pk && keysOf(n, key);
    if (!pk || !nk) continue;
    const before = new Map(pk.map((k, at) => [k, p[at]]));
    const i: Record<string, Patch> = Object.create(null);
    nk.forEach((k, at) => {
      const s = before.has(k) ? diffValue(before.get(k), n[at]) : { v: n[at] };
      if (s) i[k] = s;
    });
    const sameOrder = pk.length === nk.length && pk.every((k, at) => k === nk[at]);
    if (sameOrder && !Object.keys(i).length) return null;
    return sameOrder ? { i, k: name } : { i, a: nk, k: name };
  }
  return sameJson(p, n) ? null : { v: n };
}

// The patch that turns `p` into `n`, or null when they are equal.
export function diffValue(p: unknown, n: unknown): Patch | null {
  if (p === n) return null;
  if (isObj(p) && isObj(n)) return diffObject(p, n);
  if (Array.isArray(p) && Array.isArray(n)) return diffList(p, n);
  return { v: n };
}

// The value that `patch` makes of `base`. Throws when the patch does not fit `base`.
export function applyPatch(base: unknown, patch: Patch): unknown {
  if ("v" in patch) return patch.v;
  if ("o" in patch) {
    if (!isObj(base) || hasProtoKey(base)) throw new Error("patch: not an object");
    const out: Rec = { ...base };
    for (const k of patch.d ?? []) delete out[k];
    for (const [k, s] of Object.entries(patch.o)) {
      if (k === "__proto__") throw new Error("patch: bad key");
      out[k] = applyPatch(Object.hasOwn(out, k) ? out[k] : undefined, s);
    }
    return out;
  }
  const key = keyedBy(patch.k);
  const keys = Array.isArray(base) && key ? keysOf(base, key) : null;
  if (!Array.isArray(base) || !keys) throw new Error("patch: not a keyed list");
  const items = new Map(keys.map((k, at) => [k, base[at]]));
  let used = 0;
  const out = (patch.a ?? keys).map((k) => {
    const s = Object.hasOwn(patch.i, k) ? patch.i[k] : undefined;
    if (s) {
      used++;
      return applyPatch(items.get(k), s);
    }
    if (!items.has(k)) throw new Error("patch: unknown item");
    return items.get(k);
  });
  if (used !== Object.keys(patch.i).length) throw new Error("patch: an item is not in the list");
  return out;
}

/* ---------- The wire ---------- */

type DeltaEnvelope = { repo: string; __delta: { seq: number; baseSeq: number; ops: Patch } };
const envelopeSchema = z.object({
  repo: z.string(),
  __delta: z.object({ seq: z.number().int(), baseSeq: z.number().int(), ops: z.looseObject({}) }).strict(),
}).strict();

export function isDelta(event: unknown): event is DeltaEnvelope {
  return isObj(event) && isObj(event.__delta);
}

// The event schema of a delta subscription: a delta envelope, tried first (every feed schema but one defaults all its
// fields except `repo`, so an envelope would parse as an empty feed), or the full event with its optional `seq`.
export function withDelta<Shape extends ZodRawShape>(schema: ZodObject<Shape>) {
  return z.union([envelopeSchema, schema.extend({ seq: z.number().int().optional(), __delta: z.never().optional() })]);
}

/* ---------- Server: one sequencer for each subscription ---------- */

const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x));

// Turns the events of one subscription into wire events. The first one is full, with `seq` 1; each later one is a delta
// of the one before, unless the delta is not smaller than the full event. Call it for data events only, never for a
// heartbeat: a heartbeat does not move `seq` or the baseline. Without `schema` (no `delta`), it returns each event as it
// is. The baseline is the event parsed with the feed schema: the client keeps the event after the contract parsed it,
// which drops the keys the schema does not declare and fills its defaults, so the diff must be of that shape. The full
// event still goes out as it is.
export function deltaSequencer(schema: ZodType | null): (event: unknown) => unknown {
  let seq = 0;
  let base: unknown = null;
  return (event) => {
    if (!schema || !isObj(event)) return event;
    const prev = base;
    const parsed = schema.safeParse(event);
    base = parsed.success ? parsed.data : null;
    const full = { ...event, seq: ++seq };
    const ops = prev === null || !parsed.success ? null : diffValue(prev, parsed.data);
    if (ops && typeof event.repo === "string") {
      const delta: DeltaEnvelope = { repo: event.repo, __delta: { seq, baseSeq: seq - 1, ops } };
      if (bytes(delta) < bytes(full)) return delta;
    }
    return full;
  };
}

/* ---------- Client: one receiver for each feed ---------- */

// `delta` is true when the event was rebuilt from a patch.
type Received<T> = { event: T; delta: boolean } | { resubscribe: true };

// Rebuilds the full state of one feed. `parse` is the feed's schema (null on failure): the rebuilt state goes through it,
// so its defaults are those of a full push. A full event replaces the baseline, also one with no `seq` (an old server).
// A delta with no baseline, a `baseSeq` that is not the baseline's `seq`, or a patch that does not fit asks for a new
// subscription and changes nothing shown. The saved (kept) copy of a feed is never a baseline: only an event of the
// live subscription is.
export function createFeedReceiver<T extends { repo: string }>(parse: (x: unknown) => T | null) {
  let base: { key: string; seq: number | null; event: T } | null = null;
  return {
    reset() {
      base = null;
    },
    receive(key: string, raw: unknown): Received<T> {
      if (!isDelta(raw)) {
        const { seq, ...rest } = raw as Rec;
        const event = rest as unknown as T;
        base = { key, seq: typeof seq === "number" ? seq : null, event };
        return { event, delta: false };
      }
      const { seq, baseSeq, ops } = raw.__delta;
      let event: T | null = null;
      if (base && base.key === key && base.seq !== null && base.seq === baseSeq) {
        try {
          event = parse(applyPatch(base.event, ops));
        } catch {
          event = null;
        }
      }
      if (!event) {
        base = null;
        return { resubscribe: true };
      }
      base = { key, seq, event };
      return { event, delta: true };
    },
  };
}
