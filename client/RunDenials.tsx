import { Text, View } from "react-native";
import type { Denial, RunRow } from "../shared/panel";
import { useT } from "./i18n";
import { MONO, useUi } from "./kit";
import { space, type } from "./tokens";

export function RunDiagnostics({ evidence, denials }: { evidence?: NonNullable<RunRow["delivery"]>["evidence"]; denials?: Denial[] | null }) {
  const { c } = useUi();
  const t = useT();
  return (
    <>
      {(evidence ?? []).length ? (
        <View style={{ gap: space[1] }}>
          <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("runs.diagnostics.evidenceHeading")}</Text>
          {(evidence ?? []).map((e, i) => (
            <Text key={i} selectable style={{ fontSize: type.meta.fontSize, fontFamily: MONO, color: c.foreground }}>
              {`${e.seconds != null ? `${e.seconds} s` : "?"} · ${e.text ? `“${e.text}”` : t("runs.diagnostics.noLastMessage")}${e.error ? ` · ${e.error}` : ""}`}
            </Text>
          ))}
        </View>
      ) : null}
      {(denials ?? []).length ? (
        <View style={{ gap: space[1] }}>
          <Text style={{ fontSize: type.meta.fontSize, color: c.statusDanger }}>{t("runs.diagnostics.denialsHeading")}</Text>
          {(denials ?? []).map((d, i) => (
            <Text key={i} selectable style={{ fontSize: type.meta.fontSize, fontFamily: MONO, color: c.foreground }}>
              {`${d.shape} · ${d.rule}`}
            </Text>
          ))}
        </View>
      ) : null}
    </>
  );
}
