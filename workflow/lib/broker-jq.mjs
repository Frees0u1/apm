// Read-only `jq` classifier for the permission broker (spec: workflow/spec/permissions.md).
// One program in a single- or double-quoted word the shell leaves as it is, options from a short list, and readable files.
// Not a read: `-f`/`--from-file`, `-L`, `--rawfile`, `--slurpfile`, `--seq`, `--stream`, any option not in the list, and a
// program that reaches the environment (`env`, `$ENV`), loads a module (`import`, `include`, `modulemeta`,
// `get_search_list`) or names a file or the program text itself (`input_filename`, `$__prog_args`, `$__loc__`).

const JQ_FLAGS = /^-[rcesnSMja]+$/;
const JQ_LONG = new Set(["--raw-output", "--compact-output", "--exit-status", "--slurp", "--null-input", "--sort-keys", "--monochrome-output", "--join-output", "--ascii-output", "--tab"]);
export const JQ_UNSAFE =/\benv\b|\$ENV\b|\bimport\b|\binclude\b|\bmodulemeta\b|\bget_search_list\b|\binput_filename\b|\$__prog_args\b|\$__loc__/;

export function jqRead(words, literal, isReadable) {
  if (words[0] !== "jq" || !literal) return false;
  let i = 1;
  for (; i < words.length; i++) {
    const w = words[i];
    if (JQ_FLAGS.test(w) || JQ_LONG.has(w)) continue;
    if (w === "--indent") { if (!/^[0-7]$/.test(words[i + 1] ?? "")) return false; i++; continue; }
    if (w === "--arg" || w === "--argjson") { if (words.length < i + 3 || !/^\w+$/.test(words[i + 1])) return false; i += 2; continue; }
    break;
  }
  const program = words[i];
  // The program may start with `-` only as a quoted word (`jq '-1'`): refused with the options.
  if (program == null || !literal[i] || program.startsWith("-") || JQ_UNSAFE.test(program)) return false;
  return words.slice(i + 1).every((f) => !f.startsWith("-") && isReadable(f));
}
