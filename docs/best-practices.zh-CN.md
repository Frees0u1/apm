<p align="center">
  <a href="best-practices.md">English</a> | <strong>简体中文</strong>
</p>

# 使用 APM 套件的仓库最佳实践

本页列出你可以对自己仓库做的改动。这些改动从三方面帮助 APM 智能体：更少的合并冲突、更少的交接失败、更低的 token 开销。每条实践都给出理由、证据和一个你可以运行的检查。

**关于数据。** 所有数据都来自一个仓库：APM 仓库本身，时间是 2026-12-07 至 2026-12-19。你的仓库可能得到不同的数值。依据某个数据行动之前，先测量你自己的仓库（第 5 节）。成本按 API 价格折算，不能预测订阅额度。

本页提到的设置，见 [configuration.md](configuration.md) 和 [workflow/spec/config.md](../workflow/spec/config.md)。

## 1. 适合并行智能体的代码布局

多个智能体同时修改你的仓库。两处改动落在同一行就会冲突。引擎随后给实现者发一个 `sync-main` 回合，这个回合要花 token 和时间。

**证据。** 2026-12-07 至 2026-12-19，313 个 PR 中有 103 个至少需要一次 `sync-main` 回合，共 123 次。三个原因最突出：

- 一个每个 PR 都要改的共享固定列表：`eslint.config.mjs` 里的 `MAX_LINES_PINS`，占 123 次中的 17 次。
- 改动多的大文件：`client/Screen.tsx`、`workflow/lib/engine/tick.mjs` 和 `client/Apm.tsx`。
- 许多 PR 都改的共享文档和规范：123 次中有 35 次只在文档或规范里冲突（第 2 节）。

本仓库的修复：#1117 拆分了 `client/Screen.tsx`，#1121 拆分了 `workflow/lib/engine/tick.mjs`。进行中的重构：#1128、#1129 和 #1130。

**实践。**

1. **设定文件大小上限。** 让每个文件保持小巧，按职责拆分。APM 仓库用 `apm/max-lines` 规则强制上限（`eslint/rules/max-lines.mjs`，在 `eslint.config.mjs` 中配置）。理由：小文件里相互重叠的改动更少。
2. **避免每次改动都要编辑的中心列表。** 例如固定列表、注册表和很长的 switch 表。每一项用一个文件，或者用代码推导出来的列表。理由：每个新增条目的 PR 都在改同样的几行。
3. **测试文件与对应模块放在同一目录。** 理由：这样改一个模块只会改到这个模块自己的测试文件。
4. **保持低圈复杂度。** 套件不强制这一点。在你自己的配置里加上 ESLint 的 [`complexity`](https://eslint.org/docs/latest/rules/complexity) 规则。每次重构都跑一遍 ponytail-review。
5. **测试与物理资源隔离。** 测试不得打开真实的端口、套接字或网络连接，不得在工作区里留下状态（[#1124](https://github.com/Frees0u1/apm/issues/1124)）。理由：并行的智能体共用一台机器，泄漏的状态会弄坏其他运行。

**你可以运行的检查。**

- 列出改动最多的文件：`git log --since="30 days ago" --name-only --pretty=format: | sort | uniq -c | sort -rn | head -20`。
- 列出最长的文件：`git ls-files | xargs wc -l | sort -rn | head -20`。
- 找出多个 PR 频繁修改的列表文件：这类文件改动次数高，而且每次差异都只加一行。
- 运行 `npx eslint --rule '{"complexity":["warn",15]}' .`，查看复杂度超过 15 的函数。

## 2. 文档和规范

**证据。** 123 次 `sync-main` 回合中有 35 次只在文档或规范里冲突（2026-12-07 至 2026-12-19）。许多 PR 改的是同样的页面。

**实践。**

1. **把许多 PR 都改的长页面按主题拆成一页一个主题。** 理由：两个不同主题的 PR 就会改不同的文件。
2. **避免每个 PR 都往后追加的章节。** 例如变更日志、最近改动列表、全部功能表。理由：所有追加的行都挤在同一个位置。如果确实需要这样的列表，让维护者在发版时更新。APM 仓库只在正式发版时更新 `CHANGELOG.md`（[workflow/spec/merge.md](../workflow/spec/merge.md#5-formal-releases)）。
3. **每个事实只放在一个地方。** 其他页面链接过去。理由：出现在五个页面里的事实要改五次，每次都可能冲突。

**你可以运行的检查。**

- 列出改动最多的文档：`git log --since="30 days ago" --name-only --pretty=format: -- docs | sort | uniq -c | sort -rn | head -10`。
- 统计改过你排名第一的文档的 PR 数：`git log --since="30 days ago" --oneline -- <file> | wc -l`。

## 3. 仓库说明与共享前缀

Claude 会话会缓存上下文开头的固定内容，里面有系统提示、工具、仓库说明（`AGENTS.md`、`CLAUDE.md`）和技能。这段开头内容就是共享前缀。共享前缀一改，每个会话都会缓存失效一次，然后重新写入整个前缀。

**证据。** 2026-12-13 共享前缀的一次改动让每个会话都缓存失效了一次。

**实践。**

1. **让 `AGENTS.md`、`CLAUDE.md` 和技能保持简短、稳定。** 细节放到 `docs/` 或 `workflow/spec/`，智能体只在需要时才读这些页面。
2. **合并对共享前缀的改动。** 一次大改，不要多次小改。理由：每次改动都会让每个新会话付一次缓存写入。
3. **不要把会变的值放进共享前缀。** 例如日期、运行编号、未关闭 issue 的列表。

**你可以运行的检查。** 统计说明文件的改动次数：`git log --since="30 days ago" --oneline -- AGENTS.md CLAUDE.md`。次数高就意味着缓存写入多。

## 4. 交接质量

实现者把 PR 交给维护者，然后由验证者检查这次交接。缺证据的交接会失败，并多花一个回合。

**证据。** `sync-main` 之后的 138 次验证中有 45 次失败，大多是交接材料的问题（2026-12-07 至 2026-12-19）。修复是 #1116：`sync-main` 回合现在会告诉实现者合并交接的规则。

**实践。**

1. **配置 `checks`。** 在 `.github/apm/config.yml` 里设置 `typecheck`、`lint` 等键。实现者每次推送前都跑一遍，并在 PR 正文里列出结果。运行 `apm-flow init --propose` 可以得到适合你技术栈的建议（[setup.md](setup.md#manual-setup-and-stack-checks)）。包含多个技术栈的仓库可以用 `paths` 为子目录单独配置检查，例如 `web-test: {command: npm --prefix demos/web test, paths: ["demos/web/**"]}`。实现者只在改动涉及该目录时运行这项检查；如果 PR 正文未列出，`apm-flow artifacts <pr>` 会提示补齐。
2. **设置 `commands.test`。** 实现者每次交接前跑完整测试，CI 也会跑。套件不给这个命令默认值。留空时，实现者跳过完整测试并留下一行警告，`apm-flow doctor` 也会一直警告，直到你设置该命令。
3. **设置 `commands.setup`**（例如 `npm ci`）。新的 worktree 会在第一次测试前装好依赖。
4. **为需要产物的路径配置 `verification` 条目。** 每个条目写明路径、产物和生成该产物的命令。`apm-flow artifacts <pr>` 会列出一个 PR 缺少的产物。
5. **了解合并交接规则。** `sync-main` 回合之后，PR 正文需要三项：第一，一条范围截止到合并提交的自审记录，附 `git show --remerge-diff` 的结果；第二，在合并提交上跑的完整测试；第三，该提交的验证产物（[workflow/spec/merge.md](../workflow/spec/merge.md#2-the-merge)）。

**你可以运行的检查。**

- 运行 `apm-flow doctor`。`checks.resolve` 和 `checks.ci` 两行会显示在本地或 CI 里没有运行的检查。
- 对一个 PR 运行 `apm-flow artifacts <pr>` 和 `apm-flow corrections <pr>`。
- 测量交接失败：`apm-flow stats --quality` 从 GitHub 读取验证失败的原因（第 5 节）。

## 5. 运维

**并发。** `dispatch.capacity` 设定每个角色同时运行多少个智能体。`dispatch.maxOpenIssues` 限制占用一个绑定实现者的 issue 数。实现者越多，相互重叠的改动越多，冲突也越多。逐步调高上限，每一步前后都比较 `sync-main` 的次数。运行 `apm-flow stats --flow --since <date>` 可以得到这个次数。

**Manual 和 Backlog。** `Manual` 标签会停掉一个 issue 的自动派发、验证和合并。手工处理的工作要加上该标签，否则引擎可能把同样的工作再做一遍。`Backlog` 标签表示引擎以后可以排期的工作，用于不急的工作（[workflow/spec/labels.md](../workflow/spec/labels.md)）。

**空闲间隔与缓存。** Claude 写入缓存的有效期是 1 小时。间隔不到 1 小时后恢复的回合，前缀从缓存读取。间隔 1 小时或更久，会话要重新写入整个上下文，中位数约 157k token（2026-12-07 至 2026-12-19）。新会话写入约 31k token。尽量减少长间隔，例如尽快回答决策卡，不要让 PR 在交接和批准之间停放好几个小时。

**测量你的仓库。** 脚本 `scripts/context-experiment.mjs` 读取你机器上的引擎运行记录和 Claude Code 会话记录，只保留派生出来的计数。运行以下命令：

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE
node scripts/context-experiment.mjs report
```

在 #1373 的研究之后，建议性的交接预检（`handoverPreflight`）默认开启，`promptLayoutExperiment` 已退役（见[实验报告](reports/context-experiment-handover-and-layout.md)）。`handover` 报告检查历史上带实验标记的运行。日常监控用 `apm-flow stats --quality` 看验证失败原因，用 `apm-flow stats --flow` 看各类回合（[running-agents.md](running-agents.md#flow-metrics)）。

选项见 [development.md](development.md#measuring-claude-implementer-context-costs) 和 [workflow/spec/context-experiment.md](../workflow/spec/context-experiment.md)。

**找出热点。** 带 `sync-main` 回合的 PR 占比高，说明存在第 1、2 节所说的热点。运行 `apm-flow stats --flow --since <date>`，按 PR 查看实现者各类回合的次数（含 `sync-main`）。

## 6. 引擎所在的主机

引擎、各角色智能体和测试进程共用一台计算机。主机过载会让每个运行都变慢，还可能让引擎停下。这些实践来自 [2026-12-23 的事故报告](reports/host-overload-2026-12-23.md)。

**实践。**

1. **高频文件写入不要放在被监视的文件夹里，并且要少产生事件。** Paseo 会监视每个 worktree 的文件变化。会写很多文件的测试、构建和缓存必须写到 worktree 之外，例如系统临时文件夹。worktree 之外的文件夹只能让 Paseo 观察器和 IDE 的监视器收不到这些事件；`fseventsd` 仍会处理整个卷上的每个事件。所以还要少产生事件，例如在测试夹具里使用空的 git 模板（`init.templateDir`）。APM 的测试设置两样都做了（`test/setup.mjs`）。理由：worktree 里的一次测试运行产生了约 345,000 个文件事件，系统的文件事件服务涨到了 15.9 GB。
2. **保持主机负载保护开启。** 让 `engine.hostLoad.enabled` 保持开启。主要上限是 CPU 忙碌占比（`maxCpuPercent`，默认 85）。负载均值只是一个粗略的第二道上限。不要把 `maxLoadPerCore` 设得太低：测试运行会起很多短进程，在 CPU 没满的时候也会把负载均值顶高。见 [configuration.md](configuration.md)。
3. **每个保护机制都要能自己恢复，并且要告诉你。** 停掉工作的保护，必须在原因消失后自动解除；持续时间长时，必须通知维护者。开启之前，先用贴近真实的读数测试该保护机制。
4. **安装 report 任务。** `schedule.jobs: [report]` 从插件外部检查引擎。引擎 10 分钟没有 tick 时，该任务会重新加载插件并通知你。
5. **轮转智能体主机的日志。** 不断写入重复行的守护进程日志会占满磁盘，还会淹没有用的行。
6. **每次升级智能体主机之后检查引擎。** 运行 `apm-flow doctor`，看最后一次 tick 的时间。新版本可能会改变客户端的连接方式。
7. **在同样的负载下测量前后对比。** 在高负载的主机上，启动一个进程可能比空闲时慢十倍。只有负载相同时，两次测量才可比。
8. **在依赖是链接的 worktree 里，按文件名添加文件。** 不要用 `git add -A`。仓库的 `.gitignore` 也必须忽略名为 `node_modules` 的链接：`node_modules/` 这种写法只忽略文件夹。

**你可以运行的检查。**

- `apm-flow doctor`：`engine` 检查给出最后一次 tick 的时间。守护进程无法解析域名时，`host.dns` 会失败。
- `apm-flow doctor`：文件事件守护进程 `fseventsd` 占用的内存超过 `engine.hostLoad.fseventsdMaxMB`（默认 1024）时，`host.fseventsd` 给出警告。看板用一个标签显示同一警告。该守护进程不会自行恢复。请手动运行 `sudo killall fseventsd`（该命令需要 root 权限）。macOS 会立即重新启动该守护进程。
- `apm-flow runtime ls`：`host:` 暂停会给出原因和测量值。
- `git ls-files node_modules`：输出必须为空。

## 7. 自查清单

| # | 问题 | 命令或指标 |
|---|---|---|
| 1 | 有没有文件超过你的上限？ | `git ls-files \| xargs wc -l \| sort -rn \| head -20` |
| 2 | 有没有一个文件在大多数 PR 里都被改？ | `git log --since="30 days ago" --name-only --pretty=format: \| sort \| uniq -c \| sort -rn \| head -20` |
| 3 | 哪些函数复杂度超过 15？ | `npx eslint --rule '{"complexity":["warn",15]}' .` |
| 4 | 有没有一个文档页在很多 PR 里都被改？ | `git log --since="30 days ago" --name-only --pretty=format: -- docs \| sort \| uniq -c \| sort -rn \| head -10` |
| 5 | 说明文件多久改一次？ | `git log --since="30 days ago" --oneline -- AGENTS.md CLAUDE.md` |
| 6 | `checks` 在本地和 CI 里都会运行吗？ | `apm-flow doctor`（`checks.resolve`、`checks.ci`） |
| 7 | `commands.setup` 有值吗？ | `apm-flow config`（找 `commands.setup`） |
| 8 | 有没有 PR 缺少产物或修正记录？ | `apm-flow artifacts <pr>` 和 `apm-flow corrections <pr>` |
| 9 | 验证为什么失败？ | `apm-flow stats --quality` |
| 10 | 并发上限和你的冲突率匹配吗？ | `apm-flow config` 里的 `dispatch.capacity` 和 `dispatch.maxOpenIssues`，对照 `apm-flow stats --flow --since <date>` 的 `sync-main` 次数 |
| 11 | 引擎在 tick 吗？主机在上限以内吗？ | `apm-flow doctor`（`engine`）、`apm-flow runtime ls`（`host:` 暂停） |
| 12 | `node_modules` 被跟踪了吗？ | `git ls-files node_modules`（必须为空） |
