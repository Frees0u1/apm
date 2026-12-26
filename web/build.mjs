// Builds the browser page of the board (docs/board.md "Web server") with esbuild: web/index.tsx, with the real client/
// on react-native-web and the two Paseo client APIs replaced by web/plugin-client.tsx and web/plugin-ui.tsx. The aliases,
// extensions and loaders are the ones of scripts/screenshots/run.mjs. esbuild loads when the build runs, so a plugin
// install without it fails the build (a 503 with the reason), not the plugin.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>APM board</title>
</head>
<body>
<div id="root"></div>
<script src="/app.js"></script>
</body>
</html>
`;

// Writes app.js and index.html to `outDir`. The build goes to a sibling folder first and replaces `outDir` only when it
// succeeded, so a failed build leaves no half-written page (and a finished page stays when a rebuild fails).
export async function buildWeb(outDir) {
  const target = path.resolve(outDir);
  const tmp = `${target}.build-${process.pid}-${Date.now()}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const { build } = await import("esbuild");
    await build({
      entryPoints: [path.join(here, "index.tsx")],
      bundle: true,
      outfile: path.join(tmp, "app.js"),
      format: "iife",
      jsx: "automatic",
      logLevel: "silent",
      minify: true,
      define: { "process.env.NODE_ENV": '"production"', __DEV__: "false", global: "window" },
      alias: {
        "react-native": "react-native-web",
        "@getpaseo/plugin/client/ui": path.join(here, "plugin-ui.tsx"),
        "@getpaseo/plugin/client": path.join(here, "plugin-client.tsx"),
      },
      resolveExtensions: [".web.tsx", ".web.ts", ".tsx", ".ts", ".web.js", ".mjs", ".js", ".json"],
      loader: { ".ttf": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
    });
    fs.writeFileSync(path.join(tmp, "index.html"), HTML);
    const old = `${tmp}.old`;
    if (fs.existsSync(target)) fs.renameSync(target, old);
    fs.renameSync(tmp, target);
    fs.rmSync(old, { recursive: true, force: true });
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

// The plugin server is bundled by Paseo and cannot import this file (only client/, server/ and shared/ are plugin modules),
// so it runs the file: `node web/build.mjs <outDir>` (server/web-build.ts). An error goes to stderr and the exit code.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2];
  if (!out) {
    process.stderr.write("Usage: node web/build.mjs <outDir>\n");
    process.exit(2);
  }
  buildWeb(out).catch((e) => {
    process.stderr.write(`${e?.message ?? String(e)}\n`);
    process.exit(1);
  });
}
