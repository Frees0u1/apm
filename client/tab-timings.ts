// Tab open timings (docs/board.md "Tab opens"). Each tab open of the board records the time from the open to the first drawn
// content, divided into three parts: the round trip of each read the open starts (RPC), the time to the first push of each
// subscription the open starts, and the render time from the last data to the first drawn content. The records stay in
// memory (the last MAX_TAB_OPENS opens) and Settings › About shows them. The store is free of React so Node tests can drive
// it with a fake clock. It makes no request and sets no state in a tab: only About listens to it.

export const MAX_TAB_OPENS = 20;

// The names the opens are recorded under. They are the tab names of the board and stay in English, as in the copied diagnostics.
export const TAB = {
  reviews: "For you", agents: "Agents", tasks: "Tasks", stats: "Stats", docs: "Docs", apm: "APM",
  full: "Agents · Full flow", lite: "Agents · Lite",
} as const;
// A bound for an open that never draws (an error state keeps polling): further reads are not recorded.
const MAX_PARTS = 40;

export type PartStatus = "ok" | "error" | "stalled" | "cached" | "pending";
type PartKind = "rpc" | "sub";

type Part = { kind: PartKind; name: string; startedAt: number; endedAt: number | null; status: PartStatus };
type Open = { id: number; tab: string; repo: string; openedAt: number; readyAt: number | null; drawnAt: number | null; parts: Part[] };

export type PartView = { name: string; ms: number | null; status: PartStatus };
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
  subs: PartView[];
};

// What a read or a subscription reports when it ends. A handle belongs to the open that started it: it never writes to a newer one.
export type PartHandle = { end(status?: Exclude<PartStatus, "pending" | "cached">): void };
const NO_HANDLE: PartHandle = { end() {} };

export function createTabTimings(deps: { now(): number } = { now: () => performance.now() }) {
  const opens: Open[] = [];
  let current: Open | null = null;
  let lastKey: string | null = null;
  let nextId = 1;
  let version = 0;
  let cache: { version: number; records: TabOpenRecord[] } = { version: -1, records: [] };
  const listeners = new Set<() => void>();

  // A change that no one is told about (begin runs while a screen renders, where a listener must not set state).
  const touch = () => { version++; };
  const emit = () => { touch(); for (const l of [...listeners]) l(); };

  const begin = (tab: string, repo: string): number => {
    const open: Open = { id: nextId++, tab, repo, openedAt: deps.now(), readyAt: null, drawnAt: null, parts: [] };
    opens.push(open);
    if (opens.length > MAX_TAB_OPENS) opens.shift();
    current = open;
    touch();
    return open.id;
  };

  const startPart = (kind: PartKind, name: string): PartHandle => {
    const open = current;
    if (!open || open.drawnAt !== null) return NO_HANDLE;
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
      totalMs: drawn ? o.drawnAt! - o.openedAt : null,
      lastDataMs: drawn ? lastDataAt - o.openedAt : null,
      renderMs: drawn ? Math.max(0, o.drawnAt! - lastDataAt) : null,
      rpcs: o.parts.filter((p) => p.kind === "rpc").map(view),
      subs: o.parts.filter((p) => p.kind === "sub").map(view),
    };
  };

  return {
    // A tab open starts. `key` names the view and repository: the same key again (a re-render) starts nothing, null is a page
    // that is not a tab (Settings), where nothing is recorded.
    ensure(key: string | null, tab = "", repo = ""): void {
      if (key === lastKey) return;
      lastKey = key;
      if (key === null) { current = null; touch(); return; }
      begin(tab, repo);
    },
    // An open inside a view (Agents switches between Full flow and Lite).
    begin,
    currentId: (): number | null => current?.id ?? null,
    startRpc: (name: string): PartHandle => startPart("rpc", name),
    startSub: (name: string): PartHandle => startPart("sub", name),
    // A subscription that already holds data when the tab opens (a shell feed): recorded as cached, when the open has no part of it.
    markCached(id: number, name: string): void {
      const open = current;
      if (!open || open.id !== id || open.drawnAt !== null) return;
      if (open.parts.some((p) => p.kind === "sub" && p.name === name) || open.parts.length >= MAX_PARTS) return;
      const at = deps.now();
      open.parts.push({ kind: "sub", name, startedAt: at, endedAt: at, status: "cached" });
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
  if (!records.length) return "Tab opens: none recorded"; // eslint-disable-line apm/no-ui-literal -- the copied diagnostics are English text for a public issue, like the server's diagnostics
  return ["Tab opens, newest first (ms):", ...records.map((r) => `- ${r.tab} · ${r.repo}: ${describeTabOpen(r)}`)].join("\n");
}
