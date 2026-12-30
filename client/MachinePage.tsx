import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { FeedGate } from "./FeedGate";
import { useT } from "./i18n";
import { useMachine } from "./MachineContext";
import { MachineDecisions } from "./MachineDecisions";
import { Btn, IconButton, Skeleton, useUi } from "./kit";
import { MachineHostPanel } from "./MachineHostPanel";
import { ProvidersPanel } from "./ProvidersPanel";
import { contentWidth, space, type } from "./tokens";

// The toolbar button of the Machine page: the open item count at its corner and in its accessible name; pressed while the page is open.
export function MachineButton({ open, onPress }: { open: boolean; onPress(): void }) {
  const t = useT();
  const { count } = useMachine();
  return <IconButton icon="Server" label={count ? t("shell.machine.buttonCount", { count }) : t("shell.machine.button")} badge={count} pressed={open} onPress={onPress} />;
}

// The Machine page (docs/board.md, Machine page): the part of the board that belongs to this machine, not to one repository.
// A header with Back, the feed's loading and error states, and one slot each for Decisions, Providers and Host.
// Decisions is filled (client/MachineDecisions.tsx), Providers is filled (client/ProvidersPanel.tsx), and Host is filled (client/MachineHostPanel.tsx).
export function MachinePage({ onBack }: { onBack(): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const { feed, gate } = useMachine();
  const pad = compact ? space[3] : space[6];
  const sections = [
    { id: "decisions", title: t("shell.machine.decisions") },
    { id: "providers", title: t("shell.machine.providers") },
    { id: "host", title: t("shell.machine.host") },
  ];
  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label={t("common.back")} a11y={t("shell.machine.backA11y")} onPress={onBack} />
            <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{t("shell.machine.title")}</Text>
          </View>
          <FeedGate gate={gate} what={t("shell.machine.what")} skeleton={feed ? null : <Skeleton h={52} />} />
          {feed ? sections.map((s) => (
            <View key={s.id} testID={`machine-${s.id}`} style={{ gap: space[2] }}>
              <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{s.title}</Text>
              {s.id === "providers" ? <ProvidersPanel feed={feed} /> : null}
              {s.id === "decisions" ? <MachineDecisions /> : null}
              {s.id === "host" ? <MachineHostPanel /> : null}
            </View>
          )) : null}
        </View>
      </ScrollView>
    </View>
  );
}
