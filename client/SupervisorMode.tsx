// The three-way supervisor mode switch (Idle / Copilot / Autopilot), used in the Engine header.
import { View } from "react-native";
import { SUPERVISOR_MODES, type SupervisorMode } from "../shared/contracts";
import { useT, type MessageKey } from "./i18n";
import { Btn } from "./kit";
import { space } from "./tokens";

export const SUPERVISOR_MODE_INFO: Record<SupervisorMode, { labelKey: MessageKey; textKey: MessageKey }> = {
  idle: { labelKey: "engine.supervisorMode.idle", textKey: "engine.supervisorMode.idleText" },
  copilot: { labelKey: "engine.supervisorMode.copilot", textKey: "engine.supervisorMode.copilotText" },
  autopilot: { labelKey: "engine.supervisorMode.autopilot", textKey: "engine.supervisorMode.autopilotText" },
};

export function SupervisorModeSwitch({ mode, disabled, onSelect }: { mode: SupervisorMode; disabled?: boolean; onSelect(next: SupervisorMode): void }) {
  const t = useT();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}>
      {SUPERVISOR_MODES.map((m) => {
        const label = t(SUPERVISOR_MODE_INFO[m].labelKey);
        return (
          <Btn key={m} kind={m === mode ? "accent" : "secondary"} label={label}
            a11y={t("engine.supervisorMode.a11y", { label })}
            selected={m === mode} disabled={disabled}
            onPress={() => { if (m !== mode) onSelect(m); }} />
        );
      })}
    </View>
  );
}
