// The engine's facts as a wrapping row of chips (shared/panel.ts `engineChips`), for the Agents booth and the Engine panel.
import { View } from "react-native";
import type { EngineChip, EngineChipAction, EngineChipTone } from "../shared/contracts";
import { Chip, Press, useUi } from "./kit";
import { useT } from "./i18n";
import { space } from "./tokens";

export function EngineChips({ chips, label, onAction }: { chips: readonly EngineChip[]; label: string; onAction?: (action: EngineChipAction) => void }) {
  const { c, compact } = useUi();
  const t = useT();
  const color: Record<EngineChipTone, string> = { ok: c.statusSuccess, warn: c.statusWarning, danger: c.statusDanger, muted: c.foregroundMuted };
  // On a phone the muted chips go first, when a chip that needs a look remains; the label keeps every fact.
  const shown = compact && chips.some((x) => x.tone !== "muted") ? chips.filter((x) => x.tone !== "muted") : chips;
  if (!shown.length) return null;
  const pressable = (x: EngineChip) => x.action && onAction;
  const statics = shown.filter((x) => !pressable(x));
  const actions = shown.filter((x) => pressable(x));
  // A pressable chip renders outside the grouped static row, so assistive tech can reach its button role.
  return (
    <View accessible={statics.length === 0} accessibilityLabel={statics.length === 0 ? label : undefined} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1], flexShrink: 1, maxWidth: "100%" }}>
      {statics.length ? (
        <View accessible accessibilityLabel={label} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1], flexShrink: 1, maxWidth: "100%" }}>
          {statics.map((x) => <Chip key={x.key} label={x.label} icon={x.icon} tone={color[x.tone]} oneLine />)}
        </View>
      ) : null}
      {actions.map((x) => (
        <Press key={x.key} accessibilityRole="button" accessibilityLabel={t("engine.chips.attentionA11y", { label: x.label })} onPress={() => onAction!(x.action!)}>
          <Chip label={x.label} icon={x.icon} tone={color[x.tone]} oneLine />
        </Press>
      ))}
    </View>
  );
}
