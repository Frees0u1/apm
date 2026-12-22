<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

# APM 架构 v3：单一写入 + 确定性引擎

状态：**已采纳并已实现**（2026-12-09 起草）。这是当前架构，规范性文本见 [workflow/spec/](../../workflow/spec/)，例如 [engine.md](../../workflow/spec/engine.md)、[merge.md](../../workflow/spec/merge.md)、[states.md](../../workflow/spec/states.md)。来源：[#271](https://github.com/Frees0u1/apm/issues/271)（单一写入架构报告）、[#272](https://github.com/Frees0u1/apm/issues/272)（挂起决策混乱），以及本机 2026-12-06 至 12-09 的运行记录。本页是完整的设计记录；[英文页](README.md)是概要。

## 目录

0. [为什么要改：运行数据](#0-为什么要改运行数据)
1. [设计原则](#1-设计原则)
2. [角色](#2-角色)
3. [生产线](#3-生产线)
4. [Planner：计划、验收条件、Size、评审要求](#4-planner计划验收条件size评审要求)
5. [Implementer：唯一写入者，待命到合并](#5-implementer唯一写入者待命到合并)
6. [Reviewer：可选，只提意见](#6-reviewer可选只提意见)
7. [Verifier：只管过程合规](#7-verifier只管过程合规)
8. [引擎合并](#8-引擎合并)
9. [Supervisor：常驻，讲人话](#9-supervisor常驻讲人话)
10. [决策](#10-决策)
11. [鲁棒性：生产线不能轻易断](#11-鲁棒性生产线不能轻易断)
12. [权限与本地测试](#12-权限与本地测试)
13. [GitHub 设置：只做建议，不做依赖](#13-github-设置只做建议不做依赖)
14. [Board](#14-board)
15. [模型观测与筛选](#15-模型观测与筛选)
16. [与 #271 的差异](#16-与-271-的差异)
17. [交付切片](#17-交付切片)
18. [重启后迁移（待讨论）](#18-重启后迁移待讨论)
19. [未决问题](#19-未决问题)

---

## 0. 为什么要改：运行数据

数据来自 258 个 run、108 个决策和 `events.jsonl`。

| 现象 | 数据 | 根因 |
|---|---|---|
| 一次修改换一个 agent | 42 个 issue 跑了 157 次 implementer，用了 **151 个不同的 agent**；#152 换了 12 个 agent，跨 3 个模型 | 复用前提条件太多；no_report、配额不足、profile 变更都默认新建 agent |
| 拿不到报告 | implementer 有 59 次 no_report（agy:gemini 占 50/89，56%）；verifier 用 agy:claude-gpt 时 14/15 次 no_report | 拿不到报告就换人重来，上下文丢一次 |
| Lander 效果差 | 43 次 lander 只有 19 次 done | 让没有上下文的 LLM 做确定性的 git 操作；冲突最后仍要交给 implementer |
| 决策过多 | 108 个决策，约 85% 由维护者亲自回答；其中 41 个只是问"要不要新建 agent" | 换人需要审批，而换人本身就不该发生 |
| Supervisor 不稳定 | 3 天里 supervisor 交接事件 61 次 | 只在有决策时才被唤醒，配额或绑定一变就换人 |
| 独立 reviewer 常缺席 | 最近 40 个 PR 中只有 18 个提到第 2 轮，其中 7 个有 slice 未完成 | reviewer 由 implementer 自己拉起，agy 没有权限，turn 结束时一起被杀 |

## 1. 设计原则

1. **单一写入**：只有 Implementer 改代码。所有修改，包括评审意见、CI 失败、冲突、维护者评论，都回到同一个 issue 的同一个 Implementer 会话。
2. **确定性的事交给引擎**：等 CI、路由、合并、清理、归档都由代码完成，不交给 LLM。
3. **严格批准**：只有维护者 approve 的 commit 正好是当前 head 时才合并。head 一动，就重新验证、重新批准。这条由引擎自己检查，不依赖 GitHub 端的设置。
4. **测试两道门**：Implementer 推送前本地测试必须通过；GitHub CI 是最终的门。其他角色都不跑测试。
5. **生产线鲁棒**：外部故障只会让流程等待，不算失败；失败先重试，重试不成就上报卡点，绝不静默，也绝不丢弃已有的工作（见第 11 节）。
6. **少决策**：能用规则决定的不问人；必须问人的，supervisor 先给出建议。
7. **不绑定 GitHub 的仓库设置**：APM 是开源项目，用户的仓库设置各不相同。流程的正确性只靠引擎自己的检查；GitHub 端的 ruleset 等设置只作为建议，由用户自行决定（第 13 节）。

## 2. 角色

| 角色 | 类型 | 生命周期 | 能写什么 | 不做什么 |
|---|---|---|---|---|
| **Engine** | 确定性代码 | 常驻 | 标签、bot 评论、合并、清理、归档 | 不解决冲突，不做判断 |
| **Planner** | LLM | 每个 issue 一次，出计划后结束 | issue 上的 `apm:plan`、`Size:*`、子 issue | 不写代码，不派活 |
| **Implementer** | LLM | **绑定 issue，从领取待命到合并或关闭** | 代码、PR、PR 评论 | 不合并，不判断 CI 是否该过 |
| **Reviewer** | LLM，只读，可选 | 每个 head、每个关注点一次 | 无（报告由引擎发布） | 不改代码，不跑测试，不判断"要不要修" |
| **Verifier** | LLM，只读 | 每个最终 head 一次 | 无（报告由引擎发布） | 不看 CI，不跑测试，不挑代码质量 |
| **Supervisor** | LLM | 每个仓库一个，常驻，模型固定 | runtime 条目（规则、hold、pause）、决策和建议、状态叙述 | 不定 Size，不做计划，不碰代码和 GitHub 状态 |

**删除的角色**：lander、escalated lander、light-tier lander、`escalate` 状态、merge-lock CLI（引擎有 lease，本身就是串行执行），以及 deployer 的残留。

> 术语：文中"Implementer"都指**绑定到这个 issue 的那个会话**。实现里的绑定记录是 `implementers/<issue>.json`，不再另起"owner"之类的新概念。

## 3. 生产线

```
Backlog / Ready
  └─[Planner]→ apm:plan（AC、Size、评审要求）──（L → 拆成子 issue，父 issue 变成 tracker）
Ready + 有计划
  └─ 绑定 Implementer → 实现 → 本地测试 → 推送，开 PR（初次提交 H0）
初次提交 H0（整个 PR 生命周期只有这一次）：
  └─ 计划里有 reviewer 时：引擎并行启动 N 个 reviewer → 等全部交回 → 汇总意见 → 一次性发给 Implementer
        Implementer 处理全部意见 → 本地测试 → 推送
        （reviewer 报告没有全部交回之前，Implementer 不能送审，除非维护者 approve）
每一次送审（handover to verifier）前：
  └─ Implementer 用 ponytail 自查"上次送审以来的改动"并修复 → 本地测试 → 推送 → awaiting-approval
        （第一次送审没有"上次"，看整个 PR）
送审 head H：
  └─ CI 绿 → [Verifier] 只查过程合规，结论绑定这个 head
        fail / CI 红 / 维护者评论 → 回到 Implementer（同一个会话）→ 修改 → 再次送审（再做一次增量自查）
        pass + CI 绿 → 卡片标为"可批准"，等维护者 approve
Approve H（commit_id == head）
  └─[Engine] gh pr merge --squash --match-head-commit H
        成功 → 删分支、关 issue、清标签、memory collect、归档 Implementer 和 workspace、发 merged 事件
        任何失败 → 原文转给 Implementer → 新 head → 重新验证 → 重新批准
```

**每个 head 上的门控规则**：

- 某个 head 的 CI 红了，就不在这个 head 上启动 verifier，已经在跑的取消。失败先交给 Implementer。
- Verifier 只在 Implementer 报告 `awaiting-approval` 之后启动，中间的 head 不验证。
- Reviewer 只在初次提交 H0 上启动一次。之后的任何 head（修改、CI 修复、冲突解决）都不会再启动 reviewer。
- **Reviewer 门**：计划派发的 reviewer 报告没有全部交回之前，引擎不接受送审（Implementer 报告 `awaiting-approval` 会被挂起，不启动 verifier）。唯一的例外是维护者 approve 了当前 head（见第 6 节）。
- 所有 reviewer、verifier、CI 的结果都绑定到 head。针对旧 head 的结果只存档，不触发任何动作。

## 4. Planner：计划、验收条件、Size、评审要求

**触发条件**：Ready 或 Backlog 中的 issue，缺少可信的 `apm:plan`，或者没有 Size 标签。

**冻结规则**：

- Implementer 开工前，维护者改了 issue 正文或发了评论，计划失效，重新规划。
- Implementer 开工后，计划冻结。维护者之后的评论作为修改意见发给 Implementer，Implementer 在 PR 里写明哪里偏离了计划。
- Implementer 报告 `split` 时，拆出的子 issue 交给 Planner 规划。
- 计划不需要维护者批准，L 级的 tracker 除外。

**产出**：在 issue 上发一条评论，前面是给人看的计划，最后是一个机器可读的块。

```
<!-- apm:plan -->
目标 / 范围 / 不做什么 / 涉及的文件和接口 / 风险

验收条件
- [ ] AC-1 …
- [ ] AC-2 …

评审：1 位 reviewer。理由：改动引擎路由，影响所有 run。
```

```apm-plan
{"v":1,"size":"M",
 "ac":["AC-1 …","AC-2 …"],
 "nonGoals":["…"],
 "review":{"reviewers":[{"focus":"tick.mjs 并发与 lease","paths":["workflow/lib/engine/**"]}],
           "why":"改引擎路由，影响所有 run"}}
```

- 同时给 issue 打 `Size:S/M/L` 标签。L 拆成子 issue，父 issue 改为 tracker。范围不清楚时报告 `needs-user`，issue 进入 Blocked。
- **评审要求**：只决定 reviewer 的人数和各自关注点。reviewer 是**可选**的，人数为 0 到 `review.maxReviewers`，只在初次提交上审一次，没有第 2 轮。改动涉及 `review.criticalPaths` 时**至少 1 位**。`why` 必填。自查不由计划决定：每次送审前都做（第 5 节）。
- **准入**：没有计划的 issue，`admit()` 不会启动 Implementer。

Skill 调整：新增 `skills/apm-plan-issue`；从 supervisor skill 中删除 sizing 和 planning 两节；work-issue skill 中"写计划"一步改为"读计划，写偏离说明和 AC 对照表"。#224 可以关闭。

## 5. Implementer：唯一写入者，待命到合并

**绑定**：`implementers/<issue>.json` 记录 `{ issue, pr, agent{kind,agentId,sessionKey}, provider, model, thinking, worktree, since, history[] }`。一个 run 等于发给这个会话的一轮工作，有以下几种：

| 轮次 | 触发 |
|---|---|
| `implement` | 开工 |
| `review-fix` | reviewer 意见汇总送达 |
| `revise` | verifier fail，或维护者评论、changes requested |
| `ci-fix` | 当前 head 的 CI 红 |
| `sync-main` | 引擎合并失败（冲突或被拒） |

每一轮发出的消息里都写明：当前 head、需要处理的内容，以及**上次送审的 head**（第一次送审时为空）。

**送审前的增量自查**：每一次报告 `awaiting-approval` 之前，Implementer 都要用 ponytail 自查并修复，**只看上次送审以来的改动**：

- 第一次送审：看整个 PR（`<default>...HEAD`），这时 reviewer 意见的修改也包含在内。
- 之后的送审：只看上次送审 head 之后本分支自己的提交。同步 main 的 merge 提交只看冲突解决的部分（`git show --remerge-diff`），不重新审 main 带进来的代码。
- 自查发现的问题在同一轮内修完，修复本身不再触发新一轮自查，留到下一次送审（如果有的话）一起看。
- 引擎记录每次送审的 head，作为下一次增量自查的起点；verifier 据此核对。

**收件箱**（单一写入的前提）：

- 同一时间只跑一轮。
- 会话忙的时候到达的事件，并入下一轮一起发送。
- 针对旧 head 的事件直接丢弃。

**每一轮开始时都先读 GitHub**：计划、未处理的维护者评论、最新的 reviewer 和 verifier 报告、CI 状态、当前 head。这样即使是新会话，也能接上进度。

**会话恢复**（禁止"不读状态就从零开始"）：

1. 原会话还在：直接发送；权限模式变了，就用 `set_agent_mode` 改过来，不再因此拒绝复用。
2. 原会话没了：记为卡点，由维护者确认（`retry`，"在同一模型上替换会话"）后，用 `forkContext` 交接给**同一个模型**。替换就是新建 agent，引擎不会自己做（2026-12-10 维护者决定）。
3. 无法 fork：确认后用同一个模型新开会话，靠上面"先读 GitHub"那条规则补上进度，并记录 `run.handoff {context:"github"}`。
4. 换模型（例如长时间没有配额）：supervisor 给建议，维护者确认。

**模型固定**：issue 用开工时的模型做到底，profile 的改动只影响新 issue。**profile-mismatch 这类决策因此不再存在。**

**配额不足**：原地挂起，配额恢复后自动继续，不管等多久都不记卡点、不开决策（一个 provider 可能一周后才恢复）。要换到有配额的模型，只能由维护者在看板上对这个 run 点 Hand off（或 `apm-flow engine handoff <run> [--to <provider>]`）：implementer 的 issue 改绑到所选 provider，下一轮在那里继续；其他角色的 run 取消，在所选 provider 上新起一个。引擎和 supervisor 都不会自己交接。

**拿不到报告**：只对同一个会话追问，最多 2 次，之后记为卡点。**永远不会因为没交报告就新建 agent。**

**容量**：只统计正在跑一轮的 Implementer。待命的会话由 `dispatch.maxOpenIssues` 限制总数，控制 worktree 和会话的数量。

**本地测试**：推送前 `npm run typecheck` 和与改动相关的测试必须通过，每次送审前跑完整的 `npm test`。PR 正文写明跑过的命令、结果和对应的 head。

## 6. Reviewer：可选，只提意见

- 由**引擎**按计划启动，不再由 Implementer 自己拉起。只读，**每个 PR 只在初次提交上启动一次**（不管派了几位），之后任何 head 都不会再启动。provider 轮流分配，尽量与 Implementer 不同。
- 报告格式（补上 engine.md "Left for later" 里的 reviewer envelope）：

  ```apm-report
  {"v":1,"role":"reviewer","issue":12,"pr":34,"head":"<sha>","status":"reviewed","focus":"…",
   "findings":[{"file":"…","line":42,"scenario":"…","suggestion":"…"}]}
  ```

  **只提意见，不判断要不要修**：没有 must/should 之分，也没有"是否阻塞"字段。
- **Implementer 必须逐条处理**：默认修复。只有当意见与事实不符（描述的场景在代码里不存在）时，才可以不修，并且要写出证据。Verifier 会检查这一点。
- **报告没交齐就不能送审**：
  - reviewer 启动失败或拿不到报告时，换一个 provider 自动重试 1 次。
  - 仍然交不齐：记为卡点，supervisor 向维护者说明是哪位 reviewer、为什么没回来，送审保持挂起。卡片显示 `Reviewer 1/2 · 等待`。
  - **维护者 approve 当前 head 即放行**：没交回的 reviewer 记为"由 <维护者> 放行跳过"，取消仍在跑的 reviewer。已经交回的意见照常发给 Implementer 处理；处理后 head 变了，按严格批准规则需要重新 approve。
  - 放行只能由维护者做，supervisor 只能建议。
- 卡片显示格式见第 14 节。

## 7. Verifier：只管过程合规

只检查以下几项：

1. 每条维护者评论都逐字引用，并核对是否已落实。
2. 每条 AC 在 PR 的对照表中都有对应，且声称的改动确实出现在 diff 里。
3. 计划偏离有说明。本次送审的增量自查有记录，范围正好从上次送审的 head 开始。按计划的 reviewer 人数执行（只在初次提交上）；没交回的 reviewer 必须有维护者的放行记录。每条 reviewer 意见有修复的 commit，或有基于事实的不修理由（"小""罕见"不算理由）。
4. PR 正文写了本地测试的命令、结果和 head。
5. 仓库规则：按 AGENTS.md 同步了 docs 和 spec；指定了 reviewer；没有提交 `.github/apm.yml`；design draft 的截图符合规范；verifier memory 中的 invariants 没有被违反。

**不做**：看 CI、跑任何命令、判断测试覆盖、挑代码质量。

## 8. 引擎合并

`engine/merge.mjs` 替代 `landing.mjs` 和 launcher 中的 lander prompt，同时提供命令 `apm-flow merge <pr>`，供 polish-pr 和维护者手动使用。

**前置条件**（缺一不可）：维护者 approve 的 commit 等于当前 head；该 head 上有 `Verdict:Pass`（或维护者选择了 Approve anyway）；必需检查全绿。

| 合并结果 | 处理 |
|---|---|
| 成功 | 删分支、关 issue、清标签、memory collect、归档 Implementer 和 workspace、发 merged 事件 |
| 检查还在跑 | 等待，不算失败 |
| 冲突，或 GitHub 拒绝合并 | 把原始错误转给 Implementer（`sync-main`），之后在新 head 上重新验证、重新批准 |
| head 和批准的 commit 对不上 | 不合并；走新 head 的验证流程，并请维护者重新批准 |
| GitHub 限流、网络错误 | 退避重试，长时间不成就记为卡点 |
| 没有 issue 的独立 PR 失败 | 进入 Blocked，交给维护者 |

引擎不预设 GitHub 的设置，以 GitHub 实际返回的结果为准：仓库不要求分支与 main 同步时，落后不会阻止合并，只有真正冲突才退回 Implementer；要求同步的仓库，GitHub 拒绝合并时同样按上表退回 Implementer 同步。

## 9. Supervisor：常驻，讲人话

- 每个仓库一个，模型固定。配额不足时排队等待，不换人；只有 agent 确实不存在了才用 fork 交接。
- **卡点事实**由引擎在每个 tick 确定性地计算，写入 `stalls.json`：
  - 某一轮长时间没有进展；
  - 配额挂起过久（只提醒你何时恢复、可以在看板上 Hand off，不开决策）；
  - issue 状态 N 小时没变；
  - 决策或权限请求超时没人处理；
  - CI 红了但 Implementer 没有在跑；
  - 合并反复失败；
  - reviewer 缺席；
  - 某个 provider 拿不到报告的比例过高。
- **唤醒时机**：出现新的卡点或决策、有 PR 合并、维护者提问时立即唤醒；此外每 30 分钟检查一次，有变化才唤醒。
- **产出**：
  1. `apm-flow supervisor say` 写入状态叙述，显示在 board 的 APM 面板上。固定三段：**现在在做什么 / 卡在哪、为什么 / 需要你做什么**，每一项附一键操作。
  2. 决策：可以直接决定"让同一个 Implementer 重试"和"暂停这个 issue"。换模型、放弃、新开会话这类，只能用 `apm-flow decide recommend <id> <option> --why` 给建议，由维护者一键确认。
  3. 规则、hold、pause，和现在一样。

## 10. 决策

- **只剩两类**：
  - `implementer-handoff`：要换模型。
  - `stalled`：重试次数用完。选项：`retry`（同一会话或合并再试）、`fresh`（同模型新开会话，读 GitHub 而不带旧对话，旧会话归档）、`hold`（暂停）、`drop`（放弃：取消 run、释放会话、关闭 PR 保留分支、issue 回 Triage）。supervisor 只能答同一会话或合并的 `retry` 和 `hold`；会新建 agent 的选项（reviewer、verifier、planner、孤儿 issue 的 `retry`，以及 `fresh`）和 `drop` 只能由维护者确认，supervisor 可以建议。预算内的那一次自动重跑保留。

  needs-user 不算决策，走 Blocked，由 supervisor 向维护者说明。
- **删除的决策**：no_report 重试、配额选择、profile-mismatch、escalate、为 lander 或 verifier 新建 agent 的审批。
- **同一目标、同一类决策只保留一个**。新决策会关闭旧的，并留下指向新决策的链接。run 的 note 只写一个指向决策的指针。
- **每个决策都列出事实**：原模型、拟用模型、当前配额、每个选项会发生什么。选项的文字里不出现"创建 agent"之类让人以为要手动操作的说法。

这一节吸收了 #272：它描述的问题大部分随着第 5 节的改动一起消失，剩下的去重和"写明事实"在这里落实。

## 11. 鲁棒性：生产线不能轻易断

1. **先记意图，再做副作用**：建会话、发消息、合并之前，先把意图写盘。重启后按意图继续，利用幂等键避免重复执行。
2. **外部故障只是等待**：GitHub 限流、Paseo 断连、配额不足都是等待状态，恢复后自动继续，不算失败，也不开决策。
3. **失败不自动新建 agent**（2026-12-10 维护者决定，先把问题暴露出来）：verifier、planner、reviewer 的 run 丢失、没有报告或失败，以及 implementer 会话没了，都立即记为卡点；重新起 run 或替换会话只能由维护者确认，supervisor 可以建议。同一会话内的补救照旧：没交报告时追问两次，会话还在时把丢失的一轮再发给它。每个卡点都附上 run 留下的证据（每轮从发出到结束的秒数、最后一条消息的开头、后端错误），用来分辨是 provider 的问题（没被识别的额度墙、崩溃）还是任务本身的问题。不会有静默失败，也不会自动丢弃已经做完的工作。
4. **结果按 head 生效**：旧 head 的结果不触发动作。这样不会被迟到的结果打乱，重启后也不会重复处理。
5. **Implementer 串行处理，事件合并**：同一时间只跑一轮，不会收到互相矛盾的指令。
6. **不会陷入无限循环**：
   - Reviewer 每个 PR 只启动一次（初次提交），之后任何改动都不会再触发。
   - 自查只看上次送审以来的增量，修复不触发新一轮自查；范围随修改变小，不会自我放大。
   - Verifier 复查只看上次的阻塞项（现有规则）。
   - 计数上限：verifier fail 后的修改最多 3 次，ci-fix 每个 head 最多 3 次，sync-main 最多 3 次；每个 issue 的 Implementer 总轮数最多 15 轮。任何一项超出都记为卡点，由 supervisor 说明，等维护者处理。
7. **缺席要可见，放行要有人负责**：reviewer 缺席会挂起送审，但不会让生产线静默停住：它作为卡点由 supervisor 说明，维护者一次 approve 就能放行。Implementer 在等待期间保持待命，不会被归档或替换。
8. **单引擎靠 lease**：tick 崩溃后，下一个 tick 从磁盘上的状态继续，tick 之间不依赖内存。

## 12. 权限与本地测试

**权限改动**：

- Tier 0 规则从"只有 lander 能调用 `gh pr merge`"改为"**任何 agent 都不能合并**，只有引擎进程用 App token 合并"。App 已有 Contents 读写权限。
- 删除 `land` 策略。`implement` 策略加入 `test` 能力，broker 已经能识别 `npm test`、`npm run typecheck`、`node --test …`，Implementer 执行这些命令会自动通过。
- Reviewer 和 verifier 继续用 `review` 策略，不包含 `test`。
- AGENTS.md、CONTRIBUTING.md 和 work-issue skill 的"禁止跑测试"改为"只有 Implementer 跑本地测试，其他角色只看 CI"。`apm-flow ci` 仍然只给维护者用。

**让测试能在沙箱里跑**（基于阅读代码，尚未实际运行）：

| 问题 | 位置 | 修改方式 |
|---|---|---|
| 往工作区外写临时文件 | 43 个测试文件和 `test/setup.mjs` 使用 `os.tmpdir()` | `setup.mjs` 把 `TMPDIR` 指向 `<worktree>/.apm/tmp/test-<pid>`，测试代码本身不用改 |
| 依赖全局 git 配置 | 23 个测试会启动 git 子进程 | `setup.mjs` 设置 `GIT_CONFIG_GLOBAL`（指向临时文件）、`GIT_CONFIG_NOSYSTEM`，以及作者相关的环境变量 |
| 监听本地端口 | `webhook.test.ts` | 注入 `createServer`，测试用假服务器，不开真实端口（#279）。规则：测试不碰端口、socket 和网络；做不到隔离就不写这个测试 |
| 测试被策略禁止 | `policy.mjs:51` | 见上面的"权限改动" |

**验收标准**：每个 implementer provider 在 headless 模式下，于 worktree 内跑完 `npm run typecheck` 和 `npm test`，`events.jsonl` 中没有出现权限请求。

## 13. GitHub 设置：只做建议，不做依赖

- APM 是开源项目，用户的仓库设置各不相同。流程不依赖任何 GitHub 端的 ruleset 或分支保护：严格批准（批准的 commit 必须等于当前 head）、CI 门控、reviewer 门，都由引擎自己检查。
- 文档（`docs/setup.md`）给出**建议**的 ruleset：要求 PR、至少 1 个批准、必需检查、推送后作废旧批准（`dismiss_stale_reviews_on_push`）。是否启用由用户自己决定。
- `apm-setup` 不修改 ruleset。`doctor` 不因 ruleset 报错，最多给出一条提示信息。#261 按这个口径处理，不并入本方案。

## 14. Board

**Issue / PR 卡片**新增一行流程进度：

```
计划 ✓ · Reviewer 1/2 · 送审 #2（自查 ✓） · CI ✓ · Verifier ✓ · 可批准
```

- **Reviewer `x/y`**：y 是计划派发的人数，x 是实际交回报告的人数。`1/1` 表示齐了；`1/2 · 等待` 表示还差一份，送审挂起，卡片上提示"approve 当前 head 可放行"；`1/2 · 已放行` 表示维护者放行跳过了缺席的 reviewer。没有安排 reviewer 时显示"Reviewer —"。
- 悬停可以看到每位 reviewer 的关注点、provider 和状态（运行中、已交回、重试中、缺席）。
- **送审 #n**：第几次送审；"自查 ✓"表示这次送审的增量自查有记录。悬停显示自查范围（上次送审 head → 本次 head）。
- **Implementer 状态**：运行中（第几轮、哪一种）、待命、配额等待、卡住。

**APM 面板**：supervisor 的状态叙述（三段式）、卡点列表、决策卡片上的"Supervisor 建议"和一键采纳按钮。

**删除**：lander、escalate、land 相关的状态和按钮。

## 15. 模型观测与筛选

先观测，不急着下结论：

- stats 增加按"provider × 模型 × 角色"统计的指标：拿不到报告的比例、平均轮数、每个 issue 的成本、verifier 首次通过率、被 reviewer 提意见的数量。
- 运行一段时间后，用执行日志做一轮筛选，为每个角色留下最合适的模型，写进共享配置。
- 在这之前不调整 provider 列表。指标异常时作为卡点，由 supervisor 提醒。

## 16. 与 #271 的差异

| 项目 | #271 | 本方案 |
|---|---|---|
| 解决冲突后的批准 | 机械 rebase 可以沿用原批准 | 一律重新批准 |
| Reviewer 怎么安排 | 引擎按 Size 和风险路径路由 | Planner 在计划里指定，可选；关键路径至少 1 位；每个 PR 只在初次提交上审一次 |
| Reviewer 的输出 | 结构化 findings | 只提意见，不判断要不要修；Implementer 必须处理 |
| 自查 | 1 轮 | 每次送审前一次，只看上次送审以来的改动 |
| 本地测试 | 只跑定向测试 | 推送前跑 typecheck 和相关测试，送审前跑全量 |
| Supervisor | 治理角色 | 常驻；计算卡点、用直白的话说明状态、对决策先给建议 |

定稿后，把 #271 的正文更新为本方案。

## 17. 交付切片

| # | 切片 | 依赖 |
|---|---|---|
| 1 | 本地测试能在沙箱里跑：setup.mjs、`implement` 策略加入 `test`、AGENTS.md 和 skill 同步修改 | — |
| 2 | Implementer 绑定与单一写入：收件箱、模型固定、`set_agent_mode`、拿不到报告只追问、会话恢复顺序 | — |
| 3 | 引擎合并，删除 lander：快照读取 CI、门控规则、Tier 0 改动 | 2 |
| 4 | Planner：apm-plan 块、Size、计划准入、冻结规则 | — |
| 5 | Reviewer 由引擎启动：envelope、按计划派发、reviewer 门与维护者放行 | 2, 4 |
| 6 | Verifier 精简为过程清单 | 4, 5 |
| 7 | 决策整合（吸收 #272） | 2 |
| 8 | Supervisor 常驻：`stalls.json`、状态叙述、建议 | 7 |
| 9 | Board：流程进度行、Reviewer `x/y`、放行提示、面板 | 3, 5, 8 |
| 10 | 重启后迁移、docs 和 spec 全面更新（含第 13 节的设置建议） | 全部 |

本方案落地后会过时的 issue：#224、#262、#229、#249 和 #250 的大部分、#272。

## 18. 重启后迁移

不提供 `migrate` 命令。升级后重启引擎即可：加载配置时先清理本机 profile，引擎的第一个 tick 再升级状态目录（`state.json` 记 `{ v: 3 }`，之后跳过），变更列表作为 `upgraded` 事实进入 supervisor 的 watch，由它汇报。规格见 `workflow/spec/engine.md` 的 "Upgrade on restart"。

### 18.1 本机现状（2026-12-10 盘点）

| 状态 | Frees0u1-apm（与 paseo-apm 同一目录） | Frees0u1-job-manager |
|---|---|---|
| run 记录 | 258 个 | 20 个 |
| 未结束的 lander run | 15 个（no_report 9、lost 4、failed 2），全部已 routed；另有 1 个已 cancelled 但未 routed | 4 个 failed，已 routed |
| 挂起的 run | implementer #154 一个（suspended，没有 v3 绑定） | 无 |
| 未处理的决策 | 0 | 0 |
| `merge-lock.json` | PR #260 的过期锁（12-08） | 空 |
| profile | 6 个，其中 5 个含 lander 键；`permissions.yml` 有 3 条 lander 授权 | — |

另外：状态根目录里有测试留下的目录（`local-apm-*`、`acme-widgets`、`octo-repo`），来自没有测试沙箱的旧版本测试；v3 的测试已不再写这里。

### 18.2 做法（已实现）

1. **配置**（`workflow/lib/config/upgrade.mjs`，每次加载配置时运行，幂等）：删除 v3 不再接受的 map 键（`lander` 角色和 `land` 策略：`dispatch.roles/capacity.lander`、`providers.<p>.roles.lander`、`providers.<p>.pools.<pool>.roles.lander`、`permissions.rules.lander`）和 `permissions.agentCreation`，以及 `permissions.yml` 里 lander 的授权。改动的文件旁留备份（`.bak-<时间>`），每处改动记 `profile.upgrade` 事件。删除会破坏文件时（别处仍引用的锚点）不动，报告出来由你手改。
2. **lander run**：已 routed 的不动；未 routed 的标为 routed，未结束的同时改成 `cancelled`（"lander removed in v3"）。
3. **implementer 绑定**：有未结束 implementer run（活跃或挂起）却没有绑定的 issue，用最新那个 run 的 agent、provider、model、thinking、worktree 建绑定，`since` 取 run 的准入时间，该 run 成为当前 turn。挂起的 run 原地等配额，恢复后继续；去掉 v2 的 profile-mismatch 暂停标记。#154 按此沿用挂起的 run。
4. **已开 PR 但没有绑定的 issue**：不预先建绑定，下一个事件到来时按正常流程绑定。
5. **决策**：已删除类别的未处理决策标 `dismissed`；仍有卡点的由 v3 重新开出。
6. **文件清理**：删除 `merge-lock.json`；`awaiting_approval` 的 run 改回 `queued`。
7. **汇报**：状态升级的变更（含第 1 步的 profile 清理）记一条 `upgrade` 事件，watch 据此出一个 `upgraded` 事实（保留一天），叫醒 supervisor 汇报。没有任何变更（新仓库）时不出事实。
8. **不动**：历史 run、events、GitHub 上的标签和评论。
9. **测试残留目录**：不自动删，也不加 doctor 检查；由你手动清一次。

在本机状态和 profile 的副本上试跑的结果：6 个 profile 全部通过 v3 校验；#154 绑定到挂起的 run 3983cb656d62；关闭 1 个未 routed 的 lander run；删除 PR #260 的过期锁；移除 3 条 lander 授权。#154 升级后继续原地等配额；要换模型就在看板上对它点 Hand off。

## 19. 未决问题

1. `review.criticalPaths` 的初始范围（建议：`workflow/lib/engine/**`、`workflow/lib/permissions.mjs`、`workflow/lib/rules.mjs`、`shared/config-schema.mjs`）。
2. 第 11 节中各重试和轮数上限的初始值（建议：重试 2 次；verifier fail、ci-fix、sync-main 各 3 次；每个 issue 总轮数 15）。
3. `dispatch.maxOpenIssues` 的默认值（建议：implementer 并发容量的 2 倍）。
