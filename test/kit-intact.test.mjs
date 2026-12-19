// The kit integrity guard: fake stat and readdir only, no real npm install.
import assert from "node:assert/strict";
import test from "node:test";
import { assertKitIntact, exitOnLoadFailure, INSTALL_IN_PROGRESS_EXIT, INSTALL_IN_PROGRESS_MARKER, kitProblem, recordKitIdentity, retiredSiblings } from "../workflow/lib/kit-intact.mjs";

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

test("engine broker and tick check the kit after the backend connects and before they act", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../bin/cli.mjs", import.meta.url), "utf8");
  // Every Paseo connect goes through paseoOrFail, which checks the kit once the backend is up.
  assert.match(src, /const paseoOrFail = \(\) => connectEngine\(\)\.then\(\(p\) => \(assertKitIntact\(\), p\)/);
  const broker = src.slice(src.indexOf('if (sub === "broker")'), src.indexOf('if (sub === "tick")'));
  assert.ok(broker.indexOf("await paseoOrFail()") < broker.indexOf("brokerPass("));
  const tick = src.slice(src.indexOf('if (sub === "tick")'), src.indexOf('const dir = (sub === "line"'));
  assert.ok(tick.indexOf("await paseoOrFail()") < tick.indexOf("engineTick("));
});

test("the permission answer path checks the kit after it connects", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../bin/cli.mjs", import.meta.url), "utf8");
  assert.match(src, /paseo = await connectEngine\(\);\s*assertKitIntact\(\)/);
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
  const run = () => spawnSync(process.execPath, [path.join(dir, "bin/apm-flow.mjs")], { encoding: "utf8" });
  writeFileSync(path.join(dir, "bin/cli.mjs"), 'import "./missing.mjs";\nexport const main = async () => {};\n');
  const broken = run();
  assert.equal(broken.status, INSTALL_IN_PROGRESS_EXIT);
  assert.ok(broken.stderr.startsWith(INSTALL_IN_PROGRESS_MARKER));
  writeFileSync(path.join(dir, "bin/cli.mjs"), 'export const main = async () => { console.log("ran"); };\n');
  const ok = run();
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), "ran");
});
