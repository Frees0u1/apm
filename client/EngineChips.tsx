// The engine's facts as a wrapping row of chips (shared/panel.ts `engineChips`), for the Agents booth and the Engine panel.
import { View } from "react-native";
import type { EngineChip, EngineChipTone } from "../shared/contracts";
import { Chip, useUi } from "./kit";
import { space } from "./tokens";

export function EngineChips({ chips, label }: { chips: readonly EngineChip[]; label: string }) {
  const { c, compact } = useUi();
  const color: Record<EngineChipTone, string> = { ok: c.statusSuccess, warn: c.statusWarning, danger: c.statusDanger, muted: c.foregroundMuted };
  // On a phone the muted chips go first, when a chip that needs a look remains; the label keeps every fact.
  const shown = compact && chips.some((x) => x.tone !== "muted") ? chips.filter((x) => x.tone !== "muted") : chips;
  if (!shown.length) return null;
  return (
    <View accessible accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1], flexShrink: 1, maxWidth: "100%" }}>
      {shown.map((x) => <Chip key={x.key} label={x.label} icon={x.icon} tone={color[x.tone]} oneLine />)}
    </View>
  );
}
