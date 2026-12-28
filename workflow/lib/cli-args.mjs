// Parses a command line once and never changes it. `FLAGS` (workflow/lib/cli-flags.mjs) is the table `checkArgs` in
// bin/cli.mjs uses: value arity comes from FLAGS["cmd sub"] || FLAGS[cmd], keyed by the first two tokens.
//
// Returns:
//   cmd, sub    the first two raw tokens (sub may be undefined or a flag; callers decide)
//   rest        argv after cmd and sub, raw
//   flags       Set of boolean flags present before `--`
//   values      Map of option name -> every value, in order (`--scan a --scan b`)
//   positional  tokens that are neither a known flag, nor an option value, nor the first `--`; cmd and sub included
//   tail        the raw tokens from the first `--` on, separator kept ([] when there is none)
// A token is a flag only when the table names it, so "- rule" or an unknown word stays positional. Everything after the
// first `--` is positional, even a value that starts with a dash.
export function parseArgs(argv, FLAGS = {}) {
  const [cmd, sub, ...rest] = argv;
  const allowed = FLAGS[`${cmd} ${argv[1]}`] || FLAGS[cmd] || {};
  const flags = new Set();
  const values = new Map();
  const positional = [];
  let end = argv.indexOf("--");
  // A literal ignored key can equal the separator. Keep the next separator intact.
  while (end > 0 && cmd === "follow-up" && sub === "missing" && argv[end - 1] === "--ignore") {
    end = argv.indexOf("--", end + 1);
  }
  if (end < 0) end = argv.length;
  for (let i = 0; i < end; i++) {
    const a = argv[i];
    if (i > 0 && Object.hasOwn(allowed, a)) {
      if (!allowed[a]) flags.add(a);
      else {
        if (!values.has(a)) values.set(a, []);
        values.get(a).push(argv[++i]);
      }
    } else positional.push(a);
  }
  positional.push(...argv.slice(end + 1));
  return { cmd, sub, rest, flags, values, positional, tail: argv.slice(end) };
}
