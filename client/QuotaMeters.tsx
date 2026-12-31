// A provider's quota and speed in the Providers block (docs/design.md 9.3.4): two rings of one size side by side without
// frames, per agy pool: the fuel-gauge dial (weekly ring outside, session ring inside, each filled by what is left; the Fable
// row under it) and the speed gauge (the pool's session speed on a ring with 5 h and 1 h marks). Static: the figures only change with a
// new report, so nothing animates.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { quotaHistory } from "../shared/contracts";
import { FeedRetry } from "./FeedGate";
import { errorText } from "./format";
import { providerState } from "./engine-text";
import { getLanguage, useT } from "./i18n";
import { useBoardTimeZone } from "./language";
import { Press, TABULAR, useUi } from "./kit";
import { heatColor, mutedOn } from "./tint";
import { space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { compactHistoryStamp, exhaustionEstimate, formatDurationMs, isSessionWindow, speedHeat, speedHourText, speedLabel, speedSeries, windowSpeed, type UsageSample } from "../shared/burn-rate.ts";
import type { ProviderBlock } from "../shared/panel.ts";
import { DIAL_SIZE, gaugePosition, dialCentre, dialCentreKind, dialCentreRing, dialLabel, dialReset, dialRings, dialSvg, fableRow, quotaDials, resetIn, speedChartSvg, speedGaugeSvg, unknownDialSvg, type DialColors } from "../shared/quota-gauge.ts";

const METER_SIZE = 52;
// The caption under a dial: the window of the centre figure, and that the figure is what is left.
const DIAL_CAPTION = { weekly: "engine.provider.dialWeekLeft", session: "engine.provider.dialSessionLeft" } as const;
const UNIT_SIZE = 9;
const UNIT_SIZE_LONG = 8;
const CENTRE_MAX_WIDTH = 44; // the inner edge of the ring; a figure of 4 or more characters (0.52, <0.01) uses a smaller size // the unit after a figure inside a ring
const METER_WIDTH = 64; // room for the reset countdown below the ring

const FABLE_METER_WIDTH = 108; // a dial with a Fable row is wider, so "fable: 100% left" fits on one line

type QuotaHistoryWindow = { id?: string | null; name: string; pool?: string | null; history: UsageSample[] };

// note: a word after the status line (`No auto-pause` on a provider card with the quota guard off).
export function QuotaMeters({ repo, provider, now, inheritedTarget, note }: { repo?: string; provider: ProviderBlock; now: number; inheritedTarget?: string; note?: string }) {
  const { c } = useUi();
  const t = useT();
  const fetchHistory = useLatest(useRpc(quotaHistory));
  const [chartKeys, setChartKeys] = useState<ReadonlySet<string>>(new Set());
  const [historyState, setHistoryState] = useState<{ provider: string; windows: QuotaHistoryWindow[] } | null>(null);
  const [historyError, setHistoryError] = useState<{ key: string; text: string } | null>(null);
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const historyStamp = compactHistoryStamp(provider, chartKeys);
  const needsHistory = historyStamp !== null;
  const requestKey = `${provider.name}\0${historyStamp ?? ""}\0${historyAttempt}`;
  useEffect(() => {
    if (!needsHistory) return;
    let live = true;
    fetchHistory.current(repo ? { repo, provider: provider.name } : { provider: provider.name }).then(
      (res) => {
        if (!live) return;
        setHistoryError(null);
        setHistoryState({ provider: provider.name, windows: res.windows });
      },
      (err: unknown) => {
        if (!live) return;
        setHistoryError({ key: requestKey, text: errorText(err instanceof Error ? err.message : String(err)) });
      },
    );
    return () => { live = false; };
  }, [needsHistory, repo, provider.name, requestKey, fetchHistory]);

  const loadedWindows = historyState && historyState.provider === provider.name ? historyState.windows : null;
  const shownError = needsHistory && historyError?.key === requestKey ? historyError.text : null;
  const colors: DialColors = { track: c.surface2, success: c.statusSuccess, warning: c.statusWarning, danger: c.statusDanger, unknown: c.foregroundMuted };
  const dials = quotaDials(provider);
  const caption = providerState(provider, now, t, { timeZone: useBoardTimeZone(), locale: getLanguage(), inheritedTarget });
  // centre: the figure and its unit, drawn inside the ring (the unit smaller, after the number). top: the line under the ring; sub: the line under that.
  const face = (label: string, svg: string, centre: { n: string; unit: string | null } | null, color: string, top: string | null, sub: string | null, extra: { text: string; color: string } | null = null, press: { pressed: boolean; onPress(): void } | null = null) => {
    const inner = (
      <>
        <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: METER_SIZE, height: METER_SIZE, alignItems: "center", justifyContent: "center" }}>
          <Icon icon={{ svg }} size={METER_SIZE} />
          {centre ? (
            <Text numberOfLines={1} style={{ position: "absolute", maxWidth: CENTRE_MAX_WIDTH, fontSize: centre.n.length > 3 ? type.caption.fontSize : type.meta.fontSize, fontWeight: "600", color, fontVariant: TABULAR }}>
              {centre.n}{centre.unit ? <Text style={{ fontSize: centre.n.length > 3 ? UNIT_SIZE_LONG : UNIT_SIZE, fontWeight: "500" }}>{centre.unit}</Text> : null}
            </Text>
          ) : null}
        </View>
        {top ? <Text numberOfLines={1} style={{ maxWidth: "100%", fontSize: type.caption.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{top}</Text> : null}
        {sub ? <Text numberOfLines={1} style={{ ...type.caption, maxWidth: "100%", color: c.foregroundMuted, fontVariant: TABULAR }}>{sub}</Text> : null}
        {extra ? <Text numberOfLines={1} style={{ maxWidth: "100%", fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: extra.color, fontVariant: TABULAR }}>{extra.text}</Text> : null}
      </>
    );
    const style = { width: extra ? FABLE_METER_WIDTH : METER_WIDTH, minWidth: METER_SIZE, flexShrink: 1, alignItems: "center" } as const;
    return press ? (
      <Press accessibilityRole="button" accessibilityLabel={label} aria-pressed={press.pressed} onPress={press.onPress} style={style}>{inner}</Press>
    ) : (
      <View accessibilityLabel={label} style={style}>{inner}</View>
    );
  };
  return (
    <View style={{ gap: space[1] }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", columnGap: space[3], rowGap: space[2] }}>
        {!dials.length ? face(`${provider.name}: usage unknown`, unknownDialSvg(colors), { n: "–", unit: null }, c.foregroundMuted, "usage", "unknown") : dials.map((d) => {
          const low = dialCentre(d);
          const centreRing = dialCentreRing(d);
          // the weekly window runs out first and is amber: the figure is moved towards the foreground until it reads at 4.5:1
          let worst = c.foreground;
          if (centreRing?.kind === "weekly" && centreRing.tone === "warning") worst = mutedOn(c.statusWarning, c.foreground, [c.surface1]);
          if (dialRings(d).some((r) => r.tone === "danger")) worst = c.statusDanger;
          if (d.spent || low == null) worst = c.foregroundMuted;
          const resetAt = dialReset(d);
          const reset = resetIn(resetAt, now);
          const fableText = fableRow(d);
          // a Fable window the engine cannot use stops all of claude, so its row reads red even though the dial does not
          const fable = fableText ? { text: fableText, color: d.fable?.tone === "danger" ? c.statusDanger : c.foregroundMuted } : null;
          const poolWindows = (provider.quota?.windows ?? []).filter((w) => (w.pool ?? "") === d.key);
          const row = windowSpeed(provider.name, poolWindows, now);
          const s = row?.speed ?? null;
          const heat = s ? speedHeat(s.perMinute) : null;
          const hot = heat == null ? c.foregroundMuted : heatColor(heat, c);
          // the ring keeps the raw gradient colour; the number is moved towards the foreground until it reads at 4.5:1 on the tile
          const hotText = heat == null ? hot : mutedOn(hot, c.foreground, [c.surface1]);
          const chartKey = `${provider.name}:${d.key}`;
          const showChart = chartKeys.has(chartKey);
          const sessionWin = poolWindows.find(isSessionWindow);
          const historyWin = sessionWin && sessionWin.history === undefined && loadedWindows
            ? loadedWindows.find((hw) => (hw.id ?? null) === (sessionWin.id ?? null) && hw.name === sessionWin.name && (hw.pool ?? null) === (sessionWin.pool ?? null))
              ?? loadedWindows.find((hw) => hw.name === sessionWin.name && (hw.pool ?? null) === (sessionWin.pool ?? null))
            : undefined;
          const segments = sessionWin ? speedSeries(historyWin ? { history: historyWin.history } : sessionWin, now) : [];
          const hasPoints = segments.some((seg) => seg.length > 0);
          const toggleChart = () => setChartKeys((prev) => { const next = new Set(prev); if (next.has(chartKey)) next.delete(chartKey); else next.add(chartKey); return next; });
          // The earliest exhaustion candidate of this pool, from its weekly and session windows. A new report
          // recomputes it on render. The gauge speed above still reads the session window only.
          const estimateMs = exhaustionEstimate(poolWindows, now);
          const estimateText = estimateMs == null ? null : t("engine.providers.exhaustion", { time: formatDurationMs(estimateMs) });
          const speedCentre = s ? { n: speedHourText(s.perMinute), unit: "%/h" } : { n: "–", unit: null };
          const noSpeed = t("engine.provider.noSpeed");
          const speedFace = !row ? null : showChart
            ? face(speedLabel(row), speedChartSvg(segments, now, hot, colors.track, { labelColor: c.foregroundMuted }), null, hotText, hasPoints ? "%/h" : noSpeed, null, null, { pressed: true, onPress: toggleChart })
            : face(speedLabel(row, estimateMs), speedGaugeSvg(s ? gaugePosition(s.perMinute) : null, hot, colors.track, c.foregroundMuted), speedCentre, hotText, s ? null : noSpeed, estimateText, null, { pressed: false, onPress: toggleChart });
          const centreKind = dialCentreKind(d);
          const dialCaption = centreKind ? t(DIAL_CAPTION[centreKind]) : null;
          return (
            <View key={d.key} style={{ flexDirection: "row", gap: space[1], maxWidth: "100%" }}>
              {face(dialLabel(provider.name, d, now), dialSvg(d, colors, DIAL_SIZE), low == null ? { n: "–", unit: null } : { n: String(Math.round(low)), unit: "%" }, worst, dialCaption,reset ? `↻ ${reset}` : null, fable)}
              {speedFace}
            </View>
          );
        })}
      </View>
      {shownError ? (
        <FeedRetry text={t("common.loadFailed", { what: provider.name, error: shownError })} what={provider.name} onRetry={() => setHistoryAttempt((n) => n + 1)} />
      ) : null}
      {caption.text ? (
        <Text style={{ ...type.caption, textAlign: "center", color: caption.warning ? c.statusWarning : c.foregroundMuted, fontVariant: TABULAR }}>
          {note ? `${caption.text} · ${note}` : caption.text}
        </Text>
      ) : null}
    </View>
  );
}
