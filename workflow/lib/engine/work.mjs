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
// PendingReview (when that was its state) or PendingPick, and the hold goes last. A verifier, reviewer or planner that
// was stopped starts again from its own step once the hold is gone. Every step is safe to repeat: a request that fails
// stays pending with its error and is tried again next tick.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { issueFromBranch, marker, STATES } from "../protocol.mjs";
import { handBlockedStep } from "./blocked.mjs";
import { cancelRun, stoppedSnapshot } from "./control.mjs";
import { approveReplacement, editBinding, postEvent, readBinding, requeueTurn } from "./implementers.mjs";
import { mergerOf, retireBinding } from "./merge.mjs";
import { rewindQueuedReviewer, rewindReviewer } from "./reviews.mjs";
import { listRuns, ownsTarget } from "./runs.mjs";
import { clearStall, readStalls } from "./stalls.mjs";
import { engineState, stateOf } from "./state/index.mjs";

import { editQueue } from "./tick.mjs";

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

// Why an issue (or its PR) may not be claimed: a runtime hold on either, or null.
export function heldReason(store, gh, config, issue) {
  const pr = gh.openPrs().find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === issue)?.number ?? null;
  const e = store.runtime({ kind: "hold" }).find((h) => h.issue === issue || (pr != null && h.pr === pr));
  return e ? `${e.paused ? "paused" : "held"}${e.reason ? `: ${e.reason}` : ""}` : null;
}

// Records a request { action: "pause" | "resume", issue, by, reason } to carry out. One per issue: the latest wins. `dir` is
// the state directory (the event log still takes one).
export function requestWork(dir, req, now = Date.now()) {
  edit(dir, (all) => [...all.filter((x) => x.issue !== req.issue), { ...req, at: new Date(now).toISOString(), error: null }]);
  stateOf(dir).events.append({ kind: `work.${req.action}.request`, issue: req.issue, by: req.by, ...(req.reason ? { reason: req.reason } : {}) }, now);
}

// `apm-flow work pause|resume <issue>`: records the request (the engine carries it out) and returns { out }.
export function workCommand(store, dir, { sub, issue, by, reason = null }) {
  const n = Number(String(issue ?? "").replace(/^#/, ""));
  if (!["pause", "resume", "close"].includes(sub) || !Number.isInteger(n) || n < 1 || (sub === "close" && !reason)) throw Object.assign(new Error("work pause <issue> [--reason <text>] | work resume <issue> | work close <issue> --reason <text>"), { usage: true });
  if (sub === "close") {
    requestWork(dir, { action: "close", issue: n, by, reason });
    return { out: `#${n}: close recorded; the engine closes its PR, branch, worktree and issue at its next tick` };
  }
  const paused = Boolean(pausedEntry(store, n) ?? readBinding(stateOf(dir), n)?.paused);
  if (sub === "pause") {
    if (paused) return { out: `#${n} is already paused` };
    requestWork(dir, { action: "pause", issue: n, by, reason: reason || `paused by ${by}` });
    return { out: `#${n}: pause recorded; the engine stops its runs at its next tick` };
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
  if (!entry) {
    const pr = prOf(engine, snap, req.issue) ?? binding?.pr ?? null;
    // The state to return to: only PendingReview is restored (a PR waiting for the maintainer's approval).
    const state = names(issueObj).includes("PendingReview") ? "PendingReview" : undefined;
    // Added beside any plain hold the maintainer set: resume removes only the pause.
    entry = store.addRuntime({ kind: "hold", issue: req.issue, ...(pr ? { pr } : {}), paused: true, reason: req.reason, by: req.by, ...(state ? { state } : {}), stopped: [] });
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
    gh.comment(req.issue, `${marker("paused")}\npaused by ${req.by}: ${req.reason}`);
  }
  return true;
}

async function resume(engine, snap, req, { rateLimited }) {
  const { state, store } = engine;
  const now = engine.now();
  const binding = readBinding(state, req.issue);
  // The hold entry may be gone (removed with `runtime rm`) while the binding is still paused: resume clears that too.
  const entry = pausedEntry(store, req.issue) ?? (binding?.paused ? { stopped: [] } : null);
  if (!entry) return true; // not paused (any more): nothing to do
  if (rateLimited) return false;
  const stoppedTurn = (entry.stopped ?? []).some((s) => s.role === "implementer" && s.issue === req.issue);
  if (binding?.paused) editBinding(state, req.issue, (b, cur) => { if (!cur) return null; delete b.paused; return b; }, now);
  const issueObj = snap?.issues.find((i) => i.number === req.issue) ?? null;
  const pr = entry.pr ?? prOf(engine, snap, req.issue);
  if (binding) {
    // The stopped turn's session was archived: the next turn goes to a replacement on the same model with its conversation.
    if (stoppedTurn) approveReplacement(state, req.issue, req.by, now);
    // Nothing was waiting for the implementer (a standby session, a turn that left no event): say that the work resumes.
    else if (!entry.state && !readBinding(state, req.issue)?.inbox.length) {
      postEvent(state, req.issue, {
        key: `resume:${req.issue}@${new Date(now).toISOString()}`, kind: pr ? "revise" : "implement", source: "maintainer", pr,
        text: `${req.by} resumed #${req.issue} after a pause: continue from the issue's and PR's current GitHub state.`,
      }, now);
    }
  }
  if (issueObj || !snap) {
    const gh = await mergerOf(engine);
    gh.setState(req.issue, STATES, entry.state === "PendingReview" ? "PendingReview" : "PendingPick"); // lifecycle: work-resume
    gh.comment(req.issue, `${marker("resumed")}\nresumed by ${req.by}; the work continues in the same workspace and branch.`);
  }
  if (entry.id) store.removeRuntime((e) => e.id === entry.id, { by: req.by, reason: "resumed" });
  return true;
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
  // The worktree goes before the binding that names it: a removal that fails leaves the path for the retry.
  removeWorktree(config.root, [binding?.worktree, ...spaces]);
  try {
    git(config.root, "branch", "-D", branch);
  } catch (e) {
    ignore("the local branch is already gone or checked out elsewhere", e);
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
      const act = { pause, resume, close }[req.action];
      const done = await act(engine, snap, req, { rateLimited });
      if (done) {
        edit(engineState(engine), (all) => all.filter((x) => x.issue !== req.issue || x.at !== req.at));
        engineState(engine).events.append({ kind: `work.${req.action}`, issue: req.issue, by: req.by }, engine.now());
      }
      out.push({ issue: req.issue, action: req.action, done });
    } catch (e) {
      const error = String(e?.message || e).split("\n")[0];
      edit(engineState(engine), (all) => all.map((x) => (x.issue === req.issue && x.at === req.at ? { ...x, error } : x)));
      out.push({ issue: req.issue, action: req.action, done: false, error });
    }
  }
  return out;
}
