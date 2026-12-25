// Non-blocking mode toggle and wait-threshold control (1m..5h, default 15m), used in the Engine panel.
import { useState } from "react";
import { Text, View } from "react-native";
import {
  formatNonBlockingWait, NON_BLOCKING_DEFAULT_MINUTES, parseNonBlockingWait,
  type NonBlockingState,
} from "../shared/contracts";
import { useT } from "./i18n";
import { Btn, SettingInput, Switch, useUi } from "./kit";
import { space, type } from "./tokens";

type Props = {
  state: NonBlockingState | undefined;
  disabled?: boolean;
  onToggle(enabled: boolean): void;
  onSaveWait(wait: string): void;
};

export function NonBlockingControl({ state, disabled, onToggle, onSaveWait }: Props) {
  const { c } = useUi();
  const t = useT();
  const enabled = state?.enabled ?? false;
  const waitMinutes = state?.waitMinutes ?? NON_BLOCKING_DEFAULT_MINUTES;
  const formatted = formatNonBlockingWait(waitMinutes);
  const [serverWait, setServerWait] = useState(formatted);
  const [draft, setDraft] = useState(formatted);
  if (serverWait !== formatted) {
    setServerWait(formatted);
    setDraft(formatted);
  }
  const parsed = parseNonBlockingWait(draft);
  const dirty = draft.trim() !== formatted && (!parsed.ok || parsed.minutes !== waitMinutes);
  const error = !parsed.ok ? parsed.error : null;

  return (
    <View style={{ gap: space[1], flexShrink: 1, maxWidth: "100%" }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space[2] }}>
        <Switch value={enabled} disabled={disabled} label={t("engine.nonBlocking.toggleA11y")} onValueChange={onToggle} />
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: enabled ? c.statusSuccess : c.foregroundMuted }}>
          {t(enabled ? "engine.nonBlocking.active" : "engine.nonBlocking.off", { wait: formatted })}
        </Text>
        <View style={{ width: 80 }}>
          <SettingInput
            value={draft}
            onChangeText={setDraft}
            placeholder={formatNonBlockingWait(NON_BLOCKING_DEFAULT_MINUTES)}
            label={t("engine.nonBlocking.waitA11y")}
            invalid={Boolean(error)}
            resetKey={serverWait}
            mono
          />
        </View>
        <Btn
          kind="secondary"
          label={t("common.apply")}
          a11y={t("engine.nonBlocking.applyA11y")}
          disabled={disabled || !dirty || !parsed.ok}
          onPress={() => { if (parsed.ok) onSaveWait(`${parsed.minutes}m`); }}
        />
        <Text style={{ fontSize: type.caption.fontSize, color: c.foregroundMuted }}>{t("engine.nonBlocking.range")}</Text>
      </View>
      {error ? <Text style={{ fontSize: type.meta.fontSize, color: c.statusDanger }}>{error}</Text> : null}
    </View>
  );
}
