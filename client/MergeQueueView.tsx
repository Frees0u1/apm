// The engine's merge queue on the Reviews tab's Merging section (docs/design.md 2.3): queue order, a state line per row
// and a summary per repository in the section header.
import { useContext, useMemo } from "react";
import { Text } from "react-native";
import { keyOf, type Pr } from "../shared/contracts";
import { queueRowLine, queueSummary, queueSummaryText } from "../shared/panel.ts";
import { mergingOrder } from "./format";
import { Press, TABULAR, useUi } from "./kit";
import { OpenApmContext, RepoEnginesContext } from "./RepoEngines";
import { space, type } from "./tokens";
import { useNow } from "./useNow";

export type MergeQueueView = { order<T extends Pick<Pr, "repo" | "number">>(items: readonly T[]): T[]; lines: Map<string, string>; summaries: { repo: string; text: string }[] };

// One view per render of the Reviews tab: `repos` are the board's repositories, `merging` its Merging PRs.
export function useMergeQueueView(repos: readonly string[], merging: readonly Pr[]): MergeQueueView {
  const engines = useContext(RepoEnginesContext);
  const now = useNow(15_000);
  const queues = useMemo(() => new Map([...engines].map(([repo, e]) => [repo, e.inbox?.mergeQueue ?? null] as const)), [engines]);
  const ordered = mergingOrder(merging, queues);
  const lines = new Map<string, string>();
  for (const pr of ordered) { const line = queueRowLine(queues.get(pr.repo.toLowerCase()), pr.number, now); if (line) lines.set(keyOf(pr), line); }
  const summaries = repos.filter((repo) => queues.get(repo.toLowerCase())).map((repo) => ({
    repo, text: `${repos.length > 1 ? `${repo.split("/").pop()} · ` : ""}${queueSummaryText(queueSummary(queues.get(repo.toLowerCase())))}`,
  }));
  return { order: (items) => mergingOrder(items, queues), lines, summaries };
}

// Pressing a summary opens the APM tab, whose Merge queue panel is first in the main column.
export function MergeSummaries({ summaries }: { summaries: { repo: string; text: string }[] }) {
  const { c } = useUi();
  const openApm = useContext(OpenApmContext);
  return summaries.map((m) => (
    <Press key={m.repo} accessibilityRole="button" accessibilityLabel={`Merge queue of ${m.repo}: ${m.text}. Open the APM tab`} onPress={() => openApm(m.repo)} hitSlop={4} style={{ minHeight: 40, justifyContent: "center", paddingHorizontal: space[1] }}>
      <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{m.text}</Text>
    </Press>
  ));
}
