// The burn-rate chip (docs/design.md 9.2a): per provider of the active profile, how fast its quota window fills
// against the time left to reset. Renders nothing while loading, on error, or when no provider has a pace.
import { Text, View } from "react-native";
import { useEngineStatus } from "./Apm";
import { TABULAR, useUi } from "./kit";
import { optical, radius, space, type } from "./tokens";
import { useNow } from "./useNow";
import { burnRate, worstBand, type BurnTone, type ProviderBurn } from "../shared/burn-rate.ts";
import { clock } from "../shared/panel.ts";

const TONE = { success: "statusSuccess", warning: "statusWarning", danger: "statusDanger" } as const;

const label = (r: ProviderBurn, now: number) =>
  `${r.provider} ${r.window}: ${Math.round(r.usedPercent)}% used, ${Math.round(r.projectedPercent)}% projected at reset ${clock(r.resetsAt, now)}`;

export function BurnRateChip({ repo, dotOnly }: { repo: string; dotOnly?: boolean }) {
  const { c, compact } = useUi();
  const { data } = useEngineStatus(repo);
  const now = useNow();
  const rows = data?.panel ? burnRate(data.panel.providers, now) : [];
  if (!rows.length) return null;
  const height = compact ? 32 : 28;
  const tone = (t: BurnTone) => c[TONE[t]];
  return (
    <View accessible accessibilityLabel={`Quota burn rate: ${rows.map((r) => label(r, now)).join("; ")}`}
      style={{ height, paddingHorizontal: space[2] + optical, borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: space[2], backgroundColor: c.surface0 }}>
      {dotOnly ? (
        <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: tone(worstBand(rows)) }} />
      ) : rows.map((r) => (
        <View key={r.provider} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: tone(r.band) }} />
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{r.provider} {r.window}</Text>
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: tone(r.band), fontVariant: TABULAR }}>{Math.round(r.projectedPercent)}%</Text>
        </View>
      ))}
    </View>
  );
}
