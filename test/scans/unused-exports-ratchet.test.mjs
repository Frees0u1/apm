// The unused-export scanner (scripts/unused-exports.mjs) and the ratchet on how many exports no other file imports.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findUnusedExports } from "../../scripts/unused-exports.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Scans a temporary tree: `tree` maps a path to its source.
function scan(tree) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unused-exports-"));
  try {
    for (const [file, source] of Object.entries(tree)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), source);
    }
    return findUnusedExports(dir, Object.keys(tree)).map((e) => `${e.file}:${e.line} ${e.name}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("an export with no importer is reported with its file and line", () => {
  const found = scan({
    "lib/a.mjs": "export const used = 1;\n\nexport function lonely() {}\nexport default 3;\n",
    "lib/b.mjs": 'import { used } from "./a.mjs";\nexport const entry = used;\n',
  });
  assert.deepEqual(found, ["lib/a.mjs:3 lonely", "lib/a.mjs:4 default", "lib/b.mjs:2 entry"]);
});

test("a named import, a default import and a re-export count as uses", () => {
  const found = scan({
    "lib/a.mjs": "export const one = 1;\nexport const two = 2;\nexport default 3;\n",
    "lib/b.mjs": 'import three, { one } from "./a.mjs";\nexport { two } from "./a.mjs";\nexport const keep = [one, three];\n',
    "lib/c.mjs": 'import { two, keep } from "./b.mjs";\nconsole.log(two, keep);\n',
  });
  assert.deepEqual(found, []);
});

test("a namespace import counts one export per member access, and all of them for any other use", () => {
  const found = scan({
    "lib/a.mjs": "export const x = 1;\nexport const y = 2;\n",
    "lib/b.mjs": 'import * as ns from "./a.mjs";\nexport const keep = ns.x;\n',
    "lib/c.mjs": "export const p = 1;\nexport const q = 2;\n",
    "lib/d.mjs": 'import * as all from "./c.mjs";\nexport const keep = Object.keys(all);\n',
    "lib/e.mjs": 'import { keep } from "./b.mjs";\nimport { keep as other } from "./d.mjs";\nconsole.log(keep, other);\n',
  });
  assert.deepEqual(found, ["lib/a.mjs:2 y"]);
});

test("a destructured await import() counts the names it destructures, any other dynamic import counts all", () => {
  const found = scan({
    "lib/a.mjs": "export const x = 1;\nexport const y = 2;\n",
    "lib/b.mjs": "export const p = 1;\nexport const q = 2;\n",
    "scripts/run.mjs": 'const { x } = await import("../lib/a.mjs");\nconst mod = await import("../lib/b.mjs");\nconsole.log(x, mod);\n',
  });
  assert.deepEqual(found, ["lib/a.mjs:2 y"]);
});

test("export * from and require() count every export of the module", () => {
  const found = scan({
    "lib/a.mjs": "export const x = 1;\n",
    "lib/b.mjs": 'export * from "./a.mjs";\n',
    "lib/c.cjs": "export const p = 1;\n",
    "lib/d.cjs": 'const c = require("./c.cjs");\nmodule.exports = c;\n',
  });
  assert.deepEqual(found, []);
});

test("extensionless TypeScript paths, index files and .js to .ts imports resolve", () => {
  const found = scan({
    "server/board.ts": "export const board = 1;\nexport type Row = { id: number };\n",
    "server/util/index.ts": "export const util = 1;\n",
    "server/more.ts": "export const more = 1;\n",
    "server/main.ts": 'import { board, type Row } from "./board";\nimport { util } from "./util";\nimport { more } from "./more.js";\nconsole.log(board, util, more);\nexport const main: Row = { id: 1 };\n',
  });
  assert.deepEqual(found, ["server/main.ts:5 main"]);
});

test("plugin entry files and the ESLint config are never reported", () => {
  const found = scan({
    "index.server.ts": "export const handlers = 1;\n",
    "eslint.config.mjs": "export default [];\n",
  });
  assert.deepEqual(found, []);
});

test("a .d.mts value declaration is reported when the paired .mjs has no such export, a type or a matching one is not", () => {
  const found = scan({
    "shared/x.mjs": "export const x = 1;\n",
    "shared/x.d.mts": "export const x: number;\nexport const y: number;\nexport interface Shape { a: number }\n",
    "lib/a.mjs": 'import { x } from "../shared/x.mjs";\nconsole.log(x);\n',
  });
  assert.deepEqual(found, ["shared/x.d.mts:2 y"]);
});

test("a loader helper, a variable path and a destructured or member load count as uses", () => {
  const found = scan({
    "lib/a.mjs": "export const x = 1;\nexport const y = 2;\n",
    "lib/b.mjs": "export const p = 1;\nexport const q = 2;\n",
    "lib/c.mjs": "export const m = 1;\nexport const n = 2;\n",
    "lib/d.mjs": "export const r = 1;\nexport const s = 2;\n",
    "bin/cli.mjs": [
      "const need = (spec) => load(() => import(spec));",
      "const lib = (name) => need(`../lib/${name}.mjs`);",
      'const { x } = await lib("a");',
      'const q = (await lib("b")).q;',
      'const path = "../lib/c.mjs";',
      "const { m } = (await import(path));",
      'const mod = await lib("d");',
      "console.log(x, q, m, mod);",
      "",
    ].join("\n"),
  });
  assert.deepEqual(found, ["lib/a.mjs:2 y", "lib/b.mjs:1 p", "lib/c.mjs:2 n"]);
});

// Lower BASELINE when an unused export is removed or put to use; never raise it. Remove the export, or import it where it is needed.
const BASELINE = 321;

test(`tracked sources hold at most ${BASELINE} exports that no other file imports`, () => {
  const unused = findUnusedExports(root).map((e) => `${e.file}:${e.line} ${e.name}`);
  assert.ok(
    unused.length <= BASELINE,
    `${unused.length} unused exports, baseline ${BASELINE}: remove or use the new ones (npm run unused-exports lists them)`,
  );
  assert.ok(
    unused.length >= BASELINE,
    `${unused.length} unused exports, baseline ${BASELINE}: lower BASELINE in test/scans/unused-exports-ratchet.test.mjs to ${unused.length}`,
  );
});
