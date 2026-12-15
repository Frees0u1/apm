// Read-only `awk` classifier for the permission broker (spec: workflow/spec/permissions.md).
// Allows regex alternation `|`, boolean `||`, and numeric comparisons `>`/`>=` outside output redirections, while
// rejecting `system`, `getline`, `>>`, `|&`, `print`/`printf` redirections, `close`, `fflush`, `ENVIRON`, `ARGV`,
// `ARGC`, `SYMTAB`, `PROCINFO`, `@`, `-f`, and `-v`.

const AWK_UNSAFE = /\bsystem\b|\bgetline\b|\bclose\b|\bfflush\b|\bENVIRON\b|\bARGV\b|\bARGC\b|\bSYMTAB\b|\bPROCINFO\b|@/;

function awkHasRedirect(program) {
  let stripped = "";
  let prevNonWs = "";
  for (let i = 0; i < program.length; i++) {
    const ch = program[i];
    if (ch === "#") {
      while (i < program.length && program[i] !== "\n") i++;
      if (i < program.length) { stripped += "\n"; prevNonWs = "\n"; }
      continue;
    }
    if (ch === '"') {
      stripped += " ";
      for (i++; i < program.length && program[i] !== '"'; i++) if (program[i] === "\\") i++;
      prevNonWs = '"';
      continue;
    }
    if (ch === "/" && (prevNonWs === "" || /[=(,!~&|?:;{}\n]/.test(prevNonWs))) {
      let j = i + 1;
      let closed = false;
      let inClass = false;
      let classStart = -1;
      for (; j < program.length && program[j] !== "\n"; j++) {
        if (program[j] === "\\") j++;
        else if (inClass) {
          const isLeading = j === classStart || (j === classStart + 1 && program[classStart] === "^");
          if (program[j] === "]" && !isLeading) inClass = false;
        } else if (program[j] === "[") {
          inClass = true;
          classStart = j + 1;
        } else if (program[j] === "/") { closed = true; break; }
      }
      if (closed) {
        stripped += " ";
        i = j;
        prevNonWs = "/";
        continue;
      }
    }
    stripped += ch;
    if (!/\s/.test(ch)) prevNonWs = ch;
  }
  if (/>>|\|&/.test(stripped)) return true;
  if (stripped.replace(/\|\|/g, "  ").includes("|")) return true;
  let inPrint = false;
  let depth = 0;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (!inPrint && (i === 0 || !/\w/.test(stripped[i - 1]))) {
      const m = /^print(?:f)?\b/.exec(stripped.slice(i));
      if (m) { inPrint = true; depth = 0; i += m[0].length - 1; continue; }
    }
    if (!inPrint) continue;
    if (ch === "(") depth++;
    else if (ch === ")") { if (depth > 0) depth--; }
    else if (depth === 0 && (ch === ";" || ch === "}" || ch === "\n")) inPrint = false;
    else if (depth === 0 && ch === ">") return true;
  }
  return false;
}

export function awkRead(words, literal, isReadable) {
  if (!/^(?:awk|gawk|mawk)$/.test(words[0] ?? "") || !literal) return false;
  let i = 1;
  if (words[i] === "-F") i += 2;
  else if (/^-F./.test(words[i] ?? "")) i += 1;
  const program = words[i];
  // A quoted word that starts with `-` is still an option (`awk '-f' x.awk`, `gawk '--exec=x'`, `'--load=x.so'`): refused.
  if (program == null || !literal[i] || program.startsWith("-") || AWK_UNSAFE.test(program) || awkHasRedirect(program)) return false;
  const files = words.slice(i + 1);
  return files.every((f) => !f.startsWith("-") && isReadable(f));
}
