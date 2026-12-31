// The Paseo backend: the launcher interface (../backend.mjs) over the
// @getpaseo/client PaseoApi. The only backend implemented.
//
// - Connection: the engine's own daemon connection (connectEngine): the daemon's owner socket, or for an older daemon
//   TCP with ~/.paseo/local-credential, read again on every connect because the daemon rewrites it at start. It does not wait for a hook to hand it an API.
// - create: labels apm.repo / apm.issue / apm.pr / apm.role / apm.run (and apm.worktree), metadata { "apm.run", "apm.repo" } (the board's hooks nudge only that repository),
//   idempotencyKey = run id, never autoArchive (the engine archives after publishing). Returns the agent's cwd (its
//   worktree), where the engine reads the outbox. One worktree per issue: an
//   earlier run's live workspace with the same apm.worktree key is reused (workspaceId); otherwise
//   `api.workspaces.create` makes the worktree (checkout-branch, branch-off or checkout-pr) and its workspace *before*
//   the agent starts, so preConfine writes the first turn's deny list first. outputSchema only for Codex.
// - list: agents by label (per run for reconcile), archived ones included, so the engine reconciles every tick without
//   hook events.
// - lastTurn: the final turn's assistant text from the timeline.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { connectPaseo } from "../../../../server/paseo-connect.mjs";
import { agentProjectName, DRAFT_REQUEST_TITLE, ensureAgentProject, listAllWorkspaces } from "../../../../server/paseo-workspace.mjs";
export { agentProjectName, DRAFT_REQUEST_TITLE };
import { acceptsOutputSchema, BYPASS_MODES, hasObservableSkills, paseoModeAlias, PROVIDER_IDS, providerFor } from "../../providers/index.mjs";
import { realPath } from "../../paths.mjs";
import { toPaseo } from "../models.mjs";
import { isTransportError } from "../../../../shared/transport.mjs";
import { firstLine } from "../../../../shared/helpers.mjs";
import { ignore } from "../../../../shared/ignore.mjs";

export const PASEO_KIND = "paseo";
export const MANUAL_USAGE_REFRESH_MS = 15 * 60_000;
const PAGE = 100;
const MAX_PAGES = 50;
const ARCHIVED_TAG = "Archived";
const OUTDATED_TAG = "Outdated";
const TAG_PREFIX = /^\[(Archived|Outdated)\]\s+/;

// Marks a Paseo agent title with `[Archived]` or `[Outdated]` idempotently; returns null when no change is needed.
export function markAgentTitle(title, tag = ARCHIVED_TAG) {
  const raw = typeof title === "string" ? title.trim() : "";
  if (!raw) return null;
  const match = raw.match(TAG_PREFIX);
  if (match) {
    if (match[1] === tag || match[1] === ARCHIVED_TAG) return null;
    return `[${tag}] ${raw.slice(match[0].length)}`;
  }
  return `[${tag}] ${raw}`;
}

// Whether two folders are the same one (real paths: macOS spells /var and /private/var both).
function sameFolder(a, b) {
  return realPath(a) === realPath(b);
}

const agentRank =(a) => (a.archived ? 2 : a.status === "running" || a.status === "initializing" || a.pendingPermissions > 0 ? 0 : 1);

// Opens the engine's own connection ({ api, close }, server/paseo-connect.mjs). The SDK is loaded on demand, so the
// CLI's other commands do not need it installed. It is a dependency of this package, so the global install has it too.
export async function connectEngine(opts = {}, load = (name) => import(name)) {
  let sdk;
  try {
    const [{ DaemonClient }, { createPaseoApi }, { createHostClient }] = await Promise.all([load("@getpaseo/client/internal/daemon-client"), load("@getpaseo/client"), load("@getpaseo/client/node")]);
    sdk = { DaemonClient, createPaseoApi, createHostClient };
  } catch (e) {
    if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e;
    throw Object.assign(new Error("@getpaseo/client is not installed: reinstall apm-flow (npm install -g github:Frees0u1/apm)"), { code: "NO_SDK" });
  }
  return connectPaseo(sdk, opts);
}

// Runs fn with the connection `connect` opens and closes it on every exit, return or throw. `connect` may return null
// (no connection wanted): nothing is closed then. Nothing may run between connect and the try.
export async function withPaseo(connect, fn) {
  const paseo = await connect();
  try {
    return await fn(paseo);
  } finally {
    await paseo?.close();
  }
}

// Runs fn(backend) and disposes the backend on every exit, return or throw. Null backend is a no-op.
export async function withBackend(backend, fn) {
  try {
    return await fn(backend);
  } finally {
    backend?.dispose?.();
  }
}

// An agent snapshot in the shape backend.list() returns.
export function agentView(agent, lastFailure = undefined) {
  const sessionId = agent.persistence?.sessionId ?? agent.runtimeInfo?.sessionId;
  return {
    handle: { kind: PASEO_KIND, agentId: agent.id, workspaceId: agent.workspaceId ?? null, cwd: agent.cwd ?? null },
    labels: agent.labels ?? {},
    metadata: agent.metadata ?? {},
    title: agent.title ?? null,
    provider: agent.provider ?? null,
    model: agent.runtimeInfo?.model ?? agent.model ?? null,
    status: agent.status,
    pendingPermissions: Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0,
    requests: Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions : [],
    archived: Boolean(agent.archivedAt),
    modeId: agent.runtimeInfo?.modeId ?? agent.currentModeId ?? null,
    updatedAt: agent.updatedAt ?? null,
    activeTurn: agent.activeTurn ?? null,
    lastError: agent.lastError ?? null,
    lastFailure: lastFailure === undefined ? (agent.lastError ? { error: agent.lastError } : null) : lastFailure,
    sessionKey: sessionId ? createHash("sha256").update(sessionId).digest("hex") : null,
  };
}

// A report message with less text than this around its block is a lead-in ("Done, verdict below."), not the details.
const LEAD_IN_MAX = 200;

function turnFailure(turn) {
  const failure = turn.findLast((e) => e.item?.type === "error" && e.item.message);
  return failure ? { at: failure.timestamp ?? null, error: failure.item.message } : null;
}

// Keep the error time separate when the timeline also contains assistant text.
export function finalTurn(entries = []) {
  const id = [...entries].reverse().find((e) => e.turnId)?.turnId ?? null;
  const turn = id ? entries.filter((e) => e.turnId === id) : entries;
  const said = turn.filter((e) => e.item?.type === "assistant_message");
  const failure = turnFailure(turn);
  if (!said.length) return failure && { id, text: "", ...failure };
  // The delivered text starts at the last message that holds the report block, so the progress lines the agent wrote
  // earlier in its turn are not published. When that message is only the block with a short lead-in, the details are in
  // the message before it and stay. A plan's block and text (an earlier message) stay too. No message with a block (a
  // re-ask is coming): all of them, as before.
  const holds = (fence) => (e) => new RegExp("```" + fence).test(e.item.text ?? "");
  let last = said.findLastIndex(holds("apm-report"));
  // A last message that is only a JSON object is the report too (a provider under an outputSchema, Codex, sends the bare
  // envelope as its final message). It starts the delivered text: the progress lines before it are dropped.
  const bare = last < 0 && /^\{[\s\S]*\}$/.test((said.at(-1).item.text ?? "").trim());
  if (bare) last = said.length - 1;
  const outside = (t) => t.replace(/```apm-(?:report|plan)[ \t]*\n[\s\S]*?\n?```/g, "").trim();
  let from = bare || (last > 0 && outside(said[last].item.text).length >= LEAD_IN_MAX) ? last : Math.max(last - 1, 0);
  if (last < 0) from = 0;
  const plan = said.findIndex(holds("apm-plan"));
  if (plan >= 0 && plan < from) from = plan;
  const texts = said.slice(from).map((e) => e.item.text);
  // A bare envelope joined to an earlier plan message is no longer the whole text, which the lenient parse needs to
  // read bare JSON. The fence makes it a block (a planner's plan, then its report).
  if (bare && from < last) texts[texts.length - 1] = "```apm-report\n" + texts.at(-1).trim() + "\n```";
  return {
    id, text: texts.join("\n\n"), at: said.at(-1).timestamp ?? null,
    ...(failure ? { error: failure.error, errorAt: failure.at } : {}),
  };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Parse a Muse read_skill result tag: <read-skill-result name="<skill>" status="ok">.
function museSkillName(content) {
  if (typeof content !== "string") return null;
  const tag = /<read-skill-result\b([^>]*)>/.exec(content);
  if (!tag) return null;
  const attrs = tag[1];
  const status = /\bstatus=["']([^"']+)["']/.exec(attrs)?.[1];
  if (status !== "ok") return null;
  const name = /\bname=["']([^"']+)["']/.exec(attrs)?.[1]?.trim();
  return name || null;
}

// A skill part of a shell path: `a` stays `a`, `{a,b}` becomes [a, b]. No shell runs. A name that still holds a brace,
// comma or glob character is no skill name and is dropped. A path that starts after a quote (`lead`) is quoted: the shell
// expands no brace list in it, so the braces name a folder and no skill is recorded.
function expandBraces(part, lead = "") {
  if (part.includes("{") && (lead === '"' || lead === "'")) return [];
  const m = /^\{([^{}]*)\}$/.exec(part);
  const items = m ? m[1].split(",").map((s) => s.trim()) : [part];
  return items.filter((s) => s && !/[{},*?[\]]/.test(s));
}

// The skills a run loaded, from timeline entries ({ item, timestamp }): a `Skill` tool call (Claude, CodeBuddy; the name is
// in `detail.label` for Claude, else in the call's input, whose key differs by provider build), a Muse `read_skill` tool
// call (`detail.filePath === "read_skill"` with `<read-skill-result name="..." status="ok">`), a read of
// `<skillsDir>/<name>/SKILL.md` (agy), or a shell command naming that file (Codex). Entries before `since` are ignored.
// One result per name, the first load. [{ name, via, at }].
function skillsIn(entries = [], { since = null, skillsDirs = [] } = {}) {
  const from = since ? Date.parse(since) : NaN;
  const home = (process.env.HOME || os.homedir() || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const dirs = skillsDirs
    .filter(Boolean)
    .map((d) => {
      const s = String(d).replace(/\\/g, "/").replace(/\/+$/, "");
      return home && (s === "~" || s.startsWith("~/")) ? `${home}${s.slice(1)}` : s;
    });
  const found = new Map();
  for (const e of entries) {
    const item = e?.item;
    if (item?.type !== "tool_call") continue;
    const at = e.timestamp ?? null;
    if (Number.isFinite(from) && at && Date.parse(at) < from) continue;
    // A call that failed or was canceled (a wrong name, a denied rule) loaded nothing.
    if (item.status === "failed" || item.status === "canceled") continue;
    let name = null;
    let via = null;
    const shellNames = [];
    if (/^skill$/i.test(item.name ?? "")) {
      const input = item.detail?.input ?? item.input ?? {};
      // Claude stores the call as a plain_text detail with no input: the skill name is the label.
      const label = item.detail?.type === "plain_text" ? item.detail.label : null;
      const value = input.skill ?? input.name ?? input.command ?? label;
      if (typeof value === "string" && value.trim()) {
        name = value.trim().replace(/^\//, "");
        via = "skill-tool";
      }
    } else if (item.detail?.type === "read" && item.detail.filePath === "read_skill") {
      const value = museSkillName(item.detail.content);
      if (value) {
        name = value;
        via = "skill-tool";
      }
    } else if (item.detail?.type === "read" && typeof item.detail.filePath === "string") {
      const file = item.detail.filePath.replace(/\\/g, "/");
      const m = /\/([^/]+)\/SKILL\.md$/.exec(file);
      if (m && dirs.some((d) => file.startsWith(`${d}/`))) {
        name = m[1];
        via = "skill-file";
      }
    } else if (item.detail?.type === "shell" && typeof item.detail.command === "string") {
      // A shell load (Codex: `sed -n 1,200p <skillsDir>/<name>/SKILL.md`): the command names the file. A project folder
      // may be written relative to the worktree, so a path is matched by its tail below the folder's last two parts.
      // A folder under the home folder may also be written `~/…`, `$HOME/…` or `${HOME}/…`. A `{a,b}` list in the skill
      // part names each skill. One command can name several files.
      const cmd = item.detail.command.replace(/\\/g, "/");
      for (const d of dirs) {
        const tail = d.split("/").slice(-2).join("/");
        const forms = [escapeRe(d), `(?:\\./)?${escapeRe(tail)}`];
        if (home && d.startsWith(`${home}/`)) {
          const rel = escapeRe(d.slice(home.length + 1));
          forms.push(`~/${rel}`, `\\$HOME/${rel}`, `\\$\\{HOME\\}/${rel}`);
        }
        const re = new RegExp(`(^|[\\s"'=])(?:${forms.join("|")})/([^/\\s"']+)/SKILL\\.md\\b`, "g");
        for (const m of cmd.matchAll(re)) shellNames.push(...expandBraces(m[2], m[1]));
      }
      if (shellNames.length) via = "skill-file";
    }
    if (name) shellNames.push(name);
    for (const n of shellNames) if (!found.has(n)) found.set(n, { name: n, via, at });
  }
  return [...found.values()];
}

const SKILL_PAGES = 20;

// An APM permission mode word (accept-edits, auto, plan) to one of the provider's Paseo mode ids, or null for the
// provider's default (mode ids are provider-specific).
export function pickMode(modes = [], wanted) {
  if (!wanted) return null;
  const camel = String(wanted).replace(/-(\w)/g, (_, c) => c.toUpperCase());
  const ids = modes.map((m) => m.id);
  const candidates = wanted === "plan" ? [wanted, camel, "read-only", "readOnly", "safe"] : [wanted, camel];
  return candidates.find((c) => ids.includes(c)) ?? null;
}

// Mode ids that differ from the APM word or its camelCase form come from the provider registry (modes.paseo):
// without them the expected mode of OpenCode or Muse resolved to null and resume could never match.

// Paseo's usage reports ({ reports: [{ sourceId, fetchedAt, successfulAt, report, lastSuccessful }] }) in the shape of the
// provider list (quota.mjs normalizeUsage): one entry per source, the newest successful report of its accounts; a source
// with no successful report is unavailable.
export function usageFromReports(payload) {
  const best = new Map();
  for (const r of payload?.reports || []) {
    const ok = r.report?.status === "available" ? { at: r.successfulAt ?? r.fetchedAt, report: r.report } : r.lastSuccessful ? { at: r.lastSuccessful.fetchedAt, report: r.lastSuccessful.report } : null;
    const cur = best.get(r.sourceId);
    if (!cur || (ok && (!cur.ok || Date.parse(ok.at) > Date.parse(cur.ok.at)))) best.set(r.sourceId, { ok, entry: r });
  }
  const providers = [...best].map(([providerId, { ok, entry }]) => ok
    ? { providerId, status: "available", fetchedAt: ok.at, windows: ok.report.windows || [], plan: ok.report.planLabel ?? null, error: null }
    : { providerId, status: entry.report?.status ?? "unavailable", fetchedAt: entry.fetchedAt, windows: [], error: null });
  return { fetchedAt: null, providers };
}

// `muse usage --json` (schemaVersion 1) -> a usage entry in the shape of usageFromReports, or null for any other shape.
// The session window and the weekly window each need a numeric usedPercent; one without it is dropped, and no window at
// all is unknown usage (never a zero).
export function usageFromMuseCli(stdout, providerId = "muse", now = Date.now()) {
  let doc;
  try { doc = JSON.parse(stdout); } catch { return null; }
  if (doc?.schemaVersion !== 1 || !doc.allowance || typeof doc.allowance !== "object") return null;
  const windows = [["session", "Session", doc.allowance.window], ["weekly", "Weekly", doc.allowance.weekly]]
    .filter(([, , w]) => typeof w?.usedPercent === "number")
    .map(([id, label, w]) => ({
      id, label, usedPct: w.usedPercent,
      resetsAt: Number.isFinite(w.resetsAtMs) ? new Date(w.resetsAtMs).toISOString().replace(/\.\d+Z$/, "Z") : null,
    }));
  if (!windows.length) return null;
  const fetchedAt = Number.isFinite(doc.asOfMs) ? new Date(doc.asOfMs).toISOString() : new Date(now).toISOString();
  return { providerId, status: "available", fetchedAt, windows, plan: typeof doc.allowance.tier === "string" ? doc.allowance.tier : null, error: null };
}

// The real runner of a usage probe: the CLI's stdout, or a throw (missing binary, non-zero exit, timeout).
const CLI_USAGE_TIMEOUT_MS = 10_000;
export const cliUsageRunner = () => (command, args) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: CLI_USAGE_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});
const CLI_USAGE_TTL_MS = 5 * 60_000;

// The waits before each reconnect of a read that failed on a broken connection: at most this many tries, 3.5 s in all.
export const RECONNECT_BACKOFF_MS = [500, 1000, 2000];

// `reconnect` (optional, from connectEngine): (delayMs) => Promise<{ api, client }>, a new connection made after the
// wait (the engine itself never waits, so the wait belongs to the connection). With it, a daemon read (modes, models,
// list, status) that fails on a broken connection reconnects with a capped backoff and runs again.
// `cliUsage` (optional): (command, args) => Promise<stdout>, the runner of a provider's usageProbe (cliUsageRunner()).
// Without it no CLI is started (tests, one-off commands).
export function paseoBackend(initialApi, { client: initialClient = null, reconnect = null, log = () => {}, now = () => Date.now(), cliUsage = null } = {}) {
  let api = initialApi;
  // The newest CLI usage read per provider, a success or a failure, for CLI_USAGE_TTL_MS: { at (ms), entry }. Each tick
  // may run in a new process, so the caller keeps it (usage.json `cliUsage`) and passes it back as opts.cliUsage.
  const cliCache = new Map();
  const cliEntry = async (adapter, prior, force = false) => {
    if (!force) {
      const hit = [cliCache.get(adapter.id), prior].filter((h) => Number.isFinite(h?.at)).sort((a, b) => b.at - a.at)[0];
      if (hit && now() - hit.at < CLI_USAGE_TTL_MS && now() >= hit.at) { cliCache.set(adapter.id, hit); return hit.entry; }
    }
    let entry = null;
    try {
      entry = usageFromMuseCli(await cliUsage(adapter.usageProbe.command, adapter.usageProbe.args), adapter.paseoId, now());
    } catch (e) {
      log(`usage ${adapter.id} cli: ${e.message}; usage unknown`);
    }
    cliCache.set(adapter.id, { at: now(), entry });
    return entry;
  };
  // Paseo's measured windows win; the CLI entry fills a provider Paseo reports no measured window for.
  const withCliUsage = async (result, wanted = null, prior = {}, forced = null) => {
    if (!cliUsage) return result;
    const providers = result?.providers ?? [];
    const added = [];
    const state = {};
    for (const id of PROVIDER_IDS) {
      const adapter = providerFor(id);
      if (!adapter?.usageProbe || (wanted && !wanted.has(adapter.paseoId))) continue;
      const own = providers.find((p) => p.providerId === adapter.paseoId);
      if (own?.windows?.some((w) => typeof w?.usedPct === "number" || typeof w?.remainingPct === "number")) continue;
      const entry = await cliEntry(adapter, prior?.[adapter.id], Boolean(forced?.has(adapter.paseoId)));
      state[adapter.id] = cliCache.get(adapter.id);
      if (entry) added.push(entry);
    }
    if (!Object.keys(state).length) return result;
    const ids = new Set(added.map((p) => p.providerId));
    return { fetchedAt: null, ...result, providers: [...providers.filter((p) => !ids.has(p.providerId)), ...added], cliUsage: state };
  };
  let client = initialClient;
  const models = new Map();
  const modes = new Map();
  const failures = new Map();
  const manualRefreshAt = new Map();
  // The durable failure of the newest turn of an idle, closed or errored agent (archived ones included), per agent id and
  // updatedAt: an agent that did not change costs no timeline read on the next list/status.
  const history = new Map();
  const subscriptions = new Map();
  let watchSeq = 0;
  // One swap at a time: reads that fail together (reconcile lists runs in parallel) share one reconnect.
  let generation = 0;
  let swapping = null;
  const swap = (seen, delayMs) => {
    if (generation !== seen) return Promise.resolve();
    swapping ??= (async () => {
      try {
        const next = await reconnect(delayMs);
        // Timeline subscriptions belong to the old API: unsubscribe so `watch` subscribes again on the new one. The entry
        // (labels, sequence) stays, so a complete list and `forget` still cover the agents watched before the reconnect.
        for (const sub of subscriptions.values()) {
          try { sub.off?.(); } catch (e) { ignore("the old connection is gone", e); }
          sub.off = null;
        }
        api = next.api;
        client = next.client ?? client;
        generation++;
      } finally {
        swapping = null;
      }
    })();
    return swapping;
  };
  // Runs a daemon read; on a transport error reconnects (RECONNECT_BACKOFF_MS) and runs it again. Writes never use it.
  async function withReconnect(read) {
    for (let tries = 0; ; tries++) {
      const seen = generation;
      try {
        return await read();
      } catch (e) {
        if (typeof reconnect !== "function" || !isTransportError(e) || tries >= RECONNECT_BACKOFF_MS.length) throw e;
        log(`paseo: ${firstLine(e)}; reconnecting (try ${tries + 1} of ${RECONNECT_BACKOFF_MS.length})`);
        await swap(seen, RECONNECT_BACKOFF_MS[tries]).catch((err) => log(`paseo: reconnect failed: ${firstLine(err)}`));
      }
    }
  }
  // The Paseo workspace source for a launcher worktree spec. Paseo makes the worktree before the first agent, so the
  // engine can confine it before the agent's first turn (see create).
  const workspaceSource = (spec, cwd) => {
    if (spec.mode === "checkout-pr") return { kind: "worktree", cwd, action: "checkout", githubPrNumber: spec.prNumber, checkoutSource: { kind: "change_request", number: spec.prNumber } };
    if (spec.mode === "checkout-branch") return { kind: "worktree", cwd, action: "checkout", refName: spec.branch };
    return { kind: "worktree", cwd, action: "branch-off", branchName: spec.newBranch, ...(spec.base ? { baseBranch: spec.base } : {}) };
  };
  // The id of the project whose root directory is `root` (the name is only a label, and the state directory already
  // tells repositories apart), made on first use: an empty directory added as a project and renamed. Only with a client.
  const ensureProject = client && typeof client.addProject === "function"
    ? (project) => ensureAgentProject({ api, client }, project)
    : null;
  // The id of the project whose root is the repository's primary checkout `root`; never one made here (ensureProject renames).
  const primaryProjectIdOf = async (root) => {
    const project = ((await api.projects.list()).projects ?? []).find((p) => p.projectRootPath && sameFolder(p.projectRootPath, root));
    if (!project) throw new Error("Paseo has no project for the repository's primary checkout; open the repository in Paseo once");
    return project.projectId;
  };
  // Stops the live timeline of an agent and drops its live failure; its failure history stays (see view).
  const unwatch = (agentId) => {
    const sub = subscriptions.get(agentId);
    subscriptions.delete(agentId);
    if (sub) {
      try { sub.off?.(); } catch (e) { ignore("unsubscribe failed during eviction", e); }
    }
    failures.delete(agentId);
  };
  const forget = (agentId) => {
    unwatch(agentId);
    history.delete(agentId);
  };
  // An entry with `off: null` lost its subscription in a reconnect (swap): it subscribes again on the current API and
  // keeps its sequence number, because the agent existed before any list that started since.
  const watch = (agentId, labels = null) => {
    const existing = subscriptions.get(agentId);
    if (existing && labels && typeof labels === "object") existing.labels = { ...labels };
    if (existing && existing.off !== null) return;
    const timeline = api.agents.ref(agentId).timeline;
    if (typeof timeline?.subscribe !== "function") return;
    const off = timeline.subscribe(({ event }) => {
      if (event?.type === "turn_failed") {
        failures.set(agentId, { provider: event.provider, code: event.code ?? null, error: event.error, diagnostic: event.diagnostic ?? null, turnId: event.turnId ?? null });
      } else if (event?.type === "turn_completed") failures.set(agentId, null);
    });
    if (existing) existing.off = off;
    else subscriptions.set(agentId, { off, labels: labels && typeof labels === "object" ? { ...labels } : null, subscribedSeq: ++watchSeq });
  };
  // An archived agent keeps its failure history: forget would delete it, and the next list would read the timeline again.
  const view = (agent) => {
    if (agent.archivedAt) unwatch(agent.id);
    else watch(agent.id, agent.labels ?? {});
    return agentView(agent, failures.has(agent.id) ? failures.get(agent.id) : undefined);
  };
  const viewWithHistoricalFailure = async (agent) => {
    const result = view(agent);
    // turn_failed is live-only in Paseo 0.18.x. After a missed tick or daemon restart, the agent snapshot may
    // report idle, a closed session, or a generic lastError; tail-turn timeline error entries are the durable fallback.
    if (failures.has(agent.id)) return result;
    if (result.status !== "error" && (result.archived || (result.status !== "idle" && result.status !== "closed"))) return result;
    const key = agent.updatedAt ?? null;
    const cached = history.get(agent.id);
    if (cached && cached.key === key) {
      if (cached.failure) result.lastFailure = cached.failure;
      return result;
    }
    let failure = null;
    try {
      const page = await api.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 25, wholeTurns: true });
      const entries = Array.isArray(page) ? page : page.entries ?? [];
      const tailId = [...entries].reverse().find((item) => item.turnId)?.turnId ?? null;
      const turnEntries = tailId ? entries.filter((item) => item.turnId === tailId) : entries;
      const entry = [...turnEntries].reverse().find((item) => item.item?.type === "error" || (item.item?.type === "notification" && item.item.level === "error"));
      if (entry) failure = { provider: agent.runtimeInfo?.provider ?? null, error: entry.item.message, diagnostic: null, turnId: entry.turnId ?? null };
      // Only a read that succeeded is cached: a failed read would hide the timeline failure for as long as the snapshot
      // stays the same, which for an archived agent is for good.
      history.set(agent.id, { key, failure });
      if (history.size > 500) history.delete(history.keys().next().value);
    } catch (e) {
      log(`failure history ${agent.id}: ${e.message}`);
    }
    if (failure) result.lastFailure = failure;
    return result;
  };
  const cached = async (map, key, load) => {
    if (!map.has(key)) map.set(key, load().catch((e) => (map.delete(key), Promise.reject(e))));
    return map.get(key);
  };
  // Paseo needs "provider/model": an empty model is the catalog's default.
  const modelOf = async (provider, model) => {
    if (model) return model;
    const list = (await cached(models, provider, () => withReconnect(() => api.providers.listModels(provider)))).models ?? [];
    const m = list.find((x) => x.isDefault) ?? list[0];
    if (!m) throw new Error(`Paseo lists no model for ${provider}`);
    return m.id;
  };
  const modeOf = async (provider, mode) => {
    if (!mode) return { modeId: null, defaultModeId: null };
    try {
      const list = (await cached(modes, provider, () => withReconnect(() => api.providers.listModes(provider)))).modes ?? [];
      const modeId = pickMode(list, paseoModeAlias(provider, mode) ?? mode);
      const defaultModeId = list.find((m) => m.isDefault)?.id ?? null;
      return { modeId, defaultModeId };
    } catch (e) {
      // The mode list could not be read, so no mode could be resolved: refuse launch rather than start in the
      // provider's unknown default mode, which may be a bypass mode.
      throw new Error(`cannot list modes of ${provider}: ${e.message}`);
    }
  };

  // Every agent with the labels, archived ones included. Fails rather than return a truncated list: a run missing from
  // a short list would be marked lost.
  async function listAgents(labels) {
    const out = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await withReconnect(() => api.agents.list({ filter: { labels, includeArchived: true, includeBackground: true }, page: { limit: PAGE, ...(cursor ? { cursor } : {}) } }));
      out.push(...res.entries.map((e) => e.agent));
      if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) return out;
      cursor = res.pageInfo.nextCursor;
    }
    throw new Error(`Paseo lists more than ${MAX_PAGES * PAGE} agents labelled ${JSON.stringify(labels)}`);
  }

  async function renameAgent(agentId, currentTitle, tag) {
    if (!client || typeof client.updateAgent !== "function" || !agentId) return;
    const nextTitle = markAgentTitle(currentTitle, tag);
    if (!nextTitle) return;
    try {
      await client.updateAgent(agentId, { name: nextTitle });
    } catch (e) {
      log(`agent ${agentId}: could not mark title (${tag}): ${e.message}`);
    }
  }

  // The live workspace an earlier run of this repository used for the same worktree key, plus its agents, or null.
  async function reusableWorkspace(repo, key) {
    if (!key) return null;
    const earlier = (await listAgents({ "apm.repo": repo, "apm.worktree": key }))
      .filter((a) => a.workspaceId)
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
    for (const id of new Set(earlier.map((a) => a.workspaceId))) {
      try {
        const w = await api.workspaces.ref(id).refresh();
        if (w && !w.archivedAt && !w.archivingAt && w.workspaceDirectory) {
          return { workspaceId: id, workspaceDirectory: w.workspaceDirectory, earlier: earlier.filter((a) => a.workspaceId === id) };
        }
      } catch (e) {
        log(`workspace ${id}: ${e.message}`);
      }
    }
    return null;
  }

  const listWorkspaces = () => listAllWorkspaces(api);

  // The agent's create options; refuses a provider that would launch in a bypass permission mode.
  async function buildOptions(spec) {
    const model = await modelOf(spec.provider, spec.model);
    const { modeId, defaultModeId } = await modeOf(spec.provider, spec.mode);
    if (modeId && BYPASS_MODES.has(modeId)) {
      throw new Error(`refusing to launch ${spec.provider} in bypass permission mode "${modeId}"`);
    }
    if (!modeId && defaultModeId && BYPASS_MODES.has(defaultModeId)) {
      throw new Error(`refusing to launch ${spec.provider} with default bypass permission mode "${defaultModeId}"`);
    }
    const labels = { ...spec.labels, ...(spec.worktreeKey ? { "apm.worktree": spec.worktreeKey } : {}) };
    return {
      idempotencyKey: spec.idempotencyKey,
      config: { provider: `${spec.provider}/${model}`, ...(modeId ? { modeId } : {}), ...(spec.preapproved?.length ? { toolPolicy: { preapproved: spec.preapproved } } : {}), ...(spec.thinking ? { thinkingOptionId: spec.thinking } : {}), ...(spec.mcpServers && Object.keys(spec.mcpServers).length ? { mcpServers: spec.mcpServers } : {}) },
      prompt: spec.prompt,
      ...(spec.attachments?.length ? { attachments: spec.attachments } : {}),
      title: spec.title,
      labels,
      metadata: spec.metadata,
      // Only a provider that enforces a schema gets one (Antigravity fails on one, the others ignore it).
      ...(spec.outputSchema && acceptsOutputSchema(spec.provider) ? { outputSchema: spec.outputSchema } : {}),
    };
  }

  // A role's own checkout (planner, reviewer, verifier) is attached to the repository's agents project as a workspace,
  // so Paseo makes no project of its own for the directory. Without a daemon client this would silently bring the
  // project per run back, so it refuses. Returns the workspace fields it changes ({} when it does not apply).
  async function projectWorkspace(spec, { workspaceId }) {
    if (workspaceId || spec.worktree || !spec.project) return {};
    if (typeof ensureProject !== "function") throw new Error(`cannot attach the checkout to ${spec.project.name}: the backend has no daemon client`);
    const preTargetDir = providerFor(spec.provider)?.requiresCanonicalCheckout ? fs.realpathSync.native(spec.cwd) : spec.cwd;
    const projectId = await ensureProject(spec.project);
    const ws = await api.workspaces.create({
      source: { kind: "directory", path: preTargetDir, projectId },
      ...(spec.idempotencyKey ? { idempotencyKey: `${spec.idempotencyKey}:workspace` } : {}),
    });
    const id = ws?.id ?? ws?.workspaceId ?? null;
    if (!id) throw new Error(`Paseo made no workspace for the checkout in ${spec.project.name}`);
    return { workspaceId: id, preTargetDir };
  }

  // The supervisor's own workspace: the repository root as a directory workspace of the project that already has it as
  // its root (never one made here). Only a workspace made here is named: one Paseo already had on that folder (the
  // maintainer's own) keeps its name.
  async function supervisorWorkspace(spec, { workspaceId }) {
    if (workspaceId || spec.worktree || spec.project || !spec.primaryProject || typeof api.workspaces?.create !== "function") return {};
    // No Paseo project with that root (the repository was never opened in Paseo, or its project was removed): start
    // the supervisor in the folder as before, with no workspace made here.
    const projectId = await primaryProjectIdOf(spec.cwd).catch((e) => (log(`supervisor: no workspace made: ${e.message}`), null));
    if (!projectId) return {};
    // A list that cannot be read leaves the workspace unnamed.
    const listed = await listWorkspaces().catch((e) => { ignore("workspace list unreadable; the workspace stays unnamed", e); return null; });
    const before = new Set((listed ?? []).filter((w) => w.directory && sameFolder(w.directory, spec.cwd)).map((w) => w.id));
    const ws = await api.workspaces.create({
      source: { kind: "directory", path: spec.cwd, projectId },
      ...(spec.idempotencyKey ? { idempotencyKey: `${spec.idempotencyKey}:workspace` } : {}),
    });
    const id = ws?.id ?? ws?.workspaceId ?? null;
    if (!id) throw new Error("Paseo made no workspace for the supervisor");
    return { workspaceId: id, titleable: Boolean(listed) && !before.has(id) };
  }

  // The repository's agents project holds the implementer's workspace; without a project in the spec (a backend
  // call that names none) it falls back to the primary project, as before.
  async function agentsProjectId(spec) {
    if (!spec.project) return null;
    if (typeof ensureProject !== "function") throw new Error(`cannot place the worktree in ${spec.project.name}: the backend has no daemon client`);
    return ensureProject(spec.project);
  }

  // Make the worktree's workspace from `source`. The daemon may not accept a project for a new worktree (the agents
  // project's root is no git repository): the worktree is then made without it, as before this placement, and the log says so.
  async function createWorktreeWorkspace(spec, source, { agentsId, existing }) {
    const key = spec.idempotencyKey ? `${spec.idempotencyKey}:workspace` : null;
    try {
      return await api.workspaces.create({ source, ...(key ? { idempotencyKey: key } : {}) });
    } catch (e) {
      if (!agentsId || existing) throw e;
      log(`workspace for ${spec.worktreeKey ?? "the worktree"}: not made in the agents project (${e.message}); made without it`);
      return api.workspaces.create({ source: workspaceSource(spec.worktree, spec.cwd), idempotencyKey: `${key ?? spec.run ?? spec.worktreeKey}:plain` });
    }
  }

  // A new worktree must exist before the agent starts, so preConfine can write its deny list before the first turn.
  // Paseo's workspace creation makes the worktree (branch-off / checkout-branch / checkout-pr); the agent is then
  // started in that workspace, never with the worktree option that would create it in the same call.
  async function worktreeWorkspace(spec, { preTargetDir }, existing) {
    if (preTargetDir || !spec.worktree) return {};
    if (typeof api.workspaces?.create !== "function") throw new Error("Paseo cannot create a workspace before the agent; refusing an unconfined first turn");
    const agentsId = await agentsProjectId(spec);
    const source = existing
      ? { kind: "directory", path: existing.path, projectId: agentsId ?? (await primaryProjectIdOf(spec.cwd)) }
      : { ...workspaceSource(spec.worktree, spec.cwd), ...(agentsId ? { projectId: agentsId } : {}) };
    const ws = await createWorktreeWorkspace(spec, source, { agentsId, existing });
    return worktreeFields(ws, existing);
  }

  // The workspace id and directory a created worktree workspace answers with.
  async function worktreeFields(ws, existing) {
    const workspaceId = ws?.id ?? ws?.workspaceId ?? null;
    const dir = ws?.directory ?? (await ws?.refresh?.())?.workspaceDirectory ?? (existing ? existing.path : null);
    if (!workspaceId || !dir) throw new Error("Paseo created no workspace directory for the new worktree");
    return { workspaceId, preTargetDir: dir };
  }

  // The agents of a reused workspace that are archived or finished are tagged, so the list shows which is current.
  async function retagEarlier(spec, reused) {
    if (!reused || !client || typeof client.updateAgent !== "function") return;
    for (const a of reused.earlier) {
      if (spec.run && a.labels?.["apm.run"] === spec.run) continue;
      if (a.archivedAt) await renameAgent(a.id, a.title ?? null, ARCHIVED_TAG);
      else if (a.status === "idle" || a.status === "closed" || a.status === "error") await renameAgent(a.id, a.title ?? null, OUTDATED_TAG);
    }
  }

  // The hash of the provider session id the handle (or its refreshed agent) names, or null.
  function sessionKeyOf(handle, agent) {
    const rawSessionId = handle.persistence?.sessionId ?? handle.runtimeInfo?.sessionId ?? agent?.persistence?.sessionId ?? agent?.runtimeInfo?.sessionId ?? null;
    return rawSessionId ? createHash("sha256").update(rawSessionId).digest("hex") : null;
  }

  // The handle a created agent answers with, and its workspace named after the issue.
  async function createResult(spec, handle, workspaceId, titleable) {
    const refreshed = handle.cwd ? null : await handle.refresh?.().catch((e) => { ignore("handle refresh failed; the working directory stays unknown", e); return null; });
    const cwd = handle.cwd ?? refreshed?.agent?.cwd ?? null;
    const wsId = handle.workspaceId ?? workspaceId ?? null;
    const sessionKey = sessionKeyOf(handle, refreshed?.agent);
    // One workspace per issue, named after it (`APM/Supervisor` for the supervisor). Set on every create, so a renamed issue
    // renames its workspace; a failure only costs the name.
    if (wsId && spec.workspaceTitle && titleable) await api.workspaces.ref(wsId).setTitle(spec.workspaceTitle).catch((e) => log(`workspace ${wsId}: could not set its title: ${e.message}`));
    return { kind: PASEO_KIND, agentId: handle.id, workspaceId: wsId, cwd, ...(sessionKey ? { sessionKey } : {}) };
  }

  return {
    kind: PASEO_KIND,
    ...(typeof client?.restartProvider === "function" ? { restartProvider: (provider) => client.restartProvider(toPaseo(provider).provider) } : {}),
    async sessionModeId(target, mode) {
      return (await modeOf(toPaseo(target).provider, mode)).modeId;
    },
    // Switches a live agent to a mode id (the maintainer-approved align step of an "Update & resume" answer).
    // Null when this backend has no client that can do it.
    async setMode(handle, modeId) {
      if (!client || typeof client.setAgentMode !== "function" || !handle?.agentId || !modeId) return null;
      await client.setAgentMode(handle.agentId, modeId);
      const r = await api.agents.ref(handle.agentId).refresh().catch((e) => { ignore("agent refresh failed; no view is returned", e); return null; });
      return r?.agent ? view(r.agent) : null;
    },
    async create(spec) {
      const options = await buildOptions(spec);
      // An existing worktree (one that already holds the branch): a labelled live workspace is reused only when it is that
      // same folder; no checkout is requested, the folder is opened as a workspace of the repository's agents project.
      const existing = spec.worktree?.mode === "existing" ? spec.worktree : null;
      let reused = await reusableWorkspace(spec.labels?.["apm.repo"], spec.worktreeKey);
      if (existing && reused && !sameFolder(reused.workspaceDirectory, existing.path)) reused = null;
      const place = { workspaceId: reused?.workspaceId ?? null, preTargetDir: reused?.workspaceDirectory ?? (!spec.worktree ? spec.cwd : null), titleable: !spec.primaryProject };
      Object.assign(place, await projectWorkspace(spec, place));
      Object.assign(place, await supervisorWorkspace(spec, place));
      Object.assign(place, await worktreeWorkspace(spec, place, existing));
      const { workspaceId, preTargetDir, titleable } = place;
      if (preTargetDir && typeof spec.preConfine === "function") {
        const launch = await spec.preConfine(preTargetDir);
        if (launch) options.config.providerOptions = launch;
      }
      await retagEarlier(spec, reused);
      const handle = workspaceId
        ? await api.workspaces.ref(workspaceId).agents.create(options)
        : await api.agents.create({ ...options, cwd: spec.cwd, ...(spec.worktree ? { worktree: spec.worktree } : {}) });
      watch(handle.id, options.labels);
      return createResult(spec, handle, workspaceId, titleable);
    },
    // Sets the agent's name and its workspace's name (the engine calls it when a turn goes to a bound session and the
    // run's name changed). The agent's name throws when it fails; the workspace's name only logs, as on create.
    async rename(handle, { title, workspaceTitle } = {}) {
      if (!client || typeof client.updateAgent !== "function" || !handle?.agentId) throw new Error("the Paseo client cannot rename an agent");
      if (title) await client.updateAgent(handle.agentId, { name: title });
      if (handle.workspaceId && workspaceTitle) await api.workspaces.ref(handle.workspaceId).setTitle(workspaceTitle).catch((e) => log(`workspace ${handle.workspaceId}: could not set its title: ${e.message}`));
    },
    // Archives a workspace (Paseo keeps a worktree with uncommitted changes).
    async archiveWorkspace(workspaceId) {
      await api.workspaces.archive(workspaceId);
    },
    // Every Paseo workspace as { id, directory, projectId }. Fails rather than return a cut-off list.
    listWorkspaces,
    ...(ensureProject ? { ensureProject } : {}),
    // Every Paseo project as { id, path } (the project list is not paged).
    async listProjects() {
      const res = await api.projects.list();
      return (res.projects ?? []).map((p) => ({ id: p.projectId, path: p.projectRootPath }));
    },
    // Cancels a running agent (the SDK's agent handle has no cancel; the daemon client does). Only with a client.
    ...(client && typeof client.cancelAgent === "function" ? { async cancel(handle) { await client.cancelAgent(handle.agentId); } } : {}),
    // Deletes a Paseo project and its workspaces (the SDK's `api.projects` can only list). Only with a client.
    ...(client && typeof client.removeProject === "function" ? { async deleteProject(projectId) { await client.removeProject(projectId); } } : {}),
    // With runs (the engine's reconcile), only those runs' agents, by their apm.run label: a few small lists however
    // many agents the repository has had.
    async list({ labels = {}, runs = null } = {}) {
      const beforeSeq = watchSeq;
      const raw = !runs
        ? await listAgents(labels)
        : [...new Map((await Promise.all(runs.map((r) => listAgents({ ...labels, "apm.run": r.session?.originRun ?? r.run })))).flat().map((agent) => [agent.id, agent])).values()];
      const seen = new Set(raw.map((a) => a.id));
      const labelEntries = Object.entries(labels ?? {});
      const runIds = runs ? new Set(runs.map((r) => r.session?.originRun ?? r.run)) : null;
      for (const [agentId, sub] of [...subscriptions]) {
        if (seen.has(agentId)) continue;
        if (sub.subscribedSeq > beforeSeq) continue;
        if (!sub.labels) continue;
        if (!labelEntries.every(([k, v]) => sub.labels[k] === v)) continue;
        if (runIds && !runIds.has(sub.labels["apm.run"])) continue;
        forget(agentId);
      }
      const views = await Promise.all(raw.map(viewWithHistoricalFailure));
      return views.sort((a, b) => agentRank(a) - agentRank(b));
    },
    async status(handle) {
      watch(handle.agentId);
      let r;
      try {
        r = await withReconnect(() => api.agents.ref(handle.agentId).refresh());
      } catch (e) {
        // The daemon answers a deleted agent with an error: that is "no such agent" (null); every other error stays an error.
        if (/agent\b.*\bnot found|no such agent|unknown agent/i.test(String(e?.message ?? e))) {
          forget(handle.agentId);
          return null;
        }
        throw e;
      }
      if (!r?.agent) {
        forget(handle.agentId);
        return null;
      }
      return viewWithHistoricalFailure(r.agent);
    },
    async lastTurn(handle) {
      const page = await api.agents.ref(handle.agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
      return finalTurn(page.entries ?? []);
    },
    // The skills the run loaded since `since`: reads the timeline backward page by page, until an entry older than `since`,
    // the start, or SKILL_PAGES pages (then `truncated: true`). Returns null when `provider` has an unsupported or
    // unobservable skill-load format, else { skills, truncated }.
    async skillsLoaded(handle, { since = null, skillsDirs = [], provider = null } = {}) {
      if (provider != null && String(provider).trim() && !hasObservableSkills(provider)) return null;
      const timeline = api.agents.ref(handle.agentId).timeline;
      const from = since ? Date.parse(since) : NaN;
      const entries = [];
      let cursor = null;
      let truncated = false;
      for (let page = 0; ; page++) {
        if (page >= SKILL_PAGES) { truncated = true; break; }
        const res = await timeline.refetch({ direction: cursor ? "before" : "tail", ...(cursor ? { cursor } : {}), limit: 200 });
        const got = res.entries ?? [];
        entries.push(...got);
        const oldest = got.find((e) => e.timestamp)?.timestamp;
        if (!res.hasOlder || !res.startCursor || got.length === 0) break;
        if (Number.isFinite(from) && oldest && Date.parse(oldest) < from) break;
        cursor = res.startCursor;
      }
      return { skills: skillsIn(entries, { since, skillsDirs }), truncated };
    },
    async hasMessage(handle, id) {
      const page = await api.agents.ref(handle.agentId).timeline.refetch({ direction: "tail", limit: 25, wholeTurns: true });
      return (page.entries ?? []).some((entry) => entry.item?.type === "user_message" &&
        [entry.item.clientMessageId, entry.item.messageId, entry.clientMessageId].includes(id));
    },
    async reload(handle) {
      const result = await api.agents.ref(handle.agentId).reload();
      return result?.agent ? viewWithHistoricalFailure(result.agent) : null;
    },
    async send(handle, text, options) {
      await api.agents.ref(handle.agentId).send(text, options);
    },
    async respondToPermission(handle, requestId, response) {
      await api.agents.ref(handle.agentId).respondToPermission({ requestId, response });
    },
    async archive(handle) {
      if (handle?.external === true) throw Object.assign(new Error(`agent ${handle.agentId} is an external session: APM never archives it`), { code: "EXTERNAL" });
      if (client && typeof client.updateAgent === "function" && handle?.agentId) {
        try {
          const r = await api.agents.ref(handle.agentId).refresh();
          await renameAgent(handle.agentId, r?.agent?.title ?? null, ARCHIVED_TAG);
        } catch (e) {
          log(`agent ${handle.agentId}: could not read title before archive: ${e.message}`);
        }
      }
      await api.agents.ref(handle.agentId).archive();
      forget(handle.agentId);
    },
    // Builds a text/plain handoff attachment from an earlier agent's conversation via Paseo's fork context RPC, or
    // returns null when unavailable (older daemon, no client, or missing agent). Never blocks launching a replacement.
    async forkContext(handle) {
      if (!client || typeof client.buildAgentForkContext !== "function" || !handle?.agentId) return null;
      try {
        const res = await client.buildAgentForkContext(handle.agentId);
        return res?.attachment ?? null;
      } catch (e) {
        log(`forkContext ${handle.agentId}: ${e.message}`);
        return null;
      }
    },
    // The provider usage report Paseo caches (`paseo usage ls`): the engine's quota source (quota.mjs). A daemon
    // without the usage RPC (older than v0.1.98, "Update the host to list provider usage.") reports nothing: null.
    // The per-account reports (`client.listUsageReports`) carry each account's own fetchedAt; the legacy list stamps every
    // provider with the oldest source's time, which made a current 98% read as stale. The legacy list stays the fallback.
    async usage(opts = {}) {
      const result = await paseoUsage(opts);
      // A daemon without the usage RPC (null) still gets the CLI windows of a provider that has a probe.
      return withCliUsage(
        result,
        Array.isArray(opts?.providers) ? new Set(opts.providers) : null,
        opts?.cliUsage,
        Array.isArray(opts?.force) ? new Set(opts.force) : null,
      );
    },
    dispose() {
      for (const sub of subscriptions.values()) {
        try { sub.off?.(); } catch (e) { ignore("unsubscribe failed during dispose", e); }
      }
      subscriptions.clear();
      failures.clear();
      history.clear();
      manualRefreshAt.clear();
      models.clear();
      modes.clear();
      cliCache.clear();
    },
  };

  function restoreRefreshTimestamps(ids, prevManual, prevMerged, mergedRefresh) {
    for (const id of ids) {
      if (prevManual.get(id) === undefined) manualRefreshAt.delete(id);
      else manualRefreshAt.set(id, prevManual.get(id));
      if (prevMerged.get(id) === undefined) delete mergedRefresh[id];
      else mergedRefresh[id] = prevMerged.get(id);
    }
  }

  async function refreshStaleReports({ payload, reports, staleIds, forcedIds, currentNow, mergedRefresh }) {
    let outPayload = payload;
    let forcedResult = null;
    const prevManual = new Map(staleIds.map((id) => [id, manualRefreshAt.get(id)]));
    const prevMerged = new Map(staleIds.map((id) => [id, mergedRefresh[id]]));
    for (const id of staleIds) {
      manualRefreshAt.set(id, currentNow);
      mergedRefresh[id] = currentNow;
    }
    try {
      const refreshed = await client.listUsageReports({ forceRefresh: true, reportIds: staleIds });
      const byId = new Map((refreshed?.reports || []).filter((r) => r?.id).map((r) => [r.id, r]));
      if (byId.size) outPayload = { ...payload, reports: reports.map((r) => byId.get(r.id) ?? r) };
      if (forcedIds.size) {
        const refreshedForced = [...forcedIds].filter((id) => byId.has(id));
        const missingForced = [...forcedIds].filter((id) => !byId.has(id));
        restoreRefreshTimestamps(missingForced, prevManual, prevMerged, mergedRefresh);
        forcedResult = {
          refreshed: refreshedForced,
          ...(missingForced.length ? { error: `forced refresh returned no report for ${missingForced.join(", ")}` } : {}),
        };
      }
    } catch (e) {
      log(`usage manual refresh: ${e.message}; keeping cached reports`);
      if (forcedIds.size) {
        restoreRefreshTimestamps(forcedIds, prevManual, prevMerged, mergedRefresh);
        forcedResult = { refreshed: [], error: e.message || "usage manual refresh failed" };
      }
    }
    return { outPayload, forcedResult };
  }

  async function paseoUsage(opts) {
    const beforeNow = now();
    for (const [id, ts] of manualRefreshAt) {
      if (beforeNow - ts >= MANUAL_USAGE_REFRESH_MS) manualRefreshAt.delete(id);
    }
    if (client && typeof client.listUsageReports === "function") {
      try {
        const payload = await client.listUsageReports({});
        const currentNow = now();
        const reports = Array.isArray(payload?.reports) ? payload.reports : [];
        const reportIds = new Set(reports.map((r) => r?.id).filter((id) => typeof id === "string" && id));
        for (const [id, ts] of manualRefreshAt) {
          if (currentNow - ts >= MANUAL_USAGE_REFRESH_MS || !reportIds.has(id)) manualRefreshAt.delete(id);
        }
        const allowed = Array.isArray(opts?.providers) ? new Set(opts.providers) : null;
        const forced = Array.isArray(opts?.force) ? new Set(opts.force) : null;
        const priorRefresh = opts?.lastManualRefreshAt && typeof opts.lastManualRefreshAt === "object" ? opts.lastManualRefreshAt : {};
        const mergedRefresh = { ...priorRefresh };
        for (const [id, ts] of manualRefreshAt) mergedRefresh[id] = Math.max(Number(mergedRefresh[id] ?? -Infinity), ts);
        const forcedIds = new Set();
        const staleIds = reports.filter((r) => {
          if (typeof r?.id !== "string" || !r.id) return false;
          if (allowed && !allowed.has(r.sourceId)) return false;
          if (forced?.has(r.sourceId)) {
            forcedIds.add(r.id);
            return true;
          }
          if (r.refresh !== "manual") return false;
          const last = Number(mergedRefresh[r.id] ?? -Infinity);
          if (Number.isFinite(last) && currentNow - last < MANUAL_USAGE_REFRESH_MS) return false;
          const at = Date.parse(r.successfulAt ?? r.fetchedAt ?? "");
          if (!Number.isFinite(at) || currentNow - at >= MANUAL_USAGE_REFRESH_MS) return true;
          return (r.report?.windows || []).some((w) => w?.resetsAt && Date.parse(w.resetsAt) <= currentNow);
        }).map((r) => r.id);
        const { outPayload, forcedResult } = staleIds.length
          ? await refreshStaleReports({ payload, reports, staleIds, forcedIds, currentNow, mergedRefresh })
          : { outPayload: payload, forcedResult: null };
        const result = usageFromReports(outPayload);
        return {
          ...result,
          ...(Object.keys(mergedRefresh).length ? { manualRefreshAt: mergedRefresh } : {}),
          ...(forcedResult ? { forced: forcedResult } : {}),
        };
      } catch (e) {
        log(`usage reports: ${e.message}; using the provider list`);
      }
    }
    try {
      return await api.providers.listUsage();
    } catch (e) {
      if (/^Update the host/.test(String(e?.message))) return null;
      throw e;
    }
  }
}
