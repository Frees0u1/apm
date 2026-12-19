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

# APM：Agent 时代的 TPM

**全自动管理需求迭代全流程，最大化 AI 订阅持续产出能力。**

APM（Agent Program Manager）负责协调 AI 编码智能体，覆盖从需求入队到合入的完整交付流程。不同角色的智能体在各自独立的 Git worktree 中并行完成规划、实现、评审、验证和修订。需求状态、评审记录和审批都留在 GitHub。维护者负责定优先级、处理阻塞决策，并批准可以合入的具体提交。

## 一条 Issue 怎么交付

![交付流程：需求入队后由引擎派工，经过实现、评审和验证，需要时返回修订，由维护者审批后由引擎合入并清理。](docs/assets/readme-delivery-flow-zh-CN.png)

1. **派工和实现。** 运行在 Paseo 内的 APM 引擎根据队列优先级、依赖关系、可用并发和额度从 GitHub 挑选可执行的需求。它为每个工作智能体创建独立的 Git worktree，较大的需求会先交给规划智能体拆解。
2. **评审和验证。** 实现智能体在推送和交接前运行配置的检查与本地测试，并完成自审。随后独立评审者并行审查 PR，GitHub CI 检查每次推送，独立验证员对照计划核查 PR。每次运行都有唯一的运行 ID，不会误用旧报告。
3. **审批和合入。** 维护者批准具体提交。CI 通过且验证通过后，APM 引擎直接合入 PR、删除分支、关闭 Issue 并清理会话（[合入规范](workflow/spec/merge.md)）。需要人工决策时，智能体将需求标记为 `Blocked`，其他任务继续推进。

## 把 AI 订阅的潜力用足

- **本仓库实测 24 小时合入 51 个 PR**，其中 41 个由 APM bot 开出。
- **单个 Pro 或同级账号估算每天可合入 4–8 个小型 PR。**

统计口径与估算方法见 [Throughput](docs/workflow.md#throughput)。

## 亮点

- **GitHub 原生状态机。** Issue 和 PR 通过明确的 GitHub 状态标签从待办流转到合入，维护者始终针对具体提交审批（[工作流](docs/workflow.md)）。
- **多服务商协同调度。** 支持 Claude Code（`claude`）、CodeBuddy Code（`codebuddy`）、Antigravity CLI（`agy`）、Codex（`codex`）、OpenCode（`opencode`）、Muse（`muse`）以及自定义 CLI。可按角色配置模型、推理档位和额度池，并在触达上限时自动切换（[服务商参考](docs/configuration.md#provider-reference)）。
- **本地测试、独立评审与 CI 裁决。** 实现者在推送和交接前在本地运行配置的检查与测试；其他角色不跑本地测试，直接读取 GitHub CI 结果（[实现、自审与评审](docs/workflow.md#implementation-self-review-and-reviewers)）。
- **引擎、三模式 Supervisor 与机器人身份。** 引擎自动运转交付循环，在 `Ready` 为空时自动提升合适的 `Backlog` 需求，并在额度达到 `quota.pausePercent` 时暂停对应服务商（[运行智能体](docs/running-agents.md)）。Supervisor 支持 `idle`、`copilot`（在决策卡上给出建议）和 `autopilot`（在严格授权门禁下自动处理常规权限、卡顿与合格 PR 审批）三种模式（[Supervisor 指南](docs/supervisor.md)）。智能体通过 GitHub App 机器人身份写入 GitHub，绝不回退到你的个人登录（[Bot 身份](docs/bot-identity.md)）。
- **基于角色的访问控制。** 每个角色仅获得完成本职工作所需的权限。无论提示词如何诱导，向默认分支推送或直接合并 PR 等禁止操作都会被拦截（[无头权限](docs/headless-permissions.md)）。
- **配置档、运行时覆盖与仓库发现。** 运行策略保存在检出目录之外的本地配置档中，可用 `apm-flow override` 临时覆盖配置，并优雅暂停或恢复运行（[配置档、覆盖与运行时层](docs/configuration.md#profiles-overrides-and-the-runtime-layer)）。可用 `apm-flow repos` 列出本机所有 APM 仓库，用 `apm-flow mcp list` 跨服务商盘点 MCP 服务器认证状态（[MCP 认证](docs/mcp-auth.md)）。
- **可选的 Paseo 看板。** 按仓库分泳道查看进度、控制引擎、回答决策、批准提交、提交新需求、查看用量统计，并在 Agents 标签页观看带回放的生产线（[Paseo 看板](docs/board.md)）。

## 快速开始

前置条件：

- Node.js 22.6 或更高版本
- Git
- GitHub CLI（`gh`），并已通过 `gh auth login` 登录
- 至少一个支持的智能体 CLI

安装 APM 并初始化仓库：

```sh
npm install -g github:Frees0u1/apm
cd your-repo
apm-flow setup
```

后续步骤：

1. 如果 `apm-flow setup` 输出 `STOP`，按提示处理后重新运行 `apm-flow setup`。
2. 重启你的智能体会话，让它运行 `apm-setup` 技能以完成校验和机器人身份配置。
3. 安装下方的 Paseo 插件启动引擎，或在仓库中运行 `apm-flow supervisor start` 查看状态与待处理决策。

固定版本安装、手动配置与故障排查见 [安装指南](docs/setup.md)；为智能体配置 GitHub App 身份见 [Bot 身份](docs/bot-identity.md)。

## 可选的可视化界面

Paseo 看板集中展示一个或多个仓库中的排队需求、活跃智能体、阻塞项和待评审 PR。你可以在看板中控制引擎、切换 `Manual` 模式、批准提交、接受设计稿、提交新需求并查看用量统计。其 Agents 标签页把每个工作项显示为穿过五个工位的一条泳道，并可回放过去的事件。不使用看板时，也可以完全通过终端和 GitHub 运行整套流程。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png">
  <img alt="Paseo 任务看板，显示待派、进行中、阻塞和待评审的任务，以及正在工作的智能体" src="docs/assets/board-tasks-light.png">
</picture>

从发布标签安装和升级插件：

```sh
paseo plugin install git:Frees0u1/apm --ref v<version>
paseo plugin update apm --ref v<version>
```

安装后打开看板并选择你的仓库。本地目录安装仅用于开发看板。界面截图与操作说明见 [Paseo 看板文档](docs/board.md)。

## 文档与贡献

详细文档目前为英文。

| 想了解什么 | 从这里开始 |
|---|---|
| 安装、升级与故障排查 | [安装指南](docs/setup.md) |
| 任务状态、评审、验证与合入 | [工作流](docs/workflow.md) · [合入规范](workflow/spec/merge.md) |
| 模型路由、额度、配置档与仓库设置 | [配置](docs/configuration.md) · [单个 Claude 订阅配置](docs/configuration.md#single-claude-subscription) |
| 三模式 Supervisor（`idle`、`copilot`、`autopilot`） | [Supervisor 指南](docs/supervisor.md) · [Supervisor 规范](workflow/spec/supervisor.md) |
| 引擎核心、运行时控制、额度与统计 | [运行智能体](docs/running-agents.md#engine-core) · [引擎规范](workflow/spec/engine.md) |
| 角色权限、权限代理与机器人身份 | [无头权限](docs/headless-permissions.md) · [权限规范](workflow/spec/permissions.md) · [Bot 身份](docs/bot-identity.md) |
| MCP 服务器盘点与认证状态 | [MCP 认证](docs/mcp-auth.md) · [MCP 规范](workflow/spec/mcp.md) |
| 设计评审与 Figma 捕获 | [设计评审](docs/figma-design-review.md) |
| 看板视图、控件与功能名称 | [看板](docs/board.md) · [看板功能地图](docs/board-feature-map.md) |
| 并行智能体的代码布局、交接与成本 | [最佳实践](docs/best-practices.md) |
| 反馈、开发与版本发布 | [开发指南](docs/development.md) |

见 [贡献指南](CONTRIBUTING.md)、[仓库规则](AGENTS.md) 和 [安全说明](SECURITY.md)。
