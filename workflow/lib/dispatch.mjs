// Headless dispatcher: picks the next job from GitHub state and runs one agent session for it through the
// configured provider, until the queue is empty. Started by the scheduler (`apm-flow schedule install dispatch`).
// Do not run it next to an interactive overseer on the same repository: both would pick the same work.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gitCommonDir, primaryRoot } from "./config.mjs";
import { applyLocalPermissions, readPermissions, supportsLocalPermissions } from "./permissions.mjs";
import { WRAPPER_DIR } from "./identity.mjs";
import { makeGh } from "./github.mjs";
import { branchFor, effortForIssue, isBlockerNote, isRateLimited, marker, modelFor, phaseOf, STATES, stateAfter } from "./protocol.mjs";
import { extractReport, reportComment, reportText, trustedReport } from "./report.mjs";
import { isAgy, removeDirSettings, settingsFor, withSettings } from "./agysettings.mjs";
import { applyPermissionMode, expandCommand, requestsResult, resolveProvider, roleProviders, withResultFormat } from "./providers.mjs";
import { appendLog, readJson, stateDir, writeJson } from "./state.mjs";
import { recordRun, RUN_LOG } from "./stats.mjs";
import { ensureReviewer, firstLine, promote } from "./ops.mjs";
import { describeLock, fleetHold } from "./mergelock.mjs";
import { claimDispatcher, describe as describeOverseer, DISPATCH_LOCK } from "./overseer.mjs";
import { scan } from "./status.mjs";
import { sweepVerdicts, syncVerdict } from "./verdict.mjs";
import { backlogBudget, cooldownEntry, evaluateQuotaGate, pruneProviderCooldowns, selectProvider, sendNotify, withDispatchState } from "./watch.mjs";

// The next job, or null. handled: { key: signal time already acted on }.
// Order: approved PRs first (fast, unblocks the maintainer), other PR signals, blocked issues answered, new work,
// and only when PendingPick has nothing ready, the best Backlog candidate (the loop checks its budget).
export function nextJob(s, handled, config) {
  const fresh = (key, at) => (handled[key] || "") < at;
  const prJobs = s.prs
    .filter((p) => p.signal && fresh(`pr${p.number}`, p.signal.at))
    .map((p) => ({
      phase: p.signal.action === "design-ok" ? "implement" : p.signal.action, issue: p.issue, pr: p.number, key: `pr${p.number}`, at: p.signal.at,
      ...(!p.issue ? { headBranch: p.headBranch, baseBranch: p.baseBranch } : {}),
      // The approved head: a land run that stops after pushing its rebase is recognized by a moved head.
      ...(p.signal.action === "land" && p.headSha ? { headSha: p.headSha } : {}),
      ...(p.signal.action === "land" && p.signal.by ? { approvedBy: p.signal.by } : {}),
    }));
  const land = prJobs.find((j) => j.phase === "land");
  if (land || prJobs.length) return land || prJobs[0];
  for (const b of s.blocked) {
    if (b.signal && fresh(`issue${b.number}`, b.signal.at)) {
      const phase = !b.pr ? "implement" : b.signal.action === "revise" ? "revise" : b.signal.action;
      return { phase, issue: b.number, pr: b.pr, key: `issue${b.number}`, at: b.signal.at };
    }
    if (!b.signal && b.reply && fresh(`issue${b.number}`, b.reply)) {
      // A manual block answered: with a PR the reply is feedback on it, without one the issue goes back to the queue.
      return b.pr ? { phase: "revise", issue: b.number, pr: b.pr, key: `issue${b.number}`, at: b.reply } : { phase: "requeue", issue: b.number, key: `issue${b.number}`, at: b.reply };
    }
  }
  const next = s.ready[0];
  if (!next) {
    // Largest-size candidates need a planner, which only the overseer runs.
    const c = (s.backlog || []).find((x) => !x.plan);
    return c ? { phase: "promote", issue: c.issue.number, why: c.why } : null;
  }
  const p = resolveProvider(config, roleProviders(config, "implementer")[0]);
  return { phase: "implement", issue: next.number, model: modelFor(next, p.models, config.labels, p.tiers) };
}

// Why a Backlog promotion may not happen now, or null. The cap counts issues already Working, as `apm-flow pool` does.
export function promoteBlocked(s, promoted, budget, config) {
  if (!budget.ok) return `Backlog not used: ${budget.note}`;
  const cap = config.dispatch.maxImplementers;
  if (s.working >= cap) return `Backlog not used: ${s.working} of ${cap} implementers Working`;
  const limit = config.dispatch.backlog.maxPerRun ?? cap;
  return promoted >= limit ? `${limit} Backlog issue(s) promoted this run` : null;
}

// The model a run starts on: the one chosen with the job (a new implementer), else the issue's, as its implementer had.
export const jobModel = (job, issue, provider, catalog) => job.model ?? modelFor(issue || {}, provider.models, catalog, provider.tiers);

export const roleFor = (job) => (job.phase === "land" ? "lander" : "implementer");
// The run's report, valid only when its role matches the phase that was run.
export function reportFor(job, output) {
  const out = extractReport(output);
  if (out.report && out.report.role !== roleFor(job)) return { report: null, errors: [`role ${out.report.role} does not match the ${job.phase} phase (expected ${roleFor(job)})`] };
  if (out.report && job.phase === "land" && job.issue === null && (out.report.issue !== null || out.report.pr !== job.pr)) {
    return { report: null, errors: [`stand-alone landing report must target PR #${job.pr} with issue: null`] };
  }
  return out;
}

// A PR's label and review request once it waits on the maintainer again (issues #27, #62): PendingReview, or
// PendingDesign for a design draft, plus restoring a missing review request for the eligible first maintainer
// (`request: false` when a run will retry first, so the maintainer is not asked to look at unchanged work).
// A PR closed during the run (e.g. /reject) keeps no state. The run is already over, so a failed call is logged
// instead of ending the tick.
export function settlePr(config, gh, pr, log = () => {}, { request = true } = {}) {
  let view;
  try {
    view = gh.json("pr", "view", String(pr), "--json", "state,isDraft,author,reviewRequests");
  } catch (e) {
    log(`could not read PR #${pr}: ${firstLine(e)}`);
    return;
  }
  if (view?.state !== "OPEN") return;
  try {
    gh.setState(pr, STATES, view.isDraft ? "PendingDesign" : "PendingReview");
  } catch (e) {
    log(`could not set the state of PR #${pr}: ${firstLine(e)}`);
  }
  if (!request) return;
  const rev = ensureReviewer(config, gh, pr, view);
  if (rev.status === "requested") log(`restored review request for ${rev.reviewer} on PR #${pr}`);
  else if (rev.status !== "present") log(`review request for PR #${pr} (${rev.status}): ${rev.reason}`);
}

// The PR's verdict label after a run: a push (a revise, the lander's rebase) leaves a verdict for an older head, which
// is cleared here. Logged instead of ending the tick, like settlePr.
function settleVerdict(gh, config, pr, log) {
  try {
    syncVerdict(gh, config, pr);
  } catch (e) {
    log(`could not sync the verdict label of PR #${pr}: ${String(e.stderr || e.message || "gh failed").trim().split("\n")[0]}`);
  }
}

// A land run that stopped without a report after its rebase moved the head leaves the approval on an older commit, so
// no signal would ever move the PR again (states.md §3.1). Returns the comment asking to approve the new head, or null.
// pr: { state, headRefOid } read after the run.
export function strandedLandNote(job, pr, prefix = "") {
  if (job.phase !== "land" || !job.headSha || pr?.state !== "OPEN" || !pr.headRefOid || pr.headRefOid === job.headSha) return null;
  return `${marker("awaiting-approval")}\n${prefix}The land run stopped before merging, after the head moved from ${job.headSha.slice(0, 7)} to ${pr.headRefOid.slice(0, 7)} (the lander's rebase). The approval covered the old head: approve the current head and it lands.`;
}

// What happens after a run that ended without a valid report. limited: the provider hit its usage limit (the job is
// retried after the cooldown); closed: the land run's merge closed the issue; verifying: the land run merged a /verify
// issue, which stays open in Verifying instead of closing; pr: { state, headRefOid } after a land run.
// Returns the issue state (null: none), whether to ask for approval of a moved head, to post the needs-user comment
// with the log, and to remove the worktree. A closed or verifying issue is never retried, so it always gets the comment.
export function afterNoReport(job, { limited, closed, pr, verifying }) {
  const stranded = !closed && !verifying && Boolean(strandedLandNote(job, pr));
  const state = closed ? null : verifying ? "Verifying" : stranded ? "PendingReview" : !limited ? "Blocked" : job.phase === "implement" && !job.pr ? "PendingPick" : "PendingReview";
  return { state, stranded, blocker: verifying || closed || (!limited && !stranded), removeWorktree: Boolean(closed || verifying) };
}

// A run that ends in Blocked needs a blocker comment, or a maintainer's reply would never resume it (states.md §4).
export function blockerFor(result, prefix = "") {
  const needed = result.needs || "Reply here when the cause is fixed, and the phase runs again.";
  return `${marker("needs-user")}\n${prefix}${result.summary}\n\n**Reason**\n\nThe ${result.role} run ended with status ${result.status}: ${result.summary}\n\n**Needed**\n\n${needed}`;
}
export const needsBlocker = (result, itemsSinceStart) =>
  stateAfter(result.status) === "Blocked" && !itemsSinceStart.some((i) => phaseOf(i.body) === "needs-user" || isBlockerNote(i.body));

// spawned: started by the overseer with `apm-flow spawn`, which neither posts its report nor removes its worktree.
export function prompt(job, config, cwd, { spawned = false, run = null } = {}) {
  if (job.phase === "land" && !job.issue) {
    return [
      `Land PR #${job.pr} using workflow/spec/landing.md. This PR has no linked issue. Record progress and blockers on the PR itself.`,
      `${job.approvedBy} approved PR #${job.pr} at ${job.headSha}; that approval authorizes you to merge it.`,
      `Work only in the detached checkout ${cwd}. The PR branch is ${job.headBranch}, targeting ${job.baseBranch}.`,
      "Verify approval and the remote head again before rebasing. Rebase onto the latest PR base. Push HEAD to the PR branch with an explicit force-with-lease against the approved full SHA. Run every git, gh and apm-flow command as its own shell call.",
      "Use apm-flow ci with --head and the full rebased SHA, and pin the merge to that SHA. A non-mechanical change or a pushed rebase that cannot merge needs fresh approval. Run the repository post-merge steps for default-branch merges and verify. The dispatcher owns local worktree cleanup.",
      "End with one apm-report block with role lander, issue null, and the PR number.",
    ].join("\n");
  }
  const target = job.pr ? `PR #${job.pr} (issue #${job.issue})` : `issue #${job.issue}`;
  return [
    `Use the apm-work-issue skill and run its "${job.phase}" phase for ${target}.`,
    `You are in the worktree ${cwd} on branch ${branchFor(config.branchPrefix, job.issue)}.`,
    spawned
      ? "Do not switch the branch of the primary checkout. After a merge, remove the worktree and branch yourself as the skill's land phase says for an interactive run."
      : "Do not switch the branch of the primary checkout. The dispatcher removes the worktree after a done result.",
    // Said plainly, so a provider's permission check sees who authorized the merge (landing.md).
    ...(job.phase === "land" ? [`${job.approvedBy || "A maintainer"} approved PR #${job.pr}${job.headSha ? ` at ${job.headSha}` : ""}; that approval authorizes you to merge it.`] : []),
    "Run every git, gh and apm-flow command as its own shell call, never chained with &&, ; or |.",
    `Your last message ends with the one \`\`\`apm-report block the skill describes (role ${roleFor(job)}).`,
    ...(spawned ? [`Post that message with \`apm-flow report post --issue ${job.issue}${run ? ` --run ${run}` : ""}\` (stdin) before you end: the overseer reads your report only from GitHub.`] : []),
  ].join("\n");
}

const sh = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function defaultBranch(root) {
  try {
    return sh("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root).replace(/^origin\//, "");
  } catch {
    return "main";
  }
}

export function ensureWorktree(config, root, issue) {
  const dir = path.join(root, config.worktreeDir, `issue-${issue}`);
  if (!fs.existsSync(dir)) {
    const branch = branchFor(config.branchPrefix, issue);
    sh("git", ["fetch", "origin", "--quiet"], root);
    if (sh("git", ["branch", "--list", branch], root)) sh("git", ["worktree", "add", dir, branch], root);
    else if (sh("git", ["ls-remote", "--heads", "origin", branch], root)) sh("git", ["worktree", "add", "-b", branch, dir, `origin/${branch}`], root);
    else sh("git", ["worktree", "add", "-b", branch, dir, `origin/${defaultBranch(root)}`], root);
    setupWorktree(config, root, dir);
  }
  return dir;
}

function setupWorktree(config, root, dir) {
  try {
    if (config.commands.setup) execFileSync("sh", ["-c", config.commands.setup], { cwd: dir, stdio: "ignore" });
  } catch (e) {
    sh("git", ["worktree", "remove", "--force", dir], root);
    throw new Error(`commands.setup failed in ${dir}: ${e.message}`);
  }
}

export function ensureLandWorktree(config, root, job) {
  const dir = path.join(root, config.worktreeDir, `pr-${job.pr}`);
  sh("git", ["fetch", "--quiet", "origin", `refs/pull/${job.pr}/head`], root);
  const fetched = sh("git", ["rev-parse", "FETCH_HEAD"], root);
  if (fetched !== job.headSha) throw new Error(`PR #${job.pr} moved after approval. Its current head is ${fetched}.`);
  if (fs.existsSync(dir)) {
    if (fs.realpathSync(sh("git", ["rev-parse", "--show-toplevel"], dir)) !== fs.realpathSync(dir) ||
        fs.realpathSync(gitCommonDir(dir)) !== fs.realpathSync(gitCommonDir(root)) ||
        sh("git", ["rev-parse", "--abbrev-ref", "HEAD"], dir) !== "HEAD") {
      throw new Error(`The existing path is not a detached landing worktree: ${dir}`);
    }
    if (sh("git", ["status", "--porcelain"], dir)) throw new Error(`PR #${job.pr} has uncommitted changes in ${dir}`);
    sh("git", ["switch", "--detach", fetched], dir);
  } else {
    sh("git", ["worktree", "add", "--detach", dir, fetched], root);
    setupWorktree(config, root, dir);
  }
  return dir;
}

function removeWorktree(config, root, issue) {
  const dir = path.join(root, config.worktreeDir, `issue-${issue}`);
  try {
    if (fs.existsSync(dir)) {
      removeDirSettings(root, dir);
      sh("git", ["worktree", "remove", "--force", dir], root);
    }
    sh("git", ["branch", "-D", branchFor(config.branchPrefix, issue)], root);
  } catch {}
}

export function runAgent(provider, args, cwd, logFile, timeoutMs, { bot = false } = {}) {
  const out = fs.openSync(logFile, "a");
  return new Promise((resolve) => {
    const env = workerEnv(bot);
    const child = spawn(args[0], args.slice(1), { cwd, env, stdio: ["ignore", out, out] });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    const done = (code, extra = "") => {
      clearTimeout(timer);
      fs.closeSync(out);
      resolve({ code, output: fs.readFileSync(logFile, "utf8").slice(-40000) + extra });
    };
    child.on("close", (code) => done(code));
    child.on("error", (e) => done(-1, `\n${provider.name} failed to start: ${e.message}`)); // close never fires then
  });
}

// A provider with a structured result (agy's --output-format json) prints the agent's text inside it, only at the end.
// Returns the text the run is judged by (its report, a rate limit) and the usage to record, or the plain output and
// null. The whole log is parsed, since the result line can be longer than the tail runAgent returns. The text is also
// appended to the log, so the log a blocker comment points to reads as text. notes: the output beside the agent's text,
// checked for a rate limit on its own. args: the command that ran; a command set to another format is read as text.
export function agentResult(provider, logFile, output, args) {
  if (!provider.result?.parse || !requestsResult(args, provider)) return { output, notes: "", run: null };
  let raw = output;
  try {
    raw = fs.readFileSync(logFile, "utf8");
  } catch {}
  const parsed = provider.result.parse(raw);
  if (!parsed.run) return { output: `${output}\n${provider.name} printed no JSON result (killed by the timeout, or it crashed); its usage is not recorded.`, notes: "", run: null };
  try {
    fs.appendFileSync(logFile, `\n--- ${provider.name} response ---\n${parsed.text}\n`);
  } catch {}
  return { output: parsed.text.slice(-40000), notes: parsed.notes, run: parsed.run };
}

// One runs.jsonl line (stats.mjs recordRun) for a dispatched run.
export const usageRecord = (job, provider, run, { start, end, pr }) => ({
  provider: provider.name, pool: provider.pool || null, model: job.model || null, role: roleFor(job), phase: job.phase, issue: job.issue, pr: job.pr ?? pr ?? null,
  id: run.id, status: run.status, start, end, durationSeconds: run.durationSeconds, turns: run.turns, tokens: run.tokens, usage: run.usage,
});

// Desktop notification through config.notify, at most once an hour per key.
export function notifier(config, state, log, now = () => Date.now()) {
  return (key, title, message) => {
    state.notified ||= {};
    if (now() - (state.notified[key] || 0) < 3600_000) return;
    state.notified[key] = now();
    log(`notify: ${title}: ${message}`);
    sendNotify(config, title, message);
  };
}

function pickDispatchProvider(config, dir, role, { now, exclude = null, force = false, allowSoftExceeded = false } = {}) {
  const sel = selectProvider(config, dir, role, { now, exclude, ignoreQuota: force, ignoreCooldowns: force });
  if (sel.provider || !allowSoftExceeded || force) return sel;
  // Soft quota thresholds stop new work only; landing still uses any provider not in a hard runtime cooldown.
  const soft = selectProvider(config, dir, role, { now, exclude, ignoreQuota: true, ignoreCooldowns: false });
  return soft.provider ? soft : sel;
}

export async function dispatch(config, { dryRun = false, force = false, doctor, deps = {} } = {}) {
  const root = primaryRoot(config.root);
  const dir = stateDir(root);
  const now = deps.now || (() => Date.now());
  const log = deps.log || ((line) => process.stdout.write(appendLog(dir, "dispatch", line)));
  if (fs.existsSync(path.join(dir, "PAUSED_DISPATCH"))) return log(`paused (${path.join(dir, "PAUSED_DISPATCH")} exists)`);
  const held = (deps.fleetHold || fleetHold)(dir);
  if (held) return log(`not dispatching: ${describeLock(held)}`);
  const claim = (deps.claimDispatcher || claimDispatcher)(dir, { dryRun });
  if (claim.overseer) return log(`not dispatching: ${describeOverseer(claim.overseer)} runs this repository`);
  if (claim.dispatcher) return log(`previous run (pid ${claim.dispatcher}) is still going`);
  if (!claim.ok) return log("not dispatching: ownership is changing");
  const statePath = path.join(dir, "dispatch.json");
  const state = readJson(statePath, { handled: {}, cooldownUntil: 0, providerCooldowns: {}, notified: {} });
  state.providerCooldowns ||= {};
  pruneProviderCooldowns(state, now());
  const notify = deps.notify || notifier(config, state, log, now);
  try {
    state.lastRunAt = now();
    if (now() < state.cooldownUntil && !Object.keys(state.providerCooldowns).length) {
      if (!force) return log(`cooling down until ${new Date(state.cooldownUntil).toISOString()}`);
      log(`forced dispatch (--force): bypassing cooldown until ${new Date(state.cooldownUntil).toISOString()}`);
    }
    const problems = doctor ? doctor() : [];
    if (problems.length) {
      notify("doctor", "APM dispatcher cannot run", problems[0]);
      return log(`doctor failed, run the apm-setup skill: ${problems.join("; ")}`);
    }
    const gh = deps.gh || makeGh(root);
    if (!dryRun) {
      // A push made outside the workflow leaves a verdict for an older head; clear it before anything else.
      try {
        for (const r of sweepVerdicts(gh, config)) if (r.error) log(`could not sync the verdict label of PR #${r.pr}: ${r.error}`);
      } catch (e) {
        log(`could not list the PRs with a verdict label: ${String(e.stderr || e.message || "gh failed").trim().split("\n")[0]}`);
      }
    }
    let promoted = 0;
    let forcedLogged = false;
    for (;;) {
      const s = scan(config, gh, { withBacklog: config.dispatch.backlog.enabled });
      const job = nextJob(s, state.handled, config);
      if (!job) return log("nothing to do");
      if (job.phase === "promote") {
        const why = promoteBlocked(s, promoted, backlogBudget(config, dir, { now: now() }), config);
        if (why) return log(`nothing to do; ${why}`);
        promoted++;
      }
      const jobRole = agentRole(job);
      const gated = !["land", "reject", "requeue"].includes(job.phase);
      const startWork = job.phase === "promote" || (job.phase === "implement" && !job.key);
      const readyIssue = job.phase === "implement" && !job.pr ? s.ready.find((i) => i.number === job.issue) || null : null;
      if (dryRun) {
        let picked;
        if (gated && !force) {
          const gate = evaluateQuotaGate(config, dir, jobRole, { now: now(), writePaused: false, startWork });
          if (gate.status !== "ok") return log(`[dry-run] quota guard: ${gate.message}`);
          picked = gate;
        }
        picked ??= pickDispatchProvider(config, dir, jobRole, { now: now(), force, allowSoftExceeded: job.phase === "land" });
        if (!picked.provider && !["reject", "requeue"].includes(job.phase)) return log(`[dry-run] quota guard: paused: ${picked.reason}`);
        const previewTarget = picked.provider || roleProviders(config, jobRole)[0];
        const previewProvider = resolveProvider(config, previewTarget);
        const previewModel = readyIssue ? modelFor(readyIssue, previewProvider.models, config.labels, previewProvider.tiers) : job.model;
        return log(`[dry-run] would run ${JSON.stringify({ ...job, provider: previewTarget, ...(previewModel ? { model: previewModel } : {}) })}`);
      }
      if (force && !forcedLogged && (fs.existsSync(path.join(dir, "PAUSED")) || Object.keys(state.providerCooldowns).length)) {
        log("forced dispatch (--force): bypassing quota pause and cooldowns");
        forcedLogged = true;
      }
      // The quota guard stops new work only; landing and rejecting finish what the maintainer already decided.
      let picked;
      if (gated && !force) {
        const gate = evaluateQuotaGate(config, dir, jobRole, { now: now(), writePaused: true, startWork });
        if (gate.resumedFromPause) {
          if (state.notified) delete state.notified.quota;
          log(`quota recovered: PAUSED cleared, resuming dispatch on ${gate.provider}`);
        }
        if (gate.status === "reserved") return log(`quota guard: ${gate.message}`);
        if (gate.status !== "ok") {
          notify("quota", "APM dispatcher paused", gate.message);
          return log(`quota guard: ${gate.message}`);
        }
        picked = gate;
      } else {
        picked = pickDispatchProvider(config, dir, jobRole, { now: now(), force, allowSoftExceeded: job.phase === "land" });
        if (!picked.provider && !["reject", "requeue"].includes(job.phase)) {
          const gate = evaluateQuotaGate(config, dir, jobRole, { now: now(), writePaused: true });
          const msg = gate.status === "paused" ? gate.message : `paused: ${picked.reason}`;
          notify("quota", "APM dispatcher paused", msg);
          return log(`quota guard: ${msg}`);
        }
      }
      const chosenName = picked.provider || roleProviders(config, jobRole)[0];
      if (picked.fallback) log(`provider fallback (${jobRole}): ${picked.reason}`);
      const outcome = await handle(job, { config, root, dir, gh, initialTarget: chosenName, readyIssue, force, state, statePath, log, notify, deps, now });
      saveState(statePath, state);
      if (outcome === "cooldown" || fs.existsSync(path.join(dir, "PAUSED_DISPATCH"))) return;
    }
  } catch (e) {
    log(`dispatcher error: ${e.stack || e.message}`);
    notify("crash", "APM dispatcher error", e.message.split("\n")[0]);
    process.exitCode = 1;
  } finally {
    if (!dryRun) {
      saveState(statePath, state);
      fs.rmSync(path.join(dir, DISPATCH_LOCK), { force: true });
    }
  }
}

// Persist dispatch.json without undoing a concurrent `apm-flow quota resume`: a cooldown this process did not set in
// this run (setAt before lastRunAt) survives only if it is still on disk; the legacy global cooldown follows the disk.
export function saveState(statePath, state) {
  const dir = path.dirname(statePath);
  const lastRun = Number(state.lastRunAt || 0);
  // Folds what is on disk into `state`: a cooldown set after this run started (setAt >= lastRunAt), such as one a
  // spawned worker's exit recorded, is kept; one this run loaded and a resume removed stays removed.
  const merge = (disk) => {
    const onDisk = disk.providerCooldowns || {};
    for (const [name, cd] of Object.entries(state.providerCooldowns || {})) {
      if (!onDisk[name] && !(Number(cd?.setAt) >= lastRun)) delete state.providerCooldowns[name];
    }
    for (const [name, cd] of Object.entries(onDisk)) {
      const mine = state.providerCooldowns?.[name];
      if (Number(cd?.setAt) >= lastRun && !(Number(mine?.setAt) >= Number(cd.setAt))) (state.providerCooldowns ||= {})[name] = cd;
    }
    if (!(Number(disk.cooldownUntil) > 0)) state.cooldownUntil = 0;
  };
  // Under the state mutex (watch.mjs withDispatchState). Should it stay busy, merge the same way and write anyway:
  // dispatch's own record must land, and the merge still keeps a cooldown that arrived.
  const saved = withDispatchState(dir, (disk) => {
    merge(disk);
    Object.keys(disk).forEach((k) => delete disk[k]);
    Object.assign(disk, state);
  });
  if (!saved) {
    const disk = readJson(statePath, null);
    if (disk) merge(disk);
    writeJson(statePath, state);
  }
}

// The provider's command line for a run: its permission mode, the prompt, model and effort, then agy's rules for the
// role (issue #58) or this clone's local permission profile. Shared by dispatch and `apm-flow spawn`.
export function agentArgs(config, root, provider, job, cwd, text) {
  const cmdTemplate = applyPermissionMode(provider.command, provider, config.dispatch.permissionMode);
  const command = expandCommand(cmdTemplate, { prompt: text, model: job.model || "", effort: job.effort || "", cwd });
  return isAgy(provider)
    ? withSettings(command, () => settingsFor(config, provider, agentRole(job), cwd))
    : applyLocalPermissions(command, provider.name, supportsLocalPermissions(cmdTemplate, provider.name) ? readPermissions(root, provider.name) : null);
}

// The environment of a worker: never the overseer guard (APM_ROLE), and with identity: app the gh wrapper first on
// PATH, since the primary checkout's session settings do not apply in a worktree.
export function workerEnv(bot = false, base = process.env) {
  const env = { ...base };
  delete env.APM_ROLE;
  if (bot) {
    env.PATH = [WRAPPER_DIR, ...(env.PATH || "").split(path.delimiter).filter((d) => d && d !== WRAPPER_DIR)].join(path.delimiter);
    env.APM_IDENTITY = "app"; // activates the wrappers for any provider CLI
  }
  return env;
}

// The role a dispatched run plays: a land run is the lander, every other phase the implementer (its agy rules differ).
export const agentRole = (job) => (job.phase === "land" ? "lander" : "implementer");

async function handle(job, { config, root, dir, gh, initialTarget, readyIssue = null, force = false, state, statePath, log, notify, deps = {}, now = () => Date.now() }) {
  const initialProvider = resolveProvider(config, initialTarget);
  const initialPrefix = config.agentPrefix ? `${initialProvider.prefix} ` : "";
  const standalone = job.phase === "land" && !job.issue;
  const subject = job.issue ?? job.pr;
  const target = standalone ? `PR #${job.pr}` : `issue #${job.issue}`;
  log(`start ${job.phase} ${target}${job.pr && !standalone ? ` PR #${job.pr}` : ""}`);
  if (job.phase === "promote") {
    const c = promote(config, gh, job.issue, initialPrefix);
    log(`promoted issue #${job.issue} from Backlog (${c.why})`);
    return "ok";
  }
  if (job.phase === "requeue") {
    gh.setState(job.issue, STATES, "PendingPick");
    state.handled[job.key] = job.at;
    return "ok";
  }
  if (job.phase === "reject") {
    gh.gh("pr", "close", String(job.pr), "--delete-branch", "--comment", `${marker("rejected")}\n${initialPrefix}Closed after /reject; the branch is deleted.`);
    gh.setState(job.issue, STATES, "Triage"); // not Backlog: that would let the dispatcher pick it again
    removeWorktree(config, root, job.issue);
    state.handled[job.key] = job.at;
    return "ok";
  }
  // Read the issue once so each provider attempt resolves its own model and effort from the issue's labels.
  let issue = readyIssue;
  if (!issue && !standalone) {
    try {
      issue = gh.json("api", `repos/{owner}/{repo}/issues/${subject}`);
    } catch (e) {
      log(`could not read issue #${job.issue} for its model, using the default: ${String(e.stderr || "").trim().split("\n")[0] || "gh failed"}`);
    }
  }
  let cwd;
  if (standalone) {
    try {
      cwd = (deps.ensureLandWorktree || ensureLandWorktree)(config, root, job);
    } catch (e) {
      const current = gh.json("pr", "view", String(job.pr), "--json", "state,headRefOid");
      if (current?.state === "OPEN" && current.headRefOid === job.headSha) {
        gh.comment(subject, blockerFor({ role: "lander", status: "needs-user", summary: `Could not prepare the landing worktree for PR #${subject}.`, needs: `Resolve the error and approve the PR again: ${e.message}` }, initialPrefix));
        gh.setState(subject, STATES, "Blocked");
        notify(`run${subject}`, "APM needs you", `PR #${subject} could not prepare its landing worktree`);
      }
      if (job.key) state.handled[job.key] = job.at;
      return "ok";
    }
  } else {
    cwd = (deps.ensureWorktree || ensureWorktree)(config, root, job.issue);
  }
  const cleanup = () => {
    if (deps.cleanup) return deps.cleanup(cwd, job);
    if (!standalone) return removeWorktree(config, root, job.issue);
    try {
      sh("git", ["worktree", "remove", cwd], root);
    } catch (e) {
      log(`could not clean ${cwd}: ${e.message}`);
    }
  };

  const jobRole = agentRole(job);
  const tried = new Set();
  let activeTarget = initialTarget;
  let prevLimitedTarget = null;
  let movedToWorking = false;
  let attempt = 0;

  for (;;) {
    attempt++;
    tried.add(activeTarget);
    const provider = resolveProvider(config, activeTarget);
    const prefix = config.agentPrefix ? `${provider.prefix} ` : "";
    const attemptJob = {
      ...job,
      model: modelFor(issue || {}, provider.models, config.labels, provider.tiers),
      effort: issue ? effortForIssue(issue, provider, config.labels) : provider.efforts?.default || "",
    };
    const basePrompt = prompt(attemptJob, config, cwd);
    const promptText = prevLimitedTarget
      ? `${basePrompt}\nThe previous run on ${prevLimitedTarget} hit a usage limit; check git status and git log in this worktree and continue from where it stopped.`
      : basePrompt;
    // Built before any label moves: agy's rules for this role (issue #58) can fail on a broken settings file.
    const args = (deps.agentArgs || agentArgs)(config, root, provider, attemptJob, cwd, promptText);
    if (!movedToWorking) {
      if (!standalone) gh.setState(job.issue, STATES, "Working");
      // A revise works on the PR too: it leaves the maintainer's review list until it waits on approval again (issue #27).
      if (job.phase === "revise" && job.pr) gh.setState(job.pr, STATES, "Working");
      movedToWorking = true;
    }
    const startedMs = now();
    const stamp = new Date(startedMs).toISOString().replace(/[:.]/g, "-");
    const trySuffix = attempt > 1 ? `-try${attempt}` : "";
    const logFile = path.join(dir, "logs", `${standalone ? "pr" : "issue"}-${subject}-${job.phase}-${stamp}${trySuffix}.log`);
    const startedAt = new Date(startedMs).toISOString();
    const started = startedAt.replace(/\.\d+Z$/, "Z"); // GitHub timestamps have whole seconds
    const ran = await (deps.runAgent || runAgent)(provider, args, cwd, logFile, config.dispatch.timeoutMinutes * 60_000, { bot: config.identity === "app" });
    const { code } = ran;
    const { output, notes, run } = agentResult(provider, logFile, ran.output, args);
    const { report: result, errors } = reportFor(attemptJob, output);
    // A run that used no tokens (refused at once, e.g. on its quota) is not a run to count.
    if (run && Object.values(run.tokens).some((n) => n > 0)) {
      try {
        recordRun(path.join(dir, RUN_LOG), usageRecord(attemptJob, provider, run, { start: startedAt, end: new Date(now()).toISOString(), pr: result?.pr }));
      } catch (e) {
        log(`could not record the usage of this run: ${e.message}`);
      }
    }
    // A land run may have merged, and so closed the issue, before it stopped: a closed issue never gets a state back.
    const landingPr = job.phase === "land" ? gh.json("pr", "view", String(job.pr), "--json", "state,headRefOid") : null;
    const landedIssue = job.phase === "land" && !standalone ? gh.json("api", `repos/{owner}/{repo}/issues/${job.issue}`) : null;
    const closed = standalone ? landingPr?.state === "MERGED" : landedIssue?.state === "closed";
    // A /verify issue the land run left open in Verifying (states.md 1.2): still labeled so after the merge.
    const verifyingLabel = Boolean(landedIssue) && !closed && (landedIssue.labels || []).some((l) => l.name === "Verifying");
    // The run may have pushed: re-derive the verdict label for the PR's head now, whatever the attempt's outcome.
    // The job's own PR decides; the PR number in the agent's report only names a PR the run opened (implement).
    const runPr = job.pr ?? result?.pr;
    if (runPr && !closed) settleVerdict(gh, config, runPr, log);
    if (!result) {
      const limited = isRateLimited(output) || isRateLimited(notes);
      const pr = !closed ? landingPr : null;
      const verifying = verifyingLabel && landingPr?.state === "MERGED";
      const next = afterNoReport(attemptJob, { limited, closed, pr, verifying });
      if (limited) {
        const atNow = now();
        const entry = cooldownEntry(config, [notes, output], atNow);
        const { until: retryAt, reason } = entry;
        state.providerCooldowns ||= {};
        state.providerCooldowns[activeTarget] = entry;
        saveState(statePath, state);
        log(`${activeTarget} hit its limit (${reason}); cooling down until ${new Date(retryAt).toISOString()}`);
      }
      if (next.stranded) {
        gh.comment(job.pr, strandedLandNote(attemptJob, pr, prefix));
        settlePr(config, gh, job.pr, log);
        notify(`reapprove${job.pr}`, "APM needs approval again", `PR #${job.pr} was rebased but not merged`);
        if (!standalone) gh.setState(subject, STATES, next.state);
        if (job.key) state.handled[job.key] = job.at;
        return "ok";
      }
      if (next.removeWorktree) cleanup();
      // The comment comes before the cooldown return: a closed issue is never retried, so it must get it now.
      if (next.blocker) {
        const snippet = output.split("\n").slice(-30).join("\n");
        const needed = verifying
          ? "The PR is merged and the issue is in Verifying. Check which post-merge steps ran and finish the verification by hand; then close the issue or send it back to PendingPick."
          : closed
          ? "The PR is merged and the issue closed, so no run resumes it. Check which post-merge steps ran (deploy, the repository's post-merge steps, verification, cleanup) and finish them by hand."
          : standalone ? "Look at the log, fix the cause, then approve the current PR head again." : "Look at the log, fix the cause, then reply here and the phase starts again.";
        gh.comment(subject, `${marker("needs-user")}\n${prefix}The ${job.phase} run ended without a valid report (exit code ${code}: ${errors.join("; ")}).\n\n**Reason**\n\n\`\`\`\n${snippet}\n\`\`\`\nFull log on the dispatcher machine: \`${logFile}\`.\n\n**Needed**\n\n${needed}`);
        notify(`run${subject}`, "APM run failed", `${target} ${job.phase} needs a look`);
      }
      if (limited && !closed && !verifying) {
        const fallbackPick = pickDispatchProvider(config, dir, jobRole, { now: now(), exclude: tried, force, allowSoftExceeded: job.phase === "land" });
        if (fallbackPick.provider) {
          log(`provider fallback (${jobRole}, runtime limit): ${activeTarget} hit its limit; retrying ${target} on ${fallbackPick.provider}`);
          prevLimitedTarget = activeTarget;
          activeTarget = fallbackPick.provider;
          continue;
        }
        const gate = evaluateQuotaGate(config, dir, jobRole, { now: now(), writePaused: true });
        if (gate.status === "ok" && !tried.has(gate.provider)) {
          log(`provider fallback (${jobRole}, recovered): retrying ${target} on ${gate.provider}`);
          prevLimitedTarget = activeTarget;
          activeTarget = gate.provider;
          continue;
        }
        // A revise moved its PR to Working; when the issue goes back to waiting (retry after reset), so does the PR.
        if (job.phase === "revise" && job.pr && next.state === "PendingReview") settlePr(config, gh, job.pr, log, { request: false });
        if (!standalone) gh.setState(subject, STATES, next.state);
        const msg = gate.status === "paused" ? gate.message : `paused: ${fallbackPick.reason}`;
        notify("quota", "APM dispatcher paused", msg);
        log(`quota guard: ${msg}`);
        return "cooldown";
      }
      if (job.phase === "revise" && job.pr && next.state === "PendingReview") settlePr(config, gh, job.pr, log, { request: false });
      if (job.key) state.handled[job.key] = job.at;
      gh.setState(subject, STATES, next.state);
      return "ok";
    }
    if (job.key) state.handled[job.key] = job.at;
    log(`report ${target}: ${JSON.stringify(result)}`);
    // The GitHub trail carries every report, whatever the agent posted itself.
    const where = standalone ? subject : result.pr || job.issue;
    if (!gh.issueItems(where).some((i) => i.at >= started && trustedReport(i, config))) {
      const text = reportText(output);
      gh.comment(where, reportComment(text.slice(text.lastIndexOf("```apm-report"))));
    }
    if (result.status === "needs-user") notify(`run${subject}`, "APM needs you", `${target}: ${result.needs}`);
    const pr = result.pr ?? job.pr;
    if (result.status === "awaiting-approval") {
      if (result.role === "lander") notify(`reapprove${pr}`, "APM needs approval again", `PR #${pr} changed after your approval: ${result.summary}`);
      else notify(`pr${pr}`, "APM opened a PR", `PR #${pr} waits for review: ${result.summary}`);
    }
    // After a merge the worktree has no further use, even when a post-merge step failed.
    if (closed || (!standalone && result.status === "done")) cleanup();
    if (needsBlocker(result, gh.issueItems(subject).filter((i) => i.at >= started))) gh.comment(subject, blockerFor(result, prefix));
    // Safety net when the agent forgot its label: the issue never stays in Working, and a closed one keeps no state.
    // A land run that left the issue open in Verifying (a maintainer asked for a check after the merge) keeps that state.
    const verifying = verifyingLabel && result.status === "done";
    gh.setState(subject, STATES, closed ? null : verifying ? "Verifying" : stateAfter(result.status));
    // The same for the PR, after a run that waits on the maintainer again.
    if (!closed && pr && (result.status === "awaiting-approval" || result.status === "design-review")) settlePr(config, gh, pr, log);
    return "ok";
  }
}
