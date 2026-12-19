import path from "node:path";

// The directories each part of a `;`/`&&`/newline command list may run in, for the permission broker (spec:
// workflow/spec/permissions.md, "Directory changes"). A `cd` can fail, and then the shell stays where it was: along `&&` joins
// the directory after a `cd` is certain, but after a `;` or a newline that follows a `cd` of the same chain the part may run
// in the old directory or in any the chain went through. Each part therefore gets a list of candidates { dir, ok } (dir is
// null when unknown; ok says every `cd` so far stayed in the worktree outside its `.git`), and the caller judges the part
// under each one. A `cd` in a pipeline, `pushd` and `popd` make the directory unknown. A line with a `case` is not followed:
// only one arm runs, and the broker reads all arms written out. Returns null for a line that is not followed (the caller
// judges it as before), else { cwd, direct }: per part, its candidates and whether it is a `cd` of the list itself.
// h: { cdTarget, expands, inTree, simples, withoutWrappers }.
const CD = /^(?:cd|pushd|popd)$/;
const MAX = 8;
const dedupe = (list) => {
  const seen = new Map(list.map((c) => [`${c.dir}|${c.ok}`, c]));
  return seen.size > MAX ? [{ dir: null, ok: false }] : [...seen.values()];
};
export function trackDirs(prep, ctx, command, h) {
  const tree = prep.tree;
  if (/\bcase\b/.test(command)) return null;
  if (tree.kind !== "simple" && !(tree.kind === "list" && tree.ops.every((o) => o === ";" || o === "&&" || o === "\n"))) return null;
  // The candidate after a `cd` that worked.
  const step = (c, w, direct) => {
    const t = direct ? h.cdTarget(w) : null;
    if (!t || h.expands(t)) return { dir: null, ok: false };
    let dir;
    if (t.startsWith("~")) dir = ctx.home && (t === "~" || t.startsWith("~/")) ? path.join(ctx.home, t.slice(1)) : null;
    else dir = path.isAbsolute(t) ? path.resolve(t) : c.dir ? path.resolve(c.dir, t) : null;
    return { dir, ok: c.ok && !!ctx.worktree && !!c.dir && h.inTree(t, { ...ctx, cwd: c.dir }) };
  };
  const items = tree.kind === "simple" ? [tree] : tree.parts;
  const cwd = [];
  const direct = [];
  let cands = [{ dir: ctx.worktree || ctx.repo || ctx.state || null, ok: true }];
  let seen = cands;
  let moved = false;
  items.forEach((item, k) => {
    if (k > 0 && tree.ops[k - 1] !== "&&" && moved) { cands = dedupe(seen); seen = cands; moved = false; }
    for (const part of h.simples(item)) {
      const w = h.withoutWrappers(part.words);
      cwd.push(cands);
      direct.push(item.kind === "simple" && w[0] === "cd");
      if (!CD.test(w[0])) continue;
      cands = dedupe(cands.map((c) => step(c, w, direct.at(-1))));
      seen = dedupe([...seen, ...cands]);
      // A `cd` to the supervisor's memory directory, which is a directory the shell can enter (ctx.isDir), does not fail: no earlier directory stays a candidate.
      if (direct.at(-1) && ctx.memoryDir && ctx.isDir?.(ctx.memoryDir) && cands.length === 1 && cands[0].dir === path.resolve(ctx.memoryDir)) seen = cands;
      moved = true;
    }
  });
  return { cwd, direct };
}
