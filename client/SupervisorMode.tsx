// The three-way supervisor mode switch (Idle / Copilot / Autopilot), used in the Engine header.
import { View } from "react-native";
import { SUPERVISOR_MODES, type SupervisorMode } from "../shared/contracts";
import { Btn } from "./kit";
import { space } from "./tokens";

export const SUPERVISOR_MODE_INFO: Record<SupervisorMode, { label: string; text: string }> = {
  idle: { label: "Idle", text: "Does nothing: no event reaches an agent and it costs nothing. For when you work with APM yourself." },
  copilot: { label: "Copilot", text: "Advises only: it writes its advice on the decision card, in the report language, and acts on nothing." },
  autopilot: { label: "Autopilot", text: "Runs unattended: it approves qualified PRs, pauses itself when quota runs out and tells you only what matters." },
};

export function SupervisorModeSwitch({ mode, disabled, onSelect }: { mode: SupervisorMode; disabled?: boolean; onSelect(next: SupervisorMode): void }) {
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}>
      {SUPERVISOR_MODES.map((m) => {
        const label = SUPERVISOR_MODE_INFO[m].label;
        return (
          <Btn key={m} kind={m === mode ? "accent" : "secondary"} label={label}
            a11y={`Supervisor mode ${label}`}
            selected={m === mode} disabled={disabled}
            onPress={() => { if (m !== mode) onSelect(m); }} />
        );
      })}
    </View>
  );
}
