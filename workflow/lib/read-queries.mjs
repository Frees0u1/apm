// Read-only queries of `paseo`, `npm`, `go`, `pip` and `uv`, each one anchored pattern or exact word check. They take
// only the options named here: `--host`, `--home`, `--registry`, `--index-url`, a follow option or any other leaves the
// form unclassified. A caller must also refuse them behind a wrapper (`env X=1 paseo ls`, `xargs`), which adds what the
// pattern never saw (`isQuery`).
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
const NPM_VIEW_PKG = /^(?:@\w[\w.-]*\/)?\w[\w.-]*(?:@[\w.^~<>=*-]+)?$/;
const NPM_VIEW_FIELD = /^[A-Za-z_][\w.[\]-]*$/;
export function npmViewQuery(words) {
  if (!Array.isArray(words) || words.length < 3 || words[0] !== "npm" || words[1] !== "view") return false;
  if (!NPM_VIEW_PKG.test(words[2])) return false;
  const end = words.length > 3 && words[words.length - 1] === "--json" ? words.length - 1 : words.length;
  return words.slice(3, end).every((w) => NPM_VIEW_FIELD.test(w));
}
export const NPM_ROOT = /^npm root(?: -g| --global)?$/;

// Read-only Go module registry queries: `go list -m -versions <module>` and `go list -m -json <module>@<version>`,
// with or without `-C <dir>` (checked by the caller to stay inside the worktree). Individual words are matched so one
// quoted argument cannot pass as several words. A module path must carry a host segment (at least one `/`) so the caller
// can verify the host against trusted module hosts and `permissions.trustedDomains` (default GOPROXY falls back to `direct`).
export const GO_MODULE_HOSTS = ["golang.org", "github.com", "gopkg.in", "google.golang.org", "go.uber.org", "k8s.io", "sigs.k8s.io", "cloud.google.com"];
const GO_MODULE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
const GO_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const goModuleHost = (w) => {
  if (!GO_MODULE.test(w) || w.includes("..")) return null;
  return w.slice(0, w.indexOf("/")).toLowerCase();
};
const goModuleVersionHost = (w) => {
  const parts = w.split("@");
  if (parts.length !== 2 || !GO_VERSION.test(parts[1]) || parts[1].includes("..")) return null;
  return goModuleHost(parts[0]);
};
export function goRegistryQuery(words) {
  if (!Array.isArray(words) || words[0] !== "go") return null;
  let dir = null;
  let rest;
  if (words[1] === "-C") {
    if (words.length < 4 || !words[2] || words[2].startsWith("-") || words[3] !== "list") return null;
    dir = words[2];
    rest = words.slice(4);
  } else if (words[1] === "list") {
    if (words[2] === "-C") {
      if (words.length < 4 || !words[3] || words[3].startsWith("-")) return null;
      dir = words[3];
      rest = words.slice(4);
    } else {
      rest = words.slice(2);
    }
  } else {
    return null;
  }
  if (rest.length !== 3 || rest[0] !== "-m") return null;
  if (rest[1] === "-versions") {
    const host = goModuleHost(rest[2]);
    return host ? { dir, host } : null;
  }
  if (rest[1] === "-json") {
    const host = goModuleVersionHost(rest[2]);
    return host ? { dir, host } : null;
  }
  return null;
}

// Read-only Python registry queries: `pip index versions <package>` and `uv pip index versions <package>`.
// Extra options (including `--index-url`, `--extra-index-url`, `-i` and `--find-links`) are refused.
// Returns "pip", "uv" or null.
const PY_PACKAGE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const isPyPackage = (w) => PY_PACKAGE.test(w) && !w.includes("..");
export function pyRegistryQuery(words) {
  if (!Array.isArray(words)) return null;
  if (words.length === 4 && words[0] === "pip" && words[1] === "index" && words[2] === "versions") return isPyPackage(words[3]) ? "pip" : null;
  if (words.length === 5 && words[0] === "uv" && words[1] === "pip" && words[2] === "index" && words[3] === "versions") return isPyPackage(words[4]) ? "uv" : null;
  return null;
}

export const isQuery = (cmd, words = null) =>
  PASEO_READ.test(cmd) || NPM_VIEW.test(cmd) || NPM_ROOT.test(cmd) || (Array.isArray(words) && (goRegistryQuery(words) !== null || pyRegistryQuery(words) !== null));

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
const allSubs = (ws, min, max) => ws.length >= min && ws.length <= max && ws.every((w) => SUB.test(w));
// Each form gets (rest, last, npmrcSame): the words after the program and the final word.
const HELP_FORMS = {
  // git turns only `git <sub> --help` (one subcommand) into `git help <sub>`; any other shape runs the subcommand (`git daemon x --help`).
  git: (rest, last) => {
    if (rest[0] === "help") return rest.length === 1 || allSubs(rest.slice(1), 1, 1);
    if (rest.length === 1) return HELP_FLAG.test(last);
    return rest.length === 2 && last === "--help" && SUB.test(rest[0]);
  },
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
  // No generic `<tool> --help`: yarn, pytest and mvn load project files from the branch before they read the flag.
  return Object.hasOwn(HELP_FORMS, prog) && HELP_FORMS[prog](rest, last, npmrcSame);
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
