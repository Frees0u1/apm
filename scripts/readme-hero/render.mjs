// node scripts/readme-hero/render.mjs: renders hero.html in two languages to docs/assets/readme-hero-{en,zh-CN}.jpg
// (1280x640 CSS px at 2x, also usable as the GitHub social preview). Run npm run screenshots first: the hero frames
// docs/assets/board-agents-live.png and board-reviews-light.png. The filled pages go to .apm/tmp/readme-hero/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const tmp = path.join(root, ".apm/tmp/readme-hero");
fs.mkdirSync(tmp, { recursive: true });
const tpl = fs.readFileSync(path.join(here, "hero.html"), "utf8");
const steps = (a) => a.map((s, i) => `<span${i === a.length - 1 ? ' class="last"' : ""}>${s}</span>`).join("<i></i>");
const copy = {
  en: { LANG: "en", TAG: "Agent Program Manager", H1: "Your AI coding agents,<br><em>shipping like a team.</em>",
    SUB: "From GitHub issue to merged PR. Agents plan, build, review and verify in parallel. You approve what ships.",
    FLOW: steps(["Issue", "Plan", "Build", "Review", "Verify", "Merge"]),
    FOOT: "Claude Code · Codex · CodeBuddy · OpenCode · Muse &nbsp;|&nbsp; <b>Runs in Paseo</b>" },
  "zh-CN": { LANG: "zh", TAG: "Agent 时代的 TPM", H1: "让 AI 编程智能体<br><em>像团队一样交付</em>",
    SUB: "从 GitHub Issue 到合入的 PR，规划、开发、评审、验证全部并行推进。你只需拍板合入哪一版。",
    FLOW: steps(["需求", "规划", "开发", "评审", "验证", "合入"]),
    FOOT: "Claude Code · Codex · CodeBuddy · OpenCode · Muse &nbsp;|&nbsp; <b>运行于 Paseo</b>" },
};
const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({ executablePath: chrome });
const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 2 });
for (const [lang, c] of Object.entries(copy)) {
  let html = tpl.replaceAll("../../docs/assets", `file://${path.join(root, "docs/assets")}`);
  for (const [k, v] of Object.entries(c)) html = html.replaceAll(k === "LANG" ? 'class="LANG"' : k, k === "LANG" ? `class="${v}"` : v);
  const file = path.join(tmp, `hero-${lang}.html`);
  fs.writeFileSync(file, html);
  await page.goto(`file://${file}`);
  await page.waitForLoadState("networkidle");
  const out = path.join(root, `docs/assets/readme-hero-${lang}.jpg`);
  await page.screenshot({ path: out, type: "jpeg", quality: 88 });
  console.log(out);
}
await browser.close();
