import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";

function checkMap(map) {
  if (!YAML.isMap(map) || map.flow) throw new Error("Expected a block mapping");
}

// A block map can include the next section's comments in its range.
function endLine(value, line) {
  while (YAML.isMap(value) && !value.flow) value = value.items.at(-1).value;
  return line(value.range[1] - 1) + 1;
}

function removePair(lines, pair, line) {
  const key = line(pair.key.range[0]);
  const indent = lines[key].search(/\S/);
  let start = key;
  // YAML can attach the first comment to the mapping instead of its first key.
  while (start && lines[start - 1].trimStart().startsWith("#")) start--;
  const end = endLine(pair.value, line);
  const padding = new RegExp(`^ {0,${indent}}`);
  const block = lines.slice(start, end).map(s => s.replace(padding, ""));
  return { start, end, block, indent };
}

function insertBlock(map, block, line) {
  checkMap(map);
  const last = map.items.at(-1);
  const indent = line.indent(last.key);
  return { at: endLine(last.value, line), block: indentBlock(block, indent) };
}

function indentBlock(block, indent) {
  return block.map(s => s ? " ".repeat(indent) + s : s);
}

function ensureSection(lines, parent, { key, after }, block, line) {
  checkMap(parent);
  const section = parent.get(key, true);
  if (YAML.isMap(section)) return insertBlock(section, block, line);
  const sibling = section ? key : after;
  const pair = sibling ? parent.items.find(p => p.key.value === sibling) : parent.items.at(-1);
  const offset = pair.key.range[0];
  const indent = line.indent(pair.key);
  const at = section ? line(offset) + 1 : endLine(pair.value, line);
  if (section && !/^\s*[^:]+:\s*(?:#.*)?$/.test(lines[at - 1])) throw new Error("Expected an empty section");
  const body = indentBlock(block, indent + 2);
  if (!section) body.unshift(" ".repeat(indent) + key + ":");
  return { at, block: body };
}

export function spliceKey(text, doc, move, { source, oldKey, section, newKey }) {
  const map = doc.get(source, true);
  const pair = map?.items?.find(p => p.key.value === oldKey);
  const edited = doc.clone();
  const action = move(edited);
  if (!action) return null;
  checkMap(map);
  const parent = source === "dispatch" ? doc.get(source, true) : doc.contents;
  const target = parent.get(section, true);
  if (YAML.isMap(target)) checkMap(target);
  YAML.visit(pair, (_, node) => {
    if (node.anchor || YAML.isAlias(node)) throw new Error("Unsafe reference");
  });
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(newline);
  const line = offset => text.slice(0, offset).split(newline).length - 1;
  line.indent = node => lines[line(node.range[0])].search(/\S/);
  const { start, end, block, indent } = removePair(lines, pair, line);
  const key = line(pair.key.range[0]) - start;
  if (indent !== pair.key.range[0] - text.lastIndexOf("\n", pair.key.range[0] - 1) - 1 ||
      !block[key].startsWith(oldKey + ":")) throw new Error("Expected a plain key");
  block[key] = newKey + block[key].slice(oldKey.length);
  const comments = block.slice(0, key);
  let insertion;
  if (action === "move") {
    const after = parent === doc.contents ? source : null;
    insertion = ensureSection(lines, parent, { key: section, after }, block, line);
  } else if (source === "dispatch" && comments.length) {
    const header = parent.items.find(p => p.key.value === section);
    insertion = { at: line(header.key.range[0]), block: indentBlock(comments, indent) };
  }
  if (map.items.length === 1 && parent === doc.contents) {
    const header = doc.contents.items.find(p => p.value === map);
    const index = line(header.key.range[0]);
    const colon = header.key.range[1] - text.lastIndexOf("\n", header.key.range[0] - 1) - 1;
    lines[index] = lines[index].slice(0, colon) + lines[index].slice(colon).replace(/^:/, ": {}");
  }
  lines.splice(start, end - start);
  if (insertion) {
    const at = insertion.at >= end ? insertion.at - (end - start) : insertion.at;
    lines.splice(at, 0, ...insertion.block);
  }
  const next = lines.join(newline);
  if (!isDeepStrictEqual(YAML.parse(next), YAML.parse(String(edited)))) throw new Error("Data mismatch");
  return { action, next };
}
