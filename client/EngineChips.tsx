// The engine's facts (shared/engine-chips.ts `engineChips`), for the Agents booth and the Engine panel: one subtitle line (the
// reason, then what clears it), then a wrapping row of secondary chips.
import { Text, View } from "react-native";
import { shownChips, type EngineChip, type EngineChipAction, type EngineChipTone } from "../shared/contracts";
import { useT, type MessageKey } from "./i18n";
import { Chip, Press, useUi } from "./kit";
import { radius, space, type } from "./tokens";

const ACTION_A11Y: Record<EngineChipAction, MessageKey> = {
  attention: "engine.chips.attentionA11y",
};

export function EngineChips({ chips, label, subtitle, tick, onAction }: { chips: readonly EngineChip[]; label: string; subtitle?: string | null; tick?: string | null; onAction?(action: EngineChipAction): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const color: Record<EngineChipTone, string> = { ok: c.statusSuccess, warn: c.statusWarning, danger: c.statusDanger, muted: c.foregroundMuted };
  // On a phone the muted chips go first, when a chip that needs a look remains; the subtitle and the label keep every fact.
  const shown = shownChips(chips, compact);
  if (!shown.length && !subtitle) return null;
  // Grouping with `accessible` hides nested buttons from screen readers on iOS and Android, so turn it off when a chip is pressable.
  const hasButton = Boolean(onAction && shown.some((x) => x.action));
  return (
    <View {...(hasButton ? null : { accessible: true })} accessibilityLabel={label} style={{ gap: space[1], flexShrink: 1, maxWidth: "100%" }}>
      {/* The subtitle wraps and is never cut: a long reason must not hide what clears the pause. */}
      {subtitle ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foreground }}>{subtitle}</Text> : null}
      {/* A pressable chip turns the group label off, so the tick age is then drawn, and read as its own text. */}
      {hasButton && tick ? <Text style={{ fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, color: c.foregroundMuted }}>{tick}</Text> : null}
      {shown.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1], maxWidth: "100%" }}>
          {shown.map((x) => {
            const body = <Chip label={x.label} icon={x.icon} tone={color[x.tone]} oneLine />;
            if (!x.action || !onAction) return <Chip key={x.key} label={x.label} icon={x.icon} tone={color[x.tone]} oneLine />;
            const action = x.action;
            return (
              <Press key={x.key} accessibilityRole="button" accessibilityLabel={t(ACTION_A11Y[action], { label: x.label })} onPress={() => onAction(action)} hover={false} hitSlop={compact ? 12 : 4}
                style={{ borderRadius: radius.pill, maxWidth: "100%", flexShrink: 1 }}>
                {body}
              </Press>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}
