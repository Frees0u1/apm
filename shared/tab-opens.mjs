// The tab open log (docs/board.md "Tab opens"). The board client measures each tab open (client/tab-timings.ts) and sends the
// finished open to the board server, which keeps it as one JSON line in the state directory of the repository:
// tab-opens/<UTC day>.jsonl. `apm-flow stats --tabs` reads the lines back. This module is pure (no Node built-ins), so the
// server writer and the kit reader agree on the layout, the allowlist and the summary.
import { sameName, utcDay } from "./helpers.mjs";

export const TAB_OPENS_DIR = "tab-opens";
export const KEEP_DAYS = 14;
export const MAX_PER_DAY = 2000;
// The longest time a record may hold, in ms. A longer one is a stalled open, not a measure.
const MAX_MS = 600_000;
const MAX_PARTS = 40;

// The tab names the client records (client/tab-timings.ts TAB). A test keeps the two lists equal.
export const TAB_LABELS = ["For you", "Agents", "Tasks", "Stats", "Docs", "APM", "Agents · Full flow", "Agents · Lite"];
const MODES = ["full", "lite"];
const STATUSES = ["ok", "error", "stalled", "cached", "pending"];
const FIRSTS = ["kept", "live"];
const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
// A part is a read or a subscription, always named by its contract (`apm.engine.status`, `apm.for-you`). Any other word is free text.
const PART_NAME = /^apm(\.[a-z][a-z0-9-]{0,30}){1,5}$/;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

const DAY_MS = 86_400_000;

export const dayFile = (ms) => `${utcDay(ms)}.jsonl`;

// The day files (names) that are older than the keep window at `nowMs`. A name that is no day file is never listed.
export function expiredDays(names, nowMs) {
  const first = utcDay(nowMs - (KEEP_DAYS - 1) * DAY_MS);
  return names.filter((n) => DAY_FILE.test(n) && n.slice(0, 10) < first);
}

// The first day (UTC) a read since `sinceMs` must open.
export const firstDayFile = (sinceMs) => `${utcDay(sinceMs)}.jsonl`;
export const isDayFile = (name) => DAY_FILE.test(name);

const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_MS ? Math.round(v) : null);

function parts(list) {
  if (!Array.isArray(list) || list.length > MAX_PARTS) return null;
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== "object" || typeof p.name !== "string" || !PART_NAME.test(p.name) || !STATUSES.includes(p.status)) return null;
    const ms = p.ms === null || p.ms === undefined ? null : num(p.ms);
    if (p.ms !== null && p.ms !== undefined && ms === null) return null;
    out.push({ name: p.name, ms, status: p.status });
  }
  return out;
}

// The time from the end of each RPC part to the send of the record, as the client measured it (`sinceEndMs`), one entry for each
// part of `raw.rpcs`, `undefined` when the client sent none or a value out of range. The server uses it to match a part to a
// handler call (server/rpc-timings.ts). Call it on a record that sanitizeTabOpen accepted, so the two lists have the same length.
// The sanitizer never stores `sinceEndMs`, and never stores a `serverMs` that the client sent: only the server sets that field.
export const tabOpenLags = (raw) => (Array.isArray(raw?.rpcs) ? raw.rpcs.map((p) => (p && typeof p === "object" ? num(p.sinceEndMs) ?? undefined : undefined)) : []);

// One record from the client, cut to the allowlist, or null when any allowed field fails its check. Other fields are dropped.
// `repo` is the repository whose state directory takes the line: a record of another repository is refused. The server sets `at`.
export function sanitizeTabOpen(raw, repo) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.repo !== "string" || !REPO.test(raw.repo) || !sameName(raw.repo, repo)) return null;
  if (!TAB_LABELS.includes(raw.tab)) return null;
  const mode = raw.mode ?? null;
  if (mode !== null && !MODES.includes(mode)) return null;
  if (typeof raw.cold !== "boolean" || !FIRSTS.includes(raw.first)) return null;
  const totalMs = num(raw.totalMs);
  const lastDataMs = num(raw.lastDataMs);
  const renderMs = num(raw.renderMs);
  if (totalMs === null || lastDataMs === null || renderMs === null) return null;
  const rpcs = parts(raw.rpcs);
  const subs = parts(raw.subs);
  if (!rpcs || !subs) return null;
  return { tab: raw.tab, mode, repo: raw.repo, cold: raw.cold, first: raw.first, totalMs, lastDataMs, renderMs, rpcs, subs };
}

// Nearest-rank percentile of a sorted list.
const rank = (sorted, p) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];

// The server time of one open: the largest known `serverMs` of its RPC parts, or null when no part has one (a record of an older
// board has no field at all).
const serverTime = (r) => {
  const known = (r.rpcs ?? []).map((p) => p.serverMs).filter((v) => typeof v === "number");
  return known.length ? Math.max(...known) : null;
};

// p50 and p90 of totalMs per tab, with the cold, warm, kept and live counts, and the p50 and p90 of the server time of the opens
// that have one (`serverOpens` counts them). Tabs come in the order of TAB_LABELS.
export function summarizeTabOpens(records) {
  const by = new Map();
  for (const r of records) {
    if (!by.has(r.tab)) by.set(r.tab, []);
    by.get(r.tab).push(r);
  }
  const order = (t) => (TAB_LABELS.includes(t) ? TAB_LABELS.indexOf(t) : TAB_LABELS.length);
  const tabs = [...by.keys()].sort((a, b) => order(a) - order(b) || a.localeCompare(b)).map((tab) => {
    const rs = by.get(tab);
    const totals = rs.map((r) => r.totalMs).sort((a, b) => a - b);
    const servers = rs.map(serverTime).filter((v) => v !== null).sort((a, b) => a - b);
    return {
      tab,
      count: rs.length,
      p50Ms: rank(totals, 50),
      p90Ms: rank(totals, 90),
      serverP50Ms: servers.length ? rank(servers, 50) : null,
      serverP90Ms: servers.length ? rank(servers, 90) : null,
      serverOpens: servers.length,
      cold: rs.filter((r) => r.cold).length,
      warm: rs.filter((r) => !r.cold).length,
      kept: rs.filter((r) => r.first === "kept").length,
      live: rs.filter((r) => r.first === "live").length,
    };
  });
  return { count: records.length, tabs };
}
