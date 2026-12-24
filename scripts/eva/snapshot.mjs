// Eva delivery snapshot: an offline, read-only, bounded read of the engine's run records, decision records,
// `merged` events, `implementer.event` records, allowlisted intervention events and privacy-safe broker permission
// facts for one fixed UTC window,
// written as one versioned JSON document (workflow/spec/report.md, "Delivery snapshot").
// It imports no engine code: it never migrates, locks or writes the state directory.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBudget, DEFAULT_LIMITS, resolveLimits } from "./budget.mjs";
import { utcDay as dayOf } from "../../shared/helpers.mjs";

export const SNAPSHOT_VERSION = 1;
export { DEFAULT_LIMITS };
const SNAPSHOT_LIMITS = ["maxBytes", "maxFileBytes", "maxRecords"];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const EVENT_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LEGACY_EVENTS = ["events.1.jsonl", "events.jsonl"];
// The field patterns are shared with the sample format (scripts/eva/sample.mjs).
export const ID = /^[\w.:-]{1,64}$/;
export const KEY = /^(?!\/)(?![A-Za-z]:)(?!.*:\/)(?!.*\.\.)[\w.:/@-]{1,120}$/;
const MODEL = /^(?!\/)(?![A-Za-z]:)(?!.*:\/)(?!.*\.\.)[\w.:/-]{1,64}$/;
export const SHA = /^[0-9a-f]{7,40}$/;
export const REPO = /^[\w.-]{1,64}\/[\w.-]{1,100}$/;
export const SAFE_PATH = /^(?![/~])(?!.*(^|\/)\.\.(\/|$))[\w.@+/-]{1,200}$/;
const MAX_FILES_PER_PR = 200;
const MAX_IDS_PER_EVENT = 200;

export const INTERVENTION_EVENT_KINDS = [
  "decision",
  "decision.answer",
  "decision.reopened",
  "decision.applied",
  "decision.dismissed",
  "permission",
  "permission.answer",
  "permission.resolved",
  "permission.timeout",
  "stall",
  "stall.cleared",
  "stall.resolved",
  "run.retry",
];
const INTERVENTION_EVENT_SET = new Set(INTERVENTION_EVENT_KINDS);
export const PERMISSION_EVENT_KINDS = ["permission", "permission.answer", "permission.resolved", "permission.timeout"];
const PERMISSION_EVENT_SET = new Set(PERMISSION_EVENT_KINDS);
// A broker rule is kept only as `<class>:<id>`: the id is words joined by one space or one slash, so no word starts
// with `/` or `~` and no `..` or `:/` appears. A configured rule with a glob (`command npm view *`) does not match.
const RULE = /^(invariant|rule|manifest|policy|needs|kit):((?!.*\.\.)(?!.*:\/)[\w.:@-]+(?:[ /][\w.:@-]+)*)$/;
const MAX_RULE_LENGTH = 120;
// A rule from the maintainer's config is `rule:command <words>` or `rule:mcp <server>/<tool>` (workflow/lib/rules.mjs,
// matches()). Its text can name hosts or paths, so it becomes the fixed `rule:configured`. A kit rule keeps its name.
const CONFIGURED_RULE = /^rule:(?:command|mcp) /;
// A deny shape (workflow/lib/denial-shape.mjs) is kept only when it follows the grammar of the normalizer: one
// `mcp <server>/<tool>`, or at most 4 parts joined by ` && `. A part is `unrecognized command (<cap>)`,
// `shell redirect`, or a program word and at most 2 lower-case subcommand or flag words (`git push --force`). A word
// has no dot and no slash and starts with a letter after any dashes. The pattern is local: the snapshot imports no
// engine module.
const MCP_SHAPE = /^mcp [\w.-]{1,64}\/[\w.-]{1,64}$/;
const SHAPE_FIXED = /^(?:unrecognized command \([a-z-]{1,24}\)|shell redirect)$/;
const SHAPE_HEAD = /^[A-Za-z][\w-]{0,23}$/;
const SHAPE_ARG = /^-{0,2}[a-z][a-z0-9-]{0,23}$/;
const MAX_SHAPE_PARTS = 4;
const MAX_SHAPE_LENGTH = 120;
const RESOLUTION_EXACT = new Set(["broker", "paseo", "waiting", "vanished", "archived", "covered"]);
const DECISION_STATUSES = new Set(["open", "answered", "applied", "dismissed", "superseded"]);

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);

export function parseInstant(v) {
  if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) <= 8.64e15 ? v : null;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}
const list = (dir) => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return null;
  }
};

const newCoverage = () => ({ files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 });

const field = (cov, v, re) => {
  if (v == null) return null;
  if (typeof v === "string" && re.test(v)) return v;
  cov.nulled++;
  return null;
};
const time = (cov, v) => {
  if (v == null) return null;
  const ms = parseInstant(v);
  if (ms == null) {
    cov.nulled++;
    return null;
  }
  return new Date(ms).toISOString();
};

function projectRun(rec, cov) {
  const admitted = parseInstant(rec.times?.admitted);
  const run = typeof rec.run === "string" && ID.test(rec.run) ? rec.run : null;
  if (!run || admitted == null) return null;
  const t = rec.times ?? {};
  const f = rec.result?.findings;
  const findings = Array.isArray(f) ? f.length : Number.isSafeInteger(f) && f >= 0 ? f : null;
  return {
    admittedMs: admitted,
    updated: typeof t.updated === "string" ? t.updated : "",
    out: {
      run,
      role: field(cov, rec.role, ID),
      phase: field(cov, rec.phase, ID),
      attempt: Number.isSafeInteger(rec.attempt) && rec.attempt >= 0 ? rec.attempt : null,
      state: field(cov, rec.state, ID),
      ref: { issue: posInt(rec.ref?.issue), pr: posInt(rec.ref?.pr) },
      profile: field(cov, rec.profile, MODEL),
      provider: field(cov, rec.provider, MODEL),
      model: field(cov, rec.model, MODEL),
      times: {
        admitted: new Date(admitted).toISOString(),
        started: time(cov, t.started),
        ended: time(cov, t.ended),
        reported: time(cov, t.reported),
        updated: time(cov, t.updated),
      },
      result: { status: field(cov, rec.result?.status, ID), findings, head: field(cov, rec.result?.head, SHA) },
    },
  };
}

// A size or domain label: kept when it is a short ID, "unknown" when it is missing, and "unknown" plus a nulled count when invalid.
const label = (cov, v) => field(cov, v, ID) ?? "unknown";
// An origin: human or generated is kept, a missing value is unknown, any other value is "other" and counts as nulled.
function originOf(v, cov) {
  if (v == null || v === "unknown") return "unknown";
  if (v === "human" || v === "generated") return v;
  cov.nulled++;
  return "other";
}

function projectMerged(rec, cov) {
  const at = parseInstant(rec.at);
  const pr = posInt(rec.pr);
  if (at == null || pr == null) return null;
  const files = [];
  if (Array.isArray(rec.files)) {
    for (const x of rec.files) {
      if (typeof x === "string" && SAFE_PATH.test(x)) {
        if (files.length < MAX_FILES_PER_PR) files.push(x);
        else cov.truncated++;
      } else cov.nulled++;
    }
  }
  return {
    atMs: at,
    out: {
      pr,
      issue: posInt(rec.issue),
      sha: field(cov, rec.sha, SHA),
      base: field(cov, rec.base, MODEL),
      at: new Date(at).toISOString(),
      files: files.sort(),
      origin: originOf(rec.origin, cov),
      domain: label(cov, rec.domain),
      size: label(cov, rec.size),
    },
  };
}

function failureHash(key) {
  if (typeof key !== "string" || !key.startsWith("ci-fix:")) return null;
  const sep = key.indexOf(":", 7);
  if (sep < 0) return null;
  const part = key.slice(sep + 1);
  if (!part) return null;
  return crypto.createHash("sha256").update(part).digest("hex").slice(0, 16);
}

function projectCiEvent(rec, cov) {
  const at = parseInstant(rec.at);
  const issue = posInt(rec.issue);
  const head = field(cov, rec.head, SHA);
  const failures = failureHash(rec.key);
  if (failures == null && rec.key != null) cov.nulled++;
  if (at == null || issue == null || head == null || failures == null) return null;
  const pr = posInt(rec.pr);
  if (pr == null && rec.pr != null) cov.nulled++;
  return {
    atMs: at,
    out: {
      at: new Date(at).toISOString(),
      issue,
      pr,
      head,
      failures,
    },
  };
}

function projectImplementerEvent(rec, cov) {
  const at = parseInstant(rec.at);
  const issue = posInt(rec.issue);
  const event = field(cov, rec.event, ID);
  if (at == null || issue == null || event == null) return null;
  const pr = posInt(rec.pr);
  if (pr == null && rec.pr != null) cov.nulled++;
  return {
    atMs: at,
    out: {
      at: new Date(at).toISOString(),
      issue,
      pr,
      event,
    },
  };
}

function readRuns(dir, win, b, cov) {
  const root = path.join(dir, "runs");
  const names = list(root);
  if (!names) {
    cov.missing++;
    return [];
  }
  const files = [];
  const lo = dayOf(win.since - (win.until - win.since));
  const hi = dayOf(win.until);
  const archives = [];
  for (const n of names) {
    if (DAY.test(n)) {
      if (n < lo || n > hi) continue;
      for (const f of list(path.join(root, n)) ?? []) if (f.endsWith(".json")) files.push(path.join(root, n, f));
    } else if (n.endsWith(".json") && n !== "active.json") files.push(path.join(root, n));
  }
  for (const f of list(path.join(root, "_migrating")) ?? []) if (f.endsWith(".json")) files.push(path.join(root, "_migrating", f));
  for (const f of list(path.join(root, "archive")) ?? []) {
    const day = f.slice(0, -".json".length);
    if (f.endsWith(".json") && DAY.test(day) && day >= lo && day <= hi) archives.push(path.join(root, "archive", f));
  }
  const by = new Map();
  // Precedence is explicit, not read-order: the newer `times.updated` wins; on a tie a day copy wins over an archive copy.
  const add = (rec, fromArchive) => {
    const p = isObject(rec) ? projectRun(rec, cov) : null;
    if (!p) {
      cov.invalid++;
      return;
    }
    if (p.admittedMs >= win.until) {
      cov.afterCutoff++;
      return;
    }
    if (p.admittedMs < win.since - (win.until - win.since)) return;
    p.fromArchive = fromArchive;
    const old = by.get(p.out.run);
    if (!old || p.updated > old.updated || (p.updated === old.updated && old.fromArchive && !fromArchive)) by.set(p.out.run, p);
  };
  for (const file of files) {
    const text = b.read(file, cov);
    if (text == null) continue;
    if (!b.take(cov)) break;
    let rec;
    try {
      rec = JSON.parse(text);
    } catch {
      cov.invalid++;
      continue;
    }
    add(rec, false);
  }
  archive: for (const file of archives) {
    const text = b.read(file, cov);
    if (text == null) continue;
    let env;
    try {
      env = JSON.parse(text);
    } catch {
      cov.invalid++;
      continue;
    }
    if (!isObject(env) || !isObject(env.runs)) {
      cov.invalid++;
      continue;
    }
    for (const rec of Object.values(env.runs)) {
      if (!b.take(cov)) break archive;
      add(rec, true);
    }
  }
  return [...by.values()]
    .sort((x, y) => x.admittedMs - y.admittedMs || (x.out.run < y.out.run ? -1 : x.out.run > y.out.run ? 1 : 0))
    .map((p) => p.out);
}

function classifyResolution(v) {
  if (v == null) return null;
  if (typeof v !== "string") return "other";
  if (/^maintainer:(deny|once|always|answer)$/.test(v)) return "maintainer";
  if (/^supervisor:(deny|once|always|answer)$/.test(v)) return "supervisor";
  if (RESOLUTION_EXACT.has(v)) return v;
  return "other";
}

function classifyReason(v) {
  if (v == null) return null;
  if (typeof v !== "string") return "other";
  const s = v.toLowerCase();
  if (/\bby\s+hand\b/.test(s)) return "manual-retry";
  if (/\b(retry|retried)\b/.test(s)) {
    if (/\bby\s+engine\b/.test(s)) return "auto";
    if (/\bby\s+\S/.test(s)) return "manual-retry";
    return "retry";
  }
  if (/\bmoved\s+to\b.*\bby\s+\S/.test(s)) {
    return /\bby\s+engine\b/.test(s) ? "auto" : "manual-retry";
  }
  if (/\b(maintainer|human|reply)\b/.test(s)) return "maintainer";
  if (/\b(supervisor)\b/.test(s)) return "supervisor";
  if (/\b(quota)\b/.test(s)) return "quota";
  if (/\b(session|provider|reconciled|compare|update-branch|usable|new head|auto)\b/.test(s)) return "auto";
  if (/\b(closed|merged|superseded|given up|skipped|drop|gone|lifted|dismissed)\b/.test(s)) return "closed";
  if (/\b(orphan)\b/.test(s)) return "orphan";
  if (/\b(timeout|timed out)\b/.test(s)) return "timeout";
  if (/\b(no report|report)\b/.test(s)) return "no-report";
  if (/\b(merge|conflict)\b/.test(s)) return "merge";
  return "other";
}

function classifyActor(ans) {
  if (!isObject(ans)) return "unknown";
  if (ans.fromAgent === true) return "agent";
  if (typeof ans.by === "string") {
    const by = ans.by.trim();
    if (by === "engine") return "engine";
    if (by.length > 0) return "person";
  }
  return "unknown";
}

function allowlistIds(raw, cov) {
  const out = [];
  for (const x of raw) {
    if (typeof x === "string" && ID.test(x)) {
      if (out.length < MAX_IDS_PER_EVENT) out.push(x);
      else cov.truncated++;
    } else cov.nulled++;
  }
  return [...new Set(out)].sort();
}

function projectEvent(rec, cov) {
  const at = parseInstant(rec.at);
  if (at == null || typeof rec.kind !== "string" || !INTERVENTION_EVENT_SET.has(rec.kind)) return null;
  const ids = rec.kind === "decision.dismissed" && Array.isArray(rec.ids) ? allowlistIds(rec.ids, cov) : null;
  const supersedes = rec.kind === "decision" && Array.isArray(rec.supersedes) ? allowlistIds(rec.supersedes, cov) : null;
  const rawOption = rec.option ?? rec.answer ?? (rec.kind === "permission" && rec.decision === "pending" ? "pending" : null);
  return {
    atMs: at,
    out: {
      kind: rec.kind,
      at: new Date(at).toISOString(),
      id: field(cov, rec.id ?? rec.request, ID),
      ...(ids ? { ids } : {}),
      ...(supersedes ? { supersedes } : {}),
      key: field(cov, rec.key, KEY),
      run: field(cov, rec.run, ID),
      issue: posInt(rec.issue),
      pr: posInt(rec.pr),
      target: field(cov, rec.target, ID),
      decisionKind: field(cov, rec.decisionKind, ID),
      option: field(cov, rawOption, ID),
      resolutionClass: classifyResolution(rec.resolution),
      reasonClass: classifyReason(rec.why ?? rec.reason),
    },
  };
}

function safePart(p) {
  if (SHAPE_FIXED.test(p)) return true;
  const words = p.split(" ");
  return words.length <= 3 && SHAPE_HEAD.test(words[0]) && words.slice(1).every((w) => SHAPE_ARG.test(w));
}

function safeShape(v) {
  if (typeof v !== "string" || !v || v.length > MAX_SHAPE_LENGTH || v.includes("..")) return false;
  if (MCP_SHAPE.test(v)) return true;
  const parts = v.split(" && ");
  return parts.length <= MAX_SHAPE_PARTS && parts.every(safePart);
}

// The rule of a permission event as { key, class }: one of the six classes, else "other" (counted as nulled).
function ruleOf(v, cov) {
  if (v == null) return { key: null, class: null };
  if (typeof v === "string" && CONFIGURED_RULE.test(v)) return { key: "rule:configured", class: "rule" };
  const m = typeof v === "string" && v.length <= MAX_RULE_LENGTH ? RULE.exec(v) : null;
  if (m) return { key: v, class: m[1] };
  cov.nulled++;
  return { key: "other", class: "other" };
}

// A bounded field: kept when `ok(v)`, null when missing, and null plus a nulled count otherwise.
const checked = (cov, v, ok) => {
  if (v == null) return null;
  if (ok(v)) return v;
  cov.nulled++;
  return null;
};

const isTier = (t) => Number.isSafeInteger(t) && t >= 0 && t <= 3;

// A broker permission fact. It never reads `subject`: only a `permission` deny keeps its normalized `shape`, and only
// when the shape matches the safe pattern and the event has a tier. Older engines wrote the raw command on deny events
// and added `tier` only after they normalized the subject, so a deny event with no tier can hold a raw command.
function projectPermissionEvent(rec, cov) {
  const at = parseInstant(rec.at);
  if (at == null || !PERMISSION_EVENT_SET.has(rec.kind)) return null;
  const rule = ruleOf(rec.rule, cov);
  const deny = rec.kind === "permission" && rec.decision === "deny";
  let shape = null;
  if (deny && rec.subject != null) {
    if (isTier(rec.tier) && safeShape(rec.subject)) shape = rec.subject;
    else cov.nulled++;
  }
  return {
    atMs: at,
    out: {
      at: new Date(at).toISOString(),
      kind: rec.kind,
      run: field(cov, rec.run, ID),
      role: field(cov, rec.role, ID),
      provider: field(cov, rec.provider, MODEL),
      issue: posInt(rec.issue),
      request: field(cov, rec.request ?? rec.id, ID),
      decision: field(cov, rec.decision, ID),
      answer: field(cov, rec.answer, ID),
      ruleKey: rule.key,
      ruleClass: rule.class,
      tier: checked(cov, rec.tier, isTier),
      again: rec.again === true,
      waitMs: checked(cov, rec.waitMs, (w) => Number.isSafeInteger(w) && w >= 0),
      resolutionClass: classifyResolution(rec.resolution),
      grant: (typeof rec.grant === "string" && rec.grant !== "") || (typeof rec.rule === "string" && /^grant:[\w.:-]+$/.test(rec.rule)),
      shape,
    },
  };
}

function projectDecision(rec, win, cov) {
  const id = typeof rec.id === "string" && ID.test(rec.id) ? rec.id : null;
  const at = parseInstant(rec.at);
  if (!id || at == null) return null;
  if (at >= win.until) return { afterCutoff: true };
  let status = typeof rec.status === "string" && DECISION_STATUSES.has(rec.status) ? rec.status : null;
  if (rec.status != null && status == null) cov.nulled++;
  const rawClosed = rec.closedAt ?? rec.dismissed?.at ?? null;
  const closedMs = rawClosed != null ? parseInstant(rawClosed) : null;
  if (rawClosed != null && closedMs == null) cov.nulled++;
  const rawAns = isObject(rec.answer) ? rec.answer : null;
  const ansMs = rawAns?.at != null ? parseInstant(rawAns.at) : null;
  if (rawAns?.at != null && ansMs == null) cov.nulled++;

  // Clamp post-cutoff answers and closures so nothing after `until` leaks into the snapshot.
  const closedInWindow = closedMs != null && closedMs < win.until;
  const ansInWindow = rawAns != null && (ansMs == null || ansMs < win.until);
  if (!ansInWindow && (status === "answered" || status === "applied")) status = "open";
  if (!closedInWindow && (status === "dismissed" || status === "superseded")) status = "open";

  const answer = ansInWindow
    ? {
      option: field(cov, rawAns.option, ID),
      at: ansMs != null ? new Date(ansMs).toISOString() : null,
      actor: classifyActor(rawAns),
    }
    : null;
  const closedAt = closedInWindow ? new Date(closedMs).toISOString() : null;
  const supersededBy = closedInWindow ? field(cov, rec.supersededBy, ID) : null;
  const sortStamp = closedAt ?? answer?.at ?? new Date(at).toISOString();
  return {
    afterCutoff: false,
    atMs: at,
    closedMs: closedInWindow ? closedMs : null,
    ansMs: ansInWindow ? ansMs : null,
    sortStamp,
    out: {
      id,
      kind: field(cov, rec.kind, ID),
      key: field(cov, rec.key, KEY),
      target: field(cov, rec.target, ID),
      ref: { issue: posInt(rec.ref?.issue), pr: posInt(rec.ref?.pr) },
      status,
      at: new Date(at).toISOString(),
      closedAt,
      supersededBy,
      answer,
    },
  };
}

function readDecisions(dir, win, b, cov) {
  const root = path.join(dir, "decisions");
  const names = list(root);
  if (!names) {
    cov.missing++;
    return [];
  }
  const files = names.filter((n) => n.endsWith(".json")).map((n) => path.join(root, n));
  const lookback = win.since - (win.until - win.since);
  const by = new Map();
  for (const file of files) {
    const text = b.read(file, cov);
    if (text == null) continue;
    if (!b.take(cov)) break;
    let rec;
    try {
      rec = JSON.parse(text);
    } catch {
      cov.invalid++;
      continue;
    }
    const p = isObject(rec) ? projectDecision(rec, win, cov) : null;
    if (!p) {
      cov.invalid++;
      continue;
    }
    if (p.afterCutoff) {
      cov.afterCutoff++;
      continue;
    }
    const inRange = p.atMs >= lookback
      || (p.closedMs != null && p.closedMs >= win.since)
      || (p.ansMs != null && p.ansMs >= win.since)
      || p.out.status === "open";
    if (!inRange) continue;
    const old = by.get(p.out.id);
    if (!old || p.sortStamp > old.sortStamp) by.set(p.out.id, p);
  }
  return [...by.values()]
    .sort((x, y) => x.atMs - y.atMs || (x.out.id < y.out.id ? -1 : x.out.id > y.out.id ? 1 : 0))
    .map((p) => p.out);
}

// Takes one record for a permission line, before the line goes to either array, and adds its projection to `permBy`.
// False when the record limit is reached.
function addPermission(ev, toEvents, { win, take, cov, permCov, permBy }) {
  if (!take(permCov)) return false;
  if (toEvents) cov.records++;
  const p = projectPermissionEvent(ev, permCov);
  if (!p) permCov.invalid++;
  else if (p.atMs >= win.until) permCov.afterCutoff++;
  else if (p.atMs >= win.since) {
    const key = JSON.stringify(p.out);
    permBy.set(key, { atMs: p.atMs, key, out: p.out });
  }
  return true;
}

// Sorts by `at`, then by the canonical JSON.
const byAtKey = (x, y) => x.atMs - y.atMs || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0);

// A permission line goes to `permissionEvents` and, unless it is a routine broker approve or deny, to `events` too.
// `cov` counts every other line, `permCov` every permission line; a permission line that also goes to `events` is
// counted in `cov` as well, so the coverage of `events` stays as it was.
function readEvents(dir, win, b, cov, permCov) {
  const root = path.join(dir, "events");
  const names = list(root);
  // The pre-day layout files are read in place, never migrated; dedupe covers a line that is in both layouts.
  const legacy = LEGACY_EVENTS.filter((n) => fs.existsSync(path.join(dir, n)));
  if (!names && !legacy.length) {
    cov.missing++;
    permCov.missing++;
    return { merged: [], events: [], ciEvents: [], implementerEvents: [], permissionEvents: [] };
  }
  const lookbackSince = win.since - (win.until - win.since);
  const lo = dayOf(lookbackSince);
  const hi = dayOf(win.until);
  const files = legacy.map((n) => path.join(dir, n));
  for (const n of names ?? []) {
    const m = EVENT_FILE.exec(n);
    if (m && m[1] >= lo && m[1] <= hi) files.push(path.join(root, n));
  }
  const byMerged = new Map();
  const byEvent = new Map();
  const ciBy = new Map();
  const impBy = new Map();
  const permBy = new Map();
  // When the record limit stops a file, the rest of the file is unread for both arrays: the other coverage counts it
  // as truncated too.
  const take = (c) => {
    if (b.take(c)) return true;
    (c === cov ? permCov : cov).truncated++;
    return false;
  };
  outer: for (const file of files) {
    const cut = cov.truncated;
    const text = b.read(file, cov);
    if (text == null) {
      // A file the limits leave unread can hold permission lines too.
      if (cov.truncated > cut) permCov.truncated++;
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        cov.invalid++;
        continue;
      }
      if (!isObject(ev)) {
        cov.invalid++;
        continue;
      }
      if (ev.kind === "merged") {
        // At the limit the rest of this file is left; each later file is counted as truncated by the budget.
        if (!take(cov)) continue outer;
        const p = projectMerged(ev, cov);
        if (!p) {
          cov.invalid++;
          continue;
        }
        if (p.atMs >= win.until) {
          cov.afterCutoff++;
          continue;
        }
        if (p.atMs < win.since) continue;
        byMerged.set(`${p.out.pr}\0${p.out.sha}`, p);
      } else if (ev.kind === "implementer.event" && ev.event === "ci-fix") {
        if (!take(cov)) continue outer;
        const p = projectCiEvent(ev, cov);
        if (!p) {
          cov.invalid++;
          continue;
        }
        if (p.atMs >= win.until) {
          cov.afterCutoff++;
          continue;
        }
        if (p.atMs < lookbackSince) continue;
        const k = `${p.out.issue}\0${p.out.head}\0${p.out.failures}`;
        const old = ciBy.get(k);
        if (!old || p.atMs < old.atMs) ciBy.set(k, p);
      } else if (ev.kind === "implementer.event") {
        if (!take(cov)) continue outer;
        const p = projectImplementerEvent(ev, cov);
        if (!p) {
          cov.invalid++;
          continue;
        }
        if (p.atMs >= win.until) {
          cov.afterCutoff++;
          continue;
        }
        if (p.atMs < lookbackSince) continue;
        impBy.set(`${p.out.issue}\0${p.out.event}\0${p.out.at}`, p);
      } else if (INTERVENTION_EVENT_SET.has(ev.kind)) {
        // Routine broker auto-approve/deny permission events stay out of `events`; keep pending asks and broker resolutions.
        const toEvents = !(ev.kind === "permission" && ev.decision !== "pending" && ev.resolution !== "broker");
        const took = PERMISSION_EVENT_SET.has(ev.kind) ? addPermission(ev, toEvents, { win, take, cov, permCov, permBy }) : take(cov);
        if (!took) continue outer;
        if (!toEvents) continue;
        const p = projectEvent(ev, cov);
        if (!p) {
          cov.invalid++;
          continue;
        }
        if (p.atMs >= win.until) {
          cov.afterCutoff++;
          continue;
        }
        if (p.atMs < win.since) continue;
        const key = JSON.stringify(p.out);
        byEvent.set(key, { atMs: p.atMs, key, out: p.out });
      }
    }
  }
  const merged = [...byMerged.values()]
    .sort((x, y) => x.atMs - y.atMs || x.out.pr - y.out.pr || String(x.out.sha).localeCompare(String(y.out.sha)))
    .map((p) => p.out);
  const events = [...byEvent.values()].sort(byAtKey).map((p) => p.out);
  const ciEvents = [...ciBy.values()]
    .sort(
      (x, y) =>
        x.atMs - y.atMs ||
        x.out.issue - y.out.issue ||
        (x.out.head < y.out.head ? -1 : x.out.head > y.out.head ? 1 : 0) ||
        (x.out.failures < y.out.failures ? -1 : x.out.failures > y.out.failures ? 1 : 0),
    )
    .map((p) => p.out);
  const implementerEvents = [...impBy.values()]
    .sort(
      (x, y) =>
        x.atMs - y.atMs ||
        x.out.issue - y.out.issue ||
        (x.out.event < y.out.event ? -1 : x.out.event > y.out.event ? 1 : 0),
    )
    .map((p) => p.out);
  const permissionEvents = [...permBy.values()].sort(byAtKey).map((p) => p.out);
  return { merged, events, ciEvents, implementerEvents, permissionEvents };
}

// Reads `dir` (the engine state directory) and returns the snapshot. `since` and `until` are ISO instants or ms; both
// are required, and nothing defaults to the current time.
// `budget` is an optional shared budget (scripts/eva/budget.mjs); without one the reader makes its own from `limits`.
export function readSnapshot(dir, { since, until, limits = {}, repo = null, budget = null } = {}) {
  const s = parseInstant(since);
  const u = parseInstant(until);
  if (s == null || u == null) throw new Error("since and until are required ISO instants with a time zone");
  if (s >= u) throw new Error("since must be before until");
  const lim = resolveLimits(limits, SNAPSHOT_LIMITS);
  const win = { since: s, until: u };
  const b = budget ?? createBudget(lim);
  if (budget) for (const k of SNAPSHOT_LIMITS) lim[k] = budget.limits[k];
  const runCov = newCoverage();
  const eventCov = newCoverage();
  const decCov = newCoverage();
  const permCov = newCoverage();
  const runs = readRuns(dir, win, b, runCov);
  const { merged, events, ciEvents, implementerEvents, permissionEvents } = readEvents(dir, win, b, eventCov, permCov);
  const decisions = readDecisions(dir, win, b, decCov);
  const snapshot = {
    v: SNAPSHOT_VERSION,
    kind: "eva.snapshot",
    repo: typeof repo === "string" && REPO.test(repo) ? repo : null,
    revision: null,
    window: { since: new Date(s).toISOString(), until: new Date(u).toISOString() },
    cutoff: new Date(u).toISOString(),
    limits: { maxBytes: lim.maxBytes, maxFileBytes: lim.maxFileBytes, maxRecords: lim.maxRecords },
    inputs: {
      runs: { recordVersion: 2 },
      events: { kinds: ["merged", "implementer.event", ...INTERVENTION_EVENT_KINDS] },
      decisions: { recordVersion: 1 },
      permissionEvents: { kinds: PERMISSION_EVENT_KINDS },
    },
    coverage: { runs: runCov, events: eventCov, decisions: decCov, permissionEvents: permCov },
    runs,
    merged,
    events,
    decisions,
    ciEvents,
    implementerEvents,
    permissionEvents,
  };
  // The revision names the content: the same input always gives the same revision.
  snapshot.revision = crypto.createHash("sha256").update(JSON.stringify([snapshot.window, runs, merged, events, decisions, ciEvents, implementerEvents, permissionEvents])).digest("hex").slice(0, 16);
  return snapshot;
}

const USAGE = "usage: eva:snapshot --since <ISO> --until <ISO> [--state-dir <dir>] [--repo <owner/name>] [--max-bytes n] [--max-file-bytes n] [--max-records n]";

export async function main(argv, out = process.stdout) {
  const opts = {};
  const names = { "--since": "since", "--until": "until", "--state-dir": "stateDir", "--repo": "repo", "--max-bytes": "maxBytes", "--max-file-bytes": "maxFileBytes", "--max-records": "maxRecords" };
  for (let i = 0; i < argv.length; i += 2) {
    const k = names[argv[i]];
    if (!k || argv[i + 1] == null) throw new Error(USAGE);
    opts[k] = argv[i + 1];
  }
  if (!opts.since || !opts.until) throw new Error(`--since and --until are required. ${USAGE}`);
  const limits = {};
  for (const k of ["maxBytes", "maxFileBytes", "maxRecords"]) if (opts[k] != null) limits[k] = Number(opts[k]);
  let dir = opts.stateDir;
  if (!dir) {
    // statePath() does not create the directory (stateDir() does).
    const { statePath } = await import("../../workflow/lib/state.mjs");
    dir = statePath(process.cwd());
  }
  out.write(`${JSON.stringify(readSnapshot(dir, { since: opts.since, until: opts.until, limits, repo: opts.repo }), null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  });
}
