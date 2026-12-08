<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

# APM 架构 v2：调研报告

状态：**方案，待维护者评审**（2026-12-06）。对应 Epic [#169](https://github.com/Frees0u1/apm/issues/169)。

2026 年 12 月实际跑交付流程时，接连出现了一串故障：
- overseer 停摆；
- 换一个 overseer 接管后，正在进行的工作没人跟踪；
- verdict 没有落到 PR 上；
- worker 被拒绝执行需要的命令；
- 切换运行模式要靠手改 YAML。

本目录先用数据确认这些问题，再找出它们共同的根因，最后给出一次性解决的架构升级方案。正文为英文（仓库文档统一用英文），本页是中文概要。

## 目录

1. [问题确认](01-findings.md)：本仓库实际运行的数据、5 个根因、overseer 启动慢的原因、每个 issue 对应到哪个修复。
2. [以 Paseo 为平台](02-paseo-platform.md)：Paseo 0.19.1 已经提供的能力（agent、事件、权限请求、用量、worktree），以及需要先做的验证。
3. [Worker 生命周期架构](03-lifecycle-architecture.md)：引擎、运行登记表（run registry）、启动器（launcher）、结果交付、唤醒机制、overseer 改为决策 agent、权限。
4. [配置与运行状态](04-config-and-runtime-state.md)：现状调研、仓库事实与运行策略的区分、分层与多套配置方案、运行时条目、看板 Control 页、迁移。
5. [实施计划](05-delivery-plan.md)：一条集成分支、各工作流、验收场景、待讨论问题。
6. [状态面板设计](06-status-panel-design.md)：看板上的 APM 面板，分"状态"和"设置"两个 tab。
7. [权限：配置声明、工具强制](07-permissions-design.md)：POSIX 命令解析器与全量工具归一化（Shell、文件、搜索、网络、子 Agent、MCP）、四层求值模型（硬不变量、个人授权与方案规则、仓库与内置默认规则、能力兜底）、工作树级配置下发与 约 50 ms 快速代理审批、`pr-assets push` 与 `.apm/tmp/` 受控临时目录、Broker 托管应急放行（`unattended-allow`）、工具链（`explain`、`replay`）、可度量的询问与可审查授权。对应 issue [#206](https://github.com/Frees0u1/apm/issues/206)。
8. [会话复用、配额恢复与用量归因](08-session-recovery.md)：跨阶段与配额冷却期的会话复用、不污染 GitHub 标签的 `Resume` / `Restart` 决策，以及按轮次归因的用量统计。
9. [APM v2 部署设计：Deploy 看板视图、`deployer` 运行与部署历史](09-deployment-design.md)：看板 **Deploy** 视图（已合并提交卡片、线上分界线、按提交锁定的触发确认、实时运行横幅与历史审计）、引擎托管的 `deployer` 角色（`deploy` 权限策略与 `deployed` / `failed` / `needs-user` 报告契约）、`apm-deploy` 技能与本地 `.github/apm/deploy.md`（替代手工 `post-merge.md`）、手动与 `onMerge` 路径触发、引擎直写的 `deployments.jsonl` 账本（明确 #164 与 #166 的取舍）、单目标串行安全机制及 7 个 S/M 实施切片。对应 issue [#189](https://github.com/Frees0u1/apm/issues/189)。

## 方案概要

**问题出在结构上，有五处：**
- 没有一个组件负责 worker 从启动到交付结果的全过程。
- 运行记录归属于某个 overseer 会话，每次换人接管都会被归档。
- 事件循环由 LLM 驱动，它必须记得每次重启 watch。
- 结果能否到达 GitHub，取决于 worker 自己有没有发帖权限。
- 策略和配置在多个地方各自计算，结果互相矛盾。

**解决办法：**
- **确定性引擎：** 跑在 APM 的 Paseo 插件里，负责整个循环。每一轮做五件事：拉一次 GitHub 快照、对账所有运行、交付结果、路由、补满容量；信号存在持久队列里。
- **运行登记表：** 以每次运行为单位，归仓库所有。每次运行都有身份、平台句柄和明确的结束状态，结束状态包括 `lost`（失联）和 `no_report`（结束了但没有报告）。换人接管时不移动任何记录。
- **worker 都是 Paseo agent：** 所有角色都经过同一个启动器和同一道准入检查。worker 带标签，看板可以直接显示。报告以结构化输出返回。权限请求先由代理（broker）按角色策略处理，超出策略的留给维护者决定。
- **由平台交付结果：** 引擎先从最后一条消息、再从 outbox 文件里收取报告，再用 bot 身份发到 GitHub。
- **overseer 改为决策 agent：** 只回答简短的决策请求，并记录维护者交代的规则。它不再轮询、不再数并发槽位，小模型也能胜任。
- **配置 v2：**
  - 仓库里只放仓库事实（labels、maintainers、测试命令这类团队共用的设定）和推荐的配置方案模板。
  - 每台机器、每个仓库在 worktree 之外各自保存多套配置方案，同时只有一套生效，一条命令或一次点击就能切换。
  - 临时覆盖、暂停、hold、延后、规则都是带有效期和修改人的结构化条目。
  - 每个生效的配置值都能查到来源。
- **看板 Control 页：** 显示健康状况、当前配置方案、带来源标记的生效配置、各 provider 和 quota、运行时条目、运行列表、待决策和待批权限，并能在确认后直接修改。

## 已定决策

| 议题 | 决定 |
|---|---|
| 平台 | 只实现 Paseo 后端；CLI 进程、在其他 agent 内启动这两种后端只保留接口，不实现。不为 v1 保留任何兼容 |
| 引擎 | 每个仓库一个实例，由 APM 插件托管 |
| overseer | 确定性引擎跑循环，overseer agent 只做判断（可以用小模型） |
| 范围 | 一次性全部完成，在一条集成分支上开发，作为一个版本发布，不计成本 |
| 配置位置 | 放在 worktree 之外，每台机器、每个仓库各一份；仓库里只放模板；支持多套方案一键切换 |
| 看板能改什么 | 切换方案、编辑本地方案、或加一条有时限的临时覆盖；不改提交到仓库的文件（[4.6](04-config-and-runtime-state.md#46-board-control-page)） |
| 合并与部署 | 分开：落地只做分支合并和清理（分支、worktree、agent、标签），并记录一个 `merged` 事件，不等待其他 worker；部署另走独立流程，不在 v2 范围内（[5.4](05-delivery-plan.md#54-merge-and-deploy-decided-separate)） |
| 状态面板 | 两个入口都要（泳道上的引擎芯片、工具栏 `APM` 段）；面板可以直接启动 overseer；深色主题由颜色变量自动推导，不单独画（[6.7](06-status-panel-design.md#67-decisions-maintainer-2026-12-06)） |
| 权限"始终允许" | 写成仓库本地 `permissions.yml` 里的一条授权，对所有配置方案生效（[4.3](04-config-and-runtime-state.md)） |

## 状态面板 Figma

[APM status panel — Status & Settings (architecture v2)](https://www.figma.com/design/HA237YDG47fhgQpDsBXnEn)：封面、基础样式、组件、状态和设置两个 tab（宽屏和窄屏）、确认与临时覆盖对话框、关键状态。目前只有浅色主题。说明见 [06](06-status-panel-design.md)。
