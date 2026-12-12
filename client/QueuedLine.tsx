// The engine jobs waiting in queue.json for one issue card or PR row, as one muted line; every job's full reasons are in its tooltip and accessibility label.
import { useContext } from "react";
import { Text } from "react-native";
import { queuedJobsFor, queuedLine } from "../shared/contracts";
import { useUi } from "./kit";
import { type } from "./tokens";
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
