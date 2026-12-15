import { Text, View } from "react-native";
import type { Denial, RunRow } from "../shared/panel";
import { MONO, useUi } from "./kit";
import { space, type } from "./tokens";

export function RunDiagnostics({ evidence, denials }: { evidence?: NonNullable<RunRow["delivery"]>["evidence"]; denials?: Denial[] | null }) {
  const { c } = useUi();
  return (
    <>
      {(evidence ?? []).length ? (
        <View style={{ gap: space[1] }}>
          <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>What its turns left behind (a turn that ends within seconds is usually the provider, not the task):</Text>
          {(evidence ?? []).map((e, i) => (
            <Text key={i} selectable style={{ fontSize: type.meta.fontSize, fontFamily: MONO, color: c.foreground }}>
              {`${e.seconds != null ? `${e.seconds} s` : "?"} · ${e.text ? `“${e.text}”` : "no last message"}${e.error ? ` · ${e.error}` : ""}`}
            </Text>
          ))}
        </View>
      ) : null}
      {(denials ?? []).length ? (
        <View style={{ gap: space[1] }}>
          <Text style={{ fontSize: type.meta.fontSize, color: c.statusDanger }}>Broker denials:</Text>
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
