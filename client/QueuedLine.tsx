// The engine jobs waiting in queue.json for one issue card or PR row, as one muted line; every job's full reasons are in its tooltip and accessibility label.
import { useContext } from "react";
import { Text, View } from "react-native";
import { queuedJobsFor, queuedLine, type Issue } from "../shared/contracts";
import { Chip, useUi } from "./kit";
import { space, type } from "./tokens";
import { RepoEnginesContext } from "./RepoEngines";

export function QueuedLine({ repo, issue, pr, size, lines }: { repo: string; issue?: number; pr?: number; size: "caption" | "meta"; lines: number }) {
  const { c } = useUi();
  const queued = queuedLine(queuedJobsFor(useContext(RepoEnginesContext).get(repo.toLowerCase())?.queued, { issue, pr }));
  if (!queued) return null;
  return (
    <Text accessibilityLabel={queued.detail} {...{ title: queued.detail }} numberOfLines={lines}
      style={{ fontSize: type[size].fontSize, lineHeight: size === "caption" ? 15 : undefined, color: c.foregroundMuted }}>{queued.text}</Text>
  );
}

// A Blocked task-breakdown parent's card line: the "Task breakdown" chip and how many of its child issues are closed.
export function BreakdownLine({ breakdown }: { breakdown: NonNullable<Issue["breakdown"]> }) {
  const { c } = useUi();
  return (
    <View accessible accessibilityLabel={`Task breakdown: ${breakdown.done} of ${breakdown.total} child issues closed`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Chip label="Task breakdown" />
      <Text style={{ fontSize: type.caption.fontSize, lineHeight: 15, color: c.foregroundMuted }}>{breakdown.done}/{breakdown.total}</Text>
    </View>
  );
}
