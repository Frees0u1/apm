import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

// The Paseo plugin build accepts modules only from client/, server/ and shared/ ("Plugin modules belong in client/,
// server/, or shared/"). A relative import that leaves them passes typecheck and tests, and fails only when the
// installed plugin is updated after merge (issue #50, PR #63). Code the CLI shares with the board lives in shared/.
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

// Paseo evaluates the bundled plugin from memory, so import.meta has no file URL there (issue #50: the Stats view
// failed with `The "path" argument must be of type string`). Locating a file goes through server/stats.ts moduleDir,
// which handles that; nothing else may derive a path from import.meta.
test("plugin: no module derives a path from import.meta, which the in-memory bundle lacks", () => {
  const files = [
    ...fs.readdirSync(ROOT).filter((f) => /^index\.(client|server)\./.test(f)).map((f) => path.join(ROOT, f)),
    ...DIRS.flatMap((d) => walk(path.join(ROOT, d))).filter((f) => SOURCE.test(f)),
  ];
  const uses = files.flatMap((f) =>
    fs.readFileSync(f, "utf8").split("\n").flatMap((line, i) =>
      !line.trim().startsWith("//") && /import\.meta\.(dirname|filename|url)/.test(line) && !line.includes("moduleDir(") ? [`${path.relative(ROOT, f)}:${i + 1}`] : []),
  );
  assert.deepEqual(uses, []);
});

// Paseo bundles shared/ for the client too, and refuses a Node module in that bundle ("Node module cannot be imported
// into the plugin shared bundle"): v2's live acceptance run found shared/paseo-connect.mjs importing node:fs only when
// the plugin was updated. Code that needs Node lives in server/; the CLI may import it from there.
test("plugin: nothing in shared/ imports a Node built-in module", async () => {
  const { builtinModules } = await import("node:module");
  const builtins = new Set(builtinModules);
  const SPEC = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']/g;
  const uses = walk(path.join(ROOT, "shared"))
    .filter((f) => SOURCE.test(f) && !/\.d\.m?ts$/.test(f))
    .flatMap((f) =>
      [...fs.readFileSync(f, "utf8").matchAll(SPEC)]
        .map((m) => m[1])
        .filter((spec) => spec.startsWith("node:") || builtins.has(spec.split("/")[0]))
        .map((spec) => `${path.relative(ROOT, f)} -> ${spec}`),
    );
  assert.deepEqual(uses, []);
});
