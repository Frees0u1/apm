// The kit integrity guard: fake stat and readdir only, no real npm install.
import assert from "node:assert/strict";
import test from "node:test";
import { assertKitIntact, exitOnLoadFailure, INSTALL_IN_PROGRESS_EXIT, INSTALL_IN_PROGRESS_MARKER, kitProblem, loadChecked, recordKitIdentity, retiredSiblings } from "../workflow/lib/kit-intact.mjs";

const root = "/g/lib/node_modules/apm";
const fs = (names, ino = 7) => ({ readdir: () => names, stat: () => ({ ino }) });

test("an untouched package folder passes", () => {
  const start = recordKitIdentity({ root, ...fs(["apm", "npm"]) });
  assert.equal(kitProblem(start, fs(["apm", "npm"])), null);
});

test("npm's retired sibling at start fails", () => {
  const start = recordKitIdentity({ root, ...fs(["apm", ".apm-AbC123xy"]) });
  assert.match(kitProblem(start, fs(["apm"])), /retired package folder present at start/);
});

test("npm's retired sibling at the check fails", () => {
  const start = recordKitIdentity({ root, ...fs(["apm"]) });
  assert.match(kitProblem(start, fs(["apm", ".apm-AbC123xy"])), /retired package folder present/);
});

test("a replaced package folder (new inode) fails", () => {
  const start = recordKitIdentity({ root, ...fs(["apm"], 7) });
  assert.equal(kitProblem(start, fs(["apm"], 8)), "package folder was replaced");
});

test("other dot folders do not count", () => {
  assert.deepEqual(retiredSiblings(root, () => [".cache", ".apm", ".other-x"]), []);
});

test("assertKitIntact exits with the dedicated code and marker, and passes silently when intact", () => {
  const start = recordKitIdentity({ root, ...fs(["apm"]) });
  const exits = [];
  const errs = [];
  assert.equal(assertKitIntact({ start, ...fs(["apm"]), exit: (c) => exits.push(c), err: (m) => errs.push(m) }), true);
  assert.deepEqual(exits, []);
  assert.equal(assertKitIntact({ start, ...fs(["apm", ".apm-zzzzzzzz"]), exit: (c) => exits.push(c), err: (m) => errs.push(m) }), false);
  assert.deepEqual(exits, [INSTALL_IN_PROGRESS_EXIT]);
  assert.ok(errs[0].startsWith(INSTALL_IN_PROGRESS_MARKER));
});

// The command handler modules bin/cli.mjs dispatches to (workflow/lib/cli/), as { name: source }.
async function handlerSources() {
  const { readdirSync, readFileSync } = await import("node:fs");
  const dir = new URL("../workflow/lib/cli/", import.meta.url);
  const names = readdirSync(dir).filter((f) => f.endsWith(".mjs"));
  assert.ok(names.length >= 4, "the scan sees the handler modules");
  return Object.fromEntries(names.map((f) => [f, readFileSync(new URL(f, dir), "utf8")]));
}

// The source of one top-level function: from its declaration to the next top-level declaration.
const fnSource = (src, decl) => {
  const start = src.indexOf(decl);
  assert.ok(start >= 0, `${decl} is in the source`);
  const next = src.slice(start + decl.length).search(/^(?:async function|function|const|export) /m);
  return next < 0 ? src.slice(start) : src.slice(start, start + decl.length + next);
};

test("engine broker and tick check the kit after the backend connects and before they act", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../bin/cli.mjs", import.meta.url), "utf8");
  // Every backend connection goes through openBackend/withBackend, which passes assertKitIntact to the factory.
  assert.match(src, /const openBackend = async \(opts, fn\) => \{[\s\S]*?lib\("engine\/backends\/factory"\)[\s\S]*?withBackend\(\{ checkKit: assertKitIntact, fail, \.\.\.opts \}, fn\)/);
  // The engine handlers take withBackend from the handler context bin/cli.mjs builds; they define no connect of their own.
  assert.match(src, /function handlerContext\([^)]*\) \{[\s\S]*?return \{[^\n]*\bwithBackend\b/);
  const factorySrc = readFileSync(new URL("../workflow/lib/engine/backends/factory.mjs", import.meta.url), "utf8");
  assert.ok(factorySrc.indexOf("checkKit?.()") > factorySrc.indexOf("withPaseo(open,"), "factory checks the kit after connecting");
  assert.ok(factorySrc.indexOf("checkKit?.()") < factorySrc.indexOf("withDisposedBackend(backend, fn)"), "factory checks the kit before using the backend");
  const engine = (await handlerSources())["engine.mjs"];
  const broker = fnSource(engine, "async function broker(");
  assert.match(broker, /const \{ withBackend \} = cli;/);
  assert.ok(broker.indexOf("withBackend(") >= 0 && broker.indexOf("withBackend(") < broker.indexOf("brokerPass("));
  const tick = fnSource(engine, "async function tick(");
  assert.match(tick, /const \{ withBackend \} = cli;/);
  assert.ok(tick.indexOf("withBackend(") >= 0 && tick.indexOf("withBackend(") < tick.indexOf("engineTick("));
});

test("the permission answer path and pause --now check the kit after they connect", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../bin/cli.mjs", import.meta.url), "utf8");
  // No command opens a connection on its own: pause --now and the permission answer path connect through the guarded withBackend.
  assert.doesNotMatch(src, /connectEngine\(/, "bin/cli.mjs opens connections only through the backend factory");
  const handlers = await handlerSources();
  for (const [name, handler] of Object.entries(handlers)) {
    assert.doesNotMatch(handler, /connectEngine|openBackend = /, `${name} connects only through the context's withBackend`);
  }
  const stopLive = fnSource(handlers["config.mjs"], "async function stopLiveRuns(");
  assert.match(stopLive, /const \{ withBackend \} = cli;/);
  assert.match(stopLive, /await withBackend\(/);
  assert.match(fnSource(handlers["engine.mjs"], "async function runAction("), /withBackend,/);
  const cliSrc = readFileSync(new URL("../workflow/lib/engine/cli.mjs", import.meta.url), "utf8");
  assert.match(cliSrc, /openBackend\(/);
  assert.doesNotMatch(cliSrc, /connectEngine/);
});

test("each handler module loads other modules only through its own guarded need(), and imports only the guard statically", async () => {
  for (const [name, src] of Object.entries(await handlerSources())) {
    const specs = [...src.matchAll(/^\s*(?:import|export)\s+(?:[^"';]*?\sfrom\s*)?["']([^"']+)["']/gm)].map((m) => m[1]);
    assert.ok(specs.includes("../kit-intact.mjs"), `${name} imports the guard`);
    assert.deepEqual(specs.filter((s) => !s.startsWith("node:") && s !== "../kit-intact.mjs"), [], `${name}: load every other module through need() or lib()`);
    assert.equal([...src.matchAll(/\bimport\(/g)].length, 1, `${name} has one dynamic import`);
    assert.match(src, /^const need = \(spec\) => loadChecked\(\(\) => import\(spec\)\);$/m, `${name}: the dynamic import is inside need()`);
    assert.match(src, /^const lib = \(name\) => need\(`\.\.\/\$\{name\}\.mjs`\);$/m, `${name}: lib() loads through need()`);
  }
});

test("every module a handler module loads by a relative path exists, so no command exits 75 on a wrong path", async () => {
  const { existsSync } = await import("node:fs");
  const dir = new URL("../workflow/lib/cli/", import.meta.url);
  for (const [name, src] of Object.entries(await handlerSources())) {
    const paths = [
      ...[...src.matchAll(/\bneed\("(\.[^"]+)"\)/g)].map((m) => new URL(m[1], dir)),
      ...[...src.matchAll(/\blib\("([^"]+)"\)/g)].map((m) => new URL(`../${m[1]}.mjs`, dir)),
    ];
    assert.ok(paths.length > 0, `${name}: the scan sees its loads`);
    for (const u of paths) assert.ok(existsSync(u), `${name} loads ${u.pathname}, which does not exist`);
  }
});

test("bin/cli.mjs dispatches every handler module through lib(), so the kit is checked after the load", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../bin/cli.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /switch \(cmd\)/);
  const loads = [...src.matchAll(/lib\("cli\/([\w-]+)"\)/g)].map((m) => `${m[1]}.mjs`);
  assert.deepEqual([...new Set(loads)].sort(), Object.keys(await handlerSources()).sort(), "every handler module, and only those, is loaded through lib()");
});

test("the entry loads the CLI after the guard, and a failed load exits 75 with the marker", async () => {
  const { readFileSync } = await import("node:fs");
  const entry = readFileSync(new URL("../bin/apm-flow.mjs", import.meta.url), "utf8");
  assert.ok(entry.indexOf('from "../workflow/lib/kit-intact.mjs"') < entry.indexOf('import("./cli.mjs")'));
  assert.equal([...entry.matchAll(/^import /gm)].length, 1, "the entry has one static import: the guard");
  const exits = [];
  const errs = [];
  exitOnLoadFailure(new Error("Cannot find module 'x'\n at y"), { exit: (c) => exits.push(c), err: (m) => errs.push(m) });
  assert.deepEqual(exits, [INSTALL_IN_PROGRESS_EXIT]);
  assert.ok(errs[0].startsWith(INSTALL_IN_PROGRESS_MARKER) && errs[0].includes("Cannot find module 'x'") && !errs[0].includes("at y"));
});

test("bin/cli.mjs statically imports only the guard, Node built-ins and the command list", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../bin/cli.mjs", import.meta.url), "utf8");
  // `import x from "m"`, a side-effect `import "m"` and a re-export `export { x } from "m"` all join the static graph.
  const specs = [...src.matchAll(/^\s*(?:import|export)\s+(?:[^"';]*?\sfrom\s*)?["']([^"']+)["']/gm)].map((m) => m[1]);
  const allowed = (s) => s.startsWith("node:") || s === "../workflow/lib/kit-intact.mjs" || s === "../workflow/lib/manifest.mjs";
  assert.ok(specs.length >= 3, "the scan sees the import lines");
  assert.deepEqual(specs.filter((s) => !allowed(s)), [], "load every other module through need() or lib() in the command that uses it");
});

test("loadChecked returns the module, checks the kit after the load, and exits 75 when the load fails", async () => {
  const start = recordKitIdentity({ root, ...fs(["apm"]) });
  const exits = [];
  const errs = [];
  const sink = { exit: (c) => exits.push(c), err: (m) => errs.push(m) };
  assert.deepEqual(await loadChecked(async () => ({ x: 1 }), { start, ...fs(["apm"]), ...sink }), { x: 1 });
  assert.deepEqual(exits, []);
  // The package folder was replaced while the module loaded: the command must not act.
  await loadChecked(async () => ({}), { start, ...fs(["apm", ".apm-zzzzzzzz"]), ...sink });
  assert.deepEqual(exits, [INSTALL_IN_PROGRESS_EXIT]);
  assert.ok(errs[0].startsWith(INSTALL_IN_PROGRESS_MARKER));
  exits.length = 0;
  errs.length = 0;
  await loadChecked(async () => { throw new Error("Cannot find module 'x'"); }, { start, ...fs(["apm"]), ...sink });
  assert.deepEqual(exits, [INSTALL_IN_PROGRESS_EXIT]);
  assert.ok(errs[0].startsWith(INSTALL_IN_PROGRESS_MARKER) && errs[0].includes("failed to load"));
});

test("bin/cli.mjs has one dynamic import, inside the guarded loader need()", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../bin/cli.mjs", import.meta.url), "utf8");
  assert.equal([...src.matchAll(/\bimport\(/g)].length, 1);
  assert.match(src, /const need = \(spec\) => loadChecked\(\(\) => import\(spec\)\)/);
});

test("only npm's 8-character hash counts as a retired sibling", () => {
  assert.deepEqual(retiredSiblings(root, () => [".apm-AbC123xy", ".apm-backup-2", ".apm-", ".apm-short"]), [".apm-AbC123xy"]);
});

test("the real entry exits 75 with the marker when the CLI module cannot load, and runs it otherwise", async (t) => {
  const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = mkdtempSync(path.join(tmpdir(), "kit-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const d of ["bin", "workflow/lib", "shared"]) mkdirSync(path.join(dir, d), { recursive: true });
  const here = (p) => new URL(`../${p}`, import.meta.url);
  copyFileSync(here("bin/apm-flow.mjs"), path.join(dir, "bin/apm-flow.mjs"));
  copyFileSync(here("workflow/lib/kit-intact.mjs"), path.join(dir, "workflow/lib/kit-intact.mjs"));
  copyFileSync(here("shared/install-marker.mjs"), path.join(dir, "shared/install-marker.mjs"));
  copyFileSync(here("shared/helpers.mjs"), path.join(dir, "shared/helpers.mjs"));
  const run = () => spawnSync(process.execPath, [path.join(dir, "bin/apm-flow.mjs")], { encoding: "utf8" });
  writeFileSync(path.join(dir, "bin/cli.mjs"), 'import "./missing.mjs";\nexport const run = async () => 0;\n');
  const broken = run();
  assert.equal(broken.status, INSTALL_IN_PROGRESS_EXIT);
  assert.ok(broken.stderr.startsWith(INSTALL_IN_PROGRESS_MARKER));
  writeFileSync(path.join(dir, "bin/cli.mjs"), 'export const run = async ({ stdout }) => { stdout.write("ran\\n"); return 0; };\n');
  const ok = run();
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), "ran");
});
