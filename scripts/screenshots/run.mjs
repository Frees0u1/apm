// npm run screenshots [-- --out <dir> --views tasks,reviews --themes light,dark --sizes wide,phone]
// Renders client/ (the real ApmScreen on react-native-web, fixture data, no Paseo) in the installed Chrome and writes one
// PNG per view, size and theme to <dir> (default .apm/tmp/shots), named <view>-<size>-<theme>.png.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const argv = process.argv.slice(2);
const args = Object.fromEntries(argv.flatMap((a, i) => (a.startsWith("--") ? [[a.slice(2), argv[i + 1]]] : [])));
const list = (v, d) => (v ?? d).split(",").filter(Boolean);
const out = path.resolve(root, args.out ?? ".apm/tmp/shots");
const views = list(args.views, "tasks,reviews");
const themes = list(args.themes, "light,dark");
const sizes = { wide: { width: 1280, height: 800, compact: false }, phone: { width: 390, height: 844, compact: true } };
const wanted = list(args.sizes, "wide,phone");
const LABEL = { tasks: "Tasks", reviews: "Reviews", apm: "APM", stats: "Stats" };
// settings opens the gear (the Board pane); settings-apm then picks the APM pane.
const SETTINGS = { settings: "Board", "settings-apm": "APM" };

const chrome = process.env.CHROME_PATH || ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => fs.existsSync(p));
if (!chrome) { console.error("No Chrome found: install Google Chrome or set CHROME_PATH."); process.exit(1); }

const tmp = fs.mkdtempSync(path.join(root, ".apm/tmp/shots-build-"));
await build({
  entryPoints: [path.join(here, "harness.tsx")], bundle: true, outfile: path.join(tmp, "app.js"), format: "iife", jsx: "automatic", logLevel: "error",
  define: { "process.env.NODE_ENV": '"development"', __DEV__: "true", global: "window" },
  alias: {
    "react-native": "react-native-web",
    "@getpaseo/plugin/client/ui": path.join(here, "shim-ui.tsx"),
    "@getpaseo/plugin/client": path.join(here, "shim-client.tsx"),
  },
  resolveExtensions: [".web.tsx", ".web.ts", ".tsx", ".ts", ".web.js", ".mjs", ".js", ".json"],
  loader: { ".ttf": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
});
fs.writeFileSync(path.join(tmp, "index.html"), '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script src="app.js"></script>');

fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: chrome });
const failures = [];
try {
  for (const size of wanted) for (const theme of themes) {
    const s = sizes[size];
    const page = await browser.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 1 });
    page.on("pageerror", (e) => failures.push(e.stack || String(e)));
    await page.goto(`file://${path.join(tmp, "index.html")}?theme=${theme}${s.compact ? "&compact=1" : ""}`);
    await page.waitForTimeout(800);
    for (const view of views) {
      if (SETTINGS[view]) {
        // The gear toggles: open Settings only when it is not open yet (a previous settings view left it open).
        if (!(await page.getByLabel("Settings pane").count())) {
          await page.getByLabel("Settings", { exact: true }).first().click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(300);
        }
        await page.getByLabel("Settings pane").getByRole("tab", { name: SETTINGS[view], exact: true }).click({ timeout: 3000 }).catch(() => {});
      } else await page.getByText(LABEL[view], { exact: true }).first().click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(600);
      const file = path.join(out, `${view}-${size}-${theme}.png`);
      await page.screenshot({ path: file });
      console.log(file);
    }
    await page.close();
  }
} finally {
  await browser.close();
  if (!process.env.APM_KEEP_BUILD) fs.rmSync(tmp, { recursive: true, force: true });
}
if (failures.length) { console.error(`Page errors:\n${[...new Set(failures)].join("\n")}`); process.exit(1); }
