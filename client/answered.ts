// Button answers that change engine state (a decision, permission or question card; a provider Pause / Resume; a runtime
// Release / +1 h) are recorded here when the button is pressed and laid over the engine snapshot until the snapshot shows
// the result (or the write was refused, or it is older than the data can lag). Pure and node-importable (no react-native),
// so test/answered.test.ts runs it. The issue and PR writes have their own store, client/applied.ts.
//
// A record that the engine data has caught up with is not forgotten at once: snapshots can arrive out of order (a read that
// started before the write can finish after a newer one), so it keeps its overlay for SETTLED_GRACE_MS, then goes. When a
// record settles, the older records of the same item go with it: their result was skipped or overtaken.
import { isQuotaPause, type ForYou, type Inbox, type RuntimeEntry } from "../shared/panel.ts";
import { sameName } from "../shared/helpers.mjs";
import { APPLIED_TTL_MS } from "./applied.ts";
import { dropNeeds } from "./needs-you.ts";

// Longer than the server's push interval (server/apm.ts), so one late push cannot undo a settled answer.
export const SETTLED_GRACE_MS = 30_000;

// The optimistic scope for machine-wide provider pauses. A repository name always
// holds `owner/name`, so a scope without a slash cannot collide with one.
export const MACHINE_SCOPE = "machine";

export type ThresholdField = "pausePercent" | "weeklyAskPercent";

type Rec =
  | { id: number; at: number; repo: string; kind: "inbox"; key: string; settledAt?: number }
  | { id: number; at: number; repo: string; kind: "pause"; key: string; to: boolean; settledAt?: number }
  // A machine decision card (docs/board.md, Machine page) belongs to no repository: `repo` is empty and `key` is its machine decision key.
  | { id: number; at: number; repo: string; kind: "machine"; key: string; settledAt?: number }
  | { id: number; at: number; repo: string; kind: "release"; key: string; settledAt?: number }
  | { id: number; at: number; repo: string; kind: "extend"; key: string; to: string; settledAt?: number }
  // A saved quota threshold of a provider card: `key` is `<card key>\0<field>`, `to` the saved value.
  | { id: number; at: number; repo: string; kind: "threshold"; key: string; to: number; settledAt?: number };
type NewRec = Rec extends infer R ? (R extends Rec ? Omit<R, "id" | "at" | "settledAt"> : never) : never;

// A person's pause (the board's Off): any active pause that is not the engine's automatic quota pause.
const personPaused = (e: RuntimeEntry | null | undefined) => !!e && !isQuotaPause(e);

// The keys `inboxItems` gives a card (shared/panel.ts).
const decisionKey = (id: string) => `d:${id}`;
const askKey = (a: { run: string; request: string }) => `p:${a.run}:${a.request}`;
const cardId = (repo: string, key: string) => `${repo.toLowerCase()}\0${key}`;
// The machine page's decisions and its badge count: the part of the machine feed this store reads (shared/machine-rpc.ts).
type MachineLike = { decisions: readonly { key: string }[]; badgeCount?: number };
const MACHINE = "";

// `timer` is injectable so a test can fire the expiry by hand; it may return a function that cancels the timer.
type Timer = (f: () => void, ms: number) => (() => void) | void;
const defaultTimer: Timer = (f, ms) => {
  const t = setTimeout(f, ms) as unknown as { unref?: () => void };
  t.unref?.();
  return () => clearTimeout(t as unknown as ReturnType<typeof setTimeout>);
};
export function createAnswered(timer: Timer = defaultTimer, clock: () => number = Date.now) {
  let recs: Rec[] = [];
  const failures = new Map<string, string>();
  const listeners = new Set<() => void>();
  let version = 0;
  let nextId = 1;
  const changed = () => { version++; listeners.forEach((f) => f()); };
  const visible = (r: Rec, now: number) => now - r.at < APPLIED_TTL_MS && (r.settledAt === undefined || now - r.settledAt < SETTLED_GRACE_MS);
  const deadline = (r: Rec) => Math.min(r.at + APPLIED_TTL_MS, r.settledAt === undefined ? Infinity : r.settledAt + SETTLED_GRACE_MS);
  // Nothing re-renders when a record only ages out, so the store announces it. One timer waits for the earliest deadline
  // and, when it fires, for the next one; it is cancelled when no record is left. `armed` guards a callback that was
  // replaced but could not be cancelled.
  let cancel: (() => void) | void;
  let armed = 0;
  const arm = (now: number) => {
    armed++;
    cancel?.();
    cancel = undefined;
    if (!recs.length) return;
    const mine = armed;
    cancel = timer(() => {
      if (mine !== armed) return;
      cancel = undefined;
      recs = recs.filter((r) => visible(r, clock()));
      arm(clock());
      changed();
    }, Math.max(0, Math.min(...recs.map(deadline)) - now));
  };
  const put = (r: NewRec, now: number) => {
    const id = nextId++;
    recs = [...recs, { ...r, id, at: now } as Rec];
    if (r.kind === "inbox" || r.kind === "machine") failures.delete(cardId(r.repo, r.key));
    arm(now);
    changed();
    return id;
  };
  const of = <K extends Rec["kind"]>(kind: K, repo: string, now: number) => recs.filter((r): r is Extract<Rec, { kind: K }> => r.kind === kind && sameName(r.repo, repo) && visible(r, now));
  const paused = (repo: string, provider: string, server: boolean, now = Date.now()): boolean => {
    const r = of("pause", repo, now).filter((x) => x.key === provider).at(-1);
    return r ? r.to : server;
  };
  // The open records the engine data has caught up with become settled, and the older records of the same item go.
  const settle = (done: (r: Rec) => boolean, now: number) => {
    const caught = recs.filter((r) => r.settledAt === undefined && visible(r, now) && done(r));
    if (!caught.length) return;
    const newest = new Map<string, number>();
    for (const r of caught) newest.set(`${r.kind}\0${r.repo.toLowerCase()}\0${r.key}`, Math.max(r.id, newest.get(`${r.kind}\0${r.repo.toLowerCase()}\0${r.key}`) ?? 0));
    recs = recs.filter((r) => visible(r, now) && r.id >= (newest.get(`${r.kind}\0${r.repo.toLowerCase()}\0${r.key}`) ?? 0));
    for (const r of recs) if (caught.some((c) => c.id === r.id)) r.settledAt = now;
    arm(now);
    changed();
  };
  return {
    subscribe: (f: () => void) => { listeners.add(f); return () => void listeners.delete(f); },
    version: () => version,
    // A card key is `d:<decision id>` or `p:<run>:<request>`, as `inboxItems` names it.
    answer: (repo: string, key: string, now = Date.now()) => put({ repo, kind: "inbox", key }, now),
    // A provider's pause was asked for (`to` true) or lifted (`to` false).
    pause: (repo: string, provider: string, to: boolean, now = Date.now()) => put({ repo, kind: "pause", key: provider, to }, now),
    // A machine decision card was answered (its machine decision key); `drop` takes it back on a refusal, as for any record.
    answerMachine: (key: string, now = Date.now()) => put({ repo: MACHINE, kind: "machine", key }, now),
    // What a refused machine answer said, kept per machine decision key.
    failMachine(key: string, message: string) { failures.set(cardId(MACHINE, key), message); changed(); },
    failureMachine: (key: string): string | undefined => failures.get(cardId(MACHINE, key)),
    // The machine feed without the cards that have a pending answer. The badge count goes down by the cards taken out.
    overlayMachine<T extends MachineLike>(feed: T, now = Date.now()): T {
      const keys = new Set(of("machine", MACHINE, now).map((r) => r.key));
      if (!keys.size) return feed;
      const decisions = feed.decisions.filter((d) => !keys.has(d.key));
      const gone = feed.decisions.length - decisions.length;
      return gone ? { ...feed, decisions, ...(feed.badgeCount !== undefined ? { badgeCount: Math.max(0, feed.badgeCount - gone) } : {}) } : feed;
    },
    // A successful read of the machine feed: an answered card is gone from it, so its record settles. A card the feed
    // lists no more also drops the message of its refusal. Never call it with a failed read.
    settleMachine(feed: MachineLike, now = Date.now()) {
      const have = new Set(feed.decisions.map((d) => d.key));
      const prefix = `${MACHINE}\0`;
      for (const k of [...failures.keys()]) if (k.startsWith(prefix) && !have.has(k.slice(prefix.length))) failures.delete(k);
      settle((r) => r.kind === "machine" && !have.has(r.key), now);
    },
    release: (repo: string, entry: string, now = Date.now()) => put({ repo, kind: "release", key: entry }, now),
    extend: (repo: string, entry: string, until: string, now = Date.now()) => put({ repo, kind: "extend", key: entry, to: until }, now),
    // The write was refused: its record goes and the old state shows again.
    drop(id: number | undefined) {
      if (id === undefined || !recs.some((r) => r.id === id)) return;
      recs = recs.filter((r) => r.id !== id);
      arm(clock());
      changed();
    },
    // What a refused card answer said. It lives here, not in a component, so it survives leaving the For you tab.
    fail(repo: string, key: string, message: string) { failures.set(cardId(repo, key), message); changed(); },
    failure: (repo: string, key: string): string | undefined => failures.get(cardId(repo, key)),
    // The inbox without the cards that have a pending answer. Merge holds are not answered by a button, so they stay.
    overlayInbox<T extends Pick<Inbox, "decisions" | "permissions">>(repo: string, inbox: T, now = Date.now()): T {
      const keys = new Set(of("inbox", repo, now).map((r) => r.key));
      if (!keys.size) return inbox;
      return { ...inbox, decisions: inbox.decisions.filter((d) => !keys.has(decisionKey(d.id))), permissions: inbox.permissions.filter((a) => !keys.has(askKey(a))) };
    },
    // The server's Needs you model (`apm.for-you`) without the cards that have a pending answer. The item keys are the
    // same `d:` and `p:` keys. The counts and the total are counted again from the server `category` of the items left.
    overlayNeedsYou(repo: string, needsYou: ForYou["needsYou"], now = Date.now()): ForYou["needsYou"] {
      const keys = new Set(of("inbox", repo, now).map((r) => r.key));
      return keys.size ? dropNeeds(needsYou, (it) => keys.has(it.key)) : needsYou;
    },
    // Whether the provider shows as paused: the pending request wins while the server has not caught up.
    paused,
    // A provider block showing the pending Auto / Off state: Off not on the server yet is a placeholder entry by "you";
    // Auto shows no pause until the server drops the person's pause (an engine quota pause comes with the next read).
    overlayProvider<T extends { name: string; pause: RuntimeEntry | null }>(repo: string, x: T, now = Date.now()): T {
      const off = personPaused(x.pause);
      const to = paused(repo, x.name, off, now);
      if (to === off) return x;
      return { ...x, pause: to ? ({ id: `pending:${x.name}`, kind: "pause", at: new Date(now).toISOString(), by: "you", provider: x.name } as RuntimeEntry) : null };
    },
    // The runtime entries with a pending Release hidden and a pending +1 h shown.
    overlayRuntime(repo: string, entries: RuntimeEntry[], now = Date.now()): RuntimeEntry[] {
      const gone = new Set(of("release", repo, now).map((r) => r.key));
      const until = new Map(of("extend", repo, now).map((r) => [r.key, r.to]));
      if (!gone.size && !until.size) return entries;
      return entries.filter((e) => !gone.has(e.id)).map((e) => (until.has(e.id) ? { ...e, until: until.get(e.id)! } : e));
    },
    // Each takes a successful read of the engine: an answered card is gone from the inbox, the provider shows the asked
    // pause state, the entry is gone or shows the new expiry. Never call them with a failed read: it carries empty lists.
    settleInbox(repo: string, inbox: Pick<Inbox, "decisions" | "permissions"> & { error?: string | null }, now = Date.now()) {
      if (inbox.error) return;
      const have = new Set([...inbox.decisions.map((d) => decisionKey(d.id)), ...inbox.permissions.map(askKey)]);
      // A refused answer's message belongs to a card that is still there; a card gone from this repository's inbox takes it along.
      const prefix = `${repo.toLowerCase()}\0`;
      for (const k of [...failures.keys()]) if (k.startsWith(prefix) && !have.has(k.slice(prefix.length))) failures.delete(k);
      settle((r) => r.kind === "inbox" && sameName(r.repo, repo) && !have.has(r.key), now);
    },
    settlePauses(repo: string, pauses: ReadonlyMap<string, RuntimeEntry>, now = Date.now()) {
      // A pause record is the Auto / Off request: Off (`to` true) is caught up when a person's pause holds, Auto when none
      // does. The engine's own quota pause is neither: it stays or comes back in Auto.
      settle((r) => r.kind === "pause" && sameName(r.repo, repo) && personPaused(pauses.get(r.key)) === r.to, now);
    },
    // A saved threshold (the board's Done): shown over the feed until the feed reports it, and SETTLED_GRACE_MS more. A
    // feed with another value does not drop it: a read that started before the write still carries the old value.
    threshold: (repo: string, key: string, field: ThresholdField, to: number, now = Date.now()) => put({ repo, kind: "threshold", key: `${key}\0${field}`, to }, now),
    thresholdValue(repo: string, key: string, field: ThresholdField, server: number, now = Date.now()): number {
      return of("threshold", repo, now).filter((r) => r.key === `${key}\0${field}`).at(-1)?.to ?? server;
    },
    settleThresholds(repo: string, values: ReadonlyMap<string, Partial<Record<ThresholdField, number>>>, now = Date.now()) {
      settle((r) => {
        if (r.kind !== "threshold" || !sameName(r.repo, repo)) return false;
        const [key, field] = r.key.split("\0") as [string, ThresholdField];
        return values.get(key)?.[field] === r.to;
      }, now);
    },
    settleRuntime(repo: string, entries: RuntimeEntry[], error: string | null = null, now = Date.now()) {
      if (error) return;
      const byId = new Map(entries.map((e) => [e.id, e]));
      settle((r) => sameName(r.repo, repo) && ((r.kind === "release" && !byId.has(r.key)) || (r.kind === "extend" && (!byId.has(r.key) || byId.get(r.key)!.until === r.to))), now);
    },
  };
}

export const answered = createAnswered();
