// A planner, reviewer or verifier run reads the repository in its own detached checkout, never in the issue worktree:
// only the implementer uses (and is confined in) that worktree, so a read-only run can neither rewrite its provider
// settings nor move its HEAD. The checkout is a linked git worktree under <engine dir>/checkouts/<run>, made before the
// agent starts and removed once its run is over (spec: workflow/spec/engine.md, "Checkouts").
import fs from "node:fs";
import path from "node:path";
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { atomicWrite } from "../atomic-write.mjs";
import { branchOrGuess, originHead } from "../default-branch.mjs";
import { hasHandle, listRuns, ownsTarget, TERMINAL_STATES } from "./runs.mjs";
import { stateOf } from "./state/index.mjs";
import { fileKey, unfileKey } from "./store.mjs";
import { defaultGit } from "./worktrees.mjs";

const git = (cwd, ...args) => defaultGit(cwd, ...args).trim();

// `dir`: the state directory or a state (here and in ensureCheckout).
export const checkoutsDir = (dir) => stateOf(dir).place("checkouts");
export const checkoutDir = (dir, run) => path.join(checkoutsDir(dir), fileKey(run));

// The detached checkout of `ref` for `run`, made from the repository at `root`: { pr } fetches the PR's head
// (`head` names the commit wanted), else the origin `branch`. An existing checkout of the run is reused when its HEAD
// matches `head` (or when no specific `head` was requested) and refreshed when stale. A fetch, commit resolution, or
// checkout failure throws: the run fails to start, it never falls back to the issue worktree. Returns the checkout's path.
export function ensureCheckout(root, dir, run, { pr = null, head = null, branch = null, base = null } = {}) {
  const target = checkoutDir(dir, run);
  const existing = fs.existsSync(path.join(target, ".git"));
  if (existing) {
    try {
      const current = git(target, "rev-parse", "HEAD");
      if (!head || current === head) return target;
    } catch (e) {
      ignore("unreadable existing checkout will be refreshed", e);
    }
  }
  // A caller that names neither branch nor base gets the default branch read from origin/HEAD, or a warned guess.
  const known = branch ?? base ?? branchOrGuess(originHead(root), "checkout");
  branch ??= known;
  base ??= known;
  let sha;
  try {
    // The default branch's commit is recorded in the state directory: the primary checkout reads the repository config
    // from it (config/repo-base.mjs). A PR run fetches the base too; a base that cannot be fetched keeps the last record.
    const recordBase = () => stateOf(dir).doc("repo-base").set({ branch: base, sha: git(root, "rev-parse", "FETCH_HEAD^{commit}"), at: new Date().toISOString() });
    if (pr) {
      try {
        git(root, "fetch", "--quiet", "origin", base);
        recordBase();
      } catch (e) {
        ignore("the base branch could not be fetched: the previous record stays", e);
      }
    }
    git(root, "fetch", "--quiet", "origin", pr ? `pull/${pr}/head` : branch);
    if (!pr && branch === base) recordBase();
    const fetched = git(root, "rev-parse", "FETCH_HEAD^{commit}");
    sha = head ? git(root, "rev-parse", "--verify", "--quiet", `${head}^{commit}`) : fetched;
    fs.mkdirSync(checkoutsDir(dir), { recursive: true });
    if (existing) {
      removeCheckout(root, target);
    } else {
      fs.rmSync(target, { recursive: true, force: true });
      git(root, "worktree", "prune");
    }
    git(root, "worktree", "add", "--detach", target, sha);
    atomicWrite(startFile(target), `${git(target, "rev-parse", "HEAD")}\n`);
  } catch (e) {
    const detail = firstLine(e?.stderr || e?.message || e);
    throw new Error(`cannot make the detached checkout for ${run}: ${detail}`);
  }
  return target;
}

export function removeCheckout(root, target) {
  try {
    git(root, "worktree", "remove", "--force", target);
  } catch {
    fs.rmSync(target, { recursive: true, force: true });
  }
  try {
    git(root, "worktree", "prune");
  } catch (e) {
    ignore("a failed prune only leaves a stale worktree entry for the next one", e);
  }
}

// The commit a checkout was made at is recorded in the worktree's own git admin folder (it goes with the worktree and
// is no part of its status), not read back from the HEAD reflog, which git may not keep or may expire.
const START = "apm-start";
const startFile = (target) => path.join(git(target, "rev-parse", "--absolute-git-dir"), START);

// What the run did in its checkout: { dirty, moved }. `dirty`: tracked or untracked-not-ignored changes (`.apm/` and the
// provider settings are excluded through info/exclude). `moved`: HEAD is no longer the recorded start commit; a checkout
// with no record (made before it was kept) counts as moved. Throws when git cannot say.
export function checkoutState(target) {
  const dirty = Boolean(git(target, "status", "--porcelain"));
  let start = null;
  try {
    start = fs.readFileSync(startFile(target), "utf8").trim();
  } catch (e) {
    ignore("no start record: the checkout counts as moved", e);
  }
  return { dirty, moved: !start || git(target, "rev-parse", "HEAD") !== start };
}

// A failed or no_report run whose agent is still there can be revived as suspended by the quota recovery
// (recovery.mjs reconcileHistoricalQuotaRuns: a handle, fewer than 2 checks, ended within 24 hours), and it resumes in
// this checkout: that run keeps it.
const REVIVABLE_MS = 24 * 60 * 60_000;
const revivable = (r, now) => ["failed", "no_report"].includes(r.state) && hasHandle(r.backend) && !r.quotaReconciledAt && (r.quotaChecks ?? 0) < 2
  && !(now - Date.parse(r.times?.ended ?? r.times?.updated ?? "") > REVIVABLE_MS);

// Whether a run still keeps its checkout: it still owns work (its state is not final) or it is revivable. Shared with the
// orphans scan, so the two never disagree about what is left behind.
export const holdsCheckout = (r, now) => !TERMINAL_STATES.includes(r.state) || revivable(r, now);

// Removes the checkout of every run that is over (terminal, and not still revivable) and every one no run record names
// (left by a crashed engine); one of an issue's run with changes or its own commits stays for the issue's cleanup. A run that is running, suspended, ended, reported or published keeps its checkout: its
// outbox is read there until the report is recorded. The Paseo workspace a removed run's agent got for its checkout is
// archived unless a run that still owns work shares it. Returns the removed run ids.
export async function pruneCheckouts(engine) {
  const { dir, config: { root } } = engine;
  const base = checkoutsDir(dir);
  let names;
  let realBase;
  try {
    names = fs.readdirSync(base);
    realBase = fs.realpathSync.native(base);
  } catch {
    return [];
  }
  const all = listRuns(stateOf(dir));
  const byKey = new Map(all.map((r) => [fileKey(r.run), r]));
  const now = engine.now();
  const removed = [];
  // A start that failed after its workspace was made has no workspace id on its run: the workspace is found by its
  // directory instead (listed once, only when a checkout is removed).
  let listed = null;
  for (const name of names) {
    const r = byKey.get(name);
    if (r && holdsCheckout(r, now)) continue;
    // A finished issue's run keeps a checkout that holds changes or commits of its own: the issue's cleanup decides
    // (cleanup.mjs) and names it on the board when it must stay. A state git cannot read is kept the same way.
    if (r?.ref?.issue) {
      try {
        const s = checkoutState(path.join(base, name));
        if (s.dirty || s.moved) continue;
      } catch (e) {
        ignore("an unreadable checkout of an issue's run is left to its cleanup", e);
        continue;
      }
    }
    const target = path.join(base, name);
    removeCheckout(root, target);
    removed.push(unfileKey(name));
    const backend = engine.backends?.[r?.backend?.kind ?? "paseo"];
    if (typeof backend?.archiveWorkspace !== "function") continue;
    const ids = new Set();
    const ws = r?.backend?.workspaceId;
    if (ws && !all.some((x) => x.run !== r.run && ownsTarget(x) && x.backend?.workspaceId === ws)) ids.add(ws);
    try {
      listed ??= typeof backend.listWorkspaces === "function" ? await backend.listWorkspaces() : [];
      // A workspace can hold the resolved path even after the checkout has been removed.
      const realTarget = path.join(realBase, name);
      for (const w of listed) if (w.directory === target || w.directory === realTarget) ids.add(w.id);
    } catch (e) {
      ignore("a failed list leaves the workspace to the issue's cleanup", e);
    }
    for (const id of ids) {
      try {
        await backend.archiveWorkspace(id);
      } catch (e) {
        ignore("a workspace that cannot be archived only stays listed", e);
      }
    }
  }
  return removed;
}
