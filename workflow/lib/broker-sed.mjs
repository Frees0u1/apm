// `sed -n` that only prints: options -n (required), -E, -r, -e, and a script of line or pattern ranges ending in `p`
// (`1,80p`, `/re/p`, `/a/,/b/p`, several joined by `;`). Any other script command (`w`, `e`, `r`, `s`) or option (-i,
// -f) is not a read. `scriptExpands(text)` says whether the shell would expand the script text.
const SED_ADDR = String.raw`(?:\d+|/(?:[^/\\]|\\.)*/)`;
const SED_PRINT = new RegExp(String.raw`^(?:\s*(?:${SED_ADDR}(?:\s*,\s*${SED_ADDR})?)?\s*p\s*)(?:;(?:\s*(?:${SED_ADDR}(?:\s*,\s*${SED_ADDR})?)?\s*p\s*))*;?$`);
export function sedPrint(words, scriptExpands) {
  if (words[0] !== "sed") return false;
  let quiet = false;
  let script = null;
  const rest = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (script === null && (w === "-e" || w === "--expression")) { script = words[++i] ?? ""; continue; }
    if (/^-[nEr]+$/.test(w)) { if (w.includes("n")) quiet = true; continue; }
    if (w === "--quiet" || w === "--silent") { quiet = true; continue; }
    if (w.startsWith("-")) return false;
    if (script === null) script = w;
    else rest.push(w);
  }
  return quiet && script !== null && !scriptExpands(script) && SED_PRINT.test(script.replace(ARITH_ZERO, "0"));
}
const ARITH_ZERO = /\$\(\([\w\s+\-*/%()<>=!&|^~?:,]*\)\)/g;
