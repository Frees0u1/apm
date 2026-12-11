// After close: the leftovers of a closed issue are cleaned. Its run agents and Paseo workspaces are archived and its
// worktree folder is removed, but only when nothing would be lost. Archiving a workspace in Paseo does not delete the
// git worktree, and planner, verifier and reviewer runs are archived when they report, so nothing else collects them.
// State lives in `cleanup.json` in the engine dir: { cleaned, goneAt, archived, kept } keyed by issue number.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { runtimeGates } from "./admit.mjs";
import { archiveAgents } from "./merge.mjs";
import { listRuns, ownsTarget } from "./runs.mjs";
import { listBindings } from "./implementers.mjs";
import { enqueue } from "./signals.mjs";
import { appendEvent, readJson, writeJson } from "./store.mjs";

const FILE = "cleanup.json";
const MAX_READS = 10;
const LEGACY_BRANCH = /^agent-issue-(\d+)$/;

const defaultGit = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// GitHub's answer about issue `n`: { state: "open"|"closed", labels } or null (no number, no gh client, a read that
// failed, or an answer about another repository: a transferred issue redirects to its new one).
export async function readIssue(engine, n) {
  if (!n || typeof engine.gh?.json !== "function") return null;
  try {
    const got = await engine.gh.json("api", `repos/{owner}/{repo}/issues/${n}`);
    if (!engine.repo || got?.number !== n || String(got.repository_url ?? "").toLowerCase().split("/repos/").at(-1) !== engine.repo.toLowerCase()) return null;
    if (got.state !== "open" && got.state !== "closed") return null;
    return { state: got.state, labels: (got.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean) };
  } catch {
    return null;
  }
}

// The issue worktrees of the repository (never the primary checkout): [{ path, branch, issue }], found by the branch
// name `<branchPrefix><n>` or the legacy `agent-issue-<n>`.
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

// Whether removing worktree `wt` loses nothing: no change in tracked or untracked-not-ignored files, and HEAD on a
// remote ref or inside the head of a merged PR (a squash merge deletes the branch). `mergedHeads()` is read lazily.
// Returns { ok, reason }.
export function safeToRemove(git, wt, mergedHeads = () => []) {
  try {
    if (git(wt, "status", "--porcelain").trim()) return { ok: false, reason: "it has uncommitted changes" };
    if (!git(wt, "rev-list", "HEAD", "--not", "--remotes").trim()) return { ok: true, reason: null };
    for (const head of mergedHeads()) {
      try {
        git(wt, "merge-base", "--is-ancestor", "HEAD", head);
        return { ok: true, reason: null };
      } catch (e) {
        ignore("HEAD is not inside this merged head", e);
      }
    }
    return { ok: false, reason: "it has commits on no remote branch and in no merged PR" };
  } catch (e) {
    return { ok: false, reason: `its state could not be read (${String(e?.message || e).split("\n")[0]})` };
  }
}

// The closed-issue sweep, after `stopClosedWork` (which retires live runs and bindings first). Returns the issues
// cleaned this tick: [{ issue, agents, workspaces, worktrees }].
export async function cleanClosedIssues(engine, snap) {
  if (!snap) return [];
  const { config, dir } = engine;
  const now = engine.now();
  const git = engine.git ?? defaultGit;
  const prefix = config?.branchPrefix || "";
  const file = path.join(dir, FILE);
  const state = { cleaned: {}, goneAt: {}, archived: {}, kept: {}, ...readJson(file, {}) };
  const runsList = listRuns(dir);
  const trees = issueWorktrees(git, config.root, prefix);
  const candidates = new Set([...runsList.map((r) => r.ref?.issue), ...listBindings(dir).map((b) => b.issue), ...trees.map((t) => t.issue)].filter(Boolean));
  const open = new Set((snap.issues || []).map((i) => i.number));
  const gates = runtimeGates(engine.store ?? null);
  // A dispatch-wide pause, or runtime state that cannot be read, stops the sweep as it stops the merge step.
  if (gates.paused.all) return [];
  const out = [];
  let dirty = false;
  let reads = 0;
  const save = () => dirty && writeJson(file, state);

  for (const n of [...candidates].sort((a, b) => a - b)) {
    const key = String(n);
    // An issue that is open again starts over: what was recorded about its earlier close no longer applies.
    if (open.has(n)) {
      for (const k of ["cleaned", "archived", "kept", "goneAt"]) if (state[k][key]) { delete state[k][key]; dirty = true; }
      continue;
    }
    if (state.cleaned[key]) continue;
    const branch = `${prefix}${n}`;
    if ((snap.prs || []).some((p) => p.headRefName === branch || p.headRefName === `agent-issue-${n}`)) continue;
    if (runsList.some((r) => ownsTarget(r) && r.ref?.issue === n) || listBindings(dir).some((b) => b.issue === n)) continue;
    const prs = new Set([...runsList.filter((r) => r.ref?.issue === n).map((r) => r.ref?.pr), ...listBindings(dir).filter((b) => b.issue === n).map((b) => b.pr)].filter(Boolean));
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
    const closedByGitHub = async () => {
      const f = await confirm();
      return f?.state === "closed" && !hasManualLabel({ labels: f.labels });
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

    // 1. Archive the issue's agents and every workspace recorded on its runs (also those of runs archived earlier).
    if (!state.archived[key]) {
      const agents = await archiveAgents(engine, { issue: n });
      const workspaces = [...new Set(runsList.filter((r) => r.ref?.issue === n).map((r) => r.backend?.workspaceId).filter(Boolean))];
      state.archived[key] = { agents, workspaces };
      dirty = true;
    }
    // 2. Remove the worktree when nothing would be lost.
    const removed = [];
    let waiting = false;
    for (const t of trees.filter((x) => x.issue === n)) {
      // A folder deleted by hand has nothing to lose: only git's record of it is pruned.
      if (t.prunable) {
        try {
          git(config.root, "worktree", "prune");
          removed.push(t.path);
        } catch (e) {
          ignore("a record that cannot be pruned stays listed; the next tick tries again", e);
          waiting = true;
        }
        continue;
      }
      let merged = null;
      const mergedHeads = () => {
        if (merged) return merged;
        try {
          merged = (engine.gh.json("pr", "list", "--state", "merged", "--head", t.branch, "--json", "headRefOid") || []).map((p) => p.headRefOid).filter(Boolean);
        } catch (e) {
          ignore("no merged PR heads: only a remote ref makes the worktree safe", e);
          merged = [];
        }
        return merged;
      };
      const verdict = safeToRemove(git, t.path, mergedHeads);
      if (!verdict.ok) {
        if (state.kept[key]?.reason !== verdict.reason) {
          state.kept[key] = { path: t.path, reason: verdict.reason };
          dirty = true;
          enqueue(dir, { key: `cleanup:issue-${n}`, kind: "engine", text: `#${n} is closed but its worktree ${t.path} is kept: ${verdict.reason}. Review it by hand, then remove it.`, ref: { issue: n } }, now);
        }
        continue;
      }
      // Only a fresh answer that the issue is closed (and not Manual) lets a worktree go: it may have been reopened
      // or taken over by the maintainer since it was kept. Without one the next tick asks again.
      if (!(await closedByGitHub())) {
        waiting = true;
        continue;
      }
      try {
        git(config.root, "worktree", "remove", t.path);
        git(config.root, "worktree", "prune");
        removed.push(t.path);
      } catch (e) {
        const reason = `git could not remove it (${String(e?.message || e).split("\n")[0]})`;
        if (state.kept[key]?.reason !== reason) {
          state.kept[key] = { path: t.path, reason };
          dirty = true;
          enqueue(dir, { key: `cleanup:issue-${n}`, kind: "engine", text: `#${n} is closed but its worktree ${t.path} is kept: ${reason}.`, ref: { issue: n } }, now);
        }
      }
    }
    if (waiting || trees.some((t) => t.issue === n && !removed.includes(t.path))) continue;
    const done = { issue: n, agents: state.archived[key].agents, workspaces: state.archived[key].workspaces, worktrees: removed };
    delete state.kept[key];
    delete state.goneAt[key];
    state.cleaned[key] = new Date(now).toISOString();
    dirty = true;
    appendEvent(dir, { kind: "issue.cleaned", ...done }, now);
    out.push(done);
  }
  save();
  return out;
}

// What doctor lists: worktrees and unarchived run agents of issues that are no longer open (per the cached snapshot).
export function leftovers({ worktrees = [], runs = [], openIssues = new Set() }) {
  const trees = worktrees.filter((t) => !openIssues.has(t.issue));
  const agents = runs.filter((r) => r.ref?.issue && !openIssues.has(r.ref.issue) && !r.archived && r.backend?.agentId);
  return { trees, agents };
}
