// Pausing and resuming one piece of work, an issue and its PR (`apm-flow work pause|resume`). The CLI records the request
// (works.json); the tick's work step carries it out, first in the tick so the hold is up before any step that starts work.
//
// Pause: a runtime hold entry marked `paused` (who, when, why, the issue's state) names the issue and its PR, so
// admission and the merge refuse everything on them; their queued jobs are dropped; every live or quota-suspended run on
// them is cancelled and its agent archived (the workspace and branch are kept, the stopped runs are noted on the entry);
// the implementer binding is marked paused (no turn, no open-issues slot, no recovery counted; a stopped turn's events go
// back to its inbox); the issue becomes Blocked with an `apm:paused` comment.
// Resume: the binding is unpaused, an implementer whose session was archived is approved a replacement on the same model
// (it carries the old conversation), an implementer with nothing waiting gets a continuation event, the issue returns to
// PendingReview (when that was its state) or Ready, and the hold goes last. A verifier, reviewer or planner that
// was stopped starts again from its own step once the hold is gone. Every step is safe to repeat: a request that fails
// stays pending with its error and is tried again next tick.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { hasManualLabel, issueFromBranch, marker, STATES } from "../protocol.mjs";
import { verdictFor } from "../verdict.mjs";
import { handBlockedStep } from "./blocked.mjs";
import { checkExternal, HANDBACK_EVENT } from "./handback.mjs";
import { filedChildren } from "./publisher.mjs";
import { cancelRun, stoppedSnapshot } from "./control.mjs";
import { openDecisions } from "./decisions.mjs";
import { approveReplacement, bindAgent, dropStale, editBinding, postEvent, readBinding, requeueTurn } from "./implementers.mjs";
import { mergerOf, retireBinding } from "./merge.mjs";
import { rewindQueuedReviewer, rewindReviewer } from "./reviews.mjs";
import { listRuns, ownsTarget, updateRun } from "./runs.mjs";
import { externalLive } from "./stop.mjs";
import { clearStall, readStalls } from "./stalls.mjs";
import { engineState, stateOf } from "./state/index.mjs";

import { editQueue, enqueueJobs } from "./queue.mjs";

// `dir`: the state directory or a state.
export const readWorks = (dir) => stateOf(dir).doc("works").get({ v: 1, works: [] }).works ?? [];
const edit = (dir, fn) => {
  let works;
  stateOf(dir).doc("works").update((cur) => {
    works = fn(cur?.works ?? []);
    return { v: 1, works };
  });
  return works;
};

// The paused hold entry of an issue, or null.
export const pausedEntry = (store, issue) => store?.runtime({ kind: "hold" }).find((e) => e.paused && e.issue === issue) ?? null;

// Formats a non-empty list of dependency issue numbers as `#661` or `#661, #662`.
export const formatWaitFor = (waitFor) => (Array.isArray(waitFor) && waitFor.length ? waitFor.map((n) => `#${n}`).join(", ") : "");

// Validates `--wait-for` (string `"661,#662"` or array of issue numbers) for `work pause`. Returns sorted unique positive
// integers, or null when unset. Rejects empty, non-positive, non-integer, or self-dependency values.
export function parseWaitFor(raw, selfIssue) {
  if (raw == null || raw === false) return null;
  const tokens = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => String(v).split(","))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (!tokens.length) throw Object.assign(new Error("--wait-for requires one or more positive issue numbers"), { usage: true });
  const nums = [];
  for (const tok of tokens) {
    const clean = tok.replace(/^#/, "");
    if (!/^\d+$/.test(clean)) throw Object.assign(new Error(`invalid --wait-for issue: "${tok}"`), { usage: true });
    const n = Number(clean);
    if (!Number.isSafeInteger(n) || n < 1) throw Object.assign(new Error(`invalid --wait-for issue: "${tok}"`), { usage: true });
    if (n === selfIssue) throw Object.assign(new Error(`--wait-for cannot name #${selfIssue} itself`), { usage: true });
    nums.push(n);
  }
  return [...new Set(nums)].sort((a, b) => a - b);
}

// Why an issue (or its PR) may not be claimed: a runtime hold on either, or null.
export function heldReason(store, gh, config, issue) {
  const pr = gh.openPrs().find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === issue)?.number ?? null;
  const e = store.runtime({ kind: "hold" }).find((h) => h.issue === issue || (pr != null && h.pr === pr));
  const wait = e?.waitFor?.length ? ` (waiting for ${formatWaitFor(e.waitFor)} to complete)` : "";
  return e ? `${e.paused ? "paused" : "held"}${e.reason ? `: ${e.reason}` : ""}${wait}` : null;
}

// Records a request { action: "pause" | "resume", issue, by, reason, waitFor? } to carry out. One per issue: the latest wins. `dir` is
// the state directory (the event log still takes one).
export function requestWork(dir, req, now = Date.now()) {
  // A pending close is final: a pause or resume of the same issue must not replace it (the card that asked for the
  // close is already marked applied, so nothing would record it again).
  if (req.action !== "close" && readWorks(dir).some((x) => x.issue === req.issue && x.action === "close")) {
    stateOf(dir).events.append({ kind: `work.${req.action}.ignored`, issue: req.issue, by: req.by, reason: "a close is pending" }, now);
    return;
  }
  edit(dir, (all) => [...all.filter((x) => x.issue !== req.issue), { ...req, at: new Date(now).toISOString(), error: null }]);
  stateOf(dir).events.append({ kind: `work.${req.action}.request`, issue: req.issue, by: req.by, ...(req.reason ? { reason: req.reason } : {}), ...(req.waitFor?.length ? { waitFor: req.waitFor } : {}) }, now);
}

// `apm-flow work pause|resume <issue>`: records the request (the engine carries it out) and returns { out }.
export function workCommand(store, dir, { sub, issue, by, reason = null, waitFor = null }) {
  const n = Number(String(issue ?? "").replace(/^#/, ""));
  if (!["pause", "resume", "close"].includes(sub) || !Number.isInteger(n) || n < 1 || (sub === "close" && !reason)) throw Object.assign(new Error("work pause <issue> [--reason <text>] [--wait-for <issue>[,...]] | work resume <issue> | work close <issue> --reason <text>"), { usage: true });
  if (sub !== "pause" && waitFor != null && waitFor !== false) throw Object.assign(new Error("--wait-for is only valid with work pause"), { usage: true });
  if (sub === "close") {
    requestWork(dir, { action: "close", issue: n, by, reason });
    return { out: `#${n}: close recorded; the engine closes its PR, branch, worktree and issue at its next tick` };
  }
  const existing = pausedEntry(store, n);
  const paused = Boolean(existing ?? readBinding(stateOf(dir), n)?.paused);
  if (sub === "pause") {
    const deps = parseWaitFor(waitFor, n);
    // An unconditional `work pause` on a conditionally paused issue upgrades it to an unconditional manual pause.
    // An existing unconditional pause is never downgraded to a conditional wait.
    if (paused) {
      if (existing?.waitFor?.length && !deps) {
        requestWork(dir, { action: "pause", issue: n, by, reason: reason || `paused by ${by}` });
        return { out: `#${n}: unconditional pause recorded; the engine clears its conditional wait at its next tick` };
      }
      return { out: `#${n} is already paused` };
    }
    requestWork(dir, { action: "pause", issue: n, by, reason: reason || `paused by ${by}`, ...(deps ? { waitFor: deps } : {}) });
    const suffix = deps ? ` (resumes automatically when ${formatWaitFor(deps)} ${deps.length === 1 ? "completes" : "complete"})` : "";
    return { out: `#${n}: pause recorded; the engine stops its runs at its next tick${suffix}` };
  }
  if (!paused) throw new Error(`#${n} is not paused`);
  requestWork(dir, { action: "resume", issue: n, by });
  return { out: `#${n}: resume recorded; the engine continues it at its next tick` };
}

const names = (i) => (i?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));
const prOf = (engine, snap, issue) => snap?.prs.find((p) => engine.config?.branchPrefix && issueFromBranch(engine.config.branchPrefix, p.headRefName ?? "") === issue)?.number ?? null;

// Puts the hold up and stops everything on the issue and its PR (the first half of pause and close). Returns the entry.
async function holdAndStop(engine, snap, req) {
  const { dir, state, store } = engine;
  if (!store) throw new Error("no runtime store to hold the work with");
  const now = engine.now();
  const issueObj = snap?.issues.find((i) => i.number === req.issue) ?? null;
  const binding = readBinding(state, req.issue);
  let entry = pausedEntry(store, req.issue);
  const waitFor = Array.isArray(req.waitFor) && req.waitFor.length ? req.waitFor : null;
  if (!entry) {
    const pr = prOf(engine, snap, req.issue) ?? binding?.pr ?? null;
    // The state to return to: only PendingReview is restored (a PR waiting for the maintainer's approval).
    const state = names(issueObj).includes("PendingReview") ? "PendingReview" : undefined;
    // Added beside any plain hold the maintainer set: resume removes only the pause.
    entry = store.addRuntime({ kind: "hold", issue: req.issue, ...(pr ? { pr } : {}), paused: true, reason: req.reason, by: req.by, ...(state ? { state } : {}), ...(waitFor ? { waitFor } : {}), stopped: [] });
  } else if (entry.waitFor?.length && !waitFor) {
    // Manual override: an unconditional pause clears the conditional dependency wait and stays indefinite.
    entry = store.updateRuntime(entry.id, (cur) => {
      const next = { ...cur, reason: req.reason, by: req.by };
      delete next.waitFor;
      return next;
    }) ?? entry;
  }
  const pr = entry.pr ?? null;
  const mine = (x) => (x.issue === req.issue) || (pr && x.pr === pr);
  // A reviewer job dropped before it started goes back to pending in its review record, or nothing would make it again.
  const dropped = [];
  editQueue(dir, (q) => q.filter((x) => (mine(x.job) ? !dropped.push(x.job) : true)));
  for (const j of dropped.filter((x) => x.role === "reviewer" && x.pr)) rewindQueuedReviewer(state, j.pr, j.cause);
  const runs = listRuns(dir).filter((x) => ownsTarget(x) && mine({ issue: x.ref?.issue, pr: x.ref?.pr }));
  // Marked before the stopped turn is requeued (an issue whose implementer has no binding yet gets one here), so that
  // requeue counts no recovery and the binding takes no slot.
  if (binding || runs.some((x) => x.role === "implementer")) editBinding(state, req.issue, (b) => Object.assign(b, { paused: { by: req.by, at: entry.at, reason: req.reason } }), now);
  for (const r of runs) {
    await cancelRun(engine, r.run, { by: req.by, backend: engine.backends?.[r.backend?.kind] ?? null, note: `paused by ${req.by}` });
    const snapshot = stoppedSnapshot(r);
    store.updateRuntime(entry.id, (cur) => ({ ...cur, stopped: [...(cur.stopped ?? []).filter((s) => s.run !== snapshot.run), snapshot] }));
    // An implementer's stopped turn: its events go back to the inbox, so resume sends them again.
    if (r.role === "implementer" && r.ref?.issue === req.issue) requeueTurn(state, r, `paused by ${req.by}`, now);
    else if (r.role === "reviewer" && r.ref?.pr) rewindReviewer(state, r.ref.pr, r);
  }
  return entry;
}

async function pause(engine, snap, req, { rateLimited }) {
  await holdAndStop(engine, snap, req);
  if (rateLimited) return false; // the hold is up; Blocked and the comment follow once GitHub answers
  const issueObj = snap?.issues.find((i) => i.number === req.issue) ?? null;
  if (issueObj || !snap) {
    const gh = await mergerOf(engine);
    gh.setState(req.issue, STATES, "Blocked"); // lifecycle: work-pause
    const wait = req.waitFor?.length ? ` (resumes automatically when ${formatWaitFor(req.waitFor)} ${req.waitFor.length === 1 ? "completes" : "complete"})` : "";
    gh.comment(req.issue, `${marker("paused")}\npaused by ${req.by}: ${req.reason}${wait}`);
  }
  return true;
}

const hasOpenDecisionFor = (state, issue, pr) =>
  openDecisions(state).some((d) =>
    d.target === `issue-${issue}` || d.ref?.issue === issue || (pr != null && (d.target === `pr-${pr}` || d.ref?.pr === pr))
  );

// Shared resume path for both manual `work resume` (source: "maintainer") and conditional dependency release (source: "engine").
export async function resumePausedWork(engine, snap, req, { rateLimited = false } = {}) {
  const { state, store } = engine;
  const now = engine.now();
  const source = req.source ?? "maintainer";
  const binding = readBinding(state, req.issue);
  // The hold entry may be gone (removed with `runtime rm`) while the binding is still paused: manual resume clears that too.
  // A conditional release (entryId set) only releases the exact conditional hold entry it verified.
  const entry = req.entryId
    ? (store?.runtime({ kind: "hold" }).find((e) => e.id === req.entryId && e.paused && !e.closing && Array.isArray(e.waitFor) && e.waitFor.length > 0) ?? null)
    : (pausedEntry(store, req.issue) ?? (binding?.paused ? { stopped: [] } : null));
  if (!entry) return true; // not paused (any more) or overridden: nothing to do
  if (rateLimited) return false;
  const stoppedTurn = (entry.stopped ?? []).some((s) => s.role === "implementer" && s.issue === req.issue);
  if (binding?.paused) editBinding(state, req.issue, (b, cur) => { if (!cur) return null; delete b.paused; return b; }, now);
  const issueObj = snap?.issues.find((i) => i.number === req.issue) ?? null;
  const pr = entry.pr ?? prOf(engine, snap, req.issue);
  // A split parent (task breakdown) stays Blocked while its children are open: nothing to start or move.
  const breakdown = Boolean(issueObj && Object.keys(filedChildren(issueObj.body)).length);
  const openDec = source === "engine" && hasOpenDecisionFor(state, req.issue, pr);
  if (binding && !breakdown) {
    // The stopped turn's session was archived: the next turn goes to a replacement on the same model with its conversation.
    if (stoppedTurn) approveReplacement(state, req.issue, req.by, now);
    // Nothing was waiting for the implementer (a standby session, a turn that left no event): say that the work resumes.
    // Conditional release uses source: "engine" and never bypasses an open decision, stall, or subscription wait.
    else if (!entry.state && !readBinding(state, req.issue)?.inbox.length) {
      if (source === "maintainer") {
        postEvent(state, req.issue, {
          key: `resume:${req.issue}@${new Date(now).toISOString()}`, kind: pr ? "revise" : "implement", source: "maintainer", pr,
          text: `${req.by} resumed #${req.issue} after a pause: continue from the issue's and PR's current GitHub state.`,
        }, now);
      } else if (!openDec && !binding.stall && !binding.wait) {
        postEvent(state, req.issue, {
          key: `resume:${req.issue}:${entry.id}`, kind: pr ? "revise" : "implement", source: "engine", pr,
          text: `Conditional pause on #${req.issue} released (${formatWaitFor(req.waitFor ?? entry.waitFor)} completed): continue from the issue's and PR's current GitHub state.`,
        }, now);
      }
    }
  }
  if (issueObj || !snap) {
    const gh = await mergerOf(engine);
    if (!openDec && !breakdown) gh.setState(req.issue, STATES, entry.state === "PendingReview" ? "PendingReview" : "Ready"); // lifecycle: work-resume
    const msg = source === "engine"
      ? `resumed automatically after ${formatWaitFor(req.waitFor ?? entry.waitFor)} completed; the work continues in the same workspace and branch.`
      : `resumed by ${req.by}; the work continues in the same workspace and branch.`;
    gh.comment(req.issue, `${marker("resumed")}\n${msg}`);
  }
  if (entry.id) store.removeRuntime((e) => e.id === entry.id, { by: req.by, reason: source === "engine" ? `${formatWaitFor(req.waitFor ?? entry.waitFor)} completed` : "resumed" });
  return true;
}

async function resume(engine, snap, req, opts) {
  return resumePausedWork(engine, snap, { ...req, source: "maintainer" }, opts);
}

const firstLine = (e) => String(e?.stderr || e?.message || e).trim().split("\n")[0];
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

// Removes the first of `candidates` that git lists as a linked worktree of the repository at `root` (never the primary
// checkout, never a path git does not name), discarding its uncommitted changes. Returns the removed path or null.
function removeWorktree(root, candidates) {
  let listed;
  try {
    listed = git(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => real(l.slice(9)));
  } catch (e) {
    ignore("no worktree list: nothing is removed", e);
    return null;
  }
  const primary = listed[0];
  const target = candidates.filter(Boolean).map(real).find((c) => c !== primary && listed.includes(c));
  if (!target) return null;
  git(root, "worktree", "remove", "--force", target);
  git(root, "worktree", "prune");
  return target;
}

// The PR's state read fresh from GitHub: { number, state, branch, fork } or null when the issue has no PR at all.
function readPrFacts(gh, pr, branch) {
  if (pr) {
    const p = gh.json("pr", "view", String(pr), "--json", "state,headRefName,isCrossRepository");
    return { number: pr, state: p.state, branch: p.headRefName ?? branch, fork: Boolean(p.isCrossRepository) };
  }
  const [p] = gh.json("pr", "list", "--head", branch, "--state", "all", "--json", "number,state,headRefName,isCrossRepository", "--limit", "1") ?? [];
  return p ? { number: p.number, state: p.state, branch: p.headRefName ?? branch, fork: Boolean(p.isCrossRepository) } : null;
}

async function close(engine, snap, req, { rateLimited }) {
  const { dir, state, config } = engine;
  const held = await holdAndStop(engine, snap, req);
  // Marked so the board shows "Closing" with no Resume: a resume would replace the pending close request.
  const entry = engine.store.updateRuntime(held.id, (cur) => ({ ...cur, closing: true })) ?? held;
  // A planner, reviewer or verifier run waiting on a signal owns nothing (holdAndStop skips it), so its wait would
  // queue the role again later in this tick from the snapshot that still shows the issue open.
  for (const r of listRuns(stateOf(dir)).filter((x) => x.wait && x.ref?.issue === req.issue)) updateRun(stateOf(dir), r.run, { wait: null }, engine.now());
  if (rateLimited) return false; // the hold is up and stops all work on the issue and PR
  const binding = readBinding(state, req.issue);
  const why = `closed by ${req.by}: ${req.reason}`;
  const gh = await mergerOf(engine);
  const guess = `${config.branchPrefix}${req.issue}`;
  const pr = readPrFacts(gh, entry.pr ?? binding?.pr ?? null, guess);
  const note = `${marker("closed")}\n${why}`;
  // The comment is posted with the close; one that landed before a failed close is not posted again.
  const closeWith = (kind, n, ...extra) => gh.gh(kind, "close", String(n), ...extra, ...(gh.issueItems(n).some((i) => i.body === note) ? [] : ["--comment", note]));
  if (pr?.state === "OPEN") closeWith("pr", pr.number);
  // The branch goes only once GitHub shows the PR closed: deleting it earlier closes the PR without the comment.
  const branch = pr?.branch ?? guess;
  if (pr?.state === "OPEN") {
    const again = readPrFacts(gh, pr.number, branch);
    if (again?.state === "OPEN") throw new Error(`PR #${pr.number} still reads open: its branch is kept`);
  }
  if (!pr?.fork) {
    try {
      gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${branch}`);
    } catch (e) {
      if (!/Reference does not exist|Not Found|HTTP 404|HTTP 422/i.test(firstLine(e))) throw e;
    }
  }
  const spaces = listRuns(stateOf(dir)).filter((x) => x.role === "implementer" && x.ref?.issue === req.issue).map((x) => x.backend?.cwd ?? x.cwd);
  // A live external session (not created by APM) keeps its worktree and branch; the closed-work cleanup removes them
  // once it is archived or gone.
  // The bound session and every session of the issue's runs count (a replacement moves the binding off an external one).
  const externals = [binding?.agent, ...listRuns(stateOf(dir)).filter((x) => x.ref?.issue === req.issue).map((x) => x.backend)].filter((h) => h?.external === true && h.agentId);
  let kept = false;
  for (const h of externals) kept ||= await externalLive(engine.backends?.[h.kind], h);
  if (kept) {
    engineState(engine).events.append({ kind: "work.kept", issue: req.issue, agentIds: externals.map((h) => h.agentId), reason: "a live external session uses the worktree" }, engine.now());
  } else {
    // The worktree goes before the binding that names it: a removal that fails leaves the path for the retry.
    removeWorktree(config.root, [binding?.worktree, ...spaces]);
    try {
      git(config.root, "branch", "-D", branch);
    } catch (e) {
      ignore("the local branch is already gone or checked out elsewhere", e);
    }
  }
  await retireBinding(engine, req.issue, pr?.number ?? entry.pr ?? null, why);
  const issue = gh.json("api", `repos/{owner}/{repo}/issues/${req.issue}`);
  if (issue?.state === "open") closeWith("issue", req.issue, "--reason", "not planned");
  gh.setState(req.issue, STATES, null); // lifecycle: work-close
  if (pr) gh.setState(pr.number, STATES, null); // lifecycle: work-close-pr
  for (const s of readStalls(state).filter((x) => x.issue === req.issue || (pr && x.pr === pr.number))) clearStall(state, s.key, engine.now(), why);
  engine.store.removeRuntime((e) => e.id === entry.id, { by: req.by, reason: "closed" });
  return true;
}

const MANUAL_GONE = /Label does not exist|Not Found|HTTP 404/i;

// `work handback`: a maintainer's own session or manual work goes back to APM (the CLI checked everything first; this is
// the engine's carry-out, each step safe to repeat). Order: re-check the agent (fail closed: a refusal changes nothing and
// drops the request), bind it, re-verify a failed head, move to PendingReview, wake a Working issue with no PR, and
// remove Manual last, so admission refuses the issue until the bind and the state moves are done.
async function handback(engine, snap, req, { rateLimited }) {
  const { state, config } = engine;
  const now = engine.now();
  if (rateLimited || !snap) return false;
  const issue = req.issue;
  const issueObj = snap.issues.find((i) => i.number === issue) ?? null;
  const refuse = (reason) => {
    engineState(engine).events.append({ kind: "work.handback.refused", issue, by: req.by, reason }, now);
    throw Object.assign(new Error(reason), { drop: true });
  };
  if (!issueObj) refuse(`#${issue} is not open`);
  const prObj = snap.prs.find((p) => (req.pr && p.number === req.pr) || issueFromBranch(config.branchPrefix, p.headRefName ?? "") === issue) ?? null;
  const gh = await mergerOf(engine);
  let checked = null;
  if (req.agent) {
    checked = await checkExternal(engine, req.agent, issue);
    if (checked.reason) refuse(checked.reason);
  }
  if (checked) {
    const { view } = checked;
    const bound = readBinding(state, issue);
    if (bound?.agent?.agentId !== view.handle.agentId) {
      bindAgent(state, issue, {
        agent: { kind: engine.backends?.[engine.launcher?.backend]?.kind, agentId: view.handle.agentId, sessionKey: view.sessionKey ?? null, ...(view.handle.workspaceId ? { workspaceId: view.handle.workspaceId } : {}), external: true, launch: null },
        provider: view.provider, model: view.model ?? null, thinking: null, worktree: view.handle.cwd, pr: prObj?.number ?? null,
      }, "external", now);
    }
  }
  const labels = names(issueObj);
  if (prObj) {
    const head = prObj.headRefOid ?? null;
    // A fail only for evidence stays on the head: the verifier looks at it again, and its own report replaces the fail.
    if (head && verdictFor(gh.issueItems(prObj.number), head, config) === "fail") {
      const stale = (readBinding(state, issue)?.inbox ?? []).filter((e) => e.source === "verifier" && e.kind === "revise" && e.head === head).map((e) => e.key);
      dropStale(state, issue, stale, now);
      enqueueJobs(state, [{ role: "verifier", issue, pr: prObj.number, cause: `handback:${issue}@${head}` }], now);
    }
    if (!prObj.isDraft && !(labels.includes("PendingReview") && names(prObj).includes("PendingReview"))) {
      gh.setState(issue, STATES, "PendingReview"); // lifecycle: work-handback
      gh.setState(prObj.number, STATES, "PendingReview"); // lifecycle: work-handback-pr
    }
  }
  // Work the PR hand-over does not move on (no PR, or a draft) gets a turn for the agent; with no agent the event waits for the card.
  if (labels.includes("Working") && (!prObj || prObj.isDraft)) {
    postEvent(state, issue, { key: `${HANDBACK_EVENT}${issue}`, kind: prObj ? "revise" : "implement", source: "maintainer", pr: prObj?.number ?? null, text: `${req.by} handed #${issue} back: continue from the issue's current GitHub state.` }, now);
  }
  for (const [n, item] of [[issue, issueObj], [prObj?.number, prObj]]) {
    if (!n || !hasManualLabel(item)) continue;
    try {
      gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${n}/labels/Manual`);
    } catch (e) {
      if (!MANUAL_GONE.test(firstLine(e))) throw e;
    }
    // The tick's snapshot shows it too: the steps below it (the queued verifier job, the turns) must not meet a stale Manual.
    item.labels = item.labels.filter((l) => (typeof l === "string" ? l : l?.name) !== "Manual");
  }
  if (!gh.issueItems(issue).some((c) => (c.body || "").includes(`handback:${req.at}`))) {
    gh.comment(issue, `${marker("handback")}\nhanded back to APM by ${req.by}${req.agent ? `; agent ${req.agent} is the implementer` : "; no agent named, a card will ask who takes the work"} (handback:${req.at})`);
  }
  return true;
}

// Carries out the pending requests. Returns [{ issue, action, done, error? }].
export async function workStep(engine, snap, { rateLimited = false } = {}) {
  if (engine.dryRun) return [];
  const out = [];
  try {
    handBlockedStep(engine, snap); // a person's Blocked on live work becomes a pause request, carried out below
  } catch (e) {
    out.push({ action: "hand-blocked", done: false, error: String(e?.message || e).split("\n")[0] }); // never stops the requests
  }
  for (const req of readWorks(engineState(engine))) {
    try {
      const act = { pause, resume, close, handback }[req.action];
      const done = await act(engine, snap, req, { rateLimited });
      if (done) {
        edit(engineState(engine), (all) => all.filter((x) => x.issue !== req.issue || x.at !== req.at));
        engineState(engine).events.append({ kind: `work.${req.action}`, issue: req.issue, by: req.by }, engine.now());
      }
      out.push({ issue: req.issue, action: req.action, done });
    } catch (e) {
      const error = String(e?.message || e).split("\n")[0];
      if (e?.drop) {
        // A refused request changes nothing and is not tried again (the refusal is in the event log).
        edit(engineState(engine), (all) => all.filter((x) => x.issue !== req.issue || x.at !== req.at));
        out.push({ issue: req.issue, action: req.action, done: true, refused: error });
        continue;
      }
      edit(engineState(engine), (all) => all.map((x) => (x.issue === req.issue && x.at === req.at ? { ...x, error } : x)));
      out.push({ issue: req.issue, action: req.action, done: false, error });
    }
  }
  return out;
}
