// Boundary scan: no module outside workflow/lib/engine/backends/ may import backends/paseo.mjs directly (static,
// dynamic, require, or CLI lib()/need() loads), and no module in bin/ or workflow/lib/ outside backends/ may import
// Paseo SDK or server/paseo-* helpers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BACKENDS_DIR = "workflow/lib/engine/backends/";
const SELF_PATH = "test/scans/backend-imports.test.mjs";
const CODE_EXT = /\.(?:[cm]?js|tsx?)$/;
const SKIP_DIRS = new Set([".git", "node_modules", ".apm", "dist", "build"]);

// Static import/export-from, dynamic import(), require(), and CLI need()/lib() calls.
const LOAD_PATTERNS = [
  /\b(?:import|export)\s+(?:[^"'`;]*?\sfrom\s*)?["'`]([^"'`]+)["'`]/g,
  /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  /\b(?:lib|need)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
];

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

function collectSpecifiers(src) {
  const clean = stripComments(src);
  const found = [];
  for (const re of LOAD_PATTERNS) {
    for (const m of clean.matchAll(re)) found.push(m[1]);
  }
  return found;
}

function walkFiles(dir, relBase = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (CODE_EXT.test(entry.name)) out.push(rel);
  }
  return out;
}

function findViolations(relPath, src) {
  if (relPath.startsWith(BACKENDS_DIR) || relPath === SELF_PATH) return [];
  const violations = [];
  const inEngineOrCli = relPath.startsWith("bin/") || relPath.startsWith("workflow/lib/");
  for (const spec of collectSpecifiers(src)) {
    if (/(?:^|\/)backends\/paseo(?:\.mjs)?$/.test(spec)) {
      violations.push(`${relPath}: direct load of "${spec}" outside ${BACKENDS_DIR}`);
    } else if (inEngineOrCli && (/^@getpaseo\//.test(spec) || /(?:^|\/)server\/paseo-(?:connect|workspace)(?:\.mjs)?$/.test(spec))) {
      violations.push(`${relPath}: direct Paseo import "${spec}" outside ${BACKENDS_DIR}`);
    }
  }
  return violations;
}

test("no file outside workflow/lib/engine/backends/ imports backends/paseo.mjs or Paseo code in bin/ or workflow/lib/", () => {
  const dirs = ["bin", "workflow", "test", "scripts", "shared", "client"];
  const violations = [];
  for (const d of dirs) {
    const abs = path.join(REPO_ROOT, d);
    if (!fs.existsSync(abs)) continue;
    for (const rel of walkFiles(abs, d)) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      violations.push(...findViolations(rel, src));
    }
  }
  assert.deepEqual(violations, []);
});

test("scanner catches static, re-export, dynamic, CLI lib()/need(), and server/paseo-* loads outside backends/", () => {
  const cases = [
    ["workflow/lib/engine/cli.mjs", 'import { paseoBackend } from "./backends/paseo.mjs";'],
    ["workflow/lib/engine/x.mjs", 'export { withPaseo } from "./backends/paseo.mjs";'],
    ["test/some.test.mjs", 'const m = await import("../workflow/lib/engine/backends/paseo.mjs");'],
    ["workflow/lib/cli/engine.mjs", 'const b = await lib("engine/backends/paseo");'],
    ["workflow/lib/cli/work.mjs", 'const b = await need("../engine/backends/paseo.mjs");'],
    ["workflow/lib/engine/agent-projects.mjs", 'import { agentProjectName } from "../../../server/paseo-workspace.mjs";'],
    ["bin/cli.mjs", 'const sdk = await import("@getpaseo/client");'],
  ];
  for (const [file, code] of cases) {
    assert.equal(findViolations(file, code).length, 1, `should reject ${file}: ${code}`);
  }
  // Allowed inside backends/ and via factory.mjs / test-support.mjs outside backends/.
  assert.deepEqual(findViolations("workflow/lib/engine/backends/factory.mjs", 'import { paseoBackend } from "./paseo.mjs";'), []);
  assert.deepEqual(findViolations("workflow/lib/engine/backends/test-support.mjs", 'export { paseoBackend } from "./paseo.mjs";'), []);
  assert.deepEqual(findViolations("workflow/lib/engine/cli.mjs", 'import { withBackend } from "./backends/factory.mjs";'), []);
  assert.deepEqual(findViolations("test/some.test.mjs", 'import { paseoBackend } from "../workflow/lib/engine/backends/test-support.mjs";'), []);
});
