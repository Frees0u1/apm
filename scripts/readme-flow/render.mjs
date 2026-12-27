// node scripts/readme-flow/render.mjs: renders flow.html in two languages to docs/assets/readme-delivery-flow-{en,zh-CN}.png
// (1600x980 CSS px at 2x), as a launch-event poster on a dark stage: one rail, the agents on the engine platform
// below it, and you and the three supervisor modes above it. The filled pages go to .apm/tmp/readme-flow/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const tmp = path.join(root, ".apm/tmp/readme-flow");
fs.mkdirSync(tmp, { recursive: true });
const tpl = fs.readFileSync(path.join(here, "flow.html"), "utf8");

const copy = {
  en: {
    lang: "en",
    label: "One issue, from Ready to merged",
    h1: "Agents build. You decide.",
    you: "You",
    sup: "SUPERVISOR",
    agents: "Agents",
    idle: "Standby · 0 tokens",
    co: "Suggests at each approval",
    engine: "APM Engine",
    engineSub: "Dispatches, routes and merges · runs no AI model",
    auto: ["Approves on its own", "Key calls stay yours"],
    stages: ["Ready", "Plan", "Build", "Review", "Verify", "Approve", "Merge"],
    roles: { planner: "Planner", impl: "Implementer", reviewer: "Reviewers", verifier: "Verifier + CI", engine: "Engine" },
    foot: "No agent can push to main or merge on its own.",
  },
  "zh-CN": {
    lang: "zh",
    label: "一个需求，从 Ready 到合入",
    h1: "Agent 干活，你拍板。",
    you: "你",
    sup: "SUPERVISOR",
    agents: "Agent",
    idle: "待命 · 0 token",
    co: "在审批时给出建议",
    engine: "APM 引擎",
    engineSub: "派发、流转、合入 · 不调用 AI 模型",
    auto: ["自动审批", "重要事项仍由你定"],
    stages: ["就绪", "规划", "开发", "评审", "验证", "批准", "合入"],
    roles: { planner: "Planner", impl: "Implementer", reviewer: "Reviewers", verifier: "Verifier + CI", engine: "引擎" },
    foot: "任何 Agent 都不能推送 main，也不能自行合入。",
  },
};

const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({ executablePath: chrome });
const page = await browser.newPage({ viewport: { width: 1600, height: 980 }, deviceScaleFactor: 2 });
for (const [lang, c] of Object.entries(copy)) {
  const html = tpl.replace("<script>", `<script>window.COPY = ${JSON.stringify(c)};</script>\n<script>`);
  const file = path.join(tmp, `flow-${lang}.html`);
  fs.writeFileSync(file, html);
  await page.goto(`file://${file}`);
  await page.waitForLoadState("networkidle");
  const out = path.join(root, `docs/assets/readme-delivery-flow-${lang}.png`);
  await page.screenshot({ path: out, type: "png" });
  console.log(out);
}
await browser.close();
