// The one chip that says why nothing runs on an issue card or PR row (shared/waiting.ts): icon + short label in the status
// color, never color alone; the full reasons are in its tooltip and accessibility label. It springs in when a wait begins,
// fades out when it ends, and plays the entry again when the reason changes.
import { useContext, useState } from "react";
import { Animated, View } from "react-native";
import { issueWaiting, pausedLine, prWaiting, queuedJobsFor, type Issue, type Pr, type Waiting } from "../shared/contracts";
import { age } from "./format";
import { Chip, useUi } from "./kit";
import { useEnter } from "./motion";
import { RepoEnginesContext } from "./RepoEngines";

const TONE = { danger: "statusDanger", warning: "statusWarning", muted: "foregroundMuted" } as const;

export function WaitingChip({ waiting }: { waiting: Waiting | null }) {
  const { c, reduceMotion } = useUi();
  // Keep the last wait mounted while it fades out.
  const [shown, setShown] = useState(waiting);
  if (waiting && (waiting.label !== shown?.label || waiting.detail !== shown.detail)) setShown(waiting);
  const enter = useEnter(Boolean(waiting), { reduceMotion, appear: true, distance: 4 });
  if (!shown || !enter.mounted) return null;
  return (
    <Animated.View key={shown.label} style={enter.style}>
      <View accessibilityLabel={`${shown.label}. ${shown.detail}`} {...{ title: shown.detail }}>
        <Chip icon={shown.icon} tone={c[TONE[shown.tone]]} label={shown.label} />
      </View>
    </Animated.View>
  );
}

// An issue card's wait: its pause or close, queued engine jobs and the Start now refusal (shared/waiting.ts). None while blocked.
export function useIssueWaiting(
  issue: Pick<Issue, "repo" | "number">, paused: Parameters<typeof pausedLine>[0] & { at: string } | null, refusal: string | null, blocked: boolean,
): Waiting | null {
  const jobs = queuedJobsFor(useContext(RepoEnginesContext).get(issue.repo.toLowerCase())?.queued, { issue: issue.number });
  if (blocked) return null;
  return issueWaiting({ paused: paused ? { closing: paused.closing, text: pausedLine(paused, age(paused.at)) } : null, jobs, refusal });
}

// A PR row's wait: its conflict, queued engine jobs and CI (shared/waiting.ts).
export function usePrWaiting(pr: Pick<Pr, "repo" | "number" | "checks" | "conflicting">): Waiting | null {
  const jobs = queuedJobsFor(useContext(RepoEnginesContext).get(pr.repo.toLowerCase())?.queued, { pr: pr.number });
  return prWaiting({ conflicting: pr.conflicting, checks: pr.checks, jobs });
}
