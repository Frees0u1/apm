// The Simplified Chinese shared catalog for engine and board-server text (`kit.*` keys).
export default {
  meta: { tag: "zh-CN", name: "简体中文" },
  messages: {
    "kit.sample.title": "引擎",
    "kit.sample.greeting": "你好，{name}",
    "kit.sample.items": { other: "{count} 个任务" },
    "kit.notify.report.needs-you.title": "APM 需要你处理",
    "kit.notify.report.status.title": "APM 状态",
    "kit.notify.engine.host-overloaded.title": "{repo}：主机过载，已 {minutes} 分钟未开始新工作",
    "kit.notify.engine.host-overloaded.message": "{reason}。进行中的工作会继续。请查看主机负载，或修改 engine.hostLoad（运行 apm-flow runtime ls 查看暂停状态）。",
    "kit.notify.permission.waiting.title": "{repo}：{what} 正在等待",
    "kit.notify.permission.waiting.message": "{what} 已等待 {waitMin} 分钟获取运行权限：{subject}",
    "kit.notify.permission.still-waiting.title": "{repo}：{what} 仍在等待",
    "kit.notify.permission.still-waiting.message": "{what} 已等待 {waitMin} 分钟获取运行权限：{subject}。在您回复前会继续等待。",
    "kit.notify.supervisor.escalate.title": "{repo}：Supervisor 无法完成 {what}",
    "kit.notify.supervisor.escalate.message": "{item} {why}；请检查 Paseo。",
    "kit.notify.supervisor.reauth-needed.title": "{repo}：Autopilot Supervisor 没有 autopilot 权限",
    "kit.notify.supervisor.reauth-needed.message": "Autopilot Supervisor 没有你授权的 Agent。请打开 APM 看板并点击 Create new supervisor。",
    "kit.notify.pr.ready.title": "待批准",
    "kit.notify.pr.merged.title": "已合并",
    "kit.notify.issue.blocked.title": "已阻塞",
  },
};
