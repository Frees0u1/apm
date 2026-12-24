// The one chip that says why nothing runs on an issue card or PR row (shared/waiting.ts): icon + short label in the status
// color, never color alone; the full reasons are in its tooltip and accessibility label. It springs in when a wait begins,
// fades out when it ends, and plays the entry again when the reason changes.
import { useContext, useState } from "react";
import { Animated, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { issueWaiting, pausedLine, progressPercent, prWaiting, queuedJobsFor, type Issue, type Pr, type Waiting } from "../shared/contracts";
import { age } from "./format";
import { Chip, useUi } from "./kit";
import { useEnter } from "./motion";
import { RepoEnginesContext } from "./RepoEngines";
import { edgeOn } from "./tint";
import { radius, space, type } from "./tokens";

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

// An epic's card block: the "Epic" chip with how many items are closed, their percent and a progress bar, then one row
// per item: a done or not-done mark (closed is done), number, title, state and, for a split item, how many of its
// children are closed and their percent. Each mark is an icon, never color alone.
export function EpicLine({ epic }: { epic: NonNullable<Issue["epic"]> }) {
  const { c } = useUi();
  const text = { fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, color: c.foregroundMuted } as const;
  const pct = progressPercent(epic.done, epic.total);
  return (
    <View style={{ gap: space[1] }}>
      <View accessible accessibilityLabel={pct === null ? "Epic" : `Epic: ${epic.done} of ${epic.total} items closed, ${pct} percent`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Chip label="Epic" />
        {pct === null ? null : (
          <>
            <Text style={text}>{epic.done}/{epic.total} · {pct}%</Text>
            {/* The theme's border is near the card color: move the track until it reads at 3:1 on the card (WCAG 1.4.11). */}
            <View style={{ width: 64, height: 4, borderRadius: radius.pill, backgroundColor: edgeOn(c.border, c.foregroundMuted, [c.surface1]), overflow: "hidden" }}>
              <View style={{ width: `${pct}%`, height: "100%", backgroundColor: c.statusSuccess }} />
            </View>
          </>
        )}
      </View>
      {epic.items.map((it) => {
        const done = it.state === "closed";
        const kids = it.breakdown ? { ...it.breakdown, pct: progressPercent(it.breakdown.done, it.breakdown.total) } : null;
        return (
          <View key={it.number} accessible accessibilityLabel={`Item #${it.number} ${it.title}: ${done ? "done" : "not done"}, ${it.state}${kids ? `, ${kids.done} of ${kids.total} children closed, ${kids.pct} percent` : ""}`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
            <Icon name={done ? "CircleCheck" : "Circle"} size={12} color={done ? c.statusSuccess : c.foregroundMuted} />
            <Text style={text}>#{it.number}</Text>
            <Text numberOfLines={1} style={{ ...text, flex: 1, color: done ? c.foregroundMuted : c.foreground }}>{it.title}</Text>
            <Text style={text}>{it.state}{kids ? ` ${kids.done}/${kids.total} · ${kids.pct}%` : ""}</Text>
          </View>
        );
      })}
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
