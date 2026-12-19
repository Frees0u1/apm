// A provider's quota and speed in the Providers block (docs/design.md 9.3.4): two rings of one size side by side without
// frames, per agy pool: the fuel-gauge dial (weekly ring outside, session ring inside, each filled by what is left; the Fable
// row under it) and the speed gauge (the pool's session window against its red line). Static: the figures only change with a
// new report, so nothing animates.
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { TABULAR, useUi } from "./kit";
import { heatColor, mutedOn } from "./tint";
import { space, type } from "./tokens";
import { speedHeat, speedHourText, speedLabel, windowSpeed } from "../shared/burn-rate.ts";
import type { ProviderBlock } from "../shared/panel.ts";
import { DIAL_SIZE, dialCentre, dialLabel, dialReset, dialRings, dialSvg, fableRow, quotaDials, resetIn, speedGaugeSvg, unknownDialSvg, type DialColors } from "../shared/quota-gauge.ts";

const METER_WIDTH = 76; // wide enough for "↻ 4d 23h" and "line 0.18" under a 64 px ring; two pairs fit a phone's width

const FABLE_METER_WIDTH = 108; // a dial with a Fable row is wider, so "fable: 100% left" fits on one line

export function QuotaMeters({ provider, now }: { provider: ProviderBlock; now: number }) {
  const { c } = useUi();
  const colors: DialColors = { track: c.surface2, success: c.statusSuccess, warning: c.statusWarning, danger: c.statusDanger, unknown: c.foregroundMuted };
  const dials = quotaDials(provider);
  const face = (label: string, svg: string, centre: string, color: string, top: string, sub: string | null, extra: { text: string; color: string } | null = null) => (
    <View accessibilityLabel={label} style={{ width: extra ? FABLE_METER_WIDTH : METER_WIDTH, alignItems: "center" }}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: DIAL_SIZE, height: DIAL_SIZE, alignItems: "center", justifyContent: "center" }}>
        <Icon icon={{ svg }} size={DIAL_SIZE} />
        <Text style={{ position: "absolute", fontSize: type.meta.fontSize, fontWeight: "600", color, fontVariant: TABULAR }}>{centre}</Text>
      </View>
      <Text numberOfLines={1} style={{ maxWidth: "100%", fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{top}</Text>
      <Text numberOfLines={1} style={{ maxWidth: "100%", fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted, fontVariant: TABULAR }}>{sub ?? " "}</Text>
      {extra ? <Text numberOfLines={1} style={{ maxWidth: "100%", fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: extra.color, fontVariant: TABULAR }}>{extra.text}</Text> : null}
    </View>
  );
  if (!dials.length) return <View style={{ flexDirection: "row" }}>{face(`${provider.name}: usage unknown`, unknownDialSvg(colors), "–", c.foregroundMuted, "usage", "unknown")}</View>;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space[3], rowGap: space[2] }}>
      {dials.map((d) => {
        const low = dialCentre(d);
        const worst = d.spent || low == null ? c.foregroundMuted : dialRings(d).some((r) => r.tone === "danger") ? c.statusDanger : c.foreground;
        const reset = resetIn(dialReset(d), now);
        const fableText = fableRow(d);
        // a Fable window the engine cannot use stops all of claude, so its row reads red even though the dial does not
        const fable = fableText ? { text: fableText, color: d.fable?.tone === "danger" ? c.statusDanger : c.foregroundMuted } : null;
        const row = windowSpeed(provider.name, (provider.quota?.windows ?? []).filter((w) => (w.pool ?? "") === d.key), now);
        const s = row?.speed ?? null;
        const heat = s ? speedHeat(s.perMinute) : null;
        const hot = heat == null ? c.foregroundMuted : heatColor(heat, c);
        // the ring keeps the raw gradient colour; the number is moved towards the foreground until it reads at 4.5:1 on the tile
        const hotText = heat == null ? hot : mutedOn(hot, c.foreground, [c.surface1]);
        return (
          <View key={d.key} style={{ flexDirection: "row", gap: space[1] }}>
            {face(dialLabel(provider.name, d, now), dialSvg(d, colors), low == null ? "–" : `${Math.round(low)}%`, worst, d.label ?? "left", reset ? `↻ ${reset}` : null, fable)}
            {row ? face(speedLabel(row), speedGaugeSvg(heat, hot, colors.track, c.foregroundMuted), s ? speedHourText(s.perMinute) : "–", hotText, s ? "%/h" : "no speed", s?.redline != null ? `line ${speedHourText(s.redline)}` : null) : null}
          </View>
        );
      })}
    </View>
  );
}
