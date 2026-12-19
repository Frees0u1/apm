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
import { unquoted } from "./broker-text.mjs";
import { figmaUpload } from "./broker-figma.mjs";
import { SPAWN_IN_CODE, escapes, isLocal, outsideRead, treeFiles } from "./broker-local.mjs";
import { bypassesGithubPrivacyWrapper } from "./broker-privacy.mjs";
import { SPAWN_AGENT, SPAWN_AGENT_TEXT, apmFlowCommand, classify, classifyPart, ghApiCap, prepare, unsafePart } from "./broker-classify.mjs";
import { cdTarget, expands, inTree, knownOutside, ownProjectDir, readTarget, readable } from "./broker-paths.mjs";
import { covers, isNativeQuestion, normalize, reportQuestion } from "./broker-request.mjs";
import { ownTaskDirs } from "./task-dir.mjs";
import { allows } from "./manifest.mjs";
import { simples, stripGitGlobals } from "./parse-cmd.mjs";
import { inside, unwrapShellC, expandLoop } from "./shell-loop.mjs";
import { FORBIDDEN_UNLESS_GRANTED } from "./policy.mjs";
import { providerInfoQuery } from "./read-queries.mjs";
import { needsRule } from "./needs-rule.mjs";
import { DENY_HINTS, KIT_RULES, UNREADABLE_COMMAND, firstRule, invariant, optionCommands, runs, withoutWrappers } from "./rules.mjs";

export { expandLoop };
export { MAX_GRANT_PATTERN, covers, isNativeQuestion, normalize, patternFor, reportQuestion, tooSpecific } from "./broker-request.mjs";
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
// The decision. run: { role, provider }; policy: { policy, caps }; grants: permissions.yml entries; request: a Paseo
// AgentPermissionRequest. Returns { decision, rule, cap, grant, subject, response } where response is the Paseo answer
// for approve and deny (null for pending).
// The request's own action for a behavior, when it lists actions (ACP): once, never "always" (grants are APM's).
const actionFor = (request, behavior) => {
  const a = (request?.actions || []).find((x) => x.behavior === behavior && !/always/i.test(x.id));
  return a ? { selectedActionId: a.id } : {};
};
// The units a request is judged as: one per simple command of a shell line, else the request itself. A unit carries
// what the rules and the invariants read (rules.mjs) and `c`, the broker's own classification (null: not known).
export function unitsOf(req, ctx) {
  const dirs = { worktree: ctx.worktree, scratch: ctx.worktree ? path.join(ctx.worktree, ".apm") : null };
  if (req.kind === "command") {
    const prep = prepare(req.command, ctx);
    if (!prep) return [{ kind: "command", words: req.command.split(/\s+/), cmd: req.command, c: null, unsafe: true, unparsed: true, escapes: true }];
    const parts = [...prep.parts, ...prep.extras];
    const figma = figmaUpload(prep.tree, prep.extras, ctx);
    // A `cd` out of the worktree (to home, `-`, a path outside, one that expands) makes every relative word of the line
    // name something else: no part of it is local or stays inside. Read from the worktree root, this is the answer for a line
    // whose directories are not followed (below) and for the commands of its substitutions.
    const leaves = parts.some((p) => {
      const w = withoutWrappers(p.words);
      return /^(?:cd|pushd|popd)$/.test(w[0]) && (w[0] === "popd" || !cdTarget(w) || !ctx.worktree || !inTree(cdTarget(w), ctx));
    });
    // A list of `;`, `&&` and newlines is followed part by part (broker-dirs.mjs): each part gets the directory it runs in, and
    // with a worktree it leaves when that directory is unknown, outside the worktree or in its `.git`.
    const dirsOf = trackDirs(prep, ctx, req.command, { cdTarget, expands, inTree, simples, withoutWrappers });
    const baseCtx = { ...ctx, staysPut: !parts.some((p) => /^(?:cd|pushd|popd)$/.test(p.words[0])), leaves };
    // A part that may run in several directories (after a `;` that follows a `cd`) is judged under each; the worst unit stands.
    const unitIn = (part, idx, cand, cands) => {
      const cwd = cand?.dir;
      const lost = cand ? cwd === null || (!!ctx.worktree && !cand.ok) : false;
      const partCtx = cand ? { ...baseCtx, cwd, leaves: ctx.worktree ? lost : leaves || cwd === null } : baseCtx;
      const bad = unsafePart(part, partCtx);
      const git = bad ? null : stripGitGlobals(part.words);
      const words = git ? git.words : part.words;
      // A `cd` after which nothing but `cd`s runs changes nothing a later word could read, whatever directory it started in.
      // It still must lead somewhere readable from one of the places the line may be in (`cd /etc` last stays a question).
      const target = cdTarget(part.words);
      const lastCd = !bad && (cands.length > 1 || cwd === null) && !!dirsOf?.direct[idx] && dirsOf.direct.slice(idx + 1).every(Boolean) && !!target && !expands(target) && cands.some((x) => readable(target, { ...ctx, cwd: x.dir }));
      const c = classifyPart(part, partCtx) ?? (lastCd ? { cap: "read" } : null);
      // mkdir and rm work inside the scratch directory; cp and mv write there (the last word) from a readable path.
      const args = words.slice(1).filter((w) => !w.startsWith("-"));
      const inScratch = (w) => !w.includes("~") && !expands(w) && inside(path.resolve(partCtx.cwd || partCtx.worktree, w), dirs.scratch);
      const media = !bad && !!dirs.scratch && args.length > 0 && (["mkdir", "rm"].includes(words[0]) ? args.every(inScratch) : ["cp", "mv"].includes(words[0]) && inScratch(args.at(-1)) && args.slice(0, -1).every((w) => (words[0] === "mv" ? inTree(w, partCtx) : readable(w, partCtx))));
      const opts = optionCommands(withoutWrappers(part.words), part.env);
      // The whole-line text scans below read the raw line, which does not show the words a brace word expands to.
      const files = !bad && !partCtx.leaves && !c && !media && !opts.length && treeFiles(words, partCtx);
      const local = !c && !media && !part.braced && !opts.length && ((!!part.xargsOk && !!partCtx.worktree && !partCtx.leaves) || isLocal(part, withoutWrappers(part.words), partCtx));
      const outside = !bad && !!git && !c && !local && !media && !opts.length && outsideRead(withoutWrappers(words), partCtx);
      // The recognized upload: the curl part and its two openssl parts are one unit each, marked for the rule `figma-upload`
      // only. cap, unsafe and escapes stay as computed, so no other rule (a configured `command curl *`) and no other role
      // gets more than today's decision; decide() lets `figma-upload` alone past `unsafe`.
      return { kind: "command", escapes: escapes(part, partCtx), words, cmd: words.join(" "), c, cap: c?.cap ?? (local || files ? "write" : undefined), pin: !!c?.pin, scratch: !!media, treeFiles: files, local, outside, heredoc: part.redirects.some((r) => r.op === "<<"), envCmds: optionCommands([], part.env), envNames: part.env.map((entry) => entry.name), rawScan: opts.includes(UNREADABLE_COMMAND), unsafe: (bad || !git || opts.length > 0) && !local, figma };
    };
    const rank = (u) => (!u.c && !u.local && !u.treeFiles && !u.scratch ? 3 : u.unsafe ? 2 : u.cap === "read" ? 0 : 1);
    const units = parts.map((part, idx) => {
      const cands = dirsOf && idx < prep.parts.length ? dirsOf.cwd[idx] : [undefined];
      const us = cands.map((cand) => unitIn(part, idx, cand, cands));
      return us.reduce((a, b) => ({ ...(rank(b) > rank(a) ? b : a), escapes: a.escapes || b.escapes, outside: a.outside || b.outside }));
    });
    const isEchoExit = (u) => u.kind === "command" && u.words[0] === "echo" && !u.unsafe && u.words.some((w) => w.includes("$?")) &&
      u.words.every((w) => !expands(w.replace(/\$\?|\$\{\?\}/g, "")));
    const isReadOnlyUnit = (u) => !u.unsafe && (u.c?.cap === "read" || u.c?.cap === "gh-read" || (!!u.c?.apm && u.c.apm.caps.every((cap) => cap === "read" || cap === "gh-read")));
    if (units.length > 1 && units.some(isEchoExit) && units.every((u) => isEchoExit(u) || isReadOnlyUnit(u))) {
      for (const u of units) if (isEchoExit(u)) u.echoExitOk = true;
    }
    return units;
  }
  if (req.kind === "read") {
    const c = classify(req, ctx);
    const p = readTarget(req);
    return [{ kind: "read", path: req.path, readable: p != null && readable(p, ctx), outside: !c && !!req.path && knownOutside(req.path, ctx), escapes: !c, c, cap: c?.cap }];
  }
  if (req.kind === "edit") {
    const file = req.path ? path.resolve(ctx.worktree || "/", req.path) : null;
    const c = classify(req, ctx);
    return [{ kind: "edit", path: req.path, inWorktree: !!file && inside(file, ctx.worktree), escapes: !c, c, cap: c?.cap }];
  }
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
export function decide({ run, policy, grants = [], request, ctx = {} }) {
  const req = normalize(request, run.provider);
  const out = (decision, rule, extra = {}) => ({
    decision, rule, subject: req.subject, cap: null, grant: null, tier: 3, ...extra,
    response: decision === "approve" ? { behavior: "allow", ...actionFor(request, "allow") } : decision === "deny" ? { behavior: "deny", ...actionFor(request, "deny"), message: `APM denied this for the ${run.role} (rule ${rule}). ${rule === "rule:read-outside" ? outsideHint(ctx) : DENY_HINTS[rule.replace(/^rule:/, "")] ?? "Say so in your report instead of working around it."}` } : null,
  });
  if (reportQuestion(run, request)) {
    return { ...out("deny", "report-question"), response: { behavior: "deny", message: "Ask the maintainer through your needs-user report." } };
  }
  if (isNativeQuestion(request)) return out("pending", "question");
  if (req.kind === "command" && !ctx._unwrapped) {
    const inner = unwrapShellC(req.command);
    if (inner !== null) {
      for (const u of unitsOf(req, ctx)) {
        const inv = invariant(u, run.role, ctx);
        if (inv) return out("deny", `invariant:${inv}`, { tier: 0 });
        if (bypassesGithubPrivacyWrapper(u, ghApiCap)) return out("deny", "invariant:github-privacy-wrapper", { tier: 0 });
      }
      const innerReq = {
        ...request,
        command: inner,
        ...(request?.input && typeof request.input === "object" ? { input: { ...request.input, command: inner } } : {}),
        ...(request?.detail?.type === "shell" ? { detail: { ...request.detail, command: inner } } : {}),
      };
      const res = decide({ run, policy, grants, request: innerReq, ctx: { ...ctx, _unwrapped: true } });
      if (res.decision === "approve" || res.decision === "deny") return { ...res, subject: req.subject };
    }
  }
  const units = unitsOf(req, ctx);
  // A skill unit is configured when its exact name is in ctx.skills (the `skill configured` rule reads this).
  for (const u of units) if (u.kind === "skill") u.configured = (ctx.skills || []).includes(u.name);
  // Tier 0: nothing overrides these, not a grant, a profile or an unattended run.
  for (const u of units) {
    const inv = invariant(u, run.role, ctx);
    if (inv) return out("deny", `invariant:${inv}`, { tier: 0 });
    if (bypassesGithubPrivacyWrapper(u, ghApiCap)) {
      return out("deny", "invariant:github-privacy-wrapper", { tier: 0 });
    }
  }
  // A local command, or a heredoc write (its body lands in a file a later `node f` runs), is judged with its whole line.
  let invariantText = false;
  if (req.kind === "command" && units.some((u) => u.local || u.heredoc)) {
    const whole = { kind: "command", words: req.command.split(/\s+/), cmd: req.command, unparsed: true };
    // Credentials named anywhere in the line are denied; any other invariant the text mentions (a note that says
    // "gh pr merge") only keeps the line from passing as local, so it waits for the maintainer as before.
    const inv = invariant(whole, run.role, ctx);
    if (inv === "credentials") return out("deny", "invariant:credentials", { tier: 0 });
    invariantText = Boolean(inv);
    if (inv || spawnText(req.command, units)) for (const u of units) if (u.local || u.heredoc) Object.assign(u, { local: false, cap: u.local ? u.c?.cap : undefined, unsafe: true });
  }
  // Leaving plan mode only hands the plan back to the user: no side effect, allowed for every role.
  if (req.kind === "other" && req.subject === "plan: ExitPlanMode") return out("approve", "kit:exit-plan-mode");
  const grant = req.kind === "other" ? null : grants.find((g) => covers(g, run, req));
  if (grant) return out("approve", `grant:${grant.id}`, { grant: grant.id, tier: 1 });
  const rules = [...(ctx.rules || []).map((r) => ({ ...r, tier: 1 })), ...(KIT_RULES[run.role] || []).map((r) => ({ ...r, tier: 2 }))];
  const ds = units.map((u) => {
    // A unit the broker could not read safely takes no allowance from a rule, but a deny still holds.
    let r = firstRule(rules, u);
    // The recognized Figma upload is the one exception, and only for its own rule (it needs the policy's `write` below).
    const figma = !!u.figma && r?.match === "figma-upload";
    if (u.unsafe && r?.decision !== "deny" && !figma) r = null;
    // A kit default never allows more than the role's policy (pinning the PR head is the one step a read-only role takes beyond it): a profile that narrows `permissions.policies` still narrows.
    if (r?.tier === 2 && r.decision === "allow" && (u.cap || figma) && !u.pin && !r.beyondPolicy && !policy.caps.includes(figma ? "write" : u.cap)) r = null;
    // The kit's free Figma MCP tools write to the user's Figma account, so they need the policy's `write` too.
    if (r?.tier === 2 && r.decision === "allow" && u.kind === "mcp" && !policy.caps.includes("write")) r = null;
    if (r) return { decision: r.decision === "ask" ? "pending" : r.decision === "allow" ? "approve" : "deny", rule: `rule:${r.match}`, cap: u.cap || null, tier: r.tier };
    return { ...judge(u, run, policy), tier: 3 };
  });
  // The strictest part decides: a deny beats a wait, a wait beats an approval.
  const worst = ds.find((d) => d.decision === "deny") || ds.find((d) => d.decision === "pending");
  // An unattended-allow entry settles what would wait for the maintainer; a deny (Tier 0, a rule, a manifest) never yields.
  // Agent creation (sub_agent or nested provider CLI spawn-agent) is exempt from unattended-allow.
  const isAgentSpawn = worst?.cap === "spawn-agent" || units.some((u) => u.kind === "sub_agent" || u.cap === "spawn-agent" ||
    (u.kind === "command" && (u.unsafe || u.unparsed) && req.kind === "command" && spawnText(req.command, units)) ||
    (u.kind === "command" && runs(u.words).some((w) => SPAWN_AGENT.test(w.join(" ")) && !(u.c?.cap === "read" && providerInfoQuery(w)))));
  // A spawn the classifier could not name (a substitution) is still denied for a role whose rules deny spawning.
  if (isAgentSpawn && worst?.decision === "pending" && (KIT_RULES[run.role] || []).some((r) => r.match === "spawn-agent" && r.decision === "deny")) {
    return out("deny", "rule:spawn-agent");
  }
  if (worst?.decision === "pending" && ctx.unattended && !isAgentSpawn && !units.some((u, i) => u.escapes && ds[i].decision === "pending")) return out("approve", "unattended-allow", { cap: worst.cap, tier: 3 });
  // A wait that no standing allowance may settle (`held`): the line names a Tier 0 invariant, spawns an agent, or leaves the worktree.
  // The supervisor's `supervisor answer` refuses the same waits (supervisor-gates.mjs).
  const held = worst?.decision !== "pending" ? null : invariantText ? "invariant-text" : isAgentSpawn ? "agent-spawn" : units.some((u, i) => u.escapes && ds[i].decision === "pending") ? "escapes-worktree" : null;
  if (worst) return out(worst.decision, worst.rule, { cap: worst.cap, tier: worst.tier, ...(held ? { held } : {}) });
  return out("approve", [...new Set(ds.map((d) => d.rule))].join(" + "), { cap: ds[0].cap, tier: Math.max(...ds.map((d) => d.tier)) });
}

// Tier 3: one classified unit against the manifest and the role's capabilities: { decision, rule, cap }.
function judge(u, run, policy) {
  const { c } = u, out = (decision, rule, cap = null) => ({ decision, rule, cap });
  if (!c) return out("pending", needsRule(u));
  if ("apm" in c) {
    if (!c.apm) return out("pending", "needs:command/apm-flow");
    if (allows(c.apm, run.role)) return out("approve", `manifest:${c.apm.key}`);
    return out("deny", `manifest:${c.apm.key}`);
  }
  if (policy.caps.includes(c.cap)) return out("approve", `policy:${policy.policy}/${c.cap}`, c.cap);
  if (c.redirect) return out("pending", `policy:${policy.policy}/no-${c.cap}`, c.cap);
  if (FORBIDDEN_UNLESS_GRANTED.includes(c.cap)) return out("deny", `policy:${policy.policy}/no-${c.cap}`, c.cap);
  return out("pending", `policy:${policy.policy}/no-${c.cap}`, c.cap);
}
