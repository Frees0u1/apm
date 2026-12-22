# APM v2 会话复用、配额恢复与用量归因

> **历史文档：已被 [architecture-v3](../architecture-v3/README.zh-CN.md) 取代。** 本页是 v2 的设计记录。当前规范性文本见 [workflow/spec/](../../workflow/spec/)。

状态：实施中（PR #235）。基于 `cc9ad3e`。将 session ownership、可恢复故障、GitHub 状态和成本账作为一个完整需求交付。

## 背景与范围

12 月 7 日本机 Frees0u1/apm 录得 88 条 worker run、113 次报告追问和 57 次 overseer handoff。66 条 AGY run 中有 44 条最终缺报告，44 条的最后一条消息都明确提示配额耗尽，合计触发了 88 次追问。已有会话计量覆盖其中 37 条，17 条有计量的缺报告会话合计约 154 万未缓存输入、1,395 万缓存读取、10.4 万输出。这些数字包含正常执行阶段。Overseer 的 57 次 handoff 对应不同的新 agent ID，其中 46 次为 Claude 到 Claude，触发原因尚未记录。

当前 reconcile 会把 idle 或 error 送入报告收取。缺报告会追问，耗尽追问后会自动重试或开决策；launch 每次创建 agent，只复用 workspace。发布器还会把部分角色的 `failed` 报告映射为 issue Blocked。Overseer 的单 agent 查询异常会被吞掉，连续查询失去观测时可能建立替代会话。PR 的人工处理状态可以来自 agent 的阶段评论、标签、verifier verdict 或看板决策，修复必须覆盖这些入口。

本方案覆盖所有引擎角色和 Paseo provider。

### 本 PR 已落地的 quota 行为

Paseo SDK 0.18.2 提供 `turn_failed` 事件，其中有 `provider`、`code`、`error` 和 `diagnostic`。Backend 订阅此事件，在成功 turn 到来前保留最后一次失败信号；daemon 重启后，使用 Paseo agent 快照中的 `lastError` 作为来源，再匹配明确的 provider 错误文案。识别器覆盖 AGY Individual/Third-party、Claude 使用限额、Codex usage limit、CodeBuddy `category: quota` 和明确的通用 quota 错误；单独的 429、限流或网络错误不会触发额度暂停。

被确认的 quota 拒绝会保留原 run 和 agent，并在 Kanban 提供 **Resume** / **Restart**。引擎不会在 reset 估时后自行重试，也不会启动 overseer 来代替用户决策。Resume 是一次显式授权的原会话尝试；仍被拒绝时重新请求决定。Restart 才创建新 run 和 agent。两者都不修改 GitHub 标签、PR 状态或 verdict。

## 1. 会话、run 与 turn

| 对象 | 身份与职责 |
| --- | --- |
| Session | APM session ID、Paseo agent/workspace ID、provider session ID、目标、角色、有效执行配置及恢复状态。引擎维护当前绑定和历史。 |
| Run | 一个逻辑阶段，保留现有 run ID、outbox、report、GitHub 去重与审计。配额或连接中断后，在原 run 下继续。已交付后的下一阶段使用新 run ID，可沿用符合条件的 session。 |
| Turn | 一次消息投递及相应输出。持久化 message ID、Paseo turn ID、投递状态、上次可靠观测和结束原因。 |

有独立的 session 记录，run registry 保留每个 run 的 session reference。每 repo 的 engine lease 约束所有会话绑定、发送和恢复入口，手动 start/retry 与自动 fill 走同一协调器。每个 session 同时最多一个活跃 run，每个 run 同时最多一个待确认的引擎 turn。按绑定查 agent，`apm.run` 创建标签用于旧记录的恢复，当前归属以 registry 为准。看板、权限经纪、归档和清理都用当前绑定；历史 run 仍能打开原会话。

复用顺序如下。

1. 继续当前 run 已绑定的 session。暂时停机、provider quota 或状态无法读取都保留绑定。
2. 有新阶段时，选择同 repo、同目标、同角色且兼容的空闲 session。Implementer 可在 implement、revise、design 后续和人工回复间继承。其他角色在同目标的同一阶段恢复或继续。Verifier 的重试可回原会话。新的验证请求须按新 PR head 独立验证，重新读取证据，历史结论不计入 verdict。跨角色独立。
3. 仅在没有可用的兼容会话，或确认原会话不可继续时创建。需要新建的条件包括后端确认永久删除、provider 明确拒绝恢复、工作树或身份边界已变化、不可安全更新的权限或模型配置变化。其他 provider 只在原会话确认不可继续、没有旧绑定，或维护者明确要求迁移时获选。

兼容检查包含 provider 和准确模型、thinking、mode、工具权限和身份、workspace 及工作树归属。PR 阶段以最新 head 和审批为准。能够安全更新且已验证的配置可原地更新。权限未确认、会话忙碌、发现外部消息或 worktree 状态未知时先等待并复查。保留打开目标的 session，发布后清理本轮 outbox。归档放到目标关闭、硬停止或显式释放流程，并处理 workspace 和未提交改动。长上下文先评估 provider 原地压缩或短续跑指令，保留恢复能力。

## 2. 状态识别与可靠投递

Backend 输出统一的状态观察，包含 agent 和当前 turn、后台工作、权限、错误类别与可恢复性。Paseo SDK 0.18.2 类型里已有 `activeTurn`、`lastError`、`lastUsage`、`reload()` 和带 `messageId` 的 `send()`。现有适配器尚未传递全部信息。实现时用真实 daemon 逐 provider 验证错误和 turn 的字段、重开前后 provider session ID、message ID 的持久化和重放去重；类型声明本身无法证明这些语义。每个适配器声明已验证的能力，并提供基于现有 timeline 的恢复路径。

- 当前 turn 有合法报告时立即收取。缺报告时，优先确认 turn 已完成与对应 timeline 已落盘。无可靠完成信号时对 idle 做短时复核，对空 timeline 同样等待。只接受当前 run 和当前已确认 turn 的报告；同一 run 的早期有效 outbox 可在恢复前补收。
- 按顺序持久化发送意图、投递消息、确认 turn。发送采用稳定 message ID，用 queue 模式避免打断正在进行的工作。重启后先核对 timeline、当前 turn 或后端的投递记录，再更新本地账本。同 ID 自动重发依赖 daemon 已验证的去重保证；发送结果不明时先挂起复查。每个未确认 turn 只有一条发送意图。
- 区分 `running`、工作已完成、权限待批、查询暂时失败、provider quota、可恢复会话故障和明确永久丢失。等待原因写入 run 的结构化恢复字段，保存最近可靠观察、重试时间及原 session 绑定。配额和查询等待释放执行槽，保留目标和会话所有权，避免同目标重复调度。
- 原 session 能继续时发送短恢复指令，附当前阶段、run ID、新变化和必要 checkpoint。只有后端确认不在执行时才尝试 `reload()`，并核对恢复的是同一个 provider session。永久失效后的新会话按同一个逻辑任务续跑，使用有上限的交接，包含分支、SHA、未完成事项、最近结果和报告路径。
- 轮询超时只表示观测失败，保留绑定并有界退避。暂时无法恢复时展示故障、最近检查时间和下一次检查。明确的人工作业可以单独发出，例如必须重新认证或取回丢失的工作树。执行失败和临时基础设施故障各自有独立的恢复预算。

## 3. 配额处理与 GitHub 状态

**按会话实际命中的 provider 池冷却。** 优先采集结构化错误、重置时间和错误码。对于已取证的 AGY 后端版本，再从当前 turn 的 provider 诊断识别明确的 `Individual quota reached` 或 `Third-party quota reached`，优先验证来源。不能让源码、工具内容或 agent 的自然语言报告触发全池暂停。结合实际模型与 quotaGroup 做归属，例如 `gemini-5h` 和 `3p-5h`。只影响实际耗尽的池。结构化重置时间优先，缺失时使用有上限的指数退避，半开恢复时每个池只放一个已等待的会话试跑。单次 usage RPC 异常保留仍新鲜的最近成功快照及已建立的 cooldown，过期后进入未知并退避复查。确认不限额或窗口已过后再开放。账号或认证故障使用独立分类。

**先写恢复状态，再让调度消费。** 观察到配额拒绝后，记录 run、session、池、原因和下一次可检查时间，停止报告追问与本轮自动重试。恢复队列可幂等重建，配额事件按池和窗口合并。Paseo 缓存快照仍用于提前止损。已开展任务等原会话，尚未开展的任务可按现有策略选择可用 provider。硬停止、手动暂停、hold 和任务已关闭的语义仍优先。队列重放、自动 fill、手动和 webhook 调度都走同一个 gate。

**GitHub 只记录实际的业务结果。** 配额、查询和预期可恢复的 provider 故障写 APM 本地状态，保留 PR、Issue 和既有 verdict。看板显示等待配额/连接、预计恢复时间和会话链接。恢复不依赖新评论或人工回复，不消耗任务重试预算。Publisher 在可归因的基础设施错误上不发布 `failed` 或 `needs-user`，不触发 `Blocked`、待人工 verdict 或 retry decision。同步收敛 worker 指令及状态入口，确保 provider 故障不能从另一条路径写成业务 blocker。确有审批、冲突选择或输入缺失时，继续走现有人工流程。恢复 verifier/lander 前复核 PR head 和审批；若丢失了 merge/push 的应答，先从 GitHub 对账，再决定是否继续，禁止盲目重放写入。历史误标通过只读审计找候选，缺少完整归因时保留现有 GitHub 状态。

## 4. Overseer

复用同一会话协调器。有效的维护者认领优先。引擎会话的查询异常、空闲和配额等待均保留原绑定及待办决策，额度恢复后把积压合并发往原会话。决策按稳定 ID 记录投递和回答状态，维护者已经回答的事项不会随新会话重放。只有明确会话不可继续或维护者明确迁移才替换。替换理由、原会话状态、provider/model、上一轮投递确认和交接大小纳入审计。不再把全量旧会话默认打包给替代 overseer。

## 5. 用量与运行观测

将 `run → Paseo agent → provider session → turn → generation` 串起来。事件记录创建、复用、原地恢复、替换与原因，以及每次等待、追问和 quota gate 的观测。计量包括未缓存输入、写缓存、读缓存、输出、provider/model，以及实际可用的配额窗口。优先消费有 turn 身份的 provider 用量。AGY 用版本化的只读 adapter 从 conversation SQLite 的 generation metadata 取数，先用本机 Agent Usage 已有解码器和已匹配样本交叉校验字段和去重键。缺失明确标注，禁止把累计快照当作增量，避免 fork 重放、重扫与共享会话造成重复计费。事件不记录 prompt、附件正文或凭据。

看板按 provider、模型、角色和结果提供成功任务的创建次数、恢复次数、追问数、用量与延迟，并单列 overseer。复用的收益以同类型任务的未缓存输入、缓存读写和输出测量，同时关注报告成功率和完成时长。订阅配额压力与 API 估价分别呈现。

### Agent Usage 趋势对账

用户截图选中的「非缓存」包含新输入、缓存写入和输出，排除缓存读取。按本机 Agent Usage 的日期分桶，12 月 7 日复算为 **24.67M = 19.39M 新输入 + 3.08M 缓存写入 + 2.20M 输出**。12 月 6 日同口径约 30.80M，新输入约 13.35M。12 月 7 日截至截图总量较低，新输入却约增加 45%。该面板覆盖本机多个项目及手动会话。

| Provider | 12 月 6 日新输入 | 12 月 7 日新输入 | 变化 |
| --- | ---: | ---: | ---: |
| AGY | 2.82M | 13.74M | +10.92M |
| OpenCode | 1.27M | 5.21M | +3.93M |
| CodeBuddy | 6.61M | 0.36M | −6.25M |
| Codex | 2.52M | 0.09M | −2.43M |
| Claude Code | 0.008M | 0.002M | 约 −0.006M |

AGY 占当天新输入约 71%，其中 Gemini 4 Neon 为 10.30M。对比同模型，生成调用由 510 次增至 1,549 次，单次新输入均值由约 5.52K 增至 6.65K。按缓存读取除以总输入计算，读取占比由约 94.2% 升至 94.9%。目前数据支持调用量增长是这个模型新输入上升的主要因素，也观察到单次新输入增长。同会话继续与新会话的首轮成本仍需要逐 run 对照。前述可归因 AGY worker 样本里，新输入合计约 6.64M。截图的 13.74M 还包含未归因流量，不能全算作 APM 重建或追问。

验收同时报告每个成功交付的请求数、每请求新输入、缓存占比与新建/复用会话的首轮数据，并按模型、角色和任务分组。这样能见到减少空转的收益，也能把 provider 流量迁移与会话复用的影响分开。

## 6. 实施与验收

在一个集成分支交付完整需求。先验证 backend 能力，再实现共享会话协调器与恢复账本，改接 worker、overseer、admission、publisher 和看板，最后接用量账及迁移。更新用户文档、engine/state/config 规格和 CHANGELOG。存量 run 延迟导入已有 handle 和标签，保留旧报告与 outbox 格式；对旧的活跃绑定先对账，明确无法恢复才允许启动替代。迁移可重复执行。兼容能力不足的 backend 进入可见的等待路径；降级或回滚先停止发送、排空已投递 turn 并保留账本，避免旧调度器同时接管共享会话。

- 重放 AGY 配额样本，原 run 和 session ID 不变、零追问、冷却内同池零新启动，PR/Issue 标签与 verdict 不变。恢复后原 provider 会话只续跑一次。两个池独立隔离。
- 模拟 usage 查询报错、Paseo 连接重启、空或迟到的 timeline、发送后落盘前崩溃和并发 webhook。无重复提示、无误收旧报告、无替代建会话，健康任务仍有执行槽。
- 同目标同角色切阶段，复用会话但换 run/outbox；旧权限、角色变化、PR head 更新、手动硬停、目标关闭及外部会话活动都走各自的边界检查。
- 模拟 provider 明确不可恢复，确认只创建一个替代 agent，交接后继续同一逻辑任务。真实人工审批或输入缺失仍正确显示在看板。已完成的 merge/push 只确认一次。
- 运行 `npm run typecheck`、`npm test`、`node bin/apm-flow.mjs lint`，并在受控 Paseo 环境验证 AGY 配额、跨重启 recovery、缓存计量与 GitHub 状态。记录 provider 能力矩阵及 fixture 版本。

上线前快照、收益估计和部署后对照口径见[会话恢复上线前基线](./measurements/session-recovery-baseline.md)。
