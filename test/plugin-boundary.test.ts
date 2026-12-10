import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// The Paseo plugin build accepts modules only from client/, server/ and shared/ ("Plugin modules belong in client/,
// server/, or shared/"). A relative import that leaves them passes typecheck and tests, and fails only when the
// installed plugin is updated after merge (issue #50, PR #63). Code the CLI shares with the board lives in shared/.
// This one stays a test: ESLint has no core rule that resolves a relative specifier against the file's folder. The
// other plugin constraints (no Node built-ins in shared/, no path from import.meta) are lint rules in eslint.config.mjs.
const ROOT = path.resolve(import.meta.dirname, "..");
const DIRS = ["client", "server", "shared"];
const inPlugin = (file: string) => DIRS.some((d) => file.startsWith(path.join(ROOT, d) + path.sep));
const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const SOURCE = /\.(m?[jt]sx?|mts)$/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

test("plugin: every relative import of the board stays in client/, server/ or shared/", () => {
  const files = [
    ...fs.readdirSync(ROOT).filter((f) => /^index\.(client|server)\./.test(f)).map((f) => path.join(ROOT, f)),
    ...DIRS.flatMap((d) => walk(path.join(ROOT, d))).filter((f) => SOURCE.test(f)),
  ];
  assert.ok(files.length > 10);
  const outside = files.flatMap((f) =>
    [...fs.readFileSync(f, "utf8").matchAll(IMPORT)]
      .map((m) => m[1])
      .filter((spec) => !inPlugin(path.resolve(path.dirname(f), spec)))
      .map((spec) => `${path.relative(ROOT, f)} -> ${spec}`),
  );
  assert.deepEqual(outside, []);
});
