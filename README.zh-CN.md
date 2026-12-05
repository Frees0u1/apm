<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/svg/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/brand/svg/logo-color.svg">
    <img alt="APM — Agent Program Manager" src="docs/assets/brand/svg/logo-color.svg" width="319" height="80">
  </picture>
</p>

<h1 align="center">APM — Agent Program Manager</h1>

<p align="center">
  <strong>为“人与编码智能体共同交付”的 GitHub 仓库而生的工作流看板，以及不绑定模型厂商的 AI 智能体编排套件。</strong>
</p>

<p align="center">
  用标签驱动的状态机、自动化多轮代码评审、CI 门禁，以及交互式 <a href="https://paseo.sh">Paseo</a> 看板（<code>apm</code> + <code>apm-flow</code>），通过 <strong>Claude Code</strong>、<strong>Codex</strong> 和 <strong>Antigravity CLI（<code>agy</code>）</strong> 管理 GitHub Issue 与 Pull Request。
</p>

<p align="center">
  <a href="https://github.com/Frees0u1/apm/actions/workflows/ci.yml"><img src="https://github.com/Frees0u1/apm/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Frees0u1/apm/releases"><img src="https://img.shields.io/github/v/release/Frees0u1/apm?color=20744A" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Frees0u1/apm?color=3b82f6" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22.6-339933?logo=node.js&logoColor=white" alt="Node.js >= 22.6"></a>
  <a href="https://paseo.sh"><img src="https://img.shields.io/badge/Paseo-plugin%20%3E%3D0.18.2-20744A" alt="Paseo Plugin >= 0.18.2"></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/agents-Claude%20%7C%20Codex%20%7C%20AGY-6366f1" alt="Supported Agents: Claude, Codex, AGY"></a>
  <a href="https://github.com/Frees0u1/apm/stargazers"><img src="https://img.shields.io/github/stars/Frees0u1/apm?style=flat" alt="GitHub Stars"></a>
</p>

<p align="center">
  <a href="#亮点">亮点</a> &middot;
  <a href="#快速开始">快速开始</a> &middot;
  <a href="#截图">截图</a> &middot;
  <a href="#工作流">工作流</a> &middot;
  <a href="#选择你的用法">用法</a> &middot;
  <a href="#文档">文档</a>
</p>

---

## 亮点

- **GitHub 原生状态机** — Issue 与 PR 通过明确的状态标签流转（`Backlog`、`Triage`、`PendingPick`、`Working`、`PendingDesign`、`PendingReview`、`Blocked`），审批信号只来自人，且审批绑定到具体提交。
- **不绑定厂商的多智能体编排** — 可运行 **Claude Code**、**OpenAI Codex**、**Antigravity CLI（`agy`）**或任意自定义 CLI，按角色配置模型档位、推理强度、额度池，额度耗尽时自动切换。
- **三轮评审 + CI 门禁** — 请人评审之前，实现者会先自审、并行请独立评审者审查、再终审，并等待推送后的提交 CI 变绿（`apm-flow ci`）。
- **交互式 Paseo 看板插件** — 多仓库泳道与实时的 overseer 状态、按状态着色的列、PR 与进行中 Issue 卡片上可点击的智能体头像、仅陈述事实的 PR 摘要、绑定提交的 **Approve** / **Accept**、**New request**（支持截图上传或粘贴），以及智能体 **Stats** 统计视图。
- **安全的无人值守运行与机器人身份** — 可用 overseer 技能交互运行，或用 `apm-flow dispatch` 按计划无头运行；配有本地权限配置（`apm-flow permissions`）、可选的 GitHub App 机器人署名（`identity: app`），以及按角色统计 token 与成本（`apm-flow stats`）。
- **一条命令完成安装** — `apm-flow setup` 检查前置条件、初始化配置、同步 GitHub 标签、安装各 CLI 的技能，并用 `apm-flow doctor` 校验仓库。

APM（**Agent Program Manager**）由共用同一份规范的两部分组成，面向人和 AI 智能体共同工作的 GitHub 仓库：

- **看板**，一个 [Paseo](https://paseo.sh) 插件：每个仓库一条泳道，显示 overseer 状态；Issue 按状态列展示；PR 评审看板；绑定提交的批准；智能体 **Stats** 视图和 **New request**，全部使用你自己的 `gh` 登录。详见[看板详解](docs/board.md)和 [OVERVIEW.md](OVERVIEW.md)。
- **工作流套件**，即 `apm-flow` 加智能体技能：标签驱动的状态机、评论协议，以及让智能体领取 Issue、提交经过评审的 PR、并在维护者批准后合并的技能。支持 Claude Code、Antigravity CLI（`agy`）、Codex，或任何你配置的智能体 CLI。

## 快速开始

你需要 [Node.js](https://nodejs.org) 22+ 和 [git](https://git-scm.com/downloads)。其余依赖由 `apm-flow setup` 提示：已用 `gh auth login` 登录的 [GitHub CLI](https://cli.github.com) 2.48+，以及一个智能体 CLI（[Claude Code](https://claude.com/claude-code)、[Codex](https://github.com/openai/codex) 或 Antigravity CLI（`agy`））。然后三条命令：

```sh
npm install -g github:Frees0u1/apm           # 最新代码；用 #v<version> 固定到某个发布版本（见 Releases）；fork 请换成自己的 owner
cd your-repo                                 # 你克隆 GitHub 仓库所在的文件夹
apm-flow setup
```

`apm-flow setup` 会检查工具、写入配置、同步标签、为发现的智能体 CLI 安装技能，并运行 `apm-flow doctor`。遇到需要你处理的事，它会以 `STOP` 停下并准确说明该做什么；做完后再运行一次 `apm-flow setup` 即可。

接着重启你的智能体会话，并在新会话里说“Run the apm-setup skill”。要运行整个循环，在仓库里启动 `APM_ROLE=overseer claude`，让它“run the overseer”。`setup` 之后剩下的事项、EACCES 的处理、把安装交给智能体做、以及如何保持安装健康：见 [docs/setup.md](docs/setup.md)（英文）。

## 截图

### 任务看板 — 按状态着色的列

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/board-tasks-light.png">
  <img alt="APM Tasks board showing state-colored columns (PendingPick, Working, Blocked, PendingReview) and live agent avatars on Working cards" src="docs/assets/board-tasks-light.png">
</picture>

*由状态机约束的列，每个状态一组颜色（`PendingPick` 蓝、`Working` 绿、`Blocked` 红、`PendingReview` 紫），`Working` 卡片（以及任何有活跃智能体的列）上显示智能体头像。*

### PR 评审 — 仅陈述事实的摘要与绑定提交的 Approve

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-reviews-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/board-reviews-light.png">
  <img alt="APM PR Reviews board showing To review, Working, and Pending merge columns with an expanded facts-only PR summary and commit-pinned Approve button" src="docs/assets/board-reviews-light.png">
</picture>

*可展开的仅陈述事实的 PR 摘要，以及绑定提交的 **Approve** 和 **Accept** 操作。此截图早于 **Revise** 列。*

## 工作流

```mermaid
stateDiagram-v2
  [*] --> Backlog: maintainer or agent files work
  [*] --> Triage: issue forms, or scope needs a decision
  Triage --> PendingPick: maintainer hands it to an agent
  Backlog --> PendingPick: scheduled, or picked when the queue is empty
  PendingPick --> Working: agent claims
  Working --> PendingDesign: Design mode, draft PR
  PendingDesign --> Working: draft marked ready, or feedback
  Working --> PendingReview: 3 review rounds and PR, or revised, CI green
  PendingReview --> Working: maintainer asks for changes
  Working --> Blocked: needs a maintainer
  Blocked --> Working: reply, the agent resumes
  Blocked --> PendingPick: reply to a manual block
  PendingReview --> [*]: approved, rebased, CI green, merged, verified

  classDef queue fill:#dbeafe,stroke:#3b82f6,color:#1e3a8a
  classDef agent fill:#dcfce7,stroke:#16a34a,color:#14532d
  classDef maintainer fill:#ffedd5,stroke:#ea580c,color:#7c2d12
  class Backlog,PendingPick queue
  class Working agent
  class Triage,PendingDesign,PendingReview,Blocked maintainer
```

颜色表示“球在谁手里”：**蓝色**在队列中等待智能体，**绿色**智能体正在处理，**橙色**等待维护者。图中未画出（为了让入口状态排在顶部）：维护者可以把 `Triage` 的 Issue 推迟到 `Backlog`；对 PR 使用 `/reject` 会把其 Issue 退回 `Triage`。缺少输入时，任何状态都可以转到 `Blocked`。完整图示和所有规则见 [states.md](workflow/spec/states.md)（英文）。

只有维护者能发出信号：对最新提交的 Approve 评审、对自己 PR 在最新提交之后的 `/approve`、`/reject`，或任何其他评审评论（返工）。评审轮次、CI 门禁、verdict 标签、设计评审、合并和 overseer 循环：见 [docs/workflow.md](docs/workflow.md)（英文）。

## 选择你的用法

| 你想要 | 安装 | 然后 |
|---|---|---|
| 只要看板 | `paseo plugin install git:<owner>/apm` | 在看板里选择仓库；不需要工作流 CLI |
| 在 Claude Code 里交互运行 overseer | `npm i -g github:<owner>/apm` | `apm-flow skills install --provider claude`；启动 `APM_ROLE=overseer claude`，然后说 “run the overseer” |
| Codex | 同一个 CLI | `apm-flow skills install --provider codex`；Codex 运行 work-issue、polish-pr 和 verifier |
| 无人值守运行 | 同一个 CLI | 在 `.github/apm.yml` 中设置 `schedule.jobs: [dispatch]`，然后 `apm-flow schedule install` |

智能体默认以你的 `gh` 登录身份行动；若想让它们的工作与你的区分开，请配置[机器人身份](docs/bot-identity.md)（`identity: app`，强烈推荐）。

## 文档

详细文档目前只有英文版。

| 主题 | 页面 |
|---|---|
| 安装详解：`apm-flow setup` 做了什么、剩下哪些事、升级 | [docs/setup.md](docs/setup.md) |
| 配置：两个配置文件、模型、额度池、推理强度、多提供方路由、额度回退 | [docs/configuration.md](docs/configuration.md) |
| 工作流：评审轮次、CI 门禁、verdict 标签、设计评审、合并、overseer 循环 | [docs/workflow.md](docs/workflow.md) |
| 运行智能体：overseer、spawn、watch、无人值守 dispatcher、backlog 挑选、`apm-flow stats` | [docs/overseer.md](docs/overseer.md) |
| Paseo 看板：泳道、New request、Reviews 与 verdict、智能体头像、Stats 视图 | [docs/board.md](docs/board.md) |
| 各提供方的无头权限（Claude Code、Codex、`agy`） | [docs/headless-permissions.md](docs/headless-permissions.md) |
| 机器人身份（GitHub App） | [docs/bot-identity.md](docs/bot-identity.md) |
| 用于设计评审的 Figma | [docs/figma-design-review.md](docs/figma-design-review.md) |
| 反馈、开发、版本与发布 | [docs/development.md](docs/development.md) |

正式版默认在 `0.6.x` 系列逐个递增补丁版本，版本号不带后缀。只有仓库所有者可以授权升到下一个次版本。发布标签之后的日常构建会带提交哈希。

另见：[workflow/spec/](workflow/spec/)（协议）、[CONTRIBUTING.md](CONTRIBUTING.md)、[SECURITY.md](SECURITY.md)、[CHANGELOG.md](CHANGELOG.md)，以及设计记录 [docs/workflow-kit-plan.md](docs/workflow-kit-plan.md)。

## 反馈与贡献

发现 `apm-flow` 或某个技能的 bug？在任意目录运行 `apm-flow feedback bug --title "…" "What I ran, what I saw, what I expected."` 即可提交（[详情](docs/development.md#feedback)）。参与 APM 自身开发：`npm ci`、`npm run typecheck`、`npm test`、`node bin/apm-flow.mjs lint`（[docs/development.md](docs/development.md)）。

**保持 README 同步。** 凡是改动用户可见内容（命令或参数、配置项、技能行为、工作流、CI、安装或发布），都要在同一个 Pull Request 中更新两个 README（[README.md](README.md) 与本文件）和 `docs/` 中承载细节的页面，同时更新 CHANGELOG 与规范。智能体按 [AGENTS.md](AGENTS.md) 遵守同一规则。
