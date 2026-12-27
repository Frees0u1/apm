// node scripts/readme-flow/render.mjs: renders flow.html in two languages to docs/assets/readme-delivery-flow-{en,zh-CN}.png
// (1600x1300 CSS px at 2x). The page uses the keynote style of the promo video: light stage, one gradient headline,
// role colors of the board robots. The filled pages go to .apm/tmp/readme-flow/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const tmp = path.join(root, ".apm/tmp/readme-flow");
fs.mkdirSync(tmp, { recursive: true });
const tpl = fs.readFileSync(path.join(here, "flow.html"), "utf8");

const ok = `<svg width="18" height="18" viewBox="0 0 24 24"><circle cx="12" cy="12" r="11" fill="#10B981"/><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ask = (cmd, a) => `<div class="h">#245 · ${a} <code>${cmd}</code></div>`;
const copy = {
  en: {
    lang: "en",
    label: "One issue, from Ready to merged",
    h1: "Agents build. You decide.",
    line: "Each role hands the work to the next. The engine runs the line. You answer questions and approve.",
    engineTag: "ENGINE",
    engineNote: "Dispatches, routes and merges every step. It runs no AI model.",
    stages: [
      ["you", "Ready", "You", "Move an issue to Ready"],
      ["planner", "Plan", "Planner", "Scope, acceptance criteria, reviewer count"],
      ["impl", "Build", "Implementer", "Code and tests in its own worktree, then a PR"],
      ["reviewer", "Review", "Reviewers", "Independent of the coder"],
      ["verifier", "Verify", "Verifier + CI", "Pass or fail on the exact head"],
      ["you", "Approve", "You", "Approve one exact commit. In Autopilot, the supervisor can."],
      ["engine", "Merge", "Engine", "Merge on a fresh main, then clean up"],
    ],
    loopNote: "Rework: review findings, a verifier fail or red CI",
    askNote: "Questions and permissions",
    modesT: "Who answers the agents?",
    modesS: "You set the supervisor mode. Change it at any time.",
    supLabel: "Supervisor",
    youLabel: "You",
    modes: [
      { key: "idle", name: "Idle", big: "You answer everything.", sup: "Off. No cost.", you: "Every decision card and every PR approval.",
        card: `${ask("npm test", "implementer asks")}<div class="btns"><span class="btn deny">Deny</span><span class="btn on">Allow once</span><span class="btn">Always allow</span></div>` },
      { key: "copilot", name: "Copilot", big: "It advises. You decide.", sup: "Writes a recommendation on each card.", you: "Pick the answer and approve PRs.",
        card: `${ask("npm test", "implementer asks")}<div class="adv">Supervisor: the command stays in the worktree. Allow once.</div><div class="btns"><span class="btn deny">Deny</span><span class="btn on">Allow once</span></div>` },
      { key: "auto", name: "Autopilot", big: "It runs while you sleep.", sup: "Answers routine requests. Approves a PR only after live CI and a verifier pass.", you: "Woken only for what only you can decide.",
        card: `<div class="done">${ok}Allowed npm test in #245 <em>02:14</em></div><div class="done">${ok}Approved PR 241 · CI green · verifier pass <em>03:02</em></div>` },
    ],
    foot: "A small issue starts at Build. The plan sets the number of reviewers. In every mode, the agents cannot push to main or merge.",
  },
  "zh-CN": {
    lang: "zh",
    label: "一个需求，从 Ready 到合入",
    h1: "Agent 干活，你拍板。",
    line: "每个角色把工作交给下一个角色。引擎驱动整条流水线。你只回答问题、批准合入。",
    engineTag: "ENGINE",
    engineNote: "引擎负责派发、流转和合入每一步，本身不调用 AI 模型。",
    stages: [
      ["you", "Ready", "你", "把 issue 移到 Ready"],
      ["planner", "规划", "Planner", "范围、验收标准、评审人数"],
      ["impl", "开发", "Implementer", "在独立 worktree 写代码、跑测试，然后开 PR"],
      ["reviewer", "评审", "Reviewers", "与写代码的 Agent 互相独立"],
      ["verifier", "验证", "Verifier + CI", "针对当前 commit 给出通过或失败"],
      ["you", "批准", "你", "批准一个确定的 commit，Autopilot 下可由 supervisor 代批"],
      ["engine", "合入", "引擎", "在最新 main 上合入，然后清理"],
    ],
    loopNote: "返工：评审意见、验证失败或 CI 变红",
    askNote: "提问与权限请求",
    modesT: "谁来回答 Agent？",
    modesS: "由你选择 supervisor 模式，随时可以切换。",
    supLabel: "Supervisor",
    youLabel: "你",
    modes: [
      { key: "idle", name: "Idle", big: "全部由你回答。", sup: "关闭，零成本。", you: "每张决策卡、每个 PR 的批准。",
        card: `${ask("npm test", "implementer 请求")}<div class="btns"><span class="btn deny">拒绝</span><span class="btn on">允许一次</span><span class="btn">始终允许</span></div>` },
      { key: "copilot", name: "Copilot", big: "它出主意，你做决定。", sup: "在每张卡上写下建议。", you: "选定答案，批准 PR。",
        card: `${ask("npm test", "implementer 请求")}<div class="adv">Supervisor：命令不离开 worktree，建议允许一次。</div><div class="btns"><span class="btn deny">拒绝</span><span class="btn on">允许一次</span></div>` },
      { key: "auto", name: "Autopilot", big: "你睡觉，它照常运转。", sup: "处理常规请求；CI 实时通过且 verifier 通过后才批准 PR。", you: "只在必须由你决定时被叫醒。",
        card: `<div class="done">${ok}已允许 #245 运行 npm test <em>02:14</em></div><div class="done">${ok}已批准 PR 241 · CI 通过 · verifier 通过 <em>03:02</em></div>` },
    ],
    foot: "小需求直接从开发开始。评审人数由规划决定。任何模式下，Agent 都不能推送 main，也不能自行合入。",
  },
};

const chrome = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({ executablePath: chrome });
const page = await browser.newPage({ viewport: { width: 1600, height: 1300 }, deviceScaleFactor: 2 });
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
