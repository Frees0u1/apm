// The engine's facts as a wrapping row of chips (shared/panel.ts `engineChips`), for the Agents booth and the Engine panel.
import { View } from "react-native";
import type { EngineChip, EngineChipTone } from "../shared/contracts";
import { Chip, useUi } from "./kit";
import { space } from "./tokens";

export function EngineChips({ chips, label }: { chips: readonly EngineChip[]; label: string }) {
  const { c } = useUi();
  const color: Record<EngineChipTone, string> = { ok: c.statusSuccess, warn: c.statusWarning, danger: c.statusDanger, muted: c.foregroundMuted };
  if (!chips.length) return null;
  return (
    <View accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1], flexShrink: 1 }}>
      {chips.map((x) => <Chip key={x.key} label={x.label} icon={x.icon} tone={color[x.tone]} />)}
    </View>
  );
}
