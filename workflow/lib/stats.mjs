// Per-agent statistics (`apm-flow stats`): runs, time, tokens and an API-equivalent cost for each role, read from the
// transcripts the agent CLIs already keep on this machine. The kit records nothing, and nothing here runs unless asked.
//   Claude Code: ~/.claude/projects/<cwd as slug>/<session>.jsonl and <session>/subagents/agent-<id>.jsonl (+ .meta.json)
//   Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl and ~/.codex/archived_sessions/*.jsonl (session_meta.cwd,
//                cumulative token_count events)
// The engine's run records add the folders (Paseo worktrees) and sessions of its runs, with their role, issue and PR.
// Antigravity keeps binary conversations (docs/reports/agent-stats.md), so its runs are not counted.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { ignore } from "../../shared/ignore.mjs";
import { readEvents } from "./engine/store.mjs";
import { askStats, durationMs } from "./engine/asktimeout.mjs";
import { deliverySource } from "./engine/state/files.mjs";
import { openStatsCache } from "./stats-cache.mjs";
import os from "node:os";
import path from "node:path";
import { addTokens, GROUP_BY, group, human, minutes, money, ROLES, TOKEN_KEYS, zeroTokens as zero } from "../../shared/stats-view.mjs";
import { addCalendarDays, dayStart, localParts, localToInstant, resolveTimeZone } from "../../shared/time-zone.mjs";

export { GROUP_BY, group, human, minutes, money, ROLES };

// API list prices in USD per million tokens (Claude API, standard speed; OpenAI API, Standard tier, up to 272K input
// tokens). cacheWrite is the 5-minute write, cacheWrite1h the 1-hour write. OpenAI charges nothing extra for a cache
// write, so each OpenAI entry sets both write prices to its input price. A subscription is not billed per token: the
// cost is what the same tokens would cost on the API. Add no short OpenAI key (such as "gpt-6"): the prefix match
// would price models that have no official price.
export const PRICES = {
  "gpt-6.3-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 8, cacheWrite1h: 8 },
  "gpt-6.2-astra": { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 8, cacheWrite1h: 8 },
  "gpt-6.2-sol": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2, cacheWrite1h: 2 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-haiku-4-5": { input: 1, output: 5 },
};
// A pause longer than this between two transcript entries is idle time (waiting for a maintainer or a call-back),
// not work. Long tool calls such as the CI gate stay under it.
export const IDLE_MS = 30 * 60_000;

const home = () => process.env.HOME || os.homedir();

// Fills the cache prices from the input price where a model lists none (read 0.1x, write 1.25x, 1-hour write 2x).
const fullPrice = (p) => ({ cacheRead: p.input * 0.1, cacheWrite: p.input * 1.25, cacheWrite1h: p.input * 2, ...p });

// The price for a model id: the config's stats.prices over the built-in list, exact id, then without a date suffix,
// then the longest listed id the model starts with. null when unknown.
export function priceFor(model, overrides = {}) {
  const table = { ...PRICES, ...overrides };
  const id = String(model || "");
  const hit = table[id] || table[id.replace(/-\d{8}$/, "")] || table[Object.keys(table).filter((k) => id.startsWith(`${k}-`)).sort((a, b) => b.length - a.length)[0]];
  return hit ? fullPrice(hit) : null;
}

export const costOf = (t, p) => (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite + t.cacheWrite1h * p.cacheWrite1h) / 1e6;

// Role from prompt text when no phase names it, as [role, patterns]; the first role with a match wins.
const ROLE_MATCHERS = [
  ["lander", [/\bland (?:PR|pull request|it)\b/i]],
  ["implementer", [/\b(?:implement|design draft for|fix) issue\b/i, /\brevise (?:PR|issue)\b/i]],
  ["verifier", [/apm-verifier|\bverify (?:PR|pull request)\b|\bverifier\b/i]],
  ["reviewer", [/code-review|review the changes|\breview(?:er)? slice|\breview round|\bround[ -]\d (?:code[ -])?review/i]],
  ["planner", [/\bplanner\b/i]],
  ["follow-up", [/read-only follow-up run/i]],
];

// Role, phase and numbers from a prompt. null when the text says nothing about an APM role.
export function classify(text) {
  const s = String(text || "");
  const num = (re) => Number(re.exec(s)?.[1]) || null;
  const issue = num(/\bissue\s*#?(\d+)/i);
  const pr = num(/\b(?:PR|pull request)\s*#?(\d+)/i);
  const phase = /\b(implement|revise|land)\b["”]?\s+phase\b/i.exec(s)?.[1] || /\bphase\s*[:"“]?\s*(implement|revise|land)\b/i.exec(s)?.[1];
  // The supervisor is never classified from text (a prompt may mention it); readClaude finds it by what the session ran.
  let role = null;
  // The specific verbs come first: a call-back such as `the verifier passed PR #45, land it` is a lander's.
  if (phase) role = phase.toLowerCase() === "land" ? "lander" : "implementer";
  else role = ROLE_MATCHERS.find(([, patterns]) => patterns.some((re) => re.test(s)))?.[0] ?? null;
  return role ? { role, phase: phase ? phase.toLowerCase() : null, issue, pr } : null;
}

// The text a person or a parent agent typed, or "" for tool results and harness notices. A message the parent sends a
// running or finished subagent (the supervisor calling an implementer back to land) is a meta entry that says so.
function promptText(e) {
  if (e.type !== "user") return "";
  const c = e.message?.content;
  let text = "";
  if (typeof c === "string") text = c;
  else if (Array.isArray(c) && !c.some((b) => b?.type === "tool_result")) text = c.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  if (e.isMeta) return /^The coordinator sent a message\b/.test(text) ? text : "";
  return /^\s*<(task-notification|system-reminder|local-command)|^This session is being continued\b/.test(text) ? "" : text;
}

// Active time: the sum of the gaps between entries, leaving out idle gaps.
const activeMs = (times) => times.slice(1).reduce((sum, t, i) => sum + (t - times[i] <= IDLE_MS ? t - times[i] : 0), 0);

function finishRun(run, prices) {
  const times = run.times.sort((a, b) => a - b);
  const tokens = zero();
  const models = {};
  const unpriced = [];
  let cost = 0;
  for (const [model, t] of Object.entries(run.byModel)) {
    addTokens(tokens, t);
    const p = priceFor(model, prices);
    const c = p ? costOf(t, p) : null;
    if (c === null) unpriced.push(model);
    else cost += c;
    models[model] = { tokens: t, costUsd: c };
  }
  return {
    provider: run.provider,
    id: run.id,
    role: run.role,
    phase: run.phase,
    issue: run.issue,
    pr: run.pr,
    run: run.run ?? null,
    label: run.label,
    start: times.length ? new Date(times[0]).toISOString() : null,
    end: times.length ? new Date(times.at(-1)).toISOString() : null,
    activeMs: activeMs(times),
    messages: run.messages,
    tokens,
    models,
    // Partly priced: the priced part, with the rest listed in unpriced. Nothing priced: null.
    costUsd: unpriced.length && unpriced.length === Object.keys(models).length ? null : cost,
    unpriced,
  };
}

function claudeUsageTuple(e) {
  const m = e.message;
  if (e.type !== "assistant" || !m?.usage || !m.model || m.model === "<synthetic>") return null;
  const raw = m.usage;
  const w1h = raw.cache_creation?.ephemeral_1h_input_tokens || 0;
  const w5m = raw.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, (raw.cache_creation_input_tokens || 0) - w1h);
  return [m.id || e.uuid || null, m.model, raw.input_tokens || 0, raw.output_tokens || 0, raw.cache_read_input_tokens || 0, w5m, w1h];
}

// Since-independent digest of one Claude Code transcript: whether it ran the supervisor, plus compact rows
// [timestampMs | null, classification?, [msgId, model, input, output, cacheRead, cacheWrite, cacheWrite1h]?].
function claudeDigest(entries) {
  let isSupervisor = false;
  const out = [];
  for (const e of entries) {
    if (!isSupervisor && ranSupervisor(e)) isSupervisor = true;
    const text = promptText(e);
    const c = text ? classify(text) : null;
    const tRaw = Date.parse(e.timestamp);
    const t = Number.isFinite(tRaw) ? tRaw : null;
    const u = claudeUsageTuple(e);
    if (out.length === 0 || c !== null || t !== null) {
      if (u) out.push([t, c, u]);
      else if (c) out.push([t, c]);
      else out.push([t]);
    }
  }
  return { isSupervisor, entries: out };
}

function startsNewClaudeRun(cur, c) {
  if (!c) return false;
  if (c.role !== cur.role) return true;
  if (!c.phase) return false;
  return c.phase !== cur.phase || Boolean(c.issue && c.issue !== cur.issue);
}

function claudeRunsFromDigest(digest, base, prices = {}, since = 0, until = null) {
  const runs = [];
  let cur = null;
  const open = (c) => {
    cur = { provider: "claude", id: base.id, role: c.role, phase: c.phase || null, issue: c.issue ?? null, pr: c.pr ?? null, run: c.run ?? null, label: base.label || "", times: [], byModel: {}, messages: 0 };
    runs.push(cur);
  };
  const seen = new Map(); // message id -> [run, model, usageTuple]: one message spans several entries with the same usage
  const supervisor = base.role === "supervisor" || base.role === "overseer";
  for (const row of digest.entries) {
    const t = row[0];
    const c = supervisor ? null : (row[1] ?? null);
    const u = row[2] ?? null;
    // base.fixed: the run registry named this session's role, so its first prompt does not override it.
    if (!cur) open(c && !base.fixed ? { ...c, issue: c.issue ?? base.issue, pr: c.pr ?? base.pr, run: base.run } : base);
    // A new role or phase starts a new run; a passing mention of another issue does not.
    else if (startsNewClaudeRun(cur, c)) open({ ...c, issue: c.issue ?? cur.issue, pr: c.pr ?? cur.pr });
    // Prompts outside the window still classify, so a session that started before `since` keeps its role.
    if (!inStatsWindow(t, since, until)) continue;
    cur.times.push(t);
    if (u) seen.set(u[0], [seen.get(u[0])?.[0] || cur, u[1], u]);
  }
  for (const [run, model, u] of seen.values()) {
    const t = { input: u[2], output: u[3], cacheRead: u[4], cacheWrite: u[5], cacheWrite1h: u[6] };
    addTokens((run.byModel[model] ||= zero()), t);
    run.messages++;
  }
  // A run without a model call (a harness entry before the first prompt, or only entries before `since`) is dropped.
  return runs.filter((r) => r.times.length && r.messages).map((r) => finishRun(r, prices));
}

// One Claude Code transcript (a session or a subagent) as runs. A prompt that names another role or issue starts a new
// run, so an implementer called back to land counts its landing as a lander run. base: { id, role, issue, pr, label }
// to use until a prompt says otherwise. Only entries at or after `since` count; earlier prompts still classify.
export function claudeRuns(entries, base, prices = {}, since = 0, until = null) {
  return claudeRunsFromDigest(claudeDigest(entries), base, prices, since, until);
}

// Whether a timestamp falls in [since, until). A null timestamp never counts; a nullish upper bound is an open window.
const inStatsWindow = (t, since, until) => t !== null && t >= since && (until === null || until === undefined || t < until);

// The last Codex cumulative row before `bound` (null when none). Token counts are cumulative, so a window's tokens
// are the last row before `until` less the last row before `since`.
const lastCountBefore = (counts, bound) => {
  let row = null;
  for (const r of counts) if (r[0] !== null && r[0] < bound) row = r;
  return row;
};

const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null; // a line being written, or not JSON
  }
};
// A JSONL file's lines; entries() parses them one at a time, so a long transcript is never held parsed in memory.
const jsonl = (file) => {
  let lines = [];
  let ok = true;
  try {
    lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch (e) {
    ok = false;
    ignore("a missing or unreadable log counts as no lines", e);
  }
  return {
    ok,
    lines,
    *entries() {
      for (const l of lines) {
        const e = parse(l);
        if (e) yield e;
      }
    },
  };
};

// The first line of a file, read in chunks, or "" (a Codex session starts with its session_meta).
export function firstLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const chunks = [];
    const buf = Buffer.alloc(64 * 1024);
    for (let pos = 0; ; ) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (!n) break;
      const nl = buf.subarray(0, n).indexOf(10);
      chunks.push(Buffer.from(buf.subarray(0, nl < 0 ? n : nl)));
      if (nl >= 0) break;
      pos += n;
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// The engine's run records as what stats needs (the registry is per repository, so a folder it names belongs to this
// repository). A session maps to its record by the hash of its provider session id; a folder maps to a record only when
// exactly one record ran there. A role outside the stats list (setup) counts as `other`.
const REGISTRY_PHASES = ["implement", "revise", "land"];
export function registryOf(records = []) {
  const bySession = new Map();
  const byCwd = new Map();
  for (const r of records) {
    if (!r?.role) continue;
    const info = { role: ROLES.includes(r.role) ? r.role : "other", phase: REGISTRY_PHASES.includes(r.phase) ? r.phase : null, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null, run: r.run ?? null };
    if (r.providerSessionKey) bySession.set(r.providerSessionKey, info);
    if (typeof r.cwd === "string" && r.cwd) byCwd.set(r.cwd, [...(byCwd.get(r.cwd) || []), info]);
  }
  return {
    cwds: [...byCwd.keys()],
    session: (id) => (id ? bySession.get(createHash("sha256").update(String(id)).digest("hex")) ?? null : null),
    cwd: (cwd) => (byCwd.get(cwd)?.length === 1 ? byCwd.get(cwd)[0] : null),
  };
}

// Whether a folder is the primary checkout, below it, or a run record's folder (or below one).
const inRepo = (cwd, roots) => typeof cwd === "string" && roots.some((r) => cwd === r || cwd.startsWith(`${r}${path.sep}`));

// Whether a Codex session ran in this repository, from its first line only, so other repositories' logs are not parsed.
const codexInRepo = (file, roots) => {
  try {
    return inRepo(JSON.parse(firstLine(file))?.payload?.cwd, roots);
  } catch {
    return true; // an unexpected first line: let codexRun decide from the whole file
  }
};

// Claude Code names a project directory after its cwd with every character other than a letter or digit as "-".
export const claudeSlug = (dir) => dir.replace(/[^A-Za-z0-9]/g, "-");

// The project directories for this repository: the primary checkout, its worktrees, and the exact folder of each
// extra cwd (the run records' folders, such as Paseo worktrees outside the repository folder).
export function claudeDirs(root, worktreeDir, projects = path.join(home(), ".claude", "projects"), extraCwds = []) {
  const slug = claudeSlug(root);
  const wt = `${claudeSlug(path.join(root, worktreeDir))}-`;
  const extra = new Set(extraCwds.map(claudeSlug));
  try {
    return fs
      .readdirSync(projects)
      .filter((d) => d === slug || d.startsWith(wt) || extra.has(d))
      .map((d) => path.join(projects, d));
  } catch {
    return [];
  }
}

// A supervisor (or legacy supervisor) session claims the repository or loads the apm-supervisor / apm-overseer skill.
export const ranSupervisor = (e) =>
  e.type === "assistant" &&
  Array.isArray(e.message?.content) &&
  e.message.content.some((b) => b?.type === "tool_use" && (/^\s*apm-flow (?:supervisor|overseer) claim\b/.test(b.input?.command || "") || ["apm-supervisor", "apm-overseer"].includes(b.input?.skill)));

// The issue of a worktree: a Claude project directory (…-issue-12) or a Codex cwd (…/issue-12).
export const issueFromDir = (dir) => Number(/[-/\\]issue-(\d+)$/.exec(dir)?.[1]) || null;
// A file last written before `since` has nothing in the window. One that vanished mid-scan is skipped.
const statRecent = (file, since) => {
  try {
    const st = fs.statSync(file);
    return !since || st.mtimeMs >= since ? st : null;
  } catch {
    return null;
  }
};

function resolveCache(cache) {
  if (cache === false || cache === null) return { store: null, own: false };
  if (cache) return { store: cache, own: false };
  return { store: openStatsCache(), own: true };
}

const isTimeOrNull = (v) => v === null || (typeof v === "number" && Number.isFinite(v));
const isPromptClass = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof v.role === "string");
const isClaudeUsage = (u) => Array.isArray(u) && u.length === 7 && typeof u[1] === "string" && u.slice(2).every((n) => typeof n === "number");
const isClaudeRow = (row) => Array.isArray(row) && row.length >= 1 && isTimeOrNull(row[0]) && (row[1] == null || isPromptClass(row[1])) && (row[2] == null || isClaudeUsage(row[2]));
const isValidClaudeDigest = (d) => Boolean(d && typeof d === "object" && typeof d.isSupervisor === "boolean" && Array.isArray(d.entries) && d.entries.every(isClaudeRow));

function readClaudeDigest(file, stat, cache, onParse) {
  const hit = cache?.get(file, stat) ?? null;
  if (isValidClaudeDigest(hit)) return hit;
  onParse?.(file);
  const log = jsonl(file);
  const digest = claudeDigest(log.entries());
  if (log.ok) cache?.set(file, stat, digest);
  return digest;
}

export function readClaude(root, worktreeDir, { since = 0, until = null, prices = {}, projects, runRecords = [], cache, onParse } = {}) {
  const runs = [];
  const registry = registryOf(runRecords);
  const folderOf = new Map(registry.cwds.map((c) => [claudeSlug(c), c]));
  const { store, own } = resolveCache(cache);
  try {
    for (const dir of claudeDirs(root, worktreeDir, projects, registry.cwds)) {
      const dirIssue = issueFromDir(dir);
      // The primary checkout also holds the maintainer's own sessions: only a session key names a record there.
      const dirRecord = path.basename(dir) === claudeSlug(root) ? null : registry.cwd(folderOf.get(path.basename(dir)));
      for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
        const file = path.join(dir, f);
        const session = f.replace(/\.jsonl$/, "");
        // The record of the session, else the only record of its folder: the engine's own word on role, issue and PR.
        const record = registry.session(session) ?? dirRecord;
        const st = statRecent(file, since);
        if (st) {
          const digest = readClaudeDigest(file, st, store, onParse);
          // The supervisor is a long session in the primary checkout: one run for all of it, whatever it was asked.
          runs.push(...claudeRunsFromDigest(digest, sessionBase(session, { isSupervisor: digest.isSupervisor, record, dirIssue }), prices, since, until));
        }
        runs.push(...subagentRuns(path.join(dir, session, "subagents"), { fallbackIssue: record?.issue ?? dirIssue, run: record?.run ?? null, prices, since, until, cache: store, onParse }));
      }
    }
  } finally {
    if (own) store.save();
  }
  return runs;
}

// The runs of one session's subagents. fallbackIssue: the session's issue, for a subagent that names none.
function subagentRuns(subDir, { fallbackIssue, run = null, prices, since, until = null, cache, onParse }) {
  if (!fs.existsSync(subDir)) return [];
  const runs = [];
  const subs = fs
    .readdirSync(subDir)
    .filter((s) => s.endsWith(".jsonl"))
    .map((s) => {
      const file = path.join(subDir, s);
      let meta = {};
      try {
        meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
      } catch (e) {
        ignore("a subagent without a readable meta file has no description to classify by", e);
      }
      const fromMeta = meta.agentType === "apm-verifier" ? { ...classify(meta.description), role: "verifier" } : classify(meta.description);
      return { file, meta, id: s.replace(/^agent-|\.jsonl$/g, ""), fromMeta };
    });
  const byId = new Map(subs.map((x) => [x.id, x]));
  // The issue a subagent worked on: its own description, else its parent's (a reviewer an implementer started).
  const issueOf = (x, depth = 0) => x.fromMeta?.issue ?? (depth < 5 && byId.get(x.meta.parentAgentId) ? issueOf(byId.get(x.meta.parentAgentId), depth + 1) : null);
  for (const x of subs) {
    const st = statRecent(x.file, since);
    if (!st) continue;
    // A subagent of a subagent is a reviewer, or a helper of one (code-review fans out).
    const role = x.fromMeta?.role || ((x.meta.spawnDepth || 1) >= 2 ? "reviewer" : "other");
    const base = { id: x.id, role, issue: issueOf(x) ?? fallbackIssue, pr: x.fromMeta?.pr ?? null, run, label: x.meta.description || "" };
    const digest = readClaudeDigest(x.file, st, cache, onParse);
    runs.push(...claudeRunsFromDigest(digest, base, prices, since, until));
  }
  return runs;
}

// The base of a session's first run: a supervisor, else the run record's word, else "other" until a prompt says more.
function sessionBase(session, { isSupervisor, record, dirIssue }) {
  if (isSupervisor) return { id: session, role: "supervisor", issue: dirIssue, pr: null, label: "supervisor session" };
  if (record) return { id: session, ...record, issue: record.issue ?? dirIssue, label: "", fixed: true };
  return { id: session, role: "other", issue: dirIssue, pr: null, label: "" };
}

function codexUserClass(e) {
  if (e.type !== "response_item" || e.payload?.role !== "user") return null;
  for (const b of e.payload.content || []) {
    if (b?.type !== "input_text") continue;
    if (/^\s*<|^# AGENTS\.md instructions\b/.test(b.text)) continue; // environment context and the repository's AGENTS.md
    const c = classify(b.text);
    if (c) return c;
  }
  return null;
}

function codexTokenTuple(e, t) {
  const u = e.payload?.type === "token_count" ? e.payload.info?.total_token_usage : null;
  if (!u) return null;
  return [t, (u.input_tokens || 0) - (u.cached_input_tokens || 0), u.output_tokens || 0, u.cached_input_tokens || 0, u.cache_write_input_tokens || 0];
}

// Since-independent digest of one Codex session transcript: session_meta cwd/id, prompt classification, last turn
// model, cumulative token_count rows [timestampMs | null, input, output, cacheRead, cacheWrite], and entry timestamps.
function codexDigest(entries) {
  let cwd = null;
  let id = null;
  let hasMeta = false;
  let promptClass = null;
  let lastTurnModel = null;
  const counts = [];
  const times = [];
  for (const e of entries) {
    if (!hasMeta && e.type === "session_meta") {
      hasMeta = true;
      cwd = e.payload?.cwd ?? null;
      id = e.payload?.id || e.payload?.session_id || null;
    }
    if (!promptClass) promptClass = codexUserClass(e);
    if (e.type === "turn_context") lastTurnModel = e.payload?.model || null;
    const tRaw = Date.parse(e.timestamp);
    const t = Number.isFinite(tRaw) ? tRaw : null;
    if (t !== null) times.push(t);
    const row = codexTokenTuple(e, t);
    if (row) counts.push(row);
  }
  return {
    cwd,
    id,
    promptClass: promptClass || { role: "other", phase: null, issue: null, pr: null },
    model: lastTurnModel || "codex",
    counts,
    times,
  };
}

function codexRunFromDigest(digest, root, prices = {}, since = 0, { until = null, registry = registryOf() } = {}) {
  if (!digest?.cwd || !inRepo(digest.cwd, [root, ...registry.cwds])) return null;
  // The primary checkout also holds the maintainer's own sessions: only a session key names a record there.
  const record = registry.session(digest.id) ?? (digest.cwd === root ? null : registry.cwd(digest.cwd));
  const c = record || digest.promptClass;
  const totals = (row) => (row ? { input: row[1], output: row[2], cacheRead: row[3], cacheWrite: row[4], cacheWrite1h: 0 } : zero());
  const before = totals(lastCountBefore(digest.counts, since));
  // The last total before `until` (the last row for an open window) less the last total before `since`.
  const t = totals(until === null || until === undefined ? digest.counts.at(-1) : lastCountBefore(digest.counts, until));
  TOKEN_KEYS.forEach((k) => (t[k] = Math.max(0, t[k] - before[k])));
  const messages = digest.counts.filter((row) => inStatsWindow(row[0], since, until)).length;
  const times = digest.times.filter((x) => inStatsWindow(x, since, until));
  if (!times.length) return null;
  const run = { provider: "codex", id: digest.id ?? undefined, ...c, issue: c.issue ?? issueFromDir(digest.cwd), label: "", times, byModel: { [digest.model]: t }, messages };
  return finishRun(run, prices);
}

// One Codex session as a run, or null when it ran elsewhere or not in [since, until). Token counts are
// cumulative: the run's tokens are the last total before `until` (the last row for an open window) less the last
// total before `since`.
export function codexRun(entries, root, prices = {}, since = 0, { until = null, registry = registryOf() } = {}) {
  return codexRunFromDigest(codexDigest(entries), root, prices, since, { until, registry });
}

function walkJsonlFiles(dirs) {
  const files = [];
  const walk = (dir, depth) => {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = path.join(dir, n);
      if (n.endsWith(".jsonl")) files.push(p);
      else if (depth < 3) walk(p, depth + 1);
    }
  };
  for (const dir of dirs) walk(dir, 0);
  return files;
}

const isCodexCount = (row) => Array.isArray(row) && row.length === 5 && isTimeOrNull(row[0]) && row.slice(1).every((n) => typeof n === "number");
const isValidCodexDigest = (d) =>
  Boolean(
    d &&
      typeof d === "object" &&
      (d.cwd === null || typeof d.cwd === "string") &&
      (d.id === null || typeof d.id === "string") &&
      isPromptClass(d.promptClass) &&
      typeof d.model === "string" &&
      Array.isArray(d.counts) &&
      Array.isArray(d.times) &&
      d.counts.every(isCodexCount) &&
      d.times.every((t) => typeof t === "number" && Number.isFinite(t)),
  );

function readCodexDigest(file, stat, roots, store, onParse) {
  const hit = store?.get(file, stat) ?? null;
  if (isValidCodexDigest(hit)) {
    return inRepo(hit.cwd, roots) ? hit : null;
  }
  if (!codexInRepo(file, roots)) return null;
  onParse?.(file);
  const log = jsonl(file);
  const digest = codexDigest(log.entries());
  if (log.ok) store?.set(file, stat, digest);
  return digest;
}

// `sessions` holds YYYY/MM/DD/*.jsonl. Codex moves a finished session to `archived_sessions` (by default next to
// `sessions`), which keeps its files in the top folder. A session in both folders counts once.
export function readCodex(root, { since = 0, until = null, prices = {}, sessions = path.join(process.env.CODEX_HOME || path.join(home(), ".codex"), "sessions"), archived = path.join(path.dirname(sessions), "archived_sessions"), runRecords = [], cache, onParse } = {}) {
  const runs = new Map();
  const registry = registryOf(runRecords);
  const roots = [root, ...registry.cwds];
  // Every day directory: a session started long ago may still be written to. Files are then picked by mtime.
  const files = walkJsonlFiles([sessions, archived]);
  const { store, own } = resolveCache(cache);
  try {
    for (const f of files) {
      const st = statRecent(f, since);
      if (!st) continue;
      const digest = readCodexDigest(f, st, roots, store, onParse);
      if (!digest) continue;
      const run = codexRunFromDigest(digest, root, prices, since, { until, registry });
      if (!run) continue;
      // An archived copy of a session still in `sessions` is the same session: keep the one with more messages.
      const key = run.id || f;
      if (!runs.has(key) || run.messages > runs.get(key).messages) runs.set(key, run);
    }
  } finally {
    if (own) store.save();
  }
  return [...runs.values()];
}

// "7d", "12h", "2026-12-01" -> epoch ms; "" or "all" -> 0.
export function parseSince(value, now = Date.now()) {
  if (!value || value === "all") return 0;
  const m = /^(\d+)([dh])$/.exec(value);
  if (m) return now - Number(m[1]) * (m[2] === "d" ? 86400_000 : 3600_000);
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw new Error(`--since: a duration such as 7d or 12h, a date such as 2026-12-01, yesterday, or all (got "${value}")`);
  return t;
}

// The stats window for a `--since` value: { since, until, yesterday }. Only `yesterday` has an upper bound:
// the previous full calendar day in the zone, [since, until) = yesterday 00:00 to today 00:00. Every other input
// delegates to parseSince with a null upper bound. One clock reading: `now` sets both bounds. `timeZoneValue` is
// config.report.timeZone; an invalid name falls back to the host zone. `previous` (for delivery comparisons) is the
// calendar day before yesterday in the same zone.
export function parseStatsWindow(value, now = Date.now(), timeZoneValue) {
  if (value !== "yesterday") return { since: parseSince(value, now), until: null, yesterday: false };
  const { timeZone } = resolveTimeZone(timeZoneValue);
  const until = dayStart(now, timeZone);
  const today = localParts(now, timeZone);
  const yesterdayParts = addCalendarDays(today, -1);
  const beforeParts = addCalendarDays(today, -2);
  const midnight = (p) => localToInstant({ year: p.year, month: p.month, day: p.day }, timeZone);
  const since = midnight(yesterdayParts);
  const prevSince = midnight(beforeParts);
  return { since, until, previous: { since: prevSince, until: since }, yesterday: true };
}

// The zone of a stats read: config.report.timeZone, the host zone when it is unset or invalid.
export const statsTimeZone = (timeZoneValue) => resolveTimeZone(timeZoneValue).timeZone;

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// Explicit bounds from `--since <ISO> [--until <ISO>] [--previous-since <ISO>]`: { since, until, previous }, or null
// when `--until` and `--previous-since` are both absent (the window then comes from parseStatsWindow). Every value is an
// ISO instant with a zone. `until` defaults to `now` (one clock reading), `previousSince` to since - (until - since).
// The window is [since, until), the comparison window [previousSince, since). Throws an Error with the reason.
export function parseExplicitBounds({ since, until, previousSince }, now = Date.now()) {
  if (until == null && previousSince == null) return null;
  const at = (flag, value) => {
    if (typeof value !== "string" || !INSTANT.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(`${flag}: an ISO instant with a zone, such as 2026-12-01T00:00:00Z (got "${value}")`);
    return Date.parse(value);
  };
  const from = at("--since", since);
  const to = until == null ? now : at("--until", until);
  if (!(to > from)) throw new Error("--until must be after --since");
  const prev = previousSince == null ? from - (to - from) : at("--previous-since", previousSince);
  if (!(prev < from)) throw new Error("--previous-since must be before --since");
  return { since: from, until: to, previous: { since: prev, until: from } };
}

// root: the primary checkout. Run from a linked worktree, config.root is that worktree, whose transcripts are a subset.
// Each run counts only its activity in [since, until) (until is null for an open window).
// runRecords: the engine's run records, which name the Paseo worktrees and sessions of this repository's runs.
export function collect(config, { root = config.root, since = 0, until = null, projects, sessions, archived, runRecords = [], cache, onParse } = {}) {
  const prices = config.stats?.prices || {};
  const { store, own } = resolveCache(cache);
  try {
    const runs = [
      ...readClaude(root, config.worktreeDir, { since, until, prices, projects, runRecords, cache: store ?? false, onParse }),
      ...readCodex(root, { since, until, prices, sessions, archived, runRecords, cache: store ?? false, onParse }),
    ];
    return runs.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  } finally {
    if (own) store.save();
  }
}

export function format(rows, by, { runs = [], since = 0 } = {}) {
  const head = [by, "runs", "time", "input", "output", "cache read", "cache write", "est. cost"];
  const body = rows.map((r) => [r.key, String(r.runs), minutes(r.activeMs), human(r.tokens.input), human(r.tokens.output), human(r.tokens.cacheRead), human(r.tokens.cacheWrite + r.tokens.cacheWrite1h), money(r.costUsd, r.unpriced)]);
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((c, i) => (i ? c.padStart(w[i]) : c.padEnd(w[i]))).join("  ");
  const total = rows.reduce((s, r) => s + r.costUsd, 0);
  const notes = [
    `${since ? `Since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")}Z` : "All time"}; ${runs.length} run(s); est. cost ${money(total)} at API list prices (a subscription is not billed per token).`,
    "time: active time, without pauses over 30 minutes. Antigravity (agy) runs are not counted.",
    ...(rows.some((r) => r.unpriced) ? ["*: some tokens are for a model without a price; add it under the stats.prices config key (apm-flow config explain stats.prices shows where)."] : []),
  ];
  return rows.length ? [line(head), ...body.map(line), "", ...notes].join("\n") : `No agent runs found for this repository. ${notes[1]}`;
}

// How permission requests were settled, from the engine's `permission` events. One request is one (run, request id)
// pair, or (supervisor, agent, request id) for the supervisor; an event without a request id counts alone. A re-decision
// (`again: true`) never adds a request. Outcome: `unattended` when any event of the request was an unattended-allow,
// else the first event's decision (approve = rule, deny = denied, pending = pending). Manual = pending + unattended.
//
// `flow` follows each request to one end node (docs/design.md 8.3). The input holds `permission` events, and may hold
// `permission.answer`, `permission.resolved` and `supervisor.allow` events too; the first of those to settle an
// escalated request, in time order, wins. A settling event of a request that started before the window finds no request
// and is dropped. An answer matches on (run, request id); one without a run (the supervisor's) matches the request id
// alone, only when exactly one request has it.
const rate = (n, d) => (d ? Number((n / d).toFixed(3)) : null);
const at = (e) => Date.parse(e.at) || 0;
const ANSWERS = { once: "once", always: "always", deny: "denied", answer: "answered" };

export function permissionFlow(reqs, allows) {
  const f = {
    requests: 0, whitelist: 0, blacklist: 0, escalated: 0,
    autopilot: 0,
    human: { once: 0, always: 0, denied: 0, answered: 0, advance: 0 },
    later: { allowed: 0, denied: 0 },
    unrecorded: { closed: 0, open: 0 },
  };
  for (const r of reqs) {
    f.requests++;
    if (!r.escalated) {
      f[r.first === "deny" ? "blacklist" : "whitelist"]++;
      continue;
    }
    f.escalated++;
    const s = r.settled;
    if (!s) f.unrecorded.open++;
    else if (s.kind === "unattended") {
      // An allowance a supervisor opened for this role, running at that moment, makes it autopilot; any other is the maintainer's.
      const covered = allows.some((a) => a.role === r.role && a.from <= s.at && s.at <= a.to);
      if (covered) f.autopilot++;
      else f.human.advance++;
    } else if (s.kind === "autopilot") f.autopilot++;
    else if (s.kind === "answer") f.human[s.to]++;
    else if (s.kind === "later") f.later[s.decision === "deny" ? "denied" : "allowed"]++;
    else f.unrecorded.closed++;
  }
  return f;
}

function recordPermissionEvent(reqs, e, key) {
  const r = reqs.get(key);
  if (r) {
    if (e.rule === "unattended-allow") r.unattended = true;
    // A re-decision settles what the first event left open; a later pending one settles nothing.
    if (e.again && !r.settled) {
      if (e.rule === "unattended-allow") r.settled = { kind: "unattended", at: at(e) };
      else if (e.decision === "approve" || e.decision === "deny") r.settled = { kind: "later", decision: e.decision, at: at(e) };
    }
    return;
  }
  if (e.again) return;
  const nr = { owner: e.run ?? `supervisor:${e.agentId ?? ""}`, day: String(e.at).slice(0, 10), role: e.role ?? "other", first: e.decision, unattended: e.rule === "unattended-allow", subject: e.subject ?? "", run: e.run ?? null, request: e.request ?? null, start: at(e), settled: null };
  if (nr.unattended) nr.settled = { kind: "unattended", at: at(e) };
  reqs.set(key, nr);
}

function settlementOf(e) {
  if (e.kind === "permission.resolved") return { kind: "closed", at: at(e) };
  if (String(e.resolution ?? "").startsWith("supervisor:")) return { kind: "autopilot", at: at(e) };
  return { kind: "answer", to: ANSWERS[e.answer] ?? "answered", at: at(e) };
}

function applySettlements(reqs, all, settling) {
  const byId = new Map();
  for (const r of all) if (r.request != null) byId.set(r.request, [...(byId.get(r.request) || []), r]);
  for (const e of settling) {
    // Only a resolution in Paseo (or one that names none) is "closed in Paseo"; an archived or vanished session, or a run
    // that covered it, ended the request without anyone answering, so it stays open or ended.
    if (e.request == null || (e.kind === "permission.resolved" && e.resolution != null && e.resolution !== "paseo")) continue;
    const only = byId.get(e.request)?.length === 1 ? byId.get(e.request)[0] : null;
    const r = (e.run != null && reqs.get(`${e.run}\u0000${e.request}`)) || only;
    if (!r || (r.settled && r.settled.at <= at(e)) || at(e) < r.start) continue;
    // An answer from the Autopilot supervisor (resolution `supervisor:once|deny`) is autopilot, not the maintainer's.
    r.settled = settlementOf(e);
  }
}

function outcomeOf(r) {
  if (r.unattended) return "unattended";
  if (r.first === "approve") return "rule";
  if (r.first === "deny") return "denied";
  return "pending";
}

function summarizePermissions(items) {
  const t = { requests: 0, rule: 0, denied: 0, pending: 0, unattended: 0 };
  const runs = new Map();
  for (const r of items) {
    t.requests++;
    const outcome = outcomeOf(r);
    t[outcome]++;
    runs.set(r.owner, runs.get(r.owner) || outcome === "pending" || outcome === "unattended");
  }
  const manual = t.pending + t.unattended;
  const manualRuns = [...runs.values()].filter(Boolean).length;
  return { ...t, manual, manualRate: rate(manual, t.requests), runs: runs.size, manualRuns, runRate: rate(manualRuns, runs.size) };
}

export function permissionStats(events, { top = 10 } = {}) {
  const reqs = new Map();
  const allows = [];
  const settling = [];
  let from = null;
  let n = 0;
  const sorted = events.map((e, i) => [e, i]).sort((x, y) => at(x[0]) - at(y[0]) || x[1] - y[1]).map((x) => x[0]);
  for (const e of sorted) {
    if (e.kind === "supervisor.allow") {
      const ms = durationMs(e.for);
      if (ms && String(e.by ?? "").startsWith("supervisor:")) allows.push({ role: e.role, from: at(e), to: at(e) + ms });
      continue;
    }
    if (e.kind === "permission.answer" || e.kind === "permission.resolved") {
      settling.push(e);
      continue;
    }
    if (e.kind != null && e.kind !== "permission") continue;
    if (!from || String(e.at) < from) from = String(e.at);
    const owner = e.run ?? `supervisor:${e.agentId ?? ""}`;
    const key = e.request == null ? `#${n++}` : `${owner}\u0000${e.request}`;
    recordPermissionEvent(reqs, e, key);
  }
  const all = [...reqs.values()];
  // Match each answer or resolution to its request, in time order; the first to settle one wins.
  applySettlements(reqs, all, settling);
  for (const r of all) r.escalated = r.unattended || (r.first !== "approve" && r.first !== "deny");
  const by = (field) => [...new Set(all.map((r) => r[field]))].sort().map((v) => ({ [field]: v, ...summarizePermissions(all.filter((r) => r[field] === v)) }));
  const cmds = new Map();
  for (const r of all.filter((r) => r.unattended || r.first === "pending")) {
    const c = r.subject.split(/\s+/).filter(Boolean).slice(0, 2).join(" ") || "(none)";
    const x = cmds.get(c) || { command: c, count: 0, example: r.subject };
    x.count++;
    cmds.set(c, x);
  }
  const topList = [...cmds.values()].sort((a, b) => b.count - a.count || a.command.localeCompare(b.command)).slice(0, top);
  return { from, total: summarizePermissions(all), flow: permissionFlow(all, allows), byDay: by("day"), byRole: by("role"), top: topList };
}

// The permission events of the engine's state directory since `since` (epoch ms or null), as permissionStats. An answer
// or resolution is read from the window start too; a supervisor.allow from MAX_ALLOW_MS before it, since an allowance
// opened before the window can still cover a request in it.
const MAX_ALLOW_MS = 6 * 3600_000;
const PERMISSION_KINDS = ["permission", "permission.answer", "permission.resolved"];
const readKinds = (dir, { since, kinds }) => readEvents(dir, { since }).filter((event) => kinds.has(event.kind));
export function readPermissionStats(dir, since = null, read = (filter) => readKinds(dir, filter)) {
  const events = Object.groupBy(read({ since, kinds: new Set(PERMISSION_KINDS) }), (event) => event.kind);
  return permissionStats([
    ...PERMISSION_KINDS.flatMap((kind) => events[kind] ?? []),
    ...read({ since: since == null ? null : since - MAX_ALLOW_MS, kinds: new Set(["supervisor.allow"]) }),
  ]);
}

// The supervisor's work from `since` (epoch ms) on, from the engine events. The input may start up to MAX_ALLOW_MS before
// `since`: only a supervisor.allow is read from that lookback. Escalated permissions are the human settlements plus the
// requests still open; a defect issue counts once however often it was recorded.
export const SUPERVISOR_LOOKBACK_MS = MAX_ALLOW_MS;
export function supervisorDay(events, { since = 0 } = {}) {
  const inWindow = events.filter((e) => at(e) >= since);
  const of = (kind) => inWindow.filter((e) => e.kind === kind);
  const flow = permissionStats([...inWindow.filter((e) => PERMISSION_KINDS.includes(e.kind)), ...events.filter((e) => e.kind === "supervisor.allow")]).flow;
  // An approval is dated by its decision: the engine may write the event hours later, on its next tick.
  const approved = events.filter((e) => e.kind === "approval" && e.decision === "approved" && (Date.parse(e.decidedAt) || at(e)) >= since);
  const defects = new Map();
  for (const e of of("supervisor.defect")) if (!defects.has(e.issue)) defects.set(e.issue, { issue: e.issue, title: e.title ?? "", at: e.at });
  return {
    since: since ? new Date(since).toISOString() : null,
    swaps: of("supervisor.handoff").length,
    permissions: { approved: flow.autopilot, escalated: Object.values(flow.human).reduce((s, n) => s + n, 0) + flow.unrecorded.open },
    code: { approved: approved.filter((e) => e.role === "supervisor").length, escalated: approved.filter((e) => e.role !== "supervisor").length },
    defects: [...defects.values()],
  };
}

// Shared reader for CLI `supervisor summary` and `engine serve --stdio` op `supervisor-summary`.
export function readSupervisorSummary(dir, sinceArg = "1d") {
  const since = parseSince(sinceArg ?? "1d");
  return supervisorDay(readEvents(dir, { since: since ? since - SUPERVISOR_LOOKBACK_MS : null }), { since });
}

const STATS_EVENT_KINDS = new Set([...PERMISSION_KINDS, "supervisor.allow", "permission.timeout", "merged"]);

function parseSinceMs(value) {
  if (value == null) return null;
  return typeof value === "string" ? Date.parse(value) : value;
}

export function readStatsState(dir, since, untilOrSource, source) {
  // Backward compatible: the third argument used to be the source.
  let until = null;
  if (untilOrSource !== undefined && typeof untilOrSource === "object" && untilOrSource !== null && typeof untilOrSource.events === "function") {
    source = untilOrSource;
  } else {
    until = untilOrSource ?? null;
    source ??= deliverySource(dir);
  }
  const runRecords = source.runs();
  const baseSince = parseSinceMs(since);
  const baseUntil = parseSinceMs(until);
  const beforeUntil = (events) =>
    baseUntil === null || baseUntil === undefined || !Number.isFinite(baseUntil)
      ? events
      : events.filter((e) => Date.parse(e.at) < baseUntil);
  let read = ({ since: reqSince = null, kinds } = {}) => beforeUntil(source.events({ since: reqSince, kinds }));
  if (baseSince != null && Number.isFinite(baseSince)) {
    const lowerBound = baseSince - MAX_ALLOW_MS;
    const cached = source.events({ since: lowerBound, kinds: STATS_EVENT_KINDS });
    read = ({ since: reqSince = null, kinds } = {}) => {
      const reqFrom = parseSinceMs(reqSince);
      if (Number.isNaN(reqFrom)) return [];
      if (reqFrom == null || reqFrom < lowerBound || (kinds && [...kinds].some((k) => !STATS_EVENT_KINDS.has(k)))) {
        // A delivery read for the previous window starts before the cached lower bound;
        // the upper bound still applies.
        return beforeUntil(source.events({ since: reqSince, kinds }));
      }
      return beforeUntil(cached.filter((e) => (!kinds || kinds.has(e.kind)) && Date.parse(e.at) >= reqFrom));
    };
  }
  return {
    runRecords,
    merged: (mSince) => read({ since: mSince, kinds: new Set(["merged"]) }),
    permissions: readPermissionStats(dir, since, read),
    asks: askStats(dir, { since, runRecords: () => runRecords, read }),
  };
}

export function formatPermissionStats(s) {
  if (!s.total.requests) return "";
  const pct = (x) => (x == null ? "-" : `${Math.round(x * 100)}%`);
  const row = (label, t) => `  ${label.padEnd(12)} ${String(t.requests).padStart(5)} req · ${t.rule} rule · ${t.denied} denied · ${t.pending} asked · ${t.unattended} unattended · manual ${pct(t.manualRate)} · runs ${t.manualRuns}/${t.runs} (${pct(t.runRate)})`;
  return [
    "",
    `Permission requests (manual = asked you, or approved by unattended-allow; oldest event read ${s.from})`,
    row("total", s.total),
    ...s.byRole.map((r) => row(r.role, r)),
    ...s.byDay.map((r) => row(r.day, r)),
    ...(s.top.length ? ["  Most asked:", ...s.top.map((c) => `    ${String(c.count).padStart(4)}  ${c.command}  (e.g. ${c.example})`)] : []),
  ].join("\n");
}
