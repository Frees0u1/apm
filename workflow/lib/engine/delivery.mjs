// Result delivery (docs/architecture-v2/03 section 3.4, spec: workflow/spec/engine.md "Delivery"). The engine collects a
// run's report itself; the worker only has to produce it. Two sources, in order:
//   1. the last assistant message: the last ```apm-report block in it;
//   2. the outbox file <worktree>/.apm/outbox/<run>/report.md (git-ignored, inside every sandbox), for a report too long
//      for a message or with artifacts next to it.
// When neither holds a valid report of the run, the agent is re-asked (backend.send) at most `reasks` times (default 2);
// after that the run is `no_report`, with the sources checked. The publisher (publisher.mjs) puts the report on GitHub.
//
// Also here, the verifier rules: a verifier-specific timeout (config verifier.timeoutMinutes, default 20), and "every
// PendingReview PR has a verdict for its head or a live verifier run; otherwise the engine queues one" (subject to
// admit(), like every job).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hasManualLabel } from "../protocol.mjs";
import { extractReport, FENCE, reportText } from "../report.mjs";
import { verifiedFor, COMPLETED } from "../verdict.mjs";
import { runtimeGates } from "./admit.mjs";
import { deliverMessage, messageId, quotaRejection, suspendRun } from "./recovery.mjs";
import { ACTIVE_STATES, OPEN_STATES, transition, updateRun } from "./runs.mjs";
import { appendEvent, locked, QUEUE, readJson, writeJson } from "./store.mjs";

export const OUTBOX = path.join(".apm", "outbox");
export const outboxDir = (cwd, run) => path.join(cwd, OUTBOX, run);
export const outboxReport = (cwd, run) => path.join(outboxDir(cwd, run), "report.md");
// The worktree-relative path the prompt names (always with forward slashes).
export const outboxRel = (run) => `.apm/outbox/${run}/report.md`;
// A report file larger than this is not read (a GitHub comment holds 65,536 characters; the publisher trims to fit).
export const OUTBOX_MAX_BYTES = 1 << 20;
export const DEFAULT_VERIFIER_TIMEOUT_MINUTES = 20;

// The message that re-asks an agent for its report (spike S3: the same loop the Paseo CLI uses).
export const reask = (run) =>
  `Your run ended without a valid apm-report block. Respond again with only your final report: one \`\`\`${FENCE} fenced JSON block as the report contract in your instructions describes, nothing else. If the details are too long for a message, write the whole report to ${outboxRel(run)} in your worktree and still end with the block.`;

// Whether a report found for a run belongs to it: its role, and its run id, issue and PR where the report names them.
export function reportMatches(report, r) {
  if (!report || report.role !== r.role) return false;
  if ((r.session || report.run) && report.run !== r.run) return false;
  if (report.issue && r.ref?.issue && Number(report.issue) !== Number(r.ref.issue)) return false;
  if (report.pr && r.ref?.pr && Number(report.pr) !== Number(r.ref.pr)) return false;
  return true;
}

// The report of run `r` in `text`: { report, text, why }. `report` is null when the text holds none that is valid and
// belongs to the run; `why` then says what is wrong.
export function reportIn(text, r) {
  if (text == null) return { report: null, text: null, why: "nothing to read" };
  const { report, errors } = extractReport(text, { lenient: true });
  if (reportMatches(report, r)) return { report, text: reportText(text), why: null };
  const why = report && report.role !== r.role ? `report role ${report.role} is not ${r.role}` : report ? `the report names another run (${report.run ?? `#${report.issue ?? report.pr}`})` : errors.join("; ");
  return { report: null, text: null, why };
}

// Reads the outbox report of run `r`: { path, text } (text null when there is no readable file), or null when the run
// has no known worktree. Only a regular file inside the worktree is read: a symlink (or a folder linked out of the
// worktree) could make the engine publish a file the worker should not reach.
export function readOutbox(r) {
  if (!r.cwd) return null;
  const file = outboxReport(r.cwd, r.run);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { path: file, text: null, why: st.isSymbolicLink() ? "a symlink, not a file" : "not a file" };
    const root = fs.realpathSync(r.cwd);
    if (!fs.realpathSync(file).startsWith(root + path.sep)) return { path: file, text: null, why: "outside the worktree" };
    if (st.size > OUTBOX_MAX_BYTES) return { path: file, text: null, why: `larger than ${OUTBOX_MAX_BYTES} bytes` };
    return { path: file, text: fs.readFileSync(file, "utf8") };
  } catch (e) {
    return { path: file, text: null, why: e.code === "ENOENT" ? "no file" : e.message };
  }
}

// Removes run `r`'s outbox folder (after its agent is archived: nobody needs its files any more). Never throws.
export function removeOutbox(r) {
  if (!r?.cwd || !r.run) return;
  try {
    fs.rmSync(outboxDir(r.cwd, r.run), { recursive: true, force: true });
  } catch {}
}

// Also creates the run's scratch directory `<cwd>/.apm/tmp/`: screenshots, a PR body and other temporary files go there
// (inside the worktree, so no permission is asked, and out of `git status`).
// Keeps the outbox out of commits in a worktree whose repository predates `/.apm/` in .gitignore: adds `/.apm/` to the
// repository's info/exclude (shared by its worktrees). Returns whether it changed the file; never throws.
export function excludeOutbox(cwd) {
  if (!cwd) return false;
  try {
    fs.mkdirSync(path.join(cwd, ".apm", "tmp"), { recursive: true });
    const res = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { cwd, encoding: "utf8" });
    const file = res.status === 0 ? res.stdout.trim() : "";
    if (!file) return false;
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const have = text.split("\n").map((l) => l.trim());
    // `.apm/` (outbox, scratch) and the compiled provider settings confine.mjs writes into the worktree.
    const missing = [["/.apm/", ["/.apm/", ".apm/", "/.apm", ".apm"]], ["/.claude/settings.local.json", ["/.claude/settings.local.json", ".claude/settings.local.json"]], ["/.codebuddy/settings.local.json", ["/.codebuddy/settings.local.json", ".codebuddy/settings.local.json"]]]
      .filter(([, names]) => !names.some((n) => have.includes(n))).map(([line]) => line);
    if (!missing.length) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
    return true;
  } catch {
    return false;
  }
}

// A turn's identity: its id when the backend has one, else its time.
const turnKey = (turn) => String(turn.id ?? turn.at ?? "");

const INTERRUPT_RE = /interrupt|cancell?ed by (user|maintainer)|stopped by (user|maintainer)/i;

// Whether the maintainer interrupted the run in Paseo: an explicit interrupt marker from
// the backend (`wasInterrupted`), or an interrupt note in the recorded backend failure.
async function wasInterruptedByMaintainer(backend, r) {
  const text = [r.delivery?.backendFailure, r.delivery?.backendError].filter(Boolean).map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join("\n");
  if (INTERRUPT_RE.test(text)) return true;
  try {
    return Boolean(await backend.wasInterrupted?.(r.backend));
  } catch {
    return false;
  }
}

// Pause a run the maintainer interrupted: cancelled (never retried), a paused hold, and its
// queued jobs dropped. Workspaces are kept; the maintainer resumes with `work resume`.
function pauseInterrupted(engine, r, now) {
  const issue = r.ref?.issue ?? null;
  const pr = r.ref?.pr ?? null;
  try {
    engine.store?.addRuntime(
      { kind: "hold", ...(issue ? { issue } : { pr }), reason: "paused: maintainer interrupted in Paseo", by: "engine", paused: true },
      { replace: (x) => x.kind === "hold" && ((issue && (x.issue === issue || x.pr === issue)) || (pr && (x.issue === pr || x.pr === pr))) },
    );
  } catch {}
  try {
    locked(engine.dir, "queue.lock", () => {
      const file = path.join(engine.dir, QUEUE);
      const jobs = readJson(file, { v: 1, jobs: [] }).jobs || [];
      const next = jobs.filter((e) => !((issue && e.job?.issue === issue) || (pr && e.job?.pr === pr)));
      if (next.length !== jobs.length) writeJson(file, { v: 1, jobs: next });
    });
  } catch {}
  transition(engine.dir, r.run, "cancelled", { note: "paused by maintainer interrupt", routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
  appendEvent(engine.dir, { kind: "work.pause", issue, pr, by: "engine", reason: "maintainer interrupted in Paseo", cancelled: [r.run] }, now);
}

// Collect: for each ended run, the last message, then the outbox file; re-ask up to `engine.reasks` (2) times; then
// no_report with the sources checked. A run the maintainer interrupted in Paseo pauses instead.
export async function collect(engine, runs) {
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.state === "ended")) {
    const backend = engine.backends?.[r.backend?.kind];
    if (!backend) continue;
    const checked = [];
    const why = [];
    const turn = await backend.lastTurn(r.backend);
    // A re-asked run is collected only from a turn newer than the one that failed: a backend may still list the agent
    // idle with that turn on the next tick, which would burn every re-ask at once. Up to the start grace; after it the
    // agent's silence counts as the answer.
    const asked = r.delivery?.askedAt;
    const dispatched = r.delivery?.dispatchedAt;
    const stale = turn && dispatched && (turnKey(turn) === r.delivery?.previousTurn || Date.parse(turn.at) < Date.parse(dispatched));
    if (stale && now - Date.parse(dispatched) < (engine.startGraceMs ?? 120_000)) continue;
    if (asked && (!turn || turnKey(turn) === r.delivery?.failedTurn) && now - Date.parse(asked) < (engine.startGraceMs ?? 120_000)) continue;
    checked.push("last message");
    let found = reportIn(stale ? null : turn?.text ?? null, r);
    let source = "last-message";
    let at = turn?.at ?? null;
    if (!found.report) {
      why.push(`last message: ${turn ? found.why : "no last message"}`);
      const box = readOutbox(r);
      checked.push(box ? box.path : "outbox (no worktree recorded for the run)");
      if (box?.text != null) {
        found = reportIn(box.text, r);
        source = "outbox";
        at = new Date(now).toISOString();
        if (!found.report) why.push(`outbox: ${found.why}`);
      } else if (box) why.push(`outbox: ${box.why}`);
    }
    if (found.report) {
      transition(engine.dir, r.run, "reported", { result: found.report, quotaProbe: null, delivery: { ...(r.delivery || {}), source, path: source === "outbox" ? outboxReport(r.cwd, r.run) : null, at: at ?? new Date(now).toISOString(), text: found.text, checked } }, now);
      out.push({ run: r.run, to: "reported", source });
      continue;
    }
    const quota = quotaRejection(r.provider, r.delivery?.backendFailure, r.delivery?.idleObservedAt, now, r.quotaRecoveries) ??
      quotaRejection(r.provider, r.delivery?.backendError, r.delivery?.idleObservedAt, now, r.quotaRecoveries);
    if (quota) {
      suspendRun(engine, r, quota, turn);
      out.push({ run: r.run, to: "suspended", pool: quota.pool });
      continue;
    }
    if (await wasInterruptedByMaintainer(backend, r)) {
      pauseInterrupted(engine, r, now);
      out.push({ run: r.run, to: "cancelled", reason: "maintainer interrupt" });
      continue;
    }
    const grace = engine.reportGraceMs ?? (backend.kind === "paseo" ? 30_000 : 0);
    const idleSince = r.delivery?.idleObservedAt ?? r.times?.ended;
    if (grace > 0 && idleSince && now - Date.parse(idleSince) < grace) continue;
    const asks = r.delivery?.asks ?? 0;
    const lastError = why.join("; ");
    if (asks < (engine.reasks ?? 2)) {
      const intent = r.delivery?.askIntent ?? { id: messageId(r.run, `report:${asks + 1}`), at: new Date(now).toISOString(), previousTurn: turn ? turnKey(turn) : null };
      if (!r.delivery?.askIntent) updateRun(engine.dir, r.run, { delivery: { ...(r.delivery || {}), askIntent: intent } }, now);
      try {
        await deliverMessage(backend, r.backend, reask(r.run), intent.id, Boolean(r.delivery?.askIntent));
      } catch (error) {
        const rejection = quotaRejection(r.provider, error, now, now, r.quotaRecoveries);
        if (!rejection) throw error;
        suspendRun(engine, r, rejection, turn);
        out.push({ run: r.run, to: "suspended", pool: rejection.pool });
        continue;
      }
      transition(engine.dir, r.run, "running", { delivery: { ...(r.delivery || {}), asks: asks + 1, lastError, checked, askedAt: intent.at, failedTurn: intent.previousTurn, askIntent: null, idleObservedAt: null } }, now);
      out.push({ run: r.run, to: "running", reask: asks + 1 });
    } else {
      transition(engine.dir, r.run, "no_report", { note: `no report: ${lastError}`, delivery: { ...(r.delivery || {}), checked, lastError } }, now);
      out.push({ run: r.run, to: "no_report", checked });
    }
  }
  return out;
}

// The verifier timeout: a live verifier run (starting, running, waiting) older than verifier.timeoutMinutes since it
// started is archived on its backend and marked `lost` ("timed out"), so routing retries it within the budget or asks.
export async function verifierTimeouts(engine, runs) {
  const minutes = engine.config?.verifier?.timeoutMinutes ?? DEFAULT_VERIFIER_TIMEOUT_MINUTES;
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.role === "verifier" && ["starting", "running", "waiting"].includes(x.state))) {
    const since = Date.parse(r.times?.started || r.times?.starting || r.times?.admitted);
    if (!(now - since >= minutes * 60_000)) continue;
    let note = `timed out after ${minutes} min`;
    const backend = engine.backends?.[r.backend?.kind];
    try {
      if (backend && r.backend?.agentId) await backend.archive(r.backend);
    } catch (e) {
      note += ` (archive failed: ${String(e?.message || e).split("\n")[0]})`;
    }
    transition(engine.dir, r.run, "lost", { note }, now);
    out.push({ run: r.run, to: "lost", note });
  }
  return out;
}

const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

// "Every PendingReview PR has a verdict for its head or a live verifier run": verifier jobs for the open, non-draft
// PRs in PendingReview (the PR's label, or its agent issue's) that have neither. A PR is left alone when:
//   - a verifier run for it is live or still being delivered (queued .. published);
//   - a verifier run or a trusted report completed a verification of its current head (pass, fail, needs-user);
//   - a verifier job for it is already queued (`pending`: queued and routed jobs);
//   - its newest verifier run, admitted after the head commit, was routed to a decision: the overseer decides;
//   - its issue or PR is held or paused: nothing restarts paused work, including this rule.
// snap: the tick's snapshot; runs: the registry; pending: jobs already queued or routed this tick.
export function pendingReviewJobs(engine, snap, runs, pending = []) {
  if (!snap) return [];
  const prefix = engine.config?.branchPrefix || "";
  let held = new Set();
  try {
    held = new Set(runtimeGates(engine.store ?? null).held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  } catch {}
  const jobs = [];
  for (const pr of snap.prs || []) {
    if (pr.isDraft || !pr.headRefOid) continue;
    const n = prefix && pr.headRefName?.startsWith(prefix) ? Number(pr.headRefName.slice(prefix.length)) || null : null;
    const issue = n ? (snap.issues || []).find((i) => i.number === n) : null;
    if (hasManualLabel(pr) || (issue && hasManualLabel(issue))) continue;
    if ((n && held.has(n)) || held.has(pr.number)) continue;
    if (!names(pr).includes("PendingReview") && !(issue && names(issue).includes("PendingReview"))) continue;
    // A PR a lander is on is being merged: no new verifier (the lander's rebase pushes a new head).
    if (runs.some((r) => r.role === "lander" && r.ref?.pr === pr.number && [...ACTIVE_STATES, ...OPEN_STATES].includes(r.state))) continue;
    if (pending.some((j) => j.role === "lander" && j.pr === pr.number)) continue;
    const mine = runs.filter((r) => r.role === "verifier" && r.ref?.pr === pr.number);
    if (mine.some((r) => [...ACTIVE_STATES, ...OPEN_STATES].includes(r.state))) continue;
    if (mine.some((r) => r.result?.head === pr.headRefOid && COMPLETED.includes(r.result.status))) continue;
    if (pending.some((j) => j.role === "verifier" && j.pr === pr.number)) continue;
    const latest = [...mine].sort((a, b) => String(a.times?.admitted).localeCompare(String(b.times?.admitted))).at(-1);
    if (latest?.routed?.next === "decision" && (!pr.headAt || String(latest.times?.admitted) > pr.headAt)) continue;
    const items = pr.complete === false && engine.gh?.issueItems ? engine.gh.issueItems(pr.number) : pr.comments || [];
    if (verifiedFor(items, pr.headRefOid, engine.config)) continue;
    jobs.push({ role: "verifier", issue: n, pr: pr.number, cause: "pending-review" });
  }
  return jobs;
}
