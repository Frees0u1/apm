// A provider's quota and speed on its card (docs/design.md 9.3.4, 15.4): two rings of one size side by side without frames,
// per agy pool. The fuel-gauge dial (weekly ring outside, session ring inside, each filled by what is left) shows the
// session percent in its centre and the weekly facts under it. The speed gauge (the pool's session speed on a ring with 5 h
// and 1 h marks) shows the session facts under it. Static: the figures only change with a new report, so nothing animates.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { quotaHistory } from "../shared/contracts";
import { FeedRetry } from "./FeedGate";
import { errorText } from "./format";
import { speedLine } from "./engine-text";
import { useT } from "./i18n";
import { Press, TABULAR, useUi } from "./kit";
import { heatColor, mutedOn } from "./tint";
import { space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { compactHistoryStamp, exhaustionEstimate, isSessionWindow, poolName, speedHeat, speedHourText, speedLabel, speedSeries, windowSpeed, type UsageSample } from "../shared/burn-rate.ts";
import type { ProviderBlock } from "../shared/panel.ts";
import { DIAL_SIZE, gaugePosition, dialLabel, dialSvg, fableRow, quotaDials, resetIn, speedChartSvg, speedGaugeSvg, unknownDialSvg, type DialColors, type Ring } from "../shared/quota-gauge.ts";

const METER_SIZE = 52;
const UNIT_SIZE = 9;
const UNIT_SIZE_LONG = 8;
const CENTRE_MAX_WIDTH = 44; // the inner edge of the ring; a figure of 4 or more characters (0.52, <0.01) uses a smaller size // the unit after a figure inside a ring
const METER_WIDTH = 64; // the least width of a face; it grows with its longest line

type QuotaHistoryWindow = { id?: string | null; name: string; pool?: string | null; history: UsageSample[] };
type Line = { text: string; color: string };

export function QuotaMeters({ repo, provider, now }: { repo?: string; provider: ProviderBlock; now: number }) {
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
  const muted = c.foregroundMuted;
  // A ring's figure colour: amber moved towards the foreground until it reads at 4.5:1 on the tile, red when the engine cannot use it.
  const toneText = (r: Ring | null | undefined) => {
    if (r?.tone === "danger") return c.statusDanger;
    return r?.tone === "warning" ? mutedOn(c.statusWarning, c.foreground, [c.surface1]) : c.foreground;
  };
  const resetLine = (iso: string | null | undefined): Line | null => {
    const left = resetIn(iso ?? null, now);
    return left ? { text: `↻ ${left}`, color: muted } : null;
  };
  // centre: the figure and its unit, drawn inside the ring (the unit smaller, after the number). Under the ring: line 1 (600),
  // line 2 (the reset), and the Fable row on a dial that has one.
  const face = (label: string, svg: string, centre: { n: string; unit: string | null } | null, color: string, one: Line | null, two: Line | null, extra: Line | null = null, press: { pressed: boolean; onPress(): void } | null = null) => {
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
        {one ? <Text numberOfLines={1} style={{ maxWidth: "100%", fontSize: type.caption.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: one.color, fontVariant: TABULAR }}>{one.text}</Text> : null}
        {two ? <Text numberOfLines={1} style={{ ...type.caption, maxWidth: "100%", color: two.color, fontVariant: TABULAR }}>{two.text}</Text> : null}
        {extra ? <Text numberOfLines={1} style={{ maxWidth: "100%", fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: extra.color, fontVariant: TABULAR }}>{extra.text}</Text> : null}
      </>
    );
    const style = { minWidth: METER_WIDTH, flexShrink: 1, alignItems: "center" } as const;
    return press ? (
      <Press accessibilityRole="button" accessibilityLabel={label} aria-pressed={press.pressed} onPress={press.onPress} style={style}>{inner}</Press>
    ) : (
      <View accessibilityLabel={label} style={style}>{inner}</View>
    );
  };
  const noSpeed = t("engine.provider.noSpeed");
  // A speed gauge with no speed report for the pool: "–" and "No speed", with the session reset under it.
  const bareSpeed = (name: string, sessionReset: Line | null) =>
    face(`${name}: ${noSpeed}`, speedGaugeSvg(null, muted, colors.track, muted), { n: "–", unit: null }, muted, { text: noSpeed, color: muted }, sessionReset);
  return (
    <View style={{ gap: space[1] }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", columnGap: space[3], rowGap: space[2] }}>
        {!dials.length ? (
          <View style={{ flexDirection: "row", gap: space[3], maxWidth: "100%" }}>
            {face(`${provider.name}: usage unknown`, unknownDialSvg(colors), { n: "–", unit: null }, muted, { text: t("engine.provider.usageUnknown"), color: muted }, null)}
            {bareSpeed(provider.name, null)}
          </View>
        ) : dials.map((d) => {
          // The centre is always the session percent left; "–" without a session window.
          const session = d.session?.remainingPercent ?? null;
          const centreColor = d.spent || session == null ? muted : toneText(d.session);
          const weekly = d.weekly ? { text: t("engine.provider.week", { value: d.weekly.remainingPercent == null ? "–" : `${Math.round(d.weekly.remainingPercent)}%` }), color: d.spent ? muted : toneText(d.weekly) } : null;
          const fableText = fableRow(d);
          // a Fable window the engine cannot use stops all of claude, so its row reads red even though the dial does not
          const fable = fableText ? { text: fableText, color: d.fable?.tone === "danger" ? c.statusDanger : muted } : null;
          const sessionReset = resetLine(d.session?.resetsAt);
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
          const speedCentre = s ? { n: speedHourText(s.perMinute), unit: "%/h" } : { n: "–", unit: null };
          const line = speedLine(s?.perMinute, estimateMs, t);
          const chartUnit = hasPoints ? "%/h" : noSpeed;
          const speedFace = () => {
            if (!row) return bareSpeed(poolName(provider.name, d.label), sessionReset);
            if (showChart) return face(speedLabel(row), speedChartSvg(segments, now, hot, colors.track, { labelColor: muted }), null, hotText, { text: chartUnit, color: muted }, sessionReset, null, { pressed: true, onPress: toggleChart });
            return face(speedLabel(row, estimateMs), speedGaugeSvg(s ? gaugePosition(s.perMinute) : null, hot, colors.track, muted), speedCentre, hotText, { text: line.text, color: line.muted ? muted : c.foreground }, sessionReset, null, { pressed: false, onPress: toggleChart });
          };
          return (
            <View key={d.key} style={{ flexDirection: "row", gap: space[3], maxWidth: "100%" }}>
              {face(dialLabel(provider.name, d, now), dialSvg(d, colors, DIAL_SIZE), session == null ? { n: "–", unit: null } : { n: String(Math.round(session)), unit: "%" }, centreColor, weekly, resetLine(d.weekly?.resetsAt), fable)}
              {speedFace()}
            </View>
          );
        })}
      </View>
      {shownError ? (
        <FeedRetry text={t("common.loadFailed", { what: provider.name, error: shownError })} what={provider.name} onRetry={() => setHistoryAttempt((n) => n + 1)} />
      ) : null}
    </View>
  );
}
