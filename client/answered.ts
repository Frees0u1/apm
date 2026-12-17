// Button answers that change engine state (a decision, permission or question card; a provider Pause / Resume; a runtime
// Release / +1 h) are recorded here when the button is pressed and laid over the engine snapshot until the snapshot shows
// the result (or the write was refused, or it is older than the data can lag). A snapshot that still lists an answered card
// cannot bring it back. Pure and node-importable (no react-native), so test/answered.test.ts runs it. The issue and PR
// writes have their own store, client/applied.ts.
import type { Inbox, RuntimeEntry } from "../shared/panel.ts";
import { APPLIED_TTL_MS } from "./applied.ts";

type Rec =
  | { id: number; at: number; repo: string; kind: "inbox"; key: string }
  | { id: number; at: number; repo: string; kind: "pause"; key: string; to: boolean }
  | { id: number; at: number; repo: string; kind: "release"; key: string }
  | { id: number; at: number; repo: string; kind: "extend"; key: string; to: string };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
// The keys `inboxItems` gives a card (shared/panel.ts).
const decisionKey = (id: string) => `d:${id}`;
const askKey = (a: { run: string; request: string }) => `p:${a.run}:${a.request}`;

export function createAnswered() {
  let recs: Rec[] = [];
  const listeners = new Set<() => void>();
  let version = 0;
  let nextId = 1;
  const changed = () => { version++; listeners.forEach((f) => f()); };
  const live = (r: Rec, now: number) => now - r.at < APPLIED_TTL_MS;
  const put = (r: Rec extends infer R ? (R extends Rec ? Omit<R, "id" | "at"> : never) : never, now: number) => {
    const id = nextId++;
    recs = [...recs, { ...r, id, at: now } as Rec];
    changed();
    return id;
  };
  const of = <K extends Rec["kind"]>(kind: K, repo: string, now: number) => recs.filter((r): r is Extract<Rec, { kind: K }> => r.kind === kind && same(r.repo, repo) && live(r, now));
  const paused = (repo: string, provider: string, server: boolean, now = Date.now()): boolean => {
    const r = of("pause", repo, now).filter((x) => x.key === provider).at(-1);
    return r ? r.to : server;
  };
  const sweep =(done: (r: Rec) => boolean, now: number) => {
    const keep = recs.filter((r) => live(r, now) && !done(r));
    if (keep.length === recs.length) return;
    recs = keep;
    changed();
  };
  return {
    subscribe: (f: () => void) => { listeners.add(f); return () => void listeners.delete(f); },
    version: () => version,
    // A card key is `d:<decision id>` or `p:<run>:<request>`, as `inboxItems` names it.
    answer: (repo: string, key: string, now = Date.now()) => put({ repo, kind: "inbox", key }, now),
    // A provider's pause was asked for (`to` true) or lifted (`to` false).
    pause: (repo: string, provider: string, to: boolean, now = Date.now()) => put({ repo, kind: "pause", key: provider, to }, now),
    release: (repo: string, entry: string, now = Date.now()) => put({ repo, kind: "release", key: entry }, now),
    extend: (repo: string, entry: string, until: string, now = Date.now()) => put({ repo, kind: "extend", key: entry, to: until }, now),
    // The write was refused: its record goes and the old state shows again.
    drop(id: number | undefined) {
      if (id === undefined || !recs.some((r) => r.id === id)) return;
      recs = recs.filter((r) => r.id !== id);
      changed();
    },
    // The inbox without the cards that have a pending answer. Merge holds are not answered by a button, so they stay.
    overlayInbox<T extends Pick<Inbox, "decisions" | "permissions">>(repo: string, inbox: T, now = Date.now()): T {
      const keys = new Set(of("inbox", repo, now).map((r) => r.key));
      if (!keys.size) return inbox;
      return { ...inbox, decisions: inbox.decisions.filter((d) => !keys.has(decisionKey(d.id))), permissions: inbox.permissions.filter((a) => !keys.has(askKey(a))) };
    },
    // Whether the provider shows as paused: the pending request wins while the server has not caught up.
    paused,
    // A provider block showing the pending pause state: a pause not on the server yet is a placeholder entry by "you".
    overlayProvider<T extends { name: string; pause: RuntimeEntry | null }>(repo: string, x: T, now = Date.now()): T {
      const to = paused(repo, x.name, !!x.pause, now);
      if (to === !!x.pause) return x;
      return { ...x, pause: to ? ({ id: `pending:${x.name}`, kind: "pause", at: new Date(now).toISOString(), by: "you", provider: x.name } as RuntimeEntry) : null };
    },
    // The runtime entries with a pending Release hidden and a pending +1 h shown.
    overlayRuntime(repo: string, entries: RuntimeEntry[], now = Date.now()): RuntimeEntry[] {
      const gone = new Set(of("release", repo, now).map((r) => r.key));
      const until = new Map(of("extend", repo, now).map((r) => [r.key, r.to]));
      if (!gone.size && !until.size) return entries;
      return entries.filter((e) => !gone.has(e.id)).map((e) => (until.has(e.id) ? { ...e, until: until.get(e.id)! } : e));
    },
    // Forgets the records the server has caught up with: an answered card is gone from the inbox, the provider shows the
    // asked pause state, the entry is gone or shows the new expiry. Called with each live snapshot, never with a stale one
    // that still lists the card: only absence settles an answer, so an older snapshot cannot bring the card back.
    settleInbox(repo: string, inbox: Pick<Inbox, "decisions" | "permissions">, now = Date.now()) {
      const have = new Set([...inbox.decisions.map((d) => decisionKey(d.id)), ...inbox.permissions.map(askKey)]);
      sweep((r) => r.kind === "inbox" && same(r.repo, repo) && !have.has(r.key), now);
    },
    settlePauses(repo: string, providers: { name: string; paused: boolean }[], now = Date.now()) {
      const state = new Map(providers.map((p) => [p.name, p.paused]));
      sweep((r) => r.kind === "pause" && same(r.repo, repo) && state.get(r.key) === r.to, now);
    },
    settleRuntime(repo: string, entries: RuntimeEntry[], now = Date.now()) {
      const byId = new Map(entries.map((e) => [e.id, e]));
      sweep((r) => same(r.repo, repo) && ((r.kind === "release" && !byId.has(r.key)) || (r.kind === "extend" && (!byId.has(r.key) || byId.get(r.key)!.until === r.to))), now);
    },
  };
}

export const answered = createAnswered();
