// The run's own Claude background task output directory, for the permission broker (spec: workflow/spec/permissions.md):
// <tmp>/claude-<uid>/<start directory with every non-alphanumeric as ->, for the worktree and its Paseo workspace root. The agent waits on and reads its own `npm test` output there.
// The directory is a child of a shared, world-writable directory: another user may plant `claude-<uid>` or the dashed
// directory as a symlink, so a file must resolve inside <real tmp>/claude-<uid>/<dashed>, never inside the real path of
// the (possibly planted) directory itself. The temporary directory may be a symlink too (macOS /tmp), so each entry of
// ctx.tmp is also named by its real path.
import path from "node:path";
import { isInside } from "./paths.mjs";

// Claude names the directory after its start directory with every character that is not a letter or a digit as `-`.
const claudeDirName = (p) => p.replace(/[^A-Za-z0-9]/g, "-");
// The directories Claude may start in: the worktree, and its parent (the Paseo workspace root) only for the Paseo layout
// <home>/.paseo/worktrees/<id>/<name>. A parent outside that layout may hold the maintainer's own sessions, so it stays closed.
const startDirs = (ctx) => {
  const dirs = [ctx.worktree];
  if (ctx.home) {
    const parent = path.dirname(ctx.worktree);
    if (path.dirname(parent) === path.join(ctx.home, ".paseo", "worktrees")) dirs.push(parent);
  }
  return dirs;
};
const taskRoots = (ctx) => {
  if (!ctx.worktree || ctx.uid == null || !ctx.tmp?.length) return [];
  return startDirs(ctx).flatMap((start) => {
    const sub = [`claude-${ctx.uid}`, claudeDirName(start)];
    return ctx.tmp.flatMap((t) => {
      const realTmp = ctx.realpath?.(t) ?? null;
      return [...new Set([t, realTmp].filter(Boolean))].map((name) => ({ dir: path.join(name, ...sub), root: realTmp ? path.join(realTmp, ...sub) : null }));
    });
  });
};
// The directories a path may name (empty without a worktree, a uid or a temporary directory).
export const ownTaskDirs = (ctx) => taskRoots(ctx).map((r) => r.dir);
// Whether `file` (absolute, from the raw word `p`) is in the directory: read-only, no `..`, real path inside the anchored root.
export const ownTaskIn = (file, p, ctx) => taskRoots(ctx).some(({ dir, root }) => {
  if (!root || !isInside(file, dir) || !ctx.realpath || p.split("/").includes("..")) return false;
  const real = ctx.realpath(file);
  return !!real && isInside(real, root);
});
