// `npm run <name>` or `npm run <name> -- <args>` for a script the branch did not change (spec: permissions.md, section 1a).
// The engine reads the worktree's and the default branch's `package.json` (and whether `.npmrc` is the same) into
// ctx.npmScripts = { tree, base, npmrcSame }; this module only compares them and does no file or git I/O. Without
// ctx.npmScripts nothing matches. The script line and its `pre`/`post` hooks (npm runs them too) must equal the default
// branch's, or be absent from both. No npm option may come before the name or outside `--`; the arguments follow the
// verification commands' limits (options `--word`, values without `..`, an absolute path or an expansion). After a `cd`
// the nearest package.json may be another one.
const NPM_SCRIPT_NAME = /^[A-Za-z0-9_][\w:.-]*$/;
const NPM_ARG_OPTION = /^--[a-z][a-z0-9-]*$/;
const NPM_ARG_VALUE = /^(?![\w,./-]*\.\.)[\w,.][\w,./-]*$/;

export function npmRunScript(words, ctx) {
  const s = ctx.npmScripts;
  if (!words || words[0] !== "npm" || words[1] !== "run" || !s || s.npmrcSame !== true || !s.tree || !s.base || ctx.leaves || ctx.staysPut === false) return null;
  const name = words[2];
  if (!NPM_SCRIPT_NAME.test(name ?? "")) return null;
  const rest = words.slice(3);
  if (rest.length) {
    if (rest[0] !== "--" || (rest.length > 1 && !NPM_ARG_OPTION.test(rest[1]))) return null;
    if (!rest.slice(1).every((w) => NPM_ARG_OPTION.test(w) || NPM_ARG_VALUE.test(w))) return null;
  }
  const line = (side, n) => (Object.hasOwn(side, n) ? side[n] : undefined);
  const same = (n) => line(s.tree, n) === line(s.base, n);
  return typeof line(s.tree, name) === "string" && same(name) && same(`pre${name}`) && same(`post${name}`) ? { cap: "test" } : null;
}
