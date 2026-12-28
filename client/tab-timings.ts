// Tab open timings (docs/board.md "Tab opens"). Each tab open of the board records the time from the open to the first drawn
// content, divided into three parts: the round trip of each read the open starts (RPC), the time to the first push of each
// subscription the open starts, and the render time from the last data to the first drawn content. The records stay in
// memory (the last MAX_TAB_OPENS opens) and Settings › About shows them. Each open that draws its first content also goes to
// the `onFinished` listeners: the shell sends it to the board server's log (client/useTabOpenLog.ts). The store is free of React
// so Node tests can drive it with a fake clock. It makes no request and sets no state in a tab.
import { ignore } from "../shared/ignore.mjs";

export const MAX_TAB_OPENS = 20;

// The names the opens are recorded under. They are the tab names of the board and stay in English, as in the copied diagnostics.
export const TAB = {
  reviews: "For you", agents: "Agents", tasks: "Tasks", stats: "Stats", docs: "Docs", apm: "APM",
  full: "Agents · Full flow", lite: "Agents · Lite",
} as const;
const MODES: Record<string, "full" | "lite"> = { [TAB.full]: "full", [TAB.lite]: "lite" };
// Every view of the board, for a read or a feed that only a tab body starts (the runs feed, say).
export const ALL_VIEWS = ["reviews", "agents", "tasks", "stats", "docs", "apm"] as const;
// A bound for an open that never draws (an error state keeps polling): further reads are not recorded.
const MAX_PARTS = 40;

type PartStatus = "ok" | "error" | "stalled" | "cached" | "pending";
type PartKind = "rpc" | "sub";

type Part = { kind: PartKind; name: string; startedAt: number; endedAt: number | null; status: PartStatus };
type Open = { id: number; tab: string; repo: string; view: string; cold: boolean; openedAt: number; readyAt: number | null; drawnAt: number | null; parts: Part[] };

type PartView = { name: string; ms: number | null; status: PartStatus };
export type TabOpenRecord = {
  id: number;
  tab: string;
  repo: string;
  // Null while the open has drawn no content.
  totalMs: number | null;
  // From the open to the last data that came before the content was ready (0 when all data was cached).
  lastDataMs: number | null;
  renderMs: number | null;
  rpcs: PartView[];
  // The client clock at the end of each RPC part, in the order of `rpcs` (null while a part is pending). The log send turns it
  // into `sinceEndMs` (client/tab-open-log.ts).
  rpcEnds: (number | null)[];
  subs: PartView[];
  // Agents only: which flow the open shows.
  mode: "full" | "lite" | null;
  // The first open of a tab and repository after the board loads (a later open is warm; `npm run bench:tabs` uses the same terms).
  cold: boolean;
  // `kept` when any part of the open is cached (data the board already held), else `live`.
  first: "kept" | "live";
};

// What a read or a subscription reports when it ends. A handle belongs to the open that started it: it never writes to a newer one.
export type PartHandle = { end(status?: Exclude<PartStatus, "pending">): void };
const NO_HANDLE: PartHandle = { end() {} };

export function createTabTimings(deps: { now(): number } = { now: () => performance.now() }) {
  const opens: Open[] = [];
  let current: Open | null = null;
  let lastKey: string | null = null;
  let nextId = 1;
  let version = 0;
  let cache: { version: number; records: TabOpenRecord[] } = { version: -1, records: [] };
  const listeners = new Set<() => void>();
  const finishedListeners = new Set<(r: TabOpenRecord) => void>();
  // The tab and repository pairs this board load has opened already: an open of a pair in the set is warm.
  const seen = new Set<string>();

  // A change that no one is told about (begin runs while a screen renders, where a listener must not set state).
  const touch = () => { version++; };
  const emit = () => { touch(); for (const l of [...listeners]) l(); };

  const begin = (tab: string, repo: string, view = ""): number => {
    const pair = `${tab}|${repo}`;
    const cold = !seen.has(pair);
    seen.add(pair);
    const open: Open = { id: nextId++, tab, repo, view, cold, openedAt: deps.now(), readyAt: null, drawnAt: null, parts: [] };
    opens.push(open);
    if (opens.length > MAX_TAB_OPENS) opens.shift();
    current = open;
    touch();
    return open.id;
  };

  // `views` names the views that wait for the read or the push. A read that another view starts, or that the shell starts for
  // every view (a poll of the PR list while Docs is open), is not part of this open.
  // `cached`: the read refreshes kept data that the open already draws. It is recorded as one cached part, taken before the
  // refresh can claim the name, and the refresh itself is not timed.
  const startPart = (kind: PartKind, name: string, views: readonly string[], cached = false): PartHandle => {
    const open = current;
    if (!open || open.drawnAt !== null || !views.includes(open.view)) return NO_HANDLE;
    if (cached) {
      if (!open.parts.some((p) => p.kind === kind && p.name === name) && open.parts.length < MAX_PARTS) {
        const at = deps.now();
        open.parts.push({ kind, name, startedAt: at, endedAt: at, status: "cached" });
        emit();
      }
      return NO_HANDLE;
    }
    // A subscription starts once for an open (a remount or a repeated effect finds its part).
    let part = kind === "sub" ? open.parts.find((p) => p.kind === "sub" && p.name === name && p.status === "pending") : undefined;
    if (!part) {
      if (open.parts.length >= MAX_PARTS) return NO_HANDLE;
      part = { kind, name, startedAt: deps.now(), endedAt: null, status: "pending" };
      open.parts.push(part);
    }
    const mine = part;
    return {
      end: (status = "ok") => {
        if (mine.endedAt !== null) return;
        mine.endedAt = deps.now();
        mine.status = status;
        emit();
      },
    };
  };

  const view = (p: Part): PartView => ({ name: p.name, ms: p.endedAt === null ? null : p.endedAt - p.startedAt, status: p.status });

  const record = (o: Open): TabOpenRecord => {
    let lastDataAt = o.openedAt;
    if (o.readyAt !== null) {
      for (const p of o.parts) {
        if (p.status !== "cached" && p.endedAt !== null && p.endedAt <= o.readyAt && p.endedAt > lastDataAt) lastDataAt = p.endedAt;
      }
    }
    const drawn = o.drawnAt !== null;
    return {
      id: o.id, tab: o.tab, repo: o.repo,
      mode: MODES[o.tab] ?? null,
      cold: o.cold,
      first: o.parts.some((p) => p.status === "cached") ? "kept" : "live",
      totalMs: drawn ? o.drawnAt! - o.openedAt : null,
      lastDataMs: drawn ? lastDataAt - o.openedAt : null,
      renderMs: drawn ? Math.max(0, o.drawnAt! - lastDataAt) : null,
      rpcs: o.parts.filter((p) => p.kind === "rpc").map(view),
      rpcEnds: o.parts.filter((p) => p.kind === "rpc").map((p) => p.endedAt),
      subs: o.parts.filter((p) => p.kind === "sub").map(view),
    };
  };

  return {
    // A tab open starts. `key` names the view and repository: the same key again (a re-render) starts nothing, null is a page
    // that is not a tab (Settings), where nothing is recorded.
    ensure(key: string | null, tab = "", repo = "", view = ""): void {
      if (key === lastKey) return;
      lastKey = key;
      if (key === null) { current = null; touch(); return; }
      begin(tab, repo, view);
    },
    // The board screen went away: the next entry to the same view and repository is a new open. The open that ran stays current,
    // so a development double mount (effects run, clean up and run again) still finds it and marks it.
    reset(): void {
      lastKey = null;
    },
    // An open inside a view (Agents switches between Full flow and Lite).
    begin,
    currentId: (): number | null => current?.id ?? null,
    startRpc: (name: string, views: readonly string[], cached = false): PartHandle => startPart("rpc", name, views, cached),
    startSub: (name: string, views: readonly string[]): PartHandle => startPart("sub", name, views),
    // A subscription (a shell feed) or a read (kept data) that held data when the open began: recorded as cached, when the open
    // has no part of that kind and name.
    markCached(id: number, name: string, kind: PartKind = "sub"): void {
      const open = current;
      if (!open || open.id !== id || open.drawnAt !== null) return;
      if (open.parts.some((p) => p.kind === kind && p.name === name) || open.parts.length >= MAX_PARTS) return;
      const at = deps.now();
      open.parts.push({ kind, name, startedAt: at, endedAt: at, status: "cached" });
      emit();
    },
    // The content is ready to draw (the data is in the state the tab renders).
    markReady(id: number, label?: string): void {
      const open = opens.find((o) => o.id === id);
      if (!open || open.readyAt !== null) return;
      open.readyAt = deps.now();
      if (label) open.tab = label;
      emit();
    },
    // The content is on screen.
    markDrawn(id: number): void {
      const open = opens.find((o) => o.id === id);
      if (!open || open.drawnAt !== null) return;
      open.drawnAt = deps.now();
      open.readyAt ??= open.drawnAt;
      emit();
      // Once for each open: the first mark sets drawnAt. A listener that throws never reaches the board.
      const done = record(open);
      for (const l of [...finishedListeners]) {
        try { l(done); } catch (e) { ignore("a failed listener changes nothing in the board", e); }
      }
    },
    // A listener hears each open once, when it draws its first content. An open that never draws sends nothing.
    onFinished(listener: (r: TabOpenRecord) => void): () => void {
      finishedListeners.add(listener);
      return () => { finishedListeners.delete(listener); };
    },
    // The opens, newest first. The same array until something changes (useSyncExternalStore).
    snapshot(): TabOpenRecord[] {
      if (cache.version !== version) cache = { version, records: opens.map(record).reverse() };
      return cache.records;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const tabTimings = createTabTimings();

const ms = (n: number | null) => (n === null ? "—" : `${Math.round(n)}`);
function part(p: PartView): string {
  if (p.status === "cached" || p.status === "pending") return `${p.name} ${p.status}`;
  return p.status === "ok" ? `${p.name} ${ms(p.ms)}` : `${p.name} ${p.status} ${ms(p.ms)}`;
}

// One open as text: the total and render time, and the reads and pushes. The same text is in About and in Copy diagnostics, so it
// is built from the allowlisted fields only: a label, the repository name, numbers, contract names and status words.
export function describeTabOpen(r: TabOpenRecord): string {
  const total = r.totalMs === null ? "not drawn" : `total ${ms(r.totalMs)} ms, render ${ms(r.renderMs)} ms`;
  const rpcs = r.rpcs.length ? `RPC ${r.rpcs.map(part).join(", ")}` : "RPC none";
  const subs = r.subs.length ? `first push ${r.subs.map(part).join(", ")}` : "first push none";
  return `${total}; ${rpcs}; ${subs}`;
}

export function formatTabTimingsText(records: TabOpenRecord[]): string {
  if (!records.length) return "";
  return ["Tab opens, newest first (ms):", ...records.map((r) => `- ${r.tab} · ${r.repo}: ${describeTabOpen(r)}`)].join("\n");
}
