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

# APM：让 AI 编码智能体把 GitHub Issue 做成合入的 PR

**Agent 时代的 TPM。全自动管理需求迭代全流程，最大化 AI 订阅持续产出能力。**

APM（Agent Program Manager）是开源的 AI 编码智能体编排工具，把 GitHub Issue 从待办一路推进到合入的 PR。多个智能体并行完成规划、实现、评审和验证，每个智能体在独立的 Git worktree 中工作。你只需定优先级、回答决策、批准要合入的提交。

> [!IMPORTANT]
> **APM 目前需要在 [Paseo](https://paseo.sh) 中运行。** 运行智能体需要 Paseo。[^paseo] **不依赖 Paseo 的独立版本已在计划中。**

![APM Agents 标签页：每个 Issue 是一条泳道，依次经过规划、实现、评审、验证、审批和合入](docs/assets/board-agents-live.png)

## 一条 Issue 怎么交付

![交付流程：入队、派工、实现、评审、审批、合入](docs/assets/readme-delivery-flow-zh-CN.png)

1. **派工。** 引擎从 GitHub 挑选下一条 Issue，并为它启动智能体。[^dispatch]
2. **评审。** 智能体测试改动并开出 PR，其他智能体评审和验证这个 PR，GitHub CI 检查每次推送。
3. **合入。** 你批准一个提交，引擎合入 PR 并完成清理。[^merge] 智能体需要决策时会在看板上问你，其他工作照常推进。

## 实测效果

- **本仓库 24 小时合入 51 个 PR**，其中 41 个由 APM bot 开出。[^throughput]
- **单个 Pro 级账号每天约可合入 4–8 个小型 PR。**

## 亮点

- **GitHub 是唯一事实来源。** Issue 状态、评审和审批都以 GitHub 标签和评审的形式保存。
- **多个智能体，一个队列。** 支持 Claude Code、Codex、CodeBuddy Code、Antigravity CLI、OpenCode、Muse 和自定义 CLI。[^providers]
- **按额度调度。** 某个智能体额度用尽时，APM 暂停它并把工作交给其他智能体。
- **Supervisor 智能体。** 它盯着整个流程，给你建议，或替你处理常规请求。[^supervisor]
- **默认安全。** 每个智能体只拿到本角色需要的权限，不能推送到 `main`，也不能自行合入 PR。[^permissions]
- **通知。** 你决定哪些事件需要通知你。

## 看板

看板集中展示每个仓库的队列、智能体、待决策事项和 PR，手机上也能用。

| For you | Tasks |
|---|---|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-reviews-dark.png"><img alt="For you 标签页，列出等你处理的决策" src="docs/assets/board-reviews-light.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png"><img alt="Tasks 看板，按状态分列显示 Issue" src="docs/assets/board-tasks-light.png"></picture> |
| **APM** | **Stats** |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-apm-dark.png"><img alt="APM 标签页，显示运行中的智能体、引擎和 Supervisor 模式" src="docs/assets/board-apm-light.png"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-stats-dark.png"><img alt="Stats 标签页，显示合入 PR 数、周期时间、成本和权限请求" src="docs/assets/board-stats-light.png"></picture> |

截图使用模拟数据。[^screenshots]

## 快速开始

需要 [Paseo](https://paseo.sh)、Node.js 22.6 或更高版本、Git、GitHub CLI（`gh`）和至少一个支持的智能体 CLI。

```sh
npm install -g github:Frees0u1/apm
cd your-repo
apm-flow setup
paseo plugin install git:Frees0u1/apm --ref v0.7.2
```

然后在 Paseo 中打开看板，选择仓库并打开引擎。把一条 Issue 移到 `Ready`，智能体就会开始工作。[^setup]

## 文档

详细文档目前为英文。

| 主题 | 文档 |
|---|---|
| 安装与升级 | [安装指南](docs/setup.md) |
| Issue 状态、评审与合入 | [工作流](docs/workflow.md) |
| 模型、额度与配置档 | [配置](docs/configuration.md) |
| 引擎与 Supervisor | [运行智能体](docs/running-agents.md) · [Supervisor 指南](docs/supervisor.md) |
| 权限、机器人身份与 MCP | [无头权限](docs/headless-permissions.md) · [Bot 身份](docs/bot-identity.md) · [MCP 认证](docs/mcp-auth.md) |
| 看板与设计评审 | [看板](docs/board.md) · [功能地图](docs/board-feature-map.md) · [设计评审](docs/figma-design-review.md) |
| 最佳实践、开发与版本发布 | [最佳实践](docs/best-practices.md) · [开发指南](docs/development.md) · [更新日志](CHANGELOG.md) |

见 [贡献指南](CONTRIBUTING.md)、[仓库规则](AGENTS.md) 和 [安全说明](SECURITY.md)。

## 注释

[^paseo]: APM 引擎和看板以 Paseo 插件形式运行。`apm-flow` CLI 不依赖 Paseo，可用于安装、状态查询和配置，但无法单独运行交付循环。
[^dispatch]: 引擎依据队列优先级、依赖关系、可用并发和服务商额度挑选 Issue。较大的 Issue 会先交给规划智能体拆解。
[^merge]: 只有在基于最新 `main` 的 CI 通过且验证通过后，引擎才会合入，随后删除分支并关闭 Issue。见 [合入规范](workflow/spec/merge.md)。
[^throughput]: 统计口径见 [Throughput](docs/workflow.md#throughput)。每日数字为估算值。
[^providers]: 每个角色可以使用不同的服务商、模型和额度池，并自动切换。见 [服务商参考](docs/configuration.md#provider-reference)。
[^supervisor]: Supervisor 有三种模式：`idle`、`copilot`（在决策卡上给出建议）和 `autopilot`（在严格规则下处理常规权限并批准合格的 PR）。
[^permissions]: 无论提示词怎么写，权限规则都会生效。智能体通过 GitHub App 写入 GitHub，不使用你的个人登录。每次发布到 GitHub 的内容都经过隐私检查。
[^screenshots]: 截图由 `npm run screenshots` 基于模拟数据生成。
[^setup]: 如果 `apm-flow setup` 输出 `STOP`，按提示处理后重新运行。然后让你的智能体运行 `apm-setup` 技能。升级插件用 `paseo plugin update apm --ref v<version>`。
