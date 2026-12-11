// A planner, reviewer or verifier run reads the repository in its own detached checkout, never in the issue worktree:
// only the implementer uses (and is confined in) that worktree, so a read-only run can neither rewrite its provider
// settings nor move its HEAD. The checkout is a linked git worktree under <engine dir>/checkouts/<run>, made before the
// agent starts and removed once its run is over (spec: workflow/spec/engine.md, "Checkouts").
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { listRuns, TERMINAL_STATES } from "./runs.mjs";
import { fileKey, unfileKey } from "./store.mjs";

const CHECKOUTS = "checkouts";
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export const checkoutsDir = (dir) => path.join(dir, CHECKOUTS);
export const checkoutDir = (dir, run) => path.join(checkoutsDir(dir), fileKey(run));

// The detached checkout of `ref` for `run`, made from the repository at `root`: { pr } fetches the PR's head
// (`head` names the commit wanted; the PR's current head when it is gone), else the origin `branch`. An existing
// checkout of the run is reused (the engine rebuilds a start after a restart). A fetch or checkout failure throws: the
// run fails to start, it never falls back to the issue worktree. Returns the checkout's path.
export function ensureCheckout(root, dir, run, { pr = null, head = null, branch = "main" } = {}) {
  const target = checkoutDir(dir, run);
  if (fs.existsSync(path.join(target, ".git"))) return target;
  let sha;
  try {
    git(root, "fetch", "--quiet", "origin", pr ? `pull/${pr}/head` : branch);
    const fetched = git(root, "rev-parse", "FETCH_HEAD^{commit}");
    sha = fetched;
    if (head) {
      try {
        sha = git(root, "rev-parse", "--verify", "--quiet", `${head}^{commit}`);
      } catch {
        sha = fetched;
      }
    }
    fs.mkdirSync(checkoutsDir(dir), { recursive: true });
    fs.rmSync(target, { recursive: true, force: true });
    git(root, "worktree", "prune");
    git(root, "worktree", "add", "--detach", target, sha);
  } catch (e) {
    const detail = String(e?.stderr || e?.message || e).trim().split("\n")[0];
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

// Removes the checkout of every run that is over (terminal) and every one no run record names (left by a crashed
// engine). A run that is running, suspended, ended, reported or published keeps its checkout: its outbox is read there
// until the report is recorded. Returns the removed run ids.
export function pruneCheckouts(root, dir) {
  const base = checkoutsDir(dir);
  let names;
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  const state = new Map(listRuns(dir).map((r) => [fileKey(r.run), r.state]));
  const removed = [];
  for (const name of names) {
    const s = state.get(name);
    if (s && !TERMINAL_STATES.includes(s)) continue;
    removeCheckout(root, path.join(base, name));
    removed.push(unfileKey(name));
  }
  return removed;
}
