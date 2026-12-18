// The line without quoted text, which is data (a sed replacement, a commit message), not a command word: single-quoted
// text goes, and double-quoted text keeps only its `$(..)` and backtick parts, which run. An unterminated quote is kept.
export function unquoted(line) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === "\\") { out += line.slice(i, i + 2); i += 2; continue; }
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) { out += line.slice(i); break; }
      out += " "; i = end + 1; continue;
    }
    if (c !== '"') { out += c; i++; continue; }
    let j = i + 1;
    let kept = "";
    while (j < line.length && line[j] !== '"') {
      if (line[j] === "\\") { j += 2; continue; }
      if (line.startsWith("$(", j)) {
        let depth = 0;
        const from = j;
        for (; j < line.length; j++) {
          if (line[j] === "(") depth++;
          else if (line[j] === ")" && --depth === 0) { j++; break; }
        }
        kept += ` ${line.slice(from, j)} `;
      } else if (line[j] === "`") {
        const end = line.indexOf("`", j + 1);
        const stop = end < 0 ? line.length : end + 1;
        kept += ` ${line.slice(j, stop)} `;
        j = stop;
      } else j++;
    }
    if (j >= line.length) { out += line.slice(i); break; }
    out += ` ${kept} `; i = j + 1;
  }
  return out;
}
