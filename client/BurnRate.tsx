// The quota speed on the wide toolbar (docs/design.md 9.2a): per provider of the active profile, how fast its quota window fills
// now in percent per minute and as a multiple of the red line (the speed that just uses the window up at its reset), as flat
// labeled text. A provider with no speed shows a dash, never an estimate. Renders nothing while the status loads.
import { Text, View } from "react-native";
import { useEngineStatus } from "./Apm";
import { TABULAR, useUi } from "./kit";
import { space, type } from "./tokens";
import { useNow } from "./useNow";
import { providerSpeeds, speedText, type BurnTone, type CurrentSpeed, type ProviderSpeed } from "../shared/burn-rate.ts";
import { clock } from "../shared/panel.ts";

const TONE = { success: "foregroundMuted", warning: "statusWarning", danger: "statusDanger" } as const;

export const ARROW = { up: "▲", down: "▼", flat: "▬" } as const;
// "0.7×" of the red line; "over" when the red line is 0; "" with no red line.
export const ratioText = (s: CurrentSpeed) => (s.ratio == null ? "" : s.ratio === Infinity ? "over" : `${s.ratio.toFixed(1)}×`);

// The accessible name keeps what the visible text leaves out: the used and projected percent.
export const speedLabel = (r: ProviderSpeed, now: number) =>
  r.speed
    ? `${r.provider} ${r.window}: ${speedText(r.speed.perMin)} percent per minute${r.speed.redline == null ? "" : `, red line ${speedText(r.speed.redline)}`}; ${Math.round(r.usedPercent ?? 0)}% used${r.projectedPercent == null ? "" : `, ${Math.round(r.projectedPercent)}% projected at reset ${clock(r.resetsAt!, now)}`}`
    : `${r.provider} ${r.window}: no speed yet`;

// The current speed of the repository's engine; null while its status loads.
export function useSpeedRows(repo: string): ProviderSpeed[] | null {
  const { data } = useEngineStatus(repo);
  const now = useNow();
  return data ? (data.panel ? providerSpeeds(data.panel.providers, now) : []) : null;
}

export function BurnRateText({ repo }: { repo: string }) {
  const { c } = useUi();
  const rows = useSpeedRows(repo);
  const now = useNow();
  if (rows === null) return null;
  const tone = (t: BurnTone) => c[TONE[t]];
  const meta = { fontSize: type.meta.fontSize, fontWeight: "500" as const, color: c.foregroundMuted };
  if (!rows.length) return <Text accessibilityLabel="Quota burn rate: no estimate yet" style={meta}>Quota no estimate yet</Text>;
  return (
    <View accessible accessibilityLabel={`Quota burn rate: ${rows.map((r) => speedLabel(r, now)).join("; ")}`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Text style={meta}>Quota</Text>
      {rows.map((r) => {
        const s = r.speed;
        return (
          <View key={r.provider} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
            <Text numberOfLines={1} style={meta}>{r.provider}</Text>
            <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: s?.band ? tone(s.band) : c.foregroundMuted, fontVariant: TABULAR }}>{s ? `${speedText(s.perMin)} %/min` : "–"}</Text>
            {s && s.ratio != null ? <Text style={meta}>{ratioText(s)}</Text> : null}
          </View>
        );
      })}
    </View>
  );
}
