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

**全自动管理需求迭代全流程，最大化AI订阅持续产出能力。**

APM（Agent Program Manager）承担技术项目经理（TPM）的协调工作。从需求入队、拆解和派工，到实现、评审、验证、修订、合入和善后，它把不同智能体之间的交接做成高度自动化的流水线，让互不依赖的需求并行推进。需求状态、评审记录和审批都留在 GitHub。维护者定优先级、处理需要取舍的问题，并批准可以合入的提交。

## 一条 Issue 怎么交付

![交付流程：需求入队后由监工派工，经过实现、评审和验证，需要时返回修订，由维护者审批后合入并清理。](docs/assets/readme-delivery-flow-zh-CN.png)

1. **排队和派工。** 运行在 Paseo 里的 APM 引擎从 GitHub 队列里取可执行的任务，按优先级、依赖、并发上限和 Paseo 报告的各家用量派发，每个工作智能体都是一个 Paseo 智能体。需要拆解的大任务可以先交给规划智能体，独立任务则可以同时开工。
2. **实现和审查。** 实现智能体在单独的 Git worktree 里改代码、跑测试、开 PR。评审经过自审、独立评审和最终自审，CI 对推送的提交做检查。独立验证员再核对需求、评审记录和当前提交，发现问题就交回修订。
3. **审批和合入。** 维护者批准具体提交后，合入智能体按 PR 的目标分支取合入锁，变基、等待检查、合并并清理；它不等待其他智能体，引擎把每次合入记为一条 `merged` 事件。需要人决定的事情会标出阻塞原因，让其他任务继续推进。

## 把 AI 订阅的潜力用足

- **本仓库实测 24 小时合入 51 个 PR**，其中 41 个由 APM bot 开出。
- **单个 Pro 或同级账号估算每天可合入 4–8 个小型 PR。**

[统计口径与估算方法](docs/workflow.md#throughput)。

## 亮点

- **用 GitHub 跟踪每项工作的状态。** Issue 和 PR 通过标签流转，待派、进行中、设计评审、待审批和阻塞都能在 GitHub 上看见。维护者批准的是具体提交。
- **不同智能体可以分工。** 你可以搭配 Claude Code、CodeBuddy Code（`codebuddy`）、Codex、Antigravity CLI（`agy`）、OpenCode（`opencode`）、Gemini CLI（`gemini`）或自定义 CLI，按角色配置模型、推理档位和额度池。额度用完后可按配置切换。工作智能体是由引擎启动、打标签并跟踪的 Paseo 智能体（用 `apm-flow start <role> <n>` 请引擎启动一个），每个需求一个 Paseo 工作区，智能体按角色命名；用 `--provider` 指定的智能体若已暂停会直接被拒绝，而不是悄悄换一个。无头 `agy` 按角色使用由角色策略生成的权限规则（仓库的 `.github/apm/agy-settings.json` 只能在其上追加），包括在不关闭沙箱的前提下于链接 worktree 中使用 git（[详情](docs/headless-permissions.md)）。
- **三轮评审，CI 通过才交给维护者。** 实现者先自审，再交给独立评审者并行检查，最后自己复查。`apm-flow ci` 等待推送的提交通过检查。每次智能体运行都带有唯一的运行 ID，先前运行留下的报告不会被当成当前运行的结果。
- **Issue 规范问题会提示，但不挡交付。** CI 会报告现有 issue 的标签和类型问题，但不会因此阻塞代码检查和 PR 合入。
- **引擎、负责判断的监工、机器人身份和用量统计。** 引擎自行运转整个流程——当 `PendingPick` 没有可派发的就绪任务、仍有空闲并发且服务商用量低于 `dispatch.backlog.quotaPercent` 时，引擎也会自动把最优先的 `Backlog` 议题提升到 `PendingPick`（`backlog.promote` 事件会显示在 `apm-flow status` 和 APM 面板里；`dispatch.backlog.enabled: false` 可关闭）。监工只回答引擎按规则无法决定的问题（`apm-flow overseer start`、`apm-flow decide`），并把你的长期指示记为规则（`apm-flow rules add`）。某家服务商的用量超过 `quota.pausePercent` 时，引擎会暂停它直到额度窗口重置，并通过 Paseo 的上下文交接（fork context）把重试的工作智能体或引擎创建的监工切换到下一个可用服务商。智能体按**基于角色的访问控制**运行：每个角色只能做它职责所需的事，日常工作无需问你，除 lander 以外任何人合并、推送到默认分支等少数操作无论提示词怎么写都不允许（[运作方式](docs/headless-permissions.md)）。用 GitHub App 区分智能体身份（令牌无法生成时直接报错，绝不悄悄退回你自己的登录），再通过 `apm-flow stats` 查看各角色的工时、用量和估算成本。
- **一条命令初始化、发现仓库与盘点 MCP。** `apm-flow setup` 检查环境、写入配置、同步标签、安装技能并运行 doctor。`apm-flow repos` 从本机注册表（`${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}/repositories.json`）及可选的 `--scan` 目录列出本机所有已配置 APM 的仓库。`apm-flow mcp list` 跨仓库与服务商（`claude`、`codex`、`codebuddy`、`agy`）盘点 MCP 服务器，去重共享服务器并报告各自的认证状态（[详情](docs/mcp-auth.md)）。
- **配置档（profile）与运行时覆盖。** 运行策略放在检出目录之外的本地配置档里，用 `apm-flow profile use <name>` 一步切换；工具包内置 4 个通用模板（`balanced`、`claude-only`、`codebuddy-only`、`frugal`），所有仓库开箱可用，无需复制到各业务仓库（`apm-flow profile new <name> --from repo:<template>`），仓库也仍可在 `.github/apm/profiles/` 下按需覆盖或追加专属模板。用 `apm-flow override` 临时改一个值，用 `apm-flow pause --no-new` 仅完成在途任务（不再从 PendingPick/Backlog 领取新 Issue，在途 PR 继续完成 revise/verify/land）、`apm-flow pause` 优雅关闭（drain：在跑任务完成并汇报，不再启动新任务）或 `apm-flow pause --now` 立即停止（hard off：取消并归档在跑智能体，保留工作树和队列，之后用 `apm-flow resume [--restart-stopped | --drop-stopped]` 续跑或丢弃），用 `--provider <p>` 单独暂停某家服务商，用 `apm-flow defer` 带原因推迟 Issue，用 `apm-flow config explain` 查看每个值来自哪一层。`.github/apm.yml` 不再被读取：`apm-flow migrate` 一次性导入它和 v1 状态文件（暂停、冷却、推迟、保留、仍在运行的智能体；其 Issue 或 PR 已关闭的工作不会重新启动），并删除已废弃的键（例如 `dispatch` 定时任务）且附上说明；仓库事实仍只写在该文件里时会拒绝迁移（[详情](docs/configuration.md#profiles-overrides-and-the-runtime-layer)）。
- **可选的 Paseo 看板。** 按仓库查看任务、阻塞项和活跃智能体，在 **APM** 面板里查看引擎状态（运行中、排空中与剩余任务数、已关闭、已暂停，或因额度暂停及恢复时间），通过头部菜单执行 **Finish in-flight**（仅完成在途任务）、**Drain**（优雅关闭）、**Stop now**（立即停止，确认弹窗列出将被停止的智能体）和 **Resume**（勾选续跑或丢弃被停止的任务），处理等你回应的事项（决策、权限请求）并修改运行设置，打开 PR 摘要、批准具体提交或接受设计稿，也可以预览带截图的新需求和查看用量统计。另可在看板设置的 **Webhook** 中开启（默认关闭）Paseo 主机上的 GitHub webhook 监听：GitHub 一报告变更，看板立即刷新，需要你自己准备反向代理或隧道（[详情](docs/board.md)）。

## 快速开始

先准备 Node.js 22.6 或更高版本、Git、已通过 `gh auth login` 登录的 GitHub CLI，以及至少一个智能体 CLI。

```sh
npm install -g github:Frees0u1/apm
cd your-repo
apm-flow setup
```

`setup` 会初始化配置、同步 GitHub 标签、安装检测到的智能体技能，并运行 `apm-flow doctor`。看到 `STOP` 时，按提示处理后再跑一次。安装完重启智能体会话，在新会话里让它运行 `apm-setup` 技能。依赖版本、固定版本安装和常见问题见 [安装指南](docs/setup.md)。

引擎在装有 APM 插件的 Paseo 里运行，自动为每个仓库推进。想和它沟通，就在仓库里启动监工会话（`APM_ROLE=overseer claude`，再让它运行监工）：`apm-flow overseer start` 认领仓库，并在一屏里列出所有需要判断的事项。如果要让 GitHub 清楚区分你和智能体做的操作，可以配置 GitHub App 机器人身份；若无法生成令牌，智能体会报错而不会退回你自己的登录。见 [运行引擎与监工](docs/overseer.md)和 [GitHub App 身份](docs/bot-identity.md)。

## 可选的可视化界面

Paseo 看板让你集中看到任务进度、正在工作的智能体、卡住的环节和待审批的 PR。任务卡片会按有无显示优先级、大小、议题类型和模式的小标签，并在右下角提供对应工作流状态的一键主操作按钮（**Ready**、**Start now**、**Open agent**、**Review design**、**Review**，或在有待处理事项的 Blocked 卡片上显示 **Answer**），通过 v2 引擎执行或打开对应视图；议题与 PR 卡片都支持 `Manual` 模式徽章与一键**接管（Take over）** / **交回 APM（Hand back）**开关（给议题或其关联 PR 加上 `Manual` 标签后，引擎会取消非强制的在跑任务，且不再自动提升、派发、验证或合并，除非显式使用 `--force`）。评审看板上，议题处于 Blocked 的已批准 PR 不再留在“待合并”，而是显示需要维护者回答的问题；排在另一个合并之后的已批准 PR 会显示原因（“Queued: PR #N is landing”）；批准尚未获得验证结论的代码 PR 时会弹出带警告样式的二次确认（“No verifier verdict for this commit” 与 **Approve anyway**），并锁定到当前提交。目前这个看板只在 Paseo 里运行。以后可以探索独立 Web 页面等入口，让同一套交付流程有不同的查看和操作方式。流水线的运行与审批都可以直接通过终端和 GitHub 完成。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tasks-dark.png">
  <img alt="Paseo 任务看板，显示待派、进行中、阻塞和待评审的任务，以及正在工作的智能体" src="docs/assets/board-tasks-light.png">
</picture>

```sh
paseo plugin install git:Frees0u1/apm --ref v<version>
paseo plugin update apm --ref v<version>
```

建议从发布标签安装和升级（本地目录安装仅用于开发看板）。安装后在看板中选中仓库即可。界面、截图和操作见 [Paseo 看板文档](docs/board.md)。

## 文档与贡献

详细文档目前为英文。

| 想了解什么 | 从这里开始 |
|---|---|
| 安装、升级和排查 | [安装指南](docs/setup.md) |
| 任务状态、评审、验证与合入 | [工作流](docs/workflow.md) |
| 模型路由、额度、并发和仓库配置 | [配置](docs/configuration.md) · [单个 Claude 订阅的配置与停派线](docs/configuration.md#single-claude-subscription) |
| 引擎、监工、额度和统计 | [运行智能体](docs/overseer.md) |
| 引擎：由看板引擎宿主启动的 Paseo 工作智能体、`apm-flow start`、运行登记、统一准入（`apm-flow admit`）、报告收取（先最后一条消息，再 `.apm/outbox/`）并以 bot 身份发布、验证者超时、信号队列、决策请求（`apm-flow decide`）、`apm-flow engine` | [运行智能体](docs/overseer.md#engine-core) · [规范](workflow/spec/engine.md) |
| 权限（角色策略、权限代理、预检：`apm-flow doctor`、`apm-flow identity check`）与机器人身份 | [权限](docs/headless-permissions.md) · [规范](workflow/spec/permissions.md)、[GitHub App](docs/bot-identity.md) |
| MCP 服务器盘点与认证状态（`apm-flow mcp list`） | [MCP 认证](docs/mcp-auth.md) · [规范](workflow/spec/mcp.md) |
| 设计评审与 Figma | [设计评审](docs/figma-design-review.md) |
| 反馈、开发和版本发布 | [开发指南](docs/development.md) |

正式版默认在 `0.6.x` 系列逐个递增补丁版本，版本号不带后缀。只有仓库所有者可以授权升到下一个次版本。CI 和发布工作流会在打标签前验证看板可从 Git 源安装并达到 `running` 状态。发布标签之后的日常构建会带提交哈希。

开发 APM 时，用户可见的改动要同步更新两份 README、相关文档、规范和 CHANGELOG。见 [贡献指南](CONTRIBUTING.md)、[仓库规则](AGENTS.md)和 [安全说明](SECURITY.md)。
