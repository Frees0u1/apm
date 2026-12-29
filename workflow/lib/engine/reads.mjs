// Local `apm-flow engine` and `decide` commands. Each returns { out } to print and throws an Error (exit 1;
// `usage: true` exits 2) when there is nothing to show, so the CLI only prints. The supervisor works from these
// instead of reading the state directory by hand.
import { readSession } from "../supervisor-session.mjs";
import { formatDenials, formatMissing } from "../denial-shape.mjs";
import { quiesceCommand } from "../quiesce-cli.mjs";
import { attentionRuns, formatAsks, formatDecision, formatEngineStatus, formatRun, queuedList } from "./cli.mjs";
import * as decisions from "./decisions.mjs";
import { heldFilings } from "./filings.mjs";
import { isPinned, liveRunSet, newestFirst, pendingPermissions, slimRun } from "./panel.mjs";
import { listRuns, readRun, RUN_STATES } from "./runs.mjs";
import { listBindings } from "./implementers.mjs";
import * as signals from "./signals.mjs";
import { stateOf } from "./state/index.mjs";
import { formatRange } from "./state/common.mjs";
import { readOnlyDoc, readOnlyState } from "./state/files.mjs";
import { formatMergeQueue, queueView } from "./merge-queue.mjs";
import { updateActivity } from "./state/activity.mjs";
import { lineAt, lineBrief, lineEvents } from "./history.mjs";


// `quiesce` is no read: it is here so the CLI prints and exits like the others (the marker, quiesce-cli.mjs).
export const ENGINE_READS = ["status", "runs", "asks", "run", "signals", "line", "quiesce", "rebuild-line", "merge-queue"];
const ENDED = ["recorded", "cancelled", "failed"];
const json = (v) => JSON.stringify(v, null, 2);
const fail = (message, usage = false) => Object.assign(new Error(message), { usage });

// `decide show <id>`: one decision, open or answered.
export function showDecision(dir, id, asJson) {
  if (!id) throw fail("<id> is required", true);
  const d = decisions.readDecision(stateOf(dir), id);
  if (!d) throw fail(`no decision ${id}`);
  return { out: asJson ? json(d) : formatDecision(d) };
}

const DEFAULT_PAGE = 50;
function parseSinceBound(since, now) {
  if (since === null || since === undefined) return null;
  const lower = /^\d+h$/.test(since) ? now - Number.parseInt(since, 10) * 3600_000 : Date.parse(since);
  if (Number.isNaN(lower)) throw fail(`--since: not an ISO time or <n>h: ${since}`);
  return lower;
}
function parsePageLimit(limit) {
  const size = limit === null || limit === undefined ? DEFAULT_PAGE : Number(limit);
  if (!Number.isInteger(size) || size < 1) throw fail(`--limit: not a positive integer: ${limit}`);
  return size;
}

// `engine runs --rows`: one page of the Runs list's rows the panel leaves out (so never the live or attention runs the panel
// always carries), newest admitted first, as the panel's slim rows. since: an ISO time or `24h`, the window's lower bound;
// before: a run id, the page starts after it (the panel's runsCursor, then the last row of the previous page); limit: rows.
// A `before` that names no run in the paging read restarts at the first page with `restarted: true`, so the client drops
// its old pages (the run left the page set or storage); a missing `before` reads the first page. Order is admitted time
// descending, then run id descending (`newestFirst`).
export function runRows(runs, { since, before, limit, now }) {
  const lower = parseSinceBound(since, now);
  const size = parsePageLimit(limit);
  // The cursor is found among all runs: it may have become live or left the window since the previous page, so the page
  // is read from the full sorted list and the anchor stays in place across state changes.
  const sorted = [...runs].sort(newestFirst);
  let from = 0;
  let restarted = false;
  if (before !== null) {
    const at = sorted.findIndex((r) => r.run === before);
    if (at === -1) restarted = true;
    else from = at + 1;
  }
  const list = sorted.slice(from).filter((r) => !isPinned(r) && (lower === null || Date.parse(r.times?.updated || r.times?.admitted) >= lower));
  const page = list.slice(0, size);
  return { runs: page.map((r) => slimRun(r, null)), more: list.length - page.length, cursor: page.at(-1)?.run ?? null, restarted };
}

// `engine runs --rows --attention`: one page of the attention rows only (the runs
// `attentionRuns` selects), from the live run set, in the same order. Pinned runs
// are attention by definition here, so they are kept, not left out.
export function attentionRunRows(runs, { before, limit }) {
  const size = parsePageLimit(limit);
  const sorted = [...runs].filter((r) => attentionRuns([r]).length > 0).sort(newestFirst);
  let from = 0;
  let restarted = false;
  if (before !== null) {
    const at = sorted.findIndex((r) => r.run === before);
    if (at === -1) restarted = true;
    else from = at + 1;
  }
  const page = sorted.slice(from, from + size);
  return { runs: page.map((r) => slimRun(r, null)), more: sorted.length - from - page.length, cursor: page.at(-1)?.run ?? null, restarted };
}

// Reads one page for `engine runs --rows` (and `engine serve` op `runs`) without JSON round-tripping.
// The existing CLI form scans the full registry so a recently updated run admitted on an earlier day is never omitted.
// When `recentDays` is set with `since`, reads only the index plus day folders from `utcDay(lower)` onward (matching
// `panelState`), widening to the full registry only when `before` names a run outside that narrowed set.
export function readRunRows(dir, { attention = false, since = null, before = null, limit = null, recentDays = false, now = Date.now() } = {}) {
  if (attention) return attentionRunRows(liveRunSet(stateOf(dir)), { before, limit });
  const lower = parseSinceBound(since, now);
  parsePageLimit(limit);
  const state = stateOf(dir);
  let runs = recentDays && lower !== null ? listRuns(state, { since: lower }) : listRuns(state);
  if (recentDays && lower !== null && before !== null && !runs.some((r) => r.run === before)) {
    runs = listRuns(state);
  }
  return runRows(runs, { since, before, limit, now });
}

// The queue view (merge-queue.mjs queueView) over the read-only record file, with nothing folded, migrated, locked or
// written. It reads no event log, also no legacy log. JSON `null` is no record yet.
export function readQueueView(dir, now = Date.now()) {
  const state = { doc: (name) => ({ get: (fallback) => readOnlyDoc(dir, name) ?? fallback }) };
  return queueView(state, now);
}

// `engine status|runs|asks|run|signals|merge-queue` (no subcommand is status). args: { flag, option, positional }.
export function engineRead(sub, dir, { flag, option, positional }, usageLine) {
  if (sub === "merge-queue") {
    // Local files only: no GitHub, no run registry, no panel. The board reads it apart from the full panel.
    const view = readQueueView(dir);
    return { out: flag("--json") ? json(view) : view ? formatMergeQueue(view) : "no merge queue record" };
  }
  if (sub === "quiesce") return quiesceCommand(dir, { flag, option });
  if (sub === "rebuild-line") {
    if (positional(2).length) throw fail("apm-flow engine rebuild-line", true);
    const result = updateActivity(dir, { rebuild: true });
    if (result === "published") return { out: "Rebuilt line/activity.json and line/hot.json" };
    if (result === "busy") throw fail("BUSY: another writer holds line/writer.lock. Try again.", true);
    if (result === "newer") throw fail("A newer activity format is present. Use an apm-flow version that supports it.");
    if (result === "unsupported") throw fail("The activity projection requires local file identities and OS locking.");
    throw fail("The activity sources changed during the rebuild. Try again.");
  }
  if (sub === "runs") {
    const all = flag("--all");
    const states = option("--state", null)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
    const bad = states?.filter((s) => !RUN_STATES.includes(s)) ?? [];
    if (bad.length || (states && !states.length)) throw fail(`unknown run state ${bad.join(", ") || "(none given)"}; valid: ${RUN_STATES.join(", ")}`);
    // --rows pages the whole registry: it ignores --all and --state. --rows --attention
    // pages the attention rows only, from the live run set (the index plus the card
    // facts, no history read), in the same order. flag() and option() are read-only
    // views over one parse, so a second read gives the same value.
    const rows = flag("--rows");
    const attention = flag("--attention");
    const recentDays = flag("--recent-days");
    if (attention && !rows) throw fail(`--attention: needs --rows`, true);
    if (recentDays && !rows) throw fail(`--recent-days: needs --rows`, true);
    if (rows) return { out: json(readRunRows(dir, { attention, recentDays, since: option("--since", null), before: option("--before", null), limit: option("--limit", null), now: Date.now() })) };
    // Without --all or --state only live, unrouted and today's runs are read (the index plus the last day folder).
    const runs = listRuns(stateOf(dir), states || all ? {} : { since: Date.now() - 24 * 3600_000 }).filter((r) => states ? states.includes(r.state) : all || !ENDED.includes(r.state) || attentionRuns([r]).length);
    // --all reads the whole history, so the text says which days that is; --json stays an array unless --range asks for the envelope.
    const range = all ? stateOf(dir).range() : null;
    if (flag("--json")) return { out: json(range && flag("--range") ? { range, runs } : runs) };
    const text = runs.length ? runs.map((r) => formatRun(r)).join("\n") : "no runs";
    return { out: range ? `${text}\n${formatRange(range)}` : text };
  }
  if (sub === "asks") {
    const asks = pendingPermissions(listRuns(stateOf(dir)), readSession(dir), listBindings(stateOf(dir)), heldFilings(stateOf(dir))).sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
    return { out: flag("--json") ? json(asks) : formatAsks(asks) };
  }
  if (sub === "run") {
    const id = positional(2)[0];
    const r = id ? readRun(stateOf(dir), id) : null;
    if (!r) throw fail(id ? `no run ${id}` : usageLine, !id);
    const events = stateOf(dir).events.read({ run: id });
    if (flag("--json")) return { out: json({ run: r, events }) };
    // The denials of the broker and the `missing` list of a follow-up report, each only when not empty.
    const refused = [
      ...(r.denials?.length ? [`  denials: ${formatDenials(r.denials)}`] : []),
      ...formatMissing(r.missing),
    ];
    return { out: `${[formatRun(r), ...refused].join("\n")}\n${events.map((e) => `  ${e.at} ${e.kind}${e.to ? ` ${e.from ?? "-"} -> ${e.to}` : ""}${e.note ? ` (${e.note})` : ""}${e.by ? ` by ${e.by}` : ""}`).join("\n")}` };
  }
  // `engine line --at <iso>` the line at a time; `engine line --events [--since <iso>] [--issue <n>] [--since-merge <pr>]` its events.
  // Both read through the read-only state, so the directory is left as it is. Always JSON.
  if (sub === "line") {
    const num = (name) => {
      const v = option(name, null);
      if (v === null) return null;
      if (!/^[1-9]\d*$/.test(v)) throw fail(`${name}: not a positive integer: ${v}`, true);
      return Number(v);
    };
    const time = (name) => {
      const v = option(name, null);
      if (v !== null && Number.isNaN(Date.parse(v))) throw fail(`${name}: not an ISO time: ${v}`, true);
      return v;
    };
    const source = readOnlyState(dir);
    if (flag("--brief")) {
      if (flag("--events") || ["--at", "--since", "--since-merge"].some((n) => option(n, null) !== null)) throw fail(usageLine, true);
      const issue = num("--issue");
      if (issue === null) throw fail(usageLine, true);
      return { out: json(lineBrief(source, { issue })) };
    }
    if (flag("--events")) {
      if (option("--at", null) !== null) throw fail(usageLine, true);
      return { out: json(lineEvents(source, { since: time("--since"), issue: num("--issue"), sinceMerge: num("--since-merge") })) };
    }
    const at = time("--at");
    if (at === null || option("--since", null) !== null || option("--issue", null) !== null || option("--since-merge", null) !== null) throw fail(usageLine, true);
    return { out: json(lineAt(source, at)) };
  }
  if (sub === "signals") {
    const sigs = flag("--all") ? signals.allSignals(stateOf(dir)) : signals.pendingSignals(stateOf(dir));
    return { out: flag("--json") ? json(sigs) : sigs.length ? sigs.map((x) => `${x.key}  ${x.text}${x.ack ? ` (acked by ${x.ack.by ?? "-"})` : ""}`).join("\n") : "no pending signals" };
  }
  const runs = listRuns(stateOf(dir));
  const queued = queuedList(dir);
  return { out: flag("--json") ? json({ health: stateOf(dir).health.get(), runs: runs.length, attention: attentionRuns(runs), queued, signals: signals.pendingSignals(stateOf(dir)).length, decisions: decisions.openDecisions(stateOf(dir)) }) : formatEngineStatus(dir, runs) };
}
