// The first page pairs a long prefixed title with a short title. The older page has no diff or tags.
export function mergedFixture(ago: (ms: number) => string, lang: string | null) {
  const minute = 60_000;
  const mergedTitle = lang === "zh-CN"
    ? "[codex] 修复评审人在看板刷新期间要求修改代码时合并队列顺序发生变化的问题，并在刷新后保留当前选中的拉取请求"
    : "[codex] Keep the merge queue in order when a reviewer requests changes during a board refresh";
  return [
    { pr: 58, issue: 580, title: mergedTitle, sha: "5b7c129aa", at: ago(3 * minute), commits: 3, additions: 120, deletions: 45, priority: "P1", epic: true, rework: 2 },
    { pr: 57, issue: 570, title: "Docs: describe the merge queue", sha: "9d41e0c3b", at: ago(9 * minute), commits: 1, additions: 18, deletions: 4 },
    { pr: 56, issue: 560, title: "Keep the queue order after a refresh", sha: null, at: ago(25 * minute) },
  ];
}
