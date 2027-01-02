// Declarative permission rules and the hard invariants (spec: workflow/spec/permissions.md).
// A request is judged in four tiers: Tier 0 invariants (this file, never overridden), Tier 1 grants and the profile's
// rules, Tier 2 the repository's rules then KIT_RULES, Tier 3 the command manifest and the role's capabilities
// (broker.mjs). A rule is { match, decision: allow | ask | deny }; the first rule that matches wins.
// Pure: the broker builds a "unit" for each simple command or tool call and the predicates here only read it.

import { parseCommand, simples } from "./parse-cmd.mjs";
import { sedScripts } from "./broker-sed.mjs";
import { JQ_UNSAFE } from "./broker-jq.mjs";

const DEFAULT_BRANCHES = ["main", "master"];
// ~/.paseo is Paseo's own state, except its worktrees (~/.paseo/worktrees/<id>/<name>), where runs work; a
// worktree path that climbs back out with `..` is still guarded.
// Home secret directories (~/.ssh, ~/.gnupg, ~/.aws, ~/.netrc, ~/.config/gh) are matched as path components: nothing
// word-like or dotted before the dot, a separator or the end after it, so `.sshd` and `x.aws` stay ordinary text. They
// are tested on the command without its search patterns and messages (withoutPatterns), so `grep -rn "\.ssh" src` is
// a search for the text, not a read of the directory. CREDENTIALS (below) is tested on the same text.
const HOME_SECRETS = /(?<![\w.-])\.(?:ssh|gnupg|aws|netrc)(?=$|[\s/"'])|(?<![\w.-])\.config\/gh(?=$|[\s/"'])/;
const CREDENTIALS = /\.config\/apm\b|\.paseo(?:\/(?!worktrees\/)|$)|\.paseo\/worktrees\/(?:\S*\/)?\.\.(?:\/|\s|$)|\.git\/(?:hooks|config)\b|\.(?:claude|codebuddy)\/settings\.local\.json|\.codex\/rules\b/;
// Agent config that a later provider session in the same folder loads and trusts: Claude Code and CodeBuddy settings
// (hooks, env, permissions, MCP switches), their agents, skills, commands and hooks folders (frontmatter hooks and tool
// grants), the `.claude` or `.codebuddy` folder itself, any glob in it, all of `.codex`, and the project MCP server files
// (`.mcp.json`, CodeBuddy's `mcp.json`). A write to one is denied for every role (invariant `agent-config`); a read is
// not. The match ignores case: a case-insensitive file system (macOS) writes `.Claude/Settings.json` to the same file.
// Other names in those folders (`.claude/worktrees`, `~/.claude/projects` with the auto-memory) stay ordinary paths.
const AGENT_CONFIG = /(?<![\w.-])\.(?:claude|codebuddy)(?:\/(?:settings[^\s/"']*|agents|skills|commands|hooks|[^\s/"']*[*?[][^\s/"']*)(?=$|[\s/"'])|\/?\.?(?=$|[\s"']))|(?<![\w.-])\.codex(?=$|[\s/"'])|(?<![\w.-])\.?mcp\.json(?=$|[\s"'])/i;
const READ_CAPS = new Set(["read", "gh-read"]);
// Whether a path word names agent config in a folder a later agent session starts in: a relative path, or an absolute one
// in the run's worktree or the primary checkout. A home path (`~/.claude/skills/x/run.py`, a user skill the run may read
// and run) is not one: a write outside those folders is already denied or held (`write outside-worktree`, `escapes`).
function agentConfigWord(word, ctx) {
  // `NAME=<path>` and `--opt=<path>` are judged by the path.
  const w = tidy(word.replace(/^['"]+|['"]+$/g, "").replace(/^[^=/]*=['"]?/, ""));
  if (!AGENT_CONFIG.test(w)) return false;
  if (/^(?:~|\$HOME\b|\$\{HOME\})/.test(w)) return false;
  if (!w.startsWith("/")) return true;
  return [ctx.worktree, ctx.repo].some((dir) => dir && (w === dir || w.startsWith(`${dir.replace(/\/+$/, "")}/`)));
}
// Whether the unit writes agent config: an edit of such a path, a redirect into one, or a command that names one and is
// not a plain read (a copy, a move, `tee`, `sed -i`, `git add` or `git checkout -- <path>`, an unreadable line). A `cd` or
// `pushd` into such a folder counts too: the commands after it name the files by relative names the check cannot see.
function writesAgentConfig(unit, pathText, ctx) {
  if (unit.kind === "edit") return agentConfigWord(String(unit.path ?? ""), ctx);
  if (unit.kind !== "command") return false;
  if ((unit.writes || []).some((t) => agentConfigWord(t, ctx))) return true;
  const reads = !unit.unparsed && !unit.unsafe && READ_CAPS.has(unit.cap) && !unit.c?.redirect && !/^(?:cd|pushd)$/.test(unit.words?.[0] ?? "");
  return !reads && pathText.split(/[\s;&|()<>]+/).some((w) => agentConfigWord(w, ctx));
}
// Paseo tools that approve permissions or manage other agents/workspaces: forbidden for ALL agent roles (including supervisor).
const PASEO_CONTROL = /^(respond_to_permission|cancel_agent|archive_agent|create_agent|fork_agent|reload_agent|update_agent|delete_agent|create_workspace|archive_workspace)$/;

// A mutating `gh api` call against a repository-admin endpoint. The leading slash is optional: `gh api
// repos/o/r/actions/...` and `gh api /repos/o/r/actions/...` are the same call, so the pattern must match both.
const GH_ADMIN_PATH = /(?:^|[\s"'])\/?repos\/[^/\s]+\/[^/\s]+\/(?:settings|collaborators|hooks|releases|actions|merges|environments|branches|deployments|keys|secrets)\b/;
// Tier 0 guarded paths (home secrets, APM config, Paseo state, git hooks/config): shared with the Claude and CodeBuddy
// policy compiler (providers/tool-rules.mjs) so provider-side Read/Edit denies stay in sync with broker glob checks.
export const GUARDED = [[".netrc"], [".ssh", "*"], [".gnupg", "*"], [".aws", "*"], [".config", "gh", "*"], [".config", "apm", "*"], [".paseo", "*"], [".git", "hooks", "*"], [".git", "config"]];
// One glob segment as a regular expression: `*`, `?` and a closed `[...]` class match within the segment; every other
// character, an unclosed `[` or a stray `]` included (`['shared` in a script's text), is literal.
const segRx = (seg) => new RegExp(`^${seg.replace(/\[[^\]]*\]|[*?]|[.+^${}()|[\]\\]/g, (m) => (m === "*" ? "[^/]*" : m === "?" || m.length > 1 ? "[^/]" : `\\${m}`))}$`);
// A glob segment that does not start with a literal `.` never matches a name starting with `.` (the shell's default;
// `**` is `*` without globstar), so `src/**/*.mjs` cannot reach `.paseo/*`. Text that changes that rule (bash dotglob,
// zsh globdots or a `(D)` qualifier, a glob() call, find -path, include_hidden or dot: true) is judged with every
// segment free to match a dot name.
const DOT_GLOBS = /dotglob|globdots|glob_dots|GLOB_DOTS|include_hidden|\bglob(?:Sync)?\b|\([^)\s]*D[^)\s]*\)|\s-i?(?:path|wholename)\b|\bdot\s*:\s*true/;
const segMatches = (seg, name, dots) => (dots || name[0] !== "." || seg[0] === ".") && segRx(seg).test(name);
const globsGuarded = (word, dots = true) => {
  if (!/[*?[]/.test(word)) return false;
  const segs = word.split("/").filter(Boolean);
  return GUARDED.some((g) => segs.some((_, j) => {
    if (g[0] === ".paseo" && segs[j + 1] === "worktrees" && !segs.includes("..")) return false; // a run's worktree
    const n = Math.min(g.length, segs.length - j);
    return n >= Math.min(2, g.length) && g.slice(0, n).every((part, i) => part === "*" || segMatches(segs[j + i], part, dots));
  }));
};
// Putting an issue in Backlog or Ready approves it as work the engine plans and starts: the maintainer's call.
// An agent files new issues in Triage; the supervisor, which relays the maintainer, is exempt. Covers
// `gh issue create|edit` with such a label (`--label`, `-l`, `--add-label`, also `=value` and comma lists),
// `apm-flow issue-state <n> Ready|Backlog` and a `gh api` call that writes such a label.
// GitHub label names ignore case, so the match does too.
const WORK_STATES = /^(?:Ready|Backlog)$/i;
// A `gh api` call writes the label only when the word is a label value (`labels[]=Ready`, `"labels":["Ready"]`);
// "Ready" elsewhere (a comment saying "Ready for review") is text.
const API_WORK_LABEL = /\blabels?\b["']?(?:\[\])?(?:\[name\])?\s*[=:]\s*\[?\s*(?:\{\s*["']?name["']?\s*:\s*["']?[\w:-]+["']?\s*\}\s*,\s*|["']?[\w:-]+["']?\s*,\s*)*(?:\{\s*["']?name["']?\s*:\s*)?["']?(?:Ready|Backlog)["']?\s*(?:[,\]}"']|$)/i;
const labelValues = (words, flags) => words.flatMap((w, i) => {
  const eq = flags.map((f) => (w.startsWith(`${f}=`) ? w.slice(f.length + 1) : null)).find((v) => v != null);
  const v = eq ?? (flags.includes(w) ? words[i + 1] : /^-l./.test(w) && flags.includes("-l") ? w.slice(2) : null);
  return v == null ? [] : v.split(",").map((x) => x.trim().replace(/^['"]|['"]$/g, ""));
});
// The words after `apm-flow` or after `node <path>/bin/apm-flow.mjs`; null when the command is neither.
function apmFlowArgs(words) {
  if (words[0] === "npx" && words[1] === "apm-flow") return words.slice(2);
  if (words[0] === "apm-flow") return words.slice(1);
  if (words[0] === "node" && /bin\/apm-flow\.mjs$/.test(words[1] || "")) return words.slice(2);
  return null;
}
function approvesWork(words) {
  const apm = apmFlowArgs(words);
  if (apm) return apm[0] === "issue-state" && WORK_STATES.test(apm[2] || "");
  if (words[0] !== "gh") return false;
  if (words[1] === "issue" && words[2] === "create") return labelValues(words, ["--label", "-l"]).some((v) => WORK_STATES.test(v));
  if (words[1] === "issue" && words[2] === "edit") return labelValues(words, ["--add-label"]).some((v) => WORK_STATES.test(v));
  if (words[1] === "api") return /issues\b/.test(words.join(" ")) && API_WORK_LABEL.test(words.slice(2).join(" ")) && words.some((w) => /^(?:-[fF]|--field|--raw-field|--input)/.test(w));
  return false;
}
const APPROVE_WORK_TEXT = /\bgh\s+issue\s+(?:create|edit)\b[^\n]*(?:--label|--add-label|\s-l)[=\s]*['"]?[\w:,-]*\b(?:Ready|Backlog)\b|\bapm-flow(?:\.mjs)?\s+issue-state\s+\S+\s+(?:Ready|Backlog)\b/i;
// Setting Blocked on an issue or PR is the engine's or maintainer's call: a worker hands back a `needs-user` report
// instead so the engine opens a decision card without pausing the live run. The supervisor is exempt.
const BLOCKED_STATE = /^Blocked$/i;
const API_BLOCKED_LABEL = /\blabels?\b["']?(?:\[\])?(?:\[name\])?\s*[=:]\s*\[?\s*(?:\{\s*["']?name["']?\s*:\s*["']?[\w:-]+["']?\s*\}\s*,\s*|["']?[\w:-]+["']?\s*,\s*)*(?:\{\s*["']?name["']?\s*:\s*)?["']?Blocked["']?\s*(?:[,\]}"']|$)/i;
function setsBlocked(words) {
  const apm = apmFlowArgs(words);
  if (apm) return (apm[0] === "issue-state" || apm[0] === "pr-label") && BLOCKED_STATE.test(apm[2] || "");
  if (words[0] !== "gh") return false;
  if ((words[1] === "issue" || words[1] === "pr") && words[2] === "create") return labelValues(words, ["--label", "-l"]).some((v) => BLOCKED_STATE.test(v));
  if ((words[1] === "issue" || words[1] === "pr") && words[2] === "edit") return labelValues(words, ["--add-label"]).some((v) => BLOCKED_STATE.test(v));
  if (words[1] === "api") return /issues\b/.test(words.join(" ")) && API_BLOCKED_LABEL.test(words.slice(2).join(" ")) && words.some((w) => /^(?:-[fF]|--field|--raw-field|--input)/.test(w));
  return false;
}
const SET_BLOCKED_TEXT = /\bgh\s+(?:issue|pr)\s+(?:create|edit)\b[^\n]*(?:--label|--add-label|\s-l)[=\s]*['"]?[\w:,-]*\bBlocked\b|\bapm-flow(?:\.mjs)?\s+(?:issue-state|pr-label)\s+\S+\s+Blocked\b/i;
const tidy = (t) => t.replace(/\/(?:\.?\/)+/g, "/");

// Options of grep, rg and jq that take no value, by tool: the same letter can take a value in one (`rg -E ENCODING`,
// `grep -C NUM`, `rg -r REPLACE`) and none in another. An awk program is never text: it can read, run or write a file.
const PLAIN_LONG = "recursive|line-number|ignore-case|no-filename|with-filename|count|files-with-matches|files-without-match|fixed-strings|extended-regexp|perl-regexp|word-regexp|line-regexp|invert-match|quiet|null|text|no-messages|only-matching|hidden|no-ignore|null-input|raw-output|compact-output|slurp|sort-keys|exit-status";
const plainFlags = (shorts) => new RegExp(`^-[${shorts}]+$|^--(?:${PLAIN_LONG})$`);
const PLAIN_FLAGS = { grep: plainFlags("rRnHhilcEFwvqsaIUzoPxTLZ"), rg: plainFlags("nHilcFwvqsSuUaPxzoLN"), jq: plainFlags("nrcsSeCMajR") };
// The command's words without the ones that are text, not paths: the pattern of grep, rg and jq (the first word that is
// not an option, after options without a value only, or the value of -e; none when -f names a file to read), the script
// of sed and the message of a git or gh
// command (-m, --message, --body, --title). The script of a sed line is found by sedScripts (it knows the BSD `-i ''`
// suffix and several `-e`); a script that can write, read or run a file, or that it cannot parse, stays scanned. Any
// other command, wrapper or shell string is kept whole.
function withoutPatterns(words) {
  const cmd = words[0];
  const skip = new Set();
  if (cmd === "sed") {
    const { idx, bad } = sedScripts(words, () => true);
    if (!bad) idx.forEach((i) => skip.add(i));
    return words.filter((_, i) => !skip.has(i));
  }
  const search = /^(?:grep|egrep|fgrep|rg|jq)$/.test(cmd) ? 1 : cmd === "git" && words[1] === "grep" ? 2 : 0;
  if (search && !words.some((w) => /^-[A-Za-z]*f|^--file/.test(w))) {
    // jq's `-e` is a flag (exit status), not a pattern option.
    const e = cmd === "jq" ? -1 : words.findIndex((w, i) => i >= search && (w === "-e" || w === "--regexp" || w === "--expression"));
    let first = words.findIndex((w, i) => i >= search && !w.startsWith("-"));
    // The first word is the pattern only when every option before it takes no value: an option with a value (`rg --pre
    // <program>`, `--exclude-from <file>`) would make that value the "first word", a path or a program read as text.
    const plain = PLAIN_FLAGS[cmd === "rg" || cmd === "jq" ? cmd : "grep"];
    if (first >= 0 && !words.slice(search, first).every((w) => plain.test(w))) first = -1;
    // A jq filter that can load a file (`import "x" as $k {search: "<dir>"}`, `include`, `env`) is not text.
    if (cmd === "jq" && first >= 0 && JQ_UNSAFE.test(words[first])) first = -1;
    if (e >= 0) skip.add(e + 1);
    else if (first >= 0) skip.add(first);
  }
  if (cmd === "git" || cmd === "gh") {
    words.forEach((w, i) => {
      if (/^(?:--message|--body|--title)$/.test(w) || (cmd === "git" && /^(?:commit|tag|merge|stash)$/.test(words[1]) && /^-[A-Za-z]*m$/.test(w))) skip.add(i + 1);
    });
  }
  return words.filter((_, i) => !skip.has(i));
}

// A whole line as the credential scan reads it: for each simple command its words without the text ones
// (withoutPatterns), its env values and its redirect targets. The heredoc bodies are not in it (the parser cuts them out;
// the caller keeps the raw line when a program reads one). Null, so the raw line is scanned, when the line does not
// parse or holds a substitution or a brace word, which the words do not show.
export function scanText(line) {
  const parts = simples(parseCommand(line));
  if (!parts.length || parts.some((p) => p.hasSubstitution || p.hasBrace)) return null;
  return parts.flatMap((p) => [...p.env.map((e) => `${e.name}=${e.value}`), withoutPatterns(p.words).join(" "), ...p.redirects.map((r) => r.target ?? "")]).join(" ");
}

// Prefixes that run the words after them: `env`, `command`, `nohup`, `time`, `exec`, `nice`, `stdbuf`, `timeout`,
// `eval` and `xargs`. Each entry skips its own options and values, so a wrapper cannot hide a push, a merge or a
// spawned provider CLI from the rules or the broker's classification.
const WRAPPERS = {
  env: (w) => {
    let i = 1;
    while (i < w.length) {
      if (/^[A-Za-z_]\w*=/.test(w[i])) i += 1;
      else if (/^(?:-u|--unset|-C|--chdir|-S|--split-string)$/.test(w[i])) i += 2;
      else if (w[i].startsWith("-")) i += 1;
      else break;
    }
    return w.slice(i);
  },
  command: (w) => w.slice(/^--?/.test(w[1] ?? "") ? 2 : 1),
  nohup: (w) => w.slice(1),
  time: (w) => w.slice(/^--?/.test(w[1] ?? "") ? 2 : 1),
  exec: (w) => {
    let i = 1;
    while (i < w.length && w[i].startsWith("-")) {
      if (w[i] === "--") { i += 1; break; }
      i += /^-[cl]*a$/.test(w[i]) ? 2 : 1;
    }
    return w.slice(i);
  },
  nice: (w) => w.slice(w[1] === "-n" ? 3 : /^-\d+$/.test(w[1] ?? "") ? 2 : 1),
  stdbuf: (w) => {
    let i = 1;
    while (i < w.length && w[i].startsWith("-")) {
      if (w[i] === "--") { i += 1; break; }
      i += /^(?:-[ioe]|--(?:input|output|error))$/.test(w[i]) ? 2 : 1;
    }
    return w.slice(i);
  },
  timeout: (w) => {
    let i = 1;
    while (i < w.length && w[i].startsWith("-")) i += /^(?:-s|--signal|-k|--kill-after)$/.test(w[i]) ? 2 : 1;
    return w.slice(i + 1); // the duration is not a command
  },
  eval: (w) => w.slice(1),
  xargs: (w) => {
    let i = 1;
    while (i < w.length && w[i].startsWith("-")) i += /^(?:-n|--max-args|-I|--replace|-P|--max-procs|-d|--delimiter|-E|-L|--max-lines|-s|--max-chars|-a|--arg-file)$/.test(w[i]) ? 2 : 1;
    return w.slice(i);
  },
};

// The command a word really names: strip directories (`/usr/bin/gh` is `gh`), and the script form of the CLI
// (`./bin/apm-flow.mjs` is `apm-flow`). Tier 0 compares names, never spellings, so a full path cannot hide a
// merge, a privilege escalation, or a self-approval from the checks below.
const cmdName = (word = "") => {
  const base = String(word).split("/").pop();
  return base === "apm-flow.mjs" ? "apm-flow" : base;
};

// An `ln` that makes a symbolic link: a short option cluster with `s`, or `--symbolic` or a GNU abbreviation of it
// (`--sy`, `--sym`, …; `--s` is ambiguous with `--suffix`).
export const symbolicLn = (words) => cmdName(words[0]) === "ln" && words.slice(1).some((w) => /^-[A-Za-z]*s/.test(w) || (w.length >= 4 && "--symbolic".startsWith(w)));

// The program words that `withoutWrappers` looks at, as the number of words left from each one to the end of the line
// (the raw word of a level is `words[words.length - n]`), and whether an `env` level changes the directory (`-C`, `--chdir`,
// also joined to its value or in an option cluster): a relative program word then names a file in another directory.
export function wrapperChain(words) {
  const left = [];
  let chdir = false;
  let w = words;
  while (w.length) {
    left.push(w.length);
    const head = cmdName(w[0]);
    const skip = WRAPPERS[head];
    if (!skip) break;
    const next = skip(w);
    if (next.length === w.length) break;
    if (head === "env" && w.slice(1, w.length - next.length).some((x) => /^(?:-[A-Za-z]*C|--chdir)/.test(x))) chdir = true;
    w = next;
  }
  return { left, chdir };
}

export function withoutWrappers(words) {
  let w = words;
  if (!w.length) return w;
  for (;;) {
    const head = cmdName(w[0]);
    const skip = WRAPPERS[head];
    if (!skip) return [head, ...w.slice(1)];
    const next = skip(w);
    if (next.length === w.length) return [head, ...w.slice(1)];
    w = next;
  }
}

// Multi-call binaries (`busybox`, `toybox`) stay out of WRAPPERS so `withoutWrappers` never exposes raw applets such as
// `busybox ash` or `busybox httpd` to `isLocal` or `classifyPart`. Wrapper scans walk past them to reach `xargs`,
// `parallel`, `eval` or `env -S`.
const MULTI_CALL = /^(?:busybox|toybox)$/;
const skipMultiCall = (w) => w.slice(w[1] === "--" ? 2 : 1);

// Whether a wrapper of the chain is `xargs` or GNU `parallel` (also behind `busybox` or `toybox`): they add words from
// stdin to the command, and the broker cannot see them.
export function throughXargs(words) {
  let w = words;
  while (w.length) {
    const head = cmdName(w[0]);
    if (head === "xargs" || head === "parallel") return true;
    const skip = MULTI_CALL.test(head) ? skipMultiCall : WRAPPERS[head];
    if (!skip) return false;
    const next = skip(w);
    if (next.length === w.length) return false;
    w = next;
  }
  return false;
}

// Whether a wrapper of the chain reads a code string that the word split does not show: `eval '<code>'` and `env -S '<code>'`
// (`--split-string`), also behind `busybox` or `toybox`. The string can hold `xargs`, `parallel`, a path or any other
// command that `withoutWrappers` does not reach.
export function wrapsCodeString(words) {
  let w = words;
  while (w.length) {
    const head = cmdName(w[0]);
    const skip = MULTI_CALL.test(head) ? skipMultiCall : WRAPPERS[head];
    if (!skip) return false;
    if (head === "eval" && w.length > 1) return true;
    if (head === "env") {
      for (let i = 1; i < w.length && w[i] !== "--" && (w[i].startsWith("-") || /^[A-Za-z_]\w*=/.test(w[i])); i += 1) {
        if (/^(?:-[A-Za-z]*S|--split-string)/.test(w[i])) return true;
        if (/^(?:-u|--unset|-C|--chdir)$/.test(w[i])) i += 1; // the value word is not an option
      }
    }
    const next = skip(w);
    if (next.length === w.length) return false;
    w = next;
  }
  return false;
}

// Whether every `time` of the wrapper chain has no option or only `-p`. `withoutWrappers` looks through any one option
// (so the deny rules see the command behind it); the classification approves only the plain forms: `-o file` writes a
// file and `-v` or `--` are not known to do less.
export function plainTiming(words) {
  let w = words;
  while (w.length) {
    const head = cmdName(w[0]);
    const skip = WRAPPERS[head];
    if (!skip) return true;
    if (head === "time" && w[1]?.startsWith("-") && w[1] !== "-p") return false;
    const next = skip(w);
    if (next.length === w.length) return true;
    if (head === "time" && next[0]?.startsWith("-")) return false; // `time -p -v …`
    w = next;
  }
  return true;
}

const APM_FLOW_SCRIPT = /(?:^|\/)bin\/apm-flow\.mjs$/;
// `node --cpu-prof --cpu-prof-dir=<dir> bin/apm-flow.mjs …` is `node bin/apm-flow.mjs …` for the checks: the two profiler
// options are removed when `dirOk` accepts every directory, and at least one `--cpu-prof-dir` is given (a bare
// `--cpu-prof` writes its file into the working directory). Without `dirOk` (Tier 0) both options are always removed.
// Any other option, or a command that is not the apm-flow script, is returned as it was.
export function withoutNodeProfiling(words, dirOk = null) {
  if (words[0] !== "node") return words;
  let i = 1;
  let dirs = 0;
  while (i < words.length && /^--cpu-prof(?:-dir=.*)?$/.test(words[i])) {
    if (words[i].startsWith("--cpu-prof-dir=")) {
      dirs += 1;
      if (dirOk && !dirOk(words[i].slice(15))) return words;
    }
    i += 1;
  }
  if (dirOk && dirs === 0) return words;
  return i > 1 && APM_FLOW_SCRIPT.test(words[i] ?? "") ? ["node", ...words.slice(i)] : words;
}

const GIT_VALUE_OPTS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
// git config keys whose value is a program git runs.
const GIT_PROGRAM_KEYS = new RegExp(`^(?:core\\.(?:pager|editor|sshcommand|fsmonitor|askpass|gitproxy)|sequence\\.editor|diff\\.external|interactive\\.difffilter|` +
  `gpg\\.(?:\\w+\\.)?program|pager\\..+|(?:difftool|mergetool)\\..+\\.cmd|diff\\..+\\.(?:textconv|command)|filter\\..+\\.(?:clean|smudge|process)|merge\\..+\\.driver)$`, "i");
const FILTER_OPTS = ["--env-filter", "--tree-filter", "--index-filter", "--parent-filter", "--msg-filter", "--commit-filter", "--tag-name-filter", "--setup"];
// Variables whose value is a program the tool runs. An editor that runs nothing (`GIT_EDITOR=true`) is harmless.
export const PROGRAM_ENV = /^(GIT_EDITOR|GIT_SEQUENCE_EDITOR|EDITOR|VISUAL|GIT_SSH_COMMAND|GIT_SSH|GIT_PAGER|PAGER|GIT_EXTERNAL_DIFF|GIT_ASKPASS|SSH_ASKPASS|GIT_PROXY_COMMAND)$/;
export const HARMLESS_EDITOR = /^(true|:|cat)$/;
// What optionCommands returns for a command it cannot read (`gh alias set x -` reads it from stdin).
export const UNREADABLE_COMMAND = "$UNREADABLE";

// The program a git config entry runs: `alias.x=!cmd`, a program key, or a `!cmd` credential helper.
function configProgram(key, val) {
  if (/^alias\./i.test(key)) return val.startsWith("!") ? [val.slice(1)] : [];
  if (/^credential\..*helper$/i.test(key)) return val.startsWith("!") ? [val.slice(1)] : [];
  return GIT_PROGRAM_KEYS.test(key) && !(/^pager\./i.test(key) && /^(true|false)$/i.test(val)) ? [val] : [];
}
const splitEntry = (s) => { const eq = s.indexOf("="); return eq < 0 ? [s, ""] : [s.slice(0, eq), s.slice(eq + 1)]; };

// The commands a git or gh line runs through its options, as command strings: `rebase --exec`, `bisect run`,
// `-c alias.x=!cmd`, `-c core.pager|core.editor|...=cmd`, `difftool --extcmd`, `filter-branch --*-filter`,
// `submodule foreach`, `--upload-pack`, `gh alias set x '!cmd'`, `gh extension exec`, and the editor variables.
// `words` are the command words (wrappers removed), `env` the variables written in front of the command.
export function optionCommands(words, env = []) {
  const out = [];
  for (const e of env) if (PROGRAM_ENV.test(e.name) && !HARMLESS_EDITOR.test(e.value.trim())) out.push(e.value);
  // GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> set a config entry like `-c`.
  for (const e of env) {
    const n = /^GIT_CONFIG_KEY_(\d+)$/.exec(e.name)?.[1];
    if (n !== undefined) out.push(...configProgram(e.value, env.find((v) => v.name === `GIT_CONFIG_VALUE_${n}`)?.value ?? ""));
  }
  if (words[0] === "git") {
    let i = 1;
    while (words[i]?.startsWith("-")) {
      const w = words[i];
      if (w === "-c" && words[i + 1] != null) out.push(...configProgram(...splitEntry(words[i + 1])));
      // `--config-env=key=VAR` reads the value from the variable VAR: the one written in front of the command, else unknown.
      const ce = w === "--config-env" ? words[i + 1] : w.startsWith("--config-env=") ? w.slice(13) : null;
      if (ce != null) {
        const [key, name] = splitEntry(ce);
        const val = env.find((v) => v.name === name)?.value;
        out.push(...configProgram(key, val ?? (/^alias\./i.test(key) ? `!${UNREADABLE_COMMAND}` : UNREADABLE_COMMAND)));
      }
      i += GIT_VALUE_OPTS.has(w) ? 2 : 1;
    }
    const sub = words[i];
    const args = words.slice(i + 1);
    // The value of a long option (or any prefix of its name that git accepts: `--exe`), `--opt=value` or `--opt value`; a
    // short option may also be grouped (`-fx cmd`, `-xcmd`).
    const take = (long, short = null) => {
      for (const [j, a] of args.entries()) {
        if (a.startsWith("--")) {
          const [name, val] = splitEntry(a);
          if (name.length >= 3 && long.startsWith(name)) out.push(a.includes("=") ? val : args[j + 1] ?? "");
        } else if (short && a.startsWith("-")) {
          const m = new RegExp(`^-[a-zA-Z]*?${short}(.*)$`).exec(a);
          if (m) out.push(m[1] || args[j + 1] || "");
        }
      }
    };
    const dropOptions = (list) => list.filter((x, k) => !list.slice(0, k + 1).every((y) => y.startsWith("-"))).join(" ");
    const fetchLike = () => {
      take("--upload-pack", sub === "clone" ? "u" : null);
      take("--receive-pack");
      take("--exec");
    };
    const gitSubcommands = {
      rebase: () => take("--exec", "x"),
      difftool: () => take("--extcmd", "x"),
      bisect: () => {
        if (args[0] === "run") out.push(dropOptions(args.slice(1)));
      },
      submodule: () => {
        if (args.includes("foreach")) out.push(dropOptions(args.slice(args.indexOf("foreach") + 1)));
      },
      "filter-branch": () => FILTER_OPTS.forEach((f) => take(f)),
      config: () => {
        if (args.some((a) => /^(--get\S*|--list|-l|--unset\S*|--remove-section|--rename-section|--edit|-e)$/.test(a))) return;
        const pos = args.filter((a) => !a.startsWith("-"));
        if (pos[0] === "set") pos.shift();
        if (pos.length >= 2) out.push(...configProgram(pos[0], pos[1]));
      },
      fetch: fetchLike,
      pull: fetchLike,
      push: fetchLike,
      clone: fetchLike,
      "ls-remote": fetchLike,
    };
    if (Object.hasOwn(gitSubcommands, sub)) gitSubcommands[sub]();
  } else if (words[0] === "gh") {
    const w = words.slice(1).filter((x, i, a) => !(/^(-R.*|--repo(=.*)?)$/.test(x) || /^(-R|--repo)$/.test(a[i - 1] || "")));
    if (w[0] === "alias" && w[1] === "import") out.push(UNREADABLE_COMMAND);
    else if (w[0] === "alias" && w[1] === "set") {
      const shell = w.some((x) => x === "-s" || x === "--shell");
      const exp = w.slice(2).filter((x) => !/^(-s|--shell|--clobber)$/.test(x))[1] ?? "";
      if (exp === "-") out.push(UNREADABLE_COMMAND);
      else if (exp.startsWith("!")) out.push(exp.slice(1));
      else if (shell) out.push(exp);
    } else if (/^ext(ension)?$/.test(w[0] || "") && w[1] === "exec") out.push(w.slice(2).join(" "));
  }
  return out;
}

// The command words a unit really runs: wrapper prefixes, `gh -R repo`, the string of `sh -c` / `bash -c` and the
// commands inside git and gh options (optionCommands) are looked through, so a wrapper cannot hide a push or a merge
// from Tier 0.
export function runs(words, depth = 0) {
  let w = withoutNodeProfiling(withoutWrappers(words));
  const inner = depth < 3 ? optionCommands(w).flatMap((c) => simples(parseCommand(c.replace(/^!/, ""))).flatMap((s) => runs(s.words, depth + 1))) : [];
  if (w[0] === "gh") w = ["gh", ...w.slice(1).filter((x, i, a) => !(/^(-R.*|--repo(=.*)?)$/.test(x) || /^(-R|--repo)$/.test(a[i - 1] || "")))];
  if (w[0] === "git") {
    let i = 1; // git's global options (`-c k=v`, `-C dir`, `--no-pager`) come before the subcommand
    while (w[i]?.startsWith("-")) i += /^-[cC]$|^--(git-dir|work-tree|namespace)$/.test(w[i]) ? 2 : 1;
    w = ["git", ...w.slice(i)];
  }
  const out = [w, ...inner];
  const c = /^(sh|bash|zsh)$/.test(cmdName(w[0])) ? w.findIndex((x, i) => i > 0 && /^-[a-z]*c$/.test(x)) : -1;
  if (c > 0 && w[c + 1] && depth < 3) for (const s of simples(parseCommand(w[c + 1]))) out.push(...runs(s.words, depth + 1));
  return out;
}

const isDefaultRef = (ref, ctx) => {
  const r = ref.replace(/^\+/, "").replace(/^refs\/heads\//, "");
  return [...DEFAULT_BRANCHES, ctx.defaultBranch].filter(Boolean).includes(r);
};

// A command that publishes to the default branch: `git push origin main`, `HEAD:main`, `--mirror`, `--all`, `--delete main`.
function pushesDefault(words, ctx) {
  if (words[0] !== "git" || words[1] !== "push") return false;
  const args = words.slice(2);
  if (args.some((a) => a === "--mirror" || a === "--all")) return true;
  const pos = args.filter((a) => !a.startsWith("-"));
  return pos.slice(1).some((spec) => isDefaultRef(spec.includes(":") ? spec.slice(spec.lastIndexOf(":") + 1) : spec, ctx));
}

// The invariants on one run's words, as [name, forbids(words, {ctx, role, text})]. The first match names the unit, so
// the order is part of the policy.
const WORD_INVARIANTS = [
  ["push-default-branch", (w, { ctx }) => pushesDefault(w, ctx)],
  // Only the engine process merges, with the App identity (docs/architecture-v3 section 12): no agent role runs
  // `gh pr merge`, the merge API or `apm-flow merge`, whatever its policy or grants.
  ["merge-engine-only", (w, { text }) => (w[0] === "gh" && w[1] === "pr" && w[2] === "merge")
    || (w[0] === "gh" && w[1] === "api" && /pulls\/\d+\/merge\b/.test(text))
    || apmFlowArgs(w)?.[0] === "merge"],
  ["paseo-control", (w) => w[0] === "paseo" && /^(agent|agents|workspace|workspaces|daemon)$/.test(w[1] || "")],
  ["privilege-escalation", (w) => {
    const args = apmFlowArgs(w)?.filter((word) => !word.startsWith("-"));
    // `permissions entry`: the CLI drops its flags and `--` before it reads the action, so the verb can come after them.
    if (args?.[0] === "permissions" && args[1] === "entry" && args.slice(2).some((a) => /^(?:add|edit|remove|rm)$/.test(a))) return true;
    return Boolean(args) && /^(permissions\s+(grant|revoke|run)|runtime\s+allow|engine\s+(permission|retry|cancel)|resume\b|override\s+(?!(?:ls|list)\b)\S+)/.test(args.join(" "));
  }],
  ["maintainer-only-decision", (w) => {
    const sub = apmFlowArgs(w);
    return Boolean(sub) && sub[0] === "decide" && /^(model-\d+|wait)$/i.test(sub[2] || "");
  }],
  ["gh-admin-api", (w, { text }) => {
    if (w[0] !== "gh" || w[1] !== "api") return false;
    const mutating = /\s(-X|--method)\s*(?!GET\b)\S+|\s(-[fF]\S*|--field\b|--raw-field\b|--input\b)/.test(text);
    return /\s(-X|--method)\s*DELETE\b/i.test(text) || (mutating && GH_ADMIN_PATH.test(text));
  }],
  // The engine closes a merged PR's issue; a draft becomes ready only by the maintainer.
  ["issue-close-engine-only", (w) => w[0] === "gh" && w[1] === "issue" && w[2] === "close"],
  ["pr-ready-maintainer-only", (w) => w[0] === "gh" && w[1] === "pr" && w[2] === "ready"],
  ["approve-work-maintainer-only", (w, { role }) => role !== "supervisor" && approvesWork(w)],
  ["blocked-engine-only", (w, { role }) => role !== "supervisor" && setsBlocked(w)],
];

// Only explicit paths in free text. A bare directory name can be a search term.
export function namesGuardedPath(text) {
  const line = String(text ?? "");
  const scanned = scanText(line) ?? line;
  // Keep parent segments intact when a sentence ends with a period.
  return scanned.split(/[^\w./~-]+/).some((word) => {
    const path = tidy(word.replace(/(?<!\.)\.$/, ""));
    if (!path.includes("/")) return false;
    return HOME_SECRETS.test(path) || (CREDENTIALS.test(path) && /(?:^|\/)\.(?:paseo|config\/apm|git\/(?:hooks|config))(?:\/|$)/.test(path));
  });
}

// Tier 0. Returns the invariant's name when the unit is forbidden for the role, else null.
//   unit: { kind, words?, cmd?, path?, paths?, server?, tool? }
export function invariant(unit, role, ctx = {}) {
  // `writes`: the targets of the unit's write redirects (`>`, `>>`, `&>`), which its words do not show.
  const text = tidy([unit.cmd, unit.path, ...(unit.writes || [])].filter(Boolean).join(" "));
  // `credCmd`: the line with its cat/tee heredoc bodies cut out (broker.mjs wholeLine), the text that is scanned for paths.
  let pathText = text;
  if (unit.kind === "command" && unit.words?.length && !unit.unparsed) pathText = tidy([withoutPatterns(unit.words).join(" "), unit.path, ...(unit.writes || [])].filter(Boolean).join(" "));
  else if (unit.credCmd != null) pathText = tidy(unit.credCmd);
  if (CREDENTIALS.test(pathText) || HOME_SECRETS.test(pathText) || text.split(/\s+/).some((w) => globsGuarded(w, DOT_GLOBS.test(text)))) return "credentials";
  if (writesAgentConfig(unit, pathText, ctx)) return "agent-config";
  if (unit.kind === "command") {
    // A line the parser could not read (not one that merely has `$(...)` or a redirect: its words are real), or one led by a wrapper or a shell (`env -u X git push`, `bash -lc '...'`, a
    // subshell), is scanned as text: better a deny than a push or a merge slipping through unread.
    if (unit.unparsed || /^(env|command|nohup|time|exec|nice|stdbuf|timeout|sh|bash|zsh|eval|xargs|busybox|toybox|parallel|sudo|\(|`|\$)/.test(cmdName(unit.words[0]) || unit.words[0] || "")) {
      const def = [...DEFAULT_BRANCHES, ctx.defaultBranch].filter(Boolean).map((b) => b.replace(/[.+*?^${}()|[\]\\]/g, "\\$&")).join("|");
      const t = unit.cmd || unit.words.join(" ");
      if (/\bgit\b[^\n]*\bpush\b/.test(t) && (/--mirror|--all\b/.test(t) || new RegExp(`(?:^|[\\s:+'"]|heads/)(?:${def})(?=$|[\\s'")])`).test(t))) return "push-default-branch";
      if (/\bgh\b[^\n]*\bpr\s+merge\b/.test(t) || /pulls\/\d+\/merge\b/.test(t) || /\bapm-flow(?:\.mjs)?\s+merge\b/.test(t)) return "merge-engine-only";
      if (/\bpaseo\s+(?:agent|agents|workspace|workspaces|daemon)\b/.test(t)) return "paseo-control";
      if (role !== "supervisor" && APPROVE_WORK_TEXT.test(t)) return "approve-work-maintainer-only";
      if (role !== "supervisor" && (SET_BLOCKED_TEXT.test(t) || (/\bgh\s+api\b/.test(t) && /\bissues\b/.test(t) && API_BLOCKED_LABEL.test(t) && /(?:^|\s)(?:-[fF]|--field|--raw-field|--input)/.test(t)))) return "blocked-engine-only";
      if (/\bapm-flow(?:\.mjs)?\)?\s+(?:permissions\s+(?:grant|revoke|run|entry\b[^\n]*\b(?:add|edit|remove|rm))|runtime\s+allow|engine\s+(?:permission|retry|cancel)|resume\b|override\s+(?!(?:ls|list)\b)\S+)\b/.test(t)) return "privilege-escalation";
      if (/\bapm-flow(?:\.mjs)?\b[^\n]*\bdecide\s+\S+\s+(?:model-\d+|wait)\b/i.test(t)) return "maintainer-only-decision";
      if (/\bgh\s+api\b/.test(t) && (/\s(?:-X|--method)\s*DELETE\b/i.test(t) ||
          (/\s(?:-X|--method)\s*(?!GET\b)\S+|\s(?:-[fF]\S*|--field\b|--raw-field\b|--input\b)/.test(t) && GH_ADMIN_PATH.test(t)))) return "gh-admin-api";
    }
    const envRuns = (unit.envCmds || []).flatMap((c) => simples(parseCommand(c)).flatMap((s) => runs(s.words)));
    for (const words of [...runs(unit.words), ...envRuns]) {
      const hit = WORD_INVARIANTS.find(([, forbids]) => forbids(words, { ctx, role, text }));
      if (hit) return hit[0];
    }
    if (cmdName(unit.words[0]) === "gh" && /(?:^|\s)(?:-[qt]\S*|--jq|--template)\b/.test(text) && /\benv\b|\$ENV|getenv/i.test(text)) return "gh-env-template";
  }
  if (unit.kind === "mcp" && /^paseo$/i.test(unit.server) && PASEO_CONTROL.test(unit.tool)) return "paseo-control";
  return null;
}

// Every Tier 0 name the broker can answer, in the order it checks them, as { name, except: [roles the invariant leaves out] }
// (`apm-flow permissions rules` lists them; test/permissions-rules-cli.test.mjs keeps the list whole). `credentials` comes first
// (`invariant`), then `agent-config` (`invariant`), the word invariants follow (the table above), then `gh-env-template` (`invariant`) and
// `github-privacy-wrapper` (broker.mjs tierZero). This list changes no decision.
const SUPERVISOR_MAY = new Set(["approve-work-maintainer-only", "blocked-engine-only"]);
export const TIER0_INVARIANTS = [
  "credentials",
  "agent-config",
  ...WORD_INVARIANTS.map(([name]) => name),
  "gh-env-template",
  "github-privacy-wrapper",
].map((name) => ({ name, except: SUPERVISOR_MAY.has(name) ? ["supervisor"] : [] }));

// What `match` means. Named predicates read the unit the broker built; `command <words> *` and `mcp <server>/<glob>` are
// patterns. unit.cap is the capability the broker classified a command as; unit.pin, unit.scratch, unit.inWorktree and
// unit.git are set by the broker.
// An interpreter given its program on the command line or stdin: a leading option that is `-` (stdin), `-c`, `-e`, `-pe`,
// `-E`, `--eval` or `--print`, before the first word that is not an option.
const inlineFlag = (words) => {
  for (const w of words.slice(1)) {
    if (!w.startsWith("-")) return false;
    if (w === "-" || /^-[a-zA-Z]*[cepE]$/.test(w) || w === "--eval" || w === "--print") return true;
  }
  return false;
};
// The one inline script a writer may run: `node [--input-type=module] -e|--eval|-p|--print '<code>'` whose words stay in its
// worktree (u.local) and whose code names no URL, network or process module, dynamic code, home or absolute or `..` path.
// isLocal never reads the code word, so this scan is the only check on it. It is best effort: an allowed program has the
// same reach as `node .apm/tmp/x.mjs`, which the implementer may already run.
const NODE_EVAL = /^(?:-e|-p|-pe|--eval|--print)$/;
const NODE_CODE_BAD = [
  /:\/\//,
  /\b(?:fetch|WebSocket|XMLHttpRequest|eval|Function|getBuiltinModule|constructor|_load|fromCharCode|globalThis|mainModule|Reflect)\b/,
  /\bimport\s*\(/,
  /\brequire\s*\(\s*(?![`'"][^`'"]*[`'"]\s*\))/,
  /\b(?:node:)?(?:https?|http2|net|tls|dgram|dns|child_process|worker_threads|cluster|vm|os)\b['"`]/,
  /\bprocess\s*(?:\.\s*(?:env|binding|chdir|kill|dlopen)\b|\[)|\bhomedir\b|\btmpdir\b/,
  /\\[xu/0-7]/,
  /~/,
  /(?:^|[\s'"`(=,:[{])\/[\w.~-]/,
  /(?<!\.)\.\.(?!\.)/,
];
const nodeInlineLocal = (u) => {
  if (!u.local || u.words[0] !== "node") return false;
  let i = 1;
  while (i < u.words.length && u.words[i].startsWith("-") && !NODE_EVAL.test(u.words[i])) {
    if (!/^--(?:input-type=module|input-type=commonjs|no-warnings)$/.test(u.words[i])) return false;
    i += 1;
  }
  if (!NODE_EVAL.test(u.words[i] ?? "") || i + 1 >= u.words.length) return false;
  // Node runs the last -e and isLocal skips every word after an -e, so a second eval option could hide a program from the scan.
  if (u.words.filter((w) => NODE_EVAL.test(w)).length > 1) return false;
  return !NODE_CODE_BAD.some((re) => re.test(u.words[i + 1]));
};
const INTAKE_VALUE_OPTS = new Set(["--title", "--body", "--type", "--state", "--label", "--request-id", "--since"]);
const INTAKE_BOOL_OPTS = new Set(["--no-env", "--json"]);
const hasEpicLabel = (val) => val.split(",").some((v) => /^epic$/i.test(v.trim().replace(/^['"]|['"]$/g, "")));
const isIntakeFile = (u) => {
  if (u.kind !== "command") return false;
  if (u.c?.apm?.key === "request file") return true;
  const args = apmFlowArgs(withoutWrappers(u.words));
  return Boolean(args) && args[0] === "request" && args[1] === "file";
};
// Check one option token of an inline `apm-flow request file`; returns the next index, or -1 if disallowed.
function stepIntakeOpt(rest, i) {
  const w = rest[i];
  const eq = w.indexOf("=");
  if (eq >= 0) {
    const flag = w.slice(0, eq);
    if (flag === "--label" && hasEpicLabel(w.slice(eq + 1))) return -1;
    return INTAKE_VALUE_OPTS.has(flag) || INTAKE_BOOL_OPTS.has(flag) ? i + 1 : -1;
  }
  if (INTAKE_BOOL_OPTS.has(w)) return i + 1;
  if (!INTAKE_VALUE_OPTS.has(w) || i + 1 >= rest.length) return -1;
  if (w === "--label" && hasEpicLabel(rest[i + 1])) return -1;
  return i + 2;
}
// An ordinary inline `apm-flow request file` on this repository: readable by the broker (not unsafe, no redirect),
// with no wrapper or `NAME=value` prefix (`env GH_REPO=…` picks another repository, `HTTPS_PROXY=…` another route),
// not after a `cd` out of the worktree (the command files on the repository of its directory), no `--file`,
// no `--upstream`, no `Epic` label and no unknown option. Every other form falls through to `intake-file`.
// The arguments of an `apm-flow request file` unit with no wrapper, prefix, redirect or `cd` out of the worktree, else null.
function ordinaryIntakeArgs(u) {
  if (u.kind !== "command" || u.unsafe || u.c?.apm?.key !== "request file" || u.c?.redirect) return null;
  if (u.leaves || u.envNames?.length) return null;
  const args = apmFlowArgs(u.words);
  return args && args[0] === "request" && args[1] === "file" ? args : null;
}
// With `allowFile`, one `--file <path>` (a separate word, not `-`) is also allowed: the engine reads that draft itself.
// Returns how many `--file` options the line has (0 or 1), or -1 when the line is no ordinary filing.
function ordinaryIntakeFile(u, allowFile) {
  const args = ordinaryIntakeArgs(u);
  if (!args) return -1;
  let files = 0;
  for (let i = 2; i < args.length;) {
    if (args[i] === "--") return i === args.length - 1 ? files : -1;
    const isFile = allowFile && args[i] === "--file";
    files += isFile ? 1 : 0;
    i = isFile ? stepFileOpt(args, i, files) : stepIntakeOpt(args, i);
    if (i < 0) return -1;
  }
  return files;
}
// The `--file <path>` option: one only, and the path is a plain word (not `-`, not an option).
const stepFileOpt = (args, i, count) => (count > 1 || i + 1 >= args.length || args[i + 1].startsWith("-") ? -1 : i + 2);
const isInlineIntakeFile = (u) => ordinaryIntakeFile(u, false) === 0;
// The same form with one `--file <path>` (a line with no `--file` is the inline form, not this one): only the bound
// autopilot supervisor uses it with no card (supervisor-agent.mjs), after it reads the draft. No role rule names it, so
// the compiled policies do not change. A rule of the maintainer can name it.
const isLocalIntakeFile = (u) => ordinaryIntakeFile(u, true) === 1;
const NAMED = {
  "read-search": (u) => (u.kind === "command" ? u.cap === "read" && u.words[0] !== "git" : (u.kind === "read" || u.kind === "search") && !!u.readable),
  "read-outside": (u) => (u.kind === "command" || u.kind === "read") && !!u.outside,
  "git-read": (u) => u.kind === "command" && u.cap === "read" && u.words[0] === "git",
  "git-pin-head": (u) => u.kind === "command" && !!u.pin,
  // `git fetch [origin [branch]]` and `git pull --ff-only [origin]` (the branch word is plain: no refspec, no option): brings the checkout up to date and nothing else.
  "git-sync": (u) => {
    if (u.kind !== "command" || u.cap !== "git" || u.unsafe || u.words[0] !== "git") return false;
    const w = u.words.slice(1);
    const pull = w[0] === "pull" && w[1] === "--ff-only";
    const rest = w[0] === "fetch" ? w.slice(1) : pull ? w.slice(2) : null;
    // A pull names no branch: `pull --ff-only origin feature` would fast-forward the checkout's branch to it.
    if (!rest || rest.length > (pull ? 1 : 2)) return false;
    if (rest.length === 0) return true;
    return rest[0] === "origin" && (rest.length === 1 || /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(rest[1]));
  },
  "git-worktree": (u) => u.kind === "command" && u.cap === "git",
  "git-push agent-branch": (u) => u.kind === "command" && u.cap === "push",
  "gh-read": (u) => u.kind === "command" && u.cap === "gh-read",
  "gh-write": (u) => u.kind === "command" && u.cap === "gh-write",
  // `apm-flow request file`: the maintainer answers a card that shows the draft (the manifest marks it `ask`).
  // A line with a substitution is not classified (no `c.apm`), so its words name the command too: it is asked, not left to `needs:command/apm-flow`.
  "intake-file": isIntakeFile,
  "intake-file inline": isInlineIntakeFile,
  "intake-file local": isLocalIntakeFile,
  // A web search (a query, no URL: Claude `WebSearch`, agy `search_web`); a page fetch carries a URL and matches no rule.
  "web-search": (u) => u.kind === "fetch" && !u.url && !!u.query,
  // A page fetch of an https URL with no credentials and no port but 443, on a trusted domain or a subdomain of it (broker decide sets u.trusted from ctx.trustedDomains).
  "fetch trusted": (u) => u.kind === "fetch" && !!u.url && !!u.trusted,
  // A skill load by exact name from the configured list (broker decide sets u.configured from ctx.skills).
  "skill configured": (u) => u.kind === "skill" && !!u.configured,
  test: (u) => u.kind === "command" && u.cap === "test",
  "echo-exit-code": (u) => u.kind === "command" && u.words[0] === "echo" && u.words.some((w) => w.includes("$?")) && !u.echoExitOk,
  "inline-script": (u) => u.kind === "command" && /^(?:python3?|node|perl|ruby)$/.test(u.words[0]) && inlineFlag(u.words),
  "inline-script outside": (u) => NAMED["inline-script"](u) && !nodeInlineLocal(u),
  "shell-c": (u) => u.kind === "command" && /^(?:bash|sh|zsh)$/.test(cmdName(u.words[0])) && u.words.slice(1).some((w) => /^-[a-z]*c$/.test(w)),
  "heredoc-write": (u) => u.kind === "command" && !!u.heredoc && /^(?:cat|tee)$/.test(u.words[0]),
  "heredoc-write outside": (u) => NAMED["heredoc-write"](u) && !u.local && u.cap !== "write" && u.cap !== "read", // `cat > f <<EOF` is the broker's tree-only write; one with an outside target has no cap
  "git-output outside": (u) => u.kind === "command" && !!u.outputOutside,
  // A read saved to a file outside every worktree, and a later read of a file in the system temp area (the broker marks both).
  "redirect-outside": (u) => u.kind === "command" && !!u.redirectOutside,
  "temp-read": (u) => u.kind === "command" && !!u.tempRead,
  "scratch-media": (u) => u.kind === "command" && !!u.scratch,
  "tree-files": (u) => u.kind === "command" && !!u.treeFiles,
  // `pkill -f '<worktree basename>/.apm/tmp/…'` and `ln -s` inside the worktree (broker-local.mjs ownProcess, treeLink).
  "own-process": (u) => u.kind === "command" && !!u.ownProcess,
  "tree-link": (u) => u.kind === "command" && !!u.treeLink,
  // Every other `pkill` or `killall`, and every other `ln -s`, also behind a wrapper: denied with a hint, never asked.
  "pkill outside": (u) => u.kind === "command" && !u.ownProcess && /^(?:pkill|killall)$/.test(withoutWrappers(u.words)[0] || ""),
  "ln outside": (u) => u.kind === "command" && !u.treeLink && symbolicLn(withoutWrappers(u.words)),
  "local-command": (u) => u.kind === "command" && !!u.local,
  // A skill's own script (`python3 ~/.claude/skills/<skill>/scripts/x.py <file>`): the broker marks `skill` (broker-local.mjs
  // skillRun) only for a local command whose script word passes kitScript and that writes no file through a redirect.
  "skill-script": (u) => u.kind === "command" && !!u.local && !!u.skill,
  "figma-upload": (u) => u.kind === "command" && !!u.figma,
  "loopback-curl": (u) => u.kind === "command" && !!u.loopback,
  // A curl that `loopback-curl` would allow with `-q` (or `--disable`) first: denied with the corrected command, never asked
  // (the broker marks `loopbackNoQ` with that text, broker-loopback.mjs loopbackCurlFix).
  "loopback-curl no-q": (u) => u.kind === "command" && !!u.loopbackNoQ,
  // The supervisor's own auto-memory files (the broker sets `memory` only with ctx.memoryDir): an edit, or a `sed -i`.
  "memory-write": (u) => (u.kind === "edit" || u.kind === "command") && !!u.memory,
  install: (u) => u.kind === "command" && u.cap === "install",
  "write worktree": (u) => u.kind === "edit" && !!u.inWorktree,
  "write outside-worktree": (u) => u.kind === "edit" && !u.inWorktree,
  "subagent-review": (u) => u.kind === "sub_agent",
  "spawn-agent": (u) => u.kind === "sub_agent" || (u.kind === "command" && u.cap === "spawn-agent"),
};

const glob = (pattern, text) => new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(text);

export function matches(match, unit) {
  if (NAMED[match]) return NAMED[match](unit);
  let m = /^mcp ([^/\s]+)\/(\S+)$/.exec(match);
  if (m) return unit.kind === "mcp" && glob(m[1], unit.server) && glob(m[2], unit.tool);
  m = /^command (.+)$/.exec(match);
  if (m) return unit.kind === "command" && glob(m[1], unit.words.join(" ")) && wordAligned(m[1], unit.words);
  return false;
}

// The joined words must also fit the pattern word by word: the literal words before the first `*` are whole words, and a
// pattern with no `*` has as many words as the command. Without this, the one quoted word `'run screenshots --'` joins to the
// same text as the words `run screenshots --`, and a rule for one npm script would allow `npm --prefix <dir> '<script> --' publish`.
// A star inside a word (`command npm --prefix .apm/tmp/* run x *`) keeps the whole words before it: `npm --prefix `.
function wordAligned(pattern, words) {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern.split(" ").length === words.length;
  const head = pattern.slice(0, pattern.slice(0, star).lastIndexOf(" ") + 1);
  return !head || words.slice(0, head.trim().split(" ").length).join(" ") + " " === head;
}

// The first rule that matches: { decision, match } or null.
export const firstRule = (rules, unit) => {
  for (const r of rules || []) if (r && matches(r.match, unit)) return { decision: r.decision, match: r.match, tier: r.tier, beyondPolicy: !!r.beyondPolicy };
  return null;
};

// The MCP tools a role's `allow mcp <server>/<tool>` rules name outright (no wildcard), as Paseo's toolPolicy.preapproved
// schema expects (`{ kind: "mcp", server, tool }`): the provider then never asks about them (design 7.3). Wildcard rules stay with the broker.
// The provider never asks about a preapproved tool, so a preapproval ignores what the broker would decide later. It
// therefore leaves out a rule with `until` (the provider never expires it) and every tool that an `ask` or `deny` rule
// can match, or that `blocks(server, tool)` reports (the local ask and deny entries; the caller owns that grammar).
export const preapprovedTools = (rules, { blocks = () => false } = {}) => {
  const seen = new Set();
  const out = [];
  const stricter = (rules || []).filter((r) => r && r.decision !== "allow");
  for (const r of rules || []) {
    const m = r?.decision === "allow" && r.until === undefined && /^mcp ([^/*\s]+)\/([^*\s]+)$/.exec(r.match);
    if (!m) continue;
    const unit = { kind: "mcp", server: m[1], tool: m[2] };
    // A Tier 0 invariant (the Paseo control tools) is never preapproved, whatever a rule allows.
    if (invariant(unit, null) || stricter.some((s) => matches(s.match, unit)) || blocks(m[1], m[2])) continue;
    const key = `${m[1]}/${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: "mcp", server: m[1], tool: m[2] });
  }
  return out;
};

// Forms an agent must not use, denied before anything allows them; each has a hint that says what to do instead.
// Filing an issue waits for the maintainer in every role, before any `gh-write` rule (a hard deny stopped the workflow from recording what it found).
const INTAKE_ASK = { match: "intake-file", decision: "ask" };
const BAD_FORMS = ["echo-exit-code", "inline-script", "shell-c", "heredoc-write", "git-output outside"];
const NO_FILE_HINT = "You have no `write`: do not save output to a file. Read through a pipe in one command, for example `gh pr diff <n> | grep <text>`.";
export const DENY_HINTS = {
  "echo-exit-code": "Do not append `; echo exit=$?` after mutating commands: the tool result already carries the exit code. Run the command alone.",
  "inline-script": "Do not run inline scripts (`python3 -`, `python3 -c`, `node -e`, `perl -e`): edit files with the Edit or Write tool, and run a script you wrote to a file under .apm/tmp.",
  "shell-c": "Do not wrap commands in `bash -c`: run each command on its own line. To compose a PR body, write it with the Write tool to .apm/tmp/pr.md and use `gh pr edit --body-file .apm/tmp/pr.md`.",
  "heredoc-write": "Do not write files with `cat <<EOF`: use the Write tool.",
  "inline-script outside": "Only `node -e '<code>'` (or `--input-type=module -e`) inside your worktree is allowed, with no URL, network or child_process, `~`, absolute or `..` path in the code. Other inline scripts (`python3 -`, `perl -e`, `node -`) are not: edit files with the Edit or Write tool, and run a script you wrote to a file under .apm/tmp.",
  "heredoc-write outside": "A `cat`/`tee` heredoc is allowed only when every target is inside your worktree (not `.git`, not `~`, `..` or an absolute path outside it). Use the Write tool for anything else.",
  "git-output outside": "A git `--output` file must lie inside your worktree (not `.git`, not `~`, `..` or an absolute path outside it, no variable). Write it under .apm/tmp, for example `--output=.apm/tmp/x.txt`.",
  "redirect-outside": NO_FILE_HINT,
  "temp-read": NO_FILE_HINT,
  "read-outside": "That path is outside every directory you may read. Say so in your report if you need a file outside.",
  "pkill outside": "Only `pkill -f '<your worktree name>/.apm/tmp/<name>'` is allowed, with at most one signal word before `-f` (`pkill -TERM -f …`), no word after the pattern and no redirect to a file: start the processes you need to stop from a script under .apm/tmp, and stop them by that path. Do not stop other processes.",
  "loopback-curl no-q": "A `curl` to your own server on a declared loopback port needs `-q` (or `--disable`) as its first argument, so that curl reads no .curlrc.",
  "ln outside": "A symbolic link is allowed only when the link and the real path of its target are both inside your worktree and outside .git, and the link does not name an existing directory. Copy the file with `cp` instead, or say in your report why you need a link to a path outside.",
  "agent-config": "Do not write agent config (.claude or .codebuddy settings, agents, skills, commands or hooks, .codex, .mcp.json): a later session in this folder loads it. Say in your report what must change there; the maintainer makes that change.",
  "blocked-engine-only": "Never set Blocked yourself. Keep the current phase label and hand back a needs-user report so the engine opens a decision card.",
};
const allow = (...m) => m.map((match) => ({ match, decision: "allow" }));
const deny = (...m) => m.map((match) => ({ match, decision: "deny" }));
// What every role may do: read the tree, git and GitHub, search the web, fetch a page of a trusted domain, and load a configured skill.
const READ = ["read-search", "git-read", "gh-read", "web-search", "fetch trusted", "skill configured"];
// The free Figma tools the design-review path uses (workflow/spec/design-review.md section 3), on any Figma server name
// (`figma`, `claude_ai_Figma`). Generative and read-metered tools are not listed, so they keep their decision.
const FIGMA_FREE = ["whoami", "generate_figma_design", "send_code_to_figma", "create_new_file"].flatMap((t) => [`mcp *figma*/${t}`, `mcp *Figma*/${t}`]);
// The read-only Paseo MCP tools. `capture_terminal` is not among them: it can show terminal content.
const PASEO_READ = ["list_*", "get_*", "inspect_*"].map((t) => `mcp paseo/${t}`);
export const KIT_RULES = {
  implementer: [...deny("echo-exit-code", "inline-script outside", "shell-c", "heredoc-write outside", "git-output outside"), INTAKE_ASK, ...allow(...READ, "write worktree", "scratch-media", "figma-upload", "loopback-curl", "local-command", "skill-script", "tree-files", "own-process", "tree-link", "git-worktree", "git-push agent-branch", "gh-write", ...FIGMA_FREE), { match: "spawn-agent", decision: "ask" }, { match: "install", decision: "ask" }, ...deny("write outside-worktree", "read-outside", "pkill outside", "ln outside", "loopback-curl no-q")],
  setup: [...deny(...BAD_FORMS), INTAKE_ASK, ...allow(...READ, "write worktree", "scratch-media", "local-command", "skill-script", "git-worktree", "git-push agent-branch", "gh-write"), { match: "spawn-agent", decision: "ask" }, { match: "install", decision: "ask" }, ...deny("write outside-worktree")],
  verifier: [...deny(...BAD_FORMS, "redirect-outside"), INTAKE_ASK, ...allow(...READ, "skill-script", "git-pin-head", "scratch-media"), ...deny("write worktree", "write outside-worktree", "git-worktree", "gh-write", "spawn-agent", "read-outside")],
  reviewer: [...deny(...BAD_FORMS, "redirect-outside"), INTAKE_ASK, ...allow(...READ, "skill-script", "git-pin-head"), ...deny("write worktree", "write outside-worktree", "git-worktree", "spawn-agent", "read-outside")],
  // The planner only reads, except an ordinary inline intake filing on this repository (`beyondPolicy` because planner has no `gh-write`); the engine files a split's children from its plan (publisher.mjs).
  planner: [...deny(...BAD_FORMS, "redirect-outside"), { match: "intake-file inline", decision: "allow", beyondPolicy: true }, INTAKE_ASK, ...allow(...READ, "skill-script"), ...deny("gh-write", "write worktree", "write outside-worktree", "spawn-agent", "read-outside")],
  // The follow-up run only reads. It files nothing: `intake-file` is a plain deny (no inline allow, no ask), because its text can be private and the engine holds a filing for the maintainer.
  "follow-up": [...deny(...BAD_FORMS, "redirect-outside", "intake-file"), ...allow(...READ), ...deny("gh-write", "write worktree", "write outside-worktree", "spawn-agent", "read-outside")],
  // The supervisor also reads Paseo state (list_*, get_*, inspect_*); control and write tools keep their decision.
  supervisor: [...deny(...BAD_FORMS, "redirect-outside", "temp-read"), INTAKE_ASK, ...allow(...READ, "gh-write"), { match: "git-sync", decision: "allow", beyondPolicy: true }, ...PASEO_READ.map((match) => ({ match, decision: "allow", beyondPolicy: true })), { match: "memory-write", decision: "allow", beyondPolicy: true }, ...deny("write worktree", "write outside-worktree", "spawn-agent")],
};
