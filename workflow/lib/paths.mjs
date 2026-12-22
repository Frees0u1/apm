// The one path-containment check of the kit: whether `child` lies inside `root`.
import fs from "node:fs";
import path from "node:path";

const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

// True when `child` is `root` or lies below it. Compared by path segment: a child named `..foo` is inside.
//   strict  an equal path is not inside.
//   real    both paths are resolved through symlinks first (a path that does not exist is resolved as written).
// An empty argument is never inside.
export function isInside(child, root, { strict = false, real: useReal = false } = {}) {
  if (!child || !root) return false;
  const rel = useReal ? path.relative(real(root), real(child)) : path.relative(root, child);
  if (rel === "") return !strict;
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
