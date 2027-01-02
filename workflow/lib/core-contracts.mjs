// Core-contract diff check for PRs that require maintainer review before Autopilot approves them.
// The kit ships no repository-specific paths or test globs; each repository declares `coreContracts` in
// `.github/apm/config.yml`, and `approvePrGated` reads that declaration from the recorded `repo-base` commit.
import { createRequire } from "node:module";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";

export const CONTRACT_MARK = "contract: ";

// Kit default is empty: repositories declare their own protected paths in `coreContracts.paths`.
export const CORE_CONTRACT_FILES = Object.freeze([]);
export const DEFAULT_CORE_CONTRACTS = Object.freeze({
  paths: Object.freeze([]),
  tests: Object.freeze([]),
});

const SIMPLE_ESCAPES = Object.freeze({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0" });
const REGEX_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "typeof", "void", "delete",
  "await", "yield", "new", "else", "do",
]);
const CONDITION_KEYWORDS = new Set(["if", "while", "for", "with"]);

let cachedTs;
function loadTypeScript() {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = createRequire(import.meta.url)("typescript");
  } catch (err) {
    ignore("typescript is an optional devDependency; fall back to lexical scanner when absent", err);
    cachedTs = null;
  }
  return cachedTs;
}

export function normalizeRepoPath(filePath) {
  return String(filePath || "").replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

function matchesAnyGlob(filePath, globs) {
  const file = normalizeRepoPath(filePath);
  if (!file || !Array.isArray(globs) || globs.length === 0) return false;
  for (const raw of globs) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const glob = normalizeRepoPath(raw);
    if (glob && path.posix.matchesGlob(file, glob)) return true;
  }
  return false;
}

export function isCoreContractFile(filePath, paths = []) {
  return matchesAnyGlob(filePath, paths);
}

export function isContractTestFile(filePath, tests = []) {
  return matchesAnyGlob(filePath, tests);
}

function isWs(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

function isIdentStart(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function canPrecedeRegex(prevKind, prevValue) {
  if (!prevKind) return true;
  if (prevKind === "cond-close") return true;
  if (prevKind === "punct") return !(")]}".includes(prevValue));
  if (prevKind === "ident") return REGEX_PREV_KEYWORDS.has(prevValue);
  return false;
}

function decodeHexEscape(inner, i) {
  const next = inner[i];
  if (next === "x") {
    const hex = inner.slice(i + 1, i + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { ch: String.fromCharCode(parseInt(hex, 16)), nextIndex: i + 2 };
    return null;
  }
  if (next !== "u") return null;
  if (inner[i + 1] === "{") {
    const close = inner.indexOf("}", i + 2);
    const hex = close > i + 2 ? inner.slice(i + 2, close) : "";
    if (/^[0-9a-fA-F]+$/.test(hex)) return { ch: String.fromCodePoint(parseInt(hex, 16)), nextIndex: close };
    return null;
  }
  const hex = inner.slice(i + 1, i + 5);
  if (/^[0-9a-fA-F]{4}$/.test(hex)) return { ch: String.fromCharCode(parseInt(hex, 16)), nextIndex: i + 4 };
  return null;
}

function decodeStringLiteral(raw) {
  const inner = raw.slice(1, -1);
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\" || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[++i];
    if (Object.hasOwn(SIMPLE_ESCAPES, next)) {
      out += SIMPLE_ESCAPES[next];
    } else if (next === "\n") {
      continue;
    } else if (next === "\r") {
      if (inner[i + 1] === "\n") i++;
    } else {
      const decoded = decodeHexEscape(inner, i);
      if (decoded) {
        out += decoded.ch;
        i = decoded.nextIndex;
      } else {
        out += next;
      }
    }
  }
  return out;
}

function skipWsAndComments(src, pos) {
  let i = pos;
  const n = src.length;
  while (i < n) {
    if (isWs(src[i])) {
      i++;
    } else if (src[i] === "/" && src[i + 1] === "/") {
      i = skipLineComment(src, i);
    } else if (src[i] === "/" && src[i + 1] === "*") {
      i = skipBlockComment(src, i);
    } else {
      break;
    }
  }
  return i;
}

function skipLineComment(src, start) {
  let i = start + 2;
  while (i < src.length && src[i] !== "\n") i++;
  return i;
}

function skipBlockComment(src, start) {
  let i = start + 2;
  while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
  return i < src.length ? i + 2 : src.length;
}

function scanQuoted(src, start, quote) {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === quote) return i + 1;
    i++;
  }
  return src.length;
}

function scanRegex(src, start) {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[" && !inClass) inClass = true;
    else if (ch === "]" && inClass) inClass = false;
    else if (ch === "/" && !inClass) {
      i++;
      while (i < src.length && isIdentPart(src[i])) i++;
      return i;
    } else if (ch === "\n") {
      return i;
    }
    i++;
  }
  return src.length;
}

function scanTemplateSegment(src, start) {
  let i = start;
  while (i < src.length) {
    const tc = src[i];
    if (tc === "\\") {
      i += 2;
      continue;
    }
    if (tc === "$" && src[i + 1] === "{") return { kind: "expr", pos: i + 2 };
    if (tc === "`") return { kind: "end", pos: i + 1 };
    i++;
  }
  return { kind: "eof", pos: src.length };
}

function readFirstArgString(src, openParenIdx) {
  const start = skipWsAndComments(src, openParenIdx + 1);
  if (start >= src.length) return null;
  const quote = src[start];
  if (quote === '"' || quote === "'") {
    const end = scanQuoted(src, start, quote);
    if (end <= start + 1 || src[end - 1] !== quote) return null;
    return decodeStringLiteral(src.slice(start, end));
  }
  if (quote === "`") {
    const seg = scanTemplateSegment(src, start + 1);
    if (seg.kind === "end") return decodeStringLiteral(src.slice(start, seg.pos));
  }
  return null;
}

function recordBlock(blocks, name, block) {
  const list = blocks.get(name);
  if (list) list.push(block);
  else blocks.set(name, [block]);
}

function consumeTemplate(state, start) {
  const seg = scanTemplateSegment(state.src, start);
  state.i = seg.pos;
  if (seg.kind === "expr") {
    state.templateBraceStack.push(state.braceDepth);
    state.braceDepth++;
    state.prevKind = "punct";
    state.prevValue = "{";
  } else {
    state.prevKind = "string";
    state.prevValue = "`";
  }
}

function handleIdentifier(state) {
  const { src } = state;
  const start = state.i;
  state.i++;
  while (state.i < src.length && isIdentPart(src[state.i])) state.i++;
  const ident = src.slice(start, state.i);

  const atTopLevel = !state.activeTest && state.braceDepth === 0 && state.parenDepth === 0 && state.bracketDepth === 0;
  if (atTopLevel && ident === "test" && state.prevValue !== "." && state.prevValue !== "function") {
    const nextIdx = skipWsAndComments(src, state.i);
    if (src[nextIdx] === "(") {
      const name = readFirstArgString(src, nextIdx);
      if (typeof name === "string" && name.startsWith(CONTRACT_MARK)) {
        state.activeTest = { name, start, targetParenDepth: 0 };
      }
    }
  }
  state.prevKind = "ident";
  state.prevValue = ident;
}

function handleParenClose(state) {
  if (state.parenDepth > 0) state.parenDepth--;
  const isCondition = state.parenStack.pop() ?? false;
  if (state.activeTest && state.parenDepth === state.activeTest.targetParenDepth) {
    recordBlock(state.blocks, state.activeTest.name, state.src.slice(state.activeTest.start, state.i));
    state.activeTest = null;
  }
  state.prevKind = isCondition ? "cond-close" : "punct";
  state.prevValue = ")";
}

function handleDelimiter(state, ch) {
  state.i++;
  if (ch === "{") {
    state.braceDepth++;
  } else if (ch === "}") {
    if (state.braceDepth > 0) state.braceDepth--;
    if (state.templateBraceStack.length > 0 && state.templateBraceStack.at(-1) === state.braceDepth) {
      state.templateBraceStack.pop();
      consumeTemplate(state, state.i);
      return;
    }
  } else if (ch === "(") {
    state.parenStack.push(state.prevKind === "ident" && CONDITION_KEYWORDS.has(state.prevValue));
    state.parenDepth++;
  } else if (ch === ")") {
    handleParenClose(state);
    return;
  } else if (ch === "[") {
    state.bracketDepth++;
  } else if (ch === "]") {
    if (state.bracketDepth > 0) state.bracketDepth--;
  }
  state.prevKind = "punct";
  state.prevValue = ch;
}

function stepScanner(state) {
  const { src, i } = state;
  const ch = src[i];

  if (isWs(ch)) {
    state.i++;
  } else if (ch === "/" && src[i + 1] === "/") {
    state.i = skipLineComment(src, i);
  } else if (ch === "/" && src[i + 1] === "*") {
    state.i = skipBlockComment(src, i);
  } else if (ch === '"' || ch === "'") {
    state.i = scanQuoted(src, i, ch);
    state.prevKind = "string";
    state.prevValue = ch;
  } else if (ch === "`") {
    consumeTemplate(state, i + 1);
  } else if (ch === "/" && canPrecedeRegex(state.prevKind, state.prevValue)) {
    state.i = scanRegex(src, i);
    state.prevKind = "regex";
    state.prevValue = "/";
  } else if (isIdentStart(ch)) {
    handleIdentifier(state);
  } else if (ch >= "0" && ch <= "9") {
    state.i++;
    while (state.i < src.length && (isIdentPart(src[state.i]) || src[state.i] === ".")) state.i++;
    state.prevKind = "number";
    state.prevValue = "0";
  } else {
    handleDelimiter(state, ch);
  }
}

export function extractContractTestsFallback(source) {
  const src = String(source || "").replace(/\r\n/g, "\n");
  const state = {
    src,
    i: 0,
    braceDepth: 0,
    parenDepth: 0,
    bracketDepth: 0,
    parenStack: [],
    templateBraceStack: [],
    prevKind: null,
    prevValue: null,
    activeTest: null,
    blocks: new Map(),
  };

  while (state.i < src.length) stepScanner(state);
  if (state.activeTest) {
    recordBlock(state.blocks, state.activeTest.name, src.slice(state.activeTest.start));
  }
  return state.blocks;
}

function unwrapTopLevelTestCall(ts, stmt) {
  if (!ts.isExpressionStatement(stmt)) return null;
  let expr = stmt.expression;
  while (ts.isAwaitExpression(expr) || ts.isVoidExpression(expr)) {
    expr = expr.expression;
  }
  if (!ts.isCallExpression(expr)) return null;
  if (!ts.isIdentifier(expr.expression) || expr.expression.text !== "test") return null;
  return expr;
}

function extractContractTestsWithTs(ts, src, filePath) {
  const normalized = normalizeRepoPath(filePath || "file.ts");
  const kind = /\.[jt]sx$/i.test(normalized) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(normalized, src, ts.ScriptTarget.Latest, true, kind);
  const blocks = new Map();

  for (const stmt of sf.statements) {
    const call = unwrapTopLevelTestCall(ts, stmt);
    if (!call || call.arguments.length === 0) continue;
    const firstArg = call.arguments[0];
    if (!ts.isStringLiteral(firstArg) && !ts.isNoSubstitutionTemplateLiteral(firstArg)) continue;
    if (!firstArg.text.startsWith(CONTRACT_MARK)) continue;
    recordBlock(blocks, firstArg.text, src.slice(call.getStart(sf), call.getEnd()));
  }
  return blocks;
}

// Extracts top-level `test("contract: ...", ...)` blocks from JS/TS source text.
// Uses the TypeScript parser when available (falling back to the lexical scanner in dev-less installs).
// Returns a Map from contract test name to an array of exact block slices (normalized to LF).
export function extractContractTests(source, filePath = "file.ts") {
  const src = String(source || "").replace(/\r\n/g, "\n");
  const ts = loadTypeScript();
  if (ts) return extractContractTestsWithTs(ts, src, filePath);
  return extractContractTestsFallback(src);
}

function readSource(mapOrObj, filePath) {
  if (!mapOrObj) return undefined;
  if (typeof mapOrObj === "function") return mapOrObj(filePath);
  if (mapOrObj instanceof Map) return mapOrObj.get(filePath);
  return Object.hasOwn(mapOrObj, filePath) ? mapOrObj[filePath] : undefined;
}

function sameBlockMultiset(baseBlocks, headBlocks) {
  if (!headBlocks || baseBlocks.length > headBlocks.length) return false;
  const remaining = new Map();
  for (const b of headBlocks) remaining.set(b, (remaining.get(b) || 0) + 1);
  for (const b of baseBlocks) {
    const count = remaining.get(b) || 0;
    if (count <= 0) return false;
    remaining.set(b, count - 1);
  }
  return true;
}

function collectTestChanges(entry, baseText, headText, tests, changes) {
  const status = String(entry.status || "modified");
  if (status === "added" || status === "copied") return;

  const filename = normalizeRepoPath(entry.filename);
  const prevFilename = entry.previous_filename ? normalizeRepoPath(entry.previous_filename) : "";
  // A deleted or renamed file counts as removed at the head.
  const removedAtHead = status === "removed" || status === "renamed";
  const basePath = status === "renamed" ? prevFilename : filename;
  if (!basePath || !isContractTestFile(basePath, tests)) return;

  const baseTests = extractContractTests(readSource(baseText, basePath), basePath);
  if (baseTests.size === 0) return;

  const headTests = extractContractTests(removedAtHead ? "" : readSource(headText, filename), filename);
  for (const [name, baseBlocks] of baseTests.entries()) {
    if (!sameBlockMultiset(baseBlocks, headTests.get(name))) {
      changes.push({ kind: "test", file: basePath, name });
    }
  }
}

// Pure diff check for core contracts.
// `files` is the PR file list: `[{ filename, status, previous_filename? }]`.
// `baseText` and `headText` map repo-relative file paths to file contents (object, Map, or function).
// `paths` and `tests` are repository-relative glob lists from `coreContracts` in `.github/apm/config.yml`.
// Returns `[{ kind: "file" | "test", file, name }]`.
export function contractChanges({ files = [], baseText = {}, headText = {}, paths = [], tests = [] } = {}) {
  const changes = [];
  const seenFiles = new Set();

  for (const entry of Array.isArray(files) ? files : []) {
    if (!entry || typeof entry !== "object") continue;
    const filename = normalizeRepoPath(entry.filename);
    const prevFilename = entry.previous_filename ? normalizeRepoPath(entry.previous_filename) : "";

    for (const candidate of [prevFilename, filename]) {
      if (candidate && isCoreContractFile(candidate, paths) && !seenFiles.has(candidate)) {
        seenFiles.add(candidate);
        changes.push({ kind: "file", file: candidate, name: candidate });
      }
    }
    collectTestChanges(entry, baseText, headText, tests, changes);
  }

  return changes;
}
