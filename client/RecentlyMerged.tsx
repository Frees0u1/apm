// For you › Recently merged (docs/design.md 2.3): the 2 newest merges from the For you model, and a pager to older merges.
// Older pages are read from GitHub (`apm.merged.page`) only when the user presses Older. The loaded pages and the page
// shown live here, apart from the model, so a model push does not reset the paging. A row opens the merged PR on GitHub.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Animated, Text, View } from "react-native";
import { mergedPage } from "../shared/contracts";
import { MERGED_PAGE, type MergedRow } from "../shared/panel.ts";
import { shortSha } from "../shared/helpers.mjs";
import { age } from "./format";
import { Btn, InlineError, open as openUrl, Press, TABULAR, MONO, useUi } from "./kit";
import { reduced, springTo, useAnimatedValue, useEnter } from "./motion";
import { useT } from "./i18n";
import { Group, Title } from "./panel-kit";
import { hasNewer, hasOlder, mergedRows, NO_MERGED, oldestAt, pageOf, withPage, type MergedState } from "./recently-merged";
import { radius, space, type } from "./tokens";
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

function MergedRowView({ repo, row, first, now, onFollowUp }: { repo: string; row: MergedRow; first: boolean; now: number; onFollowUp(row: MergedRow): void }) {
  const { c } = useUi();
  const t = useT();
  const small = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight } as const;
  const sha = row.sha ? shortSha(row.sha) : null;
  const label = t(sha ? "merged.row.labelCommit" : "merged.row.label", { pr: row.pr, title: row.title ? ` ${row.title}` : "", sha: sha ?? "", age: age(row.at, now) });
  return (
    <View style={{ minHeight: 44, paddingHorizontal: space[4], paddingVertical: space[2], borderTopWidth: first ? 0 : 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Press accessibilityRole="link" accessibilityLabel={label} onPress={() => openUrl(`https://github.com/${repo}/pull/${row.pr}`)}
        style={{ flex: 1, minWidth: 0, minHeight: 36, flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>
          <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{row.pr}</Text>{row.title ? ` ${row.title}` : ""}
        </Text>
        <View style={{ flex: 1 }} />
        {sha ? <Text style={{ ...small, color: c.foregroundMuted, fontFamily: MONO }}>{sha}</Text> : null}
        <Text style={{ ...small, color: c.foregroundMuted, fontVariant: TABULAR }}>{age(row.at, now)}</Text>
      </Press>
      <Btn kind="quiet" icon="Plus" label={t("merged.followUp")} a11y={t("merged.followUpA11y", { pr: row.pr })} onPress={() => onFollowUp(row)} />
    </View>
  );
}
