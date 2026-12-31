// Finds every view and control site of the board client: the opening JSX tags of the interactive and view elements
// below, outside kit.tsx (where the primitives are defined). The feature-map test and the map's author both use it.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The elements that make a view or a control. One list: add a tag here and the test asks for a map entry per site.
export const CONTROL_TAGS = ["Btn", "IconButton", "Press", "Pressable", "Switch", "TextInput", "SettingInput", "PickRow", "MoreLink", "Tabs", "Segmented", "PercentSlider", "AnchoredMenu", "InfoTip", "IssueLink"];
export const VIEW_TAGS = ["Sheet"];
// A site's accessible-name source, first present wins.
const NAME_PROPS = ["a11y", "accessibilityLabel", "label", "title", "placeholder"];
export const UNLABELED = "(no label)";

// The end of the JSX tag whose props start at `start`: its closing `>` or `/>`, skipping any inside `{…}`, quotes or comments.
function tagEnd(src, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) { if (ch === quote && src[i - 1] !== "\\") quote = null; continue; }
    if (depth > 0 && src.startsWith("//", i)) { i = src.indexOf("\n", i); if (i === -1) return -1; continue; }
    if (depth > 0 && src.startsWith("/*", i)) { i = src.indexOf("*/", i) + 1; if (i === 0) return -1; continue; }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === ">" && depth === 0) return i;
  }
  return -1;
}

// `props` with the content of every `{…}` blanked, so a prop name inside a prop value (a `footer={<Btn label=… />}`) is not this tag's own prop.
function topLevel(props) {
  let depth = 0;
  let quote = null;
  let out = "";
  for (let i = 0; i < props.length; i++) {
    const ch = props[i];
    if (quote) { if (ch === quote && props[i - 1] !== "\\") quote = null; out += depth > 0 ? "_" : ch; continue; }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    if (ch === "{") depth++;
    out += depth > 0 && !(ch === "{" && depth === 1) ? "_" : ch;
    if (ch === "}") { depth--; if (depth === 0) out = out.slice(0, -1) + "}"; }
  }
  return out;
}

// The source text of prop `name` in `props`: a string literal's text, or the braces' content.
function propSource(props, name) {
  const m = new RegExp(`(?:^|\\s)${name}=`).exec(topLevel(props));
  if (!m) return null;
  const at = m.index + m[0].length;
  const open = props[at];
  if (open === '"' || open === "'") return open + props.slice(at + 1, props.indexOf(open, at + 1)) + open;
  if (open !== "{") return null;
  let depth = 0;
  let quote = null;
  for (let i = at; i < props.length; i++) {
    const ch = props[i];
    if (quote) { if (ch === quote && props[i - 1] !== "\\") quote = null; continue; }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return props.slice(at + 1, i).trim();
  }
  return null;
}

// What the map matches on: a string's text; a template's text before its first `${`; any other expression's source text.
export function matchOf(props) {
  for (const name of NAME_PROPS) {
    const src = propSource(props, name);
    if (src === null) continue;
    if (src.startsWith("`")) {
      const prefix = src.slice(1).split("${")[0].replace(/`$/, "");
      if (prefix) return prefix;
    } else if (/^(["']).*\1$/.test(src)) return src.slice(1, -1);
    return `{${src.replace(/\s+/g, " ")}}`;
  }
  return UNLABELED;
}

// Every site of the client under `root`: { file (relative to client/), tag, kind, component, match, line }.
export function scanClient(root) {
  const dir = join(root, "client");
  const tags = [...CONTROL_TAGS, ...VIEW_TAGS];
  const sites = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx") && f !== "kit.tsx").sort()) {
    const src = readFileSync(join(dir, file), "utf8");
    const components = [...src.matchAll(/^(?:export )?function ([A-Z]\w*)/gm)].map((m) => ({ at: m.index, name: m[1] }));
    for (const m of src.matchAll(new RegExp(`<(${tags.join("|")})(?=[\\s/>])`, "g"))) {
      const start = m.index + m[0].length;
      const end = tagEnd(src, start);
      if (end === -1) throw new Error(`${file}: unterminated <${m[1]}> tag`);
      const before = components.filter((c) => c.at < m.index).pop();
      sites.push({
        file,
        tag: m[1],
        kind: VIEW_TAGS.includes(m[1]) ? "view" : "control",
        component: before?.name ?? "",
        match: matchOf(src.slice(start, end)),
        line: src.slice(0, m.index).split("\n").length,
      });
    }
  }
  return sites;
}
