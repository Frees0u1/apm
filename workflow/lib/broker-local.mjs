// The broker's "local command" test (`isLocal`), the escape test (`escapes`) and the `cp` rule (`treeFiles`), plus what
// they refuse and the provider-CLI-in-code scan. Pure, like broker.mjs.
import path from "node:path";
import { FOLLOW_LINKS, PLAIN_READS, READ_UNSAFE, SORT_WRITE, cdTarget, dataEnv, expands, findStarts, inGitDir, inTree, knownOutside, pathWords, readable, sedPrint } from "./broker-paths.mjs";
import { sedScripts } from "./broker-sed.mjs";
import { fileUrlInTree, isLabelText, isUrlWord } from "./broker-vars.mjs";
import { fileReads, fileWrites } from "./parse-cmd.mjs";
import { symbolicLn, throughXargs, withoutWrappers, wrapperChain, wrapsCodeString } from "./rules.mjs";
import { isInside } from "./paths.mjs";

// A local command: one the broker cannot classify, run by a writer (implementer, setup) inside its own worktree,
// such as `python3 - <<'EOF'`, `node .apm/tmp/fix.mjs`, `sed -i`, `cp a b` or `cat >> file <<'EOF'`. It is local when it is
// none of the programs below (network, privilege, installers, system control, real-screen capture, shells and wrappers that
// hide another command, and the tools other rules judge).
// Real-screen capture binaries: matched case-insensitively because macOS volumes resolve `ScreenCapture` to `screencapture`.
const SCREEN_CAPTURE = /^(?:screencapture|scrot|maim|grim|xwd|import|gnome-screenshot|spectacle|xfce4-screenshooter|flameshot)$/i;
export const NOT_LOCAL = /^(?:sudo|su|doas|ssh|scp|sftp|rsync|curl|wget|nc|ncat|telnet|ftp|open|osascript|launchctl|systemctl|kill|pkill|killall|shutdown|reboot|brew|apt|apt-get|yum|dnf|port|pip|pip3|pipx|uv|gem|cargo|go|npm|npx|pnpm|yarn|bun|bunx|deno|docker|podman|kubectl|git|gh|apm-flow|paseo|security|defaults|crontab|chsh|chmod|chown|dd|mkfs|diskutil|screencapture|scrot|maim|grim|xwd|import|gnome-screenshot|spectacle|xfce4-screenshooter|flameshot|sh|bash|zsh|fish|eval|exec|env|command|nohup|time|timeout|nice|stdbuf|xargs|busybox|toybox|parallel|source|\.|claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)$/;
const isNotLocal = (name) => NOT_LOCAL.test(name) || SCREEN_CAPTURE.test(name);
// A provider CLI started from inside code (`os.system('claude -p ...')`, `spawn("codex", ["exec", ...])`): the name, in
// quotes or after a separator, followed by an option or a run verb. A comma glued to the name (`none,claude --out x`, a
// value list) is no separator: `, claude` with a space and a quoted `"x","claude"` still are.
export const SPAWN_IN_CODE = /(?:^|[\s;&|(`'"[])(?:\S*\/)?(?:claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)['"]?(?:\s*,\s*\[?\s*['"])?\s*(?:-{1,2}[a-z]|exec\b|run\b|chat\b|agent\b)/;

// A local command (NOT_LOCAL, broker-local.mjs): a writer already runs any code its checks run (`npm test`), so asking the
// maintainer protects nothing. It is local when every word that names a path and every redirect stays in the worktree, and
// no word expands (`~`, `$`, a backtick). decide() also scans the whole line, heredoc bodies included, for the other Tier 0 invariants and a provider CLI; the credential scan leaves out text words and `cat`/`tee` heredoc bodies (rules.mjs scanText).
// Two npm forms stay local: `npm pkg get|set|delete|fix` edits the worktree's package.json, and `npx <bin>` /
// `npm exec <bin>` runs a tool the worktree already installed (node_modules/.bin/<bin>), which npx never downloads.
// npx options that could install (`-p`, `--yes`, `-c`) are not local. Returns the words the path checks read, or null.
// ctx.binExists is the caller's disk check (hostContext); without it nothing is known to be installed.
const localBin = (name, ctx) => /^[\w@][\w@.-]*$/.test(name) && Boolean(ctx.binExists?.(path.join(ctx.worktree, "node_modules", ".bin", name)));
// `uv run python <skill script> <args>` and `uv run python3 …` are a local command of a writer, as `python3 <skill script>
// <args>` is: the program is the words from `python`. Only this exact prefix counts (no uv option, no other uv command), and
// the word right after the interpreter is a skill script (kitScript), so no option, `-c` or project script follows. Else
// null: uv stays not local. A read role never gets this form (skillRun): before Python starts, uv reads the worktree's
// `pyproject.toml`, `uv.toml` and `.python-version` and syncs the project, which can build and run code from the PR.
const uvSkillRun = (words, ctx) => words[1] === "run" && words[0] === "uv" && /^python3?$/.test(words[2] || "") && kitScript(words[3] ?? "", ctx) ? words.slice(2) : null;
function localProgram(words, ctx) {
  const name = path.basename(words[0]);
  // `chmod` with a plain mode only (`+x`, `-x`, `u+x`, three or four octal digits with no special bit), no option, and files.
  if (name === "chmod") return words[0] === "chmod" && /^(?:[+-]x|u\+x|[0-7]{3}|0[0-7]{3})$/.test(words[1] || "") && words.length > 2 && !words.slice(2).some((w) => w.startsWith("-")) ? words : null;
  if (name === "npm" && words[1] === "pkg" && /^(?:get|set|delete|fix)$/.test(words[2] || "")) return words.slice(2);
  if (name === "uv") return uvSkillRun(words, ctx);
  let rest = name === "npx" ? words.slice(1) : name === "npm" && words[1] === "exec" ? words.slice(2) : null;
  if (!rest) return isNotLocal(name) ? null : words;
  while (/^(?:--no-install|--no|--offline|--)$/.test(rest[0] || "")) rest = rest.slice(1);
  return rest.length && !isNotLocal(path.basename(rest[0])) && localBin(rest[0], ctx) ? rest : null;
}
// An interpreter's script that lies in a skills directory: a skill's own tool, such as
// `node ~/.claude/skills/<skill>/scripts/check.mjs`. The directories are the kit's skills directories (ctx.kit) and the
// built-in skills directories (ctx.readable entries with `checked`), whatever provider runs: one skill may be linked into
// another provider's directory. The path has no `..` and, by ctx.realpath (without it nothing passes), its real path
// lies in the real path of one of those directories, so a link that leaves them is no skill script. Only the script
// position counts: a skills path given to any other program (`rm`, `cp` as a target) is still outside the worktree.
const INTERPRETER = /^(?:node|python3?)$/;
const kitScript = (w, ctx) => {
  if (expands(w) || !/\.(?:m?js|cjs|py)$/.test(w) || w.split("/").includes("..") || !ctx.realpath) return false;
  const p = w === "~" || w.startsWith("~/") ? (ctx.home ? path.join(ctx.home, w.slice(1)) : null) : w.includes("~") ? null : path.resolve(ctx.worktree, w);
  // A skills directory only: the kit's own package (also a kit read path) holds apm-flow and its scripts, judged elsewhere.
  if (!p || !p.split(path.sep).includes("skills")) return false;
  const dirs = [...(ctx.kit || []), ...(ctx.readable || []).filter((r) => r.checked).map((r) => r.dirs[0])];
  if (!dirs.some((d) => isInside(p, d))) return false;
  const real = ctx.realpath(p);
  return !!real && real.split(path.sep).includes("skills") && dirs.some((d) => {
    const root = ctx.realpath(d);
    return !!root && isInside(real, root);
  });
};
// A word that is the argument of an interpreter's `-c`/`-e`, or the program of `awk`/`jq`, is code, not a path: the
// whole-line text scan reads it (the credential scan skips a jq filter only when it passes JQ_UNSAFE, rules.mjs).
const inlineCode = (words, i) => i > 0 && (/^(?:-[A-Za-z]*[ce]|--(?:eval|command))$/.test(words[i - 1]) ||
  (/^(?:awk|gawk|mawk|jq)$/.test(path.basename(words[0])) && i === words.findIndex((w, k) => k > 0 && !w.startsWith("-"))));
// Whether the part as a whole rules out a local command: nothing to judge, a substitution or brace word, a line that
// left the worktree by a `cd` (ctx.leaves, from unitsOf: a relative word no longer names a worktree path) or a variable
// in front of it that is not plain data.
const blockedPart = (part, all, ctx) =>
  !ctx.worktree || !all.length || part.hasSubstitution || part.hasBrace || Boolean(ctx.leaves) || part.env.some((e) => !dataEnv(e, ctx));

// Whether the program words rule out a local command.
function blockedProgram(all, words) {
  // A program word that expands or globs (`${x:-t}`, `?`) names a program the broker cannot see.
  if ([all[0], words[0]].some((w) => expands(w) || /[*?[]/.test(w))) return true;
  // A file that lists the files to read (`sort --files0-from`, `wc --files0-from`, `file -f`) reads files the words do not name.
  if (/\s--files0?-from\b|^file\b.*\s-[A-Za-z]*f\b/.test(all.join(" "))) return true;
  // A symbolic link's relative target resolves from the link's directory, not from the cwd the path words are taken
  // from: only the rule `tree-link` judges `ln -s`.
  if (symbolicLn(words)) return true;
  // `cd`, `cd -`, `cd -P` and `popd` leave for a directory the broker cannot see (home, the previous one).
  return /^(?:cd|pushd|popd)$/.test(words[0]) && !cdTarget(words);
}

// The words with `$PWD` written out, which of them are literal text, and the directory the part runs in.
function placeWords(part, words, ctx) {
  // A word that is exactly one single-quoted segment is text the shell leaves as it is (a sed script, a message): neither
  // `$PWD` nor a backtick or `$(` in it expands. `part.single` lines up with `part.words`; `words` is a suffix of them.
  const first = (part.single?.length ?? 0) - words.length;
  const literal = words.map((_, i) => first >= 0 && (!!part.single[first + i] || !!part.plain?.[first + i]));
  // `$PWD` is the worktree while no part of the line changes directory (ctx.staysPut, from unitsOf), and after a `cd` the
  // directory the line is in at this part (ctx.cwd), when it is known and lies in the worktree.
  const base = "cwd" in ctx ? ctx.cwd : ctx.worktree;
  const pwd = ctx.staysPut ? ctx.worktree : "cwd" in ctx && base && isInside(base, ctx.worktree) && !inGitDir(base, ctx) ? base : null;
  const placed = pwd ? words.map((w, i) => (literal[i] ? w : w.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, pwd))) : words;
  return { words: placed, literal, base };
}

// The worktree's `.git` is not part of the tree here: a write into it changes the repository, not the work. A
// quoted word is not globbed either, so a `.*` in a sed script is text. A relative path is taken from the directory
// the line is in at this part (ctx.cwd).
const treeOf = (ctx, base) => (w, lit = false) => (lit ? w === "/dev/null" || (!w.includes("~") && !!base && isInside(path.resolve(base, w), ctx.worktree) && !inGitDir(path.resolve(base, w), ctx)) : inTree(w, ctx));

// Whether one word of a local command stays in the tree: no `~`, no expansion, a path in the tree, and the value of
// `key=value` or `--opt=value` is a path too (`of=/etc/hosts`, `DESTDIR=/`).
function pathLocal(w, literal, tree) {
  if (w.includes("~") || (!literal && expands(w))) return false;
  if ((w.includes("/") || w.startsWith(".")) && !w.startsWith("-") && !tree(w, literal)) return false;
  const eq = w.indexOf("=");
  return !(eq > 0 && /^[/.]/.test(w.slice(eq + 1)) && !tree(w.slice(eq + 1), literal));
}

// Whether every argument of a local command is inline code, a skill's own word, a sed script or a path in the tree.
function argsLocal(words, env, ctx) {
  const { literal, tree, sed, script, skill } = env;
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    // After a skill script's own word, `-e`/`-c` options and URLs are its arguments, not inline code or paths. A word
    // with a colon and no URL form (`"expand: click"`, `cc:x`) is plain text and goes on to the path test.
    if (skill && i > script && isUrlWord(w)) {
      if (!fileUrlInTree(w, ctx.worktree)) return false;
      continue;
    }
    // A text word (`expand: click x`) is a list of words: judge each as a URL or a path, not the whole text as one
    // relative path. A part that ends with a colon is a label, unless its scheme is one that loads (`data:`).
    if (skill && i > script && isLabelText(w)) {
      const ok = (t) => (isUrlWord(t) && !isLabelText(`${t} `) ? fileUrlInTree(t, ctx.worktree) : pathLocal(t, literal[i], tree));
      if (!w.split(/\s+/).every(ok)) return false;
      continue;
    }
    if (inlineCode(words, i) && !(skill && i > script)) continue; // inline code (`-c "..."`, `-e '...'`): the text scan reads it
    if (i === script && skill) continue;
    if (sed.idx.includes(i)) continue;
    if (!pathLocal(w, literal[i], tree)) return false;
  }
  return true;
}

// Whether every program word of the line stays in the worktree. A program word is a path word when it holds a directory
// (`/tmp/x/tool`, `~/bin/tool`, `../x/tool`): `cmdName` removed the directory from the word the rules compare, so judge the
// raw words: each wrapper's (`/tmp/nice ./x.sh`) and the command's. A word with a `/` is a path even when it starts with `-`
// (`-dir/../../tool`). An `env -C dir` wrapper makes a relative word name a file in another directory. The `$PWD` of a
// directory with white space splits in two words when it is not quoted, and the shell runs the first. A program that
// exists must resolve, by ctx.realpath, to a file inside the real worktree and outside its `.git`.
const realOrNull = (ctx, p) => {
  try { return ctx.realpath(p); } catch { return null; }
};
function programWordsLocal(part, ctx) {
  const { left, chdir } = wrapperChain(part.words);
  for (const n of left) {
    const raw = part.words[part.words.length - n];
    const { words: [w], literal: [lit], base } = placeWords(part, part.words.slice(part.words.length - n), ctx);
    if (chdir && (w.includes("/") || w.startsWith("."))) return false;
    if (w !== raw && /\s/.test(w)) return false;
    if (w.includes("~") || (!lit && expands(w))) return false;
    if (!(w.includes("/") || w.startsWith("."))) continue;
    if (!treeOf(ctx, base)(w, lit)) return false;
    if (!ctx.realpath || !base) continue;
    // `..` after a link walks out of the link's target, not out of the link's directory: no `..` in a program path.
    if (w.split("/").includes("..")) return false;
    const real = realPlace(ctx, path.resolve(base, w));
    const root = realOrNull(ctx, ctx.worktree);
    if (!real || !root || !isInside(real, root) || inGitDir(real, { worktree: root })) return false;
  }
  return true;
}
// The real path of a file, or, for a file that does not exist, of its nearest directory that does, with the missing names
// after it: `link/tool` with `link` pointing out of the worktree is outside even when `tool` is missing.
function realPlace(ctx, abs) {
  const rest = [];
  for (let p = abs; ; p = path.dirname(p)) {
    const real = realOrNull(ctx, p);
    if (real) return path.join(real, ...rest.reverse());
    if (path.dirname(p) === p) return null;
    rest.push(path.basename(p));
  }
}

function isLocal(part, all, ctx) {
  // A wrapper can add file operands to fold after the broker checks the arguments.
  if (all[0] === "fold" && part.words[0] !== "fold") return false;
  if (blockedPart(part, all, ctx)) return false;
  // The uv form is the part's own program word, spelled `uv` (`all[0]` is the name with its directory removed, so
  // `scripts/uv` would pass), with no wrapper (`env UV_INDEX=… uv`) and no variable in front. uv reads its own `UV_*`
  // variables (`UV_PYTHON`, `UV_INDEX`): one names a program to run, one an index to install from, and the data-variable
  // test does not know them.
  if (all[0] === "uv" && (part.words[0] !== "uv" || part.words.length !== all.length || part.env.length)) return false;
  if (!programWordsLocal(part, ctx)) return false;
  const program = localProgram(all, ctx);
  if (!program || blockedProgram(all, program)) return false;
  const { words, literal, base } = placeWords(part, program, ctx);
  const tree = treeOf(ctx, base);
  // The script of an editing sed (broker-sed.mjs) is text, not a path: its addresses hold `/`. A script outside the grammar
  // (`w`, `r`, `e`, an `s` flag that writes or runs) makes the line not local. The word is quoted, or unquoted with nothing
  // the shell expands or globs.
  const sed = sedScripts(words, (i) => literal[i] || (!expands(words[i]) && !/[*?[~]/.test(words[i])));
  if (sed.bad) return false;
  const script = INTERPRETER.test(path.basename(words[0])) ? words.slice(1).findIndex((w) => !w.startsWith("-")) + 1 : 0;
  const skill = script > 0 && kitScript(words[script], ctx);
  if (!argsLocal(words, { literal, tree, sed, script, skill }, ctx)) return false;
  // A plain read that names a path known to lie outside every readable directory (a symlink in the worktree to a file
  // outside it) is not local, though its word is inside the worktree.
  if (outsideRead(words, ctx)) return false;
  // A read option that follows symlinks inside a named directory reaches files the path words never show.
  if (ctx.realpath && PLAIN_READS.test(words[0]) && FOLLOW_LINKS.test(words.join(" "))) return false;
  return fileWrites(part).every((r) => tree(r.target)) && fileReads(part).every((r) => tree(r.target) || readable(r.target, ctx));
}
// A local command (isLocal) that runs an interpreter's script in a skills directory (kitScript): the `skill-script` rule of
// every role with a worktree. The part writes no file through a redirect, so a read role cannot use it to write.
function skillRun(part, all, ctx) {
  // The part's own command: a wrapper (`xargs`, `env`) adds arguments from stdin or changes the directory, and neither
  // isLocal nor kitScript sees them. The script is the word right after the interpreter: an option before it
  // (`python3 -i`, `node --import=./x.mjs`, `--inspect=`) can run other code or open a port.
  // A variable in front (`NODE_PATH=.`) can make the script load a module from the worktree under review.
  if (fileWrites(part).length || all.length !== part.words.length || part.env.length) return false;
  if (!isLocal(part, all, ctx)) return false;
  const program = localProgram(all, ctx);
  // The raw program word: `cmdName` removed its directory from `all`, and a file named `python3` in any directory is not
  // the interpreter (`/tmp/x/python3`, `./node`).
  if (!program || program.length !== all.length || !INTERPRETER.test(part.words[0])) return false;
  return kitScript(program[1] ?? "", ctx);
}
// A plain read (not git) whose path words include one known to lie outside every readable directory. Option words are
// not paths here: only the words that do not start with `-`.
function outsideRead(words, ctx) {
  if (!PLAIN_READS.test(words[0]) || !ctx.worktree) return false;
  const cmd = words.join(" ");
  if (READ_UNSAFE.test(cmd) || SORT_WRITE.test(cmd)) return false;
  if (words[0] === "sed" && !sedPrint(words)) return false;
  // A one-character word after a short option (`cut -d /`, `sort -t /`) is that option's value, not a path.
  const plain = new Set(words.slice(1).filter((w, i) => !w.startsWith("-") && !(w.length <= 1 && /^-[A-Za-z]$/.test(words[i]))));
  return pathWords(cmd, words).some((w) => plain.has(w) && knownOutside(w, ctx));
}
// Programs whose target is implicit (a system service, a package manager, a user's crontab or defaults, or a real-screen
// capture tool): they carry no path word to judge, so a pending one is never settled by unattended-allow. Package managers
// and `git config` are system-wide only with `-g`/`--global`/`--system`.
const SYSTEM_PROGRAM = /^(?:sudo|su|doas|osascript|launchctl|systemctl|kill|pkill|killall|shutdown|reboot|brew|apt|apt-get|yum|dnf|port|pip|pip3|pipx|gem|crontab|defaults|security|chsh|diskutil|mkfs|screencapture|scrot|maim|grim|xwd|import|gnome-screenshot|spectacle|xfce4-screenshooter|flameshot)$/;
const GLOBAL_PROGRAM = /^(?:npm|pnpm|yarn|bun|git|cargo|go)$/;
const GLOBAL_FLAG = /^(?:-g|--global|--system)$/;
const EXEC_VALUE_OPT = /^(?:-w|--workspace|--prefix|--cache|--registry|--userconfig|--script-shell|--node-options|--loglevel|-L|--location|--tag|--color|--shell|--cwd|--dir|--scope|--otp|--before|--cpu|--os|--libc|--umask|--viewer)$/;
// Whether a simple command names something the broker cannot place inside the run's worktree, so that unattended-allow
// does not settle it: a brace word or a substitution it cannot read, a write redirect outside the worktree, a read
// redirect that is not readable, a line that changed directory out of the worktree (ctx.leaves), a `cd` with no known
// target, a program with an implicit target, and, for a command that is not a plain read, a path word (also an option's
// or `key=`'s value, quoted or not) that is not inside the worktree or that expands. A plain read may name any readable
// path and keeps its `$VAR` paths; one that names a path outside every readable directory escapes too (the role's
// `read-outside` rule denies it, but setup and the supervisor have none). A part behind `xargs`, `busybox xargs`,
// `toybox xargs` or GNU `parallel` escapes too: they add operands from stdin that no visible word shows. So does a
// wrapper's code string (`eval '…'`, `env -S '…'`, also behind `busybox` or `toybox`).
function escapes(part, ctx) {
  if (partEscapes(part, ctx) || throughXargs(part.words) || wrapsCodeString(part.words)) return true;
  const words = withoutWrappers(part.words);
  if (!words.length) return false;
  // A shell's `-c` string, also behind a wrapper (`xargs sh -c '…'`), is code this check does not read.
  if (/^(?:sh|bash|zsh)$/.test(words[0]) && words.slice(1).some((w) => /^-[a-z]*c$/.test(w))) return true;
  const cmd = words.join(" ");
  if (isPlainRead(words, cmd)) return plainReadEscapes(words, cmd, ctx);
  // A listing `find` (findStarts) escapes by a start path outside the readable directories: the `-name` patterns are text.
  const starts = words.length === part.words.length ? findStarts(words, part.words.map((_, i) => !!part.single?.[i] || !!part.plain?.[i])) : null;
  if (starts) return ctx.worktree ? starts.some((s) => knownOutside(s, ctx)) : starts.some((s) => !readable(s, ctx));
  // A run with no worktree (the supervisor) settles plain reads only: anything else has no tree to stay inside.
  if (!ctx.worktree) return true;
  if (/^(?:cd|pushd|popd)$/.test(words[0]) && !cdTarget(words)) return true;
  return systemWide(words) || valuesEscape(words, ctx);
}
// What of the part itself escapes: a brace word or substitution, a changed directory, a file written or read outside, and
// a `NAME=value` that is not plain data (a path outside the tree, an expansion), alone or in front of a command: a later
// part of the line may read it back (`D=/etc/x; cat $D`).
const partEscapes = (part, ctx) =>
  part.hasBrace || part.hasSubstitution || Boolean(ctx.leaves) ||
  fileWrites(part).some((r) => !inTree(r.target, ctx)) || fileReads(part).some((r) => !readable(r.target, ctx)) ||
  part.env.some((e) => !dataEnv(e, ctx));
// `sed -i`, `sort -o` and the like write: they are not plain reads here.
const isPlainRead = (words, cmd) => PLAIN_READS.test(words[0]) && !READ_UNSAFE.test(cmd) && !SORT_WRITE.test(cmd) && (words[0] !== "sed" || sedPrint(words));
// A plain read with a worktree escapes by a path known to lie outside; without one, by any path it cannot place.
const plainReadEscapes = (words, cmd, ctx) => (ctx.worktree
  ? outsideRead(words, ctx)
  : pathWords(cmd, words).some((w) => w !== "/dev/null" && !expands(w) && !(w.startsWith("~") && w !== "~" && !w.startsWith("~/")) && !readable(w, ctx)));
const isSystemProgram = (name) => SYSTEM_PROGRAM.test(name) || SCREEN_CAPTURE.test(name);
const isSystemName = (w) => Boolean(w) && isSystemProgram(path.basename(w.replace(/@[^/]+$/, "")));
function targetSystemWide(targetWords) {
  if (!targetWords.length) return false;
  if (throughXargs(targetWords) || wrapsCodeString(targetWords)) return true;
  const unwrapped = withoutWrappers(targetWords);
  if (!unwrapped.length) return false;
  if (/^(?:sh|bash|zsh)$/.test(unwrapped[0]) && unwrapped.slice(1).some((w) => /^-[a-z]*c$/.test(w))) return true;
  return isSystemName(unwrapped[0]);
}
function runnerArgs(words, prog) {
  if (prog === "npx" || prog === "bunx") return words.slice(1);
  if ((prog === "npm" && words[1] === "exec") || ((prog === "pnpm" || prog === "yarn") && words[1] === "dlx")) return words.slice(2);
  return null;
}
// A package runner (`npx`, `npm exec`, `bunx`, `pnpm dlx`, `yarn dlx`) whose target or `-p`/`--package` names a system
// program, or that runs a `-c`/`--call` shell string.
function execSystemWide(words, prog) {
  const rest = runnerArgs(words, prog);
  if (!rest) return false;
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === "--") return targetSystemWide(rest.slice(i + 1));
    if (w === "-c" || w === "--call" || w.startsWith("--call=")) return true;
    if (w === "-p" || w === "--package") {
      if (isSystemName(rest[++i])) return true;
      continue;
    }
    if (w.startsWith("--package=")) {
      if (isSystemName(w.slice("--package=".length))) return true;
      continue;
    }
    if (EXEC_VALUE_OPT.test(w)) { i++; continue; }
    if (!w.startsWith("-")) return targetSystemWide(rest.slice(i));
  }
  return false;
}
// A program with an implicit target, or a package manager or git run for the whole system.
function systemWide(words) {
  const prog = path.basename(words[0]);
  return isSystemProgram(prog) || (GLOBAL_PROGRAM.test(prog) && words.some((w) => GLOBAL_FLAG.test(w))) || execSystemWide(words, prog);
}
// Whether a path word (also an option's or `key=`'s value) is not inside the worktree or expands.
function valuesEscape(words, ctx) {
  const args = words.filter((w, i) => !inlineCode(words, i));
  const values = pathWords(args.join(" "), args);
  for (const w of args.slice(1)) if (!w.startsWith("-") && w.includes("=")) values.push(w.slice(w.indexOf("=") + 1));
  return values.some((w) => (w.includes("/") || w.startsWith(".") || w.startsWith("~") || expands(w)) && !inTree(w, ctx));
}
// What `local-command` refuses and the rule `tree-files` adds: a plain `cp` of readable files to a last word in the
// worktree, never the worktree itself, its `.git` or a glob that could match it, and nothing that expands. Options are
// `-f -p -v -n` only: `-t` names its target first, and `-R`/`-r`/`-a` copy symlinks as symlinks, bringing a link to a
// directory outside the worktree in. `ln -s` is the rule `tree-link` below.
function treeFiles(words, ctx) {
  if (words[0] !== "cp" || !ctx.worktree) return false;
  const opts = words.slice(1).filter((w) => w.startsWith("-"));
  const args = words.slice(1).filter((w) => !w.startsWith("-"));
  if (args.length < 2 || !opts.every((o) => /^-[fpvn]+$/.test(o))) return false;
  const target = args.at(-1);
  return inTree(target, ctx) && target !== "/dev/null" && path.resolve(ctx.worktree, target) !== ctx.worktree && args.slice(0, -1).every((w) => readable(w, ctx));
}

// The rule `own-process`: exactly `pkill [-<signal>] -f <pattern>`, in that order, whose one pattern names the run's own
// scratch directory, `<worktree basename>/.apm/tmp/`. The basename (`agent-issue-<n>`) is what the agent knows and is
// unique among the repository's worktrees; `.apm/tmp/` limits the match to processes the run started from its own
// scratch files, never the engine, Paseo or another run. The pattern has no regex syntax but `.`, so no alternation,
// class or anchor widens it. No other option (`-u`, `-P`, `-g`, a long option), and nothing expands. The order is
// fixed because BSD pkill reads a signal only as the first word and stops reading options at the first pattern: a word
// after the pattern (`-9`) is one more pattern, which can match any process.
const PKILL_SIGNAL = /^-(?:9|TERM|INT|KILL|HUP)$/;
function ownProcess(words, ctx) {
  if (words[0] !== "pkill" || !ctx.worktree) return false;
  const rest = PKILL_SIGNAL.test(words[1] ?? "") ? words.slice(2) : words.slice(1);
  if (rest.length !== 2 || rest[0] !== "-f") return false;
  return /^[A-Za-z0-9._/-]+$/.test(rest[1]) && !rest[1].startsWith("-") && rest[1].includes(`${path.basename(ctx.worktree)}/.apm/tmp/`);
}

// The real path of a file that may not exist: the real path of its deepest existing ancestor joined with the rest. A
// dangling symlink on the way (no real path, but the name exists) gives null: what it points to is not known to stay.
function realJoined(file, ctx) {
  const rest = [];
  for (let f = file; ; f = path.dirname(f)) {
    const real = ctx.realpath(f);
    if (real !== null) return path.join(real, ...rest);
    if (ctx.lexists?.(f) !== false || path.dirname(f) === f) return null;
    rest.unshift(path.basename(f));
  }
}
// The target and link words of `ln -s[fnv] <target> <link>`, or null for any other form. Every option comes before the
// two operands: BSD ln stops reading options at the first operand, so a later `-v` is a third operand, a directory.
// No word names a `.git` anywhere: from the link's directory a `.git/…` target may be a nested repository's.
function lnArgs(words) {
  const opts = words.slice(1, -2);
  const args = words.slice(-2);
  if (words.length < 4 || !opts.some((o) => o.includes("s")) || !opts.every((o) => /^-[sfnv]+$/.test(o))) return null;
  return args.some((w) => !w || w.startsWith("-") || w.includes("~") || expands(w) || /[*?[]/.test(w) || w.split("/").some((s) => s.toLowerCase() === ".git")) ? null : args;
}
// A path taken from the cwd with each `..` taken physically, as physicalPath, but null when the name before a `..` has
// no real path or is not a directory now. Every part of a line is judged before any part runs, so such a name may be a
// symlink by the time this part runs (`ln -s .. docs/up && ln -s up/.. docs/z`), and its `..` is then not known.
function knownPath(word, ctx) {
  let cur = "cwd" in ctx ? ctx.cwd : ctx.worktree;
  if (path.isAbsolute(word)) cur = path.sep;
  if (!cur) return null;
  for (const seg of word.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg !== "..") { cur = path.join(cur, seg); continue; }
    const real = ctx.realpath(cur);
    if (real === null || !ctx.isDir?.(real)) return null;
    cur = path.dirname(real);
  }
  return cur;
}
// The rule `tree-link`: `ln -s[fnv] <target> <link>` where the link and the real path of its target both lie in the
// worktree, outside `.git`, and neither word has a `.git` part. `$PWD` is written out as for a local command
// (placeWords). The link is taken from the cwd, with each `..` taken physically (knownPath: a `..` after a symlink goes
// to the link target's parent, and a `..` after a name that is not an existing directory now refuses), and may not
// name the worktree itself or an existing directory (ln would put the link inside it). The real path of its parent
// lies in the worktree's real path. The target is resolved from that real parent, as the system does when it follows
// the link, also by knownPath. A target or parent that does not exist yet passes when its path does and has no `..`
// after the missing name. Without ctx.realpath nothing passes.
function treeLink(part, words, ctx) {
  const args = words[0] === "ln" && ctx.worktree && ctx.realpath ? lnArgs(placeWords(part, words, ctx).words) : null;
  const root = args && ctx.realpath(ctx.worktree);
  if (!root || !inTree(args[1], ctx) || args[1] === "/dev/null") return false;
  const [target, link] = args;
  const linkFile = knownPath(link, ctx);
  if (!linkFile || linkFile === ctx.worktree || (ctx.realpath(linkFile) !== null && (!ctx.isDir || ctx.isDir(linkFile)))) return false;
  const within = (p) => !!p && isInside(p, root) && !inGitDir(p, { worktree: root });
  // The parent may not exist yet (`mkdir -p d && ln -s … d/l` is judged before the mkdir runs).
  const parent = realJoined(path.dirname(linkFile), ctx);
  if (!within(parent)) return false;
  const resolved = knownPath(target, { ...ctx, cwd: parent });
  return !!resolved && within(realJoined(resolved, ctx));
}
export { escapes, isLocal, outsideRead, ownProcess, skillRun, treeFiles, treeLink };
