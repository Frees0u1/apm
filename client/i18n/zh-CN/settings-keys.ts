// zh-CN: Settings read-only groups, info tips, and single-language source badges. The plain key labels live in settings.ts.
// Spread into client/i18n/zh-CN/settings.ts so all `settings.*` keys stay owned by the settings part.
import type { MessageKey } from "../index.ts";
import type { Message } from "../catalogs/en.ts";

const settingsKeys: Partial<Record<MessageKey, Message>> = {
  "settings.level.repoSummary": "只读 · 通过 PR 更改",
  "settings.level.kitSummary": "套件内置默认值 · 只读",

  "settings.source.repo": "仓库",
  "settings.source.kit": "套件默认",
  "settings.source.profile": "配置档",
  "settings.source.runtime": "覆盖",
  "settings.source.settings": "本机设置",
  "settings.source.host": "主机",
  "settings.source.localRules": "本机规则",

  "settings.value.on": "开启",
  "settings.value.off": "关闭",

  "settings.tip.controls": "控制内容",
  "settings.tip.where": "更改位置",
  "settings.tip.whereRepo": "通过 PR 修改 {file}。",
  "settings.tip.whereKit": "套件内置默认值。每行会说明可在 settings.yml 或配置档中更改，或无更改途径。",

  "settings.group.people": "成员",
  "settings.group.review": "评审",
  "settings.group.docs": "文档",
  "settings.group.contracts": "核心契约",
  "settings.group.verification": "验证",
  "settings.group.testContainer": "测试容器",
  "settings.group.assets": "资源与工作树",
  "settings.group.board": "看板与 Issue",
  "settings.group.permissions": "权限",
  "settings.group.dispatch": "派发与容量",
  "settings.group.quota": "额度",
  "settings.group.engine": "引擎",
  "settings.group.supervisor": "监督者与定时任务",
  "settings.group.notifications": "通知",
  "settings.group.general": "常规",
  "settings.group.other": "其他",

  "settings.groupTip.people": "批准和评论可作为工作流信号的维护者名单。",
  "settings.groupTip.review": "代码评审、自审、移交前预检以及 PR 批准命令。",
  "settings.groupTip.docs": "文档路径、写作与设计技能、提交语言及仓库指南。",
  "settings.groupTip.contracts": "受保护路径与契约测试；改动这些路径时需人工评审，Autopilot 不会自动合并。",
  "settings.groupTip.verification": "本地检查、测试命令、PR 必需产物以及验证者限制。",
  "settings.groupTip.testContainer": "隔离测试运行使用的容器镜像、Dockerfile、安装命令与回传输出。",
  "settings.groupTip.assets": "PR 资源分支、分支前缀与 Agent 运行使用的工作树布局。",
  "settings.groupTip.board": "Issue 标签、类型、新请求分流、依赖模式与看板行为。",
  "settings.groupTip.permissions": "共享权限规则、可信域名、可读路径与审批超时。",
  "settings.groupTip.dispatch": "提供方选择、角色容量、待办限额、负载均衡与 MCP 服务。",
  "settings.groupTip.quota": "提供方额度达到阈值时暂停或启动工作的比例。",
  "settings.groupTip.engine": "引擎轮询周期、启动重试、主机负载保护与状态保留天数。",
  "settings.groupTip.supervisor": "监督者轮换、事件重投递与定时跟进任务。",
  "settings.groupTip.notifications": "通知命令、合并窗口、免打扰时段与速率限制。",
  "settings.groupTip.general": "身份模式、GitHub App 标识以及报告语言或时区。",
  "settings.groupTip.other": "尚未归入命名分组的其他配置键。",
};

export default settingsKeys;
