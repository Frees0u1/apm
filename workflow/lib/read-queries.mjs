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
