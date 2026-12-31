// The English text of the Machine page provider Auto / Off control and its status line (docs/design.md 9.3.4). Kept apart from en.ts so it stays under the file-size limit; en.ts spreads it.
// A value is a string or a plural object ({ one, other, ... }); `{name}` marks a value from `t(key, values)`.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const providerModeMessages = {
  "engine.providers.modeGroupA11y": "{key} mode",
  "engine.providers.modeAuto": "Auto",
  "engine.providers.modeOff": "Off",
  "engine.providers.autoA11y": "Auto. {key} follows its quota",
  "engine.providers.autoSetA11y": "Set {key} to Auto. Lifts the manual pause. Quota pauses stay",
  "engine.providers.autoSetInheritedA11y": "Set {key} to Auto. Lifts the manual pause on {target}. Quota pauses stay",
  "engine.providers.autoSetPoolA11y": "Set {key} to Auto. Lifts the manual pauses on {key} and on {base}, so the pools of {base} that inherit it follow their quota too. Quota pauses stay",
  "engine.providers.offA11y": "Off. {key} starts no new work",
  "engine.providers.offSetA11y": "Set {key} to Off. It starts no new work. Live runs continue",
  "engine.provider.stateNormal": "Normal",
  "engine.provider.stateQuotaPause": "Quota pause",
  "engine.provider.stateProbe": "Recovery check",
  "engine.provider.probeCaption": "Quota recovery check",
  "engine.provider.probePermission": "waiting for permission",
  "engine.quietReason.probe": "Recovery check",
  "engine.quietProbe": "Quiet during a quota recovery check",
  "engine.provider.stateQuotaReset": "Quota pause · resets {time}",
  "engine.provider.stateOff": "Off",
  "engine.provider.stateOffUntil": "Off · until {time}",
} satisfies Record<string, Message>;
