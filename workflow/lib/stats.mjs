// Per-agent statistics (`apm-flow stats`): runs, time, tokens and an API-equivalent cost for each role, read from the
// transcripts the agent CLIs already keep on this machine, and the dispatcher's runs.jsonl for agy. Only that file is
// recorded by the kit, and nothing here runs unless asked.
//   Claude Code: ~/.claude/projects/<cwd as slug>/<session>.jsonl and <session>/subagents/agent-<id>.jsonl (+ .meta.json)
//   Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (session_meta.cwd, cumulative token_count events)
//   Antigravity: its conversations are binary (docs/reports/agent-stats.md), so the dispatcher records the usage agy
//                prints with --output-format json in <state dir>/runs.jsonl. Runs started any other way are not seen.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "./state.mjs";

export const RUN_LOG = "runs.jsonl";

// API list prices in USD per million tokens (Claude API, standard speed). cacheWrite is the 5-minute write, cacheWrite1h
// the 1-hour write. A subscription is not billed per token: the cost is what the same tokens would cost on the API.
export const PRICES = {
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
export const ROLES = ["overseer", "implementer", "verifier", "lander", "reviewer", "planner", "other"];
export const GROUP_BY = ["role", "issue", "provider", "model", "run"];
// A pause longer than this between two transcript entries is idle time (waiting for a maintainer or a call-back),
// not work. Long tool calls such as the CI gate stay under it.
export const IDLE_MS = 30 * 60_000;

const home = () => process.env.HOME || os.homedir();
const TOKEN_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"];
const zero = () => Object.fromEntries(TOKEN_KEYS.map((k) => [k, 0]));
const addTokens = (a, b) => TOKEN_KEYS.forEach((k) => (a[k] += b[k] || 0));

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

// Role, phase and numbers from a prompt. null when the text says nothing about an APM role.
export function classify(text) {
  const s = String(text || "");
  const num = (re) => Number(re.exec(s)?.[1]) || null;
  const issue = num(/\bissue\s*#?(\d+)/i);
  const pr = num(/\b(?:PR|pull request)\s*#?(\d+)/i);
  const phase = /\b(implement|revise|land)\b["”]?\s+phase\b/i.exec(s)?.[1] || /\bphase\s*[:"“]?\s*(implement|revise|land)\b/i.exec(s)?.[1];
  // The overseer is never classified from text (a prompt may mention it); readClaude finds it by what the session ran.
  let role = null;
  // The specific verbs come first: a call-back such as "the verifier passed PR #45, land it" is a lander's.
  if (phase) role = phase.toLowerCase() === "land" ? "lander" : "implementer";
  else if (/\bland (?:PR|pull request|it)\b/i.test(s)) role = "lander";
  else if (/\b(?:implement|design draft for|fix) issue\b/i.test(s) || /\brevise (?:PR|issue)\b/i.test(s)) role = "implementer";
  else if (/apm-verifier|\bverify (?:PR|pull request)\b|\bverifier\b/i.test(s)) role = "verifier";
  else if (/code-review|review the changes|\breview(?:er)? slice|\breview round|\bround[ -]\d (?:code[ -])?review/i.test(s)) role = "reviewer";
  else if (/\bplanner\b/i.test(s)) role = "planner";
  return role ? { role, phase: phase ? phase.toLowerCase() : null, issue, pr } : null;
}

// The text a person or a parent agent typed, or "" for tool results and harness notices. A message the parent sends a
// running or finished subagent (the overseer calling an implementer back to land) is a meta entry that says so.
function promptText(e) {
  if (e.type !== "user") return "";
  const c = e.message?.content;
  const text = typeof c === "string" ? c : Array.isArray(c) && !c.some((b) => b?.type === "tool_result") ? c.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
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

// One Claude Code transcript (a session or a subagent) as runs. A prompt that names another role or issue starts a new
// run, so an implementer called back to land counts its landing as a lander run. base: { id, role, issue, pr, label }
// to use until a prompt says otherwise. Only entries at or after `since` count; earlier prompts still classify.
export function claudeRuns(entries, base, prices = {}, since = 0) {
  const runs = [];
  let cur = null;
  const open = (c) => {
    cur = { provider: "claude", id: base.id, role: c.role, phase: c.phase || null, issue: c.issue ?? null, pr: c.pr ?? null, label: base.label || "", times: [], byModel: {}, messages: 0 };
    runs.push(cur);
  };
  const seen = new Map(); // message id -> [run, usage]: one message spans several entries with the same usage
  const overseer = base.role === "overseer";
  for (const e of entries) {
    const text = overseer ? "" : promptText(e);
    const c = text ? classify(text) : null;
    if (!cur) open(c ? { ...c, issue: c.issue ?? base.issue, pr: c.pr ?? base.pr } : base);
    // A new role or phase starts a new run; a passing mention of another issue does not.
    else if (c && (c.role !== cur.role || (c.phase && (c.phase !== cur.phase || (c.issue && c.issue !== cur.issue))))) open({ ...c, issue: c.issue ?? cur.issue, pr: c.pr ?? cur.pr });
    const t = Date.parse(e.timestamp);
    if (!Number.isFinite(t) || t < since) continue;
    cur.times.push(t);
    const m = e.message;
    if (e.type === "assistant" && m?.usage && m.model && m.model !== "<synthetic>") seen.set(m.id || e.uuid, [seen.get(m.id || e.uuid)?.[0] || cur, m.model, m.usage]);
  }
  for (const [run, model, u] of seen.values()) {
    const w1h = u.cache_creation?.ephemeral_1h_input_tokens || 0;
    const w5m = u.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens || 0) - w1h);
    const t = { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: w5m, cacheWrite1h: w1h };
    addTokens((run.byModel[model] ||= zero()), t);
    run.messages++;
  }
  // A run without a model call (a harness entry before the first prompt, or only entries before `since`) is dropped.
  return runs.filter((r) => r.times.length && r.messages).map((r) => finishRun(r, prices));
}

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
  try {
    lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {}
  return {
    lines,
    *entries() {
      for (const l of lines) {
        const e = parse(l);
        if (e) yield e;
      }
    },
  };
};
const readLines = (file) => [...jsonl(file).entries()];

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

// Whether a Codex session ran in this repository, from its first line only, so other repositories' logs are not parsed.
const codexInRepo = (file, root) => {
  try {
    const cwd = JSON.parse(firstLine(file))?.payload?.cwd;
    return typeof cwd === "string" && (cwd === root || cwd.startsWith(`${root}${path.sep}`));
  } catch {
    return true; // an unexpected first line: let codexRun decide from the whole file
  }
};

// Claude Code names a project directory after its cwd with every character other than a letter or digit as "-".
export const claudeSlug = (dir) => dir.replace(/[^A-Za-z0-9]/g, "-");

// The project directories for this repository: the primary checkout and its worktrees.
export function claudeDirs(root, worktreeDir, projects = path.join(home(), ".claude", "projects")) {
  const slug = claudeSlug(root);
  const wt = `${claudeSlug(path.join(root, worktreeDir))}-`;
  try {
    return fs
      .readdirSync(projects)
      .filter((d) => d === slug || d.startsWith(wt))
      .map((d) => path.join(projects, d));
  } catch {
    return [];
  }
}

// An overseer session claims the repository (`apm-flow overseer claim`) or loads the apm-overseer skill.
export const ranOverseer = (e) =>
  e.type === "assistant" &&
  Array.isArray(e.message?.content) &&
  e.message.content.some((b) => b?.type === "tool_use" && (/^\s*apm-flow overseer claim\b/.test(b.input?.command || "") || b.input?.skill === "apm-overseer"));

// The issue of a worktree: a Claude project directory (…-issue-12) or a Codex cwd (…/issue-12).
export const issueFromDir = (dir) => Number(/[-/\\]issue-(\d+)$/.exec(dir)?.[1]) || null;
// A file last written before `since` has nothing in the window. One that vanished mid-scan is skipped.
const recent = (file, since) => {
  try {
    return !since || fs.statSync(file).mtimeMs >= since;
  } catch {
    return false;
  }
};

export function readClaude(root, worktreeDir, { since = 0, prices = {}, projects } = {}) {
  const runs = [];
  for (const dir of claudeDirs(root, worktreeDir, projects)) {
    const dirIssue = issueFromDir(dir);
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))) {
      const file = path.join(dir, f);
      const session = f.replace(/\.jsonl$/, "");
      if (recent(file, since)) {
        const t = jsonl(file);
        // The overseer is a long session in the primary checkout: one run for all of it, whatever it was asked.
        const isOverseer = t.lines.some((l) => /apm-flow overseer claim|apm-overseer/.test(l) && ranOverseer(parse(l) || {}));
        const base = { id: session, role: isOverseer ? "overseer" : "other", issue: dirIssue, pr: null, label: isOverseer ? "overseer session" : "" };
        runs.push(...claudeRuns(t.entries(), base, prices, since));
      }
      const subDir = path.join(dir, session, "subagents");
      if (!fs.existsSync(subDir)) continue;
      const subs = fs
        .readdirSync(subDir)
        .filter((s) => s.endsWith(".jsonl"))
        .map((s) => {
          const file = path.join(subDir, s);
          let meta = {};
          try {
            meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
          } catch {}
          const fromMeta = meta.agentType === "apm-verifier" ? { ...classify(meta.description), role: "verifier" } : classify(meta.description);
          return { file, meta, id: s.replace(/^agent-|\.jsonl$/g, ""), fromMeta };
        });
      const byId = new Map(subs.map((x) => [x.id, x]));
      // The issue a subagent worked on: its own description, else its parent's (a reviewer an implementer started).
      const issueOf = (x, depth = 0) => x.fromMeta?.issue ?? (depth < 5 && byId.get(x.meta.parentAgentId) ? issueOf(byId.get(x.meta.parentAgentId), depth + 1) : null);
      for (const x of subs) {
        if (!recent(x.file, since)) continue;
        // A subagent of a subagent is a reviewer, or a helper of one (code-review fans out).
        const role = x.fromMeta?.role || ((x.meta.spawnDepth || 1) >= 2 ? "reviewer" : "other");
        const base = { id: x.id, role, issue: issueOf(x) ?? dirIssue, pr: x.fromMeta?.pr ?? null, label: x.meta.description || "" };
        runs.push(...claudeRuns(jsonl(x.file).entries(), base, prices, since));
      }
    }
  }
  return runs;
}

// One Codex session as a run, or null when it ran elsewhere or not since `since`. Token counts are cumulative: the
// run's tokens are the last total less the last total before `since`.
export function codexRun(entries, root, prices = {}, since = 0) {
  const meta = entries.find((e) => e.type === "session_meta")?.payload;
  if (!meta?.cwd || !(meta.cwd === root || meta.cwd.startsWith(`${root}${path.sep}`))) return null;
  const texts = entries
    .filter((e) => e.type === "response_item" && e.payload?.role === "user")
    .flatMap((e) => (e.payload.content || []).filter((b) => b.type === "input_text").map((b) => b.text))
    .filter((t) => !/^\s*<|^# AGENTS\.md instructions\b/.test(t)); // environment context and the repository's AGENTS.md
  const c = texts.map(classify).find(Boolean) || { role: "other", phase: null, issue: null, pr: null };
  const counts = entries.filter((e) => e.payload?.type === "token_count" && e.payload.info?.total_token_usage);
  const totals = (u) => (u ? { input: (u.input_tokens || 0) - (u.cached_input_tokens || 0), output: u.output_tokens || 0, cacheRead: u.cached_input_tokens || 0, cacheWrite: u.cache_write_input_tokens || 0, cacheWrite1h: 0 } : zero());
  const before = totals(counts.filter((e) => Date.parse(e.timestamp) < since).at(-1)?.payload.info.total_token_usage);
  const t = totals(counts.at(-1)?.payload.info.total_token_usage);
  TOKEN_KEYS.forEach((k) => (t[k] = Math.max(0, t[k] - before[k])));
  const model = entries.filter((e) => e.type === "turn_context").at(-1)?.payload?.model || "codex";
  const times = entries.map((e) => Date.parse(e.timestamp)).filter((x) => Number.isFinite(x) && x >= since);
  if (!times.length) return null;
  const run = { provider: "codex", id: meta.id || meta.session_id, ...c, issue: c.issue ?? issueFromDir(meta.cwd), label: "", times, byModel: { [model]: t }, messages: counts.filter((e) => Date.parse(e.timestamp) >= since).length };
  return finishRun(run, prices);
}

export function readCodex(root, { since = 0, prices = {}, sessions = path.join(process.env.CODEX_HOME || path.join(home(), ".codex"), "sessions") } = {}) {
  const runs = [];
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
      if (depth < 3) walk(p, depth + 1);
      else if (n.endsWith(".jsonl")) files.push(p);
    }
  };
  // Every day directory: a session started long ago may still be written to. Files are then picked by mtime.
  walk(sessions, 0);
  for (const f of files) {
    if (!recent(f, since) || !codexInRepo(f, root)) continue;
    const run = codexRun(readLines(f), root, prices, since);
    if (run) runs.push(run);
  }
  return runs;
}

// Providers whose transcripts are read above. Their lines in runs.jsonl, if any, are skipped so no run counts twice.
export const TRANSCRIPT_PROVIDERS = ["claude", "codex"];

// The dispatcher's record of one run whose CLI keeps no readable transcript (agy): one JSON line appended to
// <state dir>/runs.jsonl. entry: {provider, pool, model, role, phase, issue, pr, id, status, start, end,
// durationSeconds, turns, tokens: {input, output, cacheRead, cacheWrite, cacheWrite1h}, usage (the CLI's own)}.
export function recordRun(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ v: 1, ...entry })}\n`);
}

// One runs.jsonl record as a run. Its time is the CLI's own duration, else end less start.
export function loggedRun(rec, prices = {}) {
  const start = Date.parse(rec.start);
  const end = Date.parse(rec.end);
  const t = zero();
  addTokens(t, rec.tokens || {});
  const id = String(rec.id || `${rec.provider}-${rec.issue ?? "x"}-${rec.phase ?? "x"}-${rec.start}`);
  const run = {
    provider: rec.provider, id, role: ROLES.includes(rec.role) ? rec.role : "other", phase: rec.phase || null, issue: rec.issue ?? null, pr: rec.pr ?? null,
    label: rec.pool ? `${rec.provider}:${rec.pool}` : "", times: [start, end].filter(Number.isFinite), byModel: { [rec.model || rec.provider]: t }, messages: Number(rec.turns) || 1,
  };
  const out = finishRun(run, prices);
  out.activeMs = Number.isFinite(rec.durationSeconds) ? Math.round(rec.durationSeconds * 1000) : Number.isFinite(end - start) ? Math.max(0, end - start) : 0;
  return out;
}

// The runs recorded in runs.jsonl, except providers read from transcripts. A run counts when it ended at or after
// `since`, as a whole (there is one record per run).
export function readRunLog(file, { since = 0, prices = {} } = {}) {
  const runs = [];
  for (const rec of jsonl(file).entries()) {
    if (!rec?.provider || TRANSCRIPT_PROVIDERS.includes(rec.provider)) continue;
    const end = Date.parse(rec.end ?? rec.start);
    if (!Number.isFinite(end) || end < since) continue;
    runs.push(loggedRun(rec, prices));
  }
  return runs;
}

// "7d", "12h", "2026-12-01" -> epoch ms; "" or "all" -> 0.
export function parseSince(value, now = Date.now()) {
  if (!value || value === "all") return 0;
  const m = /^(\d+)([dh])$/.exec(value);
  if (m) return now - Number(m[1]) * (m[2] === "d" ? 86400_000 : 3600_000);
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw new Error(`--since: a duration such as 7d or 12h, a date such as 2026-12-01, or all (got "${value}")`);
  return t;
}

// root: the primary checkout. Run from a linked worktree, config.root is that worktree, whose transcripts are a subset.
// Each run counts only its activity at or after `since`.
// runLog: the dispatcher's runs.jsonl in the state directory.
export function collect(config, { root = config.root, since = 0, projects, sessions, runLog = path.join(statePath(root), RUN_LOG) } = {}) {
  const prices = config.stats?.prices || {};
  const runs = [...readClaude(root, config.worktreeDir, { since, prices, projects }), ...readCodex(root, { since, prices, sessions }), ...readRunLog(runLog, { since, prices })];
  return runs.sort((a, b) => String(a.start).localeCompare(String(b.start)));
}

// One agent can make several runs (an implementer called back to land), so the role and issue are part of the key.
const runKey = (r) => `${r.provider}:${r.id.slice(0, 12)} ${r.role}${r.phase ? `/${r.phase}` : ""}${r.issue ? ` #${r.issue}` : ""}`;

// Totals per group. by: role, issue, provider, model (a run that used several models counts in each) or run.
export function group(runs, by = "role") {
  const rows = new Map();
  const add = (key, run, tokens, cost, unpriced) => {
    const row = rows.get(key) || { key, runs: 0, activeMs: 0, messages: 0, tokens: zero(), costUsd: 0, unpriced: false };
    row.runs++;
    row.activeMs += run.activeMs;
    row.messages += run.messages;
    addTokens(row.tokens, tokens);
    row.costUsd += cost || 0;
    row.unpriced ||= unpriced;
    rows.set(key, row);
  };
  for (const r of runs) {
    if (by === "model") for (const [m, x] of Object.entries(r.models)) add(m, r, x.tokens, x.costUsd, x.costUsd === null);
    else {
      const key = by === "issue" ? (r.issue ? `#${r.issue}` : "-") : by === "run" ? runKey(r) : r[by] || "-";
      add(key, r, r.tokens, r.costUsd, r.unpriced.length > 0);
    }
  }
  const order = (k) => (by === "role" ? ROLES.indexOf(k) : 0);
  return [...rows.values()].sort((a, b) => order(a.key) - order(b.key) || b.costUsd - a.costUsd || String(a.key).localeCompare(String(b.key)));
}

const human = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const minutes = (ms) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};

export function format(rows, by, { runs = [], since = 0 } = {}) {
  const head = [by, "runs", "time", "input", "output", "cache read", "cache write", "est. cost"];
  const body = rows.map((r) => [r.key, String(r.runs), minutes(r.activeMs), human(r.tokens.input), human(r.tokens.output), human(r.tokens.cacheRead), human(r.tokens.cacheWrite + r.tokens.cacheWrite1h), `$${r.costUsd.toFixed(2)}${r.unpriced ? "*" : ""}`]);
  const w = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells) => cells.map((c, i) => (i ? c.padStart(w[i]) : c.padEnd(w[i]))).join("  ");
  const total = rows.reduce((s, r) => s + r.costUsd, 0);
  const notes = [
    `${since ? `Since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")}Z` : "All time"}; ${runs.length} run(s); est. cost $${total.toFixed(2)} at API list prices (a subscription is not billed per token).`,
    "time: active time, without pauses over 30 minutes. Antigravity (agy) runs count only when the dispatcher started them.",
    ...(rows.some((r) => r.unpriced) ? ["*: some tokens are for a model without a price; add it under stats.prices in .github/apm.yml."] : []),
  ];
  return rows.length ? [line(head), ...body.map(line), "", ...notes].join("\n") : `No agent runs found for this repository. ${notes[1]}`;
}
