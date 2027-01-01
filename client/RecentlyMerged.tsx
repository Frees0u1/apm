// For you › Recently merged (docs/design.md 2.3): the 2 newest merges from the For you model, and a pager to older merges.
// Older pages are read from GitHub (`apm.merged.page`) only when the user presses Older. The loaded pages and the page
// shown live here, apart from the model, so a model push does not reset the paging. A row opens the merged PR on GitHub.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Animated, Platform, Text, View } from "react-native";
import { mergedPage } from "../shared/contracts";
import { MERGED_PAGE, type MergedRow } from "../shared/panel.ts";
import { age } from "./format";
import { Btn, Chip, InlineError, open as openUrl, Press, TABULAR, useUi } from "./kit";
import { reduced, springTo, useAnimatedValue, useEnter } from "./motion";
import { useT } from "./i18n";
import { Group, Title } from "./panel-kit";
import { compactTitle, hasNewer, hasOlder, mergedDiff, mergedLabel, mergedRows, mergedTags, NO_MERGED, oldestAt, pageOf, withPage, type MergedState, type MergedTag } from "./recently-merged";
import { optical, radius, space, type } from "./tokens";
import { useNow } from "./useNow";

export function RecentlyMerged({ repo, model, onFollowUp }: { repo: string; model: readonly MergedRow[]; onFollowUp(row: MergedRow): void }) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const fetchPage = useRpc(mergedPage);
  const key = repo.toLowerCase();
  const [states, setStates] = useState<Record<string, MergedState>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(true);
  const enter = useEnter(shown, { reduceMotion });
  const turn = useAnimatedValue(shown ? 1 : 0);
  useEffect(() => {
    if (reduced("translate", reduceMotion)) turn.setValue(shown ? 1 : 0);
    else springTo(turn, shown ? 1 : 0, "snap");
  }, [shown, reduceMotion, turn]);
  const now = useNow(30_000);
  const s = states[key] ?? NO_MERGED;
  const rows = mergedRows(model, s.loaded);
  if (!rows.length) return null;
  const page = pageOf(rows, s.page);
  const update = (f: (cur: MergedState) => MergedState) => setStates((all) => ({ ...all, [key]: f(all[key] ?? NO_MERGED) }));
  // Older: a page that is loaded already shows at once; else one GitHub read for the 2 rows before the oldest known row.
  // The read skips the PRs already known, and its answer is applied to the state as it is then (a functional update).
  const older = async () => {
    if ((s.page + 1) * MERGED_PAGE < rows.length) { update((cur) => ({ ...cur, page: cur.page + 1 })); return; }
    const before = oldestAt(rows);
    if (!before || busy) return;
    setBusy(true);
    setError(null);
    try {
      const got = await fetchPage({ repo, before, exclude: rows.slice(-200).map((r) => r.pr) });
      update((cur) => withPage(cur, model, got.rows, got.more));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ gap: space[2], marginTop: space[3] }}>
      <Title text={t("merged.title")} right={(
        <Press accessibilityRole="button" aria-expanded={shown} accessibilityState={{ expanded: shown }} accessibilityLabel={shown ? t("merged.collapse") : t("merged.expand")}
          onPress={() => setShown(!shown)} style={{ width: 44, height: 44, borderRadius: radius.control, alignItems: "center", justifyContent: "center" }}>
          <Animated.View style={{ transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["-90deg", "0deg"] }) }] }}>
            <Icon name="ChevronDown" size={16} color={c.foregroundMuted} />
          </Animated.View>
        </Press>
      )} />
      {enter.mounted ? (
        <Animated.View style={enter.style}>
          <Group>
            {page.map((r, i) => <MergedRowView key={r.pr} repo={repo} row={r} first={i === 0} now={now} onFollowUp={onFollowUp} />)}
            <View style={{ borderTopWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingHorizontal: space[2] }}>
              <Pager icon="ChevronLeft" label={t("merged.newer")} disabled={!hasNewer(s) || busy} onPress={() => update((cur) => ({ ...cur, page: Math.max(0, cur.page - 1) }))} />
              <Pager icon="ChevronRight" label={t("merged.older")} disabled={!hasOlder(rows, s) || busy} onPress={() => void older()} />
            </View>
          </Group>
          {error ? <InlineError text={t("merged.loadFailed", { error })} onRetry={() => void older()} /> : null}
        </Animated.View>
      ) : null}
    </View>
  );
}

function Pager({ icon, label, disabled, onPress }: { icon: string; label: string; disabled: boolean; onPress(): void }) {
  const { c } = useUi();
  return (
    <Press accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.35 : 1 }}>
      <Icon name={icon} size={18} color={c.foregroundMuted} />
    </Press>
  );
}

function TagChip({ tag }: { tag: MergedTag }) {
  const { c, compact } = useUi();
  const t = useT();
  let label: string;
  if (tag.kind === "priority") label = tag.text;
  else if (tag.kind === "epic") label = t("merged.row.epicTag");
  else label = String(tag.count);
  const icon = tag.kind === "rework" ? "RotateCcw" : undefined;
  if (!compact) return <Chip label={label} icon={icon} />;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", maxWidth: "100%", gap: optical, paddingHorizontal: space[1], borderRadius: radius.pill, backgroundColor: c.border }}>
      {icon ? <Icon name={icon} size={12} color={c.foreground} /> : null}
      <Text style={{ ...type.meta, fontWeight: "500", color: c.foreground, fontVariant: TABULAR, flexShrink: 1 }}>{label}</Text>
    </View>
  );
}

function MergedFacts({ row, elapsed, prefix }: { row: MergedRow; elapsed: string; prefix?: string }) {
  const { c, compact } = useUi();
  const small = { ...type.meta, fontVariant: TABULAR, color: c.foregroundMuted };
  const diff = mergedDiff(row);
  const tags = mergedTags(row);
  const line = { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[2], rowGap: compact ? space[1] : space[2], minWidth: 0 } as const;
  const fact = (icon: string, n: number, color: string) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? optical : space[1] }}>
      <Icon name={icon} size={12} color={color} />
      <Text style={{ ...small, color }}>{n}</Text>
    </View>
  );
  const chips = tags.map((x) => <TagChip key={x.kind} tag={x} />);
  return (
    <>
      {compact ? (
        <View style={line}>
          <Text style={small}>#{row.pr}</Text>
          {prefix ? <Text style={{ ...small, maxWidth: "100%" }}>{prefix}</Text> : null}
          <Text style={small}>·</Text>
          <Text style={small}>{elapsed}</Text>
        </View>
      ) : null}
      {!compact || diff || chips.length ? (
        <View style={line}>
          {diff ? fact("GitCommitHorizontal", diff.commits, c.foregroundMuted) : null}
          {diff ? fact("Plus", diff.additions, c.statusSuccess) : null}
          {diff ? fact("Minus", diff.deletions, c.statusDanger) : null}
          {compact && chips.length ? <View style={{ ...line, columnGap: space[1], maxWidth: "100%" }}>{chips}</View> : chips}
          {!compact ? <Text style={small}>{elapsed}</Text> : null}
        </View>
      ) : null}
    </>
  );
}

function MergedRowView({ repo, row, first, now, onFollowUp }: { repo: string; row: MergedRow; first: boolean; now: number; onFollowUp(row: MergedRow): void }) {
  const { c, compact, touch } = useUi();
  const t = useT();
  const elapsed = age(row.at, now);
  const label = mergedLabel(row, elapsed, t);
  const subject = compact ? compactTitle(row) : null;
  const minHeight = touch ? 44 : 32;
  const openPr = () => openUrl(`https://github.com/${repo}/pull/${row.pr}`);
  // On web, a Press with role link has no href for the browser to activate on Enter. Remove this handler once Press itself handles Enter.
  const webLink = Platform.OS === "web" ? { onKeyDown(e: { key: string; repeat: boolean; preventDefault(): void }) {
    if (e.key === "Enter" && !e.repeat) { e.preventDefault(); openPr(); }
  } } : {};
  const followUp = () => onFollowUp(row);
  const followUpA11y = t("merged.followUpA11y", { pr: row.pr });
  const minWidth = touch ? 44 : 0;
  return (
    <View style={{ paddingHorizontal: space[4], paddingVertical: compact ? space[1] : space[2], borderTopWidth: first ? 0 : 1, borderColor: c.border, gap: compact ? 0 : space[1] }}>
      <Press accessibilityRole="link" accessibilityLabel={label} onPress={openPr} {...webLink}
        style={{ minHeight, justifyContent: compact ? "flex-end" : "center", paddingBottom: compact ? optical : 0 }}>
        <Text numberOfLines={compact ? 2 : 1} style={{ ...type.title, fontWeight: "600", color: c.foreground }}>
          {subject ? subject.title : <><Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{row.pr}</Text>{row.title ? ` ${row.title}` : ""}</>}
        </Text>
      </Press>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space[2], minWidth: 0 }}>
        <Press accessibilityRole="link" accessibilityLabel={label} onPress={openPr} {...webLink}
          style={{ flex: 1, minWidth, minHeight, ...(compact ? { paddingTop: space[1], gap: space[1] } : { justifyContent: "center" }) }}>
          <MergedFacts row={row} elapsed={elapsed} prefix={subject?.prefix} />
        </Press>
        {compact ? (
          // Compact is always touch: an outlined 44 px button on surface0 (docs/design/recently-merged.md).
          <Press accessibilityRole="button" accessibilityLabel={followUpA11y} onPress={followUp}
            style={{ minHeight: 44, minWidth: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space[1] + optical,
              paddingHorizontal: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0 }}>
            <Icon name="Plus" size={14} color={c.foreground} />
            <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{t("merged.followUp")}</Text>
          </Press>
        ) : <Btn kind="quiet" icon="Plus" label={t("merged.followUp")} a11y={followUpA11y} onPress={followUp} />}
      </View>
    </View>
  );
}
