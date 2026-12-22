// The run's own Claude background task output directory, for the permission broker (spec: workflow/spec/permissions.md):
// <tmp>/claude-<uid>/<worktree path with / and . as ->. The agent waits on and reads its own `npm test` output there.
// The directory is a child of a shared, world-writable directory: another user may plant `claude-<uid>` or the dashed
// directory as a symlink, so a file must resolve inside <real tmp>/claude-<uid>/<dashed>, never inside the real path of
// the (possibly planted) directory itself. The temporary directory may be a symlink too (macOS /tmp), so each entry of
// ctx.tmp is also named by its real path.
import path from "node:path";
import { isInside } from "./paths.mjs";

const taskRoots = (ctx) => {
  if (!ctx.worktree || ctx.uid == null || !ctx.tmp?.length) return [];
  const sub = [`claude-${ctx.uid}`, ctx.worktree.replace(/[/.]/g, "-")];
  return ctx.tmp.flatMap((t) => {
    const realTmp = ctx.realpath?.(t) ?? null;
    return [...new Set([t, realTmp].filter(Boolean))].map((name) => ({ dir: path.join(name, ...sub), root: realTmp ? path.join(realTmp, ...sub) : null }));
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
