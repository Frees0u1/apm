import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useBoardSubscription } from "./board-subscription";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { sidebarSummary, type SidebarSummary } from "../shared/contracts";
import { apmSidebarIcon } from "./brand-svg";

import { useT } from "./i18n";
import { HAIRLINE, Press, TABULAR, UiContext, type Ui } from "./kit";
import { useReduceMotion } from "./motion";
import { sidebarView, type SidebarTile } from "./sidebarView";
import { stateIcon, type StateShape } from "./state-icon";
import { iconColor, isDarkSurface, mutedOn, stateFamily } from "./tint";
import { optical, radius, space, type } from "./tokens";
import { shownSummary, takesEvent } from "./report-day";
import { useReportDay } from "./useReportDay";

const ID = "apm";

// Each tile's icon is the board's icon of the state it counts, and a press opens the view that lists it (Screen.tsx params).
const TILES: Record<SidebarTile["id"], { shape: StateShape; state: string; view: string }> = {
  needsYou: { shape: "blocked", state: "blocked", view: "needs" },
  inFlight: { shape: "threeQuarter", state: "pendingreview", view: "reviews" },
  running: { shape: "half", state: "working", view: "running" },
};

// The APM row: all of lite, and the first line of rich.
export function EntryRow({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow id="apm" icon={apmSidebarIcon(theme.colors.surface0)} active={currentScreen?.screenId === ID} onPress={() => openScreen({ screenId: ID })} />;
}

// The rich sidebar (docs/design.md 2.7): the APM row and one panel. It mounts only in rich mode: lite opens no subscription.
// A new report day, or a change of the report time zone, resubscribes with the new start of the day. An event of an earlier
// start (late, from the old feed) is dropped, and no count shows before the preference has answered.
export function useSidebarSummary() {
  const { waiting, start } = useReportDay();
  const [kept, setSummary] = useState<SidebarSummary | null>(null);
  const feed = useBoardSubscription(sidebarSummary as never, { dayStart: start }, (e) => {
    const event = e as SidebarSummary;
    if (takesEvent(event, start)) setSummary(event);
  });
  const failed = feed.status === "error" || feed.status === "closed" || feed.stalled;
  if (failed && kept) setSummary(null);
  const summary = shownSummary(kept, start, waiting);
  return { summary, failed, feed };
}

export function RichSidebar(props: PluginSidebarItemProps) {
  const { theme, layout, openScreen } = props;
  const { summary, failed, feed } = useSidebarSummary();
  const t = useT();
  const view = sidebarView(summary, failed, t);
  const reduceMotion = useReduceMotion();
  const ui = useMemo<Ui>(
    () => ({ c: theme.colors, base: theme.colors, compact: layout.compact, touch: layout.compact || layout.platform !== "web", reduceMotion, multi: false }),
    [theme.colors, layout.compact, layout.platform, reduceMotion],
  );
  const c = theme.colors;
  const dark = isDarkSurface(c.surface0);
  const card = dark ? c.surface1 : c.surface0;
  const muted = mutedOn(c.foregroundMuted, c.foreground, [card, c.surface2]);
  const tones = { on: iconColor(stateFamily("working"), dark), off: muted, error: c.statusDanger, unknown: muted };
  const go = (target: string) => () => openScreen({ screenId: ID, params: { view: target, at: String(Date.now()) } });
  const line = { minHeight: ui.touch ? 44 : 32, flexDirection: "row", alignItems: "center", paddingHorizontal: space[2], borderRadius: radius.card } as const;
  const pair = { flexDirection: "row", alignItems: "center", gap: space[1] + optical } as const;
  const state = view.status.map((x) => `${x.part} ${x.text}`).join(", ");
  const today = view.today.map((x) => `${x.label} ${x.value}`).join(", ");
  return (
    <UiContext.Provider value={ui}>
      <EntryRow {...props} />
      <View style={{ marginHorizontal: ui.compact ? optical : space[2], marginTop: space[1], marginBottom: space[2], padding: space[1], borderRadius: radius.panel, borderWidth: HAIRLINE, borderColor: c.border, backgroundColor: card }}>
        <Press accessibilityRole="button" accessibilityLabel={state} title={state} onPress={go("apm")} hitSlop={ui.touch ? { top: 6, bottom: 6 } : undefined} style={{ ...line, minHeight: 32, justifyContent: "space-between", gap: space[2] }}>
          {view.status.map((x) => (
            <View key={x.id} style={pair}>
              <Icon name={x.id === "engine" ? "Cpu" : "Bot"} size={14} color={tones[x.tone]} />
              <Text numberOfLines={1} style={{ ...type.meta, color: x.tone === "error" ? c.foreground : muted, fontVariant: TABULAR }}>{x.text}</Text>
            </View>
          ))}
        </Press>
        {view.failed ? (
          <Press accessibilityRole="button" accessibilityLabel={t("sidebar.retryA11y")} onPress={feed.retry} style={{ ...line, minHeight: ui.touch ? 44 : 28, gap: space[1] + optical }}>
            <Icon name="RefreshCw" size={12} color={muted} />
            <Text numberOfLines={1} style={{ ...type.meta, color: c.foreground, textDecorationLine: "underline" }}>{t("common.retry")}</Text>
          </Press>
        ) : null}
        <View style={{ flexDirection: "row" }}>
          {view.tiles.map((tile) => {
            const { shape, state: kind, view: target } = TILES[tile.id];
            return (
              <Press key={tile.id} accessibilityRole="button" accessibilityLabel={`${tile.label} ${tile.value}`} onPress={go(target)}
                style={{ flexBasis: 0, flexGrow: tile.id === "needsYou" ? 1.25 : 1, minWidth: 0, minHeight: ui.touch ? 48 : 52, alignItems: "center", justifyContent: "center", gap: optical, borderRadius: radius.card }}>
                <View style={pair}>
                  <Icon icon={stateIcon(shape, tile.live ? stateFamily(kind) : null, dark, tile.live ? undefined : muted)} size={12} />
                  <Text style={{ ...type.heading, color: tile.live ? c.foreground : muted, fontVariant: TABULAR }}>{tile.value}</Text>
                </View>
                <Text numberOfLines={1} style={{ ...type.meta, color: muted }}>{tile.label}</Text>
              </Press>
            );
          })}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Press accessibilityRole="button" accessibilityLabel={t("sidebar.newRequest")} onPress={() => openScreen({ screenId: ID, params: { compose: String(Date.now()) } })} style={{ ...line, flexShrink: 1, minWidth: 0, gap: space[1] + optical }}>
            <Icon name="Plus" size={12} color={muted} />
            <Text numberOfLines={1} style={{ ...type.meta, color: muted, flexShrink: 1 }}>{t("sidebar.newRequest")}</Text>
          </Press>
          <View style={{ flexGrow: 1 }} />
          <Press accessibilityRole="button" accessibilityLabel={today} title={today} onPress={go("stats")} style={{ ...line, flexShrink: 0, gap: space[3] }}>
            {view.today.map((x) => (
              <View key={x.id} style={pair}>
                <Icon name={x.id === "opened" ? "CircleDot" : "GitMerge"} size={12} color={muted} />
                <Text style={{ ...type.meta, color: x.live ? c.foreground : muted, fontWeight: type.heading.fontWeight, fontVariant: TABULAR }}>{x.value}</Text>
              </View>
            ))}
          </Press>
        </View>
      </View>
    </UiContext.Provider>
  );
}
