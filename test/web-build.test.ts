// The browser build (web/build.mjs): the real client bundles on react-native-web with the two web adapters and no
// unresolved import. It writes only to a temporary folder.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildWeb } from "../web/build.mjs";
import { webBuilder } from "../server/web-build.ts";

const execFileP = promisify(execFile);

test("buildWeb writes index.html and app.js, and a second build replaces them and leaves nothing beside the folder", async () => {
  const parent = await mkdtemp(join(tmpdir(), "web-build-"));
  try {
    const out = join(parent, "web");
    await buildWeb(out);
    assert.deepEqual((await readdir(out)).sort(), ["app.js", "index.html"]);
    assert.match(await readFile(join(out, "index.html"), "utf8"), /<script src="\/app\.js">/);
    const app = await readFile(join(out, "app.js"), "utf8");
    assert.ok(app.length > 100_000, "the bundle holds the board");
    // The page talks to the server routes; the SDK's own client entry (which needs the Paseo app) is not in it.
    assert.match(app, /\/api\/rpc\//);
    assert.match(app, /\/api\/stream/);
    assert.match(app, /\/api\/settings\//);
    await buildWeb(out);
    assert.deepEqual((await readdir(out)).sort(), ["app.js", "index.html"]);
    assert.deepEqual(await readdir(parent), ["web"]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("node web/build.mjs <outDir> builds the page, and exits with the reason on stderr when it cannot", async () => {
  const parent = await mkdtemp(join(tmpdir(), "web-build-cli-"));
  try {
    const script = fileURLToPath(new URL("../web/build.mjs", import.meta.url));
    await execFileP(process.execPath, [script, join(parent, "web")]);
    assert.deepEqual((await readdir(join(parent, "web"))).sort(), ["app.js", "index.html"]);
    await assert.rejects(execFileP(process.execPath, [script]), (e: { code?: number; stderr?: string }) => e.code === 2 && /Usage/.test(e.stderr ?? ""));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("webBuilder runs web/build.mjs next to the bundled apm-flow with the output folder", async () => {
  const runs: string[][] = [];
  const build = webBuilder("/cache/web", {
    cli: async () => "/plugin/bin/apm-flow.mjs",
    exists: (f) => f === "/plugin/web/build.mjs",
    run: async (bin, args) => { runs.push([bin, ...args]); },
  });
  await build();
  assert.deepEqual(runs, [[process.execPath, "/plugin/web/build.mjs", "/cache/web"]]);
});

test("webBuilder falls back to node when the runtime cannot start, and names the reason of a failed build", async () => {
  const runs: string[] = [];
  const fallback = webBuilder("/o", {
    cli: async () => "/plugin/bin/apm-flow.mjs",
    exists: () => true,
    run: async (bin) => { runs.push(bin); if (bin !== "node") throw Object.assign(new Error("spawn"), { code: "ENOENT" }); },
  });
  await fallback();
  assert.deepEqual(runs, [process.execPath, "node"]);

  const failing = webBuilder("/o", {
    cli: async () => "/plugin/bin/apm-flow.mjs",
    exists: () => true,
    run: async () => { throw Object.assign(new Error("Command failed"), { stderr: "warn\nCould not resolve \"esbuild\"\n" }); },
  });
  await assert.rejects(failing(), { message: 'Could not resolve "esbuild"' });
});

test("webBuilder fails with a reason when the plugin's build script is not found", async () => {
  const none = webBuilder("/o", { cli: async () => null, exists: () => true, run: async () => {} });
  await assert.rejects(none(), /web\/build\.mjs/);
  const missing = webBuilder("/o", { cli: async () => "/plugin/bin/apm-flow.mjs", exists: () => false, run: async () => {} });
  await assert.rejects(missing(), /web\/build\.mjs/);
});
