// The permission broker's decision (spec: workflow/spec/permissions.md). A pure
// function: given the run's role policy, the grants in permissions.yml and one Paseo permission request, it answers
//   approve  inside the policy, or a grant covers it
//   deny     clearly forbidden for the role (a capability in FORBIDDEN_UNLESS_GRANTED, or an apm-flow command the
//            manifest does not give the role), with the rule's name
//   pending  anything else: left for the maintainer to allow once or always
// The engine's hook (engine/permissions.mjs) applies it; nothing here reads files or talks to Paseo.
// The helpers live in broker-paths.mjs (path facts), broker-request.mjs (what a request asks for and its grant
// pattern), broker-classify.mjs (the capability of a command) and broker-local.mjs (local commands); this module
// re-exports the names callers use.
import path from "node:path";
import { trackDirs } from "./broker-dirs.mjs";
import { SHELL_SETTERS } from "./broker-vars.mjs";
import { unquoted } from "./broker-text.mjs";
import { figmaUpload } from "./broker-figma.mjs";
import { loopbackCurl, loopbackCurlFix } from "./broker-loopback.mjs";
import { SPAWN_IN_CODE, escapes, isLocal, outsideRead, ownProcess, skillRun, treeFiles, treeLink } from "./broker-local.mjs";
import { bypassesGithubPrivacyWrapper } from "./broker-privacy.mjs";
import { SPAWN_AGENT, SPAWN_AGENT_TEXT, apmFlowCommand, classify, classifyPart, ghApiCap, outputOutside, prepare, redirectedRead, tempRead, unsafePart } from "./broker-classify.mjs";
import { cdTarget, expands, inMemoryDir, inRecordedWorktree, inTree, knownOutside, ownProjectDir, readTarget, readable } from "./broker-paths.mjs";
import { sedScripts } from "./broker-sed.mjs";
import { isActive } from "./config/permission-entries.mjs";
import { covers, isNativeQuestion, isPlain, normalize, reportQuestion } from "./broker-request.mjs";
import { ownTaskDirs } from "./task-dir.mjs";
import { cleanHost, hostIn } from "./fetch-host.mjs";
import { allows, lookup, MANIFEST } from "./manifest.mjs";
import { fileWrites, simples, stripGitGlobals } from "./parse-cmd.mjs";
import { isInside } from "./paths.mjs";
import { unwrapShellC, expandLoop } from "./shell-loop.mjs";
import { FORBIDDEN_UNLESS_GRANTED } from "./policy.mjs";
import { providerInfoQuery } from "./read-queries.mjs";
import { needsRule } from "./needs-rule.mjs";
import { DENY_HINTS, KIT_RULES, UNREADABLE_COMMAND, firstRule, invariant, optionCommands, plainTiming, runs, scanText, throughXargs, withoutWrappers, wrapsCodeString } from "./rules.mjs";

export { expandLoop };
export { MAX_GRANT_PATTERN, covers, isNativeQuestion, literalCommand, normalize, patternFor, reportQuestion, tooSpecific } from "./broker-request.mjs";
export { apmFlowCommand, classify };
export { ownProjectDir, pathWords, readableEntry, readableMatch } from "./broker-paths.mjs";

// Programs that never run their quoted arguments as commands. Any other program (tmux, screen, watch, a shell) may,
// so a line with one is scanned raw, and so is a multi-line or unparsed line (a `#` comment or a heredoc body can
// hide a quote from the scan below).
const DATA_PROGRAMS = new Set(["sed", "git", "gh", "echo", "printf"]);

function spawnText(line, units) {
  // A unit that runs a command the broker cannot read (`gh alias set x -` takes it from stdin) makes any quoted text of the line code.
  const data = !line.includes("\n") && !units.some((u) => u.rawScan) && units.every((u) => u.kind === "command" && !u.unparsed && DATA_PROGRAMS.has(u.words[0]));
  // The raw scan reads quote characters as spaces, so a name right after a quote (`watch "claude ..."`) still matches.
  return SPAWN_AGENT_TEXT.test(data ? unquoted(line) : line.replace(/['"]/g, " ")) || SPAWN_IN_CODE.test(line);
}
// The request's own action for a behavior, when it lists actions (ACP): once, never "always" (grants are APM's).
export const actionFor = (request, behavior) => {
  const a = (request?.actions || []).find((x) => x.behavior === behavior && !/always/i.test(x.id));
  return a ? { selectedActionId: a.id } : {};
};

const CD_PROGRAM = /^(?:cd|pushd|popd)$/;

// A `cd` out of the worktree (to home, `-`, a path outside, one that expands) makes every relative word of the line
// name something else: no part of it is local or stays inside. Read from the worktree root, this is the answer for a line
// whose directories are not followed (below) and for the commands of its substitutions.
function leavesTree(parts, ctx) {
  return parts.some((p) => {
    const w = withoutWrappers(p.words);
    return CD_PROGRAM.test(w[0]) && (w[0] === "popd" || !cdTarget(w) || !ctx.worktree || !inTree(cdTarget(w), ctx));
  });
}

// The context a part is judged in under one directory candidate (broker-dirs.mjs): the directory it runs in, and with a
// worktree it leaves when that directory is unknown, outside the worktree or in its `.git`.
function partContext(baseCtx, cand, ctx, leaves) {
  if (!cand) return baseCtx;
  const lost = cand.dir === null || (!!ctx.worktree && !cand.ok);
  return { ...baseCtx, cwd: cand.dir, leaves: ctx.worktree ? lost : leaves || cand.dir === null };
}

// A `cd` after which nothing but `cd`s runs changes nothing a later word could read, whatever directory it started in.
// It still must lead somewhere readable from one of the places the line may be in (`cd /etc` last stays a question).
function lastCd(part, idx, { bad, cwd, cands, dirsOf }, ctx) {
  const target = cdTarget(part.words);
  if (bad || !(cands.length > 1 || cwd === null) || !dirsOf?.direct[idx] || !dirsOf.direct.slice(idx + 1).every(Boolean)) return false;
  return !!target && !expands(target) && cands.some((x) => readable(target, { ...ctx, cwd: x.dir }));
}

// mkdir and rm work inside the scratch directory; cp and mv write there (the last word) from a readable path.
function isMedia(words, bad, partCtx, scratch) {
  const args = words.slice(1).filter((w) => !w.startsWith("-"));
  if (bad || !scratch || args.length === 0) return false;
  const inScratch = (w) => !w.includes("~") && !expands(w) && isInside(path.resolve(partCtx.cwd || partCtx.worktree, w), scratch);
  if (["mkdir", "rm"].includes(words[0])) return args.every(inScratch);
  return ["cp", "mv"].includes(words[0]) && inScratch(args.at(-1)) && args.slice(0, -1).every((w) => (words[0] === "mv" ? inTree(w, partCtx) : readable(w, partCtx)));
}

// Whether the part is a local command (broker-local.mjs): one no other check names, whose paths stay in the worktree.
// A command behind `xargs` is not local from its visible words: xargs adds stdin words (a path outside the worktree, `sort -o`). Only the `xargs sh -c` form that xargsScript read (`xargsOk`) is.
const isLocalPart = (part, f, partCtx) =>
  !f.c && !f.media && !part.braced && !f.opts.length && plainTiming(part.words) && ((!!part.xargsOk && !!partCtx.worktree && !partCtx.leaves) || (!throughXargs(part.words) && !wrapsCodeString(part.words) && isLocal(part, withoutWrappers(part.words), partCtx)));

// A `sed -i` whose every file word names a file in the supervisor's memory directory (rule `memory-write`). The script
// is in the grammar of broker-sed.mjs (no `w`, `r`, `e`, no `-f`), the part has no redirect, variable or substitution, and
// the files are checked from the directory this candidate runs in (`partCtx.cwd`; none for a line whose directories are not followed).
const SED_OPT_VALUE = /^(?:-e|--expression)$/;
const SED_BARE_I = /^-[nErsuz]*i$/;
function memorySed(part, partCtx) {
  const w = part.words;
  if (!partCtx.memoryDir || w[0] !== "sed" || part.env.length || part.redirects.length || part.hasBrace || part.hasSubstitution) return false;
  if (!w.some((x) => SED_BARE_I.test(x) || /^-i[\w.~]+$/.test(x) || x === "--in-place")) return false;
  const sed = sedScripts(w, (i) => !!part.single?.[i] || (!expands(w[i]) && !/[*?[~]/.test(w[i])));
  if (sed.bad || !sed.idx.length) return false;
  // GNU sed reads an option anywhere on the line, BSD sed takes a later `-x` word as a file: a word that starts with `-` is
  // allowed only before the script. A word after a bare `-i` is a BSD backup suffix, and GNU sed reads it as the script
  // (`-i e`, `-i wfile`): it must be empty or start with `.`, which GNU sed refuses as a script.
  const files = sedFiles(w, sed);
  const cwd = "cwd" in partCtx ? partCtx.cwd : null;
  return files.length > 0 && files.every((f) => inMemoryDir(f, partCtx, cwd));
}

function sedFiles(w, sed) {
  const files = [];
  let optionsDone = false;
  for (let i = 1; i < w.length; i++) {
    if (SED_BARE_I.test(w[i])) {
      if (optionsDone || !(w[++i] === "" || /^\.[\w.~]*$/.test(w[i] ?? "x"))) return [];
    } else if (w[i].startsWith("-")) {
      if (optionsDone) return [];
      if (SED_OPT_VALUE.test(w[i])) i++;
    } else {
      optionsDone = true;
      if (!sed.idx.includes(i)) files.push(w[i]);
    }
  }
  return files;
}

// Why a part that escapes does so only because the broker cannot read it (`hidden`), or null when a path outside the
// worktree, a directory change, a write or a shell `-c` string is also there: the part still escapes with its brace word
// and its substitution taken away.
function hiddenWhy(part, partCtx) {
  if (!part.hasSubstitution && !part.hasBrace) return null;
  if (escapes({ ...part, hasSubstitution: false, hasBrace: false }, partCtx)) return null;
  return part.hasSubstitution ? "a command substitution that the broker cannot read" : "a brace expansion that the broker cannot read";
}

// The unit of a command part: what the rules and the invariants read (rules.mjs).
// The recognized upload: the curl part and its two openssl parts are one unit each, marked for the rule `figma-upload`
// only. cap, unsafe and escapes stay as computed, so no other rule (a configured `command curl *`) and no other role
// gets more than today's decision; decide() lets `figma-upload` alone past `unsafe`.
function commandUnit(part, partCtx, f, figma) {
  const { c, local, files, proc, link, words, opts, bad, git } = f;
  const esc = escapes(part, partCtx);
  return {
    memory: !bad && !!git && !opts.length && memorySed(part, partCtx),
    kind: "command", escapes: esc, hidden: esc ? hiddenWhy(part, partCtx) : null, words, cmd: words.join(" "), c,
    cap: c?.cap ?? (local || files || proc || link ? "write" : undefined),
    pin: !!c?.pin, scratch: !!f.media, treeFiles: files, ownProcess: proc, treeLink: link, local, skill: f.skill, outside: f.outside, outputOutside: !!f.outputOutside,
    heredoc: part.redirects.some((r) => r.op === "<<"),
    writes: fileWrites(part).map((r) => r.target),
    // The part may run after a directory change that left the worktree (or, with no worktree, after any `cd`).
    leaves: !!partCtx.leaves,
    envCmds: optionCommands([], part.env), envNames: part.env.map((entry) => entry.name),
    rawScan: opts.includes(UNREADABLE_COMMAND),
    unsafe: (bad || !git || opts.length > 0) && !local, figma, loopback: !!f.loopback, loopbackNoQ: f.loopbackNoQ ?? null,
    redirectOutside: !!f.redirectOutside, tempRead: !!f.tempRead,
  };
}

// A read whose output goes to a file outside the run's worktree and the recorded worktrees (rule `redirect-outside`).
// After a `cd` out of the worktree a relative target names another place: that line keeps its wait. A run with no
// worktree (the supervisor) has no place a redirect may land in, so a `cd` changes nothing there.
function redirectsOutside(part, partCtx) {
  if (partCtx.leaves && partCtx.worktree) return false;
  const targets = redirectedRead(part, partCtx);
  return !!targets && targets.every((t) => !inTree(t, partCtx) && !inRecordedWorktree(t, partCtx));
}
// The flags of the rules `redirect-outside` and `temp-read` (rules.mjs): a read saved to a file outside every worktree,
// and a plain read of a file in the system temp area that the run may not read.
function savedReads(part, partCtx, { bad, unnamed, git, local, opts }) {
  return {
    redirectOutside: bad && !opts.length && redirectsOutside(part, partCtx),
    tempRead: unnamed && !!git && !local && tempRead(part, partCtx),
  };
}

// A part that may run in several directories (after a `;` that follows a `cd`) is judged under each; the worst unit stands.
function unitIn(part, idx, cand, cands, env) {
  const { ctx, baseCtx, leaves, dirsOf, scratch, figma } = env;
  const partCtx = partContext(baseCtx, cand, ctx, leaves);
  const bad = unsafePart(part, partCtx);
  const git = bad ? null : stripGitGlobals(part.words);
  const words = git ? git.words : part.words;
  const cd = lastCd(part, idx, { bad, cwd: cand?.dir, cands, dirsOf }, ctx);
  const c = classifyPart(part, partCtx) ?? (cd ? { cap: "read" } : null);
  const media = isMedia(words, bad, partCtx, scratch);
  const opts = optionCommands(withoutWrappers(part.words), part.env);
  // The whole-line text scans below read the raw line, which does not show the words a brace word expands to.
  const unnamed = !bad && !c && !media && !opts.length;
  const tree = unnamed && !partCtx.leaves;
  const files = tree && treeFiles(words, partCtx);
  const proc = tree && ownProcess(words, partCtx);
  const link = tree && treeLink(part, words, partCtx);
  const local = isLocalPart(part, { c, media, opts }, partCtx);
  const outside = unnamed && !!git && !local && outsideRead(withoutWrappers(words), partCtx);
  const skill = local && skillRun(part, withoutWrappers(part.words), partCtx);
  const outputOut = !bad && !!git && !opts.length && outputOutside(git, partCtx);
  const saved = savedReads(part, partCtx, { bad, unnamed, git, local, opts });
  const loopback = loopbackCurl(part, partCtx);
  const loopbackNoQ = loopbackCurlFix(part, partCtx);
  return commandUnit(part, partCtx, { c, media, opts, files, proc, link, local, skill, outside, words, bad, git, outputOutside: outputOut, loopback, loopbackNoQ, ...saved }, figma);
}

const rank = (u) => (!u.c && !u.local && !u.treeFiles && !u.ownProcess && !u.treeLink && !u.scratch ? 3 : u.unsafe ? 2 : u.cap === "read" ? 0 : 1);
// `memory` (rule memory-write) holds only when it holds under every candidate directory.
// `hidden` (see hiddenWhy) holds for the merged unit only when every candidate that escapes is hidden.
function hiddenOf(a, b) {
  if (a.escapes && b.escapes) return a.hidden && b.hidden ? a.hidden : null;
  return (a.escapes ? a.hidden : b.hidden) || null;
}
const worstUnit = (us) => us.reduce((a, b) => ({ ...(rank(b) > rank(a) ? b : a), hidden: hiddenOf(a, b), escapes: a.escapes || b.escapes, outside: a.outside || b.outside, outputOutside: a.outputOutside || b.outputOutside, leaves: a.leaves || b.leaves, memory: a.memory && b.memory, loopback: a.loopback && b.loopback, loopbackNoQ: a.loopbackNoQ && b.loopbackNoQ, redirectOutside: a.redirectOutside && b.redirectOutside, tempRead: a.tempRead && b.tempRead }));

// A line of commands that ends in `echo $?` and whose other parts only read: the echo is marked `echoExitOk`.
const isEchoExit = (u) => u.kind === "command" && u.words[0] === "echo" && !u.unsafe && u.words.some((w) => w.includes("$?")) &&
  u.words.every((w) => !expands(w.replace(/\$\?|\$\{\?\}/g, "")));
const isReadOnlyUnit = (u) => !u.unsafe && (u.c?.cap === "read" || u.c?.cap === "gh-read" || (!!u.c?.apm && !u.c.redirect && !u.c.xargs && u.c.apm.caps.every((cap) => cap === "read" || cap === "gh-read")));
function markEchoExit(units) {
  if (units.length > 1 && units.some(isEchoExit) && units.every((u) => isEchoExit(u) || isReadOnlyUnit(u))) {
    for (const u of units) if (isEchoExit(u)) u.echoExitOk = true;
  }
}

// The construct of a line the broker could not read, named for the maintainer and the worker.
function unreadableWhy(command) {
  const head = command.trim();
  if (/(?:^|&&|;|\n)\s*for\b[^;\n]*\bin\s+\$\(/.test(head)) return "a for loop over a command substitution that the broker cannot write out: it writes one out only when every use of the loop variable is a whole double-quoted word of echo or printf, or the pattern of grep after -e or --";
  if (/\b(?:for|while|until|case)\b/.test(head)) return "a shell loop or case that the broker cannot write out";
  if (head.includes("<<")) return "a here-document that the broker cannot read";
  return "a shell line that the broker cannot read";
}

function commandUnits(req, ctx) {
  const prep = prepare(req.command, ctx);
  if (!prep) return [{ kind: "command", words: req.command.split(/\s+/), cmd: req.command, c: null, unsafe: true, unparsed: true, escapes: true, hidden: unreadableWhy(req.command) }];
  const parts = [...prep.parts, ...prep.extras];
  const leaves = leavesTree(parts, ctx);
  const hasSetter = parts.some((p) => SHELL_SETTERS.test(withoutWrappers(p.words)[0] ?? ""));
  // A list of `;`, `&&` and newlines is followed part by part (broker-dirs.mjs).
  const dirsOf = trackDirs(prep, ctx, req.command, { cdTarget, expands, inTree, simples, withoutWrappers });
  const env = {
    ctx, leaves, dirsOf,
    baseCtx: { ...ctx, staysPut: !parts.some((p) => CD_PROGRAM.test(p.words[0])), leaves, hasSetter },
    scratch: ctx.worktree ? path.join(ctx.worktree, ".apm") : null,
    figma: figmaUpload(prep.tree, prep.extras, ctx),
  };
  const units = parts.map((part, idx) => {
    const cands = dirsOf && idx < prep.parts.length ? dirsOf.cwd[idx] : [undefined];
    return worstUnit(cands.map((cand) => unitIn(part, idx, cand, cands, env)));
  });
  markEchoExit(units);
  return units;
}

function readUnit(req, ctx) {
  const c = classify(req, ctx);
  const p = readTarget(req);
  return { kind: "read", path: req.path, readable: p != null && readable(p, ctx), outside: !c && !!req.path && knownOutside(req.path, ctx), escapes: !c, c, cap: c?.cap };
}

function editUnit(req, ctx) {
  const file = req.path ? path.resolve(ctx.worktree || "/", req.path) : null;
  const c = classify(req, ctx);
  // An absolute path only: a relative one is not placed in the memory directory by accident.
  const memory = !!req.path && path.isAbsolute(req.path) && inMemoryDir(req.path, ctx, null);
  return { kind: "edit", path: req.path, inWorktree: !!file && isInside(file, ctx.worktree), escapes: !c, c, cap: c?.cap, memory };
}

// The units a request is judged as: one per simple command of a shell line, else the request itself. A unit carries
// what the rules and the invariants read (rules.mjs) and `c`, the broker's own classification (null: not known).
export function unitsOf(req, ctx) {
  if (req.kind === "command") return commandUnits(req, ctx);
  if (req.kind === "read") return [readUnit(req, ctx)];
  if (req.kind === "edit") return [editUnit(req, ctx)];
  if (req.kind === "sub_agent") return [{ kind: "sub_agent", ...req, cap: "spawn-agent", c: { cap: "spawn-agent" } }];
  return [{ kind: req.kind, ...req, c: null }];
}

// The decision. run: { role, provider }; policy: { policy, caps }; grants: permissions.yml entries; request: a Paseo
// AgentPermissionRequest; ctx.rules: the config's `permissions.rules` for the role (profile, then repository). Returns
// { decision, rule, cap, grant, subject, response } where response is the Paseo answer for approve and deny (null for
// pending). Tiers (design 7.1): invariants, grants, configured rules, kit rules, then the manifest and capabilities.

// The broker does no IO: the caller passes the host facts in ctx (home, defaultBranch, binExists; see hostContext in
// engine/permissions.mjs).
const outsideHint = (ctx) => `${DENY_HINTS["read-outside"]}${ctx.worktree ? ` Read inside the worktree (${ctx.worktree}).` : ""}${ownProjectDir(ctx) ? ` Your own Claude tool-results live under ${ownProjectDir(ctx)}.` : ""}${ownTaskDirs(ctx).length ? ` Your own background task output lives under ${ownTaskDirs(ctx)[0]}.` : ""}`;

const NO_Q_RULE = "loopback-curl no-q";
// The Paseo answer for an approve or a deny; null for a wait.
// env: { ctx, fix } where fix is the corrected command of a near miss (rule `loopback-curl no-q`), else undefined.
function responseFor(decision, rule, request, run, env) {
  if (decision === "approve") return { behavior: "allow", ...actionFor(request, "allow") };
  if (decision !== "deny") return null;
  const base = rule === "rule:read-outside" ? outsideHint(env.ctx) : DENY_HINTS[rule.replace(/^(?:rule|invariant):/, "")] ?? "Say so in your report instead of working around it.";
  const hint = env.fix && rule === `rule:${NO_Q_RULE}` ? `${base} Run this instead: ${env.fix}` : base;
  return { behavior: "deny", ...actionFor(request, "deny"), message: `APM denied this for the ${run.role} (rule ${rule}). ${hint}` };
}

// Tier 0: nothing overrides these, not a grant, a profile or an unattended run. The rule that denies the first unit, or null.
function tierZero(units, run, ctx) {
  for (const u of units) {
    const inv = invariant(u, run.role, ctx);
    if (inv) return `invariant:${inv}`;
    if (bypassesGithubPrivacyWrapper(u, ghApiCap)) return "invariant:github-privacy-wrapper";
  }
  return null;
}

const withCommand = (request, command) => ({
  ...request,
  command,
  ...(request?.input && typeof request.input === "object" ? { input: { ...request.input, command } } : {}),
  ...(request?.detail?.type === "shell" ? { detail: { ...request.detail, command } } : {}),
});

// A `sh -c '…'` line is judged by the commands in its string; an approve or a deny of those stands for the line.
function unwrapped(env, req, out) {
  const { run, policy, grants, request, ctx } = env;
  if (req.kind !== "command" || ctx._unwrapped) return null;
  const inner = unwrapShellC(req.command);
  if (inner === null) return null;
  const rule = tierZero(unitsOf(req, ctx), run, ctx);
  if (rule) return out("deny", rule, { tier: 0 });
  const res = decide({ run, policy, grants, request: withCommand(request, inner), ctx: { ...ctx, _unwrapped: true } });
  return res.decision === "approve" || res.decision === "deny" || res.held === "admin-ask" ? { ...res, subject: req.subject } : null;
}

// A local command, or a heredoc write (its body lands in a file a later `node f` runs), is judged with its whole line.
// Credentials named anywhere in the line are denied; any other invariant the text mentions (a note that says
// "gh pr merge") only keeps the line from passing as local, so it waits for the maintainer as before.
function wholeLine(req, units, run, ctx) {
  if (req.kind !== "command" || !units.some((u) => u.local || u.heredoc)) return { credentials: false, invariantText: false };
  const whole = { kind: "command", words: req.command.split(/\s+/), cmd: req.command, unparsed: true };
  // The credential scan reads the line without its text words (search patterns, sed scripts, messages: scanText) and
  // without the body of a `cat`/`tee` heredoc, which lands in a file as text. A body read by anything else (a shell, an
  // interpreter, a pipe) stays in the scan: the whole raw line. So does a line with a substitution or one that does not parse.
  const heredocs = units.filter((u) => u.heredoc);
  if (!heredocs.length || units.every((u) => u.heredoc && u.kind === "command" && /^(?:cat|tee)$/.test(u.words?.[0]))) whole.credCmd = scanText(req.command);
  const inv = invariant(whole, run.role, ctx);
  if (inv === "credentials") return { credentials: true, invariantText: false };
  if (inv || spawnText(req.command, units)) for (const u of units) if (u.local || u.heredoc) Object.assign(u, { local: false, skill: false, cap: u.local ? u.c?.cap : undefined, unsafe: true });
  return { credentials: false, invariantText: Boolean(inv) };
}

const RULE_DECISION = new Map([["ask", "pending"], ["allow", "approve"]]);

// A kit default never allows more than the role's policy (pinning the PR head is the one step a read-only role takes beyond it): a profile that narrows `permissions.policies` still narrows.
// The kit's free Figma MCP tools write to the user's Figma account, so they need the policy's `write` too.
function narrowed(r, u, needsWrite, policy) {
  if (r?.tier !== 2 || r.decision !== "allow") return r;
  // A skill's script (rule `skill-script`) is the tool a read-only role was given: the rule refuses a write redirect, so the
  // `write` the local command carries does not need the policy's `write`.
  if (u.skill && r.match === "skill-script") return r;
  if ((u.cap || needsWrite) && !u.pin && !r.beyondPolicy && !policy.caps.includes(needsWrite ? "write" : u.cap)) return null;
  return u.kind === "mcp" && !r.beyondPolicy && !policy.caps.includes("write") ? null : r;
}

// One unit against the rules (configured, then the kit's), else against the manifest and the role's capabilities.
// The rule `intake-file` and its forms (`intake-file inline`, `intake-file local`): a wait on any of them is a held filing.
const INTAKE_MATCH = /^intake-file(?: |$)/;
// Manifest admin commands marked `ask: true` (`profile set|unset|edit`, `engine handoff`): always wait for the
// maintainer, never settled by an allow rule, grant or unattended-allow; a hard deny still wins.
// Behind `xargs`, stdin can supply the sub-command (`echo set ... | xargs apm-flow profile`, or bare `xargs apm-flow`),
// so any `xargs` unit whose visible command can reach an admin-ask sub-command holds as `admin-ask` too.
const hasAdminAskSub = (cmd) => Object.values(MANIFEST[cmd]?.subs || {}).some((x) => x.ask && x.caps.includes("admin"));
const isAdminAsk = (u) => Boolean(
  (u.c?.apm?.ask && u.c.apm.key !== "request file" &&
    !adminRead(u, u.words)) ||
  (u.c?.xargs && u.c.apm && (u.c.apm.key === "help" || hasAdminAskSub(u.c.apm.key))),
);
// Exceptions that may match an unsafe unit: recognized figma-upload, loopback-curl, memory-write, or intake-file.
function unsafeRuleOk(u, r) {
  const m = r?.match ?? "";
  return (!!u.figma && m === "figma-upload") || (!!u.loopback && m === "loopback-curl") || (!!u.memory && m === "memory-write") || INTAKE_MATCH.test(m);
}
function unitDecision(u, rules, run, policy) {
  // A unit the broker could not read safely takes no allowance from a rule, but a deny still holds.
  let r = firstRule(rules, u);
  if (isAdminAsk(u) && r?.decision !== "deny" && !(r?.tier === 1 && r.decision === "ask")) r = null;
  const needsWrite = (!!u.figma && r?.match === "figma-upload") || (!!u.loopback && r?.match === "loopback-curl");
  if (u.unsafe && r?.decision !== "deny" && !unsafeRuleOk(u, r)) r = null;
  r = narrowed(r, u, needsWrite, policy);
  if (!r) return { ...judge(u, run, policy), tier: 3 };
  return { decision: RULE_DECISION.get(r.decision) ?? "deny", rule: `rule:${r.match}`, cap: u.cap || null, tier: r.tier, fix: u.loopbackNoQ };
}

// A command unit that starts a provider CLI: a line the broker could not read that names one, or a word it runs.
const commandSpawns = (u, req, units) =>
  u.kind === "command" && (
    ((u.unsafe || u.unparsed) && req.kind === "command" && spawnText(req.command, units)) ||
    runs(u.words).some((w) => SPAWN_AGENT.test(w.join(" ")) && !(u.c?.cap === "read" && providerInfoQuery(w))));

// Agent creation (sub_agent or nested provider CLI spawn-agent) is exempt from unattended-allow.
const isAgentSpawn = (worst, units, req) =>
  worst?.cap === "spawn-agent" || units.some((u) => u.kind === "sub_agent" || u.cap === "spawn-agent" || commandSpawns(u, req, units));

// A wait that no standing allowance may settle (`held`): the line names a Tier 0 invariant, spawns an agent, or leaves the worktree.
// The supervisor's `supervisor answer` refuses `allow` for the same waits; it refuses `deny` only for `intake-file` (supervisor-gates.mjs).
// A filed issue is held too: only the maintainer answers its card, which shows the draft.
// A wait that leaves the worktree is `escapes-worktree`; one the broker only cannot read (every escaping unit is `hidden`)
// is `unreadable`, with `heldWhy` naming the construct. Both stay held.
function heldWait(worst, { invariantText, spawn, escaping, intake, adminAsk }) {
  if (worst?.decision !== "pending") return null;
  if (intake) return { held: "intake-file" };
  if (adminAsk) return { held: "admin-ask" };
  if (invariantText) return { held: "invariant-text" };
  if (spawn) return { held: "agent-spawn" };
  if (!escaping.length) return null;
  const why = escaping.every((u) => u.hidden) ? escaping[0].hidden : null;
  return why ? { held: "unreadable", heldWhy: why } : { held: "escapes-worktree" };
}

const hasUserAsk = (ds) => ds.some((d) => d.decision === "pending" && d.tier === 1);

// The kit rules of a role, as tier 2. The no-`-q` deny needs the policy's `write`, as the allow it corrects does:
// without `write` the unit is judged as before.
const kitRulesFor = (role, policy) => (KIT_RULES[role] || []).filter((r) => r.match !== NO_Q_RULE || policy.caps.includes("write")).map((r) => ({ ...r, tier: 2 }));

// The rules and the manifest settle the units; the strictest part decides: a deny beats a wait, a wait beats an approval.
function settle(env, out) {
  const { run, policy, req, units, ctx, invariantText } = env;
  // A configured rule past its `until` has no effect, whatever list the caller built (the clock is read for each decision).
  const rules = [...(ctx.rules || []).filter((r) => isActive(r, now(ctx))).map((r) => ({ ...r, tier: 1 })), ...kitRulesFor(run.role, policy)];
  const ds = units.map((u) => unitDecision(u, rules, run, policy));
  const worst = ds.find((d) => d.decision === "deny") || ds.find((d) => d.decision === "pending");
  // An unattended-allow entry settles what would wait for the maintainer; a deny (Tier 0, a rule, a manifest) never yields.
  const spawn = isAgentSpawn(worst, units, req);
  const pending = worst?.decision === "pending";
  // A spawn the classifier could not name (a substitution) is still denied for a role whose rules deny spawning.
  if (spawn && pending && (KIT_RULES[run.role] || []).some((r) => r.match === "spawn-agent" && r.decision === "deny")) return out("deny", "rule:spawn-agent");
  const escaping = units.filter((u, i) => u.escapes && ds[i].decision === "pending");
  const intake = ds.some((d) => d.decision === "pending" && INTAKE_MATCH.test(d.rule.replace(/^rule:/, "")));
  const adminAsk = ds.some((d, i) => d.decision === "pending" && isAdminAsk(units[i]));
  // A configured `ask` rule is the user's own decision (tier 1; the kit's and the manifest's waits are tier 2 and 3): it stays a wait.
  const userAsk = pending && hasUserAsk(ds);
  if (pending && ctx.unattended && !spawn && !escaping.length && !intake && !userAsk && !adminAsk) return out("approve", "unattended-allow", { cap: worst.cap, tier: 3 });
  const held = { ...(heldWait(worst, { invariantText, spawn, escaping, intake, adminAsk }) ?? (userAsk ? { held: "user-ask" } : {})), ...(userAsk ? { userAsk: true } : {}) };
  if (worst) return out(worst.decision, worst.rule, { cap: worst.cap, tier: worst.tier, fix: worst.fix, ...held });
  return out("approve", [...new Set(ds.map((d) => d.rule))].join(" + "), { cap: ds[0].cap, tier: Math.max(...ds.map((d) => d.tier)) });
}

// The facts of a page fetch: its clean host (or null) and whether that host is, or is under, a trusted domain.
const trustedFetch = (url, domains = []) => {
  const host = cleanHost(url);
  return { host, trusted: !!host && domains.some((d) => hostIn(host, d)) };
};

// Admin read forms with no effect: `engine non-blocking [--json]` and `supervisor mode [--json]`. Any other word
// (a mode, `--by`, `--authorize`, a variable) is a change and stays admin-ask.
const ADMIN_READ_KEYS = new Set(["engine non-blocking", "supervisor mode"]);
function adminRead(unit, words) {
  const key = unit.c?.apm?.key;
  if (!ADMIN_READ_KEYS.has(key) || unit.unsafe || unit.c?.xargs || unit.c?.redirect) return false;
  const index = words.indexOf(key === "supervisor mode" ? "mode" : "non-blocking");
  return index >= 0 && words.slice(index + 1).every((word) => word === "--json");
}

function maintainerDecision(env, hit, out) {
  const { units } = env;
  const admins = units.flatMap((u) => {
    if (u.kind !== "command") return [];
    if (u.c?.cap === "read" && u.words[0] === "apm-flow" && u.words[1] === "labels") return [];
    return runs(u.words).map((words) => {
      const command = apmFlowCommand(words.join(" "), words);
      if (!command) return null;
      if (command[0] === "repos" && command[1] && !Object.hasOwn(MANIFEST.repos.subs, command[1])) {
        return { key: "repos invalid", ask: true };
      }
      if (adminRead(u, words)) return null;
      return lookup(...command);
    });
  }).filter((entry) => entry?.ask && entry.key !== "request file");
  const forbidden = admins.find((entry) => ["merge", "ci", "identity token", "notify emit", "epic", "epic park", "epic release", "repos invalid"].includes(entry.key));
  if (forbidden) return out("deny", `manifest:${forbidden.key}`);
  const admin = admins[0];
  if (admin) {
    if (hit?.decision === "deny") return out("deny", `entry:${hit.id}`, { tier: 1 });
    const denied = settle(env, out);
    if (denied.decision === "deny") return denied;
    const userAsk = hit?.decision === "ask" || denied.userAsk;
    return out("pending", `manifest:${admin.key}`, { held: "admin-ask", ...(userAsk ? { userAsk: true } : {}) });
  }
  return null;
}

export function decide({ run, policy, grants = [], request, ctx = {} }) {
  const req = normalize(request, run.provider);
  const out = (decision, rule, { fix, ...extra } = {}) => ({
    decision, rule, subject: req.subject, cap: null, grant: null, tier: 3, ...extra,
    response: responseFor(decision, rule, request, run, { ctx, fix }),
  });
  if (reportQuestion(run, request)) {
    return { ...out("deny", "report-question"), response: { behavior: "deny", message: "Ask the maintainer through your needs-user report." } };
  }
  if (isNativeQuestion(request)) return out("pending", "question");
  const viaShell = unwrapped({ run, policy, grants, request, ctx }, req, out);
  if (viaShell) return viaShell;
  const units = unitsOf(req, ctx);
  // A skill unit is configured when its exact name is in ctx.skills (the `skill configured` rule reads this).
  for (const u of units) if (u.kind === "skill") u.configured = (ctx.skills || []).includes(u.name);
  // A page fetch is trusted when its URL has a clean host (https, no credentials, port 443) in ctx.trustedDomains (the `fetch trusted` rule reads this).
  for (const u of units) if (u.kind === "fetch" && u.url) Object.assign(u, trustedFetch(u.url, ctx.trustedDomains));
  const rule = tierZero(units, run, ctx);
  if (rule) return out("deny", rule, { tier: 0 });
  const text = wholeLine(req, units, run, ctx);
  if (text.credentials) return out("deny", "invariant:credentials", { tier: 0 });
  // Leaving plan mode only hands the plan back to the user: no side effect, allowed for every role.
  if (req.kind === "other" && req.subject === "plan: ExitPlanMode") return out("approve", "kit:exit-plan-mode");
  const hit = req.kind === "other" ? null : strictest(grants.filter((g) => isActive(g, now(ctx)) && coversEntry(g, run, req, units)));
  const env = { run, policy, req, units, ctx, invariantText: text.invariantText };
  const held = maintainerDecision(env, hit, out);
  if (held) return held;
  const res = viaLocalLayer(hit, env, out);
  return viaDecisionGrant(res, { run, req, units, ctx }, out) ?? res;
}

// Tier 1b, after every deny: a decision grant (a maintainer's answer that allows one command for this run, engine/decision-grants.mjs)
// settles a wait, never a deny. Tier 0, a deny entry or rule, the kit's and the manifest's denies, and every held wait
// except two stay as they are: the user's own `ask`, and `escapes-worktree` (a plain command that names a path outside
// the worktree). The maintainer's answer names that command and is newer than the wait. It covers
// one plain command only: a line that joins commands, redirects or hides one (`$(...)`, a backtick), an edit, a read,
// a fetch or another tool matches nothing. The pattern is matched against the request as the agent sent it.
function viaDecisionGrant(res, { run, req, units, ctx }, out) {
  const grants = ctx.decisionGrants ?? [];
  // `deniedBy`: the wait stands in for a kit deny (the `loopback-curl no-q` hint under a user `ask`); a deny is never settled.
  if (res.decision !== "pending" || res.deniedBy || !grants.length || (res.held && res.held !== "user-ask" && res.held !== "escapes-worktree")) return null;
  if (req.kind !== "command" || !isPlain(req.command) || units.length !== 1 || units[0].kind !== "command") return null;
  const g = grants.find((x) => typeof x.until === "number" && now(ctx) < x.until && covers({ pattern: x.pattern, role: "*" }, run, req));
  return g ? out("approve", `decision:${g.decision}`, { tier: 1, cap: res.cap ?? null }) : null;
}

export function coversEntry(entry, run, req, units) {
  return req.kind !== "other" && (covers(entry, run, req) ||
    (req.kind === "command" && entry.decision !== "allow" && coversUnit(entry, run, req, units ?? unitsOf(req, {}))));
}

// A glob covers a joined or redirected line only by its exact text, so an `ask` or `deny` entry would miss
// `git status && npm view x`. Such an entry also matches each command of the line. An allow never does.
export const coversUnit = (g, run, req, units) => (g.decision ?? "allow") !== "allow" && req.kind === "command" && units.some((u) => {
  const text = u.kind === "command" && u.words?.length ? u.words.join(" ") : null;
  return text !== null && covers(g, run, { ...req, command: text, subject: text });
});

// Tier 1a: what the strictest local item (a grant or a user entry) decides, else the rules and the manifest.
function viaLocalLayer(hit, env, out) {
  const adminAsk = env.units.some(isAdminAsk);
  if (hit?.decision === "deny") return out("deny", `entry:${hit.id}`, { tier: 1 });
  if (!adminAsk && hit && !hit.entry) return out("approve", `grant:${hit.id}`, { grant: hit.id, tier: 1 });
  if (!adminAsk && hit?.decision === "allow") return out("approve", `entry:${hit.id}`, { tier: 1 });
  const res = settle(env, out);
  // A user's ask waits for the maintainer: no unattended-allow settles it. A deny of one unit (a kit rule, the manifest) still wins,
  // except the `loopback-curl no-q` hint: its corrected command would wait on the same ask, so the ask stays.
  if (hit?.decision === "ask" && (res.decision !== "deny" || res.rule === `rule:${NO_Q_RULE}`)) return out("pending", `entry:${hit.id}`, { tier: 1, held: res.held ?? "user-ask", userAsk: true, ...(res.decision === "deny" ? { deniedBy: res.rule } : {}), ...(res.heldWhy ? { heldWhy: res.heldWhy } : {}) });
  return res;
}

// The local layer's items: a grant has no `decision` (allow); an entry has one. The strictest covering item decides.
const now = (ctx) => (typeof ctx.now === "number" ? ctx.now : Date.now());
const STRICTNESS = ["deny", "ask", "allow"];
function strictest(items) {
  let best = null;
  for (const g of items) {
    const decision = g.decision ?? "allow";
    const item = { ...g, decision, entry: g.source ? g.source === "entries" : g.decision !== undefined };
    if (!best || STRICTNESS.indexOf(decision) < STRICTNESS.indexOf(best.decision)) best = item;
  }
  return best;
}

// Tier 3: one classified unit against the manifest and the role's capabilities: { decision, rule, cap }.
function judge(u, run, policy) {
  const { c } = u, out = (decision, rule, cap = null) => ({ decision, rule, cap });
  if (!c) return out("pending", needsRule(u));
  if ("apm" in c) {
    if (!c.apm) return out("pending", "needs:command/apm-flow");
    if (adminRead(u, u.words)) return out("approve", `manifest:${c.apm.key}`);
    if (c.apm.ask && c.apm.key !== "request file") return out("pending", `manifest:${c.apm.key}`, "admin");
    if (!allows(c.apm, run.role)) return out("deny", `manifest:${c.apm.key}`);

    if (c.xargs) return out("pending", "needs:command/apm-flow");
    // The output goes to a file in the worktree: the role needs `write` as for any redirect, else it waits.
    if (c.redirect && !policy.caps.includes("write")) return out("pending", `policy:${policy.policy}/no-write`, "write");
    return out("approve", `manifest:${c.apm.key}`);
  }
  if (policy.caps.includes(c.cap)) return out("approve", `policy:${policy.policy}/${c.cap}`, c.cap);
  if (c.redirect) return out("pending", `policy:${policy.policy}/no-${c.cap}`, c.cap);
  if (FORBIDDEN_UNLESS_GRANTED.includes(c.cap)) return out("deny", `policy:${policy.policy}/no-${c.cap}`, c.cap);
  return out("pending", `policy:${policy.policy}/no-${c.cap}`, c.cap);
}
