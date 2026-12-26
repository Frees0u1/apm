// Lists the exports that no other tracked source imports: `npm run unused-exports`.
// test/scans/unused-exports-ratchet.test.mjs pins the count so it can go down, never up.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tseslint from "typescript-eslint";

const SOURCE_GLOBS = ["*.js", "*.mjs", "*.cjs", "*.ts", "*.tsx", "*.mts"];
const EXTENSIONS = [".mjs", ".js", ".cjs", ".ts", ".tsx", ".mts"];
// The plugin entry files and the ESLint config are loaded by an outside host, not imported. The two web adapters stand in
// for the Paseo client packages: web/build.mjs aliases the package names to them.
const ENTRY = /(^|\/)(index\.[^/]+\.tsx?|eslint\.config\.mjs|web\/plugin-(client|ui)\.tsx)$/;
const SKIP_KEYS = new Set(["parent", "loc", "range", "tokens", "comments"]);
const ALL = Symbol("all");
// A declaration that stands for a runtime value, so a `.d.mts` entry for it needs an export in the paired `.mjs`.
const VALUE_DECLARATIONS = new Set(["VariableDeclaration", "TSDeclareFunction", "FunctionDeclaration", "ClassDeclaration"]);

const isDeclaration = (file) => /\.d\.m?ts$/.test(file);

function walk(node, parent, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const value = node[key];
    if (Array.isArray(value)) for (const item of value) walk(item, node, visit);
    else if (value && typeof value === "object") walk(value, node, visit);
  }
}

function patternNames(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === "Identifier") out.push({ name: pattern.name, node: pattern });
  else if (pattern.type === "ObjectPattern") for (const p of pattern.properties) patternNames(p.value ?? p.argument, out);
  else if (pattern.type === "ArrayPattern") for (const p of pattern.elements) patternNames(p, out);
  else if (pattern.type === "AssignmentPattern") patternNames(pattern.left, out);
  else if (pattern.type === "RestElement") patternNames(pattern.argument, out);
  return out;
}

const specifierName = (id) => (id.type === "Identifier" ? id.name : String(id.value));

// The names a file exports, with the line of each.
function exportsOf(ast) {
  const found = [];
  for (const node of ast.body) {
    if (node.type === "ExportDefaultDeclaration") {
      found.push({ name: "default", line: node.loc.start.line });
    } else if (node.type === "ExportNamedDeclaration") {
      const d = node.declaration;
      if (d) {
        if (d.type === "VariableDeclaration") {
          for (const decl of d.declarations) for (const n of patternNames(decl.id)) found.push({ name: n.name, line: n.node.loc.start.line, value: true });
        } else if (d.id) {
          found.push({ name: d.id.name, line: d.id.loc.start.line, value: VALUE_DECLARATIONS.has(d.type) });
        }
      }
      for (const s of node.specifiers) found.push({ name: specifierName(s.exported), line: s.loc.start.line });
    } else if (node.type === "ExportAllDeclaration" && node.exported) {
      found.push({ name: specifierName(node.exported), line: node.loc.start.line });
    }
  }
  return found;
}

// The relative module `spec` imported from `from`, as a tracked file, or null.
function resolveModule(from, spec, known) {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  const candidates = [base, ...EXTENSIONS.map((e) => base + e), ...EXTENSIONS.map((e) => `${base}/index${e}`)];
  const swap = { ".js": [".ts", ".tsx"], ".mjs": [".mts"] }[path.posix.extname(base)];
  if (swap) candidates.push(...swap.map((e) => base.slice(0, -path.posix.extname(base).length) + e));
  return candidates.find((c) => known.has(c) && !isDeclaration(c)) ?? null;
}

// A one-parameter arrow function that loads the module its parameter names: { prefix, suffix } around the argument, or null.
function loaderOf(fn, param) {
  let found = null;
  walk(fn.body, fn, (node) => {
    if (found) return;
    if (node.type === "ImportExpression" && node.source.type === "Identifier" && node.source.name === param) {
      found = { prefix: "", suffix: "" };
    } else if (node.type === "TemplateLiteral" && node.expressions.length === 1 && node.expressions[0].name === param && node.quasis[0].value.cooked.startsWith(".")) {
      found = { prefix: node.quasis[0].value.cooked, suffix: node.quasis[1].value.cooked };
    }
  });
  return found;
}

// The names the file uses from each module it imports: { file: Set<name | ALL> }.
function usesOf(file, ast, known, uses) {
  const use = (spec, name) => {
    const target = resolveModule(file, spec, known);
    if (!target) return;
    if (!uses.has(target)) uses.set(target, new Set());
    uses.get(target).add(name);
  };
  // Namespace imports: local name -> module. A member access names one export; any other use takes them all.
  const namespaces = new Map();
  for (const node of ast.body) {
    if (node.type === "ImportDeclaration") {
      for (const s of node.specifiers) {
        if (s.type === "ImportSpecifier") use(node.source.value, specifierName(s.imported));
        else if (s.type === "ImportDefaultSpecifier") use(node.source.value, "default");
        else namespaces.set(s.local.name, node.source.value);
      }
    } else if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source) {
      if (node.type === "ExportAllDeclaration") use(node.source.value, ALL);
      else for (const s of node.specifiers) use(node.source.value, specifierName(s.local));
    }
  }
  // A dynamic load names its module by a literal, by a top-level `const` string, or by a call of a loader helper
  // (`const lib = (name) => import(`../lib/${name}.mjs`)`, `const load = (file) => import(file)`).
  const parents = new Map();
  const strings = new Map();
  const loaders = new Map();
  walk(ast, null, (node, parent) => {
    parents.set(node, parent);
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier" || !node.init) return;
    if (node.init.type === "Literal" && typeof node.init.value === "string") strings.set(node.id.name, node.init.value);
    else if (node.init.type === "ArrowFunctionExpression" && node.init.params.length === 1 && node.init.params[0].type === "Identifier") {
      const loader = loaderOf(node.init, node.init.params[0].name);
      if (loader) loaders.set(node.id.name, loader);
    }
  });
  const literal = (n) => (n?.type === "Literal" && typeof n.value === "string" ? n.value : n?.type === "Identifier" ? strings.get(n.name) : undefined);
  // What a load expression takes from its module: the names it destructures or reads, else every export.
  const useLoaded = (spec, node) => {
    let cur = node;
    let p = parents.get(cur);
    while (["AwaitExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "ChainExpression"].includes(p?.type)) {
      cur = p;
      p = parents.get(cur);
    }
    if (p?.type === "VariableDeclarator" && p.init === cur && p.id.type === "ObjectPattern" && !p.id.properties.some((q) => q.type === "RestElement")) {
      for (const q of p.id.properties) use(spec, q.key.type === "Identifier" ? q.key.name : String(q.key.value));
    } else if (p?.type === "MemberExpression" && p.object === cur && !p.computed) use(spec, p.property.name);
    else use(spec, ALL);
  };
  walk(ast, null, (node, parent) => {
    if (node.type === "ImportExpression") {
      const spec = literal(node.source);
      if (spec !== undefined) useLoaded(spec, node);
    } else if (node.type === "CallExpression" && node.callee.type === "Identifier" && loaders.has(node.callee.name)) {
      const arg = literal(node.arguments[0]);
      if (arg !== undefined) useLoaded(loaders.get(node.callee.name).prefix + arg + loaders.get(node.callee.name).suffix, node);
    } else if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments[0]?.type === "Literal") {
      use(String(node.arguments[0].value), ALL);
    } else if (node.type === "Identifier" && namespaces.has(node.name)) {
      if (parent?.type === "ImportNamespaceSpecifier") return;
      const spec = namespaces.get(node.name);
      if (parent?.type === "MemberExpression" && parent.object === node && !parent.computed) use(spec, parent.property.name);
      else use(spec, ALL);
    }
  });
}

/**
 * The exports no other file imports: [{ file, line, name }], in file then line order.
 * `files` are repository-relative paths under `root`; they default to the tracked sources.
 */
export function findUnusedExports(root, files = trackedSources(root)) {
  const known = new Set(files);
  const parsed = new Map();
  const declarations = new Map();
  for (const file of files) {
    const { ast } = tseslint.parser.parseForESLint(fs.readFileSync(path.join(root, file), "utf8"), {
      jsx: file.endsWith(".tsx"),
      range: true,
      loc: true,
    });
    (isDeclaration(file) ? declarations : parsed).set(file, ast);
  }
  const uses = new Map();
  for (const [file, ast] of parsed) usesOf(file, ast, known, uses);
  const unused = [];
  for (const [file, ast] of parsed) {
    if (ENTRY.test(file)) continue;
    const used = uses.get(file);
    if (used?.has(ALL)) continue;
    for (const e of exportsOf(ast)) if (!used?.has(e.name)) unused.push({ file, line: e.line, name: e.name });
  }
  // A `.d.mts` value declaration with no export of that name in the paired `.mjs` is stale. (An export of the `.mjs`
  // that nothing imports is already listed above, under its own file.)
  for (const [file, ast] of declarations) {
    const pair = parsed.get(file.replace(/\.d\.mts$/, ".mjs"));
    if (pair?.body.some((n) => n.type === "ExportAllDeclaration" && !n.exported)) continue;
    const exported = new Set((pair ? exportsOf(pair) : []).map((e) => e.name));
    for (const e of exportsOf(ast)) if (e.value !== false && !exported.has(e.name)) unused.push({ file, line: e.line, name: e.name });
  }
  return unused;
}

function trackedSources(root) {
  return execFileSync("git", ["ls-files", "--", ...SOURCE_GLOBS], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const unused = findUnusedExports(root);
  for (const e of unused) console.log(`${e.file}:${e.line} ${e.name}`);
  console.log(`${unused.length} unused exports`);
}
