// Eva detector: complex functions with an uncovered branch (workflow/spec/report.md, "Coverage gaps").
// It parses source text and reads an lcov file that already exists. It runs no test, no coverage tool and no repository script,
// spawns no process, writes no file and makes no network call.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ignore } from "../../shared/ignore.mjs";
import { sampleId, validateSample } from "./sample.mjs";
import { REPO, SAFE_PATH, SHA } from "./snapshot.mjs";

export const DETECTOR_ID = "coverage-gaps";
export const MEASURE_VERSION = 1;
export const DETECTOR_VERSION = `1.0-cc${MEASURE_VERSION}`;
export const SAMPLE_CLASS = "complex-uncovered-branch";
export const DEFAULT_THRESHOLDS = { complexity: 10 };
export const DEFAULT_ROOTS = ["bin/", "scripts/", "server/", "shared/", "workflow/lib/"];
export const EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx"];

const MAX_DEPTH = 20;
const GENERATED = /@generated|DO NOT EDIT/;

// The reason a path is not a target, or null. Path rules only: the text check for generated files is in `generatedReason`.
export function pathExclusion(rel) {
  const parts = rel.split("/");
  if (parts.includes("node_modules")) return "node_modules";
  if (parts.includes("dist")) return "dist";
  if (parts.includes("build")) return "build";
  if (rel.startsWith("test/fixtures/") || rel.includes("/test/fixtures/")) return "fixtures";
  if (rel.endsWith(".min.js")) return "minified";
  return null;
}

const generatedReason = (text) => (text.split("\n", 5).some((l) => GENERATED.test(l)) ? "generated" : null);

const DIGITS = /^\d{1,15}$/;
const canonicalPath =(p) => typeof p === "string" && SAFE_PATH.test(p) && p.split("/").every((s) => s !== "" && s !== ".");

// Parses lcov text. `root` makes an absolute SF path relative. Returns { files: Map(path -> { da, brda }), ignored }.
// A bad line or an unsafe SF path is counted and skipped; the parser does not throw.
export function parseLcov(text, root = null) {
  const files = new Map();
  let ignored = 0;
  let cur = null; // { da: Set<line>, brda: Map("line:block:branch" -> { line, hits }) } or "skip"
  // `root` is one directory or a list (the path as given and its real path: Node writes the real path in SF).
  const roots = [].concat(root ?? []).map((r) => path.resolve(r));
  const relative = (abs) => {
    for (const r of roots) {
      const rel = path.relative(r, abs).split(path.sep).join("/");
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
    }
    return null;
  };
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(":");
    const tag = i < 0 ? line : line.slice(0, i);
    const val = i < 0 ? "" : line.slice(i + 1);
    if (tag === "SF") {
      const rel = path.isAbsolute(val) ? relative(path.resolve(val)) : val;
      if (rel && canonicalPath(rel)) {
        if (!files.has(rel)) files.set(rel, { da: new Set(), brda: new Map() });
        cur = files.get(rel);
      } else {
        cur = "skip";
        ignored++;
      }
    } else if (tag === "end_of_record") cur = null;
    else if (tag === "DA" || tag === "BRDA") {
      if (cur === null) {
        ignored++;
        continue;
      }
      if (cur === "skip") continue;
      const f = val.split(",");
      // A number is plain decimal digits: Number("") and Number("0x0") are 0 and would read as an uncovered branch.
      const ln = DIGITS.test(f[0]) ? Number(f[0]) : NaN;
      if (!Number.isSafeInteger(ln) || ln < 1) {
        ignored++;
      } else if (tag === "DA") cur.da.add(ln);
      else {
        const hits = f[3] === "-" ? 0 : DIGITS.test(f[3] ?? "") ? Number(f[3]) : NaN;
        if (f.length !== 4 || !Number.isSafeInteger(hits)) {
          ignored++;
          continue;
        }
        const key = `${ln}:${f[1]}:${f[2]}`;
        const old = cur.brda.get(key);
        cur.brda.set(key, { line: ln, hits: Math.max(hits, old?.hits ?? 0) });
      }
    }
    // FN, FNDA, FNF, FNH, LF, LH, BRF and BRH are not needed: the detector uses its own function ranges.
  }
  return { files, ignored };
}

const K = ts.SyntaxKind;
const FUNCTIONS = new Set([K.FunctionDeclaration, K.FunctionExpression, K.ArrowFunction, K.MethodDeclaration, K.Constructor, K.GetAccessor, K.SetAccessor]);
const LOGICAL = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
const BRANCHES = new Set([K.IfStatement, K.ConditionalExpression, K.CaseClause, K.ForStatement, K.ForInStatement, K.ForOfStatement, K.WhileStatement, K.DoStatement, K.CatchClause]);

const clean = (s) => String(s).replace(/[^\w.$#:-]/g, "_") || "anonymous";

function functionName(node) {
  const nameOf = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isPrivateIdentifier(n)) ? n.text : n ? "computed" : null);
  if (node.kind === K.Constructor) return `${className(node)}constructor`;
  if (node.kind === K.MethodDeclaration || node.kind === K.GetAccessor || node.kind === K.SetAccessor) return `${className(node)}${nameOf(node.name) ?? "anonymous"}`;
  if (node.name) return nameOf(node.name);
  const p = node.parent;
  if (p && ts.isVariableDeclaration(p)) return nameOf(p.name);
  if (p && (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))) return nameOf(p.name);
  // A callback is named after the function it is passed to, so a new callback elsewhere does not renumber it.
  if (p && ts.isCallExpression(p) && p.arguments.includes(node)) {
    const c = p.expression;
    return ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : "call";
  }
  return "anonymous";
}

function className(node) {
  const c = node.parent;
  return c && (ts.isClassDeclaration(c) || ts.isClassExpression(c)) && c.name ? `${c.name.text}.` : "";
}

// Cyclomatic complexity of each function: 1 plus one for each decision point. A nested function has its own count.
// Returns [{ symbol, start, end, cc }] with 1-based lines and unique symbols (a nested function is named `parent:name`; a repeat gets a numeric suffix in source order, as in `name#2`).
export function measureComplexity(text, file = "file.js") {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const out = [];
  const visit = (node, fn) => {
    let own = fn;
    if (FUNCTIONS.has(node.kind)) {
      own = { name: functionName(node), parent: fn, cc: 1, start: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, end: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1 };
      out.push(own);
    } else if (fn) {
      if (BRANCHES.has(node.kind)) fn.cc++;
      else if (node.kind === K.BinaryExpression && LOGICAL.has(node.operatorToken.kind)) fn.cc++;
    }
    ts.forEachChild(node, (c) => visit(c, own));
  };
  visit(sf, null);
  // A parent comes before its children in `out`, so its final symbol is known when a child needs it.
  const seen = new Map();
  const used = new Set();
  return out.map((f) => {
    const base = clean(f.parent ? `${f.parent.symbol}:${f.name}` : f.name);
    let n = seen.get(base) ?? 0;
    let symbol;
    do {
      n++;
      const suffix = n === 1 ? "" : `#${n}`;
      symbol = base.slice(0, 100 - suffix.length) + suffix; // the suffix fits inside the 100-character limit
    } while (used.has(symbol));
    seen.set(base, n);
    used.add(symbol);
    f.symbol = symbol;
    return { symbol, start: f.start, end: f.end, cc: f.cc };
  });
}

const lineCount = (text) => {
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
};

const isoAt = (now) => new Date(typeof now === "function" ? now() : now).toISOString();

// Pure core. files: [{ path, text }]. coverage: { revision, lcov } or null. Returns { samples, unknown, excluded }.
// `excluded` may be seeded with counts (the collector adds the files it skipped before it read them).
export function detectCoverageGaps({ repository, revision, files, coverage = null, thresholds = {}, now = Date.now, root = null, excluded: seed = {} } = {}) {
  if (typeof repository !== "string" || !REPO.test(repository)) throw new Error("repository must be owner/name");
  if (typeof revision !== "string" || !SHA.test(revision)) throw new Error("revision must be a git SHA");
  const threshold = thresholds.complexity ?? DEFAULT_THRESHOLDS.complexity;
  if (!Number.isSafeInteger(threshold) || threshold < 1) throw new Error("threshold must be a positive integer");
  const excluded = { ...seed };
  const bump = (o, k, n = 1) => {
    o[k] = (o[k] ?? 0) + n;
  };
  const unknown = { missing: 0, stale: 0, notInstrumented: 0 };

  let lcov = null;
  if (coverage && typeof coverage.lcov === "string") {
    lcov = parseLcov(coverage.lcov, root);
    if (lcov.ignored) bump(excluded, "lcov-path", lcov.ignored);
  }
  const stale = lcov !== null && coverage.revision !== revision;
  const at = isoAt(now);
  const samples = [];

  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!canonicalPath(f.path)) {
      bump(excluded, "unsafe-path");
      continue;
    }
    const why = pathExclusion(f.path) ?? generatedReason(f.text);
    if (why) {
      bump(excluded, why);
      continue;
    }
    const fns = measureComplexity(f.text, f.path);
    const complex = fns.filter((x) => x.cc >= threshold);
    if (!complex.length) continue;
    if (lcov === null) {
      unknown.missing += complex.length;
      continue;
    }
    if (stale) {
      unknown.stale += complex.length;
      continue;
    }
    const rec = lcov.files.get(f.path);
    if (!rec) {
      unknown.notInstrumented += complex.length;
      continue;
    }
    let maxLine = 0;
    for (const l of rec.da) if (l > maxLine) maxLine = l;
    const maxDa = maxLine;
    for (const b of rec.brda.values()) if (b.line > maxLine) maxLine = b.line;
    // Node writes a DA record for each source line, so the last DA line is the last line of the file (or one more, for a final empty line).
    // A file that grew or shrank after the coverage run has a different count, and its branch lines no longer match its functions.
    const lines = lineCount(f.text);
    if (maxLine > lines + 1 || (maxDa > 0 && maxDa !== lines && maxDa !== lines + 1)) {
      unknown.stale += complex.length;
      continue;
    }
    // A branch belongs to the innermost function that contains its line.
    const owner = (line) => fns.filter((x) => x.start <= line && line <= x.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    for (const fn of complex) {
      const own = [...rec.brda.values()].filter((b) => owner(b.line) === fn);
      const uncovered = own.filter((b) => b.hits === 0).length;
      if (!uncovered) continue;
      const rec2 = {
        v: "1.0",
        kind: "eva.sample",
        source: "unknown",
        domain: "unknown",
        size: "unknown",
        repository,
        detector: { id: DETECTOR_ID, version: DETECTOR_VERSION },
        class: SAMPLE_CLASS,
        target: { path: f.path, line: fn.start, symbol: fn.symbol },
        evidence: [`cc-${fn.cc}`, `branches-${own.length}`, `uncovered-${uncovered}`, `threshold-${threshold}`],
        observation: { at, revision },
        input: { kind: "eva.coverage", v: 1 },
      };
      rec2.id = sampleId(rec2);
      const v = validateSample(rec2);
      if (v.ok) samples.push(v.sample);
      else bump(excluded, "invalid-sample");
    }
  }
  samples.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { samples, unknown, excluded };
}

function listFiles(root, roots, depthLimit = MAX_DEPTH) {
  const out = [];
  const walk = (rel, depth) => {
    if (depth > depthLimit) return;
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) out.push({ rel: r, symlink: true });
      else if (e.isDirectory()) walk(r, depth + 1);
      else if (e.isFile() && EXTENSIONS.some((x) => e.name.endsWith(x))) out.push({ rel: r });
    }
  };
  for (const r of roots) walk(r.replace(/\/+$/, ""), 0);
  return out;
}

// The candidate files under `roots` as [{ path, text }], read in one sync pass with no shared budget (for replay in a clone).
// It applies the same rules as the collector: no symlink, a canonical path, a known extension, no excluded path, and a real
// path that stays inside the real root. Returns { files, root: [rootAbs, realRoot] }. Throws when the root does not resolve.
export function readRootFiles(root, roots = DEFAULT_ROOTS) {
  const rootAbs = path.resolve(root);
  const realRoot = fs.realpathSync(rootAbs);
  const files = [];
  for (const c of listFiles(rootAbs, roots)) {
    if (c.symlink || !canonicalPath(c.rel) || pathExclusion(c.rel)) continue;
    try {
      const abs = path.join(rootAbs, c.rel);
      const real = fs.realpathSync(abs);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) continue;
      files.push({ path: c.rel, text: fs.readFileSync(abs, "utf8") });
    } catch (e) {
      ignore("an unreadable file is skipped, as the collector counts it missing", e);
    }
  }
  return { files, root: [rootAbs, realRoot] };
}

// A collector for runCollectors. Every read goes through ctx.read, so the shared budget applies. It writes no file.
// options: { repository, revision, root, files?, roots?, coverageFile?, coverageRevision?, thresholds?, now? }
export function coverageGapsCollector(options = {}) {
  const { repository, revision, root = ".", files = null, roots = DEFAULT_ROOTS, coverageFile = null, coverageRevision = null, thresholds = {}, now = Date.now } = options;
  return {
    id: DETECTOR_ID,
    version: DETECTOR_VERSION,
    async run(ctx) {
      const rootAbs = path.resolve(root);
      let realRoot;
      try {
        realRoot = fs.realpathSync(rootAbs);
      } catch {
        throw new Error("root does not resolve");
      }
      const excluded = {};
      const bump = (k) => {
        excluded[k] = (excluded[k] ?? 0) + 1;
      };
      const candidates = files ? files.map((rel) => ({ rel })) : listFiles(rootAbs, roots);
      const loaded = [];
      for (const c of candidates) {
        if (ctx.signal.aborted) break;
        const ext = EXTENSIONS.some((x) => c.rel.endsWith(x));
        if (c.symlink || !canonicalPath(c.rel) || !ext) {
          bump(c.symlink ? "symlink" : !ext ? "extension" : "unsafe-path");
          continue;
        }
        const reason = pathExclusion(c.rel);
        if (reason) {
          bump(reason);
          continue;
        }
        const abs = path.join(rootAbs, c.rel);
        let real;
        try {
          real = fs.realpathSync(abs);
        } catch {
          ctx.coverage.missing++;
          continue;
        }
        if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
          bump("unsafe-path");
          continue;
        }
        const text = ctx.read(abs);
        if (text !== null) loaded.push({ path: c.rel, text });
      }
      let coverage = null;
      if (coverageFile) {
        const lcov = ctx.read(path.resolve(coverageFile));
        if (lcov !== null) coverage = { revision: coverageRevision, lcov };
      }
      const result = detectCoverageGaps({ repository, revision, files: loaded, coverage, thresholds, now, root: [rootAbs, realRoot], excluded });
      // Each sample is one record of the shared budget. A refused record makes the run partial: the list does not look complete.
      const kept = [];
      for (const s of result.samples) {
        if (!ctx.take()) break;
        kept.push(s);
      }
      return { ...result, samples: kept };
    },
  };
}
