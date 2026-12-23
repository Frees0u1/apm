// Read-only queries of `paseo` and `npm`, each one anchored pattern. They take only the options named here: `--host`,
// `--home`, `--registry`, a follow option or any other leaves the form unclassified. A caller must also refuse them behind
// a wrapper (`env X=1 paseo ls`, `xargs`), which adds what the pattern never saw (`isQuery`).
const OUT = "(?: (?:--json|-q|--quiet|--no-headers|--no-color|-o (?:table|json|yaml)|--format[ =](?:table|json|yaml)))*";
const ID = "[\\w][\\w.-]*";
// The top-level commands of paseo: for any other first word the CLI may open a directory of that name as a project, even
// with `--help`, so `paseo docs --help` is no help form.
const COMMANDS = "host|ls|run|import|clone|attach|logs|stop|delete|send|inspect|wait|archive|onboard|start|hooks|status|restart|reload|pair|agent|daemon|hub|terminal|script|schedule|heartbeat|permit|provider|usage|plugin|speech|project|workspace|help";
// Version and help (`paseo help [cmd]`, `paseo <cmd> [sub] --help`), `ls`/`status`, `inspect|logs <id>`, `plugin ls|list [id]`,
// `plugin logs <id>`, and the `ls` of each group that lists.
export const PASEO_READ = new RegExp(
  `^paseo (?:(?:--version|-v|--help|-h)|help(?: [a-z]+){0,2}|(?:${COMMANDS})(?: [a-z]+)? (?:--help|-h)|(?:ls|status)${OUT}|(?:inspect|logs) ${ID}${OUT}` +
  `|plugin (?:ls|list)(?: ${ID})?${OUT}|plugin logs ${ID}${OUT}|(?:terminal|schedule|permit|project|provider|script|host) ls${OUT})$`,
);
// `npm view` asks the registry that `--registry` or the worktree's `.npmrc` names: only `--json`, a package name that
// is not an option, and (checked by the caller) an `.npmrc` equal to the default branch's.
export const NPM_VIEW = /^npm view (?:@\w[\w.-]*\/)?\w[\w.-]*(?:@[\w.^~<>=*-]+)?(?: [A-Za-z_][\w.[\]-]*)*(?: --json)?$/;
export const NPM_ROOT = /^npm root(?: -g| --global)?$/;
export const isQuery = (cmd) => PASEO_READ.test(cmd) || NPM_VIEW.test(cmd) || NPM_ROOT.test(cmd);

// A provider CLI asked only for its version or help: the bare provider name and exactly one such argument. A path
// (`./codex`) or a package runner (`npx codex`) is not this form: it may be any binary, or one that is downloaded.
const PROVIDER_NAME = /^(?:claude|codex|agy|antigravity|opencode|gemini|codebuddy|muse)$/;
// Option forms only: a bare `help` or `version` is a prompt or a directory for most of these CLIs (`claude help`, `opencode help`).
const PROVIDER_INFO_ARG = /^(?:--version|-V|--help|-h)$/;
export const providerInfoQuery = (words) => words.length === 2 && PROVIDER_NAME.test(words[0]) && PROVIDER_INFO_ARG.test(words[1]);

// A help or version lookup (spec: permissions.md, "The help rule"): the part's own words, the help flag last, and no word
// before it that the tool could read as a script, a target or a program. Everything that runs code for a word before
// the flag stays out: interpreters with a script, package runners, `make`, `just`, wrappers, `gh` extensions and aliases,
// a program given by a path. A flag before the help flag (`gh pr create --title --help`) is not the form: it may take
// the flag as its value.
const HELP_FLAG = /^(?:--help|-h)$/;
const SUB = /^[a-z][\w-]*$/;
const TOPIC = /^\w[\w.+-]*$/; // no leading `-`: `man -P sh` runs a pager program
const GH_BUILTIN = new Set(["agent-task", "alias", "api", "attestation", "auth", "browse", "cache", "codespace", "completion", "config", "extension", "gist", "gpg-key", "issue", "label", "org", "pr", "project", "release", "repo", "ruleset", "run", "search", "secret", "ssh-key", "status", "variable", "workflow"]);
// npm commands that run a script or a program: the word after them is not a help topic.
const NPM_RUNS = new Set(["run", "run-script", "rum", "urn", "exec", "x", "start", "stop", "restart", "test", "t", "tst", "init", "create", "innit", "explore"]);
// Programs that never take the generic `<tool> --help|--version` form: the ones with their own form, shells, wrappers and runners.
// A provider CLI is no entry: `providerInfoQuery` settles its `--help` and `--version` before this check.
const NOT_GENERIC = new Set(["git", "gh", "npm", "man", "node", "paseo", "apm-flow", "env", "xargs", "timeout", "nohup", "time", "exec", "eval", "sudo", "doas", "command", "builtin", "nice", "watch", "sh", "bash", "zsh", "dash", "ksh", "fish", "npx", "bunx", "pnpm", "yarn", "make", "just", "uv", "cargo", "python", "python3", "ruby", "perl", "deno", "bun", "php"]);
const allSubs = (ws, min, max) => ws.length >= min && ws.length <= max && ws.every((w) => SUB.test(w));
// Each form gets (rest, last, npmrcSame): the words after the program and the final word.
const HELP_FORMS = {
  git: (rest, last) => (rest[0] === "help" ? rest.length === 1 || allSubs(rest.slice(1), 1, 2) : HELP_FLAG.test(last) && (rest.length === 1 || allSubs(rest.slice(0, -1), 1, 2))),
  gh: (rest, last) => {
    if (rest[0] === "help") return rest.length === 1 || allSubs(rest.slice(1), 1, 3);
    if (rest.length === 1) return HELP_FLAG.test(last) || last === "--version";
    return HELP_FLAG.test(last) && GH_BUILTIN.has(rest[0]) && allSubs(rest.slice(0, -1), 1, 3);
  },
  // npm reads the registry of the worktree's `.npmrc` for its update check: `npmrcSame` is the worktree's equal to the default branch's.
  npm: (rest, last, npmrcSame) => {
    if (npmrcSame !== true) return false;
    if (rest[0] === "help") return rest.length === 2 && SUB.test(rest[1]);
    if (rest.length === 1) return HELP_FLAG.test(last) || ["-v", "--version"].includes(last);
    return rest.length === 2 && HELP_FLAG.test(last) && SUB.test(rest[0]) && !NPM_RUNS.has(rest[0]);
  },
  man: (rest) => rest.length <= 2 && rest.every((w) => TOPIC.test(w)) && (rest.length === 1 || /^\d\w*$/.test(rest[0])),
  node: (rest, last) => rest.length === 1 && (HELP_FLAG.test(last) || ["--version", "-v"].includes(last)),
};
export const helpQuery = (words, npmrcSame) => {
  if (words.length < 2 || words.includes("--")) return false;
  const [prog, ...rest] = words;
  const last = words[words.length - 1];
  if (Object.hasOwn(HELP_FORMS, prog)) return HELP_FORMS[prog](rest, last, npmrcSame);
  return rest.length === 1 && /^[a-z][\w.+-]*$/.test(prog) && !NOT_GENERIC.has(prog) && (last === "--help" || last === "--version");
};

// Commands checked to change nothing under `--dry-run`. Each entry is one anchored pattern over the part's own
// words plus the options that must be present. `--dry-run=false`, `--dry-run false`, `--no-dry-run`, `-- --dry-run` and
// any unlisted option or word do not match. `git clean --dry-run` removes nothing. `npm pack --dry-run` writes no tarball
// but still runs `prepack`, `prepare` and `postpack`, so `--ignore-scripts` is required. `apm-flow labels sync --dry-run`
// and `apm-flow audit --dry-run` skip every write (workflow/lib/ops.mjs).
export const DRY_RUN = [
  { name: "git clean", re: /^git clean(?: (?:-[dxXfq]+|--dry-run))*$/, need: ["--dry-run"] },
  // npm asks the registry of the worktree's `.npmrc` for its update check on every command, so a changed one keeps it a question.
  { name: "npm pack", re: /^npm pack(?: (?:--dry-run|--ignore-scripts|--json))*$/, need: ["--dry-run", "--ignore-scripts"], npmrc: true },
  { name: "apm-flow labels sync", re: /^apm-flow labels sync(?: (?:--dry-run|--prune))*$/, need: ["--dry-run"] },
  { name: "apm-flow audit", re: /^apm-flow audit(?: --dry-run)*$/, need: ["--dry-run"] },
];
// Whether a simple command is a listed one with `--dry-run`. It must be the part's own command (no wrapper, no `git -C`,
// no `NAME=value`, no substitution or brace), and no redirect may name a file: `2>&1` and `/dev/null` are fine.
// `npmrcSame` is the worktree's `.npmrc` equal to the default branch's, which the `npm` entry needs.
export const dryRunQuery = (part, npmrcSame) => {
  if (part.env.length || part.hasSubstitution || part.hasBrace || part.redirects.some((r) => r.target != null && r.target !== "/dev/null")) return false;
  return DRY_RUN.some((d) => (!d.npmrc || npmrcSame === true) && d.re.test(part.words.join(" ")) && d.need.every((o) => part.words.includes(o)));
};
