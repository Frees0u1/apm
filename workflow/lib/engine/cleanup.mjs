// The cleanup of a finished issue, a required step of finishing it. It runs in the merge pass, right after the engine
// merged the issue's last PR (`cleanIssue` from merge.mjs), and as a sweep for an issue closed without a merge
// (`cleanClosedIssues`, after the grace). It finds the issue's agents, workspaces and projects by Paseo label and path as
// well as by the run records, archives the agents and workspaces, removes its worktree folder and its runs' detached
// checkouts, deletes its local branches and then its Paseo projects, but only when nothing would be lost. Archiving a workspace in Paseo does not
// delete the git worktree, and planner, verifier and reviewer runs are archived when they report, so nothing else
// collects them. What it cannot remove (local changes, unpushed commits, a failed archive) is a leftover: it is recorded
// in `cleanup.json` and queued once as a board signal, and the issue is not done until it is resolved.
// State lives in `cleanup.json` in the engine dir: { cleaned, goneAt, archived, kept } keyed by issue number.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { firstLine, sameName, shortSha } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { isInside, realPath as real } from "../paths.mjs";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { runtimeGates } from "./admit.mjs";
import { checkoutDir, checkoutsDir, checkoutState } from "./checkouts.mjs";
import { archiveAgents } from "./merge.mjs";
import { listRuns, ownsTarget, TERMINAL_STATES } from "./runs.mjs";
import { listBindings } from "./implementers.mjs";
import { defaultGit } from "./worktrees.mjs";
import { enqueue } from "./signals.mjs";

import { engineState, stateOf } from "./state/index.mjs";

const MAX_READS = 10;
const LEGACY_BRANCH = /^agent-issue-(\d+)$/;

// GitHub's answer about issue `n`: { state: "open"|"closed", labels } or null (no number, no gh client, a read that
// failed, or an answer about another repository: a transferred issue redirects to its new one).
export async function readIssue(engine, n) {
  if (!n || typeof engine.gh?.json !== "function") return null;
  try {
    const got = await engine.gh.json("api", `repos/{owner}/{repo}/issues/${n}`);
    if (!engine.repo || got?.number !== n || String(got.repository_url ?? "").toLowerCase().split("/repos/").at(-1) !== engine.repo.toLowerCase()) return null;
    if (got.state !== "open" && got.state !== "closed") return null;
    return { state: got.state, stateReason: got.state_reason ?? null, isPr: Boolean(got.pull_request), labels: labelNames(got) };
  } catch {
    return null;
  }
}

// PR `n`'s state from GitHub: { open, merged, head } or null (no number, no gh client, a failed read, or another repo/PR).
export async function readPr(engine, n) {
  if (!n || typeof engine.gh?.json !== "function") return null;
  try {
    const got = await engine.gh.json("api", `repos/{owner}/{repo}/pulls/${n}`);
    if (got?.number !== n) return null;
    const repo = got.base?.repo?.full_name ?? (got.url ? String(got.url).split("/repos/").at(-1)?.split("/pulls/")[0] : null);
    if (repo && engine.repo && !sameName(repo, engine.repo)) return null;
    if (got.state !== "open" && got.state !== "closed") return null;
    return { open: got.state === "open", merged: Boolean(got.merged_at), head: got.head?.sha ?? null };
  } catch {
    return null;
  }
}

// The issue worktrees of the repository (never the primary checkout): [{ path, branch, issue, prunable }], found by the
// branch name `<branchPrefix><n>` or the legacy `agent-issue-<n>`. `prunable`: git lists it as such, or its folder is gone.
export function issueWorktrees(git, root, prefix) {
  let text = "";
  try {
    text = git(root, "worktree", "list", "--porcelain");
  } catch (e) {
    ignore("no worktree list: nothing to clean", e);
    return [];
  }
  const out = [];
  for (const block of text.split(/\n\s*\n/)) {
    const wt = /^worktree (.+)$/m.exec(block)?.[1];
    const prunable = /^prunable/m.test(block) || (wt ? !fs.existsSync(wt) : false);
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (!wt || !branch || path.resolve(wt) === path.resolve(root)) continue;
    const issue = (prefix ? issueFromBranch(prefix, branch) : null) ?? (LEGACY_BRANCH.test(branch) ? Number(LEGACY_BRANCH.exec(branch)[1]) : null);
    if (issue) out.push({ path: wt, branch, issue, prunable });
  }
  return out;
}

// The issue numbers of the local branches `<branchPrefix><n>` and `agent-issue-<n>`: a branch outlives its worktree.
export function localBranchIssues(git, root, prefix) {
  try {
    return git(root, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").map((b) => b.trim())
      .map((b) => (prefix ? issueFromBranch(prefix, b) : null) ?? (LEGACY_BRANCH.test(b) ? Number(LEGACY_BRANCH.exec(b)[1]) : null)).filter(Boolean);
  } catch (e) {
    ignore("no branch list: nothing to clean", e);
    return [];
  }
}

function hasCommit(git, cwd, sha) {
  try {
    git(cwd, "cat-file", "-e", `${sha}^{commit}`);
    return true;
  } catch (e) {
    ignore("this commit is not in the local repository", e);
    return false;
  }
}

export const FETCH_TIMEOUT_MS = 30_000;
export const FETCH_RETRY_MS = 600_000;
const failedFetches = new Map();

// Fetches a merged PR head from origin. The limit is hard and holds for any transport (ssh too): a stalled transfer must
// not hold the tick, and no prompt may wait for a password. A failed head is not asked again for FETCH_RETRY_MS, so one
// leftover costs one fetch each ten minutes, not one per item and tick. `exec` and `now` are for tests.
export function fetchMergedHead(cwd, head, exec = execFileSync, now = Date.now()) {
  const failed = failedFetches.get(head);
  if (failed && now - failed.at < FETCH_RETRY_MS) throw new Error(failed.message);
  try {
    exec("git", ["-C", cwd, "-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=30", "fetch", "--quiet", "--no-tags", "origin", head], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: FETCH_TIMEOUT_MS,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    failedFetches.delete(head);
  } catch (e) {
    failedFetches.set(head, { at: now, message: firstLine(e) });
    throw e;
  }
}

// Whether removing what is at `cwd` loses nothing: (a worktree only: `worktree`) no change in tracked or
// untracked-not-ignored files, and `rev` on a remote ref or inside the head of a merged PR (a squash merge deletes the
// branch). `mergedHeads()` is read lazily. Returns { ok, reason }.
export function safeToRemove(git, cwd, mergedHeads = () => [], { rev = "HEAD", worktree = true, allowUnpushed = false, fetch = fetchMergedHead } = {}) {
  try {
    if (worktree && git(cwd, "status", "--porcelain").trim()) return { ok: false, reason: "it has uncommitted changes" };
    if (allowUnpushed || !git(cwd, "rev-list", rev, "--not", "--remotes").trim()) return { ok: true, reason: null };
    let unreadable = null;
    for (const head of mergedHeads()) {
      if (!hasCommit(git, cwd, head)) {
        // A merged PR head that nobody fetched: get it first, or a missing object would look like "not an ancestor".
        try {
          fetch(cwd, head);
        } catch (e) {
          unreadable ??= `the head ${shortSha(head)} of its merged PR could not be read (${firstLine(e)})`;
          continue;
        }
      }
      try {
        git(cwd, "merge-base", "--is-ancestor", rev, head);
        return { ok: true, reason: null };
      } catch (e) {
        ignore("rev is not inside this merged head", e);
      }
    }
    return { ok: false, reason: unreadable ?? "it has commits on no remote branch and in no merged PR" };
  } catch (e) {
    return { ok: false, reason: `its state could not be read (${firstLine(e)})` };
  }
}

// The real paths of every worktree git lists (detached ones too) except the primary checkout at `root`, or null when git
// cannot say.
function worktreePaths(git, root) {
  try {
    const primary = real(root);
    return [...new Set(git(root, "worktree", "list", "--porcelain").split("\n").map((l) => /^worktree (.+)$/.exec(l)?.[1]).filter(Boolean).map(real))].filter((p) => p !== primary);
  } catch (e) {
    ignore("no worktree list: no project is deleted", e);
    return null;
  }
}

// The paths that belong to issue N: its worktrees, the working directory of each agent found by label or record, and the
// detached checkout of each of its runs. Never the repository root or a folder that holds it.
function issueRoots(engine, { mine, runsOf, found }) {
  const root = real(engine.config.root);
  const all = [...mine.map((t) => t.path), ...found.cwds, ...runsOf.map((r) => r.backend?.cwd), ...[...found.runs, ...runsOf.map((r) => r.run)].map((run) => checkoutDir(engine.dir, run))];
  return [...new Set(all.filter((p) => typeof p === "string" && path.isAbsolute(p)).map(real).filter((p) => !isInside(root, p)))];
}

// The root of `roots` that holds the project at `p`, or null: never the repository root, a folder that holds it, or
// anything outside the roots.
function projectRoot(p, roots, repoRoot) {
  if (typeof p !== "string" || !path.isAbsolute(p)) return null;
  const at = real(p);
  if (isInside(real(repoRoot), at)) return null;
  return roots.find((r) => isInside(at, r)) ?? null;
}

// Archives every workspace (of any backend that lists them) whose directory is inside `roots`, except one a run that
// owns work still holds. Returns the archived ids; a list that fails throws. `budget` ({ left, archived, deferred },
// shared by one sweep) caps the archive calls: a workspace past the cap is counted in `deferred` and left for the next
// tick. `memo` ({ archived, failed }, kept in the cleanup state while the issue waits) holds what earlier ticks did:
// an id that failed is not tried again (it uses no slot and does not hold the issue back), and the ids archived so far
// are part of the result.
async function archiveWorkspacesIn(engine, roots, kept = [], budget = null, memo = { archived: [], failed: [] }) {
  const held = new Set([...listRuns(engineState(engine)).filter(ownsTarget).map((r) => r.backend?.workspaceId).filter(Boolean), ...kept.map((k) => k.workspaceId).filter(Boolean)]);
  // A live external session may have no workspace id on its handle: its folder protects the workspace on it.
  const keptCwds = kept.map((k) => k.cwd).filter((c) => typeof c === "string" && path.isAbsolute(c)).map(real);
  const out = [...memo.archived];
  for (const backend of Object.values(engine.backends ?? {})) {
    if (typeof backend?.listWorkspaces !== "function" || typeof backend.archiveWorkspace !== "function") continue;
    for (const w of await backend.listWorkspaces()) {
      if (memo.failed.includes(w.id)) continue;
      if (!w.directory || held.has(w.id) || (path.isAbsolute(w.directory) && keptCwds.some((c) => isInside(real(w.directory), c) || isInside(c, real(w.directory)))) ||!path.isAbsolute(w.directory) || !roots.some((r) => isInside(real(w.directory), r))) continue;
      if (budget) {
        if (budget.left <= 0) {
          budget.deferred += 1;
          continue;
        }
        budget.left -= 1; // a failed call still loaded the daemon: it uses its slot
      }
      try {
        await backend.archiveWorkspace(w.id);
        out.push(w.id);
        memo.archived.push(w.id);
        if (budget) budget.archived += 1;
      } catch (e) {
        ignore("a workspace that cannot be archived only stays listed", e);
        memo.failed.push(w.id);
      }
    }
  }
  return out;
}

const readState = (where) => ({ cleaned: {}, goneAt: {}, archived: {}, kept: {}, partial: {}, branchTips: {}, ...stateOf(where).doc("cleanup").get({}) });

// Cleans issue `n`: archives its agents and workspaces, removes its worktrees, deletes its local branches. `closed`:
// the caller knows it is closed (the merge pass); otherwise a fresh read of GitHub must say closed and not Manual before
// a worktree or branch goes. `heads`: merged PR heads already known (the merge pass). `binding`: the implementer
// binding the caller just retired. `state`: the cleanup.json record, changed in place (the caller saves it).
// Returns { done: the issue.cleaned record } or { done: null, left: [what remains] }; `left` is empty while the
// cleanup only waits for GitHub's answer (the next tick asks again).
export async function cleanIssue(engine, n, { state, trees = null, closed = false, heads = [], binding = false, confirm = null, budget = null } = {}) {
  const { config, dir } = engine;
  const now = engine.now();
  const git = engine.git ?? defaultGit;
  const prefix = config?.branchPrefix || "";
  const key = String(n);
  const mine = (trees ?? issueWorktrees(git, config.root, prefix)).filter((t) => t.issue === n);
  const left = [];
  let waiting = false;
  let external = false; // a live external session of the issue holds its worktree

  // 1. The agents not archived yet (found by label and by the run records), every workspace recorded on any of the
  // issue's runs, and every Paseo workspace inside the issue's paths.
  if (!state.archived[key]) {
    const found = {};
    // A live external session is remembered here: its runs are pruned after keepDays, the session may outlive them.
    const agents = await archiveAgents(engine, { issue: n, found, externals: state.externals?.[key] ?? [] });
    if (found.kept.length) (state.externals ??= {})[key] = found.kept;
    else if (state.externals) delete state.externals[key];
    const runsOf = listRuns(stateOf(dir)).filter((r) => r.ref?.issue === n);
    for (const r of runsOf.filter((x) => !x.archived && !ownsTarget(x) && x.backend?.agentId && !found.kept.some((k) => k.agentId === x.backend.agentId))) left.push({ what: `agent ${r.backend.agentId} (run ${r.run})`, why: "it could not be archived" });
    for (const id of found.failed.filter((id) => !runsOf.some((r) => r.backend?.agentId === id))) left.push({ what: `agent ${id}`, why: "it could not be archived" });
    for (const k of found.kept) left.push({ what: `agent ${k.agentId}`, why: "a live external session uses its workspace and worktree; they are cleaned once it is archived" });
    external = found.kept.length > 0;
    const roots = issueRoots(engine, { mine, runsOf, found });
    let spaces = [];
    const deferredBefore = budget?.deferred ?? 0;
    const memo = { archived: [...(state.partial[key]?.archived ?? [])], failed: [...(state.partial[key]?.failed ?? [])] };
    try {
      spaces = await archiveWorkspacesIn(engine, roots, found.kept, budget, memo);
      // A workspace put off by the per-tick cap keeps the issue unarchived: the next tick archives the rest.
      // Nothing else of the issue goes either: its worktree and checkouts are the paths that find the put-off workspaces.
      if ((budget?.deferred ?? 0) > deferredBefore) {
        state.partial[key] = memo;
        return { done: null, left };
      }
    } catch (e) {
      ignore("a workspace list that failed is tried again by the next cleanup", e);
      waiting = true;
    }
    if (found.listFailed) waiting = true;
    if (!left.length && !waiting) delete state.partial[key];
    if (!left.length && !waiting) state.archived[key] = { agents, workspaces: [...new Set([...runsOf.map((r) => r.backend?.workspaceId).filter(Boolean), ...spaces])], roots, projects: [] };
  }

  // GitHub's word that the issue is closed and not Manual, read at most once per call; a known close needs none.
  let said;
  const closedStatus = async () => {
    if (closed) return { ok: true, notPlanned: false, unknown: false };
    if (said === undefined) said = await (confirm ? confirm() : readIssue(engine, n));
    const ok = said?.state === "closed" && !said.isPr && !hasManualLabel({ labels: said.labels });
    return { ok, notPlanned: ok && said.stateReason === "not_planned", unknown: !said };
  };
  const merged = new Map();
  const mergedHeads = (branch) => () => {
    if (!merged.has(branch)) {
      let got = [];
      try {
        got = (engine.gh.json("pr", "list", "--state", "merged", "--head", branch, "--json", "headRefOid") || []).map((p) => p.headRefOid).filter(Boolean);
      } catch (e) {
        ignore("no merged PR heads: only a remote ref makes it safe", e);
      }
      merged.set(branch, [...heads, ...got]);
    }
    return merged.get(branch);
  };
  const keep = (what, why) => left.push({ what, why });

  // 2. The worktrees.
  const removedTrees = [];
  for (const t of mine) {
    // A folder deleted by hand has nothing to lose: only git's record of it is pruned.
    if (t.prunable) {
      try {
        git(config.root, "worktree", "prune");
        removedTrees.push(t.path);
      } catch (e) {
        ignore("a record that cannot be pruned stays listed; the next tick tries again", e);
        waiting = true;
      }
      continue;
    }
    if (external) {
      keep(`worktree ${t.path}`, "a live external session uses it");
      continue;
    }
    const local = safeToRemove(git, t.path, () => [], { allowUnpushed: true });
    if (!local.ok) {
      keep(`worktree ${t.path}`, local.reason);
      continue;
    }
    // A worktree goes only after a fresh answer that the issue is closed (and not Manual): it may have been reopened or
    // taken over by the maintainer since it was kept. Without one the next tick asks again.
    const status = await closedStatus();
    if (!status.ok) {
      waiting = true;
      continue;
    }
    const verdict = safeToRemove(git, t.path, mergedHeads(t.branch), { worktree: false, allowUnpushed: status.notPlanned });
    if (!verdict.ok) {
      keep(`worktree ${t.path}`, verdict.reason);
      continue;
    }
    try {
      git(config.root, "worktree", "remove", t.path);
      git(config.root, "worktree", "prune");
      removedTrees.push(t.path);
    } catch (e) {
      keep(`worktree ${t.path}`, `git could not remove it (${firstLine(e)})`);
    }
  }

  // 2b. The detached checkouts of the issue's planner, reviewer and verifier runs. A run that still works, or whose
  // report is not recorded yet, keeps its checkout (its outbox is read there): the cleanup waits for it. A finished one
  // goes when it holds nothing of its own: no changes, and HEAD on the commit it was made at (a PR head of a PR closed
  // without a merge is on no remote branch) or on a remote branch or in a merged head. Never forced.
  const removedCheckouts = [];
  for (const r of listRuns(stateOf(dir)).filter((x) => x.ref?.issue === n)) {
    const target = checkoutDir(dir, r.run);
    if (!fs.existsSync(target)) continue;
    if (!TERMINAL_STATES.includes(r.state)) {
      waiting = true;
      continue;
    }
    const listedByGit = () => {
      try {
        // Git lists real paths (a symlinked temp dir differs from the engine dir's spelling), so compare real paths.
        const real = fs.realpathSync(target);
        return git(config.root, "worktree", "list", "--porcelain").split("\n").some((l) => l.startsWith("worktree ") && fs.existsSync(l.slice(9)) && fs.realpathSync(l.slice(9)) === real);
      } catch (e) {
        ignore("a worktree list that cannot be read counts as listed: the folder stays", e);
        return true;
      }
    };
    const what = `checkout ${target} (run ${r.run})`;
    let verdict;
    try {
      const s = checkoutState(target);
      verdict = s.dirty ? { ok: false, reason: "it has uncommitted changes" } : !s.moved ? { ok: true } : safeToRemove(git, target, mergedHeads(`${prefix}${n}`));
    } catch (e) {
      verdict = listedByGit() ? { ok: false, reason: `its state could not be read (${firstLine(e)})` } : { ok: true };
    }
    if (!verdict.ok) {
      keep(what, verdict.reason);
      continue;
    }
    if (!(await closedStatus()).ok) {
      waiting = true;
      continue;
    }
    try {
      if (listedByGit()) git(config.root, "worktree", "remove", target);
      else fs.rmSync(target, { recursive: true, force: true });
      git(config.root, "worktree", "prune");
      removedCheckouts.push(r.run);
    } catch (e) {
      keep(what, `git could not remove it (${firstLine(e)})`);
    }
  }

  // 3. The local branches, once no worktree holds them: `<branchPrefix><n>` and the dashed v2 name.
  const branchTips = state.branchTips?.[key] ?? {};
  if (!waiting && !left.some((l) => l.what.startsWith("worktree"))) {
    for (const branch of [...new Set([`${prefix}${n}`, `agent-issue-${n}`])]) {
      let sha;
      try {
        sha = git(config.root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).trim();
      } catch {
        continue; // no such branch
      }
      const status = await closedStatus();
      if (!status.ok) {
        waiting = true;
        continue;
      }
      const verdict = safeToRemove(git, config.root, mergedHeads(branch), { rev: sha, worktree: false, allowUnpushed: status.notPlanned });
      if (!verdict.ok) {
        keep(`branch ${branch}`, verdict.reason);
        continue;
      }
      const cleanup = engineState(engine).doc("cleanup");
      (state.branchTips ??= {})[key] = branchTips;
      branchTips[branch] = sha;
      cleanup.set(state);
      try {
        const ref = `refs/heads/${branch}`;
        const worktrees = git(config.root, "worktree", "list", "--porcelain");
        if (worktrees.split("\n").includes(`branch ${ref}`)) throw new Error("branch is checked out");
        // Git checks the saved tip under the ref lock.
        git(config.root, "update-ref", "--no-deref", "-d", ref, sha);
      } catch (e) {
        delete branchTips[branch];
        cleanup.set(state);
        keep(`branch ${branch}`, `git could not delete it (${firstLine(e)})`);
      }
    }
  }

  // 4. The Paseo projects inside the issue's paths, once git removed the worktree at their path (or it was gone).
  const rec = state.archived[key];
  if (rec) {
    const roots = [...new Set([...mine.map((t) => real(t.path)), ...(rec.roots ?? [])])];
    const registered = worktreePaths(git, config.root);
    const checkouts = real(checkoutsDir(dir));
    for (const backend of Object.values(engine.backends ?? {})) {
      if (typeof backend?.listProjects !== "function" || typeof backend.deleteProject !== "function") continue;
      let projects;
      try {
        projects = await backend.listProjects();
      } catch (e) {
        ignore("a project list that failed is tried again by the next cleanup", e);
        waiting = true;
        continue;
      }
      for (const p of projects) {
        const at = projectRoot(p.path, roots, config.root);
        if (!at) continue;
        // A project over (or holding) a worktree git still lists stays. A run checkout is removed by its own cleanup, so
        // the next tick looks again; any other worktree is a leftover the maintainer sees.
        if (!registered) {
          waiting = true;
          continue;
        }
        const pp = real(p.path);
        const over = registered.filter((w) => isInside(pp, w) || isInside(w, pp));
        if (over.length) {
          if (over.every((w) => isInside(w, checkouts))) waiting = true;
          else keep(`project ${p.path}`, "its worktree is still registered in git");
          continue;
        }
        if (!(await closedStatus()).ok) {
          waiting = true;
          continue;
        }
        try {
          await backend.deleteProject(p.id);
          rec.projects = [...(rec.projects ?? []), p.id];
        } catch (e) {
          keep(`project ${p.path}`, `Paseo could not delete it (${firstLine(e)})`);
        }
      }
    }
  }

  // What is left stays on the board: one signal per distinct list, until the issue is clean.
  const was = JSON.stringify(state.kept[key] ?? []);
  if (left.length) {
    state.kept[key] = left;
    if (JSON.stringify(left) !== was) {
      enqueue(stateOf(dir), { key: `cleanup:issue-${n}`, kind: "engine", text: `#${n} is finished but its cleanup left: ${left.map((l) => `${l.what} (${l.why})`).join("; ")}. Resolve it by hand; the engine retries.`, ref: { issue: n } }, now);
    }
  } else if (!waiting) delete state.kept[key];
  if (left.length || waiting || !state.archived[key]) return { done: null, left };

  const done = { issue: n, agents: state.archived[key].agents, workspaces: state.archived[key].workspaces, projects: state.archived[key].projects ?? [], worktrees: removedTrees, checkouts: removedCheckouts, branches: Object.keys(branchTips), branchTips, binding };
  if (state.branchTips) delete state.branchTips[key];
  delete state.goneAt[key];
  state.cleaned[key] = new Date(now).toISOString();
  stateOf(dir).events.append({ kind: "issue.cleaned", ...done }, now);
  return { done, left };
}

// The cleanup of an issue the engine just merged and closed, in the same pass (merge.mjs): known closed, with the
// merged head. A fresh close starts a fresh record. Returns { done, left } as cleanIssue; a leftover is also in the
// merge's own leftovers. Only on the engine host (`engine.cleanup`).
export async function cleanMerged(engine, n, { head, binding = false, manual = false } = {}) {
  if (!engine.cleanup || !n || manual) return { done: null, left: [] };
  const state = readState(engineState(engine));
  for (const k of ["cleaned", "archived", "kept", "goneAt", "partial", "branchTips"]) delete state[k][String(n)];
  const out = await cleanIssue(engine, n, { state, closed: true, heads: head ? [head] : [], binding });
  engineState(engine).doc("cleanup").set(state);
  return out;
}

// The sweep for an issue closed without a merge (by the maintainer, or `drop`), after `stopClosedWork` (which retires
// live runs and bindings first). Archives at most `engine.cleanupArchivesPerTick` workspaces per call (default 3); the
// rest wait for the next tick and one `cleanup.deferred` event says how many. Returns the issues cleaned this tick;
// the array's `deferred` property holds the number of workspaces put off.
export async function cleanClosedIssues(engine, snap) {
  if (!snap) return [];
  const budget = { left: engine.config?.engine?.cleanupArchivesPerTick ?? 3, archived: 0, deferred: 0 };
  const { config, dir } = engine;
  const now = engine.now();
  const git = engine.git ?? defaultGit;
  const prefix = config?.branchPrefix || "";
  const state = readState(engineState(engine));
  const runsList = listRuns(stateOf(dir));
  const trees = issueWorktrees(git, config.root, prefix);
  const candidates = new Set([...runsList.map((r) => r.ref?.issue), ...listBindings(engine.state).map((b) => b.issue), ...trees.map((t) => t.issue), ...localBranchIssues(git, config.root, prefix)].filter(Boolean));
  for (const key of Object.keys(state.branchTips)) candidates.add(Number(key));
  const open = new Set((snap.issues || []).map((i) => i.number));
  const gates = runtimeGates(engine.store ?? null);
  // A dispatch-wide pause, or runtime state that cannot be read, stops the sweep as it stops the merge step.
  if (gates.paused.all) return [];
  const out = [];
  let dirty = false;
  let reads = 0;

  for (const n of [...candidates].sort((a, b) => Number(Boolean(state.kept[a])) - Number(Boolean(state.kept[b])) || a - b)) {
    const key = String(n);
    // An issue that is open again starts over: what was recorded about its earlier close no longer applies.
    if (open.has(n)) {
      for (const k of ["cleaned", "archived", "kept", "goneAt", "partial", "branchTips"]) if (state[k][key]) { delete state[k][key]; dirty = true; }
      continue;
    }
    if (state.cleaned[key]) continue;
    const branch = `${prefix}${n}`;
    if ((snap.prs || []).some((p) => p.headRefName === branch || p.headRefName === `agent-issue-${n}`)) continue;
    if (runsList.some((r) => ownsTarget(r) && r.ref?.issue === n) || listBindings(engine.state).some((b) => b.issue === n)) continue;
    const prs = new Set([...runsList.filter((r) => r.ref?.issue === n).map((r) => r.ref?.pr), ...listBindings(engine.state).filter((b) => b.issue === n).map((b) => b.pr)].filter(Boolean));
    if (gates.held.some((h) => h.issue === n || (h.pr && prs.has(h.pr)))) continue;

    // GitHub's answer, read at most once per issue and tick, and at most MAX_READS times per tick: the first tick
    // after an upgrade meets every old closed issue.
    let facts;
    const confirm = async () => {
      if (facts !== undefined) return facts;
      if (reads >= MAX_READS) return (facts = null);
      reads += 1;
      return (facts = await readIssue(engine, n));
    };

    // Closure before anything is archived: GitHub says closed, or the issue stayed gone from the snapshot for the grace.
    if (!state.archived[key]) {
      if (reads >= MAX_READS) continue;
      const f = await confirm();
      if (f?.state === "open" || (f && hasManualLabel({ labels: f.labels }))) continue;
      if (f?.state !== "closed") {
        const at = Date.parse(snap.at) || now;
        if (!state.goneAt[key]) {
          state.goneAt[key] = new Date(at).toISOString();
          dirty = true;
          continue;
        }
        if (at - Date.parse(state.goneAt[key]) < 2 * 60_000) continue;
      }
    }
    const r = await cleanIssue(engine, n, { state, trees, confirm, budget });
    dirty = true;
    if (r.done) out.push(r.done);
  }
  if (dirty) engineState(engine).doc("cleanup").set(state);
  Object.defineProperty(out, "deferred", { value: budget.deferred, enumerable: false });
  if (budget.deferred > 0) stateOf(dir).events.append({ kind: "cleanup.deferred", archived: budget.archived, deferred: budget.deferred }, now);
  return out;
}

export const readKept = (where) => readState(where).kept;
