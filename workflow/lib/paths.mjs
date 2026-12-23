// The one path-containment check of the kit: whether `child` lies inside `root`.
import fs from "node:fs";
import path from "node:path";

// The absolute path with symlinks resolved. A path that is gone is resolved through its nearest existing parent
// (macOS spells /var and /private/var both).
export function realPath(p) {
  const abs = path.resolve(p);
  const rest = [];
  for (let cur = abs; ; cur = path.dirname(cur)) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch {
      if (path.dirname(cur) === cur) return abs;
      rest.unshift(path.basename(cur));
    }
  }
}

// True when `child` is `root` or lies below it. Compared by path segment: a child named `..foo` is inside.
//   strict  an equal path is not inside.
//   real    both paths are resolved through symlinks first (a path that does not exist is resolved through its nearest existing parent).
// An empty argument is never inside.
export function isInside(child, root, { strict = false, real: useReal = false } = {}) {
  if (!child || !root) return false;
  const rel = useReal ? path.relative(realPath(root), realPath(child)) : path.relative(root, child);
  if (rel === "") return !strict;
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
