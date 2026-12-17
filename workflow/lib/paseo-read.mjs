// Paseo's read-only queries, one anchored pattern: version and help (`paseo help [cmd]`, `paseo [sub [sub]] --help`),
// `ls`/`status`, `inspect|logs <id>`, `plugin ls|list [id]`, `plugin logs <id>`, and the `ls` of each group that lists.
// Each takes only the output options: `--host`, `--home`, a follow option or any other leaves the form unclassified.
const OUT = "(?: (?:--json|-q|--quiet|--no-headers|--no-color|-o (?:table|json|yaml)|--format[ =](?:table|json|yaml)))*";
const ID = "[\\w][\\w.-]*";
export const PASEO_READ = new RegExp(
  `^paseo (?:(?:--version|-v)|help(?: [a-z]+){0,2}|(?:[a-z]+ ){0,2}(?:--help|-h)|(?:ls|status)${OUT}|(?:inspect|logs) ${ID}${OUT}` +
  `|plugin (?:ls|list)(?: ${ID})?${OUT}|plugin logs ${ID}${OUT}|(?:terminal|schedule|permit|project|provider|script|host) ls${OUT})$`,
);
