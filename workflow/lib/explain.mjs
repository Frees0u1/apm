// `apm-flow permissions explain` and `permissions replay` (design 7.5): what the broker would do with a request, and
// what it would do today with the requests it saw before. Both call broker.decide, so they cannot disagree with it.
import fs from "node:fs";
import { covers, coversEntry, coversUnit, decide, normalize, pathWords, patternFor, readableMatch, unitsOf } from "./broker.mjs";
import { matches } from "./rules.mjs";
import { unwrapShellC } from "./shell-loop.mjs";
import { parseCommand, simples } from "./parse-cmd.mjs";
import { rolePolicy } from "./policy.mjs";
import { readEvents } from "./engine/store.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { formatRange } from "./engine/state/common.mjs";
import { listRuns, readRun } from "./engine/runs.mjs";
import { brokerContext, findBindingForPermission } from "./engine/permissions.mjs";
import { requestFromSubject } from "./broker-request.mjs";
import { validateEntry } from "./config/permission-entries.mjs";

export function permissionMatch(dir, { role, pattern, decision = "allow", run, request }, now = Date.now()) {
  const errors = validateEntry({ role, match: pattern, decision });
  if (errors.length) throw new Error(errors.join(", "));
  if (Boolean(run) !== Boolean(request)) throw new Error("use --run and --request together");
  const entry = { role, pattern, decision };
  const hits = (record, ask) => coversEntry(entry, record, requestFromSubject(ask.subject, { provider: record.provider, rule: ask.rule }));
  const seen = new Set();
  for (const event of readEvents(dir, { kind: "permission", since: now - 7 * 86400000 }, { migrate: false })) {
    if (event.request != null && Date.parse(event.at) <= now && hits(event, event)) seen.add(JSON.stringify([event.run, event.request]));
  }
  let coversRequest = null;
  if (run) {
    const live = readRun(dir, run);
    const binding = findBindingForPermission(stateOf(dir), run, request);
    const record = live?.permissions?.[request] === "pending" ? live : binding && { ...binding, role: "implementer" };
    const ask = record?.asks?.[request];
    coversRequest = Boolean(ask && record.permissions?.[request] === "pending" && hits(record, ask));
  }
  return { count: seen.size, window: "7d", coversRequest };
}

const TIERS = ["tier-0 (hard invariant)", "tier-1 (grant or configured rule)", "tier-2 (kit default)", "tier-3 (manifest and capabilities)"];

// The context a run of `role` is judged in is the engine's own, built in engine/permissions.mjs.
export { brokerContext };

// A Paseo-shaped request for a command line, or for a named tool and its input.
export const requestFor = ({ command, tool, input }) => (command != null ? { id: "explain", name: "Bash", kind: "tool", input: { command } } : { id: "explain", name: tool, kind: "tool", input: input || {} });

// { decision, tier, rule, subject, parsed[], capability, hint } for one request.
export function explain({ config, grants = [], role, provider = "claude", command, tool, input, cwd, state }) {
  const request = requestFor({ command, tool, input });
  const ctx = brokerContext(config, { role, provider, cwd, state, request });
  const policy = rolePolicy(config, role);
  const d = decide({ run: { role, provider }, policy, grants, request, ctx });
  const req = normalize(request, provider);
  const units = unitsOf(req, ctx);
  const tree = req.kind === "command" ? parseCommand(req.command) : null;
  const parsed = tree ? simples(tree).map((s) => `command ${s.words[0]} ${JSON.stringify(s.words.slice(1))}${s.env.length ? ` env ${s.env.map((e) => e.name).join(",")}` : ""}${s.hasSubstitution ? " (substitution)" : ""}`) : [`${req.kind}${req.path ? ` ${req.path}` : req.server ? ` ${req.server}/${req.tool}` : ""}`];
  const cap = d.cap ?? units.find((u) => u.cap)?.cap ?? null;
  const paths = req.kind === "read" ? [req.path ?? "."] : tree ? simples(tree).flatMap((s) => pathWords(s.words.join(" "), s.words)) : [];
  const entries = [...new Set(paths.map((p) => readableMatch(p, ctx)).filter(Boolean).map((r) => `${r.entry} (${r.source})`))];
  return {
    readable: entries.length ? entries.join(", ") : null,
    decision: d.decision === "approve" ? "allow" : d.decision === "pending" ? "ask" : "deny",
    tier: TIERS[d.tier ?? 3], rule: d.rule, held: d.held ?? null, heldWhy: d.heldWhy ?? null, subject: d.subject, parsed,
    capability: cap ? `${cap} (${rolePolicy(config, role).caps.includes(cap) ? "in" : "not in"} policy: ${policy.policy})` : null,
    hint: hintOf(d, req, request, { provider, role }),
  };
}

// The hint of a decision: the pending-line hint for a command that waits, the broker's deny message for a deny.
function hintOf(d, req, request, { provider, role }) {
  if (d.decision === "deny") return d.response?.message ?? null;
  return d.decision === "pending" && req.kind === "command" ? pendingHint(d, req.command, request, provider, role) : null;
}

export function pendingHint(d, command, request, provider, role) {
  if (/\$\(gh (?:pr|issue|run) (?:view|list)\b/.test(command)) {
    return "Run the gh read separately. Assign its result to a variable and use the variable in the next command.";
  }
  return hintFor(d.rule, patternFor(request, provider), role);
}

// The pending-line hint. A line with no grant pattern (patternFor is null) proposes `command <program> *` when the rule
// names a plain program (`needs:command/<program>`), else only "Allow once": never the text `null`.
function hintFor(rule, pattern, role) {
  const program = /^needs:command\/([\w.+-]+)$/.exec(String(rule))?.[1];
  const match = pattern ?? (program ? `${program} *` : null);
  if (!match) return 'answer "Allow once"; no rule pattern fits this line';
  const add = `the maintainer can run apm-flow permissions entry add --role ${role} --match "${match}" --decision allow, or add { match: "command ${match}", decision: allow } under permissions.rules.${role}`;
  return pattern ? `${add}, or answer "Always allow"` : `${add}, or answer "Allow once"`;
}

export function formatExplain(e) {
  const rows = [["decision", e.decision], ["tier", e.tier], ["rule", e.rule], ["held", e.held], ["held why", e.heldWhy], ...e.parsed.map((p, i) => [i ? "" : "parsed", p]), ["capability", e.capability], ["readable", e.readable], ["hint", e.hint]];
  return rows.filter(([, v]) => v).map(([k, v]) => `${k ? `${k}:`.padEnd(12) : " ".repeat(12)}${v}`).join("\n");
}

// The request an event's subject stands for, or null when it cannot be rebuilt.
function rebuild(ev, key, all) {
  const { subject } = ev;
  const m = /^(Read|Edit|Write) (.+)$/.exec(subject);
  if (m) return { id: key, name: "execute", kind: "tool", input: {}, detail: { type: m[1] === "Read" ? "read" : "edit", filePath: m[2] } };
  if (all) {
    const mcp = /^mcp ([^/\s]+)\/(\S+)$/.exec(subject);
    if (mcp) return { id: key, name: `mcp__${mcp[1]}__${mcp[2]}`, kind: "tool", input: {} };
    if (/^(Read|Edit|Write)$/.test(subject)) return null;
  }
  if ((/^[^:]+: /.test(subject) && ev.rule === "unknown") || /^needs:(?!command)/.test(String(ev.rule))) return null;
  return { id: key, name: "Bash", kind: "tool", input: { command: subject } };
}

// The requests of the event log, one per request id (the first decision), rebuilt from their subject. An event whose
// subject is not a command or a Read/Edit of a path cannot be rebuilt and is counted as skipped.
// `all` (the candidate preview) also rebuilds an MCP call from its recorded `mcp <server>/<tool>` subject, and counts a bare
// tool name (a denial summary: `Read` with no path) as skipped, since neither can be judged as a shell command.
export function replayRequests(dir, { since = null, all = false } = {}) {
  const roles = new Map(listRuns(dir).map((r) => [r.run, { role: r.role, provider: r.provider, cwd: r.cwd ?? null }]));
  const seen = new Set();
  const out = [];
  let skipped = 0;
  for (const ev of readEvents(dir, { kind: "permission", since })) {
    const key = `${ev.run ?? "supervisor"}:${ev.request}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const who = ev.run ? roles.get(ev.run) : { role: ev.role ?? "supervisor", provider: ev.provider ?? null, cwd: null };
    if (!who || !ev.subject) { skipped++; continue; }
    const request = rebuild(ev, key, all);
    if (!request) { skipped++; continue; }
    out.push({ ...who, ev, request });
  }
  return { requests: out, skipped };
}

// Each request again under today's config and grants. Groups the ones that waited for the maintainer (`pending`) by what
// settles them now. Each request is judged in the worktree its run recorded; one with no recorded worktree, or whose
// directory is gone, is not judged and is counted under `unjudged` by reason. The supervisor has no worktree.
export function replay({ config, grants = [], dir, since = null }) {
  const { requests, skipped } = replayRequests(dir, { since });
  const was = requests.filter((r) => r.ev.decision === "pending");
  const groups = { allowed: new Map(), denied: new Map(), granted: new Map(), entries: new Map(), asks: [], unjudged: new Map() };
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const r of was) {
    const cwd = r.cwd;
    if (r.role !== "supervisor") {
      if (!cwd) { bump(groups.unjudged, "no worktree recorded"); continue; }
      if (!isDir(cwd)) { bump(groups.unjudged, "worktree gone"); continue; }
    }
    const d = decide({ run: { role: r.role, provider: r.provider }, policy: rolePolicy(config, r.role), grants, request: r.request, ctx: brokerContext(config, { role: r.role, provider: r.provider, cwd, state: dir, request: r.request }) });
    if (d.decision !== "pending" && d.rule.startsWith("entry:")) bump(groups.entries, `${d.rule} (${d.decision === "approve" ? "allow" : "deny"})`);
    else if (d.decision === "approve") bump(d.grant ? groups.granted : groups.allowed, d.grant ? d.rule : d.rule);
    else if (d.decision === "deny") bump(groups.denied, d.rule);
    else groups.asks.push({ role: r.role, subject: d.subject, waitMs: r.ev.waitMs ?? null });
  }
  return { total: requests.length, pending: was.length, skipped, range: stateOf(dir).range(), ...groups };
}

// How many recent requests a candidate entry would match (the board's preview before a save). The candidate is judged
// with the broker's own matchers: a `local` entry is a glob (`covers`, and `coversUnit` for an ask or deny on one
// command of a joined line), a `repo` entry is a rule (`matches` over the request's units). Every rebuilt request of the
// window counts, not only the ones that waited. A request of another role than the entry's is not counted. One with no
// worktree to judge it in is counted under `unjudged`, as in `replay`.
export function replayCandidate({ config, dir, since = null, candidate }) {
  const errors = validateEntry({ ...candidate, scope: candidate.scope ?? "local" });
  if (errors.length) throw new Error(`candidate entry: ${errors.join("; ")}`);
  const { requests, skipped } = replayRequests(dir, { since, all: true });
  // The total counts the requests the entry could apply to: a request of another role is not in it.
  const mine = requests.filter((r) => candidate.role === "*" || candidate.role === r.role);
  let matched = 0;
  let unjudged = 0;
  for (const r of mine) {
    if (r.role !== "supervisor" && (!r.cwd || !isDir(r.cwd))) { unjudged++; continue; }
    const ctx = brokerContext(config, { role: r.role, provider: r.provider, cwd: r.cwd, state: dir, request: r.request });
    if (candidateHits(candidate, r, r.request, ctx)) matched++;
  }
  return { matched, total: mine.length, unjudged, skipped, range: stateOf(dir).range() };
}

// Whether the candidate covers the request, or the command inside `sh -c '…'` (the broker judges that inner command first).
function candidateHits(candidate, r, request, ctx) {
  const req = normalize(request, r.provider);
  const units = unitsOf(req, ctx);
  const g = { role: candidate.role, pattern: candidate.match, decision: candidate.decision };
  if (candidate.scope === "repo" ? units.some((u) => matches(candidate.match, u)) : covers(g, r, req) || coversUnit(g, r, req, units)) return true;
  const inner = req.kind === "command" ? unwrapShellC(req.command) : null;
  return inner !== null && candidateHits(candidate, r, { ...request, input: { ...request.input, command: inner } }, ctx);
}

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

const groupLine = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} (${n})`).join(", ");
export function formatReplay(r, { profile = "default", since = null } = {}) {
  const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
  const lines = [`Replaying ${r.pending} historical pending request${r.pending === 1 ? "" : "s"} (of ${r.total} permission checks${since ? ` since ${since}` : ""}) against profile "${profile}":`, ""];
  if (r.allowed.size) lines.push(`Now allowed by rules (${sum(r.allowed)}):`, `  ${groupLine(r.allowed)}`);
  if (r.denied.size) lines.push(`Now denied (${sum(r.denied)}):`, `  ${groupLine(r.denied)}`);
  if (r.granted.size) lines.push(`Now allowed by grants (${sum(r.granted)}): ${[...r.granted.keys()].join(", ")}`);
  if (r.entries?.size) lines.push(`Now settled by your entries (${sum(r.entries)}): ${[...r.entries.keys()].join(", ")}`);
  lines.push(r.asks.length ? `Would still ask (${r.asks.length}):` : "Would still ask: none");
  r.asks.forEach((a, i) => lines.push(`  #${i + 1}  ${a.role}  ${a.subject}${a.waitMs ? `  (waited ${Math.round(a.waitMs / 1000)}s)` : ""}`));
  if (r.unjudged.size) lines.push(`Not judged, worktree unknown or gone (${sum(r.unjudged)}): ${groupLine(r.unjudged)}`);
  if (r.range) lines.push("", formatRange(r.range));
  if (r.skipped) lines.push("", `${r.skipped} event${r.skipped === 1 ? "" : "s"} could not be rebuilt and were skipped.`);
  return lines.join("\n");
}
