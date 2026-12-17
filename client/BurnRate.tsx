// The quota burn rate on the wide toolbar (docs/design.md 9.2a): per provider of the active profile, how fast its quota
// window fills against the time left to reset, as flat labeled text. It reads "no estimate yet" when no provider has a pace,
// and renders nothing while the status loads.
import { Text, View } from "react-native";
import { useEngineStatus } from "./Apm";
import { TABULAR, useUi } from "./kit";
import { space, type } from "./tokens";
import { useNow } from "./useNow";
import { burnRate, type BurnTone, type ProviderBurn } from "../shared/burn-rate.ts";
import { clock } from "../shared/panel.ts";

const TONE = { success: "foregroundMuted", warning: "statusWarning", danger: "statusDanger" } as const;

const label = (r: ProviderBurn, now: number) =>
  `${r.provider} ${r.window}: ${Math.round(r.usedPercent)}% used, ${Math.round(r.projectedPercent)}% projected at reset ${clock(r.resetsAt, now)}`;

// The burn rate of the repository's engine; null while its status loads, [] with no pace.
export function useBurnRows(repo: string): ProviderBurn[] | null {
  const { data } = useEngineStatus(repo);
  const now = useNow();
  return data ? (data.panel ? burnRate(data.panel.providers, now) : []) : null;
}

export function BurnRateText({ repo }: { repo: string }) {
  const { c } = useUi();
  const rows = useBurnRows(repo);
  const now = useNow();
  if (rows === null) return null;
  const tone = (t: BurnTone) => c[TONE[t]];
  const meta = { fontSize: type.meta.fontSize, fontWeight: "500" as const, color: c.foregroundMuted };
  if (!rows.length) {
    return <Text accessibilityLabel="Quota burn rate: no estimate yet" style={meta}>Quota no estimate yet</Text>;
  }
  return (
    <View accessible accessibilityLabel={`Quota burn rate: ${rows.map((r) => label(r, now)).join("; ")}`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Text style={meta}>Quota</Text>
      {rows.map((r) => (
        <View key={r.provider} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <Text numberOfLines={1} style={meta}>{r.provider} {r.window}</Text>
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: tone(r.band), fontVariant: TABULAR }}>{Math.round(r.projectedPercent)}%</Text>
        </View>
      ))}
    </View>
  );
}
