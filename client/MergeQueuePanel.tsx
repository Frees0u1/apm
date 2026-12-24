// The For you tab's Merge queue (workflow/spec/merge.md section 3a, docs/design.md section 9): one row per PR that waits to merge, then the
// 2 most recent merges in their own group. A row is a title line (position badge, PR title) and one wrapping meta line (stage chip,
// step, warning badges, approver, quiet facts). Rows glide in and out (never on the first load or a refresh with the same PRs), the chip
// cross-fades when the stage changes, and reduce motion keeps only the fades.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Animated, Text, View } from "react-native";
import { ago, MERGE_STAGE, mergeBadges, mergeApprover, mergeChipShown, mergeFacts, mergePanelRows, mergeRowLabel, mergeStepText, mergeTitle, mergeQueueGet, queuedRowsShown, shortSha, type MergeBadge, type MergeEntry, type MergeQueue } from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { Group, Row, Title } from "./panel-kit";
import { RunPresence } from "./run-ui";
import { InlineError, msg, open, Skeleton, TABULAR, useUi } from "./kit";
import { exitMs, usePresence, useAnimatedValue } from "./motion";
import { edgeOn } from "./tint";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";
import { useWebhookStatus } from "./useWebhookStatus";

const gh = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
type Look = { word: string; icon: string; color: string };

// The stage chip: word and icon in the stage color on a tinted frame. When the stage changes the frame's color eases and the old
// word fades into the new; the old copy is hidden from assistive tech, and the label names the new stage at once.
function MergeStagePill({ stage }: { stage: string }) {
  const { c, reduceMotion } = useUi();
  const s = MERGE_STAGE[stage as keyof typeof MERGE_STAGE] ?? MERGE_STAGE.held;
  const look: Look = { word: s.word, icon: s.icon, color: c[s.color] };
  const [shown, setShown] = useState<{ cur: Look; prev: Look | null }>({ cur: look, prev: null });
  const t = useAnimatedValue(1);
  if (shown.cur.word !== look.word || shown.cur.color !== look.color) setShown({ cur: look, prev: reduceMotion ? null : shown.cur });
  const moving = shown.prev !== null;
  useLayoutEffect(() => {
    if (!moving) return;
    t.setValue(0);
    Animated.timing(t, { toValue: 1, duration: exitMs("glide"), useNativeDriver: false }).start(({ finished }) => finished && setShown((x) => ({ ...x, prev: null })));
    return () => t.stopAnimation();
  }, [shown.cur, moving, t]);
  const { cur, prev } = shown;
  const content = (l: Look) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
      <Icon name={l.icon} size={12} color={l.color} />
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: l.color }}>{l.word}</Text>
    </View>
  );
  const hidden = { "aria-hidden": true, accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants", pointerEvents: "none" } as const;
  return (
    <Animated.View accessible accessibilityLabel={`Stage: ${look.word}`} style={{ alignSelf: "flex-start", height: 24, paddingHorizontal: space[2], borderRadius: radius.control - space[1], borderWidth: 1, justifyContent: "center",
      borderColor: t.interpolate({ inputRange: [0, 1], outputRange: [(prev ?? cur).color, cur.color] }) }}>
      <View>
        <Animated.View style={{ opacity: prev ? t : 1 }}>{content(cur)}</Animated.View>
        {prev ? (
          <>
            <View {...hidden} style={{ height: 0, overflow: "hidden" }}>{content(prev)}</View>
            <Animated.View {...hidden} style={{ position: "absolute", left: 0, top: 0, opacity: t.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }}>{content(prev)}</Animated.View>
          </>
        ) : null}
      </View>
    </Animated.View>
  );
}

function Badge({ b }: { b: MergeBadge }) {
  const { c } = useUi();
  const color = b.tone === "warning" ? c.statusWarning : c.foregroundMuted;
  return <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "500", color, borderWidth: 1, borderColor: color, borderRadius: radius.control, paddingHorizontal: space[2] }}>{b.text}</Text>;
}

// The queue position as a small outlined box with a bare tabular number (1 is the head), so it is not mistaken for the PR number
// in the title. The outline, not a fill, keeps it visible on the head row's raised background.
function Position({ n }: { n: number }) {
  const { c } = useUi();
  // The theme's border is near the card color in dark mode: move it until it reads at 3:1 on the row and on the raised head row.
  const edge = edgeOn(c.border, c.foregroundMuted, [c.surface1, c.surface2]);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ minWidth: 24, alignItems: "center", paddingHorizontal: space[1], borderRadius: radius.control, borderWidth: 1, borderColor: edge }}>
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted, fontVariant: TABULAR }}>{n}</Text>
    </View>
  );
}

const Name = ({ text }: { text: string }) => {
  const { c } = useUi();
  return <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{text}</Text>;
};

// A queued row is the title line (position, PR title) and one meta line that may wrap: the stage chip (none on a `next` row that
// is not the head), the step when it adds a fact, warning badges, `✓ <approver>` as one unit, then the quiet facts.
function QueueRow({ repo, e, first, head, now, paused }: { repo: string; e: MergeEntry; first: boolean; head: boolean; now: number; paused: string | null }) {
  const { c } = useUi();
  const step = mergeStepText(e, now, paused), badges = mergeBadges(e), facts = mergeFacts(e, now), approver = mergeApprover(e), chip = mergeChipShown(e, head);
  const word = (MERGE_STAGE[e.stage as keyof typeof MERGE_STAGE] ?? MERGE_STAGE.held).word;
  const small = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight } as const;
  const stale = !!e.approvedHead && e.approvedHead !== e.head;
  const meta = chip || step || badges.length || approver || facts.length;
  return (
    <Row first={first} highlight={head} onPress={() => open(gh(repo, e.pr))}
      label={mergeRowLabel(e, word, step)}
      title={<View style={{ flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space[2] }}>{e.position ? <Position n={e.position} /> : null}<Name text={mergeTitle(e)} /></View>}>
      {meta ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[3], rowGap: space[1], minWidth: 0 }}>
          {chip ? <MergeStagePill stage={e.stage} /> : null}
          {step ? <Text style={{ ...small, color: c.foreground }}>{step}</Text> : null}
          {badges.map((b) => <Badge key={b.key} b={b} />)}
          {approver ? (
            <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", alignItems: "center", gap: space[1], flexShrink: 0 }}>
              <Icon name="Check" size={14} color={c.statusSuccess} />
              <Text numberOfLines={1} style={{ ...small, color: c.foregroundMuted }}>{approver.name}</Text>
            </View>
          ) : null}
          {facts.map((f) => <Text key={f} style={{ ...small, color: stale && f.startsWith("approved") ? c.statusWarning : c.foregroundMuted, fontVariant: TABULAR }}>{f}</Text>)}
        </View>
      ) : null}
    </Row>
  );
}

type Merged = ReturnType<typeof mergePanelRows>["merged"][number];
function Queue({ repo, queue, hook }: { repo: string; queue: MergeQueue; hook: string | null }) {
  const { c, compact } = useUi();
  const now = useNow(1000);
  const { queued, head, merged } = mergePanelRows(queue);
  // The lists start over without motion when the repository changes; a PR the record adds or drops animates, a refresh with the same PRs does not.
  const q = usePresence(queued, (e) => String(e.pr), false, repo);
  const m = usePresence(merged, (x: Merged) => `${x.pr}-${x.sha ?? ""}`, false, repo);
  // A PR that left the queue because it merged is only under Recently merged: its queued row goes at once, without an exit fade.
  const { rows: queuedRows, dropped } = queuedRowsShown(q.shown, merged);
  const droppedKeys = dropped.join("\0");
  const { gone } = q;
  useEffect(() => {
    if (droppedKeys) for (const key of droppedKeys.split("\0")) gone(key);
  }, [droppedKeys, gone]);
  const header = [queue.snapshotAt ? `snapshot ${ago(queue.snapshotAt, now)}` : "no snapshot", hook, queue.paused ? `paused: ${queue.paused}` : null].filter(Boolean).join(" · ");
  return (
    <View style={{ gap: space[2], marginTop: space[3] }}>
      {compact ? (
        <>
          <Title text="Merge queue" count={queued.length} />
          <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted, fontVariant: TABULAR }}>{header}</Text>
        </>
      ) : (
        <Title text="Merge queue" count={queued.length} right={<Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{header}</Text>} />
      )}
      {!queuedRows.length && !m.shown.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No PR waits to merge</Text> : null}
      {queuedRows.length ? (
        <Group>
          {queuedRows.map((e, i) => (
            <RunPresence key={e.key} leaving={e.leaving} fresh={e.fresh} onGone={() => q.gone(e.key)} onSettled={() => q.settled(e.key)}>
              <QueueRow repo={repo} e={e.item} first={i === 0} head={e.item.pr === head} now={now} paused={queue.paused ?? null} />
            </RunPresence>
          ))}
        </Group>
      ) : null}
      {m.shown.length ? (
        <View style={{ gap: space[2] }}>
          <Text accessibilityRole="header" style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>Recently merged</Text>
          <Group>
            {m.shown.map((e, i) => (
              <RunPresence key={e.key} leaving={e.leaving} fresh={e.fresh} onGone={() => m.gone(e.key)} onSettled={() => m.settled(e.key)}>
                <Row first={i === 0} icon="Check" iconColor={c.statusSuccess} onPress={() => open(gh(repo, e.item.pr))} label={`Open merged PR #${e.item.pr}${e.item.title ? ` ${e.item.title}` : ""} on GitHub, merged ${ago(e.item.at, now)}`}
                  title={<Name text={mergeTitle(e.item)} />} meta={`merged ${shortSha(e.item.sha)} · ${ago(e.item.at, now)}`} />
              </RunPresence>
            ))}
          </Group>
        </View>
      ) : null}
    </View>
  );
}

// The queue is read from the local record on its own (`apm.merge-queue.get`), so it shows while the full engine panel is still
// loading. The query is keyed by repository: a late answer for another repository never lands here. The queue polls on the
// panel's cadence; the For you refresh controls invalidate MERGE_QUEUE_KEY.
export const MERGE_QUEUE_KEY = ["apm", "merge-queue"] as const;
const QUEUE_REFRESH_MS = 10_000;
// The panel's own queue read, shared with the For you list: both render from the same record, so the handoff of a PR
// from the transitional section to the Merge queue never shows it twice or loses it in between.
export function useMergeQueue(repo: string | null | undefined) {
  const readQueue = useRpc(mergeQueueGet);
  return useQuery({
    queryKey: [...MERGE_QUEUE_KEY, repo ?? ""],
    queryFn: () => readQueue({ repo: repo! }),
    enabled: !!repo,
    refetchInterval: QUEUE_REFRESH_MS,
  });
}
// Loading and a failed read show; only a successful read without a record leaves the section out.
export function MergeQueuePanel({ repo }: { repo: string }) {
  const hookQuery = useWebhookStatus();
  const q = useMergeQueue(repo);
  if (!q.data && q.error) {
    return (
      <View style={{ gap: space[2], marginTop: space[3] }}>
        <Title text="Merge queue" />
        <InlineError text={`Couldn't read the merge queue: ${msg(q.error)}`} onRetry={() => void q.refetch()} retryLabel="Retry Merge queue" />
      </View>
    );
  }
  if (!q.data) return <View style={{ gap: space[2], marginTop: space[3] }}><Title text="Merge queue" /><Skeleton h={88} r={radius.panel} /></View>;
  const queue = q.data.mergeQueue;
  if (!queue) return null;
  // Live updates is on when the listener is up; with no delivery for this repository yet the engine keeps its normal snapshot.
  const d = hookQuery.data;
  const hook = d?.listening ? (d.repos.find((r) => sameName(r.repo, repo))?.lastDelivery ? "Live updates on" : "Live updates on · no delivery yet") : d ? "Live updates off" : null;
  return <Queue repo={repo} queue={queue} hook={hook} />;
}
