// Parsers for the config formats the provider adapters and the MCP inventory read: JSONC and a minimal TOML.
// Pure: no file system, process or provider imports, so adapters under workflow/lib/providers may use it.

// Strip // and /* */ comments and trailing commas from JSONC while keeping string literals intact.
export function stripJsonc(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  let inStr = false;
  let esc = false;

  while (i < n) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (esc) {
        esc = false;
      } else if (ch === "\\") {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }

  // Remove trailing commas before } or ] outside strings.
  let clean = "";
  inStr = false;
  esc = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inStr) {
      clean += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === "}" || out[k] === "]") continue;
    }
    clean += ch;
  }
  return clean;
}

export function parseJsonc(text, file = "<json>") {
  try {
    return JSON.parse(stripJsonc(text));
  } catch {
    // Never echo the parser's message: some Node versions quote the input.
    throw new Error(`${file}: invalid JSON`);
  }
}

// --- Minimal TOML parser for Codex config.toml ---

function stripTomlComment(line) {
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBasic) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false;
    } else if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function unescapeBasicString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== "\\" || i + 1 >= raw.length) {
      out += raw[i];
      continue;
    }
    const next = raw[++i];
    if (next === '"') out += '"';
    else if (next === "\\") out += "\\";
    else if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "u" && i + 4 < raw.length) {
      const hex = raw.slice(i + 1, i + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else {
        out += "\\u";
      }
    } else {
      out += next;
    }
  }
  return out;
}

function parseTomlKeyPath(raw) {
  const parts = [];
  let i = 0;
  const s = raw.trim();
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '"') {
      let j = i + 1;
      let esc = false;
      while (j < s.length) {
        if (esc) esc = false;
        else if (s[j] === "\\") esc = true;
        else if (s[j] === '"') break;
        j++;
      }
      if (j >= s.length) throw new Error(`unterminated quoted key: ${raw}`);
      parts.push(unescapeBasicString(s.slice(i + 1, j)));
      i = j + 1;
    } else if (s[i] === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new Error(`unterminated literal key: ${raw}`);
      parts.push(s.slice(i + 1, j));
      i = j + 1;
    } else {
      let j = i;
      while (j < s.length && s[j] !== "." && !/\s/.test(s[j])) j++;
      parts.push(s.slice(i, j));
      i = j;
    }
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i < s.length) {
      if (s[i] !== ".") throw new Error(`unexpected character in key: ${raw}`);
      i++;
    }
  }
  return parts;
}

function splitTopLevel(str, sep) {
  const parts = [];
  let cur = "";
  let depth = 0;
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inBasic) {
      cur += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      cur += ch;
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      cur += ch;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      cur += ch;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth++;
      cur += ch;
      continue;
    }
    if (ch === "]" || ch === "}") {
      depth--;
      cur += ch;
      continue;
    }
    if (ch === sep && depth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function findEquals(line) {
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inBasic) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false;
    } else if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "=") {
      return i;
    }
  }
  return -1;
}

function parseTomlValue(raw) {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith('"""') && s.endsWith('"""') && s.length >= 6) {
    return unescapeBasicString(s.slice(3, -3).replace(/^\r?\n/, ""));
  }
  if (s.startsWith("'''") && s.endsWith("'''") && s.length >= 6) {
    return s.slice(3, -3).replace(/^\r?\n/, "");
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return unescapeBasicString(s.slice(1, -1));
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1);
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d[\d_]*)?$/.test(s)) {
    return Number(s.replaceAll("_", ""));
  }
  if (/^(0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+)$/.test(s)) {
    return Number(s.replaceAll("_", ""));
  }
  // ISO 8601 TOML dates/datetimes/times (kept as raw string).
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(s) || /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) {
    return s;
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map((item) => parseTomlValue(item));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const entry of splitTopLevel(inner, ",")) {
      const eq = findEquals(entry);
      if (eq < 0) throw new Error("invalid inline table entry");
      const keys = parseTomlKeyPath(entry.slice(0, eq));
      const val = parseTomlValue(entry.slice(eq + 1));
      setNested(obj, keys, val);
    }
    return obj;
  }
  throw new Error("unsupported TOML value");
}

function setNested(root, keys, value) {
  let cur = root;
  for (let i = 0; i < keys.length - 1; i++) {
    const k = keys[i];
    if (!cur[k] || typeof cur[k] !== "object" || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[keys[keys.length - 1]] = value;
}

function ensureTable(root, keys) {
  let cur = root;
  for (const k of keys) {
    if (!cur[k] || typeof cur[k] !== "object") cur[k] = {};
    if (Array.isArray(cur[k])) cur = cur[k][cur[k].length - 1];
    else cur = cur[k];
  }
  return cur;
}

function bracketBalance(str) {
  let depth = 0;
  let inBasic = false;
  let inLiteral = false;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inBasic) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inBasic = false;
    } else if (inLiteral) {
      if (ch === "'") inLiteral = false;
    } else if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
    }
  }
  return depth;
}

export function parseToml(text, file = "<toml>") {
  const root = {};
  let current = root;
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const cleaned = stripTomlComment(lines[i]).trim();
    if (!cleaned) continue;

    if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
      const keys = parseTomlKeyPath(cleaned.slice(2, -2));
      if (!keys.length) throw new Error(`${file}:${i + 1}: empty array table header`);
      const parent = ensureTable(root, keys.slice(0, -1));
      const last = keys[keys.length - 1];
      if (!Array.isArray(parent[last])) parent[last] = [];
      const item = {};
      parent[last].push(item);
      current = item;
      continue;
    }

    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const keys = parseTomlKeyPath(cleaned.slice(1, -1));
      if (!keys.length) throw new Error(`${file}:${i + 1}: empty table header`);
      current = ensureTable(root, keys);
      continue;
    }

    const eq = findEquals(cleaned);
    if (eq < 0) throw new Error(`${file}:${i + 1}: expected key = value`);
    const keys = parseTomlKeyPath(cleaned.slice(0, eq));
    let valText = cleaned.slice(eq + 1).trim();

    // Support multi-line basic/literal strings ("""...""" and '''...''').
    if ((valText.startsWith('"""') && !(valText.length >= 6 && valText.endsWith('"""'))) ||
        (valText.startsWith("'''") && !(valText.length >= 6 && valText.endsWith("'''")))) {
      const delim = valText.slice(0, 3);
      const rawLine = lines[i];
      const rawEq = findEquals(rawLine);
      let acc = rawLine.slice(rawEq + 1).trimStart();
      while (i + 1 < lines.length) {
        i++;
        acc += "\n" + lines[i];
        const closeIdx = acc.indexOf(delim, 3);
        if (closeIdx >= 0) {
          valText = acc.slice(0, closeIdx + 3);
          break;
        }
      }
    } else {
      // Support multi-line arrays / inline tables.
      while (bracketBalance(valText) > 0 && i + 1 < lines.length) {
        i++;
        valText += " " + stripTomlComment(lines[i]).trim();
      }
    }

    try {
      setNested(current, keys, parseTomlValue(valText));
    } catch {
      // Fixed reason and line only: config text may hold secrets.
      throw new Error(`${file}:${i + 1}: unsupported or invalid TOML value`);
    }
  }

  return root;
}
