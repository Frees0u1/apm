// The worktree that already holds an issue's branch, and the work left in it. The launcher starts the implementer there
// instead of asking Paseo for a second checkout of the same branch. Read-only: nothing here changes a repository.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { branchFor } from "../protocol.mjs";

export const defaultGit = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// How many files and commits the turn text and the event name; the rest is a count.
export const LISTED = 10;

// Every worktree git lists: [{ path, branch, primary, prunable }]. The first entry is the primary checkout.
// `prunable`: git says so, or its folder is gone. Throws when git cannot list.
export function listWorktrees(git, root) {
  const text = git(root, "worktree", "list", "--porcelain");
  return text.split(/\n\s*\n/).map((block, index) => {
    const wt = /^worktree (.+)$/m.exec(block)?.[1];
    if (!wt) return null;
    return { path: wt, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null, primary: index === 0, prunable: /^prunable/m.test(block) || !fs.existsSync(wt) };
  }).filter(Boolean);
}

// The worktree that has issue `n`'s branch checked out, by `<branchPrefix><n>` or the same name with `/` as `-` (the exact
// name wins): { kind: "linked", path, branch }, { kind: "primary", branch } when the primary checkout holds it, or null
// (none, or git cannot say, so the behavior stays as it was).
export function findIssueWorktree(git, root, prefix, issue) {
  if (!issue) return null;
  const exact = branchFor(prefix, issue);
  let trees;
  try {
    trees = listWorktrees(git, root);
  } catch {
    return null;
  }
  for (const branch of [exact, exact.replaceAll("/", "-")]) {
    const found = trees.find((t) => t.branch === branch && (t.primary || !t.prunable));
    if (found) return found.primary ? { kind: "primary", branch } : { kind: "linked", path: found.path, branch };
  }
  return null;
}

const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
// Whether two folders are the same one, and whether `dir` is `root` or below it (real paths: /var and /private/var).
export const sameFolder = (a, b) => Boolean(a && b) && real(a) === real(b);
export const inside = (dir, root) => Boolean(dir && root) && (real(dir) === real(root) || real(dir).startsWith(real(root) + path.sep));

// Why a bound external session cannot take a turn: it works in the primary checkout, or its folder is not the linked
// worktree that holds the issue's branch. Null when it can.
export function externalUnusable(git, root, prefix, issue, cwd) {
  const wt = findIssueWorktree(git, root, prefix, issue);
  if (wt?.kind === "primary") return "its session works in the primary checkout, not in the issue's worktree";
  if (wt?.kind !== "linked" || !sameFolder(wt.path, cwd)) return `its session's folder (${cwd ?? "unknown"}) is not the issue's linked worktree`;
  return null;
}

// What the worktree at `dir` holds that is not on a remote: uncommitted files (`git status --porcelain`) and commits on no
// remote ref. { files, commits } of strings, or { error } when git cannot read it.
export function worktreeLeftovers(git, dir) {
  try {
    const files = git(dir, "status", "--porcelain").split("\n").filter(Boolean).map((l) => l.slice(3));
    const commits = git(dir, "log", "--format=%h %s", "HEAD", "--not", "--remotes").split("\n").filter(Boolean);
    return { files, commits };
  } catch (e) {
    return { error: String(e?.message || e).split("\n")[0] };
  }
}

const listed = (items) => `${items.slice(0, LISTED).join(", ")}${items.length > LISTED ? `, and ${items.length - LISTED} more` : ""}`;

// The lines for the turn text of a session that starts in a reused worktree.
// `canonical`: the issue's branch name; `run`: the run id (it names the backup folder).
export function reuseText(reused, { canonical, run }) {
  const lines = [
    "## Reused worktree",
    `This worktree was made before this session and already holds branch ${reused.branch}. The engine reset, stashed and removed nothing in it. It writes the role's settings here; a settings or rules file of yours that they replace is copied first to .apm/tmp/backup/${run}/ (the run.confine event names the files).`,
    ...(reused.branch !== canonical ? [`The issue's branch is ${canonical}: push your work to it with \`git push origin HEAD:${canonical}\`, and never rename the branch you are on.`] : []),
  ];
  if (reused.error) lines.push(`The engine could not read its state (${reused.error}): run git status and git log yourself before you change anything.`);
  else if (!reused.files.length && !reused.commits.length) lines.push("It has no uncommitted files and no unpushed commits.");
  else {
    if (reused.files.length) lines.push(`Uncommitted files (${reused.files.length}): ${listed(reused.files)}.`);
    if (reused.commits.length) lines.push(`Commits on no remote branch (${reused.commits.length}): ${listed(reused.commits)}.`);
    lines.push("Keep this work: review it before you commit, and never reset, stash or delete it.");
  }
  return lines;
}

// The `worktree.reused` event body.
export function reusedEvent(reused) {
  return {
    branch: reused.branch,
    ...(reused.error ? { error: reused.error } : { fileCount: reused.files.length, files: reused.files.slice(0, LISTED), commitCount: reused.commits.length, commits: reused.commits.slice(0, LISTED) }),
  };
}
