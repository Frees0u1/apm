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
import path from "node:path";
import { issueFromBranch, marker, STATES } from "../protocol.mjs";
import { cancelRun, stoppedSnapshot } from "./control.mjs";
import { approveReplacement, editBinding, postEvent, readBinding, requeueTurn } from "./implementers.mjs";
import { mergerOf } from "./merge.mjs";
import { rewindQueuedReviewer, rewindReviewer } from "./reviews.mjs";
import { listRuns, ownsTarget } from "./runs.mjs";
import { appendEvent, locked, readJson, writeJson } from "./store.mjs";
import { editQueue } from "./tick.mjs";

export const WORKS = "works.json";
const MUTEX = "works.lock";
const fileOf = (dir) => path.join(dir, WORKS);

export const readWorks = (dir) => readJson(fileOf(dir), { v: 1, works: [] }).works ?? [];
const edit = (dir, fn) => locked(dir, MUTEX, () => {
  const works = fn(readWorks(dir));
  writeJson(fileOf(dir), { v: 1, works });
  return works;
});

// The paused hold entry of an issue, or null.
export const pausedEntry = (store, issue) => store?.runtime({ kind: "hold" }).find((e) => e.paused && e.issue === issue) ?? null;

// Records a request { action: "pause" | "resume", issue, by, reason } to carry out. One per issue: the latest wins.
export function requestWork(dir, req, now = Date.now()) {
  edit(dir, (all) => [...all.filter((x) => x.issue !== req.issue), { ...req, at: new Date(now).toISOString(), error: null }]);
  appendEvent(dir, { kind: `work.${req.action}.request`, issue: req.issue, by: req.by, ...(req.reason ? { reason: req.reason } : {}) }, now);
}

// `apm-flow work pause|resume <issue>`: records the request (the engine carries it out) and returns { out }.
export function workCommand(store, dir, { sub, issue, by, reason = null }) {
  const n = Number(String(issue ?? "").replace(/^#/, ""));
  if (!["pause", "resume"].includes(sub) || !Number.isInteger(n) || n < 1) throw Object.assign(new Error("work pause <issue> [--reason <text>] | work resume <issue>"), { usage: true });
  const paused = Boolean(pausedEntry(store, n) ?? readBinding(dir, n)?.paused);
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

async function pause(engine, snap, req, { rateLimited }) {
  const { dir, store } = engine;
  if (!store) throw new Error("no runtime store to hold the work with");
  const now = engine.now();
  const issueObj = snap?.issues.find((i) => i.number === req.issue) ?? null;
  const binding = readBinding(dir, req.issue);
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
  for (const j of dropped.filter((x) => x.role === "reviewer" && x.pr)) rewindQueuedReviewer(dir, j.pr, j.cause);
  const runs = listRuns(dir).filter((x) => ownsTarget(x) && mine({ issue: x.ref?.issue, pr: x.ref?.pr }));
  // Marked before the stopped turn is requeued (an issue whose implementer has no binding yet gets one here), so that
  // requeue counts no recovery and the binding takes no slot.
  if (binding || runs.some((x) => x.role === "implementer")) editBinding(dir, req.issue, (b) => Object.assign(b, { paused: { by: req.by, at: entry.at, reason: req.reason } }), now);
  for (const r of runs) {
    await cancelRun(engine, r.run, { by: req.by, backend: engine.backends?.[r.backend?.kind] ?? null, note: `paused by ${req.by}` });
    const snapshot = stoppedSnapshot(r);
    store.updateRuntime(entry.id, (cur) => ({ ...cur, stopped: [...(cur.stopped ?? []).filter((s) => s.run !== snapshot.run), snapshot] }));
    // An implementer's stopped turn: its events go back to the inbox, so resume sends them again.
    if (r.role === "implementer" && r.ref?.issue === req.issue) requeueTurn(dir, r, `paused by ${req.by}`, now);
    else if (r.role === "reviewer" && r.ref?.pr) rewindReviewer(dir, r.ref.pr, r);
  }
  if (rateLimited) return false; // the hold is up; Blocked and the comment follow once GitHub answers
  if (issueObj || !snap) {
    const gh = await mergerOf(engine);
    gh.setState(req.issue, STATES, "Blocked");
    gh.comment(req.issue, `${marker("paused")}\npaused by ${req.by}: ${req.reason}`);
  }
  return true;
}

async function resume(engine, snap, req, { rateLimited }) {
  const { dir, store } = engine;
  const now = engine.now();
  const binding = readBinding(dir, req.issue);
  // The hold entry may be gone (removed with `runtime rm`) while the binding is still paused: resume clears that too.
  const entry = pausedEntry(store, req.issue) ?? (binding?.paused ? { stopped: [] } : null);
  if (!entry) return true; // not paused (any more): nothing to do
  if (rateLimited) return false;
  const stoppedTurn = (entry.stopped ?? []).some((s) => s.role === "implementer" && s.issue === req.issue);
  if (binding?.paused) editBinding(dir, req.issue, (b, cur) => { if (!cur) return null; delete b.paused; return b; }, now);
  const issueObj = snap?.issues.find((i) => i.number === req.issue) ?? null;
  const pr = entry.pr ?? prOf(engine, snap, req.issue);
  if (binding) {
    // The stopped turn's session was archived: the next turn goes to a replacement on the same model with its conversation.
    if (stoppedTurn) approveReplacement(dir, req.issue, req.by, now);
    // Nothing was waiting for the implementer (a standby session, a turn that left no event): say that the work resumes.
    else if (!entry.state && !readBinding(dir, req.issue)?.inbox.length) {
      postEvent(dir, req.issue, {
        key: `resume:${req.issue}@${new Date(now).toISOString()}`, kind: pr ? "revise" : "implement", source: "maintainer", pr,
        text: `${req.by} resumed #${req.issue} after a pause: continue from the issue's and PR's current GitHub state.`,
      }, now);
    }
  }
  if (issueObj || !snap) {
    const gh = await mergerOf(engine);
    gh.setState(req.issue, STATES, entry.state === "PendingReview" ? "PendingReview" : "PendingPick");
    gh.comment(req.issue, `${marker("resumed")}\nresumed by ${req.by}; the work continues in the same workspace and branch.`);
  }
  if (entry.id) store.removeRuntime((e) => e.id === entry.id, { by: req.by, reason: "resumed" });
  return true;
}

// Carries out the pending requests. Returns [{ issue, action, done, error? }].
export async function workStep(engine, snap, { rateLimited = false } = {}) {
  if (engine.dryRun) return [];
  const out = [];
  for (const req of readWorks(engine.dir)) {
    try {
      const done = req.action === "pause" ? await pause(engine, snap, req, { rateLimited }) : await resume(engine, snap, req, { rateLimited });
      if (done) {
        edit(engine.dir, (all) => all.filter((x) => x.issue !== req.issue || x.at !== req.at));
        appendEvent(engine.dir, { kind: `work.${req.action}`, issue: req.issue, by: req.by }, engine.now());
      }
      out.push({ issue: req.issue, action: req.action, done });
    } catch (e) {
      const error = String(e?.message || e).split("\n")[0];
      edit(engine.dir, (all) => all.map((x) => (x.issue === req.issue && x.at === req.at ? { ...x, error } : x)));
      out.push({ issue: req.issue, action: req.action, done: false, error });
    }
  }
  return out;
}
