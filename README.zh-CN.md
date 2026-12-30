<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong> | <a href="https://frees0u1.github.io/apm-community/home/zh-CN/">主页</a>
</p>

<p align="center">
  <img alt="APM：让 AI 编程智能体像团队一样交付。从 GitHub Issue 到合入的 PR，规划、开发、评审、验证并行推进" src="docs/assets/readme-hero-zh-CN.jpg">
</p>

# APM：AI 编程智能体的项目经理

**一个人带一支 AI 研发团队。** APM（Agent Program Manager）是开源的多智能体研发编排工具，把 Claude Code、Codex 等 AI 编程智能体组织成一条交付流水线。各智能体自动从 GitHub 领取 Issue，依次拆解、写代码、自测、评审并验证，最后由你拍板合入。

你不用盯着每个会话、复制粘贴提示词，也不用担心智能体乱改主分支。你只做三件事：**排优先级、回答问题、批准合入**。

> [!IMPORTANT]
> **目前需要配合 [Paseo](https://paseo.sh) 使用**，APM 的引擎和看板都运行在 Paseo 里。[^paseo]
> **脱离 Paseo 的独立版本正在规划中。**

## 为什么用 APM

- **智能体像团队一样分工。** 规划、开发、评审、验证由不同角色接力完成，写代码的智能体从不给自己打分。
- **每个改动都有人把关。** 自测、独立评审、验证、GitHub CI 层层把关。你批准指定提交后，引擎在最新的 `main` 上合入该提交。[^merge]
- **订阅不再闲着。** 六种智能体 CLI 共享一个工作池[^providers]，一个账号的额度用完，下一个接着干。本仓库实测 24 小时合入 51 个 PR。[^throughput]
- **Supervisor 让工作不停转。** Copilot 模式下，Supervisor 在每个决策上给建议。Autopilot 模式下，Supervisor 处理常规请求、批准合格的 PR，遇到需人工拍板的事项才通知你。[^supervisor]
- **规矩由你定。** 每个角色只拿本角色需要的权限，你可以自己加 `allow`、`ask`、`deny` 条目。任何智能体都不能推送 `main`，也不能自行合入。[^permissions]
- **越用越聪明。** 修 bug 时，只要条件允许，就补上能拦截该 bug 的检查；verifier 会记录每条经验。你指定各类工作必用的 skill，verifier 会核对每次运行是否加载。
- **一切留在 GitHub。** 需求状态、评审意见、审批记录都是 GitHub 上的标签和评论，团队照常协作，不需要新的系统。

## 一条需求怎么变成合入的代码

![一条 Issue 从 Ready 到合入的交付流程，APM 引擎托起各个角色 Agent。你负责把 Issue 放进 Ready 和最终批准。Idle 模式下 Supervisor 待命、不耗 token；Copilot 模式下 Supervisor 在审批时给建议；Autopilot 模式下 Supervisor 自动审批，重要事项仍由你决定](docs/assets/readme-delivery-flow-zh-CN.png)

1. **派工**：把 Issue 放进 `Ready`，引擎按优先级和依赖关系挑选 Issue，并启动智能体。[^dispatch]
2. **开发与评审**：智能体在独立的 Git worktree 里写代码、跑测试、开 PR，再由其他智能体评审和验证。
3. **合入**：你在看板上批准，或在 Autopilot 模式下由 Supervisor 批准。引擎自动合入、关闭 Issue、清理现场。中途需要你拍板时，智能体会在看板上提问，其他工作不受影响。

各项功能的详细介绍见 [APM 主页](https://frees0u1.github.io/apm-community/home/zh-CN/)。

## 看板一览

所有仓库的进展、待办决策和待评审 PR 都在一个看板里。手机和浏览器上都能用，界面支持中文和英文。

| Agents：每条需求走到哪一步 | For you：等你拍板的事 |
|---|---|
| <img alt="Agents 标签页：每个 Issue 是一条泳道，依次经过规划、实现、评审、验证、审批和合入" src="docs/assets/board-agents-live.png"> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-reviews-dark.png"><img alt="For you 标签页，列出等你处理的权限请求、需求草稿和智能体提问" src="docs/assets/board-reviews-light.png"></picture> |
| **Tasks：按状态管理需求** | **Stats：交付效率与成本** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png"><img alt="Tasks 看板，按状态分列显示 Issue" src="docs/assets/board-tasks-light.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-stats-dark.png"><img alt="Stats 标签页，显示合入 PR 数、周期时间、成本和权限请求" src="docs/assets/board-stats-light.png"></picture> |

截图为模拟数据。[^screenshots]

## 快速开始

准备好 [Paseo](https://paseo.sh)、Node.js 22.6+、Git、已登录的 GitHub CLI（`gh`），以及至少一个 AI 编程智能体 CLI。

```sh
npm install -g github:Frees0u1/apm#v0.7.5
cd your-repo
apm-flow setup
paseo plugin install git:Frees0u1/apm --ref v0.7.5
```

在 Paseo 里打开 APM 看板，选择仓库、打开引擎，再把一条 Issue 移到 `Ready`，智能体就开工了。[^setup]

## 早期开发中

APM 仍处于早期开发阶段，欢迎试用、提 Issue、提 PR，一起共建。

如果你手上有“就缺个程序员”的项目，欢迎在 [Discussions](https://github.com/Frees0u1/apm/discussions) 里聊聊合作。

## 文档

除最佳实践外，其余详细文档目前为英文。

| 主题 | 文档 |
|---|---|
| 常见问题 | [FAQ](docs/faq.md) |
| 安装与升级 | [安装指南](docs/setup.md) |
| Issue 状态、评审与合入 | [工作流](docs/workflow.md) |
| 模型、额度与配置档 | [配置](docs/configuration.md) |
| 引擎与 Supervisor | [运行智能体](docs/running-agents.md) · [Supervisor 指南](docs/supervisor.md) |
| 权限、Bot 身份与 MCP | [无头权限](docs/headless-permissions.md) · [Bot 身份](docs/bot-identity.md) · [MCP 认证](docs/mcp-auth.md) |
| 看板与设计评审 | [看板](docs/board.md) · [功能地图](docs/board-feature-map.md) · [设计评审](docs/figma-design-review.md) |
| 最佳实践、开发与版本发布 | [最佳实践](docs/best-practices.zh-CN.md) · [开发指南](docs/development.md) · [更新日志](CHANGELOG.md) |

参与贡献请看 [贡献指南](CONTRIBUTING.md)、[仓库规则](AGENTS.md) 和 [安全说明](SECURITY.md)。

## 注释

[^paseo]: APM 引擎和看板以 Paseo 插件形式运行。`apm-flow` 命令行不依赖 Paseo，可以完成安装、查看状态和修改配置，但交付流程本身需要 Paseo 才能运行。
[^throughput]: 51 个 PR 中有 41 个由 APM bot 开出。单个 Pro 级账号估算每天可合入 4–8 个小型 PR。统计口径见 [Throughput](docs/workflow.md#throughput)。
[^merge]: 引擎只在验证通过、且基于最新 `main` 的 CI 通过后才合入。见 [合入规范](workflow/spec/merge.md)。
[^providers]: 支持 Claude Code、Codex、CodeBuddy Code、Antigravity CLI、OpenCode、Muse，也可以接入自定义 CLI。每个角色可以分别指定提供方、模型和额度池，额度不足时自动切换。见 [提供方参考](docs/configuration.md#provider-reference)。
[^permissions]: 权限规则不受提示词影响。智能体以 GitHub App 身份写入 GitHub，不使用你的个人账号；所有发到 GitHub 的内容都会先做隐私检查。
[^supervisor]: Supervisor 有三种模式：`idle`（关闭）、`copilot`（只给建议）、`autopilot`（在严格规则下处理常规权限请求并批准合格的 PR）。
[^dispatch]: 引擎会综合队列优先级、依赖关系、空闲并发和各提供方额度来派工。较大的 Issue 先交给规划智能体拆解。
[^screenshots]: 截图由 `npm run screenshots` 基于模拟数据生成；首图由 `scripts/readme-hero/render.mjs` 生成，交付流程图由 `scripts/readme-flow/render.mjs` 生成。
[^setup]: 如果 `apm-flow setup` 输出 `STOP`，按提示处理后重新运行；之后让你的智能体运行 `apm-setup` 技能完成校验。升级插件：`paseo plugin update apm --ref v<版本号>`。
