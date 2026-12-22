// The one chip that says why nothing runs on an issue card or PR row (shared/waiting.ts): icon + short label in the status
// color, never color alone; the full reasons are in its tooltip and accessibility label. It springs in when a wait begins,
// fades out when it ends, and plays the entry again when the reason changes.
import { useContext, useState } from "react";
import { Animated, Text, View } from "react-native";
import { issueWaiting, pausedLine, prWaiting, queuedJobsFor, type Issue, type Pr, type Waiting } from "../shared/contracts";
import { age } from "./format";
import { Chip, useUi } from "./kit";
import { useEnter } from "./motion";
import { RepoEnginesContext } from "./RepoEngines";
import { space, type } from "./tokens";

const TONE = { danger: "statusDanger", warning: "statusWarning", muted: "foregroundMuted" } as const;

export function WaitingChip({ waiting }: { waiting: Waiting | null }) {
  // Keep the last wait mounted while it fades out.
  const [shown, setShown] = useState(waiting);
  if (waiting && (waiting.label !== shown?.label || waiting.detail !== shown.detail)) setShown(waiting);
  // Keyed by the label, so a new reason mounts a new chip that plays the entry.
  return shown ? <Shown key={shown.label} waiting={shown} visible={Boolean(waiting)} /> : null;
}

function Shown({ waiting, visible }: { waiting: Waiting; visible: boolean }) {
  const { c, reduceMotion } = useUi();
  const enter = useEnter(visible, { reduceMotion, appear: true, distance: 4 });
  if (!enter.mounted) return null;
  return (
    <Animated.View style={enter.style}>
      <View accessibilityLabel={`${waiting.label}. ${waiting.detail}`} {...{ title: waiting.detail }}>
        <Chip icon={waiting.icon} tone={c[TONE[waiting.tone]]} label={waiting.label} />
      </View>
    </Animated.View>
  );
}

// An issue card's wait: its pause or close, queued engine jobs and the Start now refusal (shared/waiting.ts). None while blocked, unless it is paused or closing.
export function useIssueWaiting(
  issue: Pick<Issue, "repo" | "number">, paused: Parameters<typeof pausedLine>[0] & { at: string } | null, refusal: string | null, blocked: boolean,
): Waiting | null {
  const jobs = queuedJobsFor(useContext(RepoEnginesContext).get(issue.repo.toLowerCase())?.queued, { issue: issue.number });
  if (blocked && !paused) return null;
  return issueWaiting({ paused: paused ? { closing: paused.closing, text: pausedLine(paused, age(paused.at)) } : null, jobs, refusal });
}

// A PR row's wait: its conflict, queued engine jobs and CI (shared/waiting.ts).
export function usePrWaiting(pr: Pick<Pr, "repo" | "number" | "checks" | "conflicting" | "designSince">): Waiting | null {
  const jobs = queuedJobsFor(useContext(RepoEnginesContext).get(pr.repo.toLowerCase())?.queued, { pr: pr.number });
  return prWaiting({ conflicting: pr.conflicting, checks: pr.checks, jobs, designAge: pr.designSince ? age(pr.designSince) : null });
}

// An epic's card block: the "Epic" chip with how many items are closed, then one row per item: number, title, state and,
// for a split item, how many of its children are closed.
export function EpicLine({ epic }: { epic: NonNullable<Issue["epic"]> }) {
  const { c } = useUi();
  const text = { fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, color: c.foregroundMuted } as const;
  return (
    <View style={{ gap: space[1] }}>
      <View accessible accessibilityLabel={epic.total ? `Epic: ${epic.done} of ${epic.total} items closed` : "Epic"} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Chip label="Epic" />
        {epic.total ? <Text style={text}>{epic.done}/{epic.total}</Text> : null}
      </View>
      {epic.items.map((it) => (
        <View key={it.number} accessible accessibilityLabel={`Item #${it.number} ${it.title}: ${it.state}${it.breakdown ? `, ${it.breakdown.done} of ${it.breakdown.total} children closed` : ""}`} style={{ flexDirection: "row", gap: space[2] }}>
          <Text style={text}>#{it.number}</Text>
          <Text numberOfLines={1} style={{ ...text, flex: 1, color: c.foreground }}>{it.title}</Text>
          <Text style={text}>{it.state}{it.breakdown ? ` ${it.breakdown.done}/${it.breakdown.total}` : ""}</Text>
        </View>
      ))}
    </View>
  );
}

// A Blocked task-breakdown parent's card line: the "Task breakdown" chip and how many of its child issues are closed.
export function BreakdownLine({ breakdown }: { breakdown: NonNullable<Issue["breakdown"]> }) {
  const { c } = useUi();
  return (
    <View accessible accessibilityLabel={`Task breakdown: ${breakdown.done} of ${breakdown.total} child issues closed`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Chip label="Task breakdown" />
      <Text style={{ fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, color: c.foregroundMuted }}>{breakdown.done}/{breakdown.total}</Text>
    </View>
  );
}
